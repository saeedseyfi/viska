// The daemon's keypair (key.json) and the recorded keys of other identities (known.json).
import { b64url, fromB64url, generateKeypair, keypairFromSeed, VERSION, type Keypair } from "@viska/protocol";
import type { Store } from "./store";

/** Loads the daemon's keypair, making it on the first start. */
export function loadOrCreateKeypair(store: Store): Keypair {
  const k = store.readJson<{ v: number; seed: string }>("key.json");
  if (k) return keypairFromSeed(fromB64url(k.seed));
  const kp = generateKeypair();
  store.writeJson({ v: VERSION, seed: b64url(kp.secretKey), public_key: b64url(kp.publicKey) }, "key.json");
  return kp;
}

/** Keys recorded the first time an identity is seen (system design: identity and trust). */
export class KnownKeys {
  private keys: Record<string, string>;

  constructor(private store: Store) {
    this.keys = store.readJson<Record<string, string>>("known.json") ?? {};
  }

  get(identity: string): string | undefined {
    return this.keys[identity];
  }

  /** Records a key unless one is recorded already. */
  record(identity: string, key: string): void {
    if (this.keys[identity] !== undefined) return;
    this.keys[identity] = key;
    this.store.writeJson(this.keys, "known.json");
  }

  /** Whether `key` is acceptable for `identity`: nothing recorded yet, or the same key. */
  accepts(identity: string, key: string): boolean {
    const k = this.keys[identity];
    return k === undefined || k === key;
  }
}
