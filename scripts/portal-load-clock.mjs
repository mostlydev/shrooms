// The same monotonic host clock in each process, in milliseconds.
export const now = () => Number(process.hrtime.bigint()) / 1e6;

// Record the worst excess over a 10 ms timer interval since the last sample.
// Include a currently delayed timer even if it has not run yet.
export function loopDelay() {
  const interval = 10;
  let last = now(), worst = 0, at = null;
  function observe(time) {
    const delay = time - last - interval;
    if (delay > worst) {
      worst = delay;
      at = time;
    }
  }
  const timer = setInterval(() => {
    const time = now();
    observe(time);
    last = time;
  }, interval);
  timer.unref();
  return () => {
    observe(now());
    const result = { ms: worst, at };
    worst = 0;
    at = null;
    return result;
  };
}
