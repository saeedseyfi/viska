import { xsalsa20poly1305 } from "@noble/ciphers/salsa";
import { ed25519 } from "@noble/curves/ed25519";
import { sha256 as nobleSha256 } from "@noble/hashes/sha2";
import { concat } from "./encoding";

export const NONCE_LENGTH = 24;
export const TAG_LENGTH = 16;
export const SEAL_OVERHEAD = NONCE_LENGTH + TAG_LENGTH;

export function randomBytes(n: number): Uint8Array {
  const out = new Uint8Array(n);
  crypto.getRandomValues(out);
  return out;
}

export const sha256 = (data: Uint8Array): Uint8Array => nobleSha256(data);

/** An incremental SHA-256, for files hashed chunk by chunk. */
export const sha256Hasher = () => nobleSha256.create();

/** seal(key, plaintext): a fresh random 24-byte nonce followed by secretbox(plaintext, nonce, key). */
export function seal(key: Uint8Array, plaintext: Uint8Array, nonce = randomBytes(NONCE_LENGTH)): Uint8Array {
  if (key.length !== 32) throw new Error("key must be 32 bytes");
  if (nonce.length !== NONCE_LENGTH) throw new Error("nonce must be 24 bytes");
  return concat(nonce, xsalsa20poly1305(key, nonce).encrypt(plaintext));
}

/** Opens a sealed box. Returns null when it cannot be opened. */
export function open(key: Uint8Array, box: Uint8Array): Uint8Array | null {
  if (key.length !== 32 || box.length < SEAL_OVERHEAD) return null;
  try {
    return xsalsa20poly1305(key, box.subarray(0, NONCE_LENGTH)).decrypt(box.subarray(NONCE_LENGTH));
  } catch {
    return null;
  }
}

export interface Keypair {
  /** The 32-byte Ed25519 seed. */
  secretKey: Uint8Array;
  publicKey: Uint8Array;
}

export function keypairFromSeed(seed: Uint8Array): Keypair {
  if (seed.length !== 32) throw new Error("seed must be 32 bytes");
  return { secretKey: seed, publicKey: ed25519.getPublicKey(seed) };
}

export const generateKeypair = (): Keypair => keypairFromSeed(randomBytes(32));

export const sign = (secretKey: Uint8Array, message: Uint8Array): Uint8Array => ed25519.sign(message, secretKey);

export function verify(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean {
  if (publicKey.length !== 32 || signature.length !== 64) return false;
  try {
    return ed25519.verify(signature, message, publicKey, { zip215: false });
  } catch {
    return false;
  }
}
