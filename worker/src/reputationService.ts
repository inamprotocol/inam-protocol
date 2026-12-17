import * as db from "./db.js";
import { getAgent } from "./agentService.js";
import { listByAgent } from "./receiptService.js";
import { listNonPerformanceAgainst } from "./jobService.js";
import { attestationVerdict } from "./verificationService.js";
import { evidenceLevel } from "../../sdk-js/src/core/attestation.js";
import { accrueVolume, roundVolumes } from "../../sdk-js/src/core/settlementVolume.js";
import { isDisputeActive, type DisputeCheckable } from "../../sdk-js/src/core/disputeLifecycle.js";
import { DEMO_CAPABILITY_PREFIX } from "../../sdk-js/src/core/demo.js";
import { headOf, lineageOf, type SuccessionMap } from "../../sdk-js/src/core/succession.js";
import type { Env, ReputationResult } from "./types.js";

const CONFIDENCE_SATURATION = 5;
const STAKE_NORMALIZATION_USD = 10_000;
const DECAY_HALF_LIFE_DAYS = 90;
const CONCENTRATED_COUNTERPARTY_THRESHOLD = 0.6;
// SPEC.md §12.5: a finalized, non-disputed receipt backed by at least one
// `verified` Verification counts for more.
const ATTESTATION_BOOST = 1.5;

function clamp(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, n));
}

// A disputed receipt whose opener never resolves it would otherwise zero out
// its reputation contribution forever at no cost — see disputeLifecycle.ts.
// SPEC.md §5.2 (v0.40): receipts for `demo.*` capabilities (the hosted demo
// counterparty, §14) are real and logged but never count, or a demo run would
// hand out free countersigned evidence and anchor Sybil rings (#26).
function countsTowardReputation(r: DisputeCheckable & { task: { capability: string } }): boolean {
  if (r.task.capability.startsWith(DEMO_CAPABILITY_PREFIX)) return false;
  return r.status === "finalized" || (r.status === "disputed" && !isDisputeActive(r));
}

/**
 * v0.24 — does `counterparty` have any standing independent of `excludeIds`
 * (the agent being scored, plus every counterparty *it* has ever
 * transacted with)? Catches the Sybil-ring pattern the per-pair
 * wash-trading cap structurally can't: spreading volume across many
 * sockpuppet counterparties instead of one means no single counterparty
 * ever crosses the concentration threshold, even though none of them has
 * any transaction history outside the very cluster being scored.
 *
 * v0.39 (issue #26): an unanchored counterparty lends no weight once the
 * agent has >= 3 finalized receipts (same rule as the Node reference
 * implementation; see src/services/reputationService.ts).
 *
 * `getAgent`/`listByAgent` are async here (unlike the Node reference
 * implementation) — an async predicate inside `.filter()`/`.some()`
 * silently never filters, so this walks the list with a plain loop.
 */
/**
 * SPEC.md §2.3 (v0.42): an ID's evidence is every receipt of its lineage
 * (itself and its predecessors), and a counterparty is counted under the
 * head of its own chain — same rule as src/services/reputationService.ts.
 */
async function lineageReceipts(env: Env, ids: readonly string[]) {
  const lists = await Promise.all(ids.map((id) => listByAgent(env, id)));
  return [...new Map(lists.flat().map((r) => [r.receiptId, r])).values()];
}
function otherParty(r: { agentA: { id: string }; agentB: { id: string } }, self: ReadonlySet<string>, succ: SuccessionMap): string {
  return headOf(self.has(r.agentA.id) ? r.agentB.id : r.agentA.id, succ);
}

async function isAnchoredCounterparty(env: Env, agentId: string, excludeIds: ReadonlySet<string>, succ: SuccessionMap): Promise<boolean> {
  const agent = await db.getAgent(env, agentId);
  if (!agent) return false;
  if (agent.stakeUsd > 0) return true;
  const self = lineageOf(agentId, succ);
  const selfSet = new Set(self);
  const receipts = (await lineageReceipts(env, self)).filter(countsTowardReputation);
  for (const r of receipts) {
    if (!excludeIds.has(otherParty(r, selfSet, succ))) return true;
  }
  return false;
}

async function baseTrust(env: Env, agentId: string, succ: SuccessionMap): Promise<number> {
  const agent = await db.getAgent(env, agentId);
  if (!agent) return 0.05;

  const finalized = (await lineageReceipts(env, lineageOf(agentId, succ))).filter(countsTowardReputation);
  const successCount = finalized.filter((r) => r.verification.outcome === "success").length;
  const successRatio = finalized.length > 0 ? successCount / finalized.length : 0.5;

  const stakeComponent = clamp(Math.sqrt(agent.stakeUsd) / Math.sqrt(STAKE_NORMALIZATION_USD), 0, 1);
  const volumeComponent = clamp(Math.log(1 + finalized.length) / Math.log(1 + 50), 0, 1);

  return clamp(stakeComponent * 0.3 + successRatio * 0.5 + volumeComponent * 0.2, 0, 1);
}

export async function computeReputation(env: Env, agentId: string): Promise<ReputationResult> {
  const record = await getAgent(env, agentId);
  const succ = await db.successionMap(env);
  const lineage = lineageOf(agentId, succ);
  const self = new Set(lineage);
  const all = await lineageReceipts(env, lineage);
  const finalized = all.filter(countsTowardReputation);
  const disputedCount = all.filter((r) => isDisputeActive(r)).length;

  // Deterministic order for the wash-trading cap below: earliest-first, so a
  // counterparty's original receipts count toward trust and a later flood
  // against the same counterparty is what gets capped — not whatever order
  // the storage layer happens to return.
  finalized.sort((a, b) => new Date(a.result.completedAt).getTime() - new Date(b.result.completedAt).getTime());

  const pairCounts = new Map<string, number>();
  for (const r of finalized) {
    const counterparty = otherParty(r, self, succ);
    pairCounts.set(counterparty, (pairCounts.get(counterparty) ?? 0) + 1);
  }

  // Wash-trading cap: sub-linear pair weighting below only slows growth from
  // a repeat counterparty, it never stops it — enough receipts between the
  // same two agents still push trustScore up without bound. A cap expressed
  // as a share of *this counterparty's own inflated total* (e.g.
  // floor(threshold * finalized.length)) doesn't actually stop that: the
  // attacker's flood grows finalized.length right along with it, so the cap
  // grows too. Instead each counterparty's cap is sized off the agent's
  // finalized receipts with *other* counterparties — the only volume an
  // attacker controlling just one side of the wash trade can't inflate for
  // themselves — at the same ratio (threshold / (1 - threshold)) that keeps
  // them at or under the concentrated_counterparty threshold once capped.
  // Two fresh identities with zero other history therefore get a cap of 0:
  // wash-trading alone, with no independent counterparty ever vouching for
  // either side, contributes nothing to trustScore.
  const counterpartyWeightCap = new Map<string, number>();
  if (finalized.length >= 3) {
    const capRatio = CONCENTRATED_COUNTERPARTY_THRESHOLD / (1 - CONCENTRATED_COUNTERPARTY_THRESHOLD);
    for (const [counterparty, count] of pairCounts.entries()) {
      const otherCount = finalized.length - count;
      counterpartyWeightCap.set(counterparty, Math.floor(capRatio * otherCount));
    }
  }
  const counterpartyWeightedCount = new Map<string, number>();

  // v0.39 (#26): counterparties with no standing outside this agent's own
  // cluster lend no weight once the agent is past cold start.
  const unanchored = new Set<string>();
  if (finalized.length >= 3) {
    const excludeIds = new Set<string>([...self, headOf(agentId, succ), ...pairCounts.keys()]);
    for (const counterparty of pairCounts.keys()) {
      if (!(await isAnchoredCounterparty(env, counterparty, excludeIds, succ))) unanchored.add(counterparty);
    }
  }

  let weightedSuccessSum = 0;
  let weightSum = 0;
  // Volume bucketed by settlement currency, never cross-summed — an audit
  // found the old single `volumeUsd` added TRY/EUR/USDC amounts together as
  // raw USD. INAM does no FX (SPEC.md §10), so `volumeUsd` below is just the
  // "USD" bucket; everything else stays visible only in volumeByCurrency.
  const volumeByCurrency: Record<string, number> = {};

  // Role breakdown: an audit found the aggregate trustScore/components above
  // don't distinguish "did the work" (agentB/provider) from "requested and
  // paid for the work" (agentA/requester) at all -- two brand-new agents
  // that transact once end up with identical-looking reputations regardless
  // of which side of the receipt each was on, since nothing in the formula
  // is role-aware. This doesn't replace trustScore (that would be a real
  // scoring-model redesign -- providerScore/requesterScore/verifierScore as
  // first-class weighted scores is P1 follow-up work, not this fix) -- it
  // exposes the role-split raw signal (receipt count / weighted success rate
  // / volume) that already existed per-receipt but was being silently merged
  // together, using the same weighting (pairWeight * counterpartyTrust *
  // decay * attestationBoost) as the aggregate above, just filtered by role.
  let asProviderWeightedSuccessSum = 0;
  let asProviderWeightSum = 0;
  const asProviderVolumeByCurrency: Record<string, number> = {};
  let asProviderCount = 0;
  let asRequesterWeightedSuccessSum = 0;
  let asRequesterWeightSum = 0;
  const asRequesterVolumeByCurrency: Record<string, number> = {};
  let asRequesterCount = 0;

  // A busy agent can have many receipts against a small set of repeat
  // counterparties — memoize baseTrust per counterparty within this one
  // computation instead of re-querying D1 once per receipt. Without this, a
  // public, unauthenticated GET /agents/:id/reputation call is a cheap way to
  // trigger O(receipts) database reads, not O(unique counterparties).
  const trustCache = new Map<string, number>();
  async function cachedBaseTrust(counterparty: string): Promise<number> {
    const cached = trustCache.get(counterparty);
    if (cached !== undefined) return cached;
    const trust = await baseTrust(env, counterparty, succ);
    trustCache.set(counterparty, trust);
    return trust;
  }

  let attestedCount = 0;
  let excludedAttestations = 0;
  let rejectedAttestationCount = 0;
  for (const r of finalized) {
    const counterparty = otherParty(r, self, succ);
    const pairCount = pairCounts.get(counterparty) ?? 1;
    const pairWeight = Math.log(1 + pairCount) / pairCount;

    const counterpartyTrust = await cachedBaseTrust(counterparty);
    const ageDays = (Date.now() - new Date(r.result.completedAt).getTime()) / 86_400_000;
    // Clamped to [0, 1]: receiptService.createDraft now rejects a future
    // completedAt at submission time (INVALID_TIMESTAMP), but this clamp is
    // the actual fix for any receipt already stored before that check
    // existed — an audit found unclamped decay treats a future completedAt
    // as *younger than brand new* (negative ageDays -> decay > 1), inflating
    // that receipt's weight without bound rather than the intended "older
    // work counts for less, down to a floor of zero, never more than fresh".
    const decay = clamp(Math.pow(2, -ageDays / DECAY_HALF_LIFE_DAYS), 0, 1);

    // SPEC.md §12.5: independently-verified work counts for more. This loop
    // only ever sees `finalized` receipts (disputed ones already excluded by
    // the filter above), so a verified attestation on a since-disputed
    // receipt never reaches here — no separate dispute check needed.
    const { verdict, excluded } = await attestationVerdict(env, r.receiptId);
    excludedAttestations += excluded;
    const isAttested = verdict === "verified";
    if (isAttested) attestedCount++;
    if (verdict === "rejected") rejectedAttestationCount++;
    // v0.32: a receipt that independent verification nets out to *rejected*
    // scores as failed, whatever outcome its two parties self-declared. An
    // external test found a rejected receipt still raised trustScore
    // (8.0 -> 10.6) with successRate pinned at 100% — the rejection was
    // recorded but invisible in the score. Safe to act on because only
    // currently operator-authorized verifiers are counted (§12.3).
    const outcomeScore =
      verdict === "rejected" ? 0 : r.verification.outcome === "success" ? 1 : r.verification.outcome === "partial" ? 0.5 : 0;
    const attestationBoost = isAttested ? ATTESTATION_BOOST : 1;

    const countedSoFar = counterpartyWeightedCount.get(counterparty) ?? 0;
    const cap = counterpartyWeightCap.get(counterparty) ?? Infinity;
    let weight: number;
    if (countedSoFar >= cap || unanchored.has(counterparty)) {
      weight = 0; // over the concentrated-counterparty cap, or an unanchored counterparty — see comments above
    } else {
      weight = pairWeight * counterpartyTrust * decay * attestationBoost;
      counterpartyWeightedCount.set(counterparty, countedSoFar + 1);
    }
    // Defense in depth against any other source of a non-finite weight (a
    // malformed completedAt predating the INVALID_TIMESTAMP check above, a
    // future edge case) corrupting this agent's *entire* score: `weightSum
    // += NaN` poisons the running total for every other, perfectly valid
    // receipt too, not just this one. Treat it as zero contribution instead
    // of let it propagate.
    if (!Number.isFinite(weight)) weight = 0;
    weightedSuccessSum += weight * outcomeScore;
    weightSum += weight;
    accrueVolume(volumeByCurrency, r.settlement);

    if (self.has(r.agentB.id)) {
      asProviderWeightedSuccessSum += weight * outcomeScore;
      asProviderWeightSum += weight;
      accrueVolume(asProviderVolumeByCurrency, r.settlement);
      asProviderCount++;
    } else {
      asRequesterWeightedSuccessSum += weight * outcomeScore;
      asRequesterWeightSum += weight;
      accrueVolume(asRequesterVolumeByCurrency, r.settlement);
      asRequesterCount++;
    }
  }

  // SPEC.md §3.3 (v0.25): fold in non-performance reports against this
  // agent as the accepted worker. Each contributes outcomeScore 0, weighted
  // by the *reporting poster's own* trust — a brand-new, low-trust poster's
  // report barely moves the score. Deduped to one per poster so repeat
  // reports from a single requester don't compound, the same class of bug
  // the wash-trading cap (v0.20) closed on the positive side.
  // Reports against any ID in the lineage follow it (§2.3), deduped per poster chain.
  const nonPerformanceReports = (await Promise.all(lineage.map((id) => listNonPerformanceAgainst(env, id)))).flat();
  const reportingPosters = new Set(nonPerformanceReports.map((j) => headOf(j.postedBy, succ)));
  for (const posterId of reportingPosters) {
    // A poster with no finalized receipt that counts toward reputation has no trust of its own to lend (§3.3):
    // its report is recorded and flagged but weighs nothing. baseTrust alone would give it the neutral prior, 0.25.
    let weight = (await lineageReceipts(env, lineageOf(posterId, succ))).some(countsTowardReputation) ? await cachedBaseTrust(posterId) : 0;
    if (!Number.isFinite(weight)) weight = 0;
    weightSum += weight;
    asProviderWeightSum += weight;
  }

  const successRate = weightSum > 0 ? weightedSuccessSum / weightSum : 0;
  const confidence = weightSum > 0 ? weightSum / (weightSum + CONFIDENCE_SATURATION) : 0;
  const stakeComponent = clamp(Math.sqrt(record.stakeUsd) / Math.sqrt(STAKE_NORMALIZATION_USD), 0, 1);

  // The last term counts successful weight only (issue #205): with all weight in it, a failure or a report raised
  // the score of an agent whose successful evidence weighed less than 5/7. Equal to `confidence` with no negative evidence.
  const positiveConfidence = weightedSuccessSum > 0 ? weightedSuccessSum / (weightedSuccessSum + CONFIDENCE_SATURATION) : 0;
  const trustScore = clamp(20 * stakeComponent + 70 * successRate * confidence + 10 * positiveConfidence, 0, 100);

  const aggVolume = roundVolumes(volumeByCurrency);
  const providerVolume = roundVolumes(asProviderVolumeByCurrency);
  const requesterVolume = roundVolumes(asRequesterVolumeByCurrency);

  const flags: string[] = [];
  for (const [counterparty, count] of pairCounts.entries()) {
    if (finalized.length >= 3 && count / finalized.length > CONCENTRATED_COUNTERPARTY_THRESHOLD) {
      flags.push(`concentrated_counterparty:${counterparty}`);
    }
  }
  if (disputedCount > 0) flags.push("in_dispute");
  if (record.revokedAt) flags.push("revoked");
  if (record.succeededBy) flags.push(`succeeded:${record.succeededBy}`);
  if (record.pendingSuccession) flags.push(`succession_pending:${record.pendingSuccession.successor}`);
  for (const id of lineage.slice(1)) flags.push(`inherited_from:${id}`);
  if (nonPerformanceReports.length > 0) flags.push("nonperformance_reported");
  if (rejectedAttestationCount > 0) flags.push("attestation_rejected");

  // v0.24: a Sybil ring spread across many counterparties bypasses the
  // per-pair check above (no single one is concentrated) — flag when most
  // of this agent's volume comes from counterparties that themselves have
  // no transaction history outside this agent's own counterparty set. Same
  // >=3 gate and threshold as the per-pair check. Since v0.39 that volume
  // already scores zero; the flag tells consumers why.
  if (finalized.length >= 3) {
    let unanchoredReceiptCount = 0;
    for (const counterparty of unanchored) unanchoredReceiptCount += pairCounts.get(counterparty) ?? 0;
    if (unanchoredReceiptCount / finalized.length > CONCENTRATED_COUNTERPARTY_THRESHOLD) {
      flags.push("unanchored_counterparty_volume");
    }
  }

  return {
    trustScore: Math.round(trustScore * 10) / 10,
    evidenceLevel: evidenceLevel(finalized.length, attestedCount),
    evidence: {
      source: { declared: all.filter((r) => r.status === "draft").length, corroborated: finalized.length, independentlyVerified: attestedCount },
      construction: { anchored: (await db.loggedRefIds(env, "receipt_finalized", finalized.map((r) => r.receiptId))).size },
      freshness: { evaluatedAt: new Date().toISOString(), excludedAttestations },
    },
    components: {
      eigenWeight: Math.round(confidence * 1000) / 1000,
      // v0.32: `finalizedReceipts` is the honest name; `verifiedReceipts`
      // stays as a deprecated alias (live consumers may parse it).
      finalizedReceipts: finalized.length,
      verifiedReceipts: finalized.length,
      // Excludes `draft` receipts (v0.26) — see src/services/reputationService.ts's comment.
      rawReceipts: all.filter((r) => r.status !== "draft").length,
      successRate: Math.round(successRate * 1000) / 1000,
      volumeUsd: aggVolume.USD ?? 0,
      volumeByCurrency: aggVolume,
      stakeUsd: record.stakeUsd,
      decayHalfLifeDays: DECAY_HALF_LIFE_DAYS,
      attestedReceipts: attestedCount,
      rejectedAttestations: rejectedAttestationCount,
      nonPerformanceReports: nonPerformanceReports.length,
      asProvider: {
        receipts: asProviderCount,
        successRate: asProviderWeightSum > 0 ? Math.round((asProviderWeightedSuccessSum / asProviderWeightSum) * 1000) / 1000 : 0,
        volumeUsd: providerVolume.USD ?? 0,
        volumeByCurrency: providerVolume,
      },
      asRequester: {
        receipts: asRequesterCount,
        successRate: asRequesterWeightSum > 0 ? Math.round((asRequesterWeightedSuccessSum / asRequesterWeightSum) * 1000) / 1000 : 0,
        volumeUsd: requesterVolume.USD ?? 0,
        volumeByCurrency: requesterVolume,
      },
    },
    flags,
  };
}
