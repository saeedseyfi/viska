// A scripted thread member that speaks the wire protocol directly, so tests can misbehave on purpose.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { dialWebSocket, type Pipe } from "@viska/transport";
import {
  b64url,
  CHUNK_SIZE,
  fromB64url,
  generateKeypair,
  hex,
  identityOf,
  keypairFromSeed,
  makeHello,
  newId,
  nowRfc3339,
  openMessage,
  parseControl,
  sealMessage,
  sha256,
  threadSocketUrl,
  type Control,
  type Header,
  type Keypair,
  type Message,
  type ThreadFile,
} from "@viska/protocol";
import { until } from "./helpers";

export function readThreadFile(home: string, name: string): ThreadFile {
  return JSON.parse(readFileSync(join(home, "threads", `${name}.thread`), "utf8"));
}

/** The keypair of a daemon, to forge messages that come from its own members. */
export function readDaemonKey(home: string): Keypair {
  return keypairFromSeed(fromB64url(JSON.parse(readFileSync(join(home, "key.json"), "utf8")).seed));
}

export class ScriptedPeer {
  readonly identity: string;
  readonly threadKey: Uint8Array;
  controls: Control[] = [];
  messages: Message[] = [];
  closed = false;
  /** Called for each message that opens. */
  onMessage: (m: Message) => void = () => {};
  private t!: Pipe;
  private delivered: ((to: string[]) => void)[] = [];

  constructor(
    readonly relay: string,
    readonly thread: ThreadFile,
    handle: string,
    readonly kp: Keypair = generateKeypair(),
  ) {
    this.identity = identityOf(handle, kp.publicKey);
    this.threadKey = fromB64url(thread.key);
  }

  static async join(relay: string, thread: ThreadFile, handle: string, kp?: Keypair): Promise<ScriptedPeer> {
    const p = new ScriptedPeer(relay, thread, handle, kp);
    p.connect();
    await until(() => p.controls.some((c) => c.type === "admitted"));
    return p;
  }

  connect() {
    this.closed = false;
    this.t = dialWebSocket(threadSocketUrl(this.relay, this.thread.thread_id));
    this.t.listen({
      frame: (f) => {
        if (typeof f !== "string") {
          const r = openMessage(this.threadKey, this.thread.thread_id, f);
          if (r.ok) {
            this.messages.push(r.message);
            this.onMessage(r.message);
          }
          return;
        }
        const c = parseControl(f);
        if (!c) return;
        this.controls.push(c);
        if (c.type === "challenge")
          this.t.send(JSON.stringify(makeHello(this.thread.thread_id, c.nonce, this.identity, this.kp.publicKey, this.kp.secretKey)));
        if (c.type === "delivered") this.delivered.shift()?.(c.to);
      },
      close: () => (this.closed = true),
    });
  }

  close() {
    this.t.close();
    this.closed = true;
  }

  header(type: Header["type"], body: unknown, over: Partial<Header> = {}): Header {
    return {
      v: 1,
      id: newId(),
      thread: this.thread.thread_id,
      from: this.identity,
      key: b64url(this.kp.publicKey),
      sent_at: nowRfc3339(),
      type,
      body,
      ...over,
    } as Header;
  }

  /** Sends a header as one frame and resolves with the relay's delivery report. */
  sendHeader(h: Header, payload: Uint8Array = new Uint8Array(), signer = this.kp.secretKey): Promise<string[]> {
    return this.sendRaw(sealMessage(this.threadKey, h, payload, signer));
  }

  sendRaw(frame: Uint8Array): Promise<string[]> {
    return new Promise((resolve) => {
      this.delivered.push(resolve);
      this.t.send(frame);
    });
  }

  text(text: string, over: Partial<Header> = {}) {
    const h = this.header("text", { text }, over);
    return { header: h, sent: this.sendHeader(h) };
  }

  /** Announces files. Returns the header and the file entries. */
  async announce(files: { data: Uint8Array; name?: string; sha256?: string }[], text = "") {
    const entries = files.map((f) => ({
      id: newId(),
      size: f.data.length,
      sha256: f.sha256 ?? hex(sha256(f.data)),
      ...(f.name && { name: f.name }),
    }));
    const h = this.header("files", { text, files: entries });
    const to = await this.sendHeader(h);
    return { header: h, entries, to };
  }

  chunk(file: string, offset: number, payload: Uint8Array) {
    return this.sendHeader(this.header("chunk", { file, offset }), payload);
  }

  /** Sends every chunk of a file, in order. */
  async sendFile(file: string, data: Uint8Array) {
    for (let o = 0; o < data.length; o += CHUNK_SIZE) await this.chunk(file, o, data.subarray(o, Math.min(o + CHUNK_SIZE, data.length)));
  }

  ack(file: string, received: number, error?: string) {
    return this.sendHeader(this.header("ack", { file, received, ...(error && { error }) }));
  }

  /** Acknowledges every chunk as it arrives, like a well-behaved receiver. */
  autoAck() {
    this.onMessage = (m) => {
      if (m.header.type !== "chunk") return;
      void this.ack(m.header.body.file, m.header.body.offset + m.payload.length);
    };
  }

  /** The bytes received for a file, joined in order. */
  assembled(file: string): Uint8Array {
    const chunks = this.of("chunk").filter((m) => (m.header.body as { file: string }).file === file);
    const total = chunks.reduce((n, m) => n + m.payload.length, 0);
    const out = new Uint8Array(total);
    for (const m of chunks) out.set(m.payload, (m.header.body as { offset: number }).offset);
    return out;
  }

  of(type: Header["type"]): Message[] {
    return this.messages.filter((m) => m.header.type === type);
  }

  acks(file?: string) {
    return this.of("ack").filter((m) => !file || (m.header.body as { file: string }).file === file);
  }
}

export function randomData(n: number): Uint8Array {
  const out = new Uint8Array(n);
  for (let o = 0; o < n; o += 65_536) crypto.getRandomValues(out.subarray(o, Math.min(o + 65_536, n)));
  return out;
}
