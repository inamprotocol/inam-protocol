import { describe, expect, it } from "vitest";
import { generateKeypair, keypairFromPrivateKey, publicKeyToDid, sign, verify, verifyRawEd25519 } from "../sdk-js/src/crypto/keys.js";

// What verify() accepts and refuses, pinned so a change of the Ed25519 library cannot move it unnoticed.
// The expected values were recorded with @noble/ed25519 2.3.0 before the move to 3.x.
const hex = (s: string) => Uint8Array.from(Buffer.from(s, "hex"));
const L = 0x1000000000000000000000000000000014def9dea2f79cd65812631a5cf5d3edn; // group order
const le = (b: Uint8Array) => BigInt(`0x${Buffer.from(b).reverse().toString("hex")}`);
const toLe = (n: bigint) => Uint8Array.from(Buffer.from(n.toString(16).padStart(64, "0"), "hex").reverse());

const kp = keypairFromPrivateKey(hex("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60")); // RFC 8032 test 1 secret
const msg = new TextEncoder().encode("inam edge vectors");
const sig = sign(msg, kp.privateKey);
const identity = hex("0100000000000000000000000000000000000000000000000000000000000000");
const identityRZeroS = new Uint8Array(64);
identityRZeroS.set(identity, 0);

describe("Ed25519: keys, signatures and the edge cases verify() must refuse", () => {
  it("derives the RFC 8032 public key and signs deterministically", () => {
    expect(Buffer.from(kp.publicKey).toString("hex")).toBe("d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a");
    expect(Buffer.from(sig).toString("hex")).toBe("6c73d55bb1de6a7374ecc42c85af6d07ae008b440ffe781658d4b7d1f87d5996b03bc849860758bdef2b7f40787ac7ecca682af7cef808bfa9ac3dfe5ed3f50d");
    expect(verify(sig, msg, kp.did)).toBe(true);
    const fresh = generateKeypair();
    expect(fresh.privateKey.length).toBe(32);
    expect(fresh.did).toBe(publicKeyToDid(fresh.publicKey));
    expect(verify(sign(msg, fresh.privateKey), msg, fresh.did)).toBe(true);
  });

  it("refuses a changed message, a changed R, and a signature of the wrong length", () => {
    const flipped = new Uint8Array(sig);
    flipped[0] ^= 1;
    expect(verify(sig, new TextEncoder().encode("other"), kp.did)).toBe(false);
    expect(verify(flipped, msg, kp.did)).toBe(false);
    expect(verify(sig.slice(0, 63), msg, kp.did)).toBe(false);
    expect(verify(Uint8Array.from([...sig, 0]), msg, kp.did)).toBe(false);
  });

  it("refuses a non-canonical S (S + L), which the plain equation would accept", () => {
    const highS = new Uint8Array(sig);
    highS.set(toLe(le(sig.slice(32)) + L), 32);
    expect(verify(highS, msg, kp.did)).toBe(false);
  });

  it("refuses small-order and malformed public keys, whatever the signature", () => {
    expect(verify(identityRZeroS, msg, kp.did)).toBe(false);
    expect(verifyRawEd25519(identityRZeroS, msg, identity)).toBe(false); // order 1
    expect(verifyRawEd25519(identityRZeroS, msg, hex("ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f"))).toBe(false); // order 2
    expect(verifyRawEd25519(identityRZeroS, msg, hex("c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a"))).toBe(false); // order 8
    expect(verifyRawEd25519(sig, msg, hex("eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f"))).toBe(false); // y >= p
    expect(verifyRawEd25519(sig, msg, kp.publicKey.slice(0, 31))).toBe(false);
  });
});
