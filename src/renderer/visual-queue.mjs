// Serialize requests before starting the model timeout. A rejected job must not
// poison the next one, and a cancelled capture must never run on another PDF.
export function createVisualQueue() {
  const jobs = new Map();
  let tail = Promise.resolve();
  return {
    add(job, changed) {
      jobs.set(job.id, job);
      changed([...jobs.values()]);
      const execute = async () => {
        if (!jobs.has(job.id)) return;
        try { await job.start(); }
        finally { if (jobs.delete(job.id)) changed([...jobs.values()]); }
      };
      tail = tail.then(execute, execute);
      return tail;
    },
    cancel(id, changed) {
      for (const [key, job] of jobs) {
        if (id && id !== key) continue;
        jobs.delete(key);
        job.cancel();
      }
      changed([...jobs.values()]);
    },
  };
}
