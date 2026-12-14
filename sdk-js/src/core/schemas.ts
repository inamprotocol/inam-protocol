import { z } from "zod";

/**
 * Request-body validation schemas — the one other piece of logic every
 * runtime in this repo must agree on precisely, same principle as
 * canonical.ts and receiptContent.ts. Before this file existed, the Node
 * reference server (src/routes/*.ts) validated every mutating request with
 * these exact Zod schemas, while the Cloudflare Worker (worker/src/index.ts)
 * only checked that each required field was *present*, never that its value
 * was actually valid — e.g. a signed POST /v1/verifications with
 * `{ "result": "banana", "score": 999 }` would be rejected by the Node
 * server but accepted by the Worker, silently writing an invalid `result`
 * value into D1 forever. Both runtimes now import from here instead of
 * defining their own copies, so "same request -> same validation -> same
 * error code" is a property of sharing one schema, not of two
 * independently-maintained ones happening to agree today.
 */

export const setVerifierStatusSchema = z.object({
  authorized: z.boolean(),
});

export const revokeAgentSchema = z.object({
  reason: z.string().min(1).max(500),
});

// SPEC.md §2.3 (v0.42): both keys sign the succession statement
// (core/succession.ts); the request itself is signed by the predecessor.
export const succeedAgentSchema = z.object({
  successor: z.string().startsWith("did:key:z"),
  predecessorSignature: z.string().min(1),
  successorSignature: z.string().min(1),
});

export const registerAgentSchema = z.object({
  capabilities: z.array(z.string().min(1)).min(1),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

export const linkChallengeSchema = z.object({
  protocol: z.enum(["agentpass_id", "aitp_id", "passport_id", "erc8004_id"]),
  externalPublicKey: z.string().min(1),
  keyType: z.enum(["ed25519", "p256", "secp256k1"]),
});

export const linkSchema = z.object({
  protocol: z.enum(["agentpass_id", "aitp_id", "passport_id", "erc8004_id", "a2a_endpoint"]),
  value: z.string().min(1),
  challengeId: z.string().min(1).optional(),
  proofSignature: z.string().min(1).optional(),
});

// An audit (SPEC.md v0.11) found `settlement.amount`/`currency` and a job's
// `budget` were `z.string()` with no shape check: `{ amount: "banana" }` or a
// negative amount passed validation, then `Number("banana")` -> NaN poisoned
// the reputation volume sums. `amount` is a non-negative decimal string;
// `currency` is a short code-shaped token (ISO-4217 like "USD" or a
// stablecoin ticker like "USDC"), not free-form prose.
const moneyAmount = z.string().regex(/^\d+(\.\d+)?$/, "must be a non-negative decimal string");
const currencyCode = z.string().regex(/^[A-Za-z0-9]{1,16}$/, "must be a short currency code");
const moneyFields = { amount: moneyAmount.optional(), currency: currencyCode.optional() };

// SPEC.md §4.1 (v0.32): a content hash is "sha256:" + 64 lowercase hex chars.
// An external test found live receipts carrying labels like
// "sha256:review_notes_v1" — signed, but committing to no checkable content.
const contentHash = z.string().regex(/^sha256:[0-9a-f]{64}$/, 'must be "sha256:" followed by 64 lowercase hex characters');

export const postJobSchema = z.object({
  capability: z.string().min(1),
  specHash: contentHash,
  budget: z.object({ ...moneyFields }).optional(),
  expiresAt: z.string().optional(),
});

export const offerSchema = z.object({ message: z.string().optional() });

export const acceptOfferSchema = z.object({ agentId: z.string().min(1) });

// `{ offset: true }` accepts both JS's `Date.prototype.toISOString()` output
// ("...526Z") and Python's `datetime.isoformat()` output for a UTC-aware
// datetime ("...459111+00:00") -- confirmed by hand, since these differ in
// both suffix style and fractional-second precision and an audit's
// future-dating finding (SPEC.md v0.7 / CHANGELOG) made date validation here
// necessary. Bounds/ordering (not-in-the-future, completedAt >= createdAt)
// are enforced in receiptService.ts, not here -- this only validates shape,
// consistent with the schema/business-rule split elsewhere in this file.
const isoDateTime = z.string().datetime({ offset: true });

// SPEC.md §4.1 (v0.45): task, result, settlement and verification are the signed parts of a receipt, so they
// are strict. Stripping an unknown member changed the signed content and surfaced as INVALID_RECEIPT_SIGNATURE
// with no hint of which member; a strict object refuses it and the error names the key.
export const draftReceiptSchema = z.object({
  jobId: z.string().min(1),
  agentAId: z.string().min(1),
  task: z.strictObject({
    capability: z.string().min(1),
    specHash: contentHash,
    createdAt: isoDateTime,
  }),
  result: z.strictObject({
    outputHash: contentHash,
    outputUri: z.string().optional(),
    completedAt: isoDateTime,
  }),
  settlement: z
    .strictObject({
      paymentRef: z.string().optional(),
      ...moneyFields,
      // Where the money moved, for on-chain rails. Recorded and shape-checked, never verified against a chain (§10).
      method: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,31}$/, "must be a short lowercase rail name, e.g. x402").optional(),
      network: z.string().regex(/^[-a-z0-9]{3,8}:[-_a-zA-Z0-9]{1,32}$/, "must be a CAIP-2 chain id, e.g. eip155:8453").optional(),
      transaction: z.string().regex(/^[0-9A-Za-z]{16,128}$/, "must be a transaction hash or signature (16 to 128 letters and digits)").optional(),
      authorizationCommitment: z.string().regex(/^0x[0-9a-f]{64}$/, 'must be "0x" followed by 64 lowercase hex characters').optional(),
    })
    .optional(),
  verification: z.strictObject({
    method: z.enum(["payer_confirmation", "independent_validator", "test_suite_pass"]),
    verifier: z.string().optional(),
    outcome: z.enum(["success", "partial", "failed"]),
  }),
  signature: z.string().min(1),
  // SPEC.md §4.4 (v0.19) — optional, server defaults to "public" when absent.
  visibility: z.enum(["public", "participants_only"]).optional(),
});

export const countersignSchema = z.object({ signature: z.string().min(1) });

export const disputeSchema = z.object({ reason: z.string().min(1).max(500) });

export const resolveDisputeSchema = z.object({ note: z.string().max(500).optional() });

// SPEC.md §3.3 (v0.25) — reported by a job's poster once its accepted
// worker never delivers.
export const reportNonPerformanceSchema = z.object({ reason: z.string().max(500).optional() });

export const submitVerificationSchema = z.object({
  receiptId: z.string().min(1),
  verifier: z.string().min(1),
  method: z.enum(["deterministic", "agent_attestation"]),
  outputHash: contentHash,
  result: z.enum(["verified", "rejected"]),
  score: z.number().min(0).max(1).optional(),
  evidenceUri: z.string().optional(),
  signature: z.string().min(1),
});
