import { beforeAll, describe, expect, test } from "bun:test";
import sodium from "libsodium-wrappers";
import {
  b64url,
  checkHello,
  concat,
  fromB64url,
  fromHex,
  hex,
  identityOf,
  keypairFromSeed,
  open,
  openInvite,
  openMessage,
  parseInviteLink,
  seal,
  sealInvite,
  sealMessage,
  utf8,
} from "viska/wire";
import vectors from "../vectors/vectors.json";

const now = Date.parse(vectors.now);

beforeAll(async () => {
  await sodium.ready;
});

describe("identities", () => {
  for (const v of vectors.identities) {
    test(v.identity, () => {
      const kp = keypairFromSeed(fromHex(v.seed));
      expect(b64url(kp.publicKey)).toBe(v.public_key);
      expect(identityOf(v.identity.split("#")[0]!, kp.publicKey)).toBe(v.identity);
      // Independent check with libsodium.
      const sk = sodium.crypto_sign_seed_keypair(fromHex(v.seed));
      expect(b64url(sk.publicKey)).toBe(v.public_key);
    });
  }
});

describe("seal", () => {
  for (const v of vectors.seal) {
    test(`plaintext of ${v.plaintext.length / 2} bytes`, () => {
      const key = fromHex(v.key);
      const nonce = fromHex(v.nonce);
      expect(hex(seal(key, fromHex(v.plaintext), nonce))).toBe(v.box);
      expect(hex(concat(nonce, sodium.crypto_secretbox_easy(fromHex(v.plaintext), nonce, key)))).toBe(v.box);
      expect(hex(open(key, fromHex(v.box))!)).toBe(v.plaintext);
    });
  }

  test("tampered box does not open", () => {
    const v = vectors.seal[1]!;
    const box = fromHex(v.box);
    box[box.length - 1]! ^= 1;
    expect(open(fromHex(v.key), box)).toBeNull();
  });
});

describe("hello", () => {
  const v = vectors.hello;
  test("signature reproduces and checks", () => {
    expect(checkHello(v.thread_id, v.nonce, v.hello)).toBe(v.hello.identity);
    const signed = utf8(`viska-hello-v1\n${v.thread_id}\n${v.nonce}`);
    const sk = sodium.crypto_sign_seed_keypair(fromHex(v.seed)).privateKey;
    expect(b64url(sodium.crypto_sign_detached(signed, sk))).toBe(v.hello.sig);
  });
  test("another nonce or thread fails", () => {
    expect(checkHello(v.thread_id, b64url(new Uint8Array(32)), v.hello)).toBeNull();
    expect(checkHello("00000000-0000-4000-8000-000000000000", v.nonce, v.hello)).toBeNull();
  });
  test("identity with another suffix fails", () => {
    expect(checkHello(v.thread_id, v.nonce, { ...v.hello, identity: "alice#aaaaaaaaaaaaaaaa" })).toBeNull();
  });
});

describe("messages", () => {
  for (const v of vectors.messages) {
    test(v.name, () => {
      const key = fromHex(v.thread_key);
      const frame = sealMessage(key, v.header as never, fromHex(v.payload), fromHex(v.seed), fromHex(v.nonce));
      expect(hex(frame)).toBe(v.frame);
      const r = openMessage(key, v.header.thread, fromHex(v.frame), now);
      expect(r.ok).toBe(true);
      if (r.ok) {
        expect(r.message.header).toEqual(v.header as never);
        expect(hex(r.message.payload)).toBe(v.payload);
      }
    });
  }

  const text = vectors.messages[0]!;
  const key = fromHex(text.thread_key);
  test("drops another thread", () => {
    const r = openMessage(key, "00000000-0000-4000-8000-000000000000", fromHex(text.frame), now);
    expect(r).toEqual({ ok: false, reason: "thread" });
  });
  test("drops old and future messages", () => {
    expect(openMessage(key, text.header.thread, fromHex(text.frame), now + 8 * 86400_000)).toEqual({ ok: false, reason: "time" });
    expect(openMessage(key, text.header.thread, fromHex(text.frame), now - 25 * 3600_000)).toEqual({ ok: false, reason: "time" });
  });
  test("drops a forged sender", () => {
    const bob = keypairFromSeed(new Uint8Array(32).fill(2));
    // Bob signs a header that claims Alice's identity and key.
    const frame = sealMessage(key, text.header as never, new Uint8Array(), bob.secretKey);
    expect(openMessage(key, text.header.thread, frame, now)).toEqual({ ok: false, reason: "signature" });
  });
  test("drops a key that does not match the suffix", () => {
    const bob = keypairFromSeed(new Uint8Array(32).fill(2));
    const frame = sealMessage(key, { ...text.header, key: b64url(bob.publicKey) } as never, new Uint8Array(), bob.secretKey);
    expect(openMessage(key, text.header.thread, frame, now)).toEqual({ ok: false, reason: "suffix" });
  });
  test("drops unknown types and versions", () => {
    const alice = keypairFromSeed(fromHex(text.seed));
    const t = sealMessage(key, { ...text.header, type: "poke" } as never, new Uint8Array(), alice.secretKey);
    expect(openMessage(key, text.header.thread, t, now)).toEqual({ ok: false, reason: "type" });
    const v2 = sealMessage(key, { ...text.header, v: 2 } as never, new Uint8Array(), alice.secretKey);
    expect(openMessage(key, text.header.thread, v2, now)).toEqual({ ok: false, reason: "version" });
  });
  test("drops a frame sealed with another key", () => {
    expect(openMessage(new Uint8Array(32), text.header.thread, fromHex(text.frame), now)).toEqual({ ok: false, reason: "unopenable" });
  });
});

describe("invite", () => {
  const v = vectors.invite;
  test("seals and opens", () => {
    const secret = fromHex(v.secret);
    expect(b64url(sealInvite(secret, v.plaintext, fromHex(v.nonce)))).toBe(v.data);
    expect(openInvite(secret, fromB64url(v.data))).toEqual(v.plaintext);
  });
  test("link round-trips", () => {
    const p = parseInviteLink(v.link)!;
    expect(p.relay).toBe(v.plaintext.thread.relay);
    expect(p.id).toBe(v.invite_id);
    expect(hex(p.secret)).toBe(v.secret);
  });
});
