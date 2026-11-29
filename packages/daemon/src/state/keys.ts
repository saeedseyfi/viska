// The daemon's keypair (key.json) and the recorded keys of other identities (known.json).
import { b64url, fromB64url, generateKeypair, keypairFromSeed, VERSION, type Keypair } from "@viska/protocol";
import { readJson, writeJson } from "./files";

/** Loads the daemon's keypair, making it on the first start. */
export function loadOrCreateKeypair(path: string): Keypair {
  const k = readJson<{ v: number; seed: string }>(path);
  if (k) return keypairFromSeed(fromB64url(k.seed));
  const kp = generateKeypair();
  writeJson(path, { v: VERSION, seed: b64url(kp.secretKey), public_key: b64url(kp.publicKey) });
  return kp;
}

/** Keys recorded the first time an identity is seen (docs/explanation/system-design.md, identity and trust). */
export class KnownKeys {
  private keys: Record<string, string>;

  constructor(private path: string) {
    this.keys = readJson<Record<string, string>>(path) ?? {};
  }

  /** Records a key unless one is recorded already. */
  record(identity: string, key: string): void {
    if (this.keys[identity] !== undefined) return;
    this.keys[identity] = key;
    writeJson(this.path, this.keys);
  }

  /** Whether `key` is acceptable for `identity`: nothing recorded yet, or the same key. */
  accepts(identity: string, key: string): boolean {
    const k = this.keys[identity];
    return k === undefined || k === key;
  }
}
