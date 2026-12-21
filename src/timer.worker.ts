/* High-reliability heartbeat Web Worker (less throttled in background tabs) */
let timerId: number | null = null;

self.onmessage = (event: MessageEvent<{ type: 'start' | 'stop' }>) => {
  const { type } = event.data;
  if (type === 'start') {
    if (timerId !== null) self.clearInterval(timerId);
    self.postMessage({ type: 'tick', now: Date.now() });
    timerId = self.setInterval(() => {
      self.postMessage({ type: 'tick', now: Date.now() });
    }, 250);
  } else if (type === 'stop') {
    if (timerId !== null) {
      self.clearInterval(timerId);
      timerId = null;
    }
  }
};
