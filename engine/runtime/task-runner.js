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

    // 1. Idempotency short-circuit on resumed/replayed pipelines
    if (this.taskRepository && !options.forceRecompute && this.taskRepository.isIdempotentCompleted(task.id, idempotencyKey)) {
      return {
        taskId: task.id,
        assignedAgent: task.assignedAgent,
        status: TASK_STATES.COMPLETED,
        success: true,
        idempotentReplay: true
      };
    }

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
        if (options.abortSignal && options.abortSignal.aborted) {
          throw new Error('Task aborted via cancellation signal');
        }
        assertActiveLease();

        const output = await executeFn(task, {
          attempt: retryCount + 1,
          reworkDiagnostics: lastDiagnostics,
          expectedBaseHashes: baselines,
          workerId,
          fenceToken,
          leaseGuard: assertActiveLease
        });

        if (output && output.awaitingApproval) {
          if (this.taskRepository) {
            this.taskRepository.upsertTask({
              id: task.id,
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
          this.taskRepository.upsertTask({ id: task.id, status: TASK_STATES.OUTPUT_GENERATED });
        }

        // Independent verification
        this._emit('TASK_VERIFYING', task, stageIndex, { attempt: retryCount + 1 });
        if (this.taskRepository) {
          this.taskRepository.upsertTask({ id: task.id, status: TASK_STATES.VERIFYING });
        }

        let verifyRes = { passed: true };
        if (typeof task.verify === 'function') {
          verifyRes = await task.verify(output, task);
        } else if (this.independentVerifier) {
          verifyRes = await this.independentVerifier.verifyTask(output, task, options);
        }

        const verified = verifyRes !== false && (!verifyRes || (verifyRes.passed !== false && verifyRes.success !== false));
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
        lastError = err.message;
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
            this.taskRepository.upsertTask({
              id: task.id,
              status: TASK_STATES.RETRY_WAIT,
              retryCount,
              lastError
            });
          }
          const backoff = this.baseBackoffMs * Math.pow(2, retryCount) + Math.floor(Math.random() * 20);
          await new Promise(r => setTimeout(r, backoff));
        } else {
          if (this.taskRepository) {
            this.taskRepository.upsertTask({
              id: task.id,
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
