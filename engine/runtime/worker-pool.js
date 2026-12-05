/**
 * Worker Pool & Bounded Concurrent Executor
 * Executes DAG batches with strict concurrency caps, AbortSignal cancellation,
 * deadline timeouts, transactional lease claiming, and expired lease recovery.
 */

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

    const runWorker = async (workerIdx) => {
      const workerId = `worker-${workerIdx}-${process.pid}`;

      while (nextIndex < tasks.length) {
        if (abortSignal && abortSignal.aborted) {
          throw new Error('Pipeline execution aborted via cancellation signal');
        }

        const currentIndex = nextIndex++;
        const task = tasks[currentIndex];
        let leaseAcquired = false;
        let claim = null;

        if (this.taskRepository) {
          claim = this.taskRepository.claimLease(task.id, workerId, task.lease_ttl_ms || 300000);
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

        const leaseCtx = claim ? { workerId, fenceToken: claim.fenceToken, lease: claim.lease } : { workerId, fenceToken: null };
        try {
          results[currentIndex] = await handlerFn(task, workerId, leaseCtx);
        } finally {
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

    await Promise.all(workers);
    return results;
  }
}

module.exports = {
  WorkerPool
};
