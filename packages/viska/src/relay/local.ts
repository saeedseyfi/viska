// The local relay: a RelayHub inside the daemon, reached over an in-memory pipe (F12).
import type { Transport } from "../daemon/transport";
import { RelayHub } from "./hub";

export class LocalRelay {
  readonly hub = new RelayHub();

  dial(threadId: string): Transport {
    let open = true;
    const t: Transport = {
      onText: () => {},
      onBinary: () => {},
      onClose: () => {},
      send(data) {
        if (!open) return;
        const copy = typeof data === "string" ? data : data.slice();
        queueMicrotask(() => {
          if (!open) return;
          if (typeof copy === "string") conn.text(copy);
          else conn.binary(copy);
        });
      },
      close() {
        if (!open) return;
        open = false;
        queueMicrotask(() => {
          conn.closed();
          t.onClose();
        });
      },
    };
    const conn = this.hub.connect(threadId, {
      send(data) {
        if (!open) throw new Error("closed");
        const copy = typeof data === "string" ? data : data.slice();
        queueMicrotask(() => {
          if (!open) return;
          if (typeof copy === "string") t.onText(copy);
          else t.onBinary(copy);
        });
      },
      close() {
        if (!open) return;
        // Deliver what was sent before the close, as a WebSocket does.
        queueMicrotask(() => {
          if (!open) return;
          open = false;
          t.onClose();
        });
      },
    });
    return t;
  }
}
