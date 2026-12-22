import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";
import { canonicalize, sha256Hex, verifyRawEd25519, type ReceiptContentInput } from "../../sdk-js/src/index.js";

/** Turns a SafePay seal receipt (github.com/NovaCorpAI/safepay, `safepay/receipt.py`) into the `settlement`
 * member of an INAM Execution Receipt: SafePay's signed statement that PayPal released this amount to this payee.
 *
 * A seal receipt is `{body, hash, signature}`: `hash` is the SHA-256 of the body as sorted-key compact JSON and
 * `signature` is Ed25519 over `body.v` LF `hash`. The key is named inside the body, so it is checked against
 * `keys`, the `x` values you pinned from `/.well-known/safepay-seal-keys.json`. Without a pinned key a receipt
 * only shows it was not changed, not who made it, so `keys` is required.
 *
 * It says nothing about the work. The receipt's two signers still state the task and the result; this only lets
 * them put a payment in `settlement` that a third party signed for. Pass `payee` (the address the worker was
 * paid at) to refuse a receipt made out to someone else: SafePay publishes only the SHA-256 of that address.
 *
 * ponytail: canonical form is RFC 8785 here and `json.dumps(sort_keys=True)` there. They agree on strings and
 * integers, which is all a seal receipt holds today; a fractional number in the body would need SafePay's form.
 *
 *   npx tsx examples/safepay/adapter.ts     # self-check on a recorded sandbox receipt */

export interface SafePayReceipt {
  body: {
    v: string;
    seal: string;
    event: string;
    at?: string;
    issuer: { signer: string; kid?: string; name?: string; url?: string };
    chain?: { seq?: number; hash?: string; prev?: string };
    decision?: { verdict?: string; policyHash?: string };
    terms: { amountMinor: string; currency: string; payeeDomain?: string; payeeSha256?: string; merchantDomain?: string };
    payment: { rail: string; id?: string };
  };
  hash: string;
  signature: string;
}

const ZERO_DECIMAL = new Set(["JPY", "KRW", "CLP", "VND", "HUF", "TWD", "ISK", "UGX", "XAF", "XOF"]); // as in safepay/receipt.py
const utf8 = (s: string) => new TextEncoder().encode(s);

export function settlementFromSafePay(receipt: SafePayReceipt, keys: string[], payee?: string) {
  const { body, hash, signature } = receipt;
  if (body?.v !== "safepay-receipt-1") throw new Error(`not a safepay-receipt-1 (v is ${body?.v})`);
  if (sha256Hex(canonicalize(body)) !== hash) throw new Error(`${body.seal}: the body does not hash to the receipt's hash, so it was changed after signing`);
  if (!keys.includes(body.issuer?.signer)) throw new Error(`${body.seal}: signed by ${body.issuer?.signer}, which is not one of the pinned SafePay keys`);
  if (!verifyRawEd25519(Buffer.from(signature, "base64"), utf8(`${body.v}\n${hash}`), Buffer.from(body.issuer.signer, "base64url"))) throw new Error(`${body.seal}: the signature does not verify`);
  if (body.event !== "payment.released" || !body.payment.id) throw new Error(`${body.seal}: no payment was released (event ${body.event})`);
  const { amountMinor, currency, payeeSha256 } = body.terms;
  if (!/^\d+$/.test(amountMinor)) throw new Error(`${body.seal}: amountMinor is not a whole number of minor units`);
  if (payee !== undefined && sha256Hex(payee.trim().toLowerCase()) !== payeeSha256) throw new Error(`${body.seal}: not made out to ${payee}`);
  const minor = BigInt(amountMinor);
  const settlement: NonNullable<ReceiptContentInput["settlement"]> = {
    paymentRef: `safepay:${body.seal}`,
    amount: ZERO_DECIMAL.has(currency) ? `${minor}` : `${minor / 100n}.${(minor % 100n).toString().padStart(2, "0")}`,
    currency,
    method: body.payment.rail,
    transaction: body.payment.id,
  };
  return { settlement, payeeDomain: body.terms.payeeDomain, payeeChecked: payee !== undefined, releasedAt: body.at, chain: body.chain };
}

export const fetchSafePay = async (seal: string, base = "https://safepay.agentposhq.com") => {
  const get = async (path: string) => {
    const res = await fetch(`${base}${path}`);
    if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
    return res.json();
  };
  return { receipt: (await get(`/api/v/${seal}/receipt`)) as SafePayReceipt, keys: ((await get("/.well-known/safepay-seal-keys.json")) as { keys: { x: string }[] }).keys.map((k) => k.x) };
};

export async function selfCheck() {
  const { draftReceiptSchema } = await import("../../sdk-js/src/index.js");
  const receipt: SafePayReceipt = JSON.parse(readFileSync(new URL("./seal-SP-7DF11F8120-receipt.json", import.meta.url), "utf8"));
  // The key safepay.agentposhq.com published on 2026-12-22. Pin your own copy; do not take it from the receipt.
  const KEYS = ["2jTIlyXHYzxrsyTBTbKxdIaHQeOviyXq4Q5Bqvybpd8"];
  const { settlement, payeeDomain } = settlementFromSafePay(receipt, KEYS);
  assert.deepEqual(settlement, { paymentRef: "safepay:SP-7DF11F8120", amount: "4.00", currency: "USD", method: "paypal.capture", transaction: "24A84457WT555670H" });
  assert.equal(payeeDomain, "demo.agentposhq.com");
  // The registry accepts it as the settlement of a receipt.
  const content = { jobId: "job-1", task: { capability: "x", specHash: `sha256:${"0".repeat(64)}`, createdAt: receipt.body.at }, result: { outputHash: `sha256:${"0".repeat(64)}`, completedAt: receipt.body.at }, settlement, verification: { method: "payer_confirmation", outcome: "success" } };
  assert.ok(draftReceiptSchema.safeParse({ ...content, agentAId: "did:key:zA", signature: "s" }).success);
  const edit = (f: (b: SafePayReceipt["body"]) => void): SafePayReceipt => {
    const copy = structuredClone(receipt);
    f(copy.body);
    return copy;
  };
  const rehash = (r: SafePayReceipt): SafePayReceipt => ({ ...r, hash: sha256Hex(canonicalize(r.body)) });
  // A changed amount no longer matches the hash; with the hash redone, it no longer matches the signature.
  assert.throws(() => settlementFromSafePay(edit((b) => (b.terms.amountMinor = "40000")), KEYS), /changed after signing/);
  assert.throws(() => settlementFromSafePay(rehash(edit((b) => (b.terms.amountMinor = "40000"))), KEYS), /does not verify/);
  // A receipt that names its own key is not SafePay's unless that key is pinned.
  assert.throws(() => settlementFromSafePay(receipt, ["AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"]), /not one of the pinned/);
  assert.throws(() => settlementFromSafePay(receipt, []), /not one of the pinned/);
  // Made out to someone else.
  assert.throws(() => settlementFromSafePay(receipt, KEYS, "someone-else@example.com"), /not made out to/);
  // A decision with no money moved is not a settlement (checked before the signature only to keep this test offline).
  assert.throws(() => settlementFromSafePay({ ...receipt, body: { ...receipt.body, v: "safepay-precheck-1" } }, KEYS), /not a safepay-receipt-1/);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await selfCheck();
  console.log("safepay-adapter: ok");
}
