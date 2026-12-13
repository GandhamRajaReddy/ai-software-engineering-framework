'use strict';

const { randomUUID } = require('node:crypto');

const MAX_RESULT_BYTES = 2 * 1024 * 1024;
const MAX_PENDING_ASSIGNMENTS = 4;

class IdeHostExecutionBridge {
  constructor({ host = 'unknown', timeoutMs = 20 * 60 * 1000, maxPending = MAX_PENDING_ASSIGNMENTS } = {}) {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 60 * 60 * 1000) {
      throw new Error('IDE assignment timeout must be between 1 second and 1 hour.');
    }
    if (!Number.isSafeInteger(maxPending) || maxPending < 1 || maxPending > 16) {
      throw new Error('IDE pending assignment limit must be between 1 and 16.');
    }
    this.host = String(host || 'unknown').slice(0, 40);
    this.timeoutMs = timeoutMs;
    this.maxPending = maxPending;
    this.pending = new Map();
    this.queue = [];
    this.waiters = [];
    this.closed = false;
  }

  dispatch({ stage, task = null, agentId = null, prompt, skills = [], abortSignal = null } = {}) {
    if (this.closed) return Promise.reject(new Error('IDE host bridge is closed.'));
    if (typeof prompt !== 'string' || !prompt.trim()) {
      return Promise.reject(new Error('IDE host dispatch requires a non-empty specialist prompt.'));
    }
    if (Buffer.byteLength(prompt, 'utf8') > MAX_RESULT_BYTES) {
      return Promise.reject(new Error('IDE specialist prompt exceeds the 2 MiB transport limit.'));
    }
    if (this.pending.size >= this.maxPending) {
      return Promise.reject(new Error('IDE host assignment queue is full; complete the active assignment first.'));
    }
    abortSignal?.throwIfAborted();

    const assignmentId = randomUUID();
    const createdAt = new Date().toISOString();
    let resolveDispatch;
    let rejectDispatch;
    const completion = new Promise((resolve, reject) => {
      resolveDispatch = resolve;
      rejectDispatch = reject;
    });
    const assignment = {
      assignmentId,
      createdAt,
      deadlineAt: new Date(Date.now() + this.timeoutMs).toISOString(),
      host: this.host,
      stage: stage ? { index: stage.index ?? null, id: stage.id || null, name: stage.name || null } : null,
      task: task ? {
        id: task.id || task.task_id || null,
        name: task.name || task.title || null,
        targetFiles: task.targetFiles || task.target_files || [],
        assignedAgent: task.assignedAgent || task.assigned_agent || agentId || null
      } : null,
      agentId: agentId || task?.assignedAgent || task?.assigned_agent || stage?.agent || null,
      skills: Array.isArray(skills) ? skills.slice(0, 32) : [],
      prompt
    };

    const entry = {
      assignment,
      resolve: resolveDispatch,
      reject: rejectDispatch,
      abortSignal,
      abortHandler: null,
      timer: null,
      settled: false
    };
    entry.timer = setTimeout(() => {
      this._reject(entry, new Error('IDE host did not submit assignment ' + assignmentId + ' before its deadline.'));
    }, this.timeoutMs);
    entry.timer.unref?.();
    if (abortSignal) {
      entry.abortHandler = () => this._reject(entry, abortSignal.reason || new Error('IDE assignment cancelled.'));
      abortSignal.addEventListener('abort', entry.abortHandler, { once: true });
    }

    this.pending.set(assignmentId, entry);
    this._enqueue(entry);
    return completion;
  }

  _enqueue(entry) {
    while (this.waiters.length) {
      const waiter = this.waiters.shift();
      if (waiter.settled) continue;
      clearTimeout(waiter.timer);
      waiter.settled = true;
      waiter.resolve({ status: 'assignment', assignment: entry.assignment });
      return;
    }
    this.queue.push(entry);
  }

  _reject(entry, error) {
    if (!entry || entry.settled) return false;
    entry.settled = true;
    clearTimeout(entry.timer);
    if (entry.abortSignal && entry.abortHandler) {
      entry.abortSignal.removeEventListener('abort', entry.abortHandler);
    }
    this.pending.delete(entry.assignment.assignmentId);
    this.queue = this.queue.filter(item => item !== entry);
    entry.reject(error instanceof Error ? error : new Error(String(error)));
    return true;
  }

  _resolve(entry, response) {
    if (!entry || entry.settled) return false;
    entry.settled = true;
    clearTimeout(entry.timer);
    if (entry.abortSignal && entry.abortHandler) {
      entry.abortSignal.removeEventListener('abort', entry.abortHandler);
    }
    this.pending.delete(entry.assignment.assignmentId);
    this.queue = this.queue.filter(item => item !== entry);
    entry.resolve(response);
    return true;
  }

  async nextAssignment(waitMs = 10000) {
    if (!Number.isSafeInteger(waitMs) || waitMs < 0 || waitMs > 30000) {
      throw new Error('waitMs must be an integer between 0 and 30000.');
    }
    while (this.queue.length) {
      const entry = this.queue.shift();
      if (entry && !entry.settled) return { status: 'assignment', assignment: entry.assignment };
    }
    if (this.closed) return { status: 'closed', reason: 'IDE host bridge is closed.' };
    if (waitMs === 0) return { status: 'idle', retryAfterMs: 1000 };

    return new Promise(resolve => {
      const waiter = { resolve, timer: null, settled: false };
      waiter.timer = setTimeout(() => {
        waiter.settled = true;
        this.waiters = this.waiters.filter(item => item !== waiter);
        resolve({ status: 'idle', retryAfterMs: 1000 });
      }, waitMs);
      waiter.timer.unref?.();
      this.waiters.push(waiter);
    });
  }

  submitResult(assignmentId, content) {
    if (typeof assignmentId !== 'string' || !assignmentId.trim()) {
      throw new Error('assignmentId is required.');
    }
    if (typeof content !== 'string' || !content.trim()) {
      throw new Error('content must be a non-empty string.');
    }
    if (Buffer.byteLength(content, 'utf8') > MAX_RESULT_BYTES) {
      throw new Error('IDE assignment result exceeds the 2 MiB transport limit.');
    }
    const entry = this.pending.get(assignmentId);
    if (!entry || entry.settled) {
      throw new Error('Assignment is unknown, expired, already submitted, or belongs to another IDE session.');
    }
    const response = {
      success: true,
      content,
      provider: 'ide-host',
      actualBackend: 'ide-host',
      model: null,
      usage: null,
      usageSource: 'host-unreported',
      accountingSupported: false,
      executionProvider: this.host,
      finishReason: 'stop',
      refused: false,
      isMock: false
    };
    this._resolve(entry, response);
    return { accepted: true, assignmentId, host: this.host, accounting: 'HOST_MANAGED_USAGE_NOT_EXPOSED' };
  }

  getStatus() {
    return {
      host: this.host,
      queuedAssignments: this.queue.filter(item => !item.settled).length,
      pendingAssignments: this.pending.size,
      waitingAgents: this.waiters.filter(item => !item.settled).length,
      closed: this.closed
    };
  }

  close(reason = 'IDE host bridge closed.') {
    if (this.closed) return;
    this.closed = true;
    for (const entry of [...this.pending.values()]) this._reject(entry, new Error(reason));
    for (const waiter of this.waiters.splice(0)) {
      clearTimeout(waiter.timer);
      if (!waiter.settled) {
        waiter.settled = true;
        waiter.resolve({ status: 'closed', reason });
      }
    }
  }
}

module.exports = { IdeHostExecutionBridge, MAX_RESULT_BYTES };
