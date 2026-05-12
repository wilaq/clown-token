// Bounded-concurrency executor for async tasks. Used by 03/04/06 to keep the
// local replica saturated without blowing past its concurrent-ingress capacity.
//
// Usage:
//   const pool = createPool(50);
//   const results = await Promise.all(tasks.map((t) => pool.run(() => doIt(t))));

export function createPool(maxInFlight) {
  let inFlight = 0;
  const queue = [];

  function tryNext() {
    if (inFlight >= maxInFlight) return;
    const next = queue.shift();
    if (!next) return;
    inFlight++;
    next.fn().then(
      (v) => {
        inFlight--;
        next.resolve(v);
        tryNext();
      },
      (e) => {
        inFlight--;
        next.reject(e);
        tryNext();
      },
    );
  }

  return {
    run(fn) {
      return new Promise((resolve, reject) => {
        queue.push({ fn, resolve, reject });
        tryNext();
      });
    },
    get inFlight() {
      return inFlight;
    },
    get queued() {
      return queue.length;
    },
  };
}
