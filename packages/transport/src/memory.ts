// Two ends of an in-memory pipe, delivering asynchronously like a socket would.
import { Inbound, type Frame, type Pipe, type PipeHandlers } from "./pipe";

export const CLOSE_NORMAL = 1000;

export function memoryPipePair(): [Pipe, Pipe] {
  const inbound = [new Inbound(), new Inbound()] as const;
  let closed = false;
  // One queue for both directions keeps frames and the close in the order they happened.
  const later = (fn: () => void) => queueMicrotask(fn);

  const end = (self: 0 | 1): Pipe => {
    const other = (1 - self) as 0 | 1;
    return {
      get closed() {
        return closed;
      },
      send(f: Frame) {
        if (closed) return false;
        const copy = typeof f === "string" ? f : f.slice();
        later(() => inbound[other].frame(copy));
        return true;
      },
      close(code = CLOSE_NORMAL, reason = "") {
        if (closed) return;
        closed = true;
        later(() => {
          inbound[other].close(code, reason);
          inbound[self].close(code, reason);
        });
      },
      listen(h: PipeHandlers) {
        inbound[self].listen(h);
      },
    };
  };
  return [end(0), end(1)];
}
