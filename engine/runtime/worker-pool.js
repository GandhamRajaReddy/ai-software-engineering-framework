/**
 * Worker Pool & Bounded Concurrent Executor
 * Executes DAG batches with strict concurrency caps, AbortSignal cancellation,
 * deadline timeouts, transactional lease claiming, and expired lease recovery.
 */

const { randomUUID } = require('node:crypto');
const { types } = require('node:util');

class WorkerPool {
  constructor(options = {}) {
    this.concurrencyLimit = Math.max(1, options.concurrencyLimit || 2);
    this.taskRepository = options.taskRepository || null;
  }

  /**
   * Executes a list of tasks with bounded concurrency and cancellation support
   */
  async executeBatch(tasks, handlerFn, options = {}) {
    const limit = Math.max(1, options.concurrencyLimit || this.concurrencyLimit);
    const abortSignal = options.abortSignal || null;
    const results = new Array(tasks.length);
    let nextIndex = 0;

    if (this.taskRepository) {
      this.taskRepository.reclaimExpiredLeases();
    }

    const batchId = randomUUID();
    const runWorker = async (workerIdx) => {
      const workerId = `worker-${workerIdx}-${process.pid}-${batchId}`;

      while (nextIndex < tasks.length) {
        if (abortSignal && abortSignal.aborted) {
          throw new Error('PIPELINE_ABORTED: worker batch cancelled.');
        }

        const currentIndex = nextIndex++;
        const task = tasks[currentIndex];
        let leaseAcquired = false;
        let claim = null;
        const leaseTtlMs = task.lease_ttl_ms ?? this.taskRepository?.defaultLeaseTtlMs ?? 300000;

        if (this.taskRepository) {
          claim = this.taskRepository.claimLease(task.id, workerId, leaseTtlMs);
          if (!claim.acquired) {
            results[currentIndex] = {
              taskId: task.id,
              success: false,
              error: claim.reason
            };
            continue;
          }
          leaseAcquired = true;
        }

        const leaseAbort = new AbortController();
        const signal = abortSignal ? AbortSignal.any([abortSignal, leaseAbort.signal]) : leaseAbort.signal;
        let heartbeat = null;
        const stopHeartbeat = () => { clearInterval(heartbeat); heartbeat = null; };
        const loseLease = reason => {
          const error = new Error(`[Stale Worker Rejected] ${reason?.message || reason}`,
            reason instanceof Error ? { cause: reason } : undefined);
          error.code = 'ASEF_TASK_LEASE_LOST';
          if (!leaseAbort.signal.aborted) leaseAbort.abort(error);
          stopHeartbeat();
          return leaseAbort.signal.reason;
        };
        const assertLeaseOwned = () => {
          signal.throwIfAborted();
          if (claim) {
            try {
              const check = this.taskRepository.verifyLease(task.id, workerId, claim.fenceToken);
              if (!check.valid) throw new Error(check.reason);
            } catch (error) {
              throw loseLease(error);
            }
          }
        };
        const leaseCtx = { workerId, fenceToken: claim?.fenceToken ?? null,
          ...(claim ? { lease: claim.lease } : {}), signal, assertLeaseOwned,
          withLease: syncFn => {
            signal.throwIfAborted();
            if (typeof syncFn !== 'function' || types.isAsyncFunction(syncFn)) {
              throw new Error('A lease-held commit requires a synchronous callback.');
            }
            try {
              const commit = assertOwnership => syncFn(() => { signal.throwIfAborted(); assertOwnership?.(); });
              const value = claim ? this.taskRepository.withLease(task.id, workerId, claim.fenceToken, commit) : commit();
              if (value && typeof value.then === 'function') throw new Error('A lease-held commit requires a synchronous result.');
              return value;
            } catch (error) {
              if (error.code === 'ASEF_TASK_LEASE_LOST') throw loseLease(error);
              throw error;
            }
          } };
        signal.addEventListener('abort', stopHeartbeat, { once: true });
        if (claim) {
          heartbeat = setInterval(() => {
            if (signal.aborted) { stopHeartbeat(); return; }
            try {
              const renewed = this.taskRepository.renewLease(task.id, workerId, claim.fenceToken, leaseTtlMs);
              if (!renewed.renewed) throw new Error(renewed.reason);
              leaseCtx.lease = renewed.lease;
            } catch (error) {
              loseLease(error);
            }
          }, Math.max(1, Math.min(5000, Math.floor(leaseTtlMs / 3))));
        }
        try {
          assertLeaseOwned();
          results[currentIndex] = await handlerFn(task, workerId, leaseCtx);
          assertLeaseOwned();
        } finally {
          stopHeartbeat();
          signal.removeEventListener('abort', stopHeartbeat);
          if (this.taskRepository && leaseAcquired) {
            this.taskRepository.releaseLease(task.id, workerId, claim ? claim.fenceToken : null);
          }
        }
      }
    };

    const workers = [];
    for (let i = 0; i < Math.min(limit, tasks.length); i++) {
      workers.push(runWorker(i));
    }

    const settled = await Promise.allSettled(workers);
    const failure = settled.find(result => result.status === 'rejected');
    if (failure) throw failure.reason;
    return results;
  }
}

module.exports = {
  WorkerPool
};
