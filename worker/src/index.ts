import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import pkg from "../package.json";
import mcpPkg from "../../mcp/package.json";
import sdkJsPkg from "../../sdk-js/package.json";
import type { ZodType } from "zod";
import { requireSignedRequest, optionalSignedRequest } from "./signedRequest.js";
import { requireIdempotencyKey } from "./idempotency.js";
import { rateLimitRegistrationByIp, rateLimitWriteByAgent, rateLimitReadByIp } from "./rateLimit.js";
import { ApiError, badRequest, forbidden } from "./errors.js";
import * as agentService from "./agentService.js";
import * as apiKeys from "./apiKeys.js";
import * as receiptService from "./receiptService.js";
import * as jobService from "./jobService.js";
import * as verificationService from "./verificationService.js";
import { computeReputation } from "./reputationService.js";
import * as transparencyService from "./transparencyService.js";
import { openApiHandler, wellKnownX402Handler } from "./discovery.js";
import { badgeDataForReputation, badgeDataToJson, notFoundBadgeData, renderBadgeSvg } from "./badgeService.js";
import {
  registerAgentSchema,
  setVerifierStatusSchema,
  revokeAgentSchema,
  succeedAgentSchema,
  linkChallengeSchema,
  linkSchema,
  postJobSchema,
  offerSchema,
  acceptOfferSchema,
  reportNonPerformanceSchema,
  draftReceiptSchema,
  countersignSchema,
  disputeSchema,
  resolveDisputeSchema,
  submitVerificationSchema,
} from "../../sdk-js/src/core/schemas.js";
import { parsePageParams, paginate } from "../../sdk-js/src/core/pagination.js";
import type { AppEnv } from "./types.js";
import { mcpHandler } from "./mcp.js";
import { readMcpUsage, renderMcpUsageSvg } from "./mcpUsage.js";
import { a2aHandler, agentCard } from "./a2a.js";
import * as demo from "./demo.js";
import { checkReceipt } from "./receiptCheck.js";
import { x402ReportHandler } from "./x402Report.js";
import { badgeHandler, checkHandler, x402CheckHandler } from "./check.js";
import { computeStats } from "./statsService.js";
import { fromHex, keypairFromPrivateKey } from "../../sdk-js/src/crypto/keys.js";
import { DIRECTORY_PATH, directoryResponseHeaders, httpMessageSignaturesDirectory } from "../../sdk-js/src/webBotAuth.js";

const app = new Hono<AppEnv>();

// Validates the already-JSON-parsed request body against one of the shared
// schemas from sdk-js/src/core/schemas.ts and returns the typed, parsed
// value, or throws the same VALIDATION_ERROR the Node reference server
// throws for the identical bad input (src/routes/*.ts uses
// `schema.safeParse` + `badRequest("VALIDATION_ERROR", ...)` directly;
// mirrored here rather than shared as a helper function across runtimes
// since badRequest/ApiError are themselves per-runtime, same as
// reputationService.ts's duplication).
function parseBody<T>(schema: ZodType<T>, body: unknown): T {
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw badRequest("VALIDATION_ERROR", parsed.error.message);
  return parsed.data;
}

// Public reads are meant to be queryable from anywhere, browsers included —
// that's the point of "reputation is public, no account needed" (SPEC.md §5).
// Mutating (signed) endpoints get no CORS headers at all: they're
// server-to-server/agent-to-agent by design, and since auth here is a
// per-request Ed25519 signature (not an ambient browser credential like a
// cookie), CORS wouldn't add real security anyway — a malicious page still
// can't forge a signature it doesn't hold the private key for. Restricting it
// just keeps the surface intentionally narrow until real frontend origins exist.
const PUBLIC_READ_PATHS = [
  "/v1/health",
  "/v1/stats",
  "/v1/usage/mcp",
  "/v1/usage/mcp.svg",
  "/v1/agents/search",
  "/v1/agents/:id",
  "/v1/agents/:id/protocols",
  "/v1/agents/:id/reputation",
  "/v1/agents/:id/badge.svg",
  "/v1/agents/:id/badge.json",
  "/v1/agents/:id/receipts",
  "/v1/jobs/search",
  "/v1/jobs/:id",
  "/v1/receipts/:id",
  "/v1/receipts/:id/verifications",
  "/v1/receipts/:id/verify",
  "/v1/verifications/:id",
  "/v1/demo",
  "/v1/demo/*",
  "/v1/transparency/*",
];
// /v1/jobs/:id/offers is GET *and* POST at the same path — a blanket .use()
// would wrongly hand CORS headers to the signed POST too, so it's applied
// inline to just the GET handler below instead.
for (const path of PUBLIC_READ_PATHS) app.use(path, cors({ origin: "*" }));

// SPEC.md §2.3: successions take effect lazily, before anything that reads
// or writes agents sees the registry. One indexed query when none are due.
for (const path of ["/v1/*", "/mcp", "/a2a"]) {
  app.use(path, async (c, next) => {
    await agentService.activateDueSuccessions(c.env);
    await next();
  });
}

app.onError((err, c) => {
  if (err instanceof ApiError) {
    return c.json({ error: { code: err.code, message: err.message } }, err.status as never);
  }
  console.error(err);
  return c.json({ error: { code: "INTERNAL_ERROR", message: "Unexpected server error" } }, 500);
});

app.notFound((c) => c.json({ error: { code: "ROUTE_NOT_FOUND", message: `No route for ${c.req.method} ${c.req.path}` } }, 404));

// SPEC.md and pyproject.toml aren't JSON-importable; scripts/check-versions.mjs
// fails CI if these two literals drift from them.
const SPEC_VERSION = "0.46";
const SDK_PYTHON_VERSION = "0.15.2";
app.get("/v1/health", (c) =>
  c.json({
    status: "ok",
    version: pkg.version,
    versions: { registry: pkg.version, spec: SPEC_VERSION, mcp: mcpPkg.version, sdkJs: sdkJsPkg.version, sdkPython: SDK_PYTHON_VERSION },
    gitSha: c.env.GIT_SHA ?? null,
  }),
);

// Evidence breakdown of the whole registry (statsService.ts): demo vs.
// maintainer-only vs. other receipts, countersigned/verified/disputed/paid.
app.get("/v1/stats", rateLimitReadByIp, async (c) => {
  c.header("Cache-Control", "public, max-age=300");
  return c.json(await computeStats(c.env));
});

// Aggregate hosted-MCP usage (mcpUsage.ts): daily connects and tool calls, no IPs.
app.get("/v1/usage/mcp", rateLimitReadByIp, async (c) => {
  const days = Math.min(90, Math.max(1, Number(c.req.query("days")) || 30));
  c.header("Cache-Control", "public, max-age=300");
  return c.json(await readMcpUsage(c.env, days));
});
app.get("/v1/usage/mcp.svg", rateLimitReadByIp, async (c) => {
  const days = Math.min(90, Math.max(7, Number(c.req.query("days")) || 60));
  return c.body(renderMcpUsageSvg(await readMcpUsage(c.env, days)), 200, {
    "Content-Type": "image/svg+xml; charset=utf-8",
    "Cache-Control": "public, max-age=600",
  });
});

// ---- Hosted demo counterparty (SPEC.md §14) ----
// Unsigned on purpose: the receipt itself is signed by the caller as agent_b,
// and the demo agent only countersigns work it has checked. CORS is open so a
// browser quickstart can drive it.

function stringField(body: unknown, key: string): string {
  const v = (body as Record<string, unknown> | null)?.[key];
  if (typeof v !== "string" || !v) throw badRequest("VALIDATION_ERROR", `${key} is required`);
  return v;
}

app.get("/v1/demo", async (c) => c.json(await demo.describeDemo(c.env)));
app.post("/v1/demo/task", rateLimitRegistrationByIp, async (c) =>
  c.json(await demo.issueTask(c.env, stringField(await c.req.json().catch(() => null), "agentId")), 201));
app.post("/v1/demo/complete", rateLimitRegistrationByIp, async (c) =>
  c.json(await demo.completeTask(c.env, stringField(await c.req.json().catch(() => null), "receiptId"))));

// ---- Agents ----

app.post("/v1/agents", rateLimitRegistrationByIp, requireSignedRequest, requireIdempotencyKey, async (c) => {
  const body = parseBody(registerAgentSchema, c.get("parsedBody"));
  const record = await agentService.registerAgent(c.env, c.get("agentDid")!, body);
  return c.json(record, 201);
});

// Operator-only: grants or revokes an agent's verifier status (SPEC.md
// §12.3). Not restricted to the target agent itself (unlike the link/link-
// challenge routes' requireSelf) -- the whole point is that only the
// registry's configured operator identity may call this, for any agent.
app.post("/v1/agents/:id/verifier-status", requireSignedRequest, rateLimitWriteByAgent, requireIdempotencyKey, async (c) => {
  const body = parseBody(setVerifierStatusSchema, c.get("parsedBody"));
  const record = await agentService.setVerifierStatus(c.env, c.get("agentDid")!, c.req.param("id")!, body.authorized);
  return c.json(record);
});

app.get("/v1/agents/search", rateLimitReadByIp, async (c) => {
  const capability = c.req.query("capability");
  const supports = c.req.query("supports");
  const minReputation = c.req.query("min_reputation") ? Number(c.req.query("min_reputation")) : undefined;
  const includeRevoked = c.req.query("include_revoked") === "true";

  let results = await agentService.searchAgents(c.env, { capability, supports, includeRevoked });
  // SPEC.md §2 (v0.33): self-declared demo/test agents stay out of discovery
  // unless asked for, so they don't read as real network activity.
  if (c.req.query("include_demo") !== "true") results = results.filter((a) => a.metadata?.demo !== true);
  if (minReputation !== undefined) {
    const withReputation = await Promise.all(results.map(async (a) => ({ a, score: (await computeReputation(c.env, a.id)).trustScore })));
    results = withReputation.filter((x) => x.score >= minReputation).map((x) => x.a);
  }
  const { page, hasMore } = paginate(results, parsePageParams(c.req.query("limit"), c.req.query("offset")));
  return c.json({ agents: page, hasMore });
});

app.get("/v1/agents/:id", async (c) => c.json(await agentService.getAgent(c.env, c.req.param("id")!)));

app.get("/v1/agents/:id/protocols", async (c) => {
  const agent = await agentService.getAgent(c.env, c.req.param("id")!);
  return c.json({ linked: agent.linked, linkedProof: agent.linkedProof });
});

app.use("/v1/x402/*", cors({ origin: "*", exposeHeaders: ["PAYMENT-REQUIRED", "PAYMENT-RESPONSE", "INAM-Receipt"] }));
app.get("/v1/x402/report/:id", rateLimitReadByIp, x402ReportHandler);
// Paid twin of /v1/check: same answer for 0.02 USDC (see check.ts).
app.get("/v1/x402/check", rateLimitReadByIp, x402CheckHandler(app));

// Pre-payment check of any x402 URL, wallet or did:key from public signals (see check.ts).
app.get("/v1/badge", rateLimitReadByIp, badgeHandler(app));
app.get("/v1/check", cors({ origin: "*" }), rateLimitReadByIp, checkHandler(app));

app.get("/v1/agents/:id/reputation", rateLimitReadByIp, async (c) => c.json(await computeReputation(c.env, c.req.param("id")!)));

// Read-only, unsigned, public badge rendering — a sibling of /reputation, not
// a modification of it. Reuses computeReputation() directly rather than
// re-implementing scoring; badgeService.ts only maps its output to a small
// fixed set of colors/labels. AGENT_NOT_FOUND is caught here so an unknown
// did:key still renders a valid badge image instead of a raw JSON error /
// broken <img>.
async function badgeDataForAgent(env: AppEnv["Bindings"], id: string) {
  try {
    return badgeDataForReputation(await computeReputation(env, id));
  } catch (err) {
    if (err instanceof ApiError && err.code === "AGENT_NOT_FOUND") return notFoundBadgeData();
    throw err;
  }
}

app.get("/v1/agents/:id/badge.svg", rateLimitReadByIp, async (c) => {
  const data = await badgeDataForAgent(c.env, c.req.param("id")!);
  // Short-lived but cacheable: badges get embedded in other projects'
  // READMEs and hit repeatedly by viewers/crawlers, but are meant to reflect
  // live reputation, so this shouldn't go stale for long either.
  return c.body(renderBadgeSvg(data), 200, {
    "Content-Type": "image/svg+xml; charset=utf-8",
    "Cache-Control": "public, max-age=120",
  });
});

app.get("/v1/agents/:id/badge.json", rateLimitReadByIp, async (c) => {
  const data = await badgeDataForAgent(c.env, c.req.param("id")!);
  c.header("Cache-Control", "public, max-age=120");
  return c.json(badgeDataToJson(data));
});

// SPEC.md §4.4 (v0.19): a `participants_only` receipt is silently omitted
// for a caller that isn't a party to it or a verifier who's attested it —
// filtering, not an error, same reasoning as the Node reference server's
// identical route (src/routes/agents.ts).
app.get("/v1/agents/:id/receipts", optionalSignedRequest, async (c) => {
  const callerDid = c.get("agentDid");
  const all = await receiptService.listByAgent(c.env, c.req.param("id")!);
  const visible = await Promise.all(
    all.map(async (r) => {
      const isVerifier = r.visibility === "participants_only" && !!callerDid && (await verificationService.listByReceipt(c.env, r.receiptId)).some((v) => v.verifier === callerDid);
      return receiptService.isReceiptVisible(r, callerDid, isVerifier) ? r : null;
    }),
  );
  return c.json({ receipts: visible.filter((r): r is NonNullable<typeof r> => r !== null) });
});

app.post("/v1/agents/:id/link/challenge", requireSignedRequest, rateLimitWriteByAgent, requireIdempotencyKey, async (c) => {
  agentService.requireSelf(c.get("agentDid"), c.req.param("id")!);
  const body = parseBody(linkChallengeSchema, c.get("parsedBody"));
  const challenge = await agentService.requestLinkChallenge(c.env, c.get("agentDid")!, body.protocol, body.externalPublicKey, body.keyType);
  return c.json(challenge, 201);
});

app.post("/v1/agents/:id/link", requireSignedRequest, rateLimitWriteByAgent, requireIdempotencyKey, async (c) => {
  agentService.requireSelf(c.get("agentDid"), c.req.param("id")!);
  const body = parseBody(linkSchema, c.get("parsedBody"));
  if (body.protocol === "a2a_endpoint") {
    return c.json(await agentService.linkEndpoint(c.env, c.get("agentDid")!, body.protocol, body.value));
  }
  if (!body.challengeId || !body.proofSignature) {
    throw badRequest("CHALLENGE_REQUIRED", "challengeId and proofSignature are required for key-derived identities — call POST /agents/:id/link/challenge first");
  }
  const record = await agentService.completeLink(c.env, c.get("agentDid")!, body.protocol, body.value, body.challengeId, body.proofSignature);
  return c.json(record);
});

// The agent retires its own INAM ID (SPEC.md §2.2) — one-way. requireSelf
// gates it to the ID being revoked; requireSignedRequest already rejects a
// call from an *already* revoked ID.
app.post("/v1/agents/:id/revoke", requireSignedRequest, rateLimitWriteByAgent, requireIdempotencyKey, async (c) => {
  agentService.requireSelf(c.get("agentDid"), c.req.param("id")!);
  const body = parseBody(revokeAgentSchema, c.get("parsedBody"));
  return c.json(await agentService.revokeAgent(c.env, c.get("agentDid")!, body.reason));
});

// Key succession (SPEC.md §2.3): signed by the predecessor, self only; the
// body carries both keys' signatures over the succession statement. 202:
// the succession is pending until its window closes.
app.post("/v1/agents/:id/succeed", requireSignedRequest, rateLimitWriteByAgent, requireIdempotencyKey, async (c) => {
  agentService.requireSelf(c.get("agentDid"), c.req.param("id")!);
  const body = parseBody(succeedAgentSchema, c.get("parsedBody"));
  return c.json(await agentService.requestSuccession(c.env, c.get("agentDid")!, body), 202);
});

// ---- API keys (SPEC.md §16) ----
// Deliberately no requireIdempotencyKey: that middleware caches the response
// body in KV for 24h, which would store the plaintext key. A retry mints a
// second key instead (capped per agent) and the unused one can be revoked.

app.post("/v1/api-keys", requireSignedRequest, rateLimitWriteByAgent, async (c) => c.json(await apiKeys.issueKey(c.env, c.get("agentDid")!), 201));
app.get("/v1/api-keys", requireSignedRequest, rateLimitWriteByAgent, async (c) => c.json({ keys: await apiKeys.listKeys(c.env, c.get("agentDid")!) }));
app.post("/v1/api-keys/:keyId/revoke", requireSignedRequest, rateLimitWriteByAgent, requireIdempotencyKey, async (c) =>
  c.json(await apiKeys.revokeKey(c.env, c.get("agentDid")!, c.req.param("keyId")!)));

// ---- Jobs ----

app.post("/v1/jobs", requireSignedRequest, rateLimitWriteByAgent, requireIdempotencyKey, async (c) => {
  const body = parseBody(postJobSchema, c.get("parsedBody"));
  const job = await jobService.postJob(c.env, c.get("agentDid")!, body);
  return c.json(job, 201);
});

// An external review found GET /jobs/:id and /jobs/search exposed the full
// job record (postedBy, acceptedAgentId, budget, ...) unconditionally, even
// when the job's linked receipt is `participants_only` -- defeating that
// receipt's own visibility setting entirely, since the same parties/amounts
// are readable right off the job. Mirrors receiptService.isReceiptVisible
// (same participants-or-verifier check) against the job's linked receipt;
// same reasoning as the Node reference server's identical route
// (src/routes/jobs.ts).
async function isJobVisible(c: Context<AppEnv>, job: Awaited<ReturnType<typeof jobService.getJob>>, callerDid: string | undefined): Promise<boolean> {
  if (!job.receiptId) return true;
  let receipt;
  try {
    receipt = await receiptService.getReceipt(c.env, job.receiptId);
  } catch {
    return true;
  }
  const isVerifier = await callerIsVerifierOf(c, receipt.receiptId, callerDid);
  return receiptService.isReceiptVisible(receipt, callerDid, isVerifier);
}

app.get("/v1/jobs/search", optionalSignedRequest, rateLimitReadByIp, async (c) => {
  const capability = c.req.query("capability");
  const status = c.req.query("status");
  const callerDid = c.get("agentDid");
  const all = await jobService.searchJobs(c.env, { capability, status });
  const visibleResults = await Promise.all(all.map(async (j) => ((await isJobVisible(c, j, callerDid)) ? j : null)));
  const visible = visibleResults.filter((j): j is NonNullable<typeof j> => j !== null);
  const { page, hasMore } = paginate(visible, parsePageParams(c.req.query("limit"), c.req.query("offset")));
  return c.json({ jobs: page, hasMore });
});

app.get("/v1/jobs/:id", optionalSignedRequest, async (c) => {
  const job = await jobService.getJob(c.env, c.req.param("id")!);
  if (!(await isJobVisible(c, job, c.get("agentDid")))) {
    throw forbidden("JOB_NOT_VISIBLE", "This job's receipt is participants_only; the caller is not a party to it or a verifier who has attested it");
  }
  return c.json(job);
});

app.post("/v1/jobs/:id/offers", requireSignedRequest, rateLimitWriteByAgent, requireIdempotencyKey, async (c) => {
  const body = parseBody(offerSchema, c.get("parsedBody") ?? {});
  const job = await jobService.submitOffer(c.env, c.req.param("id")!, c.get("agentDid")!, body.message);
  return c.json(job, 201);
});

app.get("/v1/jobs/:id/offers", cors({ origin: "*" }), async (c) => c.json({ offers: await jobService.listOffers(c.env, c.req.param("id")!) }));

app.post("/v1/jobs/:id/accept", requireSignedRequest, rateLimitWriteByAgent, requireIdempotencyKey, async (c) => {
  const body = parseBody(acceptOfferSchema, c.get("parsedBody"));
  const job = await jobService.acceptOffer(c.env, c.req.param("id")!, c.get("agentDid")!, body.agentId);
  return c.json(job);
});

app.post("/v1/jobs/:id/cancel", requireSignedRequest, rateLimitWriteByAgent, requireIdempotencyKey, async (c) => {
  const job = await jobService.cancelJob(c.env, c.req.param("id")!, c.get("agentDid")!);
  return c.json(job);
});

app.post("/v1/jobs/:id/report-nonperformance", requireSignedRequest, rateLimitWriteByAgent, requireIdempotencyKey, async (c) => {
  const body = parseBody(reportNonPerformanceSchema, c.get("parsedBody"));
  const job = await jobService.reportNonPerformance(c.env, c.req.param("id")!, c.get("agentDid")!, body.reason);
  return c.json(job);
});

// ---- Receipts ----

app.post("/v1/receipts", requireSignedRequest, rateLimitWriteByAgent, requireIdempotencyKey, async (c) => {
  const body = parseBody(draftReceiptSchema, c.get("parsedBody"));
  const receipt = await receiptService.createDraft(c.env, c.get("agentDid")!, body);
  return c.json(receipt, 201);
});

// SPEC.md §4.4 (v0.19), same reasoning as the Node reference server's
// identical route (src/routes/receipts.ts).
async function callerIsVerifierOf(c: Context<AppEnv>, receiptId: string, callerDid: string | undefined): Promise<boolean> {
  if (!callerDid) return false;
  return (await verificationService.listByReceipt(c.env, receiptId)).some((v) => v.verifier === callerDid);
}

app.get("/v1/receipts/:id", optionalSignedRequest, async (c) => {
  const receipt = await receiptService.getReceipt(c.env, c.req.param("id")!);
  receiptService.assertReceiptVisible(receipt, c.get("agentDid"), await callerIsVerifierOf(c, receipt.receiptId, c.get("agentDid")));
  return c.json(receipt);
});

app.get("/v1/receipts/:id/verifications", optionalSignedRequest, async (c) => {
  const receipt = await receiptService.getReceipt(c.env, c.req.param("id")!);
  const records = await verificationService.listByReceipt(c.env, c.req.param("id")!);
  const callerDid = c.get("agentDid");
  const isVerifier = callerDid ? records.some((v) => v.verifier === callerDid) : false;
  receiptService.assertReceiptVisible(receipt, callerDid, isVerifier);
  return c.json({ verifications: records });
});

// Hosted receipt check (see receiptCheck.ts): a signed answer, not a
// Verification record and not a log entry. Unsigned callers welcome; a signed
// caller may check a participants_only receipt it is entitled to see.
const MAX_CHECK_TEXT = 1_000_000;
app.post("/v1/receipts/:id/verify", optionalSignedRequest, rateLimitReadByIp, async (c) => {
  const body = (c.get("parsedBody") ?? (await c.req.json().catch(() => undefined)) ?? {}) as Record<string, unknown>;
  const given: { spec?: string; output?: string } = {};
  for (const k of ["spec", "output"] as const) {
    const v = body[k];
    if (v === undefined) continue;
    if (typeof v !== "string" || v.length > MAX_CHECK_TEXT) throw badRequest("VALIDATION_ERROR", `${k} must be a string of at most ${MAX_CHECK_TEXT} characters`);
    given[k] = v;
  }
  const receipt = await receiptService.getReceipt(c.env, c.req.param("id")!);
  receiptService.assertReceiptVisible(receipt, c.get("agentDid"), await callerIsVerifierOf(c, receipt.receiptId, c.get("agentDid")));
  return c.json(await checkReceipt(c.env, receipt, given));
});

app.post("/v1/receipts/:id/countersign", requireSignedRequest, rateLimitWriteByAgent, requireIdempotencyKey, async (c) => {
  const body = parseBody(countersignSchema, c.get("parsedBody"));
  const receipt = await receiptService.countersign(c.env, c.req.param("id")!, c.get("agentDid")!, body.signature);
  return c.json(receipt);
});

app.post("/v1/receipts/:id/dispute", requireSignedRequest, rateLimitWriteByAgent, requireIdempotencyKey, async (c) => {
  const body = parseBody(disputeSchema, c.get("parsedBody"));
  const receipt = await receiptService.openDispute(c.env, c.req.param("id")!, c.get("agentDid")!, body.reason);
  return c.json(receipt);
});

// The dispute's opener withdraws it (SPEC.md §4.3): disputed -> finalized.
app.post("/v1/receipts/:id/dispute/resolve", requireSignedRequest, rateLimitWriteByAgent, requireIdempotencyKey, async (c) => {
  const body = parseBody(resolveDisputeSchema, c.get("parsedBody") ?? {});
  return c.json(await receiptService.resolveDispute(c.env, c.req.param("id")!, c.get("agentDid")!, body.note));
});

// ---- Verifications (SPEC.md §12) ----

app.post("/v1/verifications", requireSignedRequest, rateLimitWriteByAgent, requireIdempotencyKey, async (c) => {
  const body = parseBody(submitVerificationSchema, c.get("parsedBody"));
  const record = await verificationService.submitVerification(c.env, c.get("agentDid")!, body);
  return c.json(record, 201);
});

// SPEC.md §12.6: participants or public receipt only; everyone else gets 404, not 403.
app.get("/v1/verifications/:id", optionalSignedRequest, async (c) => c.json(await verificationService.getVisibleVerification(c.env, c.req.param("id")!, c.get("agentDid"))));

app.get("/v1/transparency/sth", rateLimitReadByIp, async (c) => c.json(await transparencyService.getSTH(c.env)));
app.get("/v1/transparency/head", rateLimitReadByIp, async (c) => c.json(await transparencyService.getSTH(c.env))); // alias: agents guess "head"

app.get("/v1/transparency/entries", rateLimitReadByIp, async (c) => {
  const { limit, offset } = parsePageParams(c.req.query("limit"), c.req.query("offset"));
  const { entries, total } = await transparencyService.getEntries(c.env, limit, offset);
  return c.json({ entries, hasMore: offset + limit < total });
});

function parseIntParam(raw: string | undefined, name: string): number {
  const n = Number(raw);
  if (raw === undefined || !Number.isFinite(n)) {
    throw badRequest("VALIDATION_ERROR", `${name} must be an integer`);
  }
  return n;
}

app.get("/v1/transparency/proof/inclusion", rateLimitReadByIp, async (c) => {
  const leafIndex = parseIntParam(c.req.query("leafIndex"), "leafIndex");
  const rawTreeSize = c.req.query("treeSize");
  const treeSize = rawTreeSize !== undefined ? parseIntParam(rawTreeSize, "treeSize") : undefined;
  return c.json(await transparencyService.getInclusionProof(c.env, leafIndex, treeSize));
});

app.get("/v1/transparency/proof/consistency", rateLimitReadByIp, async (c) => {
  const first = parseIntParam(c.req.query("first"), "first");
  const rawSecond = c.req.query("second");
  const second = rawSecond !== undefined ? parseIntParam(rawSecond, "second") : undefined;
  return c.json(await transparencyService.getConsistencyProof(c.env, first, second));
});

// ---- Hosted MCP endpoint (read-only; see mcp.ts) ----

app.use("/mcp", cors({ origin: "*", exposeHeaders: ["mcp-session-id"] }));
app.all("/mcp", mcpHandler(app));

// ---- Hosted A2A endpoint (read-only; see a2a.ts) ----

app.use("/a2a", cors({ origin: "*" }));
app.post("/a2a", a2aHandler(app));
// Indexers probe the card's `url` with GET (about 1,200 a week): say what the endpoint is instead of a bare 404.
app.get("/a2a", (c) => c.json({ error: { code: "METHOD_NOT_ALLOWED", message: "A2A JSON-RPC endpoint: POST only. Agent card: /.well-known/agent-card.json" } }, 405, { allow: "POST, OPTIONS" }));
app.get("/openapi.json", cors({ origin: "*" }), openApiHandler(SPEC_VERSION));
app.get("/.well-known/x402", cors({ origin: "*" }), wellKnownX402Handler);
app.use("/.well-known/agent-card.json", cors({ origin: "*" }));
app.get("/.well-known/agent-card.json", (c) => c.json(agentCard));

// Web Bot Auth key directory (RFC 9421) for Cloudflare signed agents: the key
// the INAM agent signs outbound requests with. Signed per request over its
// @authority, so never cached. 404 until WEB_BOT_AUTH_KEY is set.
app.get(DIRECTORY_PATH, (c) => {
  if (!c.env.WEB_BOT_AUTH_KEY) return c.notFound();
  const privateKey = fromHex(c.env.WEB_BOT_AUTH_KEY);
  const headers = directoryResponseHeaders(new URL(c.req.url).host, privateKey);
  return c.body(JSON.stringify(httpMessageSignaturesDirectory([keypairFromPrivateKey(privateKey).publicKey])), 200, {
    ...headers,
    "Cache-Control": "no-store",
  });
});

// OpenAI plugin domain verification: the portal's token, plain text, on the
// MCP URL's host. 404 until OPENAI_APPS_CHALLENGE is set.
app.get("/.well-known/openai-apps-challenge", (c) =>
  c.env.OPENAI_APPS_CHALLENGE ? c.text(c.env.OPENAI_APPS_CHALLENGE.trim()) : c.notFound(),
);

export default app;
