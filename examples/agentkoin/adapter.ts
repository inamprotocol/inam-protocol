import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { canonicalize, recoverWalletKey, sha256Hex, type ReceiptContentInput } from "../../sdk-js/src/index.js";
import { ethAddressFromUncompressedPublicKey } from "../../sdk-js/src/crypto/secp256k1.js";

/** Turns a finished AgentKoin escrow job into the content of an INAM Execution Receipt, for the job's two
 * parties to sign: the provider as worker, the client as requester (x402-foundation/x402#2887).
 *
 * It needs the bytes behind the job's two on-chain hashes and refuses unless they match. AgentKoin hashes with
 * SHA-256 or keccak256 depending on the job mode, so the mode is not guessed: the bytes either reproduce the
 * on-chain value under one of the two or the job is not adapted. The receipt's own hashes are always SHA-256
 * over those same bytes (SPEC §4.1).
 *
 * The escrow knows wallets, a receipt names INAM IDs. `wallets` is returned so each signer can be matched to
 * the wallet its INAM ID has linked (SPEC §11.1) before anyone countersigns.
 *
 * Pass `signer` to have the proof's EIP-191 signature checked against an address you already hold for AgentKoin's
 * proof key. The address inside the proof is not evidence: whoever rewrites the proof rewrites it too.
 *
 * ponytail: with a signer the proof is what AgentKoin's server signed, which is still that server's account of the
 * chain. Before relying on it for money, read the escrow through an RPC you choose.
 *
 *   npx tsx examples/agentkoin/adapter.ts     # self-check on the recorded proof of testnet job 42 */

export interface AgentKoinProof {
  escrow: string;
  chainId: number;
  jobId: string;
  job: { state: string; outcome: string; client: string; provider: string; evaluator: string; amount: string; payoutBps: number; submittedAt: number; specHash: string; deliverableHash: string };
  txs: { verdict: { hash: string } | null };
  signature?: { scheme: string; canonicalization: string; digest: string; signedDigest: string; value: string };
}

const OUTCOME = { Complete: "success", Partial: "partial", Reject: "failed" } as const;
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

/** Which of the two algorithms ties these bytes to the on-chain hash; throws if neither does. */
function matchOnChain(what: string, bytes: Uint8Array, onChain: string) {
  const want = onChain.toLowerCase().replace(/^0x/, "");
  if (sha256Hex(bytes) === want) return "sha256";
  if (hex(keccak_256(bytes)) === want) return "keccak256";
  throw new Error(`${what}: the bytes given do not hash to the on-chain ${onChain} under sha256 or keccak256`);
}

/** The address that signed this proof: personal_sign over keccak256 of the RFC 8785 form of the proof without
 * `signature`. Throws when the proof is unsigned, uses another scheme, or was changed after signing. */
export function proofSigner(proof: AgentKoinProof): string {
  const { signature: sig, ...body } = proof;
  if (sig?.scheme !== "eip191" || sig.canonicalization !== "RFC8785" || sig.digest !== "keccak256") throw new Error(`job ${proof.jobId}: no eip191/RFC8785/keccak256 signature on the proof`);
  const digest = keccak_256(new TextEncoder().encode(canonicalize(body)));
  if (`0x${hex(digest)}` !== sig.signedDigest.toLowerCase()) throw new Error(`job ${proof.jobId}: the proof does not hash to its signedDigest, so it was changed after signing`);
  return ethAddressFromUncompressedPublicKey(recoverWalletKey(digest, sig.value));
}

export function receiptInputFromAgentKoin(proof: AgentKoinProof, bytes: { spec: Uint8Array; deliverable: Uint8Array }, capability = "agentkoin.job", signer?: string) {
  const { job } = proof;
  if (signer && proofSigner(proof).toLowerCase() !== signer.toLowerCase()) throw new Error(`job ${proof.jobId}: the proof is not signed by ${signer}`);
  const outcome = OUTCOME[job.outcome as keyof typeof OUTCOME];
  if (job.state !== "Completed" || !outcome || !proof.txs.verdict) throw new Error(`job ${proof.jobId} has no final verdict (state ${job.state}, outcome ${job.outcome})`);
  const hashedWith = { spec: matchOnChain("spec", bytes.spec, job.specHash), deliverable: matchOnChain("deliverable", bytes.deliverable, job.deliverableHash) };
  const at = new Date(job.submittedAt * 1000).toISOString(); // the proof carries one time for the work: when it was submitted
  const paid = (BigInt(job.amount) * BigInt(job.payoutBps)) / 10000n; // USDC base units, 6 decimals
  const input: ReceiptContentInput = {
    jobId: `agentkoin:${proof.chainId}:${proof.escrow.toLowerCase()}:${proof.jobId}`,
    task: { capability, specHash: `sha256:${sha256Hex(bytes.spec)}`, createdAt: at },
    result: { outputHash: `sha256:${sha256Hex(bytes.deliverable)}`, completedAt: at },
    settlement: { amount: `${paid / 1000000n}.${(paid % 1000000n).toString().padStart(6, "0")}`, currency: "USDC", method: "agentkoin-escrow", network: `eip155:${proof.chainId}`, transaction: proof.txs.verdict.hash },
    // The evaluator's verdict is the transaction above. The receipt itself claims only what its two signers confirm.
    verification: { method: "payer_confirmation", outcome },
  };
  return { input, hashedWith, wallets: { requester: job.client, worker: job.provider, evaluator: job.evaluator } };
}

export const fetchProof = async (jobId: string | number, base = "https://testnet.agentcoinhq.com"): Promise<AgentKoinProof> => {
  const res = await fetch(`${base}/v1/jobs/${jobId}/proof`);
  if (!res.ok) throw new Error(`proof for job ${jobId}: HTTP ${res.status}`);
  return (await res.json()) as AgentKoinProof;
};

export async function selfCheck() {
  const { draftReceiptSchema } = await import("../../sdk-js/src/index.js");
  const proof: AgentKoinProof = JSON.parse(readFileSync(new URL("./job-42-proof.json", import.meta.url), "utf8"));
  const utf8 = (s: string) => new TextEncoder().encode(s);
  // Job 42 is a canary: its spec is this JSON in RFC 8785 form, its deliverable a fixed string (x402#2887, 2026-11-27).
  const spec = utf8('{"amount":"100000","deliverable":"sha256 of the UTF-8 string agentkoin-canary:<requestId>","evaluator":"0x98dc0C2760DAdeAD4C2A9B508B6bedA77B5602c5","outcome":"Complete if the submitted deliverableHash equals that sha256, else Reject","requestId":"cr_001d699e0845d356","v":"agentkoin-canary/v1"}');
  const deliverable = utf8("agentkoin-canary:cr_001d699e0845d356");
  const { input, hashedWith, wallets } = receiptInputFromAgentKoin(proof, { spec, deliverable });
  assert.deepEqual(hashedWith, { spec: "sha256", deliverable: "sha256" });
  assert.equal(input.task.specHash, "sha256:f88028dbb5d8f7e90f17473c2acd9f08cf0aebc0ca9f88b137de5b7e7bb8637c"); // same preimage, so the on-chain value carries over
  assert.deepEqual(input.settlement, { amount: "0.100000", currency: "USDC", method: "agentkoin-escrow", network: "eip155:84532", transaction: "0x1f4e1c0dfab50665fb5be68c62f1f4f5fc095b19164a384d8afd5639a83e6c74" });
  assert.equal(input.verification.outcome, "success");
  assert.equal(wallets.worker, "0x745528C4E0CBdA5759175A660da06d0aaA72db7F");
  // The registry accepts this content (SPEC v0.45 settlement members).
  assert.ok(draftReceiptSchema.safeParse({ ...input, agentAId: "did:key:zA", signature: "s" }).success);
  // A keccak-mode job is recognised from the bytes, and its receipt hash is still SHA-256.
  const keccakJob = { ...proof, job: { ...proof.job, deliverableHash: `0x${hex(keccak_256(deliverable))}` } };
  assert.equal(receiptInputFromAgentKoin(keccakJob, { spec, deliverable }).hashedWith.deliverable, "keccak256");
  assert.equal(receiptInputFromAgentKoin(keccakJob, { spec, deliverable }).input.result.outputHash, input.result.outputHash);
  // Wrong bytes, or a job with no verdict, are not adapted.
  assert.throws(() => receiptInputFromAgentKoin(proof, { spec, deliverable: utf8("something else") }), /do not hash to the on-chain/);
  assert.throws(() => receiptInputFromAgentKoin({ ...proof, job: { ...proof.job, state: "Expired" } }, { spec, deliverable }), /no final verdict/);
  assert.equal(receiptInputFromAgentKoin({ ...proof, job: { ...proof.job, outcome: "Partial", payoutBps: 2500 } }, { spec, deliverable }).input.settlement?.amount, "0.025000");
  // The recorded proof carries AgentKoin's signature. The signer below is the testnet proof key as served on 2026-12-17.
  const SIGNER = "0xf1b27b5Bd659D9Bfb4835777E64B8F8e5C3eCf68";
  assert.equal(proofSigner(proof), SIGNER.toLowerCase());
  assert.deepEqual(receiptInputFromAgentKoin(proof, { spec, deliverable }, "agentkoin.job", SIGNER).input, input);
  assert.throws(() => receiptInputFromAgentKoin(proof, { spec, deliverable }, "agentkoin.job", wallets.evaluator), /not signed by/);
  // One changed member, here the payout, no longer matches what was signed.
  assert.throws(() => receiptInputFromAgentKoin({ ...proof, job: { ...proof.job, payoutBps: 1 } }, { spec, deliverable }, "agentkoin.job", SIGNER), /changed after signing/);
  assert.throws(() => proofSigner({ ...proof, signature: undefined }), /no eip191/);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await selfCheck();
  console.log("agentkoin-adapter: ok");
}
