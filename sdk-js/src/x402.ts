import type { InamClient } from "./client.js";
import type { AgentRecord, ReputationResult } from "./types.js";
import type { EvidenceLevel } from "./core/attestation.js";
import { canonicalize } from "./crypto/canonical.js";
import { sha256Hex } from "./crypto/keys.js";

/** "Verify before you pay" for x402 v2 (SPEC.md §11.2).
 *
 * A paid resource names its INAM ID in the 402's `extensions.inam`. Before any
 * payment is signed, the gate checks that this ID proved control of the
 * `payTo` address (`linked.erc8004_id`, SPEC.md §2.1), and that its
 * reputation meets the caller's policy. Without that binding a server could
 * borrow a reputable agent's DID while routing the money elsewhere. */

export const INAM_X402_EXTENSION = "inam";

export interface X402Policy {
  /** Minimum `trustScore` (0-100, SPEC.md §5.3). Default 0. */
  minTrustScore?: number;
  /** Minimum evidence behind the history. Default "countersigned". */
  minEvidence?: EvidenceLevel;
}

export interface X402Decision {
  allow: boolean;
  reason: string;
  did?: string;
  reputation?: ReputationResult;
}

const EVIDENCE_RANK: Record<EvidenceLevel, number> = { none: 0, countersigned: 1, independently_verified: 2 };
/** -1 for anything this SDK cannot rank (missing, a level added later, an inherited property name). */
const rank = (level: unknown) => (typeof level === "string" && Object.hasOwn(EVIDENCE_RANK, level) ? EVIDENCE_RANK[level as EvidenceLevel] : -1);

/** The `extensions` entry a paid server adds to its PaymentRequired object. */
export function inamX402Extension(did: string) {
  return {
    [INAM_X402_EXTENSION]: {
      info: { did },
      schema: {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        properties: { did: { type: "string", pattern: "^did:key:" } },
        required: ["did"],
      },
    },
  };
}

/** Pure policy check, usable without the fetch wrapper. */
export function decideX402(agent: AgentRecord, reputation: ReputationResult, payTo: string[], policy: X402Policy = {}): X402Decision {
  const base = { did: agent.id, reputation };
  if (agent.revokedAt) return { ...base, allow: false, reason: "payee INAM ID is revoked" };
  // SPEC.md §2.3: a succeeded ID is retired; the payee must name its successor, whose wallet link is its own proof.
  if (agent.succeededBy) return { ...base, allow: false, reason: `payee INAM ID was succeeded by ${agent.succeededBy}` };
  const bound = boundWallet(agent);
  if (!bound || !payTo.some((a) => typeof a === "string" && a.toLowerCase() === bound)) {
    return { ...base, allow: false, reason: "payTo is not an address this INAM ID proved control of" };
  }
  const failed = policyFailure(reputation, policy);
  return failed ? { ...base, allow: false, reason: failed } : { ...base, allow: true, reason: "ok" };
}

const boundWallet = (agent: AgentRecord) => (typeof agent.linked?.erc8004_id === "string" ? agent.linked.erc8004_id.toLowerCase() : undefined);

/** Why `reputation` misses `policy`, or null if it meets it. Shared with the A2A check (§11.3).
 * Fails closed: a record or a policy it cannot rank meets no minimum. */
export function policyFailure(reputation: ReputationResult, policy: X402Policy = {}): string | null {
  const minEvidence = policy.minEvidence ?? "countersigned";
  const minTrustScore = policy.minTrustScore ?? 0;
  const level: unknown = reputation?.evidenceLevel;
  const score: unknown = reputation?.trustScore;
  if (rank(minEvidence) < 0) return `policy minEvidence ${minEvidence} is not a known level`;
  if (rank(level) < 0) return "evidenceLevel is missing or not a known level";
  if (rank(level) < rank(minEvidence)) return `evidence ${level} is below ${minEvidence}`;
  if (typeof score !== "number" || !Number.isFinite(score)) return "trustScore is missing or not a number";
  if (!(score >= minTrustScore)) return `trustScore ${score} is below ${minTrustScore}`;
  return null;
}

/** The payment the caller is about to make, as `CounterpartyContext` names it (x402 #1777). */
export interface X402Request {
  resource: string;
  amount: string;
  network: string;
  nonce: string;
}

export const X402_POLICY_VERSION = "inam-x402-gate/1";

/** Exactly what `decideX402` reads, with defaults applied: anyone holding this
 * object can re-derive the decision and recompute `policy_input_hash`. */
export function x402PolicyInput(agent: AgentRecord, reputation: ReputationResult, payTo: string[], request: X402Request, policy: X402Policy = {}) {
  return {
    policy_version: X402_POLICY_VERSION,
    policy: { minEvidence: policy.minEvidence ?? "countersigned", minTrustScore: policy.minTrustScore ?? 0 },
    counterparty_did: agent.id,
    revoked: Boolean(agent.revokedAt),
    bound_wallet: boundWallet(agent) ?? null,
    pay_to: payTo.map((a) => a.toLowerCase()),
    evidence_level: reputation.evidenceLevel,
    trust_score: reputation.trustScore,
    trust_profile_issued_at: reputation.evidence?.freshness?.evaluatedAt ?? null,
    requested_resource: request.resource,
    requested_amount: request.amount,
    chain_or_settlement_network: request.network,
    nonce_or_request_id: request.nonce,
  };
}

/** A `CounterpartyContext` (x402 #1777) for one gate decision. `policy_input_hash`
 * is sha256 over the JCS (RFC 8785) form of `x402PolicyInput`. Unsigned: it is
 * the payer's own record of what it checked, not an attestation. */
export function counterpartyContext(
  agent: AgentRecord,
  reputation: ReputationResult,
  payTo: string[],
  request: X402Request,
  policy: X402Policy = {},
  registryUrl = "https://api.inamprotocol.org",
) {
  const input = x402PolicyInput(agent, reputation, payTo, request, policy);
  const decision = decideX402(agent, reputation, payTo, policy);
  const agentUrl = `${registryUrl}/v1/agents/${encodeURIComponent(agent.id)}`;
  return {
    counterparty_did: agent.id,
    counterparty_wallet_or_account: input.bound_wallet,
    wallet_binding_proof_ref: agentUrl,
    trust_profile_ref: `${agentUrl}/reputation`,
    trust_profile_issued_at: input.trust_profile_issued_at,
    requested_resource: request.resource,
    requested_amount: request.amount,
    chain_or_settlement_network: request.network,
    nonce_or_request_id: request.nonce,
    policy_version: X402_POLICY_VERSION,
    policy_input_canonicalization: "JCS (RFC 8785)",
    policy_input_hash: `sha256:${sha256Hex(canonicalize(input))}`,
    decision: decision.allow ? ("allow" as const) : ("deny" as const),
    reason: decision.reason,
  };
}

/** Why a registry lookup failed: a 404 means unknown ID; anything else (5xx, timeout, network) is an outage. Both deny.
 * Reads the status only where `InamClient` writes it ("-> 404"): the message also holds the ID, which may contain "404". */
export function registryMiss(e: unknown, unknown_: string): string {
  const msg = e instanceof Error ? e.message : String(e);
  return /(^|-> )404(\D|$)/.test(msg) ? unknown_ : `INAM registry unavailable (${msg.slice(0, 120)})`;
}

export class X402PaymentBlocked extends Error {
  constructor(readonly decision: X402Decision) {
    super(`x402 payment blocked by INAM: ${decision.reason}`);
    this.name = "X402PaymentBlocked";
  }
}

interface PaymentRequired {
  accepts?: { payTo: string }[];
  extensions?: Record<string, { info?: { did?: unknown } }>;
}

const b64decode = (s: string) => new TextDecoder().decode(Uint8Array.from(atob(s), (c) => c.charCodeAt(0)));
const b64encode = (s: string) => btoa(String.fromCharCode(...new TextEncoder().encode(s)));

/** Wraps `fetch` so x402 402 responses are checked before a payment wrapper
 * sees them. Compose it *inside* the payment wrapper:
 *
 *   const pay = wrapFetchWithPayment(withInamX402Gate(fetch, inam, policy), signer);
 *
 * Blocked payees throw `X402PaymentBlocked`, so nothing is signed. Allowed
 * ones are passed on with `accepts` narrowed to the bound `payTo`, so the
 * payment wrapper can't pick an unverified destination. */
// ponytail: x402 v2 header only; v1 (body JSON, X-PAYMENT) servers get treated as having no INAM ID.
export function withInamX402Gate(inner: typeof fetch, inam: InamClient, policy: X402Policy = {}): typeof fetch {
  return async (input, init) => {
    const res = await inner(input, init);
    if (res.status !== 402) return res;
    // A 402 to a request that already carries a payment is the payee rejecting it; the payee was gated before
    // signing, so pass it through and let the payment wrapper report the real error.
    const sent = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    if (sent.has("payment-signature") || sent.has("x-payment")) return res;
    const header = res.headers.get("payment-required");
    let required: PaymentRequired;
    try {
      required = JSON.parse(b64decode(header ?? ""));
      if (!required || typeof required !== "object") throw new Error("not an object");
    } catch {
      throw new X402PaymentBlocked({ allow: false, reason: "no readable PAYMENT-REQUIRED header" });
    }
    const did = required.extensions?.[INAM_X402_EXTENSION]?.info?.did;
    if (typeof did !== "string") throw new X402PaymentBlocked({ allow: false, reason: "payee names no INAM ID" });

    let agent: AgentRecord, reputation: ReputationResult;
    try {
      [agent, reputation] = await Promise.all([inam.getAgent(did), inam.getReputation(did)]);
    } catch (e) {
      throw new X402PaymentBlocked({ allow: false, did, reason: registryMiss(e, "payee INAM ID not found in the registry") });
    }
    // Offers without a string payTo cannot be the bound address; drop them instead of throwing on them.
    const accepts = (Array.isArray(required.accepts) ? required.accepts : []).filter((a) => typeof a?.payTo === "string");
    const decision = decideX402(agent, reputation, accepts.map((a) => a.payTo), policy);
    if (!decision.allow) throw new X402PaymentBlocked(decision);

    const bound = boundWallet(agent)!;
    const headers = new Headers(res.headers);
    headers.set("payment-required", b64encode(JSON.stringify({ ...required, accepts: accepts.filter((a) => a.payTo.toLowerCase() === bound) })));
    return new Response(res.body, { status: 402, statusText: res.statusText, headers });
  };
}
