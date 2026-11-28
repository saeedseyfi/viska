// The client end of a pipe over a WebSocket (RFC 6455), with the runtime's standard WebSocket.
import { CLOSE_NORMAL, Inbound, type Frame, type Pipe, type PipeHandlers } from "./pipe";

/** Reported, never sent: the connection ended without a close frame (RFC 6455, 7.4.1). */
const CLOSE_ABNORMAL = 1006;

export function dialWebSocket(url: string): Pipe {
  const ws = new WebSocket(url);
  ws.binaryType = "arraybuffer";
  const inbound = new Inbound();
  const pending: Frame[] = [];
  let closed = false;

  const finish = (code: number, reason: string) => {
    closed = true;
    inbound.close(code, reason);
  };

  ws.addEventListener("open", () => {
    for (const f of pending.splice(0)) ws.send(f);
  });
  ws.addEventListener("message", (e: MessageEvent) =>
    inbound.frame(typeof e.data === "string" ? e.data : new Uint8Array(e.data as ArrayBuffer)),
  );
  ws.addEventListener("close", (e: CloseEvent) => finish(e.code, e.reason));
  ws.addEventListener("error", () => {
    finish(CLOSE_ABNORMAL, "error");
    ws.close();
  });

  return {
    send(f) {
      if (closed) return false;
      if (ws.readyState === WebSocket.CONNECTING) pending.push(f);
      else if (ws.readyState === WebSocket.OPEN) ws.send(f);
      else return false;
      return true;
    },
    close(code = CLOSE_NORMAL, reason = "") {
      if (closed) return;
      ws.close(code, reason);
      finish(code, reason);
    },
    listen(h: PipeHandlers) {
      inbound.listen(h);
    },
  };
}
