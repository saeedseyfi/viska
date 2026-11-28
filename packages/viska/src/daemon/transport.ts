// A client pipe to a relay: the in-memory local pipe or a WebSocket.
import { threadSocketUrl } from "../wire/thread";

export interface Transport {
  send(data: string | Uint8Array): void;
  close(): void;
  onText: (s: string) => void;
  onBinary: (b: Uint8Array) => void;
  /** Called once when the pipe is closed or fails, from either side. */
  onClose: () => void;
}

/** Opens a WebSocket to a server or Cloudflare relay. */
export function dialWebSocket(relay: string, threadId: string): Transport {
  const ws = new WebSocket(threadSocketUrl(relay, threadId));
  ws.binaryType = "arraybuffer";
  let closed = false;
  const pending: (string | Uint8Array)[] = [];
  const t: Transport = {
    onText: () => {},
    onBinary: () => {},
    onClose: () => {},
    send(data) {
      if (closed) return;
      if (ws.readyState === WebSocket.CONNECTING) pending.push(data);
      else if (ws.readyState === WebSocket.OPEN) ws.send(data);
    },
    close() {
      finish();
      try {
        ws.close(1000);
      } catch {}
    },
  };
  const finish = () => {
    if (closed) return;
    closed = true;
    t.onClose();
  };
  ws.onopen = () => {
    for (const d of pending.splice(0)) ws.send(d);
  };
  ws.onmessage = (e) => {
    if (closed) return;
    if (typeof e.data === "string") t.onText(e.data);
    else t.onBinary(new Uint8Array(e.data as ArrayBuffer));
  };
  ws.onclose = finish;
  ws.onerror = () => {
    finish();
    try {
      ws.close();
    } catch {}
  };
  return t;
}
