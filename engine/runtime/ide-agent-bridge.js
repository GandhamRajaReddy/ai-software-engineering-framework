/**
 * IDE-hosted model handoff bridge.
 *
 * ASEF remains the workflow controller. A trusted IDE host pulls one bounded
 * work item, executes the supplied specialist prompt with its existing model
 * session, and submits the resulting artifact contract. This bridge never
 * executes shell commands or grants the model controller/release authority.
 */
'use strict';

const crypto = require('node:crypto');

const DEFAULT_MAX_INVOCATIONS = 100;
const DEFAULT_MAX_PROMPT_BYTES = 1024 * 1024;
const DEFAULT_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;

class IdeAgentBridge {
  constructor(options = {}) {
    this.host = String(options.host || 'ide-host');
    this.maxPending = options.maxPending ?? 4;
    if (!Number.isSafeInteger(this.maxPending) || this.maxPending < 1 || this.maxPending > 16) {
      throw new Error('IDE pending assignment limit must be between 1 and 16.');
    }
    this.maxInvocations = options.maxInvocations ?? DEFAULT_MAX_INVOCATIONS;
    this.maxPromptBytes = options.maxPromptBytes ?? DEFAULT_MAX_PROMPT_BYTES;
    this.maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
    this.defaultTimeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    for (const [name, value] of Object.entries({
      maxInvocations: this.maxInvocations,
      maxPromptBytes: this.maxPromptBytes,
      maxResponseBytes: this.maxResponseBytes,
      timeoutMs: this.defaultTimeoutMs
    })) {
      if (!Number.isSafeInteger(value) || value < 1) throw new Error(`Invalid IDE bridge ${name}.`);
    }

    this.queue = [];
    this.pending = new Map();
    this.waiters = [];
    this.invocationCount = 0;
    this.run = { status: 'IDLE', result: null, error: null, startedAt: null, finishedAt: null };
  }

  beginRun(metadata = {}) {
    if (this.pending.size > 0 || this.run.status === 'RUNNING') {
      throw new Error('An IDE-hosted ASEF run is already active.');
    }
    this.queue = [];
    if (metadata.resumed !== true) this.invocationCount = 0;
    this.run = {
      status: 'RUNNING',
      result: null,
      error: null,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      ...metadata
    };
    this._wakeWaiters();
    return this.getStatus();
  }

  getStatus() {
    return {
      status: this.run.status,
      startedAt: this.run.startedAt,
      finishedAt: this.run.finishedAt,
      invocationCount: this.invocationCount,
      pendingWork: this.pending.size,
      queuedWork: this.queue.filter(item => item.status === 'QUEUED').length,
      result: this.run.result ? {
        success: this.run.result.success === true,
        lifecycleState: this.run.result.lifecycleState || null,
        projectStatus: this.run.result.projectStatus || null,
        deploymentStatus: this.run.result.deploymentStatus || 'NOT DEPLOYED',
        releaseStatus: this.run.result.releaseStatus || null,
        error: this.run.result.error || null
      } : null,
      error: this.run.error
    };
  }

  request({ prompt, stage = {}, task = null, agentId = null, signal = null, timeoutMs = null }) {
    if (this.run.status !== 'RUNNING') return Promise.reject(new Error('No active IDE-hosted ASEF run.'));
    if (typeof prompt !== 'string' || !prompt.trim()) return Promise.reject(new Error('IDE work prompt must be non-empty text.'));
    if (Buffer.byteLength(prompt, 'utf8') > this.maxPromptBytes) return Promise.reject(new Error('IDE work prompt exceeds the configured size limit.'));
    if (this.invocationCount >= this.maxInvocations) {
      return Promise.reject(new Error(`IDE host invocation limit exceeded (${this.maxInvocations}).`));
    }
    if (this.pending.size >= this.maxPending) return Promise.reject(new Error('IDE assignment queue is full.'));
    if (signal?.aborted) return Promise.reject(signal.reason || new Error('IDE work cancelled.'));

    const workId = crypto.randomUUID();
    const leaseToken = crypto.randomBytes(32).toString('base64url');
    const limit = timeoutMs ?? this.defaultTimeoutMs;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 3600000) return Promise.reject(new Error('Invalid IDE work timeout.'));
    this.invocationCount += 1;

    return new Promise((resolve, reject) => {
      const item = {
        workId,
        leaseToken,
        prompt,
        stage: {
          index: Number.isSafeInteger(stage.index) ? stage.index : null,
          id: String(stage.id || stage.name || 'UNKNOWN').slice(0, 100),
          name: String(stage.name || stage.id || 'ASEF task').slice(0, 160),
          agent: String(agentId || stage.agent || 'specialist').slice(0, 100)
        },
        task: task ? {
          id: String(task.id || '').slice(0, 160),
          title: String(task.title || task.description || '').slice(0, 300),
          targetFiles: Array.isArray(task.targetFiles) ? task.targetFiles.slice(0, 100) : []
        } : null,
        createdAt: new Date().toISOString(),
        deadline: Date.now() + limit,
        status: 'QUEUED',
        resolve,
        reject,
        timer: null,
        abortSignal: signal,
        abortHandler: null
      };

      item.timer = setTimeout(() => this._reject(item, new Error('IDE host did not complete the assigned work before its deadline.')), limit);
      item.timer.unref?.();
      if (signal) {
        item.abortHandler = () => this._reject(item, signal.reason || new Error('IDE work cancelled.'));
        signal.addEventListener('abort', item.abortHandler, { once: true });
      }
      this.pending.set(workId, item);
      this.queue.push(item);
      this._wakeWaiters();
    });
  }

  async nextWork(options = {}) {
    const waitMs = options.waitMs ?? 15000;
    if (!Number.isSafeInteger(waitMs) || waitMs < 0 || waitMs > 20000) {
      throw new Error('waitMs must be an integer from 0 to 20000.');
    }
    const immediate = this._takeWork();
    if (immediate) return immediate;
    if (this.run.status !== 'RUNNING') return { status: this.run.status, run: this.getStatus() };
    if (waitMs === 0) return { status: 'NO_WORK', run: this.getStatus() };

    if (this.waiters.length >= this.maxPending) throw new Error('Too many waiting IDE workers.');
    return new Promise(resolve => {
      const waiter = { resolve, timer: null };
      waiter.timer = setTimeout(() => {
        this.waiters = this.waiters.filter(entry => entry !== waiter);
        resolve({ status: this.run.status === 'RUNNING' ? 'NO_WORK' : this.run.status, run: this.getStatus() });
      }, waitMs);
      waiter.timer.unref?.();
      this.waiters.push(waiter);
      // Close the race between the initial queue check and waiter registration.
      const ready = this._takeWork();
      if (ready) {
        this.waiters = this.waiters.filter(entry => entry !== waiter);
        clearTimeout(waiter.timer);
        resolve(ready);
      }
    });
  }

  submitWork({ workId, leaseToken, content }) {
    if (typeof workId !== 'string' || typeof leaseToken !== 'string' || typeof content !== 'string') {
      throw new Error('workId, leaseToken, and content are required.');
    }
    if (Buffer.byteLength(content, 'utf8') > this.maxResponseBytes) throw new Error('IDE work output exceeds the configured size limit.');
    if (!content.trim()) throw new Error('IDE work output cannot be empty.');
    const item = this.pending.get(workId);
    if (!item || item.status !== 'DELIVERED') throw new Error('IDE work is unknown, expired, or already submitted.');
    if (Date.now() >= item.deadline) {
      this._reject(item, new Error('IDE assignment expired.'));
      throw new Error('IDE assignment expired.');
    }
    const supplied = Buffer.from(leaseToken);
    const expected = Buffer.from(item.leaseToken);
    if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) {
      throw new Error('IDE work lease token is invalid.');
    }

    this._cleanup(item);
    item.status = 'COMPLETED';
    this.pending.delete(workId);
    item.resolve({
      success: true,
      content,
      provider: 'ide-host',
      actualBackend: 'ide-host',
      model: null,
      usage: null,
      usageSource: 'host-session-unavailable',
      accountingSupported: false,
      executionProvider: this.host,
      requestId: workId,
      completionId: crypto.randomUUID(),
      finishReason: 'end_turn',
      refused: false
    });
    this._wakeWaiters();
    return { accepted: true, workId };
  }

  failWork({ workId, leaseToken, reason }) {
    if (typeof workId !== 'string' || typeof leaseToken !== 'string') throw new Error('workId and leaseToken are required.');
    const item = this.pending.get(workId);
    if (!item || item.status !== 'DELIVERED') throw new Error('IDE work is unknown, expired, or already submitted.');
    if (Date.now() >= item.deadline) {
      this._reject(item, new Error('IDE assignment expired.'));
      throw new Error('IDE assignment expired.');
    }
    const supplied = Buffer.from(leaseToken);
    const expected = Buffer.from(item.leaseToken);
    if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) {
      throw new Error('IDE work lease token is invalid.');
    }
    this._reject(item, new Error(`IDE host reported task failure: ${String(reason || 'No reason supplied').slice(0, 2000)}`));
    return { accepted: true, workId };
  }

  finishRun(result) {
    const blocked = result?.lifecycleState === 'BLOCKED' || result?.awaitingApproval === true ||
      ['BLOCKED', 'APPROVAL_REQUIRED', 'WORKSPACE VERIFIED'].includes(result?.releaseStatus);
    this.run.status = blocked ? 'BLOCKED' : (result?.success === true ? 'COMPLETED' : 'FAILED');
    this.run.result = result || null;
    this.run.error = result?.error || null;
    this.run.finishedAt = new Date().toISOString();
    for (const item of [...this.pending.values()]) {
      this._reject(item, new Error('ASEF run finished before this IDE work was submitted.'));
    }
    this._wakeWaiters();
    return this.getStatus();
  }

  failRun(error) {
    this.run.status = 'FAILED';
    this.run.error = String(error?.message || error || 'ASEF run failed').slice(0, 2000);
    this.run.finishedAt = new Date().toISOString();
    for (const item of [...this.pending.values()]) this._reject(item, new Error(this.run.error));
    this._wakeWaiters();
    return this.getStatus();
  }

  _takeWork() {
    while (this.queue.length) {
      const item = this.queue.shift();
      if (item.status !== 'QUEUED' || !this.pending.has(item.workId)) continue;
      if (Date.now() >= item.deadline) {
        this._reject(item, new Error('IDE assignment expired.'), false);
        continue;
      }
      item.status = 'DELIVERED';
      return {
        status: 'WORK',
        work: {
          workId: item.workId,
          leaseToken: item.leaseToken,
          createdAt: item.createdAt,
          deadline: new Date(item.deadline).toISOString(),
          stage: item.stage,
          task: item.task,
          prompt: item.prompt
        }
      };
    }
    return null;
  }

  _wakeWaiters() {
    while (this.waiters.length) {
      const waiter = this.waiters.shift();
      clearTimeout(waiter.timer);
      const ready = this._takeWork();
      waiter.resolve(ready || { status: this.run.status, run: this.getStatus() });
      if (!ready && this.run.status === 'RUNNING') break;
    }
  }

  _cleanup(item) {
    clearTimeout(item.timer);
    if (item.abortSignal && item.abortHandler) item.abortSignal.removeEventListener('abort', item.abortHandler);
  }

  _reject(item, error, notify = true) {
    if (!this.pending.has(item.workId)) return;
    this._cleanup(item);
    item.status = 'FAILED';
    this.pending.delete(item.workId);
    this.queue = this.queue.filter(queued => queued !== item);
    item.reject(error);
    if (notify) this._wakeWaiters();
  }

  close(reason = 'IDE host bridge closed') {
    this.failRun(new Error(reason));
  }
}

// One process, one current native-editor batch. A receipt is a worker reply
// only. The caller must still inspect files, run checks and checkpoint.
function createEditorBatch(projectDir, options = {}) {
  const context = require('../editor/workflow').getEditorContext(projectDir);
  if (context.status !== 'ACTIVE' || context.currentStage !== 4 || context.stale.length || !context.readyBatch.length) {
    throw new Error('No current editor implementation batch.');
  }
  const bridge = new IdeAgentBridge({ host: options.host, timeoutMs: options.timeoutMs,
    maxInvocations: context.readyBatch.length, maxPending: context.readyBatch.length });
  bridge.beginRun();
  const tasks = context.readyBatch.map(task => bridge.request({
    prompt: JSON.stringify({ goal: context.goal, requirements: task.requirementIds, skills: task.skills,
      checks: task.checks, files: task.files }),
    stage: context.stage, task: { id: task.id, targetFiles: task.files }, signal: options.signal
  }));
  const completion = Promise.allSettled(tasks).then(results => {
    bridge.finishRun({ success: results.every(item => item.status === 'fulfilled') });
    return results.map((result, index) => ({ taskId: context.readyBatch[index].id, result }));
  });
  return { bridge, completion };
}

module.exports = { IdeAgentBridge, createEditorBatch };
