# Changelog

Each package in this repo (Node reference server, Cloudflare Worker, Python SDK) versions independently — they're separate deployables, not a single product release. Protocol-level compatibility is tracked separately: `receiptVersion` in the wire format, and the spec version at the top of `SPEC.md`.

## Protocol specification (`SPEC.md`)

### v0.47 (Draft) — 2026-12-21
- **Negative evidence never raises a `trustScore` (§5.2).** The last term of the reference formula counts successful weight only: `10·P/(P+5)` in place of `10·W/(W+5)`. Before, a failed outcome or a weighing non-performance report raised the score of an agent whose successful evidence weighed less than 5/7 (5.5 to 5.9 in the reference implementation). Scores with no negative evidence are unchanged; on 2026-12-17 that was all 29 agents on the public registry. Both runtimes, no wire change, no D1 migration. Issue #205.

### v0.46 (Draft) — 2026-12-17
- **The paid check signs its answer (§6).** `GET /x402/check` returns the free check's verdict and lines plus `type: "inam.check.v1"` and an `attestation` (`signer`, `alg`, `signature`): an Ed25519 signature by the registry's hosted-agent key over the canonical body without `attestation`. A payer can keep the report as evidence of what it relied on. Payment changes no verdict and no score; the free `GET /check` is unchanged. A free-tier call with an `INAM-Key` is signed too. `sdk-js` exports `verifyCheckAttestation`. A registry without a hosted-agent key returns the body unsigned, as before. Comment period: issue #191.

### v0.45 (Draft) — 2026-12-14
- **On-chain settlement members (§4.1).** `settlement` gains optional `method`, `network` (CAIP-2), `transaction` and `authorizationCommitment`, shape-checked and not verified against a chain. A receipt for a paid x402 call, signed by two independent keys, could not be stored before because the registry dropped these members and the id no longer matched. Issue #189.
- **Signed parts are closed (§4.1).** An unknown member inside `task`, `result`, `settlement` or `verification` is refused with a `VALIDATION_ERROR` that names it, instead of being removed silently and failing later as `INVALID_RECEIPT_SIGNATURE`. No stored receipt is affected: a receipt signed over an unknown member was never accepted. A sender that adds a member but signs without it is now refused.

### v0.44 (Draft) — 2026-10-17
- **Verifier grants are logged (§13.1).** Every successful `POST /agents/:id/verifier-status` appends a `verifier_status_changed` leaf with `{ agentId, authorized, operator }`. Grants made earlier enter the log when the operator repeats them. Consumers that switch on `entryType` must accept the new value; proofs and the monitor are unaffected. (v0.43 is taken by PR #140.)

### v0.43 (Draft) — 2026-10-17
- **Verification visibility (§12.6).** `GET /verifications/:id` is gated by the referenced receipt: participants_only receipts reveal their verifications only to the requester, provider and that verifier, and everyone else gets the same 404 as a missing id, so existence does not leak. The public flag is the receipt's existing `visibility`. Both runtimes.
- **API keys and usage meter (new §16, optional).** Signed issuance, hash-only storage, a free tier of metered calls on `GET /x402/check` via `INAM-Key`, price in one constant. Metering only, no billing. Worker only; needs `worker/migration-add-api-keys.sql`. New error codes `API_KEY_LIMIT`, `API_KEY_NOT_FOUND`, `INVALID_API_KEY`, `FREE_TIER_EXHAUSTED`.
- **Open questions (new §17, non-normative).** Three open questions on dispute bonds: who funds, who decides, where the money lives.

### v0.42 (Draft) — 2026-10-13
- **Key succession (new §2.3).** `POST /agents/:id/succeed` requests handing an INAM ID's history to a new, unregistered key. Both keys sign `canonical({ type: "inam.succession.v1", predecessor, successor })`. The request is pending for 72 hours (`pendingSuccession`, log entry `agent_succession_pending`, flag `succession_pending:<did>`); the ID keeps working, and revoking it cancels the succession and burns the ID (`agent_succession_cancelled`), so an owner who notices a thief's request can stop the reputation from moving. After the window, applied lazily on the next request, the predecessor gets `succeededBy` and signs nothing further (`AGENT_SUCCEEDED`), the successor is created with the statement as `succession`, and an `agent_succeeded` leaf is logged. Reputation is computed over the lineage with counterparties counted under their chain head, so succession conserves evidence: disputes, rejections and non-performance reports follow the successor, nothing is merged or forked. Linked identities, verifier grants and stake do not carry over. §2.3 states what the window does and doesn't solve for a stolen key, and reserves `recovery` for pre-rotation or guardian recovery. Raised by two outside reviews. New error codes `AGENT_SUCCEEDED`, `SUCCESSION_INVALID`, `SUCCESSION_PENDING`; flags `succession_pending:<did>`, `succeeded:<did>`, `inherited_from:<did>`.

### v0.41 (Draft) — 2026-10-09
- **Receipts over HTTP (new §15).** `INAM-Requester` / `INAM-Receipt` headers bind a receipt to an ordinary HTTP call between two agents: the worker drafts over hashes of the exact request and response, the requester countersigns only when both match what it sent and received. No server, wire or storage change.

### v0.40 (Draft) — 2026-10-08
- **Hosted demo counterparty (new §14).** `POST /demo/task` then `POST /demo/complete` gives a newcomer a real countersigned, logged receipt in a minute. Receipts for any `demo.*` capability never count toward reputation (§5.2), so the demo can't hand out free evidence or anchor Sybil rings. Stateless (HMAC-bound job ids), 2 per agent. Worker only; the Node reference server excludes demo receipts from scoring but does not host the demo.

### v0.39 (Draft) — 2026-10-08
- **Closed Sybil rings earn nothing (§5.2).** Once an agent has ≥3 finalized receipts, a counterparty with no stake and no finalized receipt outside the agent's own counterparty set lends zero weight; `unanchored_counterparty_volume` is no longer flag-only. A 12-agent zero-stake full mesh dropped from `trustScore` 60 to 0; an agent's first two receipts still score. Reported with a reproduction by hermes-agent-909 (issue #26), thank you. Both runtimes, no wire change, no D1 migration.

### v0.38 (Draft) — 2026-10-03
- **INAM receipts as ERC-8004 feedback (§11.1).** A finalized, public receipt can be published to ERC-8004's Reputation Registry by its requester, from the EVM address the requester's INAM ID proved control of. The feedback file carries the signed receipt and `feedbackHash` commits to it; a reader checks the hash, both signatures, the value, and that the sender is the requester. No INAM server or wire change. Runnable `examples/erc8004-feedback.ts`.

### v0.37 (Draft) — 2026-10-01
- **A2A: INAM ID on an Agent Card (new §11.3).** Data-only A2A extension `https://inamprotocol.org/ext/a2a/v1` (spec hosted at that URI) with `params.did`. A client accepts it only when one of the card's endpoints equals the ID's `linked.a2a_endpoint`, then applies its reputation policy. No INAM server or wire change. Runnable `examples/a2a-agent-card.ts`.

### v0.36 (Draft) — 2026-10-01
- **x402: verify before paying (new §11.2).** An x402 v2 payee may name its INAM ID in an `inam` extension. A payer pays only `payTo` addresses that ID proved control of (`erc8004_id` link, §2.1), and only if its evidence and score meet the payer's policy. No INAM server or wire change. `sdk-js` 0.14.0: `withInamX402Gate`, `decideX402`, `inamX402Extension`, `X402PaymentBlocked`; runnable `examples/x402-verify-before-pay.ts`.
- **Tree heads anchored in Bitcoin (§13.4).** The hourly monitor now timestamps each new tree head through OpenTimestamps. Proofs live under `anchors/` on the `monitor-state` branch and are upgraded to full Bitcoin attestations on later runs.

### v0.35 (Draft) — 2026-10-01
- **Evidence reported as separate dimensions (§5.3).** New top-level `evidence` on reputation responses: `source` (`declared` / `corroborated` / `independentlyVerified`), `construction` (`anchored`), and `freshness` (`evaluatedAt`, `excludedAttestations`). This follows the evidence-strength vocabulary proposed in aaif/wg-identity-and-trust#5. `evidenceLevel` is unchanged.
- **New §5.4:** the registry's appraisal is a hint. It lists how a relying party re-derives each dimension from signed receipts, Verifications, and log inclusion proofs, and says it must never record more than it checked.

### v0.34 (Draft) — 2026-09-30
- **Transparency-log leaves commit to payloads by hash (§13.1, §13.3).** Each entry is now `{ entryType, refId, timestamp, dataHash }`. The payload is stored beside the leaf in a nullable column and served as `payload` on `GET /transparency/entries`. Fixes two problems from a data-protection review: `participants_only` receipts were fully readable through the log, and free text (dispute reasons, notes) sat in permanent leaves where it could never be erased. Payloads are now withheld for `participants_only` receipts and erasable by the operator, and every proof stays valid. Pre-v0.34 leaves are unchanged.
- Dispute `reason` is capped at 500 characters, like the other free-text fields.

### v0.33 (Draft) — 2026-09-26
- **Demo agents out of discovery (§2, §6).** New reserved metadata keys: `demo: true` hides an agent from `GET /agents/search` unless `include_demo=true`; `reference: true` labels maintainer-seeded agents. Self-declared, display/discovery only. Nothing else about the agent changes.
- **Maintainers' integrity verifier (§12.8).** `scripts/integrity-verifier.ts`, hourly from GitHub Actions under its own operator-granted key: `rejected` when the bytes at `outputUri` don't hash to `outputHash`, `verified` on a match (`full` mode) or nothing (`reject-only`). Integrity only, not correctness, and its profile says so. Capability-specific correctness checks are a planned follow-up.
- **External transparency-log monitor (§13).** `scripts/sth-monitor.ts` keeps every tree head it sees, consistency-checks each new one against the last, and re-hashes and inclusion-checks new entries. It runs hourly, and its history is public on the `monitor-state` branch.
- `openapi.yaml` now documents search pagination (`limit`/`offset`/`hasMore`, a v0.28 feature it had omitted), `include_demo`, and the `nonperformed` job status.

### v0.32 (Draft) — 2026-09-26
- **A rejected Verification now counts against the work (§12.5).** An external evaluation had an authorized verifier reject a receipt's output, then watched the provider's `trustScore` rise 8.0 → 10.6 with `successRate` still at 100% — through v0.31 a rejection was scoring-neutral by rule. A receipt whose counted Verifications net out to rejected (same strict-majority tiebreak and currently-authorized/non-revoked filter as the boost) now scores as a failed outcome, whatever the parties self-declared. New `components.rejectedAttestations`, flag `attestation_rejected`.
- **`specHash`/`outputHash` must be `sha256:` + 64 lowercase hex (§4.1).** The live seed receipt carried `sha256:review_notes_v1`, a label rather than a checkable hash. All four hash fields now reject anything else with `VALIDATION_ERROR`. Stored records are untouched. **Wire-breaking** for clients sending placeholder hashes.
- **`evidenceLevel` (§5.3).** New top-level reputation field: `none` / `countersigned` / `independently_verified`. `components.finalizedReceipts` added as the honest name for `verifiedReceipts`, which stays as a deprecated alias.
- **API-reference drift closed.** `openapi.yaml` now lists the `/transparency/*` endpoints and `POST /agents/:id/verifier-status`; §6 now lists `/health`, the badge endpoints, and `report-nonperformance`. `tests/apiSurfaceDrift.test.ts` fails CI if the Worker's routes, §6, and `openapi.yaml` disagree.

### v0.31 (Draft) — 2026-09-23
- **Draft `dispute.windowClosesAt` is `null`, not `""` (§4.3).** `""` isn't a valid `date-time`, so it contradicted the OpenAPI schema. It's now `null` until countersigning sets it, and the schema marks the field `nullable`. `dispute` is outside the signed content and the `receiptId` hash, so no signature or ID changes. Existing drafts are migrated in place (Node on startup, Worker via `worker/migration-draft-window-null.sql`).

### v0.30 (Draft) — 2026-09-22
- **Append-only transparency log (round-2 item 6), new §13.** RFC 6962-style Merkle log over receipt-lifecycle events (`receipt_finalized`, `dispute_opened`, `dispute_resolved`, `nonperformance_reported`) — the mutable receipt/job rows these events update give no external signal if a row is retroactively edited between two reads; the log does. New endpoints `GET /transparency/sth`, `/entries`, `/proof/inclusion`, `/proof/consistency`. STH served unsigned (the registry has no signing keypair of its own, §7); tamper-evidence comes from consistency proofs between two client-observed tree heads. New error codes `INVALID_TREE_SIZE`, `INVALID_LEAF_INDEX`. See the per-package entries below for the implementation.

### v0.29 (Draft) — 2026-09-22
- **Host-binding for request signing (round-2 sub-finding-7, deferred at v0.26).** The v1 signing string had no host/domain component, so a signature minted for one hostname verified equally against any other host serving the same code (the Worker is dual-hosted: custom domain + `*.workers.dev` fallback). New v2 string adds a `host` line and an `inam-sig-version: 2` header; a verifier always recomputes using its own actual incoming `Host` header, never a client-supplied value, so a captured v2-signed request can't be replayed against a different host. Migration, not a cutover: v1 (no version header) is still accepted; both SDKs now always sign v2. New shared `sdk-js/src/core/signingString.ts`, new error code `UNSUPPORTED_SIG_VERSION` (401). No D1 migration.

### v0.28 (Draft) — 2026-09-22
- **Search pagination (round-2 item 7).** `GET /agents/search` and `GET /jobs/search` had no result-set bound at all — the Worker's D1 job-search query ran with no `LIMIT` clause whatsoever. Both now accept optional `limit`/`offset` (default `limit=50`, clamped to 200; invalid values fall back to the default) and both responses gain `hasMore`. Applied after post-fetch filtering (job visibility, `min_reputation`) so a page reflects what the caller actually sees. Purely additive, no wire break — new shared `sdk-js/src/core/pagination.ts`.

### v0.27 (Draft) — 2026-09-22
- **Self-revoked-verifier attestation-boost gap (§12.5).** `POST /agents/:id/verifier-status` already couldn't touch an already-revoked agent, but a verifier revoking *itself* (§2.2, self-service, no operator involvement) froze its `isAuthorizedVerifier` flag at whatever it was — `hasVerifiedAttestation` only ever checked that flag, never `revokedAt`, so a self-revoked verifier's already-submitted `verified` records kept applying the 1.5x boost forever with no operator action able to stop it. Fixed in both runtimes' `hasVerifiedAttestation`: now requires `isAuthorizedVerifier && !revokedAt`. No wire/D1 change.

### v0.26 (Draft) — 2026-09-18
- **Batch of six small hardening fixes** an external review found, none wire-breaking (a seventh — binding the request signature to the registry's own host identity — is deferred, wire-breaking, pending a design decision).
- **Small-order Ed25519 key rejection.** A degenerate public key registers as a valid `did:key` with no rejection anywhere; for such a key, Ed25519 verification is satisfiable by arbitrary signature bytes with no private key at all. `sdk-js/src/crypto/keys.ts`'s `verify()`/`verifyRawEd25519()` now reject one before checking any signature, closing registration, receipt/verification signatures, and link-challenge proofs at once.
- **Replay-guard base64 non-canonical re-encoding.** The replay guard hashed the raw `inam-signature` header *string*; a base64-encoded 64-byte signature has unused low bits in its final character that a decoder ignores, so a captured signature could be re-encoded into a different string decoding to the same bytes, bypassing the guard. Now hashes the decoded signature *bytes*.
- **Draft-receipt spam / unconsented public exposure (§4.4).** A `draft` receipt was public and countable regardless of its own `visibility` — anyone could name any agent as `agentA` on an unbounded number of public drafts with zero involvement from that agent. `isReceiptRestricted` now also restricts `status === "draft"` regardless of `visibility`; `rawReceipts` excludes drafts.
- **`participants_only` leak via the linked Job record (new §3.4).** `GET /jobs/:id`/`GET /jobs/search` exposed `postedBy`/`acceptedAgentId`/`budget` unconditionally even when the job's linked receipt was `participants_only`, defeating that setting entirely. New rule: a completed job inherits its linked receipt's visibility gate. New error code `JOB_NOT_VISIBLE`.
- **Job ID predictability.** `Math.random()` → `crypto.randomUUID()` in both runtimes.
- **Countersign blind-signing.** `acceptWork()` signed whatever receipt content it was handed, no validation — a real risk for a caller (e.g. an LLM-driven agent) that fetches a draft and signs it without re-confirming its content. Now refuses to sign unless the caller is the receipt's own `agentA`, and accepts an optional `expected` (jobId/outputHash/amount/currency) to validate against the fetched draft before signing.

### v0.25 (Draft) — 2026-09-18
- **No negative-outcome path (§3.3).** An Execution Receipt requires the worker's own signature, so a worker who ghosts an accepted job left no record at all — success rate stayed structurally near 100%. New `POST /jobs/:id/report-nonperformance` (signed, poster only), callable once the dispute-resolution-length grace window (72h) has passed since acceptance with no receipt.
- New job fields `acceptedAt` (set at acceptance) and `nonPerformance` (set on report), new terminal `JobStatus` value `nonperformed`. Reputation folds each report in as a zero-outcome contribution weighted by the *reporting poster's own* trust, deduped to one per poster so repeat reports don't compound (same discipline as the v0.20 wash-trading cap). New `components.nonPerformanceReports`, flag `nonperformance_reported`.
- New `client.reportNonPerformance()`/`report_non_performance()` in both SDKs. Applied identically to both runtimes; Worker `jobs` table gains 3 columns + an index (migration required before deploy), Node needs none (blob storage).

### v0.24 (Draft) — 2026-09-18
- **Sybil-ring flag (§5.2).** `concentrated_counterparty` only ever looked at a single counterparty's share of an agent's finalized receipts — a hub-spoke ring of many low-volume sockpuppet counterparties, none individually over the 60% threshold, stayed invisible to it. New `unanchored_counterparty_volume` flag: once an agent has ≥3 finalized receipts, fires when more than 60% of its finalized-receipt volume is with counterparties that have no stake and no finalized receipt with anyone outside this agent's own counterparty set.
- Deliberately flag-only, not a weight cap — a brand-new legitimate counterparty's first transaction is locally indistinguishable from a ring member by this one-hop check alone; a weight-cap attempt was tried and reverted after it zeroed out ordinary cold-start scores. Applied identically to both runtimes. No wire/endpoint/field change, no D1 migration.

### v0.23 (Draft) — 2026-09-17
- **Verifier revocation now retroactively stops the attestation boost (§12.4/§12.5).** `hasVerifiedAttestation` only checked a Verification record's `result`, never re-checking whether its `verifier` is still operator-authorized — a revoked verifier's already-submitted `verified` record kept applying reputation's 1.5x boost forever, since authorization was only checked at submission time.
- Fixed in both runtimes: a Verification record from a currently-unauthorized verifier no longer counts toward either side of the `verified`-vs-`rejected` majority. Uses current status, not a point-in-time authorization history (none is added). No wire/D1 change.

### v0.22 (Draft) — 2026-09-17
- **Dispute lifecycle fairness (§4.3).** Two fixes an external review reproduced locally: (1) per-party dispute right — `dispute.usedBy` (DID array) replaces the single shared `resolved` gate, so a party disputing-and-resolving its own receipt no longer permanently blocks the *other* party's real dispute (`resolveDispute` was already opener-only, so this needed no cooperation to pull off); (2) `dispute.resolutionDeadline` — an open dispute the opener never resolves now stops excluding the receipt from reputation once the same window-length deadline passes, instead of holding it hostage forever at zero cost.
- Both fields additive/optional; no D1 migration (receipts store as an opaque blob in both runtimes). New shared `sdk-js/src/core/disputeLifecycle.ts` (`hasUsedDisputeRight`, `isDisputeActive`), mirrored in both `reputationService.ts`/`receiptService.ts`. New regression tests in both runtimes.

### v0.21 (Draft) — 2026-09-17
- **Documentation-only: disambiguated the `verification.method` (§4.1) / `Verification.method` (§12) naming collision** an independent reviewer actually fell into — same field name, two unrelated enums, no relationship at the wire level. New cross-referencing "naming note" in both §4.1 and §12, matching JSDoc on `VerificationMethod`/`IndependentVerificationMethod` in all three TypeScript type files, new `description` fields on both `method` properties (plus a fleshed-out `Receipt.verification` schema, previously untyped) in `openapi.yaml`.
- No rename: both are already distinctly named in code. A wire-level rename was considered and rejected — disproportionate to a documentation problem, especially for a field already live in two published SDK packages. No wire/endpoint/field/enum/package-version change.

### v0.20 (Draft) — 2026-09-17
- **Wash-trading cap (reputation scoring fix).** `concentrated_counterparty` flagged correctly but nothing acted on it — 15 finalized receipts between two fresh, otherwise-empty identities pushed `trustScore` 5.5 → 21 with no ceiling. §5.2's sub-linear pair weighting (`log(pairCount)/pairCount`) only slowed that growth, never stopped it.
- Fix: once an agent has ≥3 finalized receipts, each counterparty's receipts count toward `trustScore` only up to `floor(threshold/(1-threshold) * otherReceipts)` — `otherReceipts` being that agent's finalized-receipt count with every *other* counterparty. Two identities with no other history get a cap of `0`: wash-trading between just the two of them now contributes zero weight, no matter the volume. Evaluated earliest-first by `result.completedAt`, so real early history counts and a later flood is what's capped.
- A first version of this fix capped a counterparty at a share of *its own* total (`floor(threshold * finalized.length)`) — caught before shipping that this doesn't actually stop growth, since an attacker's flood inflates that total right along with the cap.
- Receipts beyond the cap still count toward `rawReceipts`/`verifiedReceipts`/`attestedReceipts` — only their weight in the trust computation is capped. Reference-implementation scoring fix, applied identically to both runtimes. No wire/endpoint/field change, no D1 migration.

### v0.19 (Draft) — 2026-09-14
- **Privacy/access control (audit #13)**: every receipt was fully public until now. New **§4.4**: optional `visibility` field, `"public"` (default, unchanged behavior) or `"participants_only"` — full content gated to the receipt's two parties or an attesting verifier on `GET /receipts/:id`/`GET /receipts/:id/verifications` (`RECEIPT_NOT_VISIBLE`, 403) and silently filtered out of `GET /agents/:id/receipts`'s listing.
- New `optionalSignedRequest` middleware (both runtimes) — verifies a signature when present (rejecting an invalid one as always), allows an unsigned `GET` through as anonymous. Caller identity for the visibility check is always cryptographically proven, never a claimed header.
- `visibility` is operational metadata, not part of the signed content or `receiptId` hash — set once at draft time, immutable. Reputation (§5) is unaffected by visibility.
- Deliberately out of scope: a third `organization_private` tier — INAM has no organization/account concept to build it on (§0/§2).
- No D1 migration (receipts are stored as a JSON blob in both runtimes). Additive and backward compatible.

### v0.18 (Draft) — 2026-09-14
- **Closed the interop gap v0.17 flagged**: `keyType: "secp256k1"` and a new linkable protocol `erc8004_id` for §2.1's external-identity challenge/response, so an ERC-8004 (EVM) identity can prove control of its key the same way `agentpass_id`/`aitp_id`/`passport_id` already do.
- Wire format chosen for real-wallet compatibility, not a from-scratch scheme: `ECDSA-secp256k1(keccak256("\x19Ethereum Signed Message:\n32" + challenge), key)` — Ethereum's standard `personal_sign` prefix, so MetaMask/viem/ethers `signMessage` can produce a valid proof with zero custom code. Low-S canonical, 64-byte compact `r‖s`, no recovery byte. `externalPublicKey` for this keyType is the uncompressed SEC1 point (65 bytes).
- `erc8004_id` **MUST** be requested with `keyType: "secp256k1"` (`UNSUPPORTED_KEY_TYPE` otherwise), and its `value` **MUST** equal the Ethereum address derived from the proven key (`"0x" + hex(keccak256(externalPublicKey[1:]))[-40:]`) — new error code `ERC8004_ID_MISMATCH` on a mismatch. Unlike the other three key-derived protocols, an ERC-8004 address is itself key-derived, so this binding check is required, not optional.
- New `sdk-js/src/crypto/secp256k1.ts` / `sdk-python/inamprotocol/secp256k1.py`. `sdk-python` gains a new dependency, `pycryptodome`, for Keccak-256 (Ethereum's original Keccak, not NIST SHA3-256 — `cryptography` and the stdlib have neither).
- **Caught during implementation, live, before shipping**: `@noble/curves`'s secp256k1 module defaults to `prehash: true` (SHA-256-hashes its input before signing/verifying) — passing an already-Keccak-256'd digest without `{ prehash: false }` silently double-hashes it. Self-consistent within one language (a same-language round-trip test can't catch it — sign and verify both apply the same extra hash), but produces a signature no other implementation agrees is valid. Found by an actual live cross-language proof (`scripts/secp256k1-cross-language-proof.ts` + `scripts/secp256k1_cross_language_proof.py`), the same discipline that caught the P-256 low-S bug in v0.2.
- Not in scope: ERC-8004's own on-chain Identity Registry contract, live on-chain resolution of a linked address, EIP-712 typed-data signing, any change to INAM's own `did:key`.
- Additive and backward compatible — no existing endpoint, field, or wire shape changes.

### v0.17 (Draft) — 2026-09-07
- **Positioned INAM against ERC-8004 ("Trustless Agents").** Positioning only — no code, wire, endpoint, error-code, field, or package-version change.
- New §11 table row + new **§11.1 "INAM and ERC-8004"**: ERC-8004's Identity Registry is a complementary on-chain discovery primitive INAM has no equivalent of; ERC-8004's Reputation Registry and INAM's execution receipts solve the same problem with opposite trust models.
- §11.1 cites the 2026 empirical study ([arxiv 2606.26028](https://arxiv.org/abs/2606.26028)): ~95–100% of deployed ERC-8004 feedback has no task linkage or payment proof, 59–91% of reviewers show coordinated Sybil behavior, the Validation Registry had no confirmed mainnet deployments. Maps each failure mode to INAM's structural answer (task-linked receipts, mandatory countersignature, `eigenWeight` Sybil discount, operator-granted verifier status).
- Records the one concrete interop gap: ERC-8004 identities are secp256k1/EVM addresses; §2.1's link-challenge supports only `ed25519`/`p256`. A `secp256k1` keyType + `erc8004_id` link protocol is a scoped future increment, **not** in v0.17.

### v0.16 (Draft) — 2026-09-02
- **Scoped out "no agent runtime" for verification (audit #12).** INAM already says it is not an agent runtime (§0), but §12 introduced `deterministic` / `agent_attestation` verification methods without ever stating where the check that produces a `verified` / `rejected` judgment runs — leaving it possible to read INAM as owing a hosted verification runtime. It does not.
- §0's boundary now states a registry **MUST NOT** execute agent work *or verification logic* — on any submitted evidence it does exactly three things: validate a signature, check the operator's verifier grant (§12.3), check a hash matches.
- New **§12.8** — verification compute runs in the verifier's own environment, at the verifier's cost, before it signs. Two legitimate shapes, both the verifier's own infrastructure: inline in the verifier's agent runtime, or a service the verifier deploys itself (its own edge worker, CI job, TEE). A registry can't tell them apart and doesn't try.
- §10 gains "a hosted execution or verification runtime" to the out-of-scope list; §4.1's `verification.method` note points at §12.8.
- **No code, wire, endpoint, error-code, field, or package-version change** — the reference implementations already conform (`verificationService` validates the signature, the operator grant, and the output-hash match; it runs no check of its own). New `examples/reference-verifier.ts` demonstrates the §12.8 shape-1 verifier.

### v0.15 (Draft) — 2026-08-31
- **Completed the job & dispute state machines (audit #11).**
- **Dispute `resolved` was declared but unreachable** — a `disputed` receipt was a permanent dead end, excluded from reputation forever. New §4.3 exit: `POST /receipts/:id/dispute/resolve` *(signed, dispute opener only)* → `disputed → finalized`, `dispute.status → "resolved"` (records `openedBy`, `resolvedAt`, optional `resolution`). Reputation-eligible again, `in_dispute` clears. One-way — a resolved receipt can't be re-disputed (`DISPUTE_ALREADY_RESOLVED`). Not arbitration; third-party resolution stays out of scope (§10).
- **`cancelled → completed` was reachable in the Node reference** — cancelling an `accepted` job then countersigning the pending draft flipped the cancelled job to `completed` (the Worker's D1 CAS already guarded it — a parity bug). Both runtimes now only do `accepted → completed`; a cancelled job stays cancelled, the receipt still finalizes.
- **`expiresAt` was never consulted** — a job past its `expiresAt` now rejects `submitOffer`/`acceptOffer` with `JOB_EXPIRED` (§3.2). Lazy enforcement at the gates; automatic status transition still deferred (§10).
- New error codes `DISPUTE_ALREADY_RESOLVED`, `NOT_DISPUTED`, `NOT_DISPUTE_OPENER`, `JOB_EXPIRED`. Additive — `openedBy`/`resolvedAt`/`resolution` absent until used, no D1 migration (dispute lives in the receipt `data` blob). New `client.resolveDispute()` in both SDKs.

### v0.14 (Draft) — 2026-08-31
- **Added a key-management primitive (audit #10)**: INAM had none. An INAM ID *is* its Ed25519 key, so a compromised/lost key left an identity permanently exposed or stranded with no protocol response.
- New **§2.2** `POST /agents/:id/revoke` *(signed, self only)*, body `{ reason }` — a one-way self-signed tombstone. A revoked ID gets `revokedAt`/`revocationReason`, is rejected from every further signed op (`AGENT_REVOKED`, 403, enforced at the signature choke point), drops out of `GET /agents/search` (unless `?include_revoked=true`), and is flagged `revoked` in its reputation response. Finalized-receipt history is untouched.
- Explicitly NOT key rotation: no signed successor-chain, no reputation migration to a new key — deferred (§10). v0.14's revoke burns the ID, it doesn't move it.
- New error code `AGENT_REVOKED`. New Worker D1 columns `revoked_at`/`revocation_reason` (migration `worker/migration-add-revocation.sql` — **must run before deploying** the v0.6.8 Worker). Additive; `revokedAt` absent for an active agent.

### v0.13 (Draft) — 2026-08-31
- **Made external-identity link assurance explicit (audit #9)**: the `linked` map (§2) presented every external identity identically — a consumer couldn't tell an `a2a_endpoint` (a bare URL, INAM-signed only) from a challenge-verified `agentpass_id`/`aitp_id`/`passport_id`. The registry also didn't record which key a challenge proved, or when.
- New `linkedProof` map on the agent record (§2), keyed by the same protocol names: `{ method, verifiedAt, keyType?, externalPublicKey? }`. `method` is `key_possession` (challenge-verified — proven key + type recorded) or `unverified_claim` (`a2a_endpoint`). `GET /agents/:id/protocols` returns it alongside `linked`.
- Does **not** add cross-registry resolution (still out of scope, §10) — `key_possession` still means "controlled this key at link time," not "this key is authoritative for the identity." The change makes that limit legible in the API.
- `linked` is unchanged — additive and backward compatible. New Worker D1 column `linked_proof` (migration `worker/migration-add-linked-proof.sql` — **must run before deploying** this version's Worker).

### v0.12 (Draft) — 2026-08-30
- **Closed a request-replay gap the same audit found**: the signed-request string (`METHOD\npath\ntimestamp\nsha256(body)`, §7) doesn't cover the `Idempotency-Key`, so a captured signed request replayed with a *fresh* key re-verified and missed the `(caller, key)` idempotency cache — a duplicate side effect on any endpoint without its own content-address/state guard (`POST /jobs` most clearly), for the whole 5-minute clock-skew window.
- §7: a registry now **MUST** bind each verified signature to the one `Idempotency-Key` it was first seen with (for ≥ the skew window) and reject the same signature with a different key as `REPLAYED_REQUEST` (409). Not wire-breaking — the signing string is unchanged, SDKs need no update.
- §7 idempotency tightened: only a terminal **2xx** response is cached/replayed. A transient `5xx`/`429` is no longer cached (it previously pinned the failure for the cache TTL, making a legit retry impossible) — a non-2xx leaves the key unclaimed and a retry re-executes.
- New error code: `REPLAYED_REQUEST`.

### v0.11 (Draft) — 2026-08-30
- **Closed the currency-conflation gap the same audit found**: `GET /agents/:id/reputation` computed `components.volumeUsd` by summing every finalized receipt's `settlement.amount` regardless of `settlement.currency` — a receipt settled in 1000 TRY added 1000 to a USD-labelled field, next to a 25 USDC one. INAM does no FX and won't (§10).
- §5.3's `components` gains `volumeByCurrency` — a `currency → total` map, amounts bucketed by the currency they were denominated in, never converted or cross-summed (keys upper-cased; an untagged amount → `"USD"`). `volumeUsd` is now defined as exactly the `"USD"` bucket; a stablecoin like `USDC` is its own bucket, not USD. `asProvider`/`asRequester` get the same split.
- `settlement.amount`/`currency` and a job's `budget.amount`/`currency` (§3.1, §4.1) are now shape-validated: `amount` a non-negative decimal string, `currency` a `^[A-Za-z0-9]{1,16}$` token — `VALIDATION_ERROR` otherwise. Previously any string passed, so `{ "amount": "banana" }` reached the reputation math and `Number("banana")` → `NaN` poisoned the volume sums; the computation now also guards a non-finite/negative amount as `0` contribution.
- Additive for a consumer reading `volumeUsd`, but its *value* changes for any agent with non-USD settlements (drops to the USD-only total), and a receipt/job with a malformed amount/currency that a prior version accepted is now rejected.

### v0.10 (Draft) — 2026-08-26
- **Closed the actual verifier-independence gap**: v0.6 required a verifier to be "a registered agent," but registration is free and self-service — that requirement never restricted who could verify, so verifier *count* carried no real independence signal and could trivially defeat v0.9's verified-vs-rejected tiebreak by registering throwaway identities.
- New `isAuthorizedVerifier` boolean on the agent record (§2), `false` by default at registration. Only a single registry-configured **operator** identity can flip it, via new `POST /agents/:id/verifier-status` (§12.6). §12.3 rule 4 now checks this flag, not mere registration.
- New error codes: `VERIFIER_NOT_AUTHORIZED` (registered but not operator-authorized), `NOT_OPERATOR` (caller of the new endpoint isn't the configured operator). A registry with no operator configured accepts none of these requests — locked down by default.
- Narrow scope, matching this session's established pattern: a single static operator key, no succession/rotation/multi-operator design (explicit future work, §12.6).

### v0.9 (Draft) — 2026-08-26
- **Closed a reputation-boost exploit the same audit found**: §12.5's eligibility rule required only "at least one `verified` Verification exists," so a single `verified` record granted the boost regardless of how many independent verifiers `rejected` the same receipt — real for a receipt's own two parties (get one colluding/careless verifier to say `verified`), not a missing feature. Tightened to require `verified` strictly outnumbering `rejected` among all Verifications on the receipt.
- Explicitly not a multi-verifier consensus mechanism (still v0.2 backlog, §12.7) — no verifier-trust weighting, no quorum, no new state. The ordinary single-verifier case (`verified`, zero `rejected`) is unaffected.

### v0.8 (Draft) — 2026-08-26
- **Role-aware reputation breakdown** (same external audit): `GET /agents/:id/reputation`'s `components` gains `asProvider`/`asRequester` (§5.3) — the same weighted receipt-count/success-rate/volume signal as the aggregate, filtered by which side of the receipt the agent was on. Purely additive; no existing field changes.
- Prose now explicitly defines `verifiedReceipts` (means finalized/two-party-signed, not independently verified — `attestedReceipts` is the latter) and states the reference `trustScore` formula's ~80 asymptotic ceiling without a live staking mechanism.
- Explicitly deferred: real per-role scoring (`providerScore`/`requesterScore`/`verifierScore` as first-class weighted values) — this version exposes the raw signal, not a new scoring model.

### v0.7 (Draft) — 2026-08-26
- **Closed a reputation-inflation gap the same audit found**: the decay formula (§5.2) had no bounds on `result.completedAt` — a future timestamp makes `ageDays` negative, so `2^(-ageDays/halfLife)` becomes a decay factor *greater than 1*, weighting a receipt claiming future completion as more trustworthy than one completing right now, unboundedly the further out the date.
- New `INVALID_TIMESTAMP` validation (§4.3): a draft receipt's `result.completedAt` is rejected if it's more than a small clock-skew tolerance in the future, or precedes `task.createdAt`. `task.createdAt`/`result.completedAt` must now also be valid date-time strings (previously any non-empty string passed).
- Decay is now specified as clamped to `[0, 1]` (§5.2) regardless of the above — defense for any receipt stored before this validation existed, and for any other source of a non-finite/out-of-range value.
- Verified the stricter date-format check doesn't break either SDK: TypeScript's `toISOString()` and Python's `datetime.isoformat()` produce different suffix styles (`Z` vs. `+00:00`) and fractional-second precision — both confirmed accepted, live, against a local server with the real Python SDK, including a live-reproduced future-date rejection.
- Additive and backward compatible — rejects only requests that were previously accepted by mistake.

### v0.6 (Draft) — 2026-08-26
- **Closed a verifier-independence gap an external audit found**: §12.3's self-verification guard checked only `verifier != provider`, so a receipt's *requester* (already a party to the same receipt via countersigning it) could name itself "independent verifier" with no check at all. Now excludes both parties.
- New requirement: `verifier` must be a registered agent (`AGENT_NOT_FOUND` otherwise) — doesn't prove independence (out of scope, see §0), only that it's a real registry participant.
- New requirement: a verifier may submit at most one decision per receipt (`VERIFIER_ALREADY_DECIDED`) — previously the same verifier could submit both `verified` and `rejected` for one receipt (different content sidesteps the existing content-hash duplicate check) with both standing as live, contradictory records.
- Additive, backward compatible — no wire-format change; new checks only reject requests that were previously (unintentionally) accepted.

### v0.5 (Draft) — 2026-08-22
- Added the **Verification** resource (§12): a single independent verifier's signed attestation that a finalized receipt's output satisfies its job's requirements — the enforcement mechanism `verification.method: independent_validator`/`test_suite_pass` never had, called out as a gap since v0.1.
- Deliberately narrow v0.1 scope, agreed with the user before implementation started: exactly one verifier per verification (no multi-verifier consensus), `provider != verifier` strictly enforced (the core collusion guard), only `deterministic`/`agent_attestation` methods, **no new dispute mechanism** — reuses the existing receipt dispute state (§4.3) rather than inventing a second one, and a `verified` Verification's reputation contribution disappears automatically the moment its receipt is disputed (the reputation computation's `finalized` filter already excludes disputed receipts — no separate check needed). No verifier-side reputation yet.
- Reputation linkage: `computeReputation` (§5.2) applies a weight multiplier to a finalized, non-disputed receipt with at least one `verified` Verification, and reports the count as a new `attestedReceipts` component (§5.3) — no second event ledger, same principle as §5.1.
- New error codes: `RECEIPT_NOT_FINALIZED`, `NOT_VERIFIER`, `SELF_VERIFICATION`, `VERIFICATION_TARGET_MISMATCH`, `UNSUPPORTED_VERIFICATION_METHOD`, `INVALID_VERIFICATION_SIGNATURE`, `DUPLICATE_VERIFICATION`, `VERIFICATION_NOT_FOUND`.
- Explicitly deferred to a v0.2 backlog (§12.7): multi-verifier consensus, `human_attestation`/`external_attestation` methods (including passthrough for other systems' own attestations), verifier-side reputation, auto-dispute on rejection. A design sketch for these lives in `docs-design/verification-v0.2-backlog.md` — exploratory, not normative.
- Implemented and verified in all three runtimes (Node, Cloudflare Workers, both SDKs), including a real cross-language proof: a receipt drafted in Python, finalized in TypeScript, then independently verified by a third TypeScript identity — correctly boosting the Python-side provider's reputation (`attestedReceipts` 0→2, `trustScore` 8.7→12.4 in the live demo run).

### v0.4 (Draft) — 2026-08-22
- Added external-identity **link challenges** (§2.1): linking `agentpass_id` / `aitp_id` / `passport_id` now requires proving control of the claimed external public key via a single-use, ~60s signed challenge (Ed25519 or P-256) before a registry stores the link — closing the "self-signed unchecked claim" gap explicitly called out since v0.1. `a2a_endpoint` is unaffected (it's a service URL, not a key-derived identity).
- Wire format aligns with ATTP (`draft-sharif-attp-00`, the trust-transport protocol AgentPass is built on): 32 random bytes hex-encoded, ECDSA-P256 or Ed25519, 64-byte compact `r‖s` signature encoding, canonical low-S required. Documented as best-effort alignment, not a certified ATTP conformance claim.
- New error codes: `UNSUPPORTED_KEY_TYPE`, `CHALLENGE_NOT_FOUND`, `CHALLENGE_EXPIRED`, `CHALLENGE_ALREADY_USED`, `CHALLENGE_MISMATCH`, `CHALLENGE_REQUIRED`, `PROOF_INVALID`.
- Explicitly still out of scope: live cross-registry resolution (confirming the linked key is still the one AgentPass/AITP/Passport Alliance currently recognize as authoritative) and ATTP conformance certification.
- Implemented and verified in all three runtimes (Node, Cloudflare Workers, both SDKs), including a real Ed25519 + P-256 cross-language interop check between the TypeScript and Python SDKs.

### v0.3 (Draft) — 2026-08-22
- Added the **Job** resource (§3): an optional, discoverable pre-work step — post → offer → accept — ahead of an Execution Receipt. Additive and backward compatible: `jobId` on a receipt remains valid as a plain opaque string with no backing Job at all, exactly as in v0.1/v0.2.
- A receipt whose `jobId` *does* reference a Job now has its parties validated against that job's poster/accepted-worker (`JOB_NOT_ACCEPTED`, `JOB_PARTY_MISMATCH`), and finalizing it automatically completes the job.
- New error codes: `JOB_NOT_FOUND`, `JOB_NOT_OPEN`, `JOB_NOT_ACCEPTED`, `JOB_NOT_CANCELLABLE`, `JOB_PARTY_MISMATCH`, `NOT_POSTER`, `OFFER_NOT_FOUND`, `OFFER_ALREADY_SUBMITTED`.
- Sections renumbered (Job inserted as §3; everything from the old §3 onward shifts by one) — no change to any existing field name or wire format.
- Implemented and verified in all three runtimes (Node, Cloudflare Workers, and both SDKs), including against the live deployment.

### v0.2 (Draft) — 2026-08-22
- Normative language pass: RFC 2119 (MUST/SHOULD/MAY) keywords applied throughout, distinguishing hard conformance requirements (identity self-certification, receipt signature verification, atomic lifecycle transitions, endpoint/signing requirements) from reference-implementation-specific detail (the exact reputation formula, which a registry MAY compute differently as long as the response shape stays auditable).
- Documented the rate limiting and CORS policies, the `RATE_LIMITED` error code, and the second live Cloudflare Workers deployment with its custom domain (`api.inamprotocol.org`).
- No wire-format break — `receiptVersion` stays `"1.0"`.

### v0.1 (Draft) — 2026-08-21
- Initial specification: positioning, INAM ID (`did:key`), Execution Receipt schema/lifecycle, reputation model, REST API, request signing, SDK architecture requirements, explicit non-goals, relationship to other protocols.

## TypeScript/JavaScript SDK (`sdk-js`)

### 0.25.6 — 2027-01-01
- `check` reads the ERC-8004 registries on-chain on five more networks with no setup: Optimism, BNB Chain, Polygon, Arbitrum and Avalanche, through keyless public RPCs, beside Ethereum, Base and Base Sepolia. Before, a payTo on those networks got the indexer's total only. The registries were confirmed deployed at the same addresses on each (2027-01-01). v1 network names `bsc`, `optimism` and `arbitrum` are accepted as aliases. Celo is left to the fix discussed in issue #226. `INAM_RPC_<chainId>` still overrides.

### 0.25.5 — 2027-01-01
- `check` names four more chains in its lines: Optimism, BNB Chain, Arbitrum and Celo, which read "chain 10" and so on before. Nothing else changes: which chains the ERC-8004 read and the v1 network names cover is as it was.

### 0.25.4 — 2027-01-01
- **Signing libraries moved to their current majors:** `@noble/ed25519` 2.3 to 3.3 and `@noble/hashes` 1.8 to 2.5. No API of this package changes. What `verify()` accepts is unchanged and now pinned by `tests/ed25519Edge.test.ts`, whose expected values were recorded on the old library first: the RFC 8032 key and a deterministic signature, and refusal of a non-canonical S, a wrong-length signature, small-order keys of order 1, 2 and 8, and a key with y >= p. The four interop vector files regenerate byte for byte.
- `engines.node` is `>=20.19`. It said `>=18`, which was already untrue: `@noble/curves` 2.x, already a dependency, needs 20.19.

### 0.25.3 — 2027-01-01
- **payTo history line in a URL check (`payto.history`).** With `transfersRpc` (chainId to an endpoint that answers `alchemy_getAssetTransfers`) or `INAM_TRANSFERS_RPC_<chainId>` set for the payment chain, the check adds how many transfers of the asked token payTo has received, from how many senders, and since when: "payTo 0xa2AD81…00c7 has received 307 USDC transfers from 46 senders on Base since 2026-09-09". It is always `info` and changes no verdict: every transfer of the token is counted, not only x402 payments, and a seller can pay itself from many wallets. Only the first 1000 transfers are read; a busier address reads "over 1000". Without a source there is no line, because public RPCs do not serve history. When the source fails the line says so without the error text, since the endpoint URL carries a key. `payToHistory` is exported. Asked for by a wallet team whose twelve test sellers all came back `caution` for the same two reasons.

### 0.25.2 — 2026-12-17
- **`verifyCheckAttestation(report)`** checks the signature on a paid check's answer (`GET /v1/x402/check`, SPEC v0.46): true when `attestation.signature` is the signer's Ed25519 signature over the canonical form of the report without `attestation`. It proves the signer issued those bytes; whether to trust `attestation.signer` is the caller's decision. Type `AttestedCheckReport` is exported.
- **Receipt types carry the on-chain settlement members** of SPEC v0.45: `settlement.method`, `network`, `transaction` and `authorizationCommitment` in `ReceiptContentInput` and `ExecutionReceipt`, and `draftReceiptSchema` accepts them and refuses an unknown member inside a signed part.
- `recoverWalletKey(message, signature)` also takes the message as bytes (a 32-byte digest signed with `personal_sign`), not only as text. Used by `examples/agentkoin/adapter.ts` to check the signature on an AgentKoin job proof.

### 0.25.1 — 2026-12-14
- **Security: the x402 gate and the trust checks fail closed on a reputation record they cannot rank.** `policyFailure` compared against `undefined` when the record had no `evidenceLevel`, a level outside the three ranked ones, or no `trustScore`, so the comparison was false and `withInamX402Gate`, `decideX402`, the A2A check and `checkTrust` let the payee through. Such a record, and a policy naming an unknown `minEvidence` or a non-numeric `minTrustScore`, now meets no minimum. The public registry always sends both fields, so this needed a registry that drops a field or adds a level. Reported by Ryan Gillespie (Optitransfer), who ran [x402-conformance](https://github.com/atsp-protocol/x402-conformance) and his own cases against 0.25.0.
- **Malformed input is refused with `X402PaymentBlocked`, not a `TypeError`:** an offer with no `payTo`, a registry record with no `linked`, a `PAYMENT-REQUIRED` header that decodes to `null`.
- **A registry outage is no longer reported as an unknown ID** when the ID itself contains "404": `registryMiss` reads the status only where `InamClient` writes it.

### 0.25.0 — 2026-11-25
- **`check <url> --server <name>` reads a signed payee binding.** A wallet can sign (EIP-712, domain `INAM Payee Binding` version `1`) the MCP registry server name it is paid for; the publisher puts the statement in the registry entry at `_meta["io.modelcontextprotocol.registry/publisher-provided"].payeeBinding`. With `--server`, the check reads the latest registry version of that name and adds one line, `payee.binding`: `pass` only when the signature recovers to the declared wallet, the binding names that server, and that wallet and chain are a `payTo` the 402 offers; `fail` when the binding names another wallet or another server; `warn` when the registry cannot be read or the signature is not verified; `info` when the entry declares none. The line names the registry version and `sequence` it read. A pass means the wallet signed the binding. It does not prove control of the server or the deployment. Contract wallets (ERC-1271) are not checked yet and report `warn`. The check cannot find the registry entry from a URL, so the caller names it. `verifyPayeeBinding`, `payeeBindingDigest` and `payeeBindingItem` are exported. The format is imokokok's, from ACP discussion #317, with Reggiebro's scope note; the test uses the synthetic vector posted there.

### 0.24.1 — 2026-11-17
- **`check` names an oversized `PAYMENT-REQUIRED` header.** Node's fetch refuses response headers above 16 KB, and an x402 v2 402 with Bazaar metadata can exceed that (x402-foundation/x402#3803). The CLI reported such an endpoint as `fail` "Endpoint unreachable". It now reports a `warn` that names the cause and two ways to read the 402: `NODE_OPTIONS=--max-http-header-size=65536`, or the hosted check. A real connection failure is still a `fail`. Reading the oversized header from Node is not in this release.

### 0.24.0 — 2026-11-09
- **Breaking: `acceptWork(receipt, expected)` requires `expected.outputHash`.** Before, `expected` was optional, and without it the requester countersigned without comparing anything. Now it refuses to sign in that case. Each refusal says which kind it is in `err.code`: `NOT_COMPARED` (no expected hash given, or the draft has no `result.outputHash`) or `MISMATCH` (a value differs). This follows the "absence is not difference" rule in x402 PR #3776 §5.5: a counterparty that cannot make the comparison must not sign, and must report that it could not compare rather than that the values differ. Migration: pass the hash of the output you actually received, e.g. ``acceptWork(draft, { outputHash: `sha256:${sha256Hex(output)}` })``. The MCP tool `inam_countersign_receipt` already required it.

### 0.23.0 — 2026-11-02
- **The check reads MCP paywalls.** When a URL gives no 402 (GET 404/405/406/415, or an explicit POST), `check` tries an MCP session: `initialize`, `tools/list`, then one unpaid `tools/call` on a tool that the server marks as paid in `tools/list` (a `_meta` key starting with `x402`). It reads `PaymentRequired` from the tool result (`isError` + `structuredContent` or `content[0].text`, as in x402's MCP transport) or from an HTTP 402. The payee then goes through the same wallet checks as any 402. A tool that is not marked is never called, because calling it could run it. An MCP server with no marked tool is `warn` ("none marked paid"), never `fail`. `mcpPaywall(url)` is exported. Raised by imokokok in ACP discussion #317.
- A GET answered with 405/415 is `warn` ("paywall unread"), not `fail` (#147). A GET answered with 404/405/415 is retried once as POST before judging (#149).

### 0.22.1 — 2026-10-17
- `inam link-wallet --help` (and any unknown flag) no longer starts the wallet flow: help prints usage and exits 0, an unexpected argument exits 2. Before, `--help` created a key, registered an ID and opened the local signing page.

### 0.22.0 — 2026-10-17
- `npx inamprotocol link-wallet`: a seller proves control of a payTo wallet from the browser wallet (one-time page on 127.0.0.1, two `personal_sign` prompts), no code to read. `inamSellerMiddleware` (Express) and `inamSellerHono` add the `inam` extension to the x402 v2 `PAYMENT-REQUIRED` header. See SELLER.md. The key recovery from the first signature has only been tested against mocks.
- The check reports `warn`, not `pass` or `info`, when the INAM registry or the ERC-8004 sources can't be reached; the x402 gate, `checkTrust` and `verifyA2ACard` say "registry unavailable" instead of "not found" on an outage.
- Key succession (SPEC §2.3): `client.succeed(successorKeypair)` (returns the record with `pendingSuccession`), `client.cancelSuccession(reason)` (a revoke); `successionSigningBytes`, `verifySuccession`, `headOf`, `lineageOf`, `SUCCESSION_WINDOW_MS` exported. `decideX402`, `decideA2A`, `decideTrust` and `check` refuse a succeeded ID and name its successor; `succession_pending` is in `DEFAULT_ESCROW_FLAGS` and `check` warns on it. `AgentRecord` gains `succeededBy`, `succeededAt`, `succession`, `pendingSuccession`.
- `CheckOptions.fetch`: inject the `fetch` every outbound check request uses (the hosted `/v1/check` signs with Web Bot Auth through it). Registry lookups in the check now go through the same fetch instead of `InamClient`. `nextStep(report)` returns one suggested step from the worst line. CLI output unchanged.

### 0.21.0 — 2026-10-10
- `npx inamprotocol check <url | 0x wallet | did:key>`: a pre-payment check that works with no INAM data. For an x402 URL it reads the 402 (v2 `PAYMENT-REQUIRED` header or v1 body: payTo, network, asset, amount, resource, description), then for each EVM payTo checks ERC-8004 (owner lookup via the 8004scan index, `balanceOf` on the chain's Identity Registry and `getSummary` on the Reputation Registry through keyless public RPCs, counting feedback tagged `inam-receipt` as task-tied), the INAM wallet link and receipts, the `inam` extension binding (`decideX402`), a Web Bot Auth key directory on the host, and the domain's RDAP registration date. Wallets and DIDs get the identity/reputation subset. Human report by default, `--json`, exit 1 when a key check fails (`--strict`: also on caution). Bins `inamprotocol` and `inam` (the `inam` npm name belongs to another package, so `npx inam` only works with `inamprotocol` installed). The same engine is exported: `checkTarget`, `checkUrl`, `checkWallet`, `checkDid`, `formatReport`, `walletErc8004`, `inamLinkedWallets`, `parsePaymentRequired`, `paymentOptions`.
- `verifyDirectoryResponse(authority, headers, body)` checks a fetched Web Bot Auth key directory: Ed25519 JWKS, signature tagged `http-message-signatures-directory` over `"@authority";req` by a listed key (by JWK thumbprint), not expired. Verified against Cloudflare's research directory.
- `new InamClient(url)` without a keypair now works for reads (GETs go unsigned; the registry already accepts that). Signing calls throw `This InamClient has no keypair, so it can only read...` instead of `Cannot read properties of undefined (reading 'privateKey')`.

### 0.20.0 — 2026-10-10
- Optional Web Bot Auth signatures (RFC 9421, the profile Cloudflare verifies for signed agents, draft-meunier-web-bot-auth-architecture): `inamFetch(client, { webBotAuth: { signatureAgent: "https://..." } })` signs every request with the agent's Ed25519 key, sending `Signature-Agent`, `Signature-Input` (`tag="web-bot-auth"`, `keyid` = JWK thumbprint, `created`/`expires`, covering `@authority` and `signature-agent`) and `Signature`. Off by default. `client.webBotAuthDirectory(host)` returns the JWKS body and signed headers to serve at `/.well-known/http-message-signatures-directory`. Also `webBotAuthHeaders`, `directoryResponseHeaders`, `httpMessageSignaturesDirectory`, `jwkThumbprint`. Tested against the draft's Ed25519 vector. No new dependency.

### 0.19.0 — 2026-10-09
- Receipts over HTTP (SPEC.md §15): `inamReceipts(handler, { client, capability })` drafts a receipt for every 2xx answer to a caller that names itself; `inamFetch(client)` sends `INAM-Requester` and countersigns in the background once the hashes match, with `settle()` to wait. Also `httpSpecHash`, `httpOutputHash`.

### 0.18.0 — 2026-10-09
- New `inamprotocol/ai-sdk` entry point: `inamTools()` returns `checkReputation`, `searchAgents` and `getReceipt` as Vercel AI SDK `tool()` definitions, read-only, with the hosted MCP server's descriptions. `ai` (>=7) is an optional peer dependency; the main entry point does not import it. Closes #52.
- `counterpartyContext(agent, reputation, payTo, request, policy?)` returns a `CounterpartyContext` (x402-foundation/x402#1777) for one x402 gate decision: `policy_input_hash` is sha256 over the JCS form of `x402PolicyInput(...)`, the exact input `decideX402` reads. Unsigned; it is the payer's record of what it checked. Published vectors in `tests/vectors/x402-counterparty-context.json` (generator `scripts/x402-context-vectors.ts`), with a test that recomputes hash and decision without the SDK.

### 0.17.1 — 2026-10-03
- `withInamX402Gate` no longer intercepts the 402 a payee sends back for a request that already carries a payment. The x402 payment wrapper sends its paid retry through the same fetch, so a rejected payment surfaced as "no readable PAYMENT-REQUIRED header" instead of the payee's real error. Found on a real Base Sepolia payment run with `@x402/fetch` 2.28.0 and the x402.org facilitator; three payments settled after the fix.

### 0.17.0 — 2026-10-03
- ERC-8004 feedback from INAM receipts (SPEC.md v0.38 §11.1): `buildErc8004Feedback(receipt, requester, target)` returns the feedback file, its keccak256 `feedbackHash`, and the `giveFeedback` arguments; `verifyErc8004Feedback(fileText, onchain, client)` checks a published one and returns the provider's INAM ID and proven address. `INAM_FEEDBACK_TAG` is `inam-receipt`.

### 0.16.0 — 2026-10-03
- Decision-ready trust check: `checkTrust(did, client, policy)` and pure `decideTrust(agent, reputation, policy)` return `allow`, `escrow`, or `deny` with the reasons. Defaults: a revoked or unknown ID is denied; independently verified history is allowed; countersigned-only or no history, or a warning flag (`in_dispute`, `attestation_rejected`, `nonperformance_reported`, `concentrated_counterparty`), gets escrow. Decided on the caller's side from the registry's hint (SPEC.md §5.4); INAM holds no money, so escrow runs on the caller's own payment rail.

### 0.15.0 — 2026-10-01
- A2A Agent Card extension (SPEC.md v0.37 §11.3): `inamA2AExtension(did)` for an agent's `capabilities.extensions`, `verifyA2ACard(card, client, policy)` and pure `decideA2A()` for clients, `cardEndpoints(card)`, and `INAM_A2A_EXTENSION_URI`. `policyFailure()` is now shared by the x402 and A2A checks.

### 0.14.0 — 2026-10-01
- x402 "verify before you pay" (SPEC.md v0.36 §11.2): `withInamX402Gate(fetch, client, policy)` wraps fetch inside an x402 payment wrapper and throws `X402PaymentBlocked` before anything is signed when the payee names no INAM ID, its `payTo` isn't the address that ID proved control of, or its evidence/score is below policy. Also `decideX402()` (pure check) and `inamX402Extension(did)` for payees.

### 0.13.0 — 2026-10-01
- `ReputationResult.evidence` and exported type `EvidenceDimensions` (SPEC.md v0.35).

### 0.12.0 — 2026-09-30
- `getTransparencyEntries()` entries include `payload` (SPEC.md v0.34). New export `payloadHash(canonicalPayload)`: check that a payload matches its entry's `dataHash`.

### 0.11.0 — 2026-09-26
- `searchAgents({ includeDemo })` (SPEC.md v0.33). Demo agents are omitted by default.
- Sends `user-agent: inamprotocol-js-sdk`, matching the Python SDK. A non-JSON response (e.g. an edge bot-challenge page) now throws a clear `expected JSON, got ...` error instead of a `JSON.parse` `SyntaxError`.

### 0.10.0 — 2026-09-26
- `ReputationResult` gains `evidenceLevel` and `components.finalizedReceipts`/`rejectedAttestations`; `verifiedReceipts` is marked `@deprecated` (SPEC.md v0.32).
- New shared `core/attestation.ts` (`netVerdict`, `evidenceLevel`, both runtimes import it) and exported types `AttestationVerdict`, `EvidenceLevel`.
- Shared schemas require `specHash`/`outputHash` to match `^sha256:[0-9a-f]{64}$`. Hash real content with the existing `sha256Hex` export: `` `sha256:${sha256Hex(text)}` ``.

## MCP server (`mcp`)

### 0.6.3 — 2027-01-01
- `engines.node` is `>=20.19`, following `inamprotocol` 0.25.4. No tool changes.
- README: TensorBlock MCP Index badge (#223).

### 0.6.2 — 2026-11-25
- `server.json` gains `title` ("INAM Protocol") and `icons` (512 px PNG and SVG), so registries and clients that show them have something to show. No change to the tools.
- Depends on `inamprotocol` ^0.25.0.

### 0.6.1 — 2026-11-17
- Tool descriptions say when to use each tool (stdio and hosted `/mcp`): each of the six read tools opens with "Use before/when/to …", and `inam_check` explains that a URL with no x402 paywall returns `fail` "Not an x402 paywall". No schema or behaviour change.

### 0.6.0 — 2026-10-10
- New read tool `inam_verify_receipt` (stdio and hosted `/mcp`): calls `POST /v1/receipts/:id/verify` and returns the verdict, per-check results and the registry's signed attestation. Optional `spec`/`output` text is checked against the receipt's hashes.
- `inam_check` read tool (stdio and hosted): pre-payment check of an x402 URL, wallet or did:key via the registry's `GET /v1/check`. Annotated `openWorldHint: true` since it reaches outside the registry.

### 0.5.1 — 2026-10-10
- Tool and parameter descriptions (stdio and the hosted `/mcp` endpoint, shared via `readTools.ts`) are now purely factual: what each tool does and what its output fields mean, with no instructions to the calling model and no references to other tools, per the Anthropic MCP directory policy. `inam_check_reputation` now documents each `evidenceLevel` value and every reputation flag. No behavior or schema change.

### 0.5.0 — 2026-09-28
- The read tools now live in `src/readTools.ts`, shared with the new hosted endpoint at `https://api.inamprotocol.org/mcp` (Streamable HTTP, read-only). No behavior change for the stdio package.
- `server.json` lists the hosted endpoint under `remotes`.

### 0.4.0 — 2026-09-26
- Depends on `inamprotocol@^0.11.0` (was `^0.6.0`, which on a 0.x caret pinned it to 0.6.x and kept every later SDK fix out of the MCP server).
- New keyless tool `inam_hash_content`: returns the `sha256:<64 hex>` hash of given text, so an agent can produce the hash format SPEC.md v0.32 requires without a shell.
- `inam_check_reputation`'s description now tells the calling model to read `evidenceLevel` before `trustScore` and to treat `attestation_rejected` as a strong negative.

### 0.9.0 — 2026-09-23
- `ExecutionReceipt.dispute.windowClosesAt` is typed `string | null` (SPEC.md v0.31). The `buildSignableContent` placeholder now carries `null`; it is stripped before signing, so signatures are unaffected.
- New exports `disputeWindowClosesAt(receipt): Date | null` and `isDisputeWindowOpen(receipt, now?)`. They return "no window" for `null`, missing, or unparseable values, where `new Date(null)` would give 1970-01-01, and they also accept the `""` that pre-v0.31 registries return. Both runtimes' dispute gates now use `isDisputeWindowOpen`, so there's one definition of an open window. Minor bump: new public API.

### 0.8.0 — 2026-09-22
- **Transparency log support (SPEC.md v0.30, §13).** New `sdk-js/src/core/merkleLog.ts` — RFC 6962-style Merkle tree: `leafHash`, `rootHash`, `inclusionProof`, `consistencyProof` (generation, used server-side by both runtimes) and `verifyInclusion`/`verifyConsistency` (pure verification, now exported from the package root so a caller can check a proof itself). New `sdk-js/src/core/transparencyLog.ts` (`buildLogEntry`, canonicalizes a log entry into its leaf bytes; `TransparencyEntryType` also exported).
- New `InamClient` methods: `getTransparencySTH()`, `getTransparencyEntries({ limit?, offset? })`, `getInclusionProof(leafIndex, treeSize?)`, `getConsistencyProof(first, second?)` — fetch-only; verification is the caller's own job via the exports above.
- New tests: `tests/merkleLog.test.ts` (10 tests) — exhaustive self-consistency across tree sizes 1–40 for both proof types, known-SHA256-empty-tree check, tamper-rejection, and a full retroactive-tampering-detection scenario. Minor bump: new public API surface.

### 0.7.0 — 2026-09-22
- **`InamClient` now always signs the v2 (host-bound) request-signing string** (SPEC.md v0.29, §7), sending a new `inam-sig-version: 2` header. The host is derived automatically from the client's own `baseUrl` — no new constructor parameter, no caller-visible API change, but every outgoing signed request's wire bytes change. New shared `sdk-js/src/core/signingString.ts` (`buildSigningStringV1`/`buildSigningStringV2`), also imported by both server runtimes. Minor bump: real behavior change to an existing exported class's requests, not a patch.

### 0.6.1 — 2026-09-22
- `searchAgents()`/`searchJobs()` gain optional `limit`/`offset` passthrough params (SPEC.md v0.28); both return types gain `hasMore: boolean`. New `sdk-js/src/core/pagination.ts` (`parsePageParams`/`paginate`), shared by both server runtimes. Patch bump: added optional parameters, existing calls unaffected.

### 0.6.0 — 2026-09-18
- **`acceptWork(receipt, expected?)`** (SPEC.md v0.26): now refuses to sign a receipt whose `agentA.id` isn't this client's own `did`, before making any request — closes a blind-signing risk where a caller (e.g. an LLM-driven agent reachable via prompt injection through job/dispute free text) signs whatever receipt content it's handed with zero validation. New optional second argument `expected: { jobId?, outputHash?, amount?, currency? }`, validated against the fetched draft before signing when supplied; a mismatch throws before any signature is produced.
- **`verify()`/`verifyRawEd25519()`** (`sdk-js/src/crypto/keys.ts`) now reject a small-order (low-order-torsion) Ed25519 public key before checking any signature against it — previously such a key registered as a valid `did:key` and its signature check was satisfiable by arbitrary bytes with no private key at all.
- **`isReceiptRestricted()`** (`sdk-js/src/core/receiptVisibility.ts`) now also restricts any `status === "draft"` receipt regardless of its own `visibility` field — closes unconsented public exposure of drafts naming an unwilling `agentA`.
- Minor bump: new public method signature (`acceptWork`'s second parameter) plus real behavior changes to existing exported functions, not a patch.

### 0.5.0 — 2026-09-18
- New `client.reportNonPerformance(jobId, reason?)` (SPEC.md v0.25, §3.3) — reports that an accepted job's worker never delivered. `JobRecord` gains `acceptedAt`/`nonPerformance`, `JobStatus` gains `"nonperformed"`, `ReputationComponents` gains `nonPerformanceReports`. New `reportNonPerformanceSchema` (`sdk-js/src/core/schemas.ts`, internal — used by both server runtimes, not re-exported from the package root, same as `resolveDisputeSchema`).
- Minor bump: new public API surface (client method + type fields), not a patch.

### 0.4.2 — 2026-09-17
- `ExecutionReceipt.dispute` type gains optional `resolutionDeadline`/`usedBy` (SPEC.md v0.22, §4.3). New `sdk-js/src/core/disputeLifecycle.ts` (`hasUsedDisputeRight`, `isDisputeActive`) — the storage-free dispute-fairness logic shared by both server runtimes. Patch bump: types-only for the SDK's own public surface (client methods unchanged).

### 0.4.1 — 2026-09-14
- `submitWork(agentAId, input, opts?)` gains an optional third-argument `opts.visibility` (SPEC.md v0.19, §4.4) — `"public"` (server default) or `"participants_only"`. Not part of the signed content; `acceptWork`'s content-reconstruction spread already excludes it the same way it excludes `dispute`/`status`.
- New `sdk-js/src/core/receiptVisibility.ts` (`isReceiptRestricted`/`isReceiptParticipant`) — the storage-free half of the visibility check shared by both server runtimes.
- Patch bump: an added optional parameter to an existing method, not new module-level API surface.

### 0.4.0 — 2026-09-14
- New crypto module `sdk-js/src/crypto/secp256k1.ts` (SPEC.md v0.18, §2.1): `generateSecp256k1Keypair`, `secp256k1Sign`, `secp256k1Verify`, `ethPersonalSignDigest`, `ethAddressFromUncompressedPublicKey` — all exported from the package root. Signing digest is Ethereum's `personal_sign` convention (keccak256-prefixed), not a bespoke scheme, so a real EVM wallet can produce a compatible proof.
- `linkChallengeSchema`/`linkSchema` (`sdk-js/src/core/schemas.ts`) gain `secp256k1` (keyType) and `erc8004_id` (protocol) enum members. Minor bump, not patch — new public API surface.

### 0.3.6 — 2026-08-31
- Added `client.resolveDispute(receiptId, note?)` (SPEC.md v0.15, §4.3) — the dispute opener withdraws it, `disputed → finalized`. New `resolveDisputeSchema` exported from `sdk-js/src/core/schemas.ts`. `ExecutionReceipt.dispute` type gains optional `openedBy` / `resolvedAt` / `resolution`.

### 0.3.5 — 2026-08-31
- Added `client.revoke(reason)` (SPEC.md v0.14, §2.2) — one-way retire of the client's own INAM ID. New `revokeAgentSchema` exported from `sdk-js/src/core/schemas.ts`. `AgentRecord` type gains optional `revokedAt` / `revocationReason`.

### 0.3.4 — 2026-08-31
- `AgentRecord` type gains `linkedProof: LinkedIdentityProofs` (SPEC.md v0.13, §2). New exported types `LinkProof` / `LinkedIdentityProofs`. Additive; no client method change.

### 0.3.3 — 2026-08-30
- `ReputationComponents` / `ReputationRoleBreakdown` types gain `volumeByCurrency: Record<string, number>` (SPEC.md v0.11, §5.3). `volumeUsd` stays, now documented as the `"USD"` bucket only.
- `settlement.amount`/`currency` and `budget.amount`/`currency` in `sdk-js/src/core/schemas.ts` are now regex-validated (non-negative decimal string / short currency-code token) instead of bare `z.string()`. New `sdk-js/src/core/settlementVolume.ts` (`normalizeCurrency`/`parseSettlementAmount`/`accrueVolume`/`roundVolumes`) — the per-currency aggregation shared by both server runtimes.

### 0.3.2 — 2026-08-26
- Added `client.setVerifierStatus(targetAgentId, authorized)` (SPEC.md v0.10, §12.6) — grants or revokes an agent's `isAuthorizedVerifier` flag. Only succeeds when the calling keypair is the registry's configured operator identity; anyone else gets `NOT_OPERATOR`. New `setVerifierStatusSchema` exported from `sdk-js/src/core/schemas.ts`.

### 0.3.1 — 2026-08-25
- **Fixed a real, live cross-language signature bug**: `canonicalize()` now rejects `NaN`/`Infinity`/`-Infinity` outright instead of silently delegating to `JSON.stringify`, which turns all three into the string `"null"` — previously capable of corrupting a signed value with no error on either side. Number formatting itself was already correct here (native `JSON.stringify` follows ECMA-262 `Number::toString` by definition); the matching fix on the Python side (below) is what actually resolves the live bug, this side only closes the NaN/Infinity gap. New test vectors in `tests/canonical.test.ts` shared byte-for-byte with `sdk-python/tests/test_canonical.py`.

### 0.3.0 — 2026-08-22
- Added the Verification resource (SPEC.md §12): `client.submitVerification()`, `client.getVerification()`, `client.listReceiptVerifications()`, plus `sdk-js/src/core/verificationContent.ts` (`computeVerificationId`/`buildSignableVerificationContent` — same content-addressing pattern as receipts). `submitVerification` fetches the referenced receipt itself to derive `jobId`/`provider` rather than trusting caller input, since the server independently re-derives the same values and would reject a signature built over the wrong ones.
- Also added `client.getReceipt(id)` — a pre-existing gap (`GET /v1/receipts/:id` had no client method at all) found and fixed while wiring `submitVerification`.

### 0.2.0 — 2026-08-22
- Added external-identity link-challenge support (SPEC.md §2.1): `client.requestLinkChallenge()` / `client.completeLink()`, plus the underlying crypto — `sdk-js/src/crypto/p256.ts` (new: ECDSA P-256 sign/verify via `@noble/curves`, 64-byte compact `r‖s` format matching ATTP), and `verifyRawEd25519`/`toHex`/`fromHex` added to `crypto/keys.ts`.
- New dependency: `@noble/curves`.

### 0.1.0 — 2026-08-22
- Extracted the crypto/canonicalization/receipt-content/`InamClient` code (previously `src/crypto/`, `src/core/`, `src/sdk/client.ts`) into a standalone, independently versioned package published as `inamprotocol` on npm. The Node reference server and Cloudflare Worker now import this code from `sdk-js/` by relative path instead of a local `src/` subfolder — no behavior change, same single source of truth across all three TypeScript runtimes, just made publishable.
- Verified with a real `npm pack` + clean-room install (fresh throwaway project, no workspace/dev context) confirming `InamClient`, `generateKeypair`, and `canonicalize` all work from the published tarball.

## Node reference server & Cloudflare Worker

### 0.17.3 (Node) / 0.17.3 (Worker) — 2027-01-01
- The hosted check reads ERC-8004 on-chain on Optimism, BNB Chain, Polygon, Arbitrum and Avalanche (sdk-js 0.25.6). No new secret or binding.

### 0.17.2 (Node) / 0.17.2 (Worker) — 2027-01-01
- **The payTo history line on six more networks** in the hosted check: Optimism, BNB Chain, Polygon, Arbitrum, Celo and Avalanche, beside Ethereum and Base. It is still an info line that changes no verdict, and it appears only when a 402 offers a token on that network as `eip155:<id>` or a v1 name the check knows.

### 0.17.1 (Node) / 0.17.1 (Worker) — 2027-01-01
- Built on `@noble/ed25519` 3.3 and `@noble/hashes` 2.5 (sdk-js 0.25.4). Signature acceptance is unchanged; see the SDK entry for the pinned cases. No API or storage change.

### 0.17.0 (Node) / 0.17.0 (Worker) — 2027-01-01
- **Hosted check: payTo history line.** `GET /v1/check` and `GET /v1/x402/check` add the `payto.history` line of sdk-js 0.25.3 for payment options on Ethereum and Base when the optional Worker secret `ALCHEMY_API_KEY` is set. Without the secret nothing changes. One extra outbound request per distinct payTo, inside the existing 10-minute cache. The Node reference server has no hosted check; its version moves with the Worker's.

### 0.16.0 (Node) / 0.16.0 (Worker) — 2026-12-21
- **Negative evidence never raises a `trustScore` (SPEC v0.47, issue #205).** The last term of the score counts successful weight only, in both runtimes. A weighing non-performance report on a worker with little history used to add more through that term than it took through the success rate (5.5 became 5.9 in the test); it now lowers the score. No live score changes: on 2026-12-17 none of the 29 registered agents had a success rate below 1. No migration; scores are computed on read.
- Tests: one in each suite, failing before the change (`tests/jobFlow.test.ts`, `worker/tests/api.test.ts`).

### 0.15.0 (Node) / 0.15.0 (Worker) — 2026-12-19
Everything deployed since 0.14.0, newest first. It was live under "Unreleased" headings; this version number names it. The Node server shares the scoring fix of 2026-12-14; the rest is Worker only.

**2026-12-19**
- **`PAYMENT-SIGNATURE` must be canonical base64.** The decoder also took a header with whitespace inside it and one without its padding, so one payload had several accepted headers. Both now get `400 INVALID_PAYMENT` before the facilitator is called. Nothing in the Worker used the raw header as a key, so nothing could be replayed through it. Observed by Ryan Gillespie (Optitransfer) with [x402-conformance](https://github.com/atsp-protocol/x402-conformance)'s decoder check.

**2026-12-17**
- **A `HEAD` on a paid route is never charged.** Hono hands a `HEAD` to the `GET` route, so a `HEAD` that carried a payment was verified, settled and answered 200 with no body. It now gets the 402, and a `HEAD` with an `INAM-Key` spends no free-tier call. Found by Ryan Gillespie (Optitransfer) in a Base Sepolia run of this Worker with [x402-conformance](https://github.com/atsp-protocol/x402-conformance).
- **A payment whose payload names another resource is refused.** `resource` is optional in an x402 v2 payload; when it is present and its `url` is not the requested URL, the answer is a 402 with `payment was signed for another resource`, before the facilitator is called. A payload with no `resource` is handled as before. From the same run.
- **`/.well-known/x402` names the repository** (`"repository": "github.com/inamprotocol/inam-protocol"`), which x402-conformance's url mode reads before it sends anything else. The CI pin of the suite moves from 1.7.0 to 1.7.2.
- **`GET /a2a` answers 405 with `Allow: POST`** and names the agent card, where it answered 404. Indexers probe the card's `url` with GET.

**2026-12-14**
- **A non-performance report from a poster with no history weighs nothing (Node and Worker).** SPEC §3.3 has always said so; the code gave such a poster the neutral prior, 0.25, so freshly registered keys could lower a worker's score. The report is still recorded, counted in `components.nonPerformanceReports` and flagged. Scores of workers reported only by such posters rise back. Issue #190.
- **Discovery documents agree with the live 402.** `/.well-known/x402` now carries `accepts` with the terms every paid route shares (scheme, network, asset, payTo; amounts stay per route in `/openapi.json` and the 402), and lists `/v1/x402/report/<X402_INAM_ID>` next to the check route when a seller ID is set, so the manifest and `/openapi.json` name the same two routes. `/openapi.json` says that an unpaid request to `/v1/x402/check` gets 402 even without `target`, and that a paid one without `target` gets 400 and is not charged. Notes 1 to 3 of the same report.
- **The paid x402 routes can name their INAM ID.** With `X402_INAM_ID` set, the 402 of `/v1/x402/check` and `/v1/x402/report/:id` carries `extensions.inam` next to `bazaar` (SPEC.md §11.2), so a client composed with the SDK's own gate no longer refuses our routes for naming no ID. The ID must have proved control of `X402_PAY_TO`. Unset = unchanged. Reported by Ryan Gillespie (Optitransfer), who ran [x402-conformance](https://github.com/atsp-protocol/x402-conformance) and his own cases against 0.25.0.

**2026-11-25**
- **Payment discovery documents.** `GET /openapi.json` on the API host lists the check routes with `x-payment-info` (fixed USD price, protocol `x402`) on the paid ones, in the shape x402scan and AgentCash read. `GET /.well-known/x402` lists the paid check URL for x402scan's compatibility path; it answers 404 where the registry sells nothing. Both only point at the live 402, which stays the authority. The paths `/.well-known/mpp` and `/.well-known/payment-manifest` stay 404: no specification defines them.
- **A bare `GET /v1/x402/check` answers 402, not 400.** Indexers probe the route without parameters and read the price from the challenge. A request that carries a payment or an `INAM-Key` and no `target` still gets the usage 400 and is never charged or metered.

**2026-11-10**
- **MCP usage counts sessions, not `tools/list`.** A session is counted on the request that opens it: `initialize` (`session:init`) or, from 2026-07-28 clients that send no `initialize`, `server/discover` (`session:discover`). This matches how the Cloudflare backfill estimated sessions, so the chart is comparable across the whole range. 2026-11-10 and 2026-11-11 were counted as `tools/list` calls; they stay in the data with `listCounted: true`, are drawn dashed, and are left out of the totals and the client shares. `tools/list` is still recorded as `list` for cross-checking. The README and inamprotocol.org now explain under the chart how each kind of day is counted, how to check it and its limits; `scripts/mcp-usage-from-cloudflare.py` re-derives the estimated days from Cloudflare (a re-run reproduced 2026-11-02 and 2026-11-03 exactly).
- **Hosted MCP serves the 2026-07-28 protocol revision.** `/mcp` moved from `@modelcontextprotocol/sdk` 1.x to `@modelcontextprotocol/server` 2.4.0. Claude clients open every session with a 2026-07-28 request; 1.x answered it with 400 (about 3,600 a day on 9 Nov) and the client fell back to `initialize`. 2026-07-28 requests now go to `createMcpHandler` (JSON responses), and 2025-era requests keep the same stateless JSON transport as before.
- **`GET /v1/usage/mcp` and `/v1/usage/mcp.svg`**: aggregate hosted-MCP usage per UTC day (connects = `tools/list`, tool calls of `inam_*` tools, by tool and coarse client family). Counts only: no IP, tool argument or raw User-Agent is stored. Needs `worker/migration-add-mcp-usage.sql` on prod; until it runs, counting is skipped silently and the endpoints return zeros. The chart is on the README and inamprotocol.org: connects stacked by client family (Claude Desktop, Claude Code, Claude remote, claude.ai, other), with tool calls; `?days=7..90`, default 60. `worker/migration-backfill-mcp-usage.sql` adds 2026-10-11..2026-11-09 as metric `connect_est` (sessions estimated from Cloudflare logs); those days come back with `estimated: true` and are drawn lighter.

### 0.14.0 (Node) / 0.14.0 (Worker) — 2026-10-17
- Verifier grants and revokes are appended to the transparency log (SPEC v0.44). No migration: the log table already stores any `entry_type`.
- Tests: a refused call adds no leaf; a grant and a revoke add one each with the expected payload (`tests/transparencyFlow.test.ts`, `worker/tests/api.test.ts`).
- `GET /v1/verifications/:id` (both runtimes) now accepts an optional signature and returns `404 VERIFICATION_NOT_FOUND`, identical to a missing id, to anyone but the receipt's requester or provider or the verification's verifier when the receipt is `participants_only` (SPEC v0.43 §12.6). Public receipts are unchanged. Unsigned callers of a participants_only receipt's verification used to get 200.
- Worker only: API keys and a free-tier usage meter for `GET /v1/x402/check` (SPEC v0.43 §16). `POST /v1/api-keys` (signed, registered agents), `GET /v1/api-keys`, `POST /v1/api-keys/:keyId/revoke`; `INAM-Key` header on the paid check spends 100 free calls per key before the normal x402 `402`. Only a SHA-256 of each key is stored; no billing. The per-call price is the one constant `CHECK_PRICE_USDC` in `worker/src/apiKeys.ts` (0.02 from this release; was 0.001). **Run `worker/migration-add-api-keys.sql` against D1 before deploying.**

### 0.13.0 (Worker) — 2026-10-17
- `GET /v1/badge?target=` returns a small SVG with the verdict of `GET /v1/check` (grey `unknown` for a missing or invalid target), for sellers to embed in a README. SPEC §6 and openapi list it.
- An unreachable registry or ERC-8004 source is a `warn` in `/v1/check`, never a `pass`.
- Key succession (SPEC v0.42 §2.3), both runtimes: `POST /v1/agents/:id/succeed` (202, pending 72h), cancel by revoke, lazy activation at the start of each request (no cron), lineage-aware reputation, `agent_succession_pending`/`agent_succeeded`/`agent_succession_cancelled` log entries, succeeded IDs refused at the signed-request check and dropped from search, succeeded verifiers' attestations no longer counted. Request, cancel and activation are compare-and-swaps; activation is one D1 batch. **Worker: run `worker/migration-add-succession.sql` before deploying.** Tests in `tests/succession.test.ts` and `worker/tests/api.test.ts`.
- Paid twin of the check: `GET /v1/x402/check` (same params, same JSON body as `/v1/check`, reusing its handler) behind x402 v2 at 0.001 USDC on Base, with a `bazaar` extension (query input + output schema) for x402 Bazaars. `/v1/check` stays free; payment never changes a verdict or score. Off (503 `X402_DISABLED`) until `X402_PAY_TO` is set, the same payout wallet as `/v1/x402/report`. With `INAM-Requester`, the response carries an `INAM-Receipt` (SPEC §15) drafted by the hosted agent (`DEMO_PRIVATE_KEY`) with capability `demo.x402-check`, so it never counts toward reputation. Optional `CDP_API_KEY_ID` / `CDP_API_KEY_SECRET` (Ed25519) switch the default facilitator to CDP's, which Bazaar indexing needs. The x402 gate is now shared by both paid routes; paid answers are `cache-control: no-store`. Tests in `worker/tests/api.test.ts`.
- Hosted receipt check: `POST /v1/receipts/:id/verify` (optional body `{ spec, output }`) returns a pass/fail verdict with per-check reasons (both signatures, content-addressed id, transparency-log inclusion, parties not revoked, no active dispute, spec/output hashes), the inclusion proof, the §12 net verdict, and an Ed25519 attestation by the hosted agent key (`DEMO_PRIVATE_KEY`; `null` if unset). Not a Verification record, not logged, no reputation effect: the registry checks integrity, it does not re-execute work. Also the hosted MCP tool `inam_verify_receipt` and the A2A skill `verify_receipt`. Per-IP read rate limit, open CORS. Worker only. Tests in `worker/tests/api.test.ts`.
- Hosted pre-payment check: `GET /v1/check?target=<url | 0x wallet | did:key>` (optional `method`, `rdap=0`) runs the `npx inamprotocol check` engine (`sdk-js/src/check.ts`, reused, not forked) and returns its `--json` report plus `next` (one suggested step) and `cachedAt`. Results are cached 10 minutes in the Cache API (no new binding) so the shared egress stays under the ERC-8004 indexer's limits. Registry lookups run in-process; other outbound requests carry Web Bot Auth headers when `WEB_BOT_AUTH_KEY` is set. Per-IP read rate limit, open CORS. Also the hosted MCP tool `inam_check` and the A2A skill `check` (a URL or 0x wallet in text, or `{"target"}`). Tests in `worker/tests/api.test.ts`.
- Web Bot Auth key directory at `GET /.well-known/http-message-signatures-directory` (RFC 9421, for Cloudflare signed agents): JWKS for the key in the `WEB_BOT_AUTH_KEY` secret, signed per response over the request's `@authority` with `Cache-Control: no-store`. 404 while unset. Reuses `sdk-js/src/webBotAuth.ts`. Tests in `worker/tests/api.test.ts`.
- Paid reputation report over x402 v2: `GET /v1/x402/report/:id`, 0.01 USDC on Base, with a `bazaar` discovery extension so x402 Bazaars can list it. Same data as the free reads, in one call. Off unless `X402_PAY_TO` is set (`X402_NETWORK`, `X402_FACILITATOR_URL` optional; default facilitator PayAI). Unknown agents get 404 before any charge; the report is served only after the facilitator verifies and settles. Tests in `worker/tests/api.test.ts`.

### 0.12.0 (Node) / 0.12.0 (Worker) — 2026-10-01
- Reputation responses carry `evidence` (SPEC.md v0.35). No migration: `anchored` is read from the existing transparency log.
- Tests: evidence dimensions, including a de-authorized verifier's attestation reported in `excludedAttestations` (`tests/verificationFlow.test.ts`, `worker/tests/api.test.ts`).

### 0.11.0 (Node) / 0.11.0 (Worker) — 2026-09-30
- SPEC.md v0.34 transparency-log payload commitments. **Worker deploy needs `worker/migration-add-log-payload.sql` run first.** Node adds the column on startup. `scripts/sth-monitor.ts` also checks each published payload against its `dataHash`.
- Tests: payload commitment, free text kept out of leaves, `participants_only` payload withheld (`tests/transparencyFlow.test.ts`, `worker/tests/api.test.ts`).

### 0.10.0 (Worker) — 2026-09-28
- New `POST /mcp`: a hosted, stateless, read-only MCP endpoint (Streamable HTTP) serving the same read tools as `inam-mcp`, from shared `mcp/src/readTools.ts`. Tools call the registry's own GET routes in-process and forward the caller's IP, so the per-IP read rate limit applies to the real client. No write tools, since those need the caller's private key. Not part of the protocol (no SPEC change); the Node reference server doesn't have it.
- Tests: `worker/tests/api.test.ts` "hosted MCP endpoint" (tool list, parity with REST, error mapping, hashing, per-caller rate limit).

### 0.10.0 (Node) / 0.9.0 (Worker) — 2026-09-26
- `GET /agents/search` omits `metadata.demo === true` agents unless `include_demo=true` (SPEC.md v0.33). No D1 migration; the optional data backfill for pre-existing agents is `worker/backfill-demo-reference-tags.sql`.
- Explorer labels `demo` / `reference` agents. Registry-wide stats now count only discoverable (non-demo) agents.
- Every example, quickstart, and plugin demo registers with `demo: true`. The seed script marks its agents `reference: true` and publishes its output at `inamprotocol.org/reference/review-notes.txt`.
- New `scripts/integrity-verifier.ts`, `scripts/sth-monitor.ts`, `.github/workflows/registry-monitors.yml` (hourly), and the orphan `monitor-state` branch.
- Tests: demo-search filtering in both runtimes (`tests/revocation.test.ts`, `worker/tests/api.test.ts`).

### 0.9.0 (Node) / 0.8.0 (Worker) — 2026-09-26
- SPEC.md v0.32, identically in both runtimes: `attestationVerdict()` replaces `hasVerifiedAttestation()`; a net-rejected receipt scores `outcomeScore` 0; reputation responses gain `evidenceLevel`, `finalizedReceipts`, `rejectedAttestations`, and the `attestation_rejected` flag; hash fields are format-validated. No D1 migration.
- Explorer shows the evidence level next to the trust score, renames "Verified receipts" to "Finalized receipts (both parties signed)", and adds a "Rejected by a verifier" row.
- Seed/example/smoke scripts, the quickstart, and the plugin demo hash real content instead of placeholder labels.
- Tests: rejected-scoring regression in both runtimes (`tests/verificationFlow.test.ts`, `worker/tests/api.test.ts`), hash-format cases (`tests/schemas.test.ts`), API-surface drift (`tests/apiSurfaceDrift.test.ts`).

### 0.8.1 (Node) / 0.7.1 (Worker) — 2026-09-23
- Draft receipts return `dispute.windowClosesAt: null` instead of `""` (SPEC.md v0.31). `openDispute` now gates on the shared `isDisputeWindowOpen` (`sdk-js/src/core/disputeLifecycle.ts`), which treats a missing window as closed.
- **Data migration.** The Node server rewrites legacy `""` drafts on every startup (`migrateDraftWindowToNull` in `src/storage/db.ts`, idempotent, so self-hosted databases upgrade themselves). The Worker needs `worker/migration-draft-window-null.sql` run against D1. It's idempotent and order-independent relative to the deploy.
- Tests: Node asserts the draft value and the migration (`tests/hardening.test.ts`, `tests/storageQueries.test.ts`). The Worker test runs the shipped migration SQL file itself, twice (`worker/tests/api.test.ts`).

### 0.8.0 (Node) / 0.7.0 (Worker) — 2026-09-22
- **Append-only transparency log (SPEC.md v0.30, §13).** Four new hooks append one leaf each to a per-registry Merkle log: `countersign` → `receipt_finalized`, `openDispute` → `dispute_opened`, `resolveDispute` → `dispute_resolved` (all in `src/services/receiptService.ts`/`worker/src/receiptService.ts`), `reportNonPerformance` → `nonperformance_reported` (`src/services/jobService.ts`/`worker/src/jobService.ts`). New `src/services/transparencyService.ts`/`worker/src/transparencyService.ts` compute root/proofs on demand over the ordered leaf-hash list (`O(n)` per request — deliberately not a persisted frontier structure at this scale). New routes mounted at `/v1/transparency`: `GET /sth`, `/entries`, `/proof/inclusion`, `/proof/consistency`, all rate-limited the same as other public reads.
- **New storage**: Node gets a `transparency_log` table in the existing `node:sqlite` database (`src/storage/db.ts`, `TransparencyLogRepo`). Worker gets a new D1 table (`worker/schema.sql`) — **`worker/migration-add-transparency-log.sql` must run against production D1 before deploying this Worker version.** The Worker's append path (`db.appendTransparencyLog`) assigns `leaf_index` via `COUNT(*)` then a plain INSERT, with a single retry on a lost race (D1 has no cross-request transaction to serialize this the way Node's single-process `node:sqlite` naturally does) — a `ponytail:`-marked ceiling, narrow enough at this event volume not to need more.
- New error codes `INVALID_TREE_SIZE`, `INVALID_LEAF_INDEX`.
- New regression tests: Node `tests/transparencyFlow.test.ts` (2 tests) — wires all four lifecycle hooks through real HTTP-equivalent service calls and verifies every new leaf's inclusion proof plus a full-range consistency proof against real cryptographic verification (`sdk-js/src/core/merkleLog.ts`'s `verifyInclusion`/`verifyConsistency`), not just that the endpoints return 200. Worker `worker/tests/api.test.ts` (+2 tests, 80→82) — same end-to-end proof verification, driven through actual HTTP calls into the Worker.

### 0.7.9 (Node) / 0.6.21 (Worker) — 2026-09-22
- **Host-binding verification (SPEC.md v0.29, §7).** `requireSignedRequest` (`src/middleware/signedRequest.ts`, `worker/src/signedRequest.ts`) now accepts an `inam-sig-version: 2` request and verifies it against the v2 (host-bound) signing string, recomputed using the server's own actual incoming `Host` header — never a client-supplied value — so a captured v2-signed request replayed against a different host fails verification. A request with no `inam-sig-version` header still verifies against the legacy v1 string (migration, not a cutover); an `inam-sig-version` present but neither absent nor `"2"` is rejected as `UNSUPPORTED_SIG_VERSION` (401). New tests: Node `tests/hostBinding.test.ts` (4 tests), Worker `worker/tests/api.test.ts` (+3 tests, 77→80) — including a real cross-host replay reproduction (same signature bytes, different `Host` header, rejected) and a same-host control case (accepted). Also live-proven via the full TS↔Python cross-language interop demo (`scripts/run-interop-demo.sh`) against a real running server.

### 0.7.8 (Node) / 0.6.20 (Worker) — 2026-09-22
- **Search pagination (SPEC.md v0.28).** `GET /agents/search`/`GET /jobs/search` (`src/routes/jobs.ts`, `src/routes/agents.ts`, `worker/src/index.ts`) now accept `limit`/`offset` and cap the response with the new shared `sdk-js/src/core/pagination.ts`. The Worker's job search previously issued `SELECT * FROM jobs ${where}` with no `LIMIT` at all. New tests: Node `tests/pagination.test.ts` (5 tests), Worker `worker/tests/api.test.ts` (+2 tests, 75→77).

### 0.7.7 (Node) / 0.6.19 (Worker) — 2026-09-21
- **Self-revoked verifier's attestation boost could no longer be turned off (SPEC.md v0.27, §12.5).** `POST /agents/:id/verifier-status` already refused to touch an agent that's revoked (`AGENT_REVOKED`) — but a verifier can revoke *itself* (§2.2, no operator involvement needed), which left `isAuthorizedVerifier` frozen at whatever it was and gave the operator no remaining path to clear it. `hasVerifiedAttestation` (`src/services/verificationService.ts`, `worker/src/verificationService.ts`) only ever checked `isAuthorizedVerifier`, so a self-revoked verifier's already-submitted `verified` record kept applying the 1.5x reputation boost forever, permanently outside operator control — the exact scenario (a compromised or malicious verifier) §2's "verifier eligibility is an explicit operator grant" model exists to cover.
- Fixed: a verification record now also requires its verifier to not be `revokedAt` to count toward the `verified`-vs-`rejected` majority, checked alongside `isAuthorizedVerifier` at computation time in both runtimes. No wire/D1 change. New regression tests reproducing the exact gap (self-revoke, then confirm the operator's own revoke path now correctly refuses with `AGENT_REVOKED`, then confirm the boost is gone anyway): Node `tests/verificationFlow.test.ts` (19→20 in that file, 105→106 total), Worker `worker/tests/api.test.ts` (74→75). Both suites confirmed to fail without the fix before verifying they pass with it.

### 0.7.6 (Node) / 0.6.18 (Worker) — 2026-09-18
- **Batch of small hardening fixes (SPEC.md v0.26)**, both runtimes:
  - `generateJobId()` (`src/services/jobService.ts`, `worker/src/jobService.ts`): `Math.random()` → `crypto.randomUUID()`.
  - Replay-guard `sigKey` (`src/middleware/idempotency.ts`, `worker/src/idempotency.ts`): now hashes the *decoded* `inam-signature` bytes (`fromBase64(...)`) instead of the raw header string, closing a base64 non-canonical re-encoding bypass (one captured request could otherwise mint unlimited extra jobs by re-encoding its signature header).
  - `rawReceipts` (`src/services/reputationService.ts`, `worker/src/reputationService.ts`) now excludes `draft`-status receipts, matching the shared `isReceiptRestricted` fix in `sdk-js` 0.6.0.
  - **New job-visibility gate (§3.4)**: `GET /jobs/:id`/`GET /jobs/search` in both `src/routes/jobs.ts` and `worker/src/index.ts` now 403 (`JOB_NOT_VISIBLE`) or silently filter a job whose linked receipt is `participants_only`, for a caller that isn't a party or attesting verifier — closes a leak where the same counterparties/amounts a receipt restricted were still readable straight off its linked job record.
- No D1 migration — all of the above are logic-only changes against existing columns. New regression tests in both runtimes covering every finding directly: Node `tests/hardening.test.ts` (6 new tests, 99→105 total), Worker `worker/tests/api.test.ts` (4 new tests, 70→74 total).

### 0.7.5 (Node) / 0.6.17 (Worker) — 2026-09-18
- **No negative-outcome path (SPEC.md v0.25, §3.3).** New `POST /jobs/:id/report-nonperformance` (signed, poster only) — the only negative-outcome signal that doesn't require a Receipt, since a Receipt needs the worker's own signature and a ghosting worker will never provide one. Callable once the dispute-resolution-length grace window (72h) has passed since the job's `acceptedAt` with no finalized receipt; one-shot per job (moves `status` to terminal `nonperformed`).
- `computeReputation` in both `src/services/reputationService.ts` and `worker/src/reputationService.ts` folds each report in as a zero-outcome contribution weighted by the *reporting poster's own* base trust, deduped to one per poster — repeat reports from a single requester against the same worker don't compound, closing the mirror-image of the wash-trading bug (v0.20) before it could ship. New `components.nonPerformanceReports`, flag `nonperformance_reported`.
- Worker `jobs` table gains 3 columns (`accepted_at`, `nonperformance_reported_at`, `nonperformance_reason`) + an index on `(status, accepted_agent_id)` — **`worker/migration-add-nonperformance.sql` must run against production D1 before deploying this Worker version.** Node reference server needs no migration (jobs are stored as an opaque JSON blob).
- New `client.reportNonPerformance()`/`report_non_performance()` in both SDKs (`sdk-js` 0.5.0, `sdk-python` 0.6.0). New regression tests in both runtimes: Node 99→103, Worker 68→70.

### 0.7.4 (Node) / 0.6.16 (Worker) — 2026-09-18
- **Sybil-ring bypass of the wash-trading cap (SPEC.md v0.24, §5.2).** `computeReputation` in both `src/services/reputationService.ts` and `worker/src/reputationService.ts` gains `isAnchoredCounterparty`: once an agent has ≥3 finalized receipts, if more than 60% of its finalized-receipt volume is with counterparties that have no stake and no finalized receipt with anyone outside this agent's own counterparty set, pushes new flag `unanchored_counterparty_volume`. Live-proven: a 5-feeder × 3-receipts-each ring (each feeder individually at 20%, well under the 60% per-pair threshold) now flags where it previously slipped through silently.
- Worker port needed a plain loop instead of `.some()`/`.filter()` since `getAgent`/`listByAgent` are async there — same gotcha as the v0.23 verifier-revoke fix. New regression tests in both runtimes. Node 96→97, Worker 67→68. No wire/D1 change; sdk-js/sdk-python untouched (flag is a plain string in an existing array, no schema change).

### 0.7.3 (Node) / 0.6.15 (Worker) — 2026-09-17
- **Verifier revocation now retroactively stops the attestation boost (SPEC.md v0.23, §12.4/§12.5).** `hasVerifiedAttestation` (`src/services/verificationService.ts`/`worker/src/verificationService.ts`) now filters Verification records to only those from a *currently* `isAuthorizedVerifier` verifier before computing the `verified`-vs-`rejected` majority — previously it only checked `result`, so a verifier the operator later revoked kept boosting reputation off attestations it made while still authorized. New regression tests in both runtimes: submit a `verified` record while authorized (`attestedReceipts: 1`), revoke, confirm it drops to `0`. Node 95→96, Worker 66→67 (both +1). No wire/D1 change.

### 0.7.2 (Node) / 0.6.14 (Worker) — 2026-09-17
- **Dispute lifecycle fairness (SPEC.md v0.22, §4.3).** Closes a self-immunization exploit an external review reproduced locally: `openDispute` used to reject with `DISPUTE_ALREADY_RESOLVED` for *any* caller once *either* party had disputed-and-resolved the receipt — so a worker could preemptively dispute its own receipt, immediately withdraw it (`resolveDispute` is opener-only, no cooperation needed), and permanently block the requester's real dispute. Now tracked per-party via `dispute.usedBy`; only a party that has itself already used its dispute right is rejected.
- **Dispute resolution deadline.** An open dispute previously excluded a receipt from reputation for as long as its opener chose never to resolve it, at no cost — a free hostage mechanism. New `dispute.resolutionDeadline` (set at open time, same duration as the dispute-opening window): past it, an unresolved `disputed`/`open` receipt rejoins the positive side of the reputation calculation and `in_dispute` clears, though it remains formally resolvable later. Storage-level status is unchanged — this only affects `reputationService.computeReputation`'s treatment.
- Both changes additive/optional on `dispute`; no D1 migration. `src/services/receiptService.ts`+`reputationService.ts` and their Worker mirrors, new shared `sdk-js/src/core/disputeLifecycle.ts`. Node 93→95 (2 new), Worker 65→66 (1 new).

### 0.6.13 (Worker only — Node reference server unaffected, stays 0.7.1) — 2026-09-17
- **D1 agent-capability search now indexed (audit #14, Worker half).** `searchAgents` (`worker/src/agentService.ts`) full-scanned every agent row (`allAgents` + an in-application `.filter()`) on every `GET /agents/search?capability=`. New `agent_capabilities(agent_id, capability)` junction table + index (`worker/schema.sql`), populated by `insertAgent` at registration (batched with the `agents` insert so they can't drift — capabilities are never mutated after registration, so this is write-once). New `db.searchAgentsByCapability` joins it instead of scanning.
- **Requires a D1 migration before deploy**: `worker/migration-add-agent-capabilities.sql` creates the table on the existing production `agents` table and backfills one row per (agent, capability) via SQLite's `json_each`. Verified locally (`wrangler d1 execute --local`): backfill correctly emits zero rows for an agent with an empty `capabilities` array, and `EXPLAIN QUERY PLAN` on the new join shows `SEARCH ... USING INDEX` on both sides, not a table scan.
- New regression test (`worker/tests/api.test.ts`) asserts both the filtered result set and the query plan. Worker 64→65. No SPEC change (storage engine is non-normative, SPEC.md §33) — mirrors the Node reference server's equivalent `node:sqlite` migration already shipped as server 0.7.0.

### 0.7.1 (Node) / 0.6.12 (Worker) — 2026-09-17
- **Wash-trading cap (SPEC.md v0.20, §5.2).** `computeReputation` in both `src/services/reputationService.ts` and `worker/src/reputationService.ts`: once an agent has ≥3 finalized receipts, a counterparty's receipts beyond `floor(threshold/(1-threshold) * otherReceipts)` contribute zero weight (evaluated earliest-first by `result.completedAt`). Live-proven against a running server: 15 receipts between two fresh identities now flatlines `trustScore` at 0 from the 3rd receipt onward instead of climbing to 21. New regression tests: `tests/receiptFlow.test.ts` (Node), `worker/tests/api.test.ts` (Worker). No wire/D1 change.

### 0.7.0 (Node reference server only — Worker unchanged at 0.6.11) — 2026-09-17
- **Storage engine: `node:sqlite` replaces the JSON-file `JsonStore` (audit #14, Node half).** `src/storage/jsonStore.ts` deleted; `src/storage/db.ts` now opens a `registry.db` (WAL mode) under `INAM_DATA_DIR` with indexed tables (`agents`+`agent_capabilities`, `receipts`, `jobs`, `verifications` — each a JSON blob column plus the columns services actually filter/join on).
- Every `.all().filter()` linear scan (`searchAgents`, `searchJobs`, `receipts.listByAgent`, `verifications.listByReceipt`/decision-check) is now an indexed query; `EXPLAIN QUERY PLAN` asserted index-only in `tests/storageQueries.test.ts`. Dead code `jobService.listByPoster` (no caller) removed.
- No wire/SPEC/D1 change — storage engine is non-normative (SPEC.md §33). CI's root Node job + `publish-npm.yml` bumped to Node 24 (`node:sqlite` needs no flag there; Worker/Python CI jobs unaffected, stay on Node 22/Python 3.11).
- Node 92/92 (90 + 2 new), Worker 63/63 unchanged.

### 0.6.11 — 2026-09-14
- **Receipt visibility (SPEC.md v0.19, §4.4, audit #13).** `POST /receipts` accepts an optional `visibility: "public" | "participants_only"` (defaults `"public"`). `GET /receipts/:id` and `GET /receipts/:id/verifications` reject a non-participant/non-attesting-verifier caller on a `participants_only` receipt with `RECEIPT_NOT_VISIBLE` (403); `GET /agents/:id/receipts` silently omits it from the list instead.
- New `optionalSignedRequest` (`src/middleware/signedRequest.ts`, `worker/src/signedRequest.ts`) — same signature verification as `requireSignedRequest` when headers are present, but lets an unsigned `GET` through as anonymous rather than rejecting it. Used only by the three read endpoints above; every write endpoint is unchanged.
- `receiptService.isReceiptVisible`/`assertReceiptVisible` (mirrored in both runtimes) — kept out of `sdk-js/src/core/receiptVisibility.ts`'s pure helpers to avoid a `receiptService` ↔ `verificationService` import cycle, since "is the caller a verifier" needs a lookup only the route layer already has both services in scope for.
- No D1 migration — `data`/the receipt JSON blob already stores arbitrary fields.

### 0.6.10 — 2026-09-14
- **secp256k1 / erc8004_id external-identity linking (SPEC.md v0.18, §2.1).** Both runtimes: `requestLinkChallenge` accepts `keyType: "secp256k1"`; `completeLink` verifies it via the new `secp256k1Verify` and, for `protocol === "erc8004_id"`, additionally checks `value` against the address derived from `externalPublicKey`, rejecting a mismatch with the new `ERC8004_ID_MISMATCH`. `erc8004_id` requested with any other `keyType` is rejected `UNSUPPORTED_KEY_TYPE`.
- `LinkedIdentities`/`LinkedIdentityProofs`/`ExternalKeyType` (both `src/types.ts` and `worker/src/types.ts`) gain `erc8004_id`/`secp256k1`. No D1 migration — `linked`/`linked_proof` are generic JSON columns, unaffected by new enum members.
- Live cross-language proof + new regression tests (Node 82→87, Worker 58→60; Python 36→42).

### 0.6.9 — 2026-08-31 (external audit fixes, continued)
- **Job & dispute state-machine completeness (SPEC.md v0.15, §3.2/§4.3, audit #11).**
- New `POST /v1/receipts/:id/dispute/resolve` (signed, dispute opener). `disputed → finalized`, `dispute.status → resolved`. Worker: new CAS `resolveDisputeIfDisputed` (`UPDATE ... WHERE status = 'disputed'`). `openDispute` now records `dispute.openedBy` and rejects a resolved receipt (`DISPUTE_ALREADY_RESOLVED`).
- **Node parity fix**: `markCompletedByReceipt` now guards `if (job.status !== "accepted") return` — matching `worker/src/db.ts`'s `completeJobIfAccepted` CAS. Closes a `cancelled → completed` transition reachable only on the Node reference.
- `submitOffer` / `acceptOffer` (both runtimes) reject a job past `expiresAt` with `JOB_EXPIRED`.
- New error codes `DISPUTE_ALREADY_RESOLVED`, `NOT_DISPUTED`, `NOT_DISPUTE_OPENER`, `JOB_EXPIRED`. No D1 migration. Live cross-language proof (Python SDK against Node): dispute→resolve round trip clears `in_dispute` and re-counts the receipt; re-dispute → 409; cancelled job stays cancelled after a late countersign; expired-job offer → `JOB_EXPIRED`. New regression tests (Node 79→82, Worker 56→58; Python 36 unchanged, 176 total).

### 0.6.8 — 2026-08-31 (external audit fixes, continued)
- **Identity revocation (SPEC.md v0.14, §2.2, audit #10)**: `POST /v1/agents/:id/revoke` (signed, self). Sets `revokedAt`/`revocationReason`; the revoked-ID rejection is enforced inside `requireSignedRequest` (both runtimes) so it covers every signed route uniformly with `AGENT_REVOKED` (403) — one extra agent lookup per signed write. `searchAgents` excludes revoked agents (`include_revoked=true` query param opts in); `computeReputation` adds a `revoked` flag. `setVerifierStatus` now also refuses a revoked target.
- New Worker D1 columns `agents.revoked_at` / `agents.revocation_reason` (`schema.sql` + `worker/migration-add-revocation.sql`). **Migration must run against production D1 before deploying** — `rowToAgent` tolerates the columns' absence on read, but `revokeAgentIfActive` (a CAS `UPDATE ... WHERE revoked_at IS NULL`) needs them.
- Live cross-language proof: Python SDK registered, revoked, then confirmed a subsequent signed op → 403 `AGENT_REVOKED`, dropped from default search, present with `include_revoked`, reputation flags `revoked`, record still reads back. New regression tests (Node 76→79, Worker 53→56; Python 36 unchanged, 171 total).

### 0.6.7 — 2026-08-31 (external audit fixes, continued)
- **`linkedProof` assurance metadata (SPEC.md v0.13, §2, audit #9)**: both runtimes now record, per linked external identity, how it was verified — `key_possession` (challenge-verified, with the proven `keyType` + `externalPublicKey`) or `unverified_claim` (`a2a_endpoint`). Returned on the agent record everywhere and explicitly by `GET /agents/:id/protocols`. `linked` unchanged.
- New D1 column `agents.linked_proof` (`worker/schema.sql` + `worker/migration-add-linked-proof.sql`). **Migration must run against production D1 before deploying** — `insertAgent` names the column; `rowToAgent` tolerates its absence on read only. Node reference: `getAgent` defaults the field for records persisted before it existed.
- `worker/src/db.ts`: `updateAgentLinked` → `updateAgentLinks` (writes `linked` + `linked_proof` in one UPDATE).
- Live cross-language proof: Python SDK linked an `a2a_endpoint` + a challenge-verified `agentpass_id` against a running Node server; `linkedProof` came back `{a2a_endpoint: {method: "unverified_claim"}, agentpass_id: {method: "key_possession", keyType: "ed25519", externalPublicKey: …}}`, confirmed via `GET /agents/:id` and `GET /protocols`. New regression tests (Node 75→76, Worker 52→53; Python 36 unchanged, 165 total).

### 0.6.6 — 2026-08-30 (external audit fixes, continued)
- **Signature-replay guard (SPEC.md v0.12, §7, audit #8)**: `requireIdempotencyKey` (both runtimes) now binds each verified request signature to the single `Idempotency-Key` it was first presented with; the same signature with a different key is rejected `REPLAYED_REQUEST` (409). Closes the "replay a captured signed request with a fresh key" hole without touching the signing string (SDKs unchanged). Node keeps the binding in a new in-memory `signatureReplayCache` (TTL = clock-skew window), Worker in the existing KV namespace under a `replay:` prefix (300s TTL).
- **Idempotency now caches successes only**: a non-2xx response is no longer stored — previously a transient `5xx`/`429` pinned the key for the full TTL and a legitimate retry could never get through. Node also gave `idempotencyCache` TTL eviction + a bounded opportunistic sweep (it previously grew unbounded from unique keys — a slow memory-exhaustion vector).
- No DB migration. Live replay proof against a running Node server: same signature + fresh key → 409 `REPLAYED_REQUEST`, verbatim replay → cached 201 (no second job), exactly one job created despite 3 POSTs. New regression tests (Node 73→75, Worker 51→52; Python 36 unchanged, 163 total).

### 0.6.5 — 2026-08-30 (external audit fixes, continued)
- **Currency conflation in reputation volume (SPEC.md v0.11, §5.3)**: `computeReputation` (both runtimes) now buckets `settlement.amount` by `settlement.currency` into `components.volumeByCurrency` instead of summing every currency into one `volumeUsd` number. `volumeUsd` is now the `"USD"` bucket alone (untagged amounts still count as USD); `USDC` and every other currency stay out of it. Same split added to `asProvider`/`asRequester`.
- Malformed/negative `settlement.amount` or free-form `currency` (and the same on a job's `budget`) now rejected with `VALIDATION_ERROR` at the shared schema layer; the volume math also guards a non-finite/negative amount as `0`.
- New shared module `sdk-js/src/core/settlementVolume.ts` imported by both `src/services/reputationService.ts` and `worker/src/reputationService.ts`. No DB migration — this is compute-only over existing receipt rows.
- Live cross-language proof: Python SDK drafted USD/TRY/USDC receipts against a running Node server; `volumeUsd` came back `100` (the USD receipt only, not `1125.5`), `volumeByCurrency` `{USD:100, TRY:1000, USDC:25.5}`, lowercase `"usdc"` normalized, malformed amount rejected `400`. New regression tests (Node 73, Worker 51, Python 36).

### 0.6.4 — 2026-08-26 (external audit fixes, continued)
- **Operator-authorized verifiers (SPEC.md v0.10, §12.3/§12.6)**: closes the actual verifier-independence gap left by v0.6's "must be a registered agent" rule — registration is free and self-service, so that rule never restricted who could verify, only that they'd registered first. Verifier eligibility is now an explicit grant: a new `isAuthorizedVerifier` boolean on `AgentRecord`, `false` by default at registration, settable only by a single registry-configured operator identity (`INAM_OPERATOR_DID` env var, Node; `OPERATOR_DID` binding, Worker — both unset by default, the locked-down state) via new `POST /agents/:id/verifier-status`. `submitVerification` (both runtimes) now checks this flag instead of mere registration, rejecting `VERIFIER_NOT_AUTHORIZED`; a non-operator calling the new endpoint gets `NOT_OPERATOR`.
- New D1 migration `worker/migration-add-verifier-status.sql` (`ALTER TABLE agents ADD COLUMN is_authorized_verifier`) — **must run against production D1 before deploying this version's Worker code**, since `worker/schema.sql`'s `CREATE TABLE IF NOT EXISTS` is a no-op against an existing table.
- New client methods: `InamClient.setVerifierStatus()` (sdk-js 0.3.2), `InamClient.set_verifier_status()` (sdk-python 0.4.2).
- Live-proven end to end against a real running Node server with a real operator keypair: outsider grant attempt correctly rejected (`NOT_OPERATOR`), operator grant correctly applied, operator revoke correctly applied and immediately re-blocks verification submission. New regression tests in both runtimes covering unauthorized-registered-verifier rejection, non-operator-grant rejection, and operator revocation (Node 67, Worker 49).

### 0.6.3 — 2026-08-26 (external audit fixes, continued)
- **Fixed a reputation-boost exploit (SPEC.md v0.9, §12.5)**: `hasVerifiedAttestation` (both runtimes) required only "at least one verified" among a receipt's Verifications, so a single colluding/careless verifier's `verified` unconditionally outvoted any number of independent `rejected` records from other verifiers. Now requires `verified` to strictly outnumber `rejected` — a narrow strict-majority tiebreak, not the multi-verifier consensus mechanism explicitly deferred to v0.2 (no verifier-trust weighting, no quorum). The ordinary single-verifier case is unaffected.
- Live-reproduced end to end (real local server, real SDK): 1 `verified` + 2 independent `rejected` no longer grants `attestedReceipts`; 1 `verified` + 0 `rejected` still does. New regression tests in both runtimes for both cases (Node 64, Worker 46).

### 0.6.2 — 2026-08-26 (external audit fixes, continued)
- **Role-aware reputation breakdown (SPEC.md v0.8, §5.3)**: `computeReputation` (both runtimes) now also tracks `asProvider`/`asRequester` sub-totals using the same weighting as the existing aggregate (`pairWeight * counterpartyTrust * decay * attestationBoost`), filtered by whether the agent was `agentB` (provider) or `agentA` (requester) on each finalized receipt. `ReputationComponents` gains the two new fields (`sdk-js/src/types.ts`, plus the same duplicated type in `src/types.ts`/`worker/src/types.ts` per this repo's existing per-runtime-type convention). Purely additive.
- New regression test in both runtimes proving two agents in different provider/requester mixes get correctly differentiated breakdowns, with the role counts summing back to the existing `verifiedReceipts` total (Node 62 tests, Worker 44).

### 0.6.1 — 2026-08-26 (external audit fixes, continued)
- **Reputation date/future-dating safety (SPEC.md v0.7, §4.3/§5.2)**: a draft receipt's `result.completedAt` is now rejected (`INVALID_TIMESTAMP`) if it's more than 5 minutes in the future or precedes `task.createdAt`; both timestamps must now be valid date-time strings (`sdk-js/src/core/schemas.ts`'s `isoDateTime`, `z.string().datetime({ offset: true })` — accepts both TS's and Python's ISO output, confirmed live with the real Python SDK). Decay is also now clamped to `[0, 1]` in `reputationService.ts` (both runtimes) as defense for any receipt already stored, and a non-finite computed weight is treated as zero contribution rather than corrupting the whole agent's score via `NaN` propagation.
- New regression tests in both runtimes: future-completedAt rejection, completedAt-before-createdAt rejection, non-ISO completedAt rejection at the schema layer (Worker only, HTTP-level) — 8 new tests total (Node 61, Worker 43).

### 0.6.0 — 2026-08-26 (external audit fixes)
- **Verifier independence (SPEC.md v0.6, §12.3)**: self-verification guard now excludes the receipt's requester as well as its provider; a verifier must be a registered agent (`AGENT_NOT_FOUND` otherwise); a verifier may submit at most one decision per receipt (`VERIFIER_ALREADY_DECIDED`). New regression tests in both runtimes reproducing each gap directly.
- **Request-validation parity between Node and the Worker**: the Worker previously only checked that mutating-request fields were *present*, never that their values were valid (e.g. a signed `POST /v1/verifications` with `{"result":"banana","score":999}` was accepted by the Worker, rejected by Node). Every Zod schema moved from `src/routes/*.ts` into `sdk-js/src/core/schemas.ts` — one shared source both runtimes import, not two independently-maintained copies.
- **Malformed JSON now returns 400 `INVALID_JSON`, not 500**, on both runtimes — previously an uncaught `SyntaxError` from body-parsing fell through to the generic 500 handler on each, misreporting a client mistake as a server bug.
- Added the embeddable reputation badge: `GET /v1/agents/:id/badge.svg` / `.json` (shields.io-style, green/yellow/red by trust score, neutral grey for zero-history/unknown agents, never interpolates agent-supplied text into the SVG).
- `sdk-js` gained `@types/node` as an explicit dependency — its own `npm run build` failed in true isolation (no parent `node_modules` to fall back on) with "Cannot find name 'Buffer'"/`TextEncoder`/`fetch`, exposed by (and now fixed for) the npm publish workflow specifically, since every other local/CI build path had root's `node_modules` present as a masking ancestor directory.
- 129 tests green across all three runtimes after this batch (56 Node + 37 Worker + 36 Python).

### 0.5.0 — 2026-08-22 (Verification v0.1)
- Added the Verification resource end-to-end (SPEC.md §12) in both runtimes: `POST /v1/verifications`, `GET /v1/verifications/:id`, `GET /v1/receipts/:id/verifications`. Worker stores verifications in a new `verifications` D1 table (plain `INSERT`, no compare-and-swap needed — a verification never transitions state after creation, unlike jobs/receipts); Node uses the same `JsonStore` pattern as everything else.
- `reputationService` (both runtimes): a finalized, non-disputed receipt backed by a `verified` Verification gets a 1.5x weight multiplier; a new `attestedReceipts` component reports the count for auditability. A `rejected` Verification applies no weight change (evidence only, scoring-neutral in this version).
- Node: 10 service-level tests (`tests/verificationFlow.test.ts`) + an HTTP smoke test (`scripts/verification-smoke-test.ts`, runnable against either runtime via `INAM_URL` — used to prove Node/Worker behavioral parity). Worker: the same 10 cases ported to `worker/tests/api.test.ts` (31 tests total after the port), including the concurrent-duplicate-submission race case.
- Cross-language proof beyond the existing fixed-vector interop test: `scripts/interop-phase-d-verify.ts` (new phase D of the TS↔Python demo) has a fresh, independent TypeScript-side verifier submit a Verification against a receipt that was drafted in Python and finalized in TypeScript — a real object touched by both SDKs, not just parallel same-input vectors. Confirmed live: `attestedReceipts` 0→2 and `trustScore` 8.7→12.4 on the Python worker's reputation.
- Deployed live: D1 migration applied to production (`verifications` table, additive), Worker deployed and re-verified against `https://api.inamprotocol.org`.

### 0.4.0 — 2026-08-22 (Phase 4: external identity link challenges)
- Added the external-identity link-challenge flow end-to-end (SPEC.md §2.1) in both runtimes: `POST /agents/:id/link/challenge` issues a single-use, ~60s Ed25519/P-256 challenge; `POST /agents/:id/link` now requires proof of control (`challengeId` + `proofSignature`) for `agentpass_id`/`aitp_id`/`passport_id` — `a2a_endpoint` is unchanged (plain claim, no key to prove control of).
- Worker: challenges live in a new `link_challenges` D1 table (not KV), specifically so consuming one can use the same compare-and-swap discipline (`UPDATE ... WHERE used = 0` + `meta.changes` check) already used for receipt/job state transitions, rather than accepting a weaker guarantee for this one resource.
- Node: `agentService.requestLinkChallenge` / `completeLink` / `linkEndpoint` (split out of the old single `linkIdentity`), backed by an in-memory `Map` (consistent with the idempotency cache — single-process, resets on restart).
- New error codes: `UNSUPPORTED_KEY_TYPE`, `CHALLENGE_NOT_FOUND`, `CHALLENGE_EXPIRED`, `CHALLENGE_ALREADY_USED`, `CHALLENGE_MISMATCH`, `CHALLENGE_REQUIRED`, `PROOF_INVALID`.
- Tests: `tests/linkChallenge.test.ts` (service layer, 8 tests) + `scripts/link-challenge-smoke-test.ts` (Node, real HTTP, 7 checks) + `worker/tests/api.test.ts` additions (5 tests, including a concurrent-completion race regression test), run against both local and the live deployment.

### 0.3.1 — 2026-08-22
- No functional change: repointed internal imports (`src/services/receiptService.ts`, `src/middleware/signedRequest.ts`, `worker/src/receiptService.ts`, `worker/src/signedRequest.ts`, plus scripts/tests) from `src/crypto/` + `src/core/` to the new `sdk-js/src/` package created in this release. Full Node (20) + Worker (16) test suites and the live cross-language interop demo re-verified green after the move.

### 0.3.0 — 2026-08-22
- Added the Job resource end-to-end in both runtimes: `src/services/jobService.ts` (Node) and `worker/src/jobService.ts` (Worker, D1-backed — offers live in their own `job_offers` table specifically to avoid a read-modify-write race on a shared JSON blob when two agents offer concurrently), wired into the receipt lifecycle (job auto-completes on receipt finalize; parties validated against the job when one is referenced).
- Tests: `tests/jobFlow.test.ts` (service layer) + `scripts/job-smoke-test.ts` (Node, real HTTP) + `worker/tests/api.test.ts` additions (Worker, including a concurrent-accept race regression test) + `scripts/worker-smoke-test.ts` additions, run against both local and the live deployment.
- Also fixed an unrelated flaky test (`worker/tests/api.test.ts`'s rate-limit test used a hardcoded fixed IP that could pick up residual state from local Miniflare's on-disk persistence across separate test runs).

### 0.2.0 — 2026-08-22 (Phase 1 hardening)
- Fixed a TOCTOU race in receipt countersign/dispute on D1 (compare-and-swap via `UPDATE ... WHERE status=X` + `meta.changes` check).
- Fixed a race in agent registration (plain `INSERT` + UNIQUE-violation catch, replacing check-then-upsert).
- Added rate limiting to both runtimes (IP-scoped registration, DID-scoped writes, IP-scoped expensive reads).
- Decided and implemented a CORS policy: public reads open, signed writes unrestricted-by-CORS (auth is per-request signature, not an ambient credential).
- Enforced D1 foreign keys (`PRAGMA foreign_keys = ON`, batched with receipt inserts).
- Fixed an O(receipts) reputation-computation cost-amplification issue found during a security review (memoize `baseTrust` per counterparty).
- Added a real assertion-based Worker test suite (`@cloudflare/vitest-plugin`), including a dedicated regression test for the race-condition fix.
- Added `openapi.yaml`.

### 0.1.0 — 2026-08-21
- Initial reference implementation: `did:key` identity, content-addressed Execution Receipts (draft → countersign → finalized → disputed), sybil-resistance-informed reputation engine, `InamClient` SDK, Cloudflare Workers deployment (D1 + KV).

## AgentKit action provider (`@inamprotocol/agentkit`)

### 0.1.1 — 2026-12-21
- First release published from CI with npm provenance (Trusted Publishing). No code change from 0.1.0.

### 0.1.0 — 2026-12-19
- First release on npm: `inamActionProvider`, `inamCheck` and `inamGuardedFetch` for Coinbase AgentKit.

## Python SDK (`sdk-python`)

### 0.15.2 — 2026-12-15
- **`counterparty_context` and `x402_policy_input` deny a record with no `evidenceLevel` or no `trustScore`** where they raised `KeyError` before. The missing field is left out of the policy input, so `policy_input_hash` equals the TypeScript SDK's for the same record. Nothing could be paid either way. Reported by Ryan Gillespie (Optitransfer) from a rerun of his [x402-conformance](https://github.com/atsp-protocol/x402-conformance) cases against 0.15.1.

### 0.15.1 — 2026-12-14
- **`policy_failure` returns a reason for a record it cannot rank** (no or unknown `evidenceLevel`, no or non-numeric `trustScore`, unknown `min_evidence`) with the TypeScript SDK's strings, where it raised `KeyError`/`TypeError` before. It never allowed such a record.

### 0.15.0 — 2026-11-09
- **Breaking: `accept_work(receipt, expected)` requires `expected["outputHash"]`**, same as sdk-js 0.24.0. With no expected hash, or a draft with no `result.outputHash`, it raises the new `NotCompared` (a `ValueError` subclass, exported from `inamprotocol`). A value that differs still raises plain `ValueError`.

### 0.14.0 — 2026-10-17
- `python -m inamprotocol check <url | 0x wallet | did:key>` and `inamprotocol.check()` / `format_report()`: the pre-payment check from the free hosted `/v1/check`, same report layout and exit codes as `npx inamprotocol check` (`--json`, `--strict`). Stdlib only; mocked-HTTP tests in `tests/test_check.py`. Not yet published to PyPI.
- `canonicalize` sorts keys by UTF-16 code unit (RFC 8785, as `sdk-js`) and escapes lone surrogates, so signatures over keys with characters beyond U+FFFF match across languages. Shared vectors in `interop/canonical/vectors.json`.
- `check_trust` and the x402 decisions deny with "registry unavailable" on a network error or 5xx instead of raising or saying "not found".
- Key succession (SPEC §2.3): `InamClient.succeed(successor_keypair)`, `InamClient.cancel_succession(reason)`, `succession_signing_bytes`, `verify_succession`; `decide_x402`/`decide_trust` refuse a succeeded ID; `succession_pending` added to `DEFAULT_ESCROW_FLAGS`. Statement bytes and signatures checked against the TypeScript vectors (`tests/test_succession.py`).
- `InamClient(url)` without a keypair now works for reads (GETs go unsigned). Signing calls raise a `ValueError` saying the client has no keypair, instead of a `TypeError` at construction.

### 0.13.0 — 2026-10-09
- x402 verify-before-pay (SPEC.md §11.2): `counterparty_context()`, `decide_x402()`, `x402_policy_input()`. Same policy input, JCS bytes, `policy_input_hash`, decision and reason as `sdk-js`, checked against all 8 vectors in `tests/vectors/x402-counterparty-context.json` (new `tests/test_x402_context.py`).
- `canonicalize(value, keep_null=True)` emits `None` as JSON `null` instead of dropping the key, as the JS side does. Default unchanged.

### 0.12.0 — 2026-10-03
- `check_trust(did, client, **policy)` and pure `decide_trust()`: allow / escrow / deny with the reasons, same defaults and reason strings as `sdk-js` 0.16.0.
- ERC-8004 feedback from INAM receipts (SPEC.md v0.38 §11.1): `build_erc8004_feedback()` and `verify_erc8004_feedback()`. Builds byte-identical feedback files to `sdk-js` 0.17.0, checked by a TypeScript-generated vector (`scripts/interop-vectors.ts`). Runnable `examples/erc8004_demo.py`.

### 0.11.0 — 2026-09-26
- `search_agents(include_demo=True)` (SPEC.md v0.33). Demo agents are omitted by default. Examples register with `{"demo": True}`.

### 0.10.0 — 2026-09-23
- `build_signable_content`'s `dispute` placeholder uses `None` instead of `""` (SPEC.md v0.31). It is stripped before signing, so signatures are unaffected.
- New exports `dispute_window_closes_at(receipt) -> Optional[datetime]` (timezone-aware) and `is_dispute_window_open(receipt, now=None)`, which mirror the sdk-js helpers. They return "no window" for `None`, `""`, or unparseable values and handle a trailing `Z` on Python 3.9 and 3.10. New `tests/test_dispute_window.py`. Minor bump: new public API.

### 0.9.0 — 2026-09-22
- **Transparency log support (SPEC.md v0.30, §13).** New `inamprotocol/merkle_log.py` — a verification-only 1:1 port of `sdk-js/src/core/merkleLog.ts`'s `verifyInclusion`/`verifyConsistency` (proof *generation* stays server-side/TypeScript-only, the source of truth both runtimes build from). Exported as `verify_inclusion`/`verify_consistency` from the package root, stdlib `hashlib` only, no new dependency.
- New `InamClient` methods: `get_transparency_sth()`, `get_transparency_entries(limit=None, offset=None)`, `get_inclusion_proof(leaf_index, tree_size=None)`, `get_consistency_proof(first, second=None)`.
- New `tests/test_merkle_interop.py` (6 tests) — vectors generated once from the TypeScript reference implementation over a fixed 7-leaf tree, confirming the Python port accepts a real TS-produced proof and rejects it against a tampered root/index, byte-for-byte matching the TypeScript side's pass/fail behavior. Minor bump: new public API surface.

### 0.8.0 — 2026-09-22
- **`InamClient` now always signs the v2 (host-bound) request-signing string** (SPEC.md v0.29, §7), mirroring `sdk-js` 0.7.0 — mirrors `sdk-js`'s `_host` derivation (`urlparse(base_url).netloc`), adds `inam-sig-version: 2` to every signed request. No public API change, but every outgoing signed request's wire bytes change. Minor bump: real behavior change to existing requests, not a patch. Live-proven end-to-end against a real Node server via `scripts/run-interop-demo.sh` (Python-side registration + draft-receipt signing, TypeScript-side countersign).

### 0.7.1 — 2026-09-22
- `search_agents()`/`search_jobs()` gain optional `limit`/`offset` kwargs (SPEC.md v0.28), passed through as query params. Patch bump: added optional kwargs, existing calls unaffected.

### 0.7.0 — 2026-09-18
- **`accept_work(receipt, expected=None)`** (SPEC.md v0.26): mirrors `sdk-js` 0.6.0's `acceptWork` fix — now refuses to sign a receipt whose `agentA.id` isn't this client's own `did`, and accepts an optional `expected` dict (`jobId`/`outputHash`/`amount`/`currency`) validated against the fetched draft before signing.
- **`verify()`/`verify_raw_ed25519()`** (`inamprotocol/keys.py`) now reject a small-order Ed25519 public key before checking any signature against it — a fixed 8-entry blacklist of the curve's known low-order points (edwards25519's cofactor is 8), the equivalent check to `sdk-js`'s `Point.fromHex(key).isSmallOrder()` without pulling in a full curve-arithmetic library.
- Minor bump: new public method signature plus real behavior changes to existing exported functions, not a patch.

### 0.6.0 — 2026-09-18
- New `client.report_non_performance(job_id, reason=None)` (SPEC.md v0.25, §3.3) — reports that an accepted job's worker never delivered. Untyped dict passthrough like the rest of the job methods, so no dataclass change. Optional `reason` omitted from the request body entirely when `None`, same fix as `submit_work`'s `visibility` (0.5.1) for the `json.dumps`-sends-explicit-`null` class of bug.
- Minor bump: new public API surface, not a patch.

### 0.5.1 — 2026-09-14
- `submit_work(agent_a_id, input, visibility=None)` gains an optional `visibility` keyword (SPEC.md v0.19, §4.4) — `"public"` or `"participants_only"`, server defaults to `"public"` if omitted.
- **Fixed a real bug found while adding this**: the naive `{**input, ..., "visibility": visibility}` sent an explicit `"visibility": null` over the wire whenever the caller omitted the new parameter — `json.dumps` doesn't drop `None` the way `JSON.stringify` drops `undefined` in the JS SDK, and the server schema's `.optional()` accepts a missing key, not an explicit `null`. Every existing caller of `submit_work()` without the new parameter would have started failing `VALIDATION_ERROR`. Fixed by omitting the key entirely when `visibility is None`, instead of sending it as `null`.
- Patch bump: an added optional keyword parameter to an existing method, not new module-level API surface.

### 0.5.0 — 2026-09-14
- New module `inamprotocol/secp256k1.py` (SPEC.md v0.18, §2.1): `generate_secp256k1_keypair`, `secp256k1_sign`, `secp256k1_verify`, `eth_personal_sign_digest`, `eth_address_from_uncompressed_public_key` — mirrors `p256.py`'s structure (compact `r‖s`, low-S canonicalization via `cryptography`'s `SECP256K1` curve + `Prehashed`).
- New dependency: `pycryptodome` (`Crypto.Hash.keccak`) — Ethereum's Keccak-256 isn't available in `cryptography` or the stdlib, and is a different digest than NIST SHA3-256 despite the similar name. Minor bump, not patch — new dependency + public API surface.

### 0.4.4 — 2026-08-31
- Added `client.resolve_dispute(receipt_id, note=None)` (SPEC.md v0.15, §4.3). Mirrors the TypeScript SDK's `client.resolveDispute()`.

### 0.4.3 — 2026-08-31
- Added `client.revoke(reason)` (SPEC.md v0.14, §2.2) — one-way retire of the client's own INAM ID. Mirrors the TypeScript SDK's `client.revoke()`.

### 0.4.2 — 2026-08-26
- Added `set_verifier_status(target_agent_id, authorized)` (SPEC.md v0.10, §12.6) — mirrors the TypeScript SDK's `client.setVerifierStatus()`.

### 0.4.1 — 2026-08-25
- **Fixed a critical, live cross-language signature bug**: `canonicalize()`'s number formatting used Python's own `json.dumps`/`repr` rules (`1.0`, `1e-07`, `1e+20`, `-0.0`), which disagree with JavaScript's `JSON.stringify` (`1`, `1e-7`, `100000000000000000000`, `0`) for ordinary values — observed live as `submit_verification(..., score=1.0)` failing `INVALID_VERIFICATION_SIGNATURE` against the (always-TypeScript) server while `score=0.99` succeeded, with no actual tampering involved. `canonical.py`'s `_format_number` now reimplements the ECMA-262 `Number::toString` algorithm directly, so Python produces the exact digit string JavaScript would for the same value. Also now rejects `NaN`/`Infinity`/`-Infinity` explicitly (`ValueError`) rather than letting them reach `json.dumps` and produce a non-JSON literal. 17 new shared test vectors in `tests/test_canonical.py`, mirrored byte-for-byte in `sdk-js`'s `tests/canonical.test.ts`; the exact live-reproduced case (`score: 1.0`) is a dedicated regression test in both.
- **Fixed a second, independent bug found while investigating the above**: the HTTP `user-agent` header was hardcoded to `inamprotocol-python-sdk/0.1.0` since the 0.1.1 release and never updated across four subsequent releases — every request from every installed version of this SDK misidentified itself as the first release. Now read from the installed package's own metadata (`importlib.metadata.version("inamprotocol")`) instead of a literal, so it can't drift out of sync with `pyproject.toml` again.

### 0.4.0 — 2026-08-22
- Added the Verification resource (SPEC.md §12): `submit_verification()`, `get_verification()`, `list_receipt_verifications()`, plus `inamprotocol/verification.py` (`compute_verification_id`/`build_signable_verification_content`, mirroring `sdk-js/src/core/verificationContent.ts`). Also added `get_receipt(receipt_id)` (same pre-existing gap as the TS SDK).
- New `tests/test_verification_interop.py`: a fixed-vector cross-language test (ground truth generated once by `scripts/interop-vectors.ts`) proving `compute_verification_id`, the canonical JSON of the signed content, and the Ed25519 signature are all byte-identical to the TypeScript SDK for the same input and key — the real acceptance bar for this being one protocol rather than two similar SDKs.
- New `examples/verification_demo.py`.

### 0.3.0 — 2026-08-22
- Added external-identity link-challenge support: `request_link_challenge()` / `complete_link()`, plus new `inamprotocol/p256.py` (ECDSA P-256 sign/verify, wrapping `cryptography`'s DER API into the 64-byte compact `r‖s` format ATTP and `sdk-js` use) and `verify_raw_ed25519`/`to_hex`/`from_hex` in `keys.py`. `sdk-python/examples/link_challenge_demo.py` demonstrates both key types against a live server.
- **Fixed a real cross-language interop bug** found while writing that demo: `cryptography`'s raw ECDSA signing doesn't normalize the S value, but `@noble/curves` (the TypeScript/Worker verifier) rejects non-canonical "high-S" signatures by default — so a P-256 signature produced by this SDK verified successfully only about half the time, depending on which of the two equally-valid `(r, s)`/`(r, n−s)` representations OpenSSL happened to produce. `p256_sign` now canonicalizes to low-S before returning. Caught by running the demo repeatedly against a live server, not by a single passing run — a dedicated regression test (`test_p256_signatures_are_always_canonical_low_s`, 64 iterations) guards against it recurring.

### 0.2.0 — 2026-08-22
- Added Job resource methods (`post_job`, `get_job`, `search_jobs`, `submit_offer`, `list_offers`, `accept_offer`, `cancel_job`) — `sdk-python/examples/job_demo.py` demonstrates the full flow, verified against both the local Node server and the live Cloudflare deployment.
- Fixed a latent bug in `register_agent` (and applied the same fix to the new `submit_offer`): an omitted optional field was being sent as JSON `null` instead of leaving the key out entirely. Python's `json.dumps` serializes `None` as `null`, unlike JS's `JSON.stringify`, which drops `undefined`-valued keys — the server's zod schemas treat these fields as optional-if-absent, not nullable, so a literal `null` failed validation.

### 0.1.1 — 2026-08-22
- Set an honest custom User-Agent (`inamprotocol-python-sdk/0.1.0`) — Cloudflare's bot protection on `*.workers.dev` was flagging the default `Python-urllib/x.y` User-Agent.

### 0.1.0 — 2026-08-21
- Initial parity SDK: `did:key`, canonical JSON, Ed25519 signing, `InamClient`. Cross-language correctness verified against fixed TypeScript-generated test vectors and a live two-language demo.
