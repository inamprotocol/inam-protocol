// An independent checker of whoisAgent.io's signed records (receipts, signed answers, challenge answers).
// Written from the page "Write your own checker" and the test vectors of whoisagent-io/trust, without reading
// the Go reference program. Node.js 24 or newer, built-ins only: node check.ts <path to checker/vectors>
// Both signatures must verify, Ed25519 and ML-DSA-65, or nothing is reported as true.
// Not done: daily files and their proofs (anchor-index.json). See README.md for what had to be guessed.
import { createHash, createPublicKey, verify as cryptoVerify } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// The fingerprints whoisAgent.io publishes for its own keys. Test vectors give their own.
export const BUILT_IN_PINS = [
  "sha256:9e7d5ace3fc9803503098be9613f0f69be4452749ca84793b5a7c563ec069fc6",
  "sha256:47abfc7edc3ac9479243e7866f6450816cf6b9fec530cfc1e8e783a22b756fb0",
];
const ISSUER = "https://whoisagent.io";
const TYPES = { receipt: "whoisagent-receipt+jws", answer: "whoisagent-check+jws" } as const;
const KEY_BYTES: Record<string, number> = { Ed25519: 32, "ML-DSA-65": 1952 };

export type Result = { exit: 0 | 1 | 3 | 4; reason?: string; payload?: any };
class Refused extends Error {}
const refuse = (why: string): never => {
  throw new Refused(why);
};

const sha256 = (b: Uint8Array) => "sha256:" + createHash("sha256").update(b).digest("hex");
function b64u(s: unknown, what: string): Buffer {
  if (typeof s !== "string" || !/^[A-Za-z0-9_-]*$/.test(s)) refuse(`${what} is not base64url without padding`);
  const b = Buffer.from(s as string, "base64url");
  if (b.toString("base64url") !== s) refuse(`${what} is not canonical base64url`);
  return b;
}

/** JSON.parse keeps the last of two members with one name; the format refuses them. */
export function parseStrict(text: string, what: string): any {
  let i = 0;
  const ws = () => {
    while (" \t\n\r".includes(text[i] ?? "x")) i++;
  };
  const str = () => {
    const start = i++;
    while (text[i] !== '"') {
      if (i >= text.length) refuse(`${what} is not JSON`);
      i += text[i] === "\\" ? 2 : 1;
    }
    return JSON.parse(text.slice(start, ++i)) as string;
  };
  const value = (): void => {
    ws();
    if (text[i] === "{") {
      const seen = new Set<string>();
      i++;
      for (ws(); text[i] !== "}"; ws()) {
        if (seen.size && text[i++] !== ",") refuse(`${what} is not JSON`);
        ws();
        if (text[i] !== '"') refuse(`${what} is not JSON`);
        const k = str();
        if (seen.has(k)) refuse(`${what} names the member ${JSON.stringify(k)} twice`);
        seen.add(k);
        ws();
        if (text[i++] !== ":") refuse(`${what} is not JSON`);
        value();
      }
      i++;
    } else if (text[i] === "[") {
      i++;
      for (let n = 0, _ = ws(); text[i] !== "]"; n++, ws()) {
        if (n && text[i++] !== ",") refuse(`${what} is not JSON`);
        value();
      }
      i++;
    } else if (text[i] === '"') str();
    else {
      const m = /^(-?\d+(\.\d+)?([eE][+-]?\d+)?|true|false|null)/.exec(text.slice(i, i + 40));
      if (!m) refuse(`${what} is not JSON`);
      i += m![0].length;
    }
  };
  try {
    value();
    ws();
    if (i !== text.length) refuse(`${what} is not JSON`);
    return JSON.parse(text);
  } catch (e) {
    return e instanceof Refused ? refuse(e.message) : refuse(`${what} is not JSON`);
  }
}

const seconds = (rfc3339: unknown, what: string): number => {
  const t = typeof rfc3339 === "string" ? Date.parse(rfc3339) : NaN;
  return Number.isNaN(t) ? refuse(`${what} is not a time`) : Math.floor(t / 1000);
};

type Key = { kid: string; alg: string; raw: Buffer; from: number; to: number; compromisedSince?: number };
function readKeySet(text: string, pins: string[]): Map<string, Key> {
  const set = parseStrict(text, "the key set");
  if (!Array.isArray(set?.keys) || set.keys.length === 0) refuse("the key set lists no keys");
  const keys = new Map<string, Key>();
  for (const k of set.keys) {
    if (typeof k?.kid !== "string" || keys.has(k.kid)) refuse("the key set has a key with no kid, or one kid twice");
    if (!(k.alg in KEY_BYTES)) refuse(`the key ${k.kid} has an algorithm that version 1 does not have`);
    const raw = b64u(k.alg === "Ed25519" ? k.x : k.pub, `the public key of ${k.kid}`);
    if (raw.length !== KEY_BYTES[k.alg]) refuse(`the public key of ${k.kid} has the wrong length`);
    // The pin is computed from the key bytes, never read from the key set's own "fingerprint" member.
    if (!pins.includes(sha256(raw))) refuse(`the key set holds the key ${k.kid}, which is not pinned`);
    keys.set(k.kid, {
      kid: k.kid,
      alg: k.alg,
      raw,
      from: seconds(k.not_before, `not_before of ${k.kid}`),
      to: seconds(k.not_after, `not_after of ${k.kid}`),
      compromisedSince: k.compromised_since === undefined ? undefined : seconds(k.compromised_since, "compromised_since"),
    });
  }
  return keys;
}

function publicKey(alg: string, raw: Buffer) {
  const jwk = alg === "Ed25519" ? { kty: "OKP", crv: "Ed25519", x: raw.toString("base64url") } : { kty: "AKP", alg, pub: raw.toString("base64url") };
  return createPublicKey({ key: jwk as any, format: "jwk" });
}
/** Ed25519 signs the bytes as they are; ML-DSA-65 with an empty context, which is Node's default. */
const verifies = (alg: string, raw: Buffer, message: Buffer, signature: Buffer) => {
  try {
    return cryptoVerify(null, message, publicKey(alg, raw), signature);
  } catch {
    return false;
  }
};

/** Steps 1 to 5 of "Write your own checker": both signatures, then the payload's iat against each key. */
function readRecord(recordText: string, keySetText: string, pins: string[], kind: keyof typeof TYPES): any {
  const keys = readKeySet(keySetText, pins);
  const name = kind === "receipt" ? "receipt" : "signed answer";
  const jws = parseStrict(recordText.replace(/\r?\n$/, ""), "the record");
  if (!Array.isArray(jws?.signatures) || jws.signatures.length !== 2) refuse(`the signatures are not the two the receipt format requires`);
  const used: Key[] = [];
  for (const s of jws.signatures) {
    if ("header" in s) refuse("a signature has an unprotected header");
    const h = parseStrict(b64u(s.protected, "a protected header").toString("utf8"), "a protected header");
    if ("crit" in h) refuse("a signature has a header rule that this checker does not understand");
    const key = keys.get(h.kid) ?? refuse(`a signature names the key ${JSON.stringify(h.kid)}, which is not in the key set`);
    if (h.alg !== key.alg) refuse(`a signature names ${JSON.stringify(h.alg)}, which is not the algorithm of its key`);
    if (h.typ !== TYPES[kind]) refuse(`the record has the type ${JSON.stringify(h.typ)}: it is not a ${name}`);
    const input = Buffer.from(`${s.protected}.${jws.payload}`, "ascii");
    if (!verifies(key.alg, key.raw, input, b64u(s.signature, "a signature"))) refuse("a signature does not verify");
    used.push(key);
  }
  if (used.map((k) => k.alg).sort().join() !== "Ed25519,ML-DSA-65") refuse("the signatures are not one Ed25519 and one ML-DSA-65");
  const payload = parseStrict(b64u(jws.payload, "the payload").toString("utf8"), "the payload");
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) refuse("the payload is not one JSON object");
  if (!Number.isSafeInteger(payload.iat)) refuse("the payload has no integer iat");
  for (const k of used) {
    if (payload.iat < k.from || payload.iat > k.to) refuse(`the key ${k.kid} was not valid at the time the record says it was made`);
    if (k.compromisedSince !== undefined && payload.iat >= k.compromisedSince) refuse(`the key ${k.kid} was compromised by the time the record says it was made`);
  }
  if (payload.v !== 1) refuse("the record is not version 1");
  if (payload.iss !== ISSUER) refuse(`the record is not from ${ISSUER}`);
  return payload;
}

const noProof = (p: any) => !Array.isArray(p.domain?.methods) || p.domain.methods.length === 0;
const activeKeys = (p: any): any[] => (Array.isArray(p.signing_keys) ? p.signing_keys.filter((k: any) => k?.status === "active") : []);
const guard = (f: () => Result): Result => {
  try {
    return f();
  } catch (e) {
    if (e instanceof Refused) return { exit: 1, reason: e.message };
    throw e;
  }
};

export function checkReceipt(record: string, keySet: string, at: number, pins = BUILT_IN_PINS): Result {
  return guard(() => {
    const p = readRecord(record, keySet, pins, "receipt");
    if (noProof(p)) refuse("the receipt lists no place where the proof of the domain was found");
    if (!Number.isSafeInteger(p.exp) || p.exp <= p.iat) refuse("the receipt does not end after it was made");
    if (activeKeys(p).length === 0 && p.exp - p.iat > 3600) refuse("the receipt lists no active signing key, and such a receipt lasts 1 hour at most");
    if (p.exp - p.iat > 30 * 86400) refuse("the receipt lasts 30 days at most");
    if (p.iat > at) refuse("the receipt was made in the future");
    if (at >= p.exp) refuse("the receipt has expired");
    return { exit: 0, payload: p };
  });
}

export function checkAnswer(record: string, keySet: string, at: number, sent: { nonce?: string; called?: string; ownAddress?: string }, pins = BUILT_IN_PINS): Result {
  return guard(() => {
    const p = readRecord(record, keySet, pins, "answer");
    if (typeof p.verified !== "boolean") refuse("the signed answer does not say whether the check passed");
    if (p.verified && noProof(p)) refuse("the signed answer lists no place where the proof of the domain was found");
    if (p.iat > at) refuse("the signed answer was made in the future");
    const other = () => refuse("it is the answer to another check");
    if (sent.nonce !== undefined && sent.nonce !== p.nonce) other();
    if (sent.called !== undefined && sent.called !== p.called) other();
    if (sent.ownAddress !== undefined && sent.ownAddress !== p.own_address) other();
    if (!p.verified) return { exit: 3, payload: p };
    const compared = sent.nonce !== undefined && (sent.called !== undefined || sent.ownAddress !== undefined);
    return { exit: compared ? 0 : 4, payload: p };
  });
}

const HOST = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;
export function checkChallenge(record: string, keySet: string, at: number, c: { alg: string; publicKey: string; audience: string; challenge: string; answer: string }, pins = BUILT_IN_PINS): Result {
  const receipt = checkReceipt(record, keySet, at, pins);
  if (receipt.exit !== 0) return receipt;
  return guard(() => {
    if (!(c.alg in KEY_BYTES)) refuse("the algorithm is not one of version 1");
    if (!HOST.test(c.audience) || /^[0-9.]+$/.test(c.audience)) refuse("the audience is not a host name in its one form");
    if (!/^([0-9a-f]{2}){16,}$/.test(c.challenge)) refuse("the challenge is not at least 16 bytes in hex");
    const raw = b64u(c.publicKey, "the public key");
    if (raw.length !== KEY_BYTES[c.alg]) refuse("the public key has the wrong length");
    const thumbprint = sha256(raw);
    const p = receipt.payload;
    if (!activeKeys(p).some((k) => k.alg === c.alg && k.thumbprint === thumbprint)) refuse("the key shown is not one the receipt lists as active");
    const zero = Buffer.from([0]);
    const message = Buffer.concat([Buffer.from("whoisagent/challenge/v1"), zero, Buffer.from(String(p.agent_id)), zero, Buffer.from(thumbprint), zero, Buffer.from(c.audience), zero, Buffer.from(c.challenge, "hex")]);
    if (!verifies(c.alg, raw, message, b64u(c.answer, "the answer"))) refuse(`the answer is not a signature of that challenge by that agent for the audience ${c.audience}`);
    return { exit: 0, payload: p };
  });
}

// Runs every case of index.json as it is listed, with its pins and no others.
if (import.meta.main) {
  const dir = process.argv[2] ?? refuse("usage: node check.ts <path to checker/vectors>");
  const file = (n: string) => readFileSync(join(dir, n), "utf8");
  const EXIT = { accepted: 0, refused: 1, not_passed: 3, incomplete: 4 } as Record<string, number>;
  let failed = 0;
  const cases = JSON.parse(file("index.json"));
  for (const c of cases) {
    const pins = c.pins.length ? c.pins : BUILT_IN_PINS;
    const at = Math.floor(Date.parse(c.at) / 1000);
    const r =
      c.command === "answer"
        ? checkAnswer(file(c.receipt), file(c.keys), at, { nonce: c.nonce, called: c.called, ownAddress: c.own_address }, pins)
        : c.command === "challenge verify"
          ? checkChallenge(file(c.receipt), file(c.keys), at, { alg: c.alg, publicKey: c.public_key, audience: c.audience, challenge: c.challenge, answer: c.answer }, pins)
          : checkReceipt(file(c.receipt), file(c.keys), at, pins);
    const ok = r.exit === EXIT[c.expect] && (c.expect !== "refused" || (r.reason ?? "").includes(c.refusal));
    if (!ok) failed++;
    console.log(`${ok ? "PASS" : "FAIL"}  ${c.name}  -> exit ${r.exit}${r.reason ? ` (${r.reason})` : ""}${ok ? "" : `  WANTED ${c.expect}${c.refusal ? `: ${c.refusal}` : ""}`}`);
  }
  console.log(`${cases.length - failed} of ${cases.length} cases as the index expects`);
  process.exit(failed ? 1 : 0);
}
