import type { EvidenceLevel, EvidenceDimensions } from "../../sdk-js/src/core/attestation.js";
import type { PendingSuccession, SuccessionRecord } from "../../sdk-js/src/core/succession.js";
export interface LinkedIdentities {
  agentpass_id?: string;
  aitp_id?: string;
  passport_id?: string;
  erc8004_id?: string;
  a2a_endpoint?: string;
}

export type ExternalKeyType = "ed25519" | "p256" | "secp256k1";

/** How one `linked` entry was verified when it was recorded (SPEC.md §2.1).
 * `key_possession` proves control of `externalPublicKey` at `verifiedAt` — not
 * that the key is authoritative for the identity externally (cross-registry
 * resolution is out of scope, §10). `unverified_claim` is an INAM-signed
 * assertion only (`a2a_endpoint`). */
export interface LinkProof {
  method: "key_possession" | "unverified_claim";
  verifiedAt: string;
  keyType?: ExternalKeyType;
  externalPublicKey?: string;
}

export interface LinkedIdentityProofs {
  agentpass_id?: LinkProof;
  aitp_id?: LinkProof;
  passport_id?: LinkProof;
  erc8004_id?: LinkProof;
  a2a_endpoint?: LinkProof;
}

/** Response shape from POST /agents/:id/link/challenge. */
export interface LinkChallenge {
  challengeId: string;
  challenge: string;
  expiresAt: string;
}

/** Server-side record, stored in the IDEMPOTENCY KV namespace under
 * `link-challenge:<id>` with a matching TTL — never returned to clients
 * wholesale. */
export interface LinkChallengeRecord {
  challengeId: string;
  agentId: string;
  protocol: string;
  externalPublicKey: string;
  keyType: ExternalKeyType;
  challenge: string;
  createdAt: string;
  expiresAt: string;
  used: boolean;
}

export interface AgentRecord {
  id: string;
  capabilities: string[];
  metadata: Record<string, unknown>;
  linked: LinkedIdentities;
  /** Per-protocol assurance metadata for `linked` (SPEC.md §2.1). */
  linkedProof: LinkedIdentityProofs;
  stakeUsd: number;
  createdAt: string;
  /** Whether the registry operator has authorized this agent as a verifier
   * (SPEC.md §12.3) — false by default at registration. An agent cannot make
   * itself a verifier by self-registering; only the registry's configured
   * operator identity can grant this via POST /agents/:id/verifier-status. */
  isAuthorizedVerifier: boolean;
  /** ISO timestamp the agent retired this INAM ID via POST /agents/:id/revoke
   * (SPEC.md §2.2). Absent for an active agent. */
  revokedAt?: string;
  revocationReason?: string;
  /** SPEC.md §2.3 (v0.42): set on a predecessor that handed its identity to
   * this successor ID. Like `revokedAt`, the ID can sign nothing further. */
  succeededBy?: string;
  succeededAt?: string;
  /** SPEC.md §2.3: set on a successor -- the statement both keys signed,
   * naming its predecessor. Verifiable offline with verifySuccession(). */
  succession?: SuccessionRecord;
  /** SPEC.md §2.3: a requested succession still inside its window. The ID
   * works normally until `effectiveAt`; revoking before then cancels it. */
  pendingSuccession?: PendingSuccession;
}

/** SPEC.md §4.1 — the receipt's own self-declared claim of how its parties
 *  say the work was checked, set by agent_b at draft time. **Not** the same
 *  as `IndependentVerificationMethod` (§12) below: this is unenforced today
 *  (only `payer_confirmation` carries real weight), while a Verification is
 *  a separate, signed third-party attestation resource with its own
 *  distinct `method` enum. */
export type VerificationMethod = "payer_confirmation" | "independent_validator" | "test_suite_pass";
export type ReceiptOutcome = "success" | "partial" | "failed";
export type ReceiptStatus = "draft" | "finalized" | "disputed";
export type DisputeStatus = "none" | "open" | "resolved";

export interface ExecutionReceipt {
  receiptVersion: "1.0";
  receiptId: string;
  jobId: string;
  agentA: { id: string; role: "requester" };
  agentB: { id: string; role: "worker" };
  task: { capability: string; specHash: string; createdAt: string };
  result: { outputHash: string; outputUri?: string; completedAt: string };
  settlement?: { paymentRef?: string; amount?: string; currency?: string; method?: string; network?: string; transaction?: string; authorizationCommitment?: string };
  verification: { method: VerificationMethod; verifier?: string; outcome: ReceiptOutcome };
  /** SPEC.md §4.3 (v0.22) — see sdk-js/src/types.ts's ExecutionReceipt for the full doc comment on resolutionDeadline/usedBy. */
  dispute: {
    status: DisputeStatus;
    reason?: string;
    /** null while the receipt is a draft; set when it is countersigned (SPEC §4.3). */
    windowClosesAt: string | null;
    openedBy?: string;
    resolvedAt?: string;
    resolution?: string;
    resolutionDeadline?: string;
    usedBy?: string[];
  };
  signatures: { agentB?: string; agentA?: string };
  status: ReceiptStatus;
  /** SPEC.md §4.4 (v0.19) — see sdk-js/src/types.ts's ExecutionReceipt for the full doc comment. */
  visibility?: "public" | "participants_only";
}

/** Weighted receipt count/success-rate/volume for one side of an agent's
 * history — see ReputationComponents.asProvider/asRequester. Same weighting
 * (pairWeight * counterpartyTrust * decay * attestationBoost) as the
 * aggregate trustScore, just filtered to receipts where this agent held
 * that role. Not a separate 0-100 score (that's real scoring-model design
 * work, not done here) — the raw signal an aggregate trustScore currently
 * merges away. */
export interface ReputationRoleBreakdown {
  receipts: number;
  successRate: number;
  /** Volume denominated in USD (or untagged) only — see
   * ReputationComponents.volumeUsd/volumeByCurrency. */
  volumeUsd: number;
  /** Settlement volume bucketed by `settlement.currency`, never cross-summed. */
  volumeByCurrency: Record<string, number>;
}

export interface ReputationComponents {
  eigenWeight: number;
  /** v0.32: count of two-party finalized receipts (not independently
   * verified — see `attestedReceipts`). */
  finalizedReceipts: number;
  /** @deprecated same value as `finalizedReceipts`; misleading name kept
   * for existing consumers. */
  verifiedReceipts: number;
  rawReceipts: number;
  successRate: number;
  /** Total settlement volume across finalized receipts denominated in USD
   * (currency `"USD"` or untagged) only. An audit found this field summed
   * every currency's raw `settlement.amount` into one USD-labelled number;
   * INAM does no FX, so non-USD volume now lives only in `volumeByCurrency`. */
  volumeUsd: number;
  /** Settlement volume bucketed by normalized `settlement.currency`
   * (uppercased; untagged -> `"USD"`), never converted or cross-summed. */
  volumeByCurrency: Record<string, number>;
  stakeUsd: number;
  decayHalfLifeDays: number;
  /** Count of finalized receipts backed by at least one `verified` Verification
   * (SPEC.md §12.5) — distinct from `verifiedReceipts` above, which really
   * means "two-party finalized," not independently attested. */
  attestedReceipts: number;
  /** v0.32: finalized receipts whose Verification evidence nets out to
   * rejected — each scored as a failed outcome (SPEC.md §12.5). */
  rejectedAttestations: number;
  /** Count of jobs where this agent was the accepted worker and the
   * poster later reported non-performance (SPEC.md §3.3). */
  nonPerformanceReports: number;
  /** This agent's history specifically as agentB (the one who did the work)
   * on its finalized receipts (SPEC.md §5.3). */
  asProvider: ReputationRoleBreakdown;
  /** This agent's history specifically as agentA (the one who requested and
   * countersigned the work) on its finalized receipts (SPEC.md §5.3). */
  asRequester: ReputationRoleBreakdown;
}

export interface ReputationResult {
  trustScore: number;
  /** v0.32 (SPEC.md §5.3): strongest evidence behind this history — read
   * this, not `trustScore` alone, before relying on the score. */
  evidenceLevel: EvidenceLevel;
  /** v0.35 (SPEC.md §5.3): the same evidence as separate dimensions; a registry hint (§5.4). */
  evidence: EvidenceDimensions;
  components: ReputationComponents;
  flags: string[];
}

export type JobStatus = "open" | "accepted" | "completed" | "cancelled" | "nonperformed";

export interface JobOffer {
  agentId: string;
  message?: string;
  createdAt: string;
}

export interface JobRecord {
  jobId: string;
  postedBy: string;
  capability: string;
  specHash: string;
  budget?: { amount?: string; currency?: string };
  status: JobStatus;
  offers: JobOffer[];
  acceptedAgentId?: string;
  acceptedAt?: string;
  receiptId?: string;
  createdAt: string;
  expiresAt?: string;
  /** SPEC.md §3.3 (v0.25) — set only when status transitions to
   * "nonperformed"; a one-sided report by the poster. */
  nonPerformance?: { reportedAt: string; reason?: string };
}

/** SPEC.md §12 — how an independent Verification's signer actually checked
 *  the work. **Not** the same as `VerificationMethod` (§4.1) above: that's
 *  the receipt's own unenforced self-declared claim; this is a separate,
 *  first-class attestation resource's method, with its own distinct enum. */
export type IndependentVerificationMethod = "deterministic" | "agent_attestation";
export type VerificationResult = "verified" | "rejected";

/** SPEC.md §12: independent attestation that a finalized receipt's output
 * actually satisfies its job's requirements. Single verifier, no
 * draft/countersign step — complete and signed on submission. */
export interface VerificationRecord {
  verificationVersion: "1.0";
  verificationId: string;
  receiptId: string;
  jobId: string;
  provider: string;
  verifier: string;
  method: IndependentVerificationMethod;
  outputHash: string;
  result: VerificationResult;
  score?: number;
  evidenceUri?: string;
  createdAt: string;
  signature: string;
}

export interface Env {
  DB: D1Database;
  IDEMPOTENCY: KVNamespace;
  RATE_LIMIT_REGISTER: RateLimit;
  RATE_LIMIT_WRITE: RateLimit;
  RATE_LIMIT_READ: RateLimit;
  /** The one identity allowed to grant/revoke an agent's verifier status
   * (agentService.setVerifierStatus, SPEC.md §12.3). A public identifier
   * (a did:key), not a secret. Deliberately absent from the committed
   * wrangler.jsonc `vars` -- unset (undefined) is the safe default (no one
   * can be authorized as operator) rather than shipping a placeholder value
   * whose private key nobody controls, or worse, one anyone reading the
   * source could reconstruct. A real deployment configures this itself
   * (`vars` or `wrangler secret put`). */
  OPERATOR_DID?: string;
  /** Secret. 8004scan API key, sent as X-API-Key on the wallet check's indexer lookups only. Unset = keyless
   * (1000 requests a day shared with everyone on the same Workers egress IP). */
  ERC8004SCAN_API_KEY?: string;
  /** Optional. With it, the hosted check adds the payTo history line on Ethereum and Base. */
  ALCHEMY_API_KEY?: string;
  /** Payout wallet (public EVM address) for the paid x402 routes, /v1/x402/report
   * and /v1/x402/check. Unset = both routes off. */
  X402_PAY_TO?: string;
  /** INAM ID (did:key) the paid routes name in the 402's `extensions.inam` (SPEC.md §11.2). It must have
   * proved control of X402_PAY_TO through an `erc8004_id` link, or the SDK's gate refuses the route. Unset = no extension. */
  X402_INAM_ID?: string;
  /** CAIP-2 network for that payment; default eip155:8453 (Base). */
  X402_NETWORK?: string;
  /** x402 facilitator base URL; default CDP's (https://api.cdp.coinbase.com/platform/v2/x402)
   * when the CDP_API_KEY_* secrets are set, else https://facilitator.payai.network. */
  X402_FACILITATOR_URL?: string;
  /** Optional CDP API key (id + base64 Ed25519 secret) for the CDP facilitator,
   * which settles on Base and catalogs paid routes in the CDP Bazaar. Secrets. */
  CDP_API_KEY_ID?: string;
  CDP_API_KEY_SECRET?: string;
  /** Hex Ed25519 private key of the hosted demo counterparty (SPEC.md §14),
   * set with `wrangler secret put`. Unset = the /v1/demo routes answer 503. */
  DEMO_PRIVATE_KEY?: string;
  /** Commit the deployed code was built from, set by deploy-api.yml
   * (`wrangler deploy --var GIT_SHA:...`). Unset = null in /v1/health. */
  GIT_SHA?: string;
  /** Hex Ed25519 private key the INAM agent signs Web Bot Auth requests with,
   * published at /.well-known/http-message-signatures-directory. Set with
   * `wrangler secret put`. Unset = that route answers 404. */
  WEB_BOT_AUTH_KEY?: string;
  /** Domain-verification token from the OpenAI plugin portal, served as plain
   * text at /.well-known/openai-apps-challenge (the MCP URL's host). Public,
   * but set with `wrangler secret put` so a deploy doesn't wipe it. Unset = 404. */
  OPENAI_APPS_CHALLENGE?: string;
}

export type AppEnv = {
  Bindings: Env;
  Variables: { agentDid?: string; rawBody?: string; parsedBody?: unknown };
};
