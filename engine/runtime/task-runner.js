/**
 * Durable Task Runner
 * Executes individual DAG tasks through idempotency checks, optimistic file-baseline
 * conflict detection, bounded exponential backoff retries with rework diagnostics,
 * and IndependentVerifier dual-control verification.
 */

const crypto = require('crypto');
const { TASK_STATES } = require('../../cli/task-dag-scheduler');

class TaskRunner {
  constructor(options = {}) {
    this.taskRepository = options.taskRepository || null;
    this.independentVerifier = options.independentVerifier || null;
    this.eventStore = options.eventStore || null;
    this.metricsCollector = options.metricsCollector || null;
    this.maxRetries = options.maxRetries !== undefined ? options.maxRetries : 2;
    this.baseBackoffMs = options.baseBackoffMs || 50;
  }

  _emit(type, task, stageIndex, payload = {}) {
    if (!this.eventStore) return;
    try {
      this.eventStore.append({
        type,
        pipelineState: 'EXECUTING',
        stageIndex,
        taskId: task.id,
        actor: task.assignedAgent || 'senior_builder',
        payload
      });
    } catch (e) {
      // Non-fatal
    }
  }

  /**
   * Executes one task with full state tracking, conflict checks, and independent verification
   */
  async runTask(task, executeFn, options = {}) {
    const stageIndex = task.stageIndex !== undefined ? task.stageIndex : 4;
    const idempotencyKey = task.idempotency_key || `${task.id}-stage-${stageIndex}`;

    let retryCount = 0;
    let lastError = null;
    let lastResult = null;
    let lastDiagnostics = options.initialDiagnostics || null;

    const workerId = options.workerId || null;
    const fenceToken = options.fenceToken !== undefined ? options.fenceToken : null;

    const assertActiveLease = () => {
      if (this.taskRepository && workerId && fenceToken !== null && fenceToken !== undefined) {
        const chk = this.taskRepository.verifyLease(task.id, workerId, fenceToken);
        if (!chk.valid) {
          throw new Error(`[Stale Worker Rejected] ${chk.reason}`);
        }
      }
    };

    const updateTask = (changes) => {
      this.taskRepository?.upsertTaskWithFence({ id: task.id, ...changes }, { workerId, fenceToken });
    };

    const expectedFiles = task.expected_artifacts || task.targetFiles || [];
    const inputs = [...(options.inputFiles || task.required_inputs || [])].sort();
    const canReuse = this.taskRepository && this.independentVerifier && !task.verify && expectedFiles.length > 0;
    const definitionHash = canReuse ? crypto.createHash('sha256').update(JSON.stringify({
      version: 2,
      id: task.id,
      stageIndex,
      title: task.name || task.title,
      description: task.description,
      agent: task.assignedAgent,
      skills: [...(task.skills || [])].sort(),
      skillBundleDigest: task.skillBundleDigest || options.skillBundleDigest || null,
      dependencies: [...(task.dependsOn || [])].sort(),
      requiredInputs: inputs,
      acceptanceIds: [...(task.acceptance_ids || [])].sort(),
      expectedFiles: [...expectedFiles].sort(),
      verificationCommand: task.verification_command,
      policy: options.verificationPolicy
    })).digest('hex') : null;

    if (canReuse && !options.forceRecompute && !options.abortSignal?.aborted) {
      assertActiveLease();
      const saved = this.taskRepository.getTask(task.id);
      const savedInputKeys = saved?.inputHashes ? Object.keys(saved.inputHashes).sort() : [];
      const inputsKeyMatch = savedInputKeys.length === inputs.length && savedInputKeys.every((k, i) => k === inputs[i]);
      if (saved?.status === TASK_STATES.COMPLETED && saved.definitionHash === definitionHash &&
          saved.idempotencyKey === idempotencyKey && inputsKeyMatch && saved.inputHashes && saved.outputHashes &&
          Object.values(saved.outputHashes).every(Boolean) &&
          Object.keys(saved.outputHashes).length > 0 &&
          this.taskRepository.detectFileConflicts(saved.inputHashes).length === 0 &&
          this.taskRepository.detectFileConflicts(saved.outputHashes).length === 0) {
        return {
          taskId: task.id, assignedAgent: task.assignedAgent, status: TASK_STATES.COMPLETED,
          success: true, idempotentReplay: true,
          result: { collectedFiles: Object.keys(saved.outputHashes), isMock: saved.isMock }
        };
      }
    }

    while (retryCount <= this.maxRetries) {
      const startTime = Date.now();
      const targetFiles = task.targetFiles || task.target_files || [];
      const baselines = this.taskRepository ? this.taskRepository.captureFileBaselines(targetFiles) : null;

      try {
        assertActiveLease();
        this._emit('TASK_STARTED', task, stageIndex, { attempt: retryCount + 1, idempotencyKey, workerId, fenceToken });
        if (this.taskRepository) {
          this.taskRepository.upsertTaskWithFence({
            id: task.id,
            title: task.name || task.title,
            assignedAgent: task.assignedAgent,
            status: TASK_STATES.RUNNING,
            idempotencyKey,
            retryCount,
            targetFiles
          }, { workerId, fenceToken });
        }

        // Check deadline / cancellation
        options.abortSignal?.throwIfAborted();
        assertActiveLease();

        const inputHashes = canReuse ? this.taskRepository.captureFileBaselines(inputs) : null;
        const output = await executeFn(task, {
          attempt: retryCount + 1,
          reworkDiagnostics: lastDiagnostics,
          expectedBaseHashes: baselines,
          workerId,
          fenceToken,
          leaseGuard: assertActiveLease
        });

        options.abortSignal?.throwIfAborted();
        assertActiveLease();
        if (output && output.awaitingApproval) {
          if (this.taskRepository) {
            updateTask({
              status: TASK_STATES.AWAITING_APPROVAL,
              lastError: output.error || 'Awaiting human approval'
            });
          }
          return {
            taskId: task.id,
            assignedAgent: task.assignedAgent,
            status: TASK_STATES.AWAITING_APPROVAL,
            success: false,
            awaitingApproval: true,
            approvalId: output.approvalId || null,
            retries: retryCount,
            error: output.error || 'Task awaiting human approval'
          };
        }

        if (!output || output.success === false) {
          throw new Error((output && output.error) || `Task ${task.id} execution failed.`);
        }
        lastResult = output;

        // Output generated -> never skip directly to COMPLETED! Must pass VERIFYING!
        if (this.taskRepository) {
          updateTask({ status: TASK_STATES.OUTPUT_GENERATED });
        }

        // Independent verification
        this._emit('TASK_VERIFYING', task, stageIndex, { attempt: retryCount + 1 });
        if (this.taskRepository) {
          updateTask({ status: TASK_STATES.VERIFYING });
        }

        let verifyRes = { passed: true };
        if (typeof task.verify === 'function') {
          verifyRes = await task.verify(output, task);
        } else if (this.independentVerifier) {
          verifyRes = await this.independentVerifier.verifyTask(output, task, options);
        }

        const verified = verifyRes !== false && (!verifyRes || (verifyRes.passed !== false && verifyRes.success !== false));
        options.abortSignal?.throwIfAborted();
        assertActiveLease();
        if (!verified) {
          const reason = (verifyRes && (verifyRes.error || verifyRes.reason)) || `Verification rejected task ${task.id}`;
          this._emit('TASK_REJECTED', task, stageIndex, { reason, attempt: retryCount + 1 });
          lastDiagnostics = reason;
          throw new Error(reason);
        }

        // Verified -> Assert lease still valid with matching fenceToken before settling COMPLETED
        assertActiveLease();
        const durationMs = Date.now() - startTime;
        const provenanceHash = crypto.createHash('sha256').update(JSON.stringify(output.collectedFiles || output)).digest('hex');

        if (this.taskRepository) {
          this.taskRepository.upsertTaskWithFence({
            id: task.id,
            status: TASK_STATES.COMPLETED,
            idempotencyKey,
            retryCount,
            provenanceHash,
            definitionHash,
            inputHashes,
            outputHashes: canReuse ? this.taskRepository.captureFileBaselines(
              Array.from(new Set([...expectedFiles, ...(output.collectedFiles || [])]))
            ) : null,
            isMock: Boolean(output.isMock),
            completedAt: new Date().toISOString()
          }, { workerId, fenceToken });
        }

        this._emit('TASK_COMPLETED', task, stageIndex, { durationMs, provenanceHash, attempt: retryCount + 1 });
        if (this.metricsCollector) {
          this.metricsCollector.recordTaskOutcome({ success: true, retries: retryCount });
        }

        return {
          taskId: task.id,
          assignedAgent: task.assignedAgent,
          status: TASK_STATES.COMPLETED,
          success: true,
          retries: retryCount,
          durationMs,
          result: lastResult,
          verificationReport: verifyRes
        };
      } catch (err) {
        if (options.abortSignal?.aborted) throw new Error('PIPELINE_ABORTED: task cancelled.');
        lastError = err.message;
        try {
          assertActiveLease();
        } catch (leaseError) {
          lastError = leaseError.message;
        }
        lastDiagnostics = lastDiagnostics || lastError;

        // Immediately fail stale/fenced workers without mutating repository or retrying under invalid lease
        if (/Stale Worker Rejected|Fencing Violation/i.test(lastError)) {
          this._emit('TASK_FENCE_REJECTED', task, stageIndex, { error: lastError, workerId, fenceToken });
          return {
            taskId: task.id,
            assignedAgent: task.assignedAgent,
            status: TASK_STATES.FAILED,
            success: false,
            retries: retryCount,
            error: lastError,
            result: lastResult
          };
        }

        if (retryCount < this.maxRetries) {
          retryCount++;
          if (this.taskRepository) {
            updateTask({
              status: TASK_STATES.RETRY_WAIT,
              retryCount,
              lastError
            });
          }
          const backoff = this.baseBackoffMs * Math.pow(2, retryCount) + Math.floor(Math.random() * 20);
          await new Promise(r => setTimeout(r, backoff));
        } else {
          if (this.taskRepository) {
            updateTask({
              status: TASK_STATES.FAILED,
              retryCount,
              lastError
            });
          }
          this._emit('TASK_FAILED', task, stageIndex, { error: lastError, retries: retryCount });
          if (this.metricsCollector) {
            this.metricsCollector.recordTaskOutcome({ success: false, retries: retryCount });
          }
          return {
            taskId: task.id,
            assignedAgent: task.assignedAgent,
            status: TASK_STATES.FAILED,
            success: false,
            retries: retryCount,
            error: lastError,
            result: lastResult
          };
        }
      }
    }
  }
}

module.exports = {
  TaskRunner
};
