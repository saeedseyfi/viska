// A pipe carries frames, text or binary, between two ends, in order, until either end closes it.

export type Frame = string | Uint8Array;

/** The close code for an orderly end (RFC 6455, 7.4.1). */
export const CLOSE_NORMAL = 1000;

export interface PipeHandlers {
  frame(f: Frame): void;
  /** Called once, on both ends, whichever end closed or failed. */
  close(code: number, reason: string): void;
}

export interface Pipe {
  /** Sends a frame. Returns false, and sends nothing, when the pipe is closed. */
  send(f: Frame): boolean;
  /** Closes the pipe. Frames sent before arrive first. */
  close(code?: number, reason?: string): void;
  /** Sets the handlers. What arrived before is delivered then, in order. */
  listen(h: PipeHandlers): void;
}

/** Collects events until handlers are set, then passes them on. */
export class Inbound {
  private handlers: PipeHandlers | null = null;
  private queue: (["frame", Frame] | ["close", number, string])[] = [];
  private ended = false;

  listen(h: PipeHandlers) {
    this.handlers = h;
    for (const e of this.queue.splice(0)) this.dispatch(e);
  }

  frame(f: Frame) {
    if (this.ended) return;
    this.push(["frame", f]);
  }

  close(code: number, reason: string) {
    if (this.ended) return;
    this.ended = true;
    this.push(["close", code, reason]);
  }

  private push(e: ["frame", Frame] | ["close", number, string]) {
    if (this.handlers) this.dispatch(e);
    else this.queue.push(e);
  }

  private dispatch(e: ["frame", Frame] | ["close", number, string]) {
    if (e[0] === "frame") this.handlers!.frame(e[1]);
    else this.handlers!.close(e[1], e[2]);
  }
}
