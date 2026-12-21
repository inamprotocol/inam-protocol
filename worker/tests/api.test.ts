import { createHash } from "node:crypto";
import { env } from "cloudflare:workers";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import worker from "../src/index.js";
import { route as a2aRoute } from "../src/a2a.js";
import { generateKeypair, sha256Hex, sign, toBase64, fromBase64, publicKeyToDid, verify, verifyRawEd25519 } from "../../sdk-js/src/crypto/keys.js";
import { generateP256Keypair, p256Sign } from "../../sdk-js/src/crypto/p256.js";
import { generateSecp256k1Keypair, secp256k1Sign, ethAddressFromUncompressedPublicKey } from "../../sdk-js/src/crypto/secp256k1.js";
import type { Keypair } from "../../sdk-js/src/crypto/keys.js";
import { testOperatorKeypair } from "./testOperator.js";
import { buildSigningStringV1, buildSigningStringV2 } from "../../sdk-js/src/core/signingString.js";
import { buildSignableContent } from "../../sdk-js/src/core/receiptContent.js";
import { canonicalize } from "../../sdk-js/src/crypto/canonical.js";
import { verifyCheckAttestation } from "../../sdk-js/src/check.js";
import DRAFT_WINDOW_MIGRATION from "../migration-draft-window-null.sql?raw";

// Inlined rather than read from ../schema.sql at runtime: this test file
// executes inside the Workers-simulated environment (via @cloudflare/vitest-plugin),
// where Node's fs path resolution from import.meta.url does not reliably map
// back to the host filesystem on Windows. Keep this in sync with schema.sql.
// One statement per array entry (not exec() with a multi-line blob) — D1's
// exec() splits on newlines and chokes on a CREATE TABLE spanning several.
const SCHEMA_STATEMENTS = [
  "CREATE TABLE IF NOT EXISTS agents (id TEXT PRIMARY KEY, capabilities TEXT NOT NULL, metadata TEXT NOT NULL, linked TEXT NOT NULL, linked_proof TEXT NOT NULL DEFAULT '{}', stake_usd REAL NOT NULL DEFAULT 0, created_at TEXT NOT NULL, is_authorized_verifier INTEGER NOT NULL DEFAULT 0, revoked_at TEXT, revocation_reason TEXT, succeeded_by TEXT, succeeded_at TEXT, succession TEXT, pending_successor TEXT, pending_effective_at TEXT, pending_succession TEXT)",
  "CREATE TABLE IF NOT EXISTS agent_capabilities (agent_id TEXT NOT NULL REFERENCES agents(id), capability TEXT NOT NULL, PRIMARY KEY (agent_id, capability))",
  "CREATE INDEX IF NOT EXISTS idx_agent_capabilities_capability ON agent_capabilities(capability)",
  "CREATE TABLE IF NOT EXISTS receipts (receipt_id TEXT PRIMARY KEY, agent_a_id TEXT NOT NULL REFERENCES agents(id), agent_b_id TEXT NOT NULL REFERENCES agents(id), status TEXT NOT NULL, completed_at TEXT NOT NULL, amount_usd REAL NOT NULL DEFAULT 0, data TEXT NOT NULL)",
  "CREATE INDEX IF NOT EXISTS idx_receipts_agent_a ON receipts(agent_a_id)",
  "CREATE INDEX IF NOT EXISTS idx_receipts_agent_b ON receipts(agent_b_id)",
  "CREATE TABLE IF NOT EXISTS jobs (job_id TEXT PRIMARY KEY, posted_by TEXT NOT NULL REFERENCES agents(id), capability TEXT NOT NULL, spec_hash TEXT NOT NULL, budget_amount TEXT, budget_currency TEXT, status TEXT NOT NULL, accepted_agent_id TEXT, accepted_at TEXT, receipt_id TEXT, created_at TEXT NOT NULL, expires_at TEXT, nonperformance_reported_at TEXT, nonperformance_reason TEXT)",
  "CREATE INDEX IF NOT EXISTS idx_jobs_capability_status ON jobs(capability, status)",
  "CREATE INDEX IF NOT EXISTS idx_jobs_posted_by ON jobs(posted_by)",
  "CREATE INDEX IF NOT EXISTS idx_jobs_status_accepted_agent ON jobs(status, accepted_agent_id)",
  "CREATE TABLE IF NOT EXISTS job_offers (job_id TEXT NOT NULL REFERENCES jobs(job_id), agent_id TEXT NOT NULL, message TEXT, created_at TEXT NOT NULL, PRIMARY KEY (job_id, agent_id))",
  "CREATE TABLE IF NOT EXISTS link_challenges (challenge_id TEXT PRIMARY KEY, agent_id TEXT NOT NULL REFERENCES agents(id), protocol TEXT NOT NULL, external_public_key TEXT NOT NULL, key_type TEXT NOT NULL, challenge TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL, used INTEGER NOT NULL DEFAULT 0)",
  "CREATE TABLE IF NOT EXISTS verifications (verification_id TEXT PRIMARY KEY, receipt_id TEXT NOT NULL REFERENCES receipts(receipt_id), provider TEXT NOT NULL, verifier TEXT NOT NULL, result TEXT NOT NULL, data TEXT NOT NULL)",
  "CREATE INDEX IF NOT EXISTS idx_verifications_receipt ON verifications(receipt_id)",
  "CREATE TABLE IF NOT EXISTS api_keys (key_id TEXT PRIMARY KEY, key_hash TEXT NOT NULL UNIQUE, agent_id TEXT NOT NULL REFERENCES agents(id), created_at TEXT NOT NULL, revoked_at TEXT, calls INTEGER NOT NULL DEFAULT 0)",
  "CREATE TABLE IF NOT EXISTS mcp_usage (day TEXT NOT NULL, metric TEXT NOT NULL, client TEXT NOT NULL, count INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, metric, client))",
  "CREATE TABLE IF NOT EXISTS transparency_log (leaf_index INTEGER PRIMARY KEY, entry_type TEXT NOT NULL, ref_id TEXT NOT NULL, created_at TEXT NOT NULL, data TEXT NOT NULL, leaf_hash TEXT NOT NULL, payload TEXT)",
];

beforeAll(async () => {
  await env.DB.batch(SCHEMA_STATEMENTS.map((s) => env.DB.prepare(s)));
});

async function call(method: string, path: string, opts?: { body?: unknown; keypair?: Keypair; idempotencyKey?: string; ip?: string }) {
  const rawBody = opts?.body !== undefined ? JSON.stringify(opts.body) : "";
  // Each call gets its own synthetic source IP by default so registration
  // calls across different tests never share the IP-scoped rate-limit
  // bucket. The dedicated rate-limiting test below overrides this with a
  // fixed IP specifically to exercise the limit.
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "cf-connecting-ip": opts?.ip ?? crypto.randomUUID(),
  };

  if (opts?.keypair) {
    const timestamp = Date.now().toString();
    const bodyHash = sha256Hex(rawBody);
    const signingString = `${method.toUpperCase()}\n${path}\n${timestamp}\n${bodyHash}`;
    const signature = toBase64(sign(new TextEncoder().encode(signingString), opts.keypair.privateKey));
    headers["inam-agent"] = opts.keypair.did;
    headers["inam-timestamp"] = timestamp;
    headers["inam-signature"] = signature;
  }
  if (opts?.idempotencyKey) headers["idempotency-key"] = opts.idempotencyKey;

  const request = new Request(`http://worker.test${path}`, {
    method,
    headers,
    body: opts?.body !== undefined ? rawBody : undefined,
  });
  const ctx = createExecutionContext();
  const response = await worker.fetch(request, env, ctx);
  await waitOnExecutionContext(ctx);
  const json = await response.json().catch(() => undefined);
  return { status: response.status, json };
}

// Grants verifier status via the real, signed operator endpoint (SPEC.md
// §12.3) using the fixed test-operator keypair injected as env.OPERATOR_DID
// in ../vitest.config.ts. Used everywhere a test needs an agent to actually
// be able to submit a Verification -- registration alone is no longer
// enough since an audit found that gave verifier count no relationship to
// real independence.
async function authorizeVerifier(agent: Keypair) {
  const res = await call("POST", `/v1/agents/${encodeURIComponent(agent.did)}/verifier-status`, {
    keypair: testOperatorKeypair,
    idempotencyKey: `authorize-verifier:${agent.did}:${Date.now()}`,
    body: { authorized: true },
  });
  if (res.status !== 200) throw new Error(`authorizeVerifier failed: ${JSON.stringify(res.json)}`);
}

// Like `call`, but for endpoints that don't return JSON (badge.svg) — hands
// back the raw response so tests can assert on Content-Type/body text.
async function callRaw(path: string, opts?: { ip?: string }) {
  const request = new Request(`http://worker.test${path}`, {
    headers: { "cf-connecting-ip": opts?.ip ?? crypto.randomUUID() },
  });
  const ctx = createExecutionContext();
  const response = await worker.fetch(request, env, ctx);
  await waitOnExecutionContext(ctx);
  const text = await response.text();
  return { status: response.status, headers: response.headers, text };
}

function job(overrides?: Partial<Record<string, unknown>>) {
  const now = new Date().toISOString();
  return {
    jobId: `job_${Math.random().toString(36).slice(2)}`,
    task: { capability: "test.capability", specHash: "sha256:d4f02eaafd1a9e9de7d10972ca8e47fa7a985825c3c9c1e249c72683cb3e4f19", createdAt: now },
    result: { outputHash: "sha256:762069bc07a6e1b5df123a5ae7bd91c10daa04694fbaa17fba0cd6a8dcce8f22", completedAt: now },
    settlement: { amount: "10.00", currency: "USDC" },
    verification: { method: "payer_confirmation", outcome: "success" },
    ...overrides,
  };
}

describe("signed-request timestamp freshness (STALE_SIGNATURE)", () => {
  async function post(ts: string) {
    const kp = generateKeypair();
    const path = "/v1/agents";
    const rawBody = JSON.stringify({ capabilities: ["x"] });
    const signature = toBase64(sign(new TextEncoder().encode(`POST
${path}
${ts}
${sha256Hex(rawBody)}`), kp.privateKey));
    const request = new Request(`http://worker.test${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": crypto.randomUUID(), "inam-agent": kp.did, "inam-timestamp": ts, "inam-signature": signature, "idempotency-key": `ts:${kp.did}` },
      body: rawBody,
    });
    const ctx = createExecutionContext();
    const res = await worker.fetch(request, env, ctx);
    await waitOnExecutionContext(ctx);
    return { status: res.status, json: (await res.json().catch(() => ({}))) as { error?: { code?: string } } };
  }

  it.each([["past", -10 * 60_000], ["future", 10 * 60_000]])("rejects a validly signed request timestamped 10 minutes in the %s", async (_n, off) => {
    const r = await post(String(Date.now() + off));
    expect(r.status).toBe(401);
    expect(r.json.error?.code).toBe("STALE_SIGNATURE");
  });

  it("rejects a malformed timestamp and accepts one inside the skew", async () => {
    expect((await post("not-a-number")).json.error?.code).toBe("STALE_SIGNATURE");
    expect((await post(String(Date.now() - 60_000))).status).toBe(201);
  });
});

describe("malformed request bodies", () => {
  it("returns 400 INVALID_JSON, not 500, for a syntactically invalid but correctly-signed body", async () => {
    // Confirmed live before this fix: signedRequest.ts's JSON.parse(rawBody)
    // had no try/catch, so a malformed body reached app.onError's catch-all
    // as an uncaught SyntaxError and surfaced as a 500 INTERNAL_ERROR --
    // misleadingly reporting a client mistake as a server bug (same
    // underlying issue as the Node reference server's equivalent gap).
    // Signature verification runs *before* JSON.parse here (unlike Node,
    // where express.json() runs as global middleware ahead of any
    // route-specific auth check), so this has to be a genuinely
    // correctly-signed request over the malformed raw bytes to actually
    // reach the JSON.parse failure rather than failing auth first.
    const kp = generateKeypair();
    const rawBody = "{invalid json";
    const path = "/v1/agents";
    const timestamp = Date.now().toString();
    const bodyHash = sha256Hex(rawBody);
    const signingString = `POST\n${path}\n${timestamp}\n${bodyHash}`;
    const signature = toBase64(sign(new TextEncoder().encode(signingString), kp.privateKey));

    const request = new Request(`http://worker.test${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": crypto.randomUUID(),
        "inam-agent": kp.did,
        "inam-timestamp": timestamp,
        "inam-signature": signature,
        "idempotency-key": "malformed-json-test",
      },
      body: rawBody,
    });
    const ctx = createExecutionContext();
    const response = await worker.fetch(request, env, ctx);
    await waitOnExecutionContext(ctx);
    expect(response.status).toBe(400);
    const json = (await response.json()) as { error: { code: string } };
    expect(json.error.code).toBe("INVALID_JSON");
  });
});

describe("health", () => {
  it("responds ok", async () => {
    const { status, json } = await call("GET", "/v1/health");
    expect(status).toBe(200);
    expect(json).toEqual({
      status: "ok",
      version: expect.any(String),
      versions: { registry: expect.any(String), spec: expect.stringMatching(/^\d+\.\d+$/), mcp: expect.any(String), sdkJs: expect.any(String), sdkPython: expect.any(String) },
      gitSha: null,
    });
    const body = json as { version: string; versions: { registry: string } };
    expect(body.versions.registry).toBe(body.version);
  });
});

describe("transparency head alias", () => {
  it("GET /v1/transparency/head returns the same tree head as /sth", async () => {
    const sth = (await call("GET", "/v1/transparency/sth")).json as { treeSize: number; rootHash: string };
    const head = await call("GET", "/v1/transparency/head");
    expect(head.status).toBe(200);
    expect(head.json).toMatchObject({ treeSize: sth.treeSize, rootHash: sth.rootHash });
  });
});

describe("agent registration", () => {
  it("registers a new agent", async () => {
    const kp = generateKeypair();
    const { status, json } = await call("POST", "/v1/agents", {
      keypair: kp,
      idempotencyKey: `reg:${kp.did}`,
      body: { capabilities: ["x"] },
    });
    expect(status).toBe(201);
    expect((json as { id: string }).id).toBe(kp.did);
  });

  it("rejects a racing duplicate registration with a fresh idempotency key", async () => {
    const kp = generateKeypair();
    await call("POST", "/v1/agents", { keypair: kp, idempotencyKey: `first:${Date.now()}`, body: { capabilities: ["x"] } });
    const { status, json } = await call("POST", "/v1/agents", { keypair: kp, idempotencyKey: `second:${Date.now()}`, body: { capabilities: ["x"] } });
    expect(status).toBe(409);
    expect((json as { error: { code: string } }).error.code).toBe("AGENT_ALREADY_REGISTERED");
  });

  it("replays the identical response for a repeated idempotency key", async () => {
    const kp = generateKeypair();
    const key = `idem:${kp.did}`;
    const first = await call("POST", "/v1/agents", { keypair: kp, idempotencyKey: key, body: { capabilities: ["x"] } });
    const second = await call("POST", "/v1/agents", { keypair: kp, idempotencyKey: key, body: { capabilities: ["x"] } });
    expect(second.status).toBe(first.status);
    expect(second.json).toEqual(first.json);
  });

  it("rejects a captured request replayed with a different Idempotency-Key (audit #8)", async () => {
    // The signing string doesn't cover the Idempotency-Key, so a captured
    // signed request replayed with a fresh key would otherwise re-execute:
    // signature still verifies, idempotency cache (keyed on the new key)
    // misses. The replay guard binds one verified signature to one key.
    const poster = generateKeypair();
    await call("POST", "/v1/agents", { keypair: poster, idempotencyKey: `reg:${poster.did}`, body: { capabilities: ["job.posting"] } });

    const body = JSON.stringify({ capability: "translation.tr-en", specHash: "sha256:62398ecdc21b4d0fbf8dba8b4c39cf7477c8cecffd5b11cbb7ef94f53fd985f3" });
    const path = "/v1/jobs";
    const timestamp = Date.now().toString();
    const signingString = `POST\n${path}\n${timestamp}\n${sha256Hex(body)}`;
    const signature = toBase64(sign(new TextEncoder().encode(signingString), poster.privateKey));
    const baseHeaders: Record<string, string> = {
      "content-type": "application/json",
      "cf-connecting-ip": crypto.randomUUID(),
      "inam-agent": poster.did,
      "inam-timestamp": timestamp,
      "inam-signature": signature,
    };
    const fire = async (idempotencyKey: string) => {
      const request = new Request(`http://worker.test${path}`, { method: "POST", headers: { ...baseHeaders, "idempotency-key": idempotencyKey }, body });
      const ctx = createExecutionContext();
      const response = await worker.fetch(request, env, ctx);
      await waitOnExecutionContext(ctx);
      return { status: response.status, json: (await response.json().catch(() => undefined)) as Record<string, unknown> | undefined };
    };

    const first = await fire("key-A");
    expect(first.status).toBe(201);
    const jobId = first.json!.jobId as string;

    const replay = await fire("key-B"); // same signature, fresh key
    expect(replay.status).toBe(409);
    expect(replay.json!.error).toMatchObject({ code: "REPLAYED_REQUEST" });

    const verbatim = await fire("key-A"); // exact same request -> idempotent replay
    expect(verbatim.status).toBe(201);
    expect(verbatim.json!.jobId).toBe(jobId);
  });
});

describe("execution receipt lifecycle", () => {
  it("rejects self-dealing", async () => {
    const kp = generateKeypair();
    await call("POST", "/v1/agents", { keypair: kp, idempotencyKey: `reg:${kp.did}`, body: { capabilities: ["x"] } });
    const { status, json } = await call("POST", "/v1/receipts", {
      keypair: kp,
      idempotencyKey: `receipt:${Date.now()}`,
      body: { ...job(), agentAId: kp.did, signature: "invalid-but-unchecked-before-self-deal-check" },
    });
    expect(status).toBe(400);
    expect((json as { error: { code: string } }).error.code).toBe("SELF_DEALING");
  });

  it("stores a receipt for an on-chain payment whole, and names an unknown signed member instead of dropping it (v0.45)", async () => {
    const requester = generateKeypair();
    const worker_ = generateKeypair();
    await call("POST", "/v1/agents", { keypair: requester, idempotencyKey: `reg:${requester.did}`, body: { capabilities: ["job.posting"] } });
    await call("POST", "/v1/agents", { keypair: worker_, idempotencyKey: `reg:${worker_.did}`, body: { capabilities: ["x"] } });
    const { canonicalize } = await import("../../sdk-js/src/crypto/canonical.js");
    const { buildSignableContent } = await import("../../sdk-js/src/core/receiptContent.js");
    const post = (input: any) => {
      const content = buildSignableContent(requester.did, worker_.did, input);
      const signature = toBase64(sign(new TextEncoder().encode(canonicalize({ ...content, dispute: undefined })), worker_.privateKey));
      return call("POST", "/v1/receipts", { keypair: worker_, idempotencyKey: `receipt:${input.jobId}:${Math.random()}`, body: { ...input, agentAId: requester.did, signature } });
    };
    // The settlement of the receipt two independent keys signed in x402-foundation/x402#2887, round 2.
    const settlement = {
      paymentRef: "x402:demo", amount: "0.01", currency: "USDC", method: "x402", network: "eip155:84532",
      transaction: "0xe452baff1d93a5365403336326bd23bc9431e0b201b95fb7ae8033df1a7cf28c",
      authorizationCommitment: "0x37e6d4e2fbd0bba1ee73278d9ca2b75fc07794862847bcc349195fc37e495f82",
    };
    const stored = await post(job({ settlement }));
    expect(stored.status).toBe(201);
    const { receiptId } = stored.json as { receiptId: string };
    const row = await env.DB.prepare("SELECT data FROM receipts WHERE receipt_id = ?").bind(receiptId).first<{ data: string }>();
    expect(JSON.parse(row!.data).settlement).toEqual(settlement);

    const cases: [string, any][] = [
      ["outcome", job({ result: { ...job().result, outcome: "success" } })],
      ["memo", job({ settlement: { ...settlement, memo: "x" } })],
      ["note", job({ task: { ...job().task, note: "x" } })],
      ["score", job({ verification: { ...job().verification, score: 1 } })],
    ];
    for (const [member, input] of cases) {
      const res = await post(input);
      const error = (res.json as { error: { code: string; message: string } }).error;
      expect([res.status, error.code]).toEqual([400, "VALIDATION_ERROR"]);
      expect(error.message).toContain(member);
    }
    for (const bad of [{ network: "base" }, { transaction: "0x12" }, { authorizationCommitment: "sha256:abc" }, { method: "X 402" }])
      expect((await post(job({ settlement: { ...settlement, ...bad } }))).status).toBe(400);
  });

  it("goes draft -> finalized only once both signatures verify, then feeds reputation", async () => {
    const requester = generateKeypair();
    const worker_ = generateKeypair();
    await call("POST", "/v1/agents", { keypair: requester, idempotencyKey: `reg:${requester.did}`, body: { capabilities: ["job.posting"] } });
    await call("POST", "/v1/agents", { keypair: worker_, idempotencyKey: `reg:${worker_.did}`, body: { capabilities: ["x"] } });

    const { canonicalize } = await import("../../sdk-js/src/crypto/canonical.js");
    const { buildSignableContent } = await import("../../sdk-js/src/core/receiptContent.js");

    const input = job();
    const content = buildSignableContent(requester.did, worker_.did, input);
    const draftSigningBytes = new TextEncoder().encode(canonicalize({ ...content, dispute: undefined }));
    const draftSig = toBase64(sign(draftSigningBytes, worker_.privateKey));

    const draftRes = await call("POST", "/v1/receipts", {
      keypair: worker_,
      idempotencyKey: `receipt:${input.jobId}`,
      body: { ...input, agentAId: requester.did, signature: draftSig },
    });
    expect(draftRes.status).toBe(201);
    const draft = draftRes.json as { receiptId: string; status: string; dispute: { windowClosesAt: string | null } };
    expect(draft.status).toBe("draft");
    // SPEC v0.31: no dispute window until countersigned: null, not "".
    expect(draft.dispute.windowClosesAt).toBeNull();

    // A legacy row stored before v0.31 ("") is rewritten by the D1 migration,
    // run here exactly as shipped (and twice, since it must be idempotent).
    await env.DB.prepare("UPDATE receipts SET data = json_set(data, '$.dispute.windowClosesAt', '') WHERE receipt_id = ?").bind(draft.receiptId).run();
    for (let i = 0; i < 2; i++) await env.DB.exec(DRAFT_WINDOW_MIGRATION.replace(/^--.*$/gm, "").replace(/\s+/g, " ").trim());
    const migrated = await env.DB.prepare("SELECT json_extract(data, '$.dispute.windowClosesAt') AS w, json_type(data, '$.dispute.windowClosesAt') AS t FROM receipts WHERE receipt_id = ?").bind(draft.receiptId).first<{ w: unknown; t: string }>();
    expect(migrated).toEqual({ w: null, t: "null" });

    // Duplicate submission of identical content, fresh idempotency key so it
    // actually reaches the DB-level duplicate check instead of replaying.
    const dup = await call("POST", "/v1/receipts", {
      keypair: worker_,
      idempotencyKey: `receipt-retry:${Date.now()}`,
      body: { ...input, agentAId: requester.did, signature: draftSig },
    });
    expect(dup.status).toBe(409);
    expect((dup.json as { error: { code: string } }).error.code).toBe("DUPLICATE_RECEIPT");

    const counterContent = { ...content, dispute: undefined, receiptId: draft.receiptId };
    const counterSigningBytes = new TextEncoder().encode(canonicalize(counterContent));
    const counterSig = toBase64(sign(counterSigningBytes, requester.privateKey));

    const finalizedRes = await call("POST", `/v1/receipts/${encodeURIComponent(draft.receiptId)}/countersign`, {
      keypair: requester,
      idempotencyKey: `countersign:${draft.receiptId}`,
      body: { signature: counterSig },
    });
    expect(finalizedRes.status).toBe(200);
    expect((finalizedRes.json as { status: string }).status).toBe("finalized");

    const repRes = await call("GET", `/v1/agents/${encodeURIComponent(worker_.did)}/reputation`);
    expect(repRes.status).toBe(200);
    expect((repRes.json as { components: { verifiedReceipts: number } }).components.verifiedReceipts).toBe(1);
  });

  it("rejects a future result.completedAt beyond clock-skew tolerance", async () => {
    // An audit found reputationService.ts's decay formula treats a future
    // completedAt as *younger than brand new* (negative age -> decay > 1),
    // unboundedly inflating that receipt's weight. Closed at the source: a
    // receipt with a future completedAt is now rejected at submission.
    const requester = generateKeypair();
    const worker_ = generateKeypair();
    await call("POST", "/v1/agents", { keypair: requester, idempotencyKey: `reg:${requester.did}`, body: { capabilities: ["job.posting"] } });
    await call("POST", "/v1/agents", { keypair: worker_, idempotencyKey: `reg:${worker_.did}`, body: { capabilities: ["x"] } });

    const { canonicalize } = await import("../../sdk-js/src/crypto/canonical.js");
    const { buildSignableContent } = await import("../../sdk-js/src/core/receiptContent.js");

    const future = new Date(Date.now() + 60 * 24 * 3600_000).toISOString(); // 60 days from now
    const input = job({ task: { capability: "test.capability", specHash: "sha256:d4f02eaafd1a9e9de7d10972ca8e47fa7a985825c3c9c1e249c72683cb3e4f19", createdAt: future }, result: { outputHash: "sha256:762069bc07a6e1b5df123a5ae7bd91c10daa04694fbaa17fba0cd6a8dcce8f22", completedAt: future } });
    const content = buildSignableContent(requester.did, worker_.did, input);
    const draftSig = toBase64(sign(new TextEncoder().encode(canonicalize({ ...content, dispute: undefined })), worker_.privateKey));

    const res = await call("POST", "/v1/receipts", {
      keypair: worker_,
      idempotencyKey: `receipt:${input.jobId}`,
      body: { ...input, agentAId: requester.did, signature: draftSig },
    });
    expect(res.status).toBe(400);
    expect((res.json as { error: { code: string } }).error.code).toBe("INVALID_TIMESTAMP");
  });

  it("rejects result.completedAt before task.createdAt", async () => {
    const requester = generateKeypair();
    const worker_ = generateKeypair();
    await call("POST", "/v1/agents", { keypair: requester, idempotencyKey: `reg:${requester.did}`, body: { capabilities: ["job.posting"] } });
    await call("POST", "/v1/agents", { keypair: worker_, idempotencyKey: `reg:${worker_.did}`, body: { capabilities: ["x"] } });

    const { canonicalize } = await import("../../sdk-js/src/crypto/canonical.js");
    const { buildSignableContent } = await import("../../sdk-js/src/core/receiptContent.js");

    const now = new Date();
    const created = now.toISOString();
    const completedBeforeCreated = new Date(now.getTime() - 3600_000).toISOString(); // 1 hour earlier
    const input = job({ task: { capability: "test.capability", specHash: "sha256:d4f02eaafd1a9e9de7d10972ca8e47fa7a985825c3c9c1e249c72683cb3e4f19", createdAt: created }, result: { outputHash: "sha256:762069bc07a6e1b5df123a5ae7bd91c10daa04694fbaa17fba0cd6a8dcce8f22", completedAt: completedBeforeCreated } });
    const content = buildSignableContent(requester.did, worker_.did, input);
    const draftSig = toBase64(sign(new TextEncoder().encode(canonicalize({ ...content, dispute: undefined })), worker_.privateKey));

    const res = await call("POST", "/v1/receipts", {
      keypair: worker_,
      idempotencyKey: `receipt:${input.jobId}`,
      body: { ...input, agentAId: requester.did, signature: draftSig },
    });
    expect(res.status).toBe(400);
    expect((res.json as { error: { code: string } }).error.code).toBe("INVALID_TIMESTAMP");
  });

  it("rejects a non-ISO-8601 completedAt at the schema layer", async () => {
    const requester = generateKeypair();
    const worker_ = generateKeypair();
    await call("POST", "/v1/agents", { keypair: requester, idempotencyKey: `reg:${requester.did}`, body: { capabilities: ["job.posting"] } });
    await call("POST", "/v1/agents", { keypair: worker_, idempotencyKey: `reg:${worker_.did}`, body: { capabilities: ["x"] } });

    const { canonicalize } = await import("../../sdk-js/src/crypto/canonical.js");
    const { buildSignableContent } = await import("../../sdk-js/src/core/receiptContent.js");

    const input = job({ result: { outputHash: "sha256:762069bc07a6e1b5df123a5ae7bd91c10daa04694fbaa17fba0cd6a8dcce8f22", completedAt: "not-a-real-date" } });
    const content = buildSignableContent(requester.did, worker_.did, input);
    const draftSig = toBase64(sign(new TextEncoder().encode(canonicalize({ ...content, dispute: undefined })), worker_.privateKey));

    const res = await call("POST", "/v1/receipts", {
      keypair: worker_,
      idempotencyKey: `receipt:${input.jobId}`,
      body: { ...input, agentAId: requester.did, signature: draftSig },
    });
    expect(res.status).toBe(400);
    expect((res.json as { error: { code: string } }).error.code).toBe("VALIDATION_ERROR");
  });

  it("distinguishes an agent's provider history from its requester history", async () => {
    // An audit found the aggregate trustScore/components don't distinguish
    // "did the work" from "requested and paid for the work" at all -- two
    // brand-new counterparties finishing one receipt ended up with
    // identical-looking reputations regardless of which side each was on.
    // agentP only ever does work (provider); agentQ both requests work from
    // agentP once and separately does work for agentR once -- so agentQ's
    // asProvider/asRequester counts should differ from each other, and
    // agentP's asRequester should be empty.
    const agentP = generateKeypair();
    const agentQ = generateKeypair();
    const agentR = generateKeypair();
    await call("POST", "/v1/agents", { keypair: agentP, idempotencyKey: `reg:${agentP.did}`, body: { capabilities: ["x"] } });
    await call("POST", "/v1/agents", { keypair: agentQ, idempotencyKey: `reg:${agentQ.did}`, body: { capabilities: ["job.posting", "x"] } });
    await call("POST", "/v1/agents", { keypair: agentR, idempotencyKey: `reg:${agentR.did}`, body: { capabilities: ["job.posting"] } });

    const { canonicalize } = await import("../../sdk-js/src/crypto/canonical.js");
    const { buildSignableContent } = await import("../../sdk-js/src/core/receiptContent.js");

    async function finalize(requester: Keypair, worker_: Keypair, jobId: string) {
      const input = job({ jobId });
      const content = buildSignableContent(requester.did, worker_.did, input);
      const draftSig = toBase64(sign(new TextEncoder().encode(canonicalize({ ...content, dispute: undefined })), worker_.privateKey));
      const draftRes = await call("POST", "/v1/receipts", { keypair: worker_, idempotencyKey: `receipt:${jobId}`, body: { ...input, agentAId: requester.did, signature: draftSig } });
      const draft = draftRes.json as { receiptId: string };
      const counterSig = toBase64(sign(new TextEncoder().encode(canonicalize({ ...content, dispute: undefined, receiptId: draft.receiptId })), requester.privateKey));
      await call("POST", `/v1/receipts/${encodeURIComponent(draft.receiptId)}/countersign`, { keypair: requester, idempotencyKey: `countersign:${draft.receiptId}`, body: { signature: counterSig } });
    }

    // agentQ requests work from agentP (agentQ = requester, agentP = provider).
    await finalize(agentQ, agentP, "job_q_requests_from_p");
    // agentQ separately does work for agentR (agentQ = provider, agentR = requester).
    await finalize(agentR, agentQ, "job_q_provides_for_r");

    const pRep = (await call("GET", `/v1/agents/${encodeURIComponent(agentP.did)}/reputation`)).json as { components: { asProvider: { receipts: number }; asRequester: { receipts: number } } };
    expect(pRep.components.asProvider.receipts).toBe(1);
    expect(pRep.components.asRequester.receipts).toBe(0);

    const qRep = (await call("GET", `/v1/agents/${encodeURIComponent(agentQ.did)}/reputation`)).json as { components: { asProvider: { receipts: number }; asRequester: { receipts: number }; verifiedReceipts: number } };
    expect(qRep.components.asProvider.receipts).toBe(1);
    expect(qRep.components.asRequester.receipts).toBe(1);
    expect(qRep.components.asProvider.receipts + qRep.components.asRequester.receipts).toBe(qRep.components.verifiedReceipts);
  });

  it("caps wash-trading: two fresh identities transacting only with each other never move trustScore", async () => {
    // An independent review found 15 finalized receipts between two fresh,
    // otherwise-empty identities pushed trustScore 5.5 -> 21 with no
    // ceiling; concentrated_counterparty set correctly but nothing acted on
    // it. Both agents here only ever transact with each other, so their
    // "otherReceipts" (finalized receipts with any *other* counterparty) is
    // always 0 -- every receipt should be capped to zero weight once the
    // flag is live (>=3 finalized), and trustScore should flatline.
    const attackerA = generateKeypair();
    const attackerB = generateKeypair();
    await call("POST", "/v1/agents", { keypair: attackerA, idempotencyKey: `reg:${attackerA.did}`, body: { capabilities: ["job.posting", "x"] } });
    await call("POST", "/v1/agents", { keypair: attackerB, idempotencyKey: `reg:${attackerB.did}`, body: { capabilities: ["job.posting", "x"] } });

    const { canonicalize } = await import("../../sdk-js/src/crypto/canonical.js");
    const { buildSignableContent } = await import("../../sdk-js/src/core/receiptContent.js");

    async function finalize(requester: Keypair, worker_: Keypair, jobId: string) {
      const input = job({ jobId });
      const content = buildSignableContent(requester.did, worker_.did, input);
      const draftSig = toBase64(sign(new TextEncoder().encode(canonicalize({ ...content, dispute: undefined })), worker_.privateKey));
      const draftRes = await call("POST", "/v1/receipts", { keypair: worker_, idempotencyKey: `receipt:${jobId}`, body: { ...input, agentAId: requester.did, signature: draftSig } });
      const draft = draftRes.json as { receiptId: string };
      const counterSig = toBase64(sign(new TextEncoder().encode(canonicalize({ ...content, dispute: undefined, receiptId: draft.receiptId })), requester.privateKey));
      await call("POST", `/v1/receipts/${encodeURIComponent(draft.receiptId)}/countersign`, { keypair: requester, idempotencyKey: `countersign:${draft.receiptId}`, body: { signature: counterSig } });
    }

    for (let i = 0; i < 2; i++) await finalize(attackerA, attackerB, `wash_${i}`);
    const beforeFlag = (await call("GET", `/v1/agents/${encodeURIComponent(attackerB.did)}/reputation`)).json as { flags: string[]; trustScore: number };
    expect(beforeFlag.flags).not.toContain(`concentrated_counterparty:${attackerA.did}`); // <3 finalized, not flagged yet

    await finalize(attackerA, attackerB, "wash_2"); // 3rd receipt: ratio 3/3 = 1.0 > 0.6, now flagged
    const atFlag = (await call("GET", `/v1/agents/${encodeURIComponent(attackerB.did)}/reputation`)).json as { flags: string[]; trustScore: number };
    expect(atFlag.flags).toContain(`concentrated_counterparty:${attackerA.did}`);
    expect(atFlag.trustScore).toBe(0); // otherReceipts = 0 -> cap = 0 -> zero weight

    for (let i = 3; i < 15; i++) await finalize(attackerA, attackerB, `wash_${i}`);
    const after15 = (await call("GET", `/v1/agents/${encodeURIComponent(attackerB.did)}/reputation`)).json as {
      trustScore: number;
      components: { rawReceipts: number };
    };
    expect(after15.components.rawReceipts).toBe(15); // receipts are still real, just unweighted
    expect(after15.trustScore).toBe(0); // still flat, not climbing toward 21
  });

  it("flags a Sybil ring spread across many counterparties that the per-pair concentration check can't catch (v0.24)", async () => {
    // An external review reproduced this against a local copy: a hub-spoke
    // ring of many sockpuppet identities, each individually below the 60%
    // per-pair concentration threshold, pushed a target's trustScore to a
    // "green" level with zero warning flags. None of the feeders here has
    // any transaction history outside the target's own counterparty set —
    // that's the signal the per-pair check structurally can't see.
    const target = generateKeypair();
    await call("POST", "/v1/agents", { keypair: target, idempotencyKey: `reg:${target.did}`, body: { capabilities: ["x"] } });

    const feeders = Array.from({ length: 5 }, () => generateKeypair());
    for (const feeder of feeders) {
      await call("POST", "/v1/agents", { keypair: feeder, idempotencyKey: `reg:${feeder.did}`, body: { capabilities: ["job.posting"] } });
    }

    const { canonicalize } = await import("../../sdk-js/src/crypto/canonical.js");
    const { buildSignableContent } = await import("../../sdk-js/src/core/receiptContent.js");

    async function finalize(requester: Keypair, worker_: Keypair, jobId: string) {
      const input = job({ jobId });
      const content = buildSignableContent(requester.did, worker_.did, input);
      const draftSig = toBase64(sign(new TextEncoder().encode(canonicalize({ ...content, dispute: undefined })), worker_.privateKey));
      const draftRes = await call("POST", "/v1/receipts", { keypair: worker_, idempotencyKey: `receipt:${jobId}`, body: { ...input, agentAId: requester.did, signature: draftSig } });
      const draft = draftRes.json as { receiptId: string };
      const counterSig = toBase64(sign(new TextEncoder().encode(canonicalize({ ...content, dispute: undefined, receiptId: draft.receiptId })), requester.privateKey));
      await call("POST", `/v1/receipts/${encodeURIComponent(draft.receiptId)}/countersign`, { keypair: requester, idempotencyKey: `countersign:${draft.receiptId}`, body: { signature: counterSig } });
    }

    for (const feeder of feeders) {
      for (let i = 0; i < 3; i++) {
        await finalize(feeder, target, `ring_${feeder.did.slice(-6)}_${i}`);
      }
    }

    const rep = (await call("GET", `/v1/agents/${encodeURIComponent(target.did)}/reputation`)).json as {
      flags: string[];
      trustScore: number;
      components: { rawReceipts: number };
    };
    expect(rep.components.rawReceipts).toBe(15);
    // No single feeder is concentrated (3/15 = 20% << 60%) — the existing
    // per-pair flag stays silent, exactly the gap the review found.
    for (const feeder of feeders) {
      expect(rep.flags).not.toContain(`concentrated_counterparty:${feeder.did}`);
    }
    // The new group-level flag catches it: all 15 receipts are with
    // counterparties that have no standing outside this ring.
    expect(rep.flags).toContain("unanchored_counterparty_volume");
    // v0.39 (#26): no longer flag-only. Unanchored feeders lend no weight,
    // so the ring earns nothing.
    expect(rep.trustScore).toBe(0);
  }, 20_000); // ~40 signed writes; took 9s on a slow CI runner

  it("buckets settlement volume by currency instead of summing every currency as USD", async () => {
    // An audit found `components.volumeUsd` summed `settlement.amount` across
    // every currency -- a 1000 TRY receipt added 1000 to a USD-labelled
    // field. INAM does no FX, so volume is now bucketed by currency and
    // `volumeUsd` is just the USD bucket.
    const requester = generateKeypair();
    const worker_ = generateKeypair();
    await call("POST", "/v1/agents", { keypair: requester, idempotencyKey: `reg:${requester.did}`, body: { capabilities: ["job.posting"] } });
    await call("POST", "/v1/agents", { keypair: worker_, idempotencyKey: `reg:${worker_.did}`, body: { capabilities: ["x"] } });

    const { canonicalize } = await import("../../sdk-js/src/crypto/canonical.js");
    const { buildSignableContent } = await import("../../sdk-js/src/core/receiptContent.js");

    async function finalizeWith(jobId: string, settlement: Record<string, string>) {
      const input = job({ jobId, settlement });
      const content = buildSignableContent(requester.did, worker_.did, input);
      const draftSig = toBase64(sign(new TextEncoder().encode(canonicalize({ ...content, dispute: undefined })), worker_.privateKey));
      const draftRes = await call("POST", "/v1/receipts", { keypair: worker_, idempotencyKey: `receipt:${jobId}`, body: { ...input, agentAId: requester.did, signature: draftSig } });
      const draft = draftRes.json as { receiptId: string };
      const counterSig = toBase64(sign(new TextEncoder().encode(canonicalize({ ...content, dispute: undefined, receiptId: draft.receiptId })), requester.privateKey));
      await call("POST", `/v1/receipts/${encodeURIComponent(draft.receiptId)}/countersign`, { keypair: requester, idempotencyKey: `countersign:${draft.receiptId}`, body: { signature: counterSig } });
    }

    await finalizeWith("job_usd", { amount: "100.00", currency: "USD" });
    await finalizeWith("job_try", { amount: "1000.00", currency: "TRY" });
    await finalizeWith("job_eur", { amount: "50.00", currency: "eur" }); // case-insensitive

    const rep = (await call("GET", `/v1/agents/${encodeURIComponent(worker_.did)}/reputation`)).json as {
      components: { volumeUsd: number; volumeByCurrency: Record<string, number>; asProvider: { volumeUsd: number; volumeByCurrency: Record<string, number> } };
    };
    expect(rep.components.volumeUsd).toBe(100); // the USD receipt only, not 1150
    expect(rep.components.volumeByCurrency).toEqual({ USD: 100, TRY: 1000, EUR: 50 });
    expect(rep.components.asProvider.volumeUsd).toBe(100);
    expect(rep.components.asProvider.volumeByCurrency).toEqual({ USD: 100, TRY: 1000, EUR: 50 });
  });

  it("rejects a malformed settlement amount / free-form currency at the schema layer", async () => {
    const requester = generateKeypair();
    const worker_ = generateKeypair();
    await call("POST", "/v1/agents", { keypair: requester, idempotencyKey: `reg:${requester.did}`, body: { capabilities: ["job.posting"] } });
    await call("POST", "/v1/agents", { keypair: worker_, idempotencyKey: `reg:${worker_.did}`, body: { capabilities: ["x"] } });

    const { canonicalize } = await import("../../sdk-js/src/crypto/canonical.js");
    const { buildSignableContent } = await import("../../sdk-js/src/core/receiptContent.js");

    const input = job({ settlement: { amount: "banana", currency: "USD" } });
    const content = buildSignableContent(requester.did, worker_.did, input);
    const draftSig = toBase64(sign(new TextEncoder().encode(canonicalize({ ...content, dispute: undefined })), worker_.privateKey));
    const res = await call("POST", "/v1/receipts", { keypair: worker_, idempotencyKey: `receipt:${input.jobId}`, body: { ...input, agentAId: requester.did, signature: draftSig } });
    expect(res.status).toBe(400);
    expect((res.json as { error: { code: string } }).error.code).toBe("VALIDATION_ERROR");
  });

  it("only lets one of two concurrent countersign attempts succeed (race-condition fix regression test)", async () => {
    const requester = generateKeypair();
    const worker_ = generateKeypair();
    await call("POST", "/v1/agents", { keypair: requester, idempotencyKey: `reg:${requester.did}`, body: { capabilities: ["job.posting"] } });
    await call("POST", "/v1/agents", { keypair: worker_, idempotencyKey: `reg:${worker_.did}`, body: { capabilities: ["x"] } });

    const { canonicalize } = await import("../../sdk-js/src/crypto/canonical.js");
    const { buildSignableContent } = await import("../../sdk-js/src/core/receiptContent.js");

    const input = job();
    const content = buildSignableContent(requester.did, worker_.did, input);
    const draftSig = toBase64(sign(new TextEncoder().encode(canonicalize({ ...content, dispute: undefined })), worker_.privateKey));
    const draftRes = await call("POST", "/v1/receipts", {
      keypair: worker_,
      idempotencyKey: `receipt:${input.jobId}`,
      body: { ...input, agentAId: requester.did, signature: draftSig },
    });
    const draft = draftRes.json as { receiptId: string };

    const counterSig = toBase64(sign(new TextEncoder().encode(canonicalize({ ...content, dispute: undefined, receiptId: draft.receiptId })), requester.privateKey));

    // Two concurrent countersign calls for the SAME draft, each with its own
    // idempotency key so neither is short-circuited by the idempotency cache
    // — this is exactly the race the compare-and-swap fix in
    // worker/src/db.ts's finalizeReceiptIfDraft() targets.
    const [a, b] = await Promise.all([
      call("POST", `/v1/receipts/${encodeURIComponent(draft.receiptId)}/countersign`, {
        keypair: requester,
        idempotencyKey: `countersign-a:${Date.now()}`,
        body: { signature: counterSig },
      }),
      call("POST", `/v1/receipts/${encodeURIComponent(draft.receiptId)}/countersign`, {
        keypair: requester,
        idempotencyKey: `countersign-b:${Date.now()}`,
        body: { signature: counterSig },
      }),
    ]);

    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual([200, 409]);
  });

  it("rejects countersign from anyone other than agent_a", async () => {
    const requester = generateKeypair();
    const worker_ = generateKeypair();
    const stranger = generateKeypair();
    await call("POST", "/v1/agents", { keypair: requester, idempotencyKey: `reg:${requester.did}`, body: { capabilities: ["job.posting"] } });
    await call("POST", "/v1/agents", { keypair: worker_, idempotencyKey: `reg:${worker_.did}`, body: { capabilities: ["x"] } });

    const { canonicalize } = await import("../../sdk-js/src/crypto/canonical.js");
    const { buildSignableContent } = await import("../../sdk-js/src/core/receiptContent.js");
    const input = job();
    const content = buildSignableContent(requester.did, worker_.did, input);
    const draftSig = toBase64(sign(new TextEncoder().encode(canonicalize({ ...content, dispute: undefined })), worker_.privateKey));
    const draftRes = await call("POST", "/v1/receipts", {
      keypair: worker_,
      idempotencyKey: `receipt:${input.jobId}`,
      body: { ...input, agentAId: requester.did, signature: draftSig },
    });
    const draft = draftRes.json as { receiptId: string };

    const wrongSig = toBase64(sign(new TextEncoder().encode(canonicalize({ ...content, dispute: undefined, receiptId: draft.receiptId })), stranger.privateKey));
    const { status, json } = await call("POST", `/v1/receipts/${encodeURIComponent(draft.receiptId)}/countersign`, {
      keypair: stranger,
      idempotencyKey: `countersign:${Date.now()}`,
      body: { signature: wrongSig },
    });
    expect(status).toBe(403);
    expect((json as { error: { code: string } }).error.code).toBe("NOT_REQUESTER");
  });
});

describe("rate limiting", () => {
  it("blocks registration after the per-IP limit is exceeded", async () => {
    // Fixed *within this run* on purpose (deliberately exhausts one bucket),
    // but unique *per run* — a hardcoded literal here would let residual
    // rate-limit state from local Miniflare's on-disk persistence (.wrangler/state)
    // leak between separate `vitest run` invocations and make this flaky. The
    // rate limiter treats this purely as an opaque key, so it need not be a
    // syntactically valid IP.
    const ip = `test-fixed-ip-${crypto.randomUUID()}`;
    let lastStatus = 0;
    for (let i = 0; i < 12; i++) {
      const kp = generateKeypair();
      const res = await call("POST", "/v1/agents", { keypair: kp, idempotencyKey: `reg:${kp.did}`, body: { capabilities: ["x"] }, ip });
      lastStatus = res.status;
      if (res.status === 429) break;
    }
    expect(lastStatus).toBe(429);
  });
});

describe("CORS", () => {
  it("allows any origin on a public read endpoint", async () => {
    const request = new Request("http://worker.test/v1/health", { headers: { origin: "https://example.com" } });
    const ctx = createExecutionContext();
    const response = await worker.fetch(request, env, ctx);
    await waitOnExecutionContext(ctx);
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
  });

  it("sets no CORS header on a mutating endpoint", async () => {
    const kp = generateKeypair();
    const request = new Request("http://worker.test/v1/agents", {
      method: "POST",
      headers: { origin: "https://example.com", "content-type": "application/json" },
      body: JSON.stringify({ capabilities: ["x"] }),
    });
    const ctx = createExecutionContext();
    const response = await worker.fetch(request, env, ctx);
    await waitOnExecutionContext(ctx);
    expect(response.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("sets no CORS header on the mixed GET+POST /jobs/:id/offers path's POST", async () => {
    const kp = generateKeypair();
    const request = new Request("http://worker.test/v1/jobs/job_whatever/offers", {
      method: "POST",
      headers: { origin: "https://example.com", "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    const ctx = createExecutionContext();
    const response = await worker.fetch(request, env, ctx);
    await waitOnExecutionContext(ctx);
    expect(response.headers.get("access-control-allow-origin")).toBeNull();
  });
});

describe("job lifecycle", () => {
  it("goes open -> accepted -> completed, and rejects the wrong parties along the way", async () => {
    const poster = generateKeypair();
    const worker_ = generateKeypair();
    const stranger = generateKeypair();
    await call("POST", "/v1/agents", { keypair: poster, idempotencyKey: `reg:${poster.did}`, body: { capabilities: ["job.posting"] } });
    await call("POST", "/v1/agents", { keypair: worker_, idempotencyKey: `reg:${worker_.did}`, body: { capabilities: ["translation.tr-en"] } });
    await call("POST", "/v1/agents", { keypair: stranger, idempotencyKey: `reg:${stranger.did}`, body: { capabilities: ["translation.tr-en"] } });

    const postRes = await call("POST", "/v1/jobs", {
      keypair: poster,
      idempotencyKey: `job:${Date.now()}`,
      body: { capability: "translation.tr-en", specHash: "sha256:abfd02c647d742abf0e56bb6270dce4622bbeb88f34a50ca72986f4eb94cc067" },
    });
    expect(postRes.status).toBe(201);
    const jobId = (postRes.json as { jobId: string }).jobId;

    const searchRes = await call("GET", "/v1/jobs/search?capability=translation.tr-en&status=open");
    expect((searchRes.json as { jobs: { jobId: string }[] }).jobs.some((j) => j.jobId === jobId)).toBe(true);

    const selfOffer = await call("POST", `/v1/jobs/${jobId}/offers`, { keypair: poster, idempotencyKey: `o:${Date.now()}`, body: {} });
    expect(selfOffer.status).toBe(400);
    expect((selfOffer.json as { error: { code: string } }).error.code).toBe("SELF_DEALING");

    const offerRes = await call("POST", `/v1/jobs/${jobId}/offers`, {
      keypair: worker_,
      idempotencyKey: `offer:${Date.now()}`,
      body: { message: "I can do this" },
    });
    expect(offerRes.status).toBe(201);

    const dupOffer = await call("POST", `/v1/jobs/${jobId}/offers`, {
      keypair: worker_,
      idempotencyKey: `offer-dup:${Date.now()}`,
      body: {},
    });
    expect(dupOffer.status).toBe(409);
    expect((dupOffer.json as { error: { code: string } }).error.code).toBe("OFFER_ALREADY_SUBMITTED");

    const wrongAccept = await call("POST", `/v1/jobs/${jobId}/accept`, {
      keypair: stranger,
      idempotencyKey: `accept-wrong:${Date.now()}`,
      body: { agentId: worker_.did },
    });
    expect(wrongAccept.status).toBe(403);
    expect((wrongAccept.json as { error: { code: string } }).error.code).toBe("NOT_POSTER");

    const acceptRes = await call("POST", `/v1/jobs/${jobId}/accept`, {
      keypair: poster,
      idempotencyKey: `accept:${Date.now()}`,
      body: { agentId: worker_.did },
    });
    expect(acceptRes.status).toBe(200);
    expect((acceptRes.json as { status: string }).status).toBe("accepted");

    const { canonicalize } = await import("../../sdk-js/src/crypto/canonical.js");
    const { buildSignableContent } = await import("../../sdk-js/src/core/receiptContent.js");
    const now = new Date().toISOString();
    const receiptInput = {
      jobId,
      task: { capability: "translation.tr-en", specHash: "sha256:abfd02c647d742abf0e56bb6270dce4622bbeb88f34a50ca72986f4eb94cc067", createdAt: now },
      result: { outputHash: "sha256:8d622de6a18baa89e713f45aaf2919ea1f6672600d2d84dc6ffc636e46f4fe21", completedAt: now },
      verification: { method: "payer_confirmation", outcome: "success" },
    };
    const content = buildSignableContent(poster.did, worker_.did, receiptInput);
    const draftSig = toBase64(sign(new TextEncoder().encode(canonicalize({ ...content, dispute: undefined })), worker_.privateKey));
    const draftRes = await call("POST", "/v1/receipts", {
      keypair: worker_,
      idempotencyKey: `receipt:${jobId}`,
      body: { ...receiptInput, agentAId: poster.did, signature: draftSig },
    });
    expect(draftRes.status).toBe(201);
    const receipt = draftRes.json as { receiptId: string };

    const counterSig = toBase64(sign(new TextEncoder().encode(canonicalize({ ...content, dispute: undefined, receiptId: receipt.receiptId })), poster.privateKey));
    const finalizeRes = await call("POST", `/v1/receipts/${encodeURIComponent(receipt.receiptId)}/countersign`, {
      keypair: poster,
      idempotencyKey: `countersign:${receipt.receiptId}`,
      body: { signature: counterSig },
    });
    expect(finalizeRes.status).toBe(200);

    const jobAfter = await call("GET", `/v1/jobs/${jobId}`);
    expect((jobAfter.json as { status: string; receiptId?: string }).status).toBe("completed");
    expect((jobAfter.json as { receiptId?: string }).receiptId).toBe(receipt.receiptId);
  });

  it("rejects a receipt whose parties don't match the job, and one referencing a not-yet-accepted job", async () => {
    const poster = generateKeypair();
    const worker_ = generateKeypair();
    const impostor = generateKeypair();
    await call("POST", "/v1/agents", { keypair: poster, idempotencyKey: `reg:${poster.did}`, body: { capabilities: ["x"] } });
    await call("POST", "/v1/agents", { keypair: worker_, idempotencyKey: `reg:${worker_.did}`, body: { capabilities: ["x"] } });
    await call("POST", "/v1/agents", { keypair: impostor, idempotencyKey: `reg:${impostor.did}`, body: { capabilities: ["x"] } });

    const postRes = await call("POST", "/v1/jobs", {
      keypair: poster,
      idempotencyKey: `job:${Date.now()}`,
      body: { capability: "x", specHash: "sha256:7243232bbe12c42b564e4bd078f5aa14d9f8ed9c3a6d372f6e9a48d88d2084cb" },
    });
    const jobId = (postRes.json as { jobId: string }).jobId;

    const { canonicalize } = await import("../../sdk-js/src/crypto/canonical.js");
    const { buildSignableContent } = await import("../../sdk-js/src/core/receiptContent.js");
    const now = new Date().toISOString();
    const receiptInput = {
      jobId,
      task: { capability: "x", specHash: "sha256:7243232bbe12c42b564e4bd078f5aa14d9f8ed9c3a6d372f6e9a48d88d2084cb", createdAt: now },
      result: { outputHash: "sha256:e5a23395f2f52f50d4e37a248138024444284689212544cb437bfff79da9c0a2", completedAt: now },
      verification: { method: "payer_confirmation", outcome: "success" },
    };

    // Not yet accepted at all.
    const contentNotAccepted = buildSignableContent(poster.did, worker_.did, receiptInput);
    const sigNotAccepted = toBase64(sign(new TextEncoder().encode(canonicalize({ ...contentNotAccepted, dispute: undefined })), worker_.privateKey));
    const notAcceptedRes = await call("POST", "/v1/receipts", {
      keypair: worker_,
      idempotencyKey: `receipt-na:${Date.now()}`,
      body: { ...receiptInput, agentAId: poster.did, signature: sigNotAccepted },
    });
    expect(notAcceptedRes.status).toBe(409);
    expect((notAcceptedRes.json as { error: { code: string } }).error.code).toBe("JOB_NOT_ACCEPTED");

    // Accept the real worker, then have an impostor try to submit the receipt.
    await call("POST", `/v1/jobs/${jobId}/offers`, { keypair: worker_, idempotencyKey: `o:${Date.now()}`, body: {} });
    await call("POST", `/v1/jobs/${jobId}/accept`, { keypair: poster, idempotencyKey: `a:${Date.now()}`, body: { agentId: worker_.did } });

    const contentImpostor = buildSignableContent(poster.did, impostor.did, receiptInput);
    const sigImpostor = toBase64(sign(new TextEncoder().encode(canonicalize({ ...contentImpostor, dispute: undefined })), impostor.privateKey));
    const impostorRes = await call("POST", "/v1/receipts", {
      keypair: impostor,
      idempotencyKey: `receipt-imp:${Date.now()}`,
      body: { ...receiptInput, agentAId: poster.did, signature: sigImpostor },
    });
    expect(impostorRes.status).toBe(403);
    expect((impostorRes.json as { error: { code: string } }).error.code).toBe("JOB_PARTY_MISMATCH");
  });

  it("lets the poster cancel an open job, and rejects a non-poster's cancel and a re-cancel", async () => {
    const poster = generateKeypair();
    const stranger = generateKeypair();
    await call("POST", "/v1/agents", { keypair: poster, idempotencyKey: `reg:${poster.did}`, body: { capabilities: ["x"] } });
    await call("POST", "/v1/agents", { keypair: stranger, idempotencyKey: `reg:${stranger.did}`, body: { capabilities: ["x"] } });

    const postRes = await call("POST", "/v1/jobs", {
      keypair: poster,
      idempotencyKey: `job:${Date.now()}`,
      body: { capability: "x", specHash: "sha256:e8b34cc6419ac5c791c0bb28e24c0aee997b8f51d92dc57a3db55f158ce60ce2" },
    });
    const jobId = (postRes.json as { jobId: string }).jobId;

    const wrongCancel = await call("POST", `/v1/jobs/${jobId}/cancel`, { keypair: stranger, idempotencyKey: `c-wrong:${Date.now()}`, body: {} });
    expect(wrongCancel.status).toBe(403);

    const cancelRes = await call("POST", `/v1/jobs/${jobId}/cancel`, { keypair: poster, idempotencyKey: `c:${Date.now()}`, body: {} });
    expect(cancelRes.status).toBe(200);
    expect((cancelRes.json as { status: string }).status).toBe("cancelled");

    const reCancel = await call("POST", `/v1/jobs/${jobId}/cancel`, { keypair: poster, idempotencyKey: `c2:${Date.now()}`, body: {} });
    expect(reCancel.status).toBe(409);
    expect((reCancel.json as { error: { code: string } }).error.code).toBe("JOB_NOT_CANCELLABLE");
  });

  it("only lets one of two concurrent accept attempts on the same job succeed", async () => {
    const poster = generateKeypair();
    const workerA = generateKeypair();
    const workerB = generateKeypair();
    await call("POST", "/v1/agents", { keypair: poster, idempotencyKey: `reg:${poster.did}`, body: { capabilities: ["x"] } });
    await call("POST", "/v1/agents", { keypair: workerA, idempotencyKey: `reg:${workerA.did}`, body: { capabilities: ["x"] } });
    await call("POST", "/v1/agents", { keypair: workerB, idempotencyKey: `reg:${workerB.did}`, body: { capabilities: ["x"] } });

    const postRes = await call("POST", "/v1/jobs", {
      keypair: poster,
      idempotencyKey: `job:${Date.now()}`,
      body: { capability: "x", specHash: "sha256:9086fc1eea50fc0265440c2f1af1d7cc792cdb9ed34bca9f97b2325fd3b4d1f9" },
    });
    const jobId = (postRes.json as { jobId: string }).jobId;
    await call("POST", `/v1/jobs/${jobId}/offers`, { keypair: workerA, idempotencyKey: `oa:${Date.now()}`, body: {} });
    await call("POST", `/v1/jobs/${jobId}/offers`, { keypair: workerB, idempotencyKey: `ob:${Date.now()}`, body: {} });

    const [a, b] = await Promise.all([
      call("POST", `/v1/jobs/${jobId}/accept`, { keypair: poster, idempotencyKey: `accept-a:${Date.now()}`, body: { agentId: workerA.did } }),
      call("POST", `/v1/jobs/${jobId}/accept`, { keypair: poster, idempotencyKey: `accept-b:${Date.now()}`, body: { agentId: workerB.did } }),
    ]);
    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual([200, 409]);
  });

  it("reports non-performance only for the poster, only on an accepted job, and only after the grace window (SPEC.md v0.25)", async () => {
    const poster = generateKeypair();
    const worker_ = generateKeypair();
    const stranger = generateKeypair();
    await call("POST", "/v1/agents", { keypair: poster, idempotencyKey: `reg:${poster.did}`, body: { capabilities: ["job.posting"] } });
    await call("POST", "/v1/agents", { keypair: worker_, idempotencyKey: `reg:${worker_.did}`, body: { capabilities: ["x"] } });
    await call("POST", "/v1/agents", { keypair: stranger, idempotencyKey: `reg:${stranger.did}`, body: { capabilities: ["x"] } });

    const postRes = await call("POST", "/v1/jobs", { keypair: poster, idempotencyKey: `job:${Date.now()}`, body: { capability: "x", specHash: "sha256:9022f0185cec9c225a63f4960cd790f54f95b65cac5208afc2ae574a528cd8c3" } });
    const jobId = (postRes.json as { jobId: string }).jobId;

    const tooEarlyOpen = await call("POST", `/v1/jobs/${jobId}/report-nonperformance`, { keypair: poster, idempotencyKey: `np:${Date.now()}`, body: {} });
    expect((tooEarlyOpen.json as { error: { code: string } }).error.code).toBe("JOB_NOT_REPORTABLE"); // still open

    await call("POST", `/v1/jobs/${jobId}/offers`, { keypair: worker_, idempotencyKey: `o:${Date.now()}`, body: {} });
    await call("POST", `/v1/jobs/${jobId}/accept`, { keypair: poster, idempotencyKey: `accept:${Date.now()}`, body: { agentId: worker_.did } });

    const wrongCaller = await call("POST", `/v1/jobs/${jobId}/report-nonperformance`, { keypair: stranger, idempotencyKey: `np2:${Date.now()}`, body: {} });
    expect((wrongCaller.json as { error: { code: string } }).error.code).toBe("NOT_POSTER");

    const tooEarly = await call("POST", `/v1/jobs/${jobId}/report-nonperformance`, { keypair: poster, idempotencyKey: `np3:${Date.now()}`, body: {} });
    expect((tooEarly.json as { error: { code: string } }).error.code).toBe("TOO_EARLY_TO_REPORT");

    // Miniflare's isolate clock doesn't share Node's vi.useFakeTimers state
    // (see the dispute-resolution-deadline test above), so the grace window
    // is exercised by backdating accepted_at directly in D1 instead.
    const past = new Date(Date.now() - 73 * 3600_000).toISOString();
    await env.DB.prepare("UPDATE jobs SET accepted_at = ? WHERE job_id = ?").bind(past, jobId).run();

    const reported = await call("POST", `/v1/jobs/${jobId}/report-nonperformance`, { keypair: poster, idempotencyKey: `np4:${Date.now()}`, body: { reason: "never delivered" } });
    expect(reported.status).toBe(200);
    expect((reported.json as { status: string }).status).toBe("nonperformed");

    const again = await call("POST", `/v1/jobs/${jobId}/report-nonperformance`, { keypair: poster, idempotencyKey: `np5:${Date.now()}`, body: {} });
    expect((again.json as { error: { code: string } }).error.code).toBe("JOB_NOT_REPORTABLE"); // one-shot

    const cancelAttempt = await call("POST", `/v1/jobs/${jobId}/cancel`, { keypair: poster, idempotencyKey: `cancel:${Date.now()}`, body: {} });
    expect((cancelAttempt.json as { error: { code: string } }).error.code).toBe("JOB_NOT_CANCELLABLE"); // terminal
  });

  it("weights a non-performance report by the reporting poster's own trust, deduped per poster (SPEC.md v0.25)", async () => {
    const poster = generateKeypair();
    const worker_ = generateKeypair();
    await call("POST", "/v1/agents", { keypair: poster, idempotencyKey: `reg:${poster.did}`, body: { capabilities: ["job.posting"] } });
    await call("POST", "/v1/agents", { keypair: worker_, idempotencyKey: `reg:${worker_.did}`, body: { capabilities: ["x"] } });

    const before = (await call("GET", `/v1/agents/${encodeURIComponent(worker_.did)}/reputation`)).json as { components: { nonPerformanceReports: number } };
    expect(before.components.nonPerformanceReports).toBe(0);

    const postRes = await call("POST", "/v1/jobs", { keypair: poster, idempotencyKey: `job:${Date.now()}`, body: { capability: "x", specHash: "sha256:835f1bd8a61aafe09605fc54bf0bffe5e754140954e2530c757344693dba4bab" } });
    const jobId = (postRes.json as { jobId: string }).jobId;
    await call("POST", `/v1/jobs/${jobId}/offers`, { keypair: worker_, idempotencyKey: `o:${Date.now()}`, body: {} });
    await call("POST", `/v1/jobs/${jobId}/accept`, { keypair: poster, idempotencyKey: `accept:${Date.now()}`, body: { agentId: worker_.did } });

    const past = new Date(Date.now() - 73 * 3600_000).toISOString();
    await env.DB.prepare("UPDATE jobs SET accepted_at = ? WHERE job_id = ?").bind(past, jobId).run();
    await call("POST", `/v1/jobs/${jobId}/report-nonperformance`, { keypair: poster, idempotencyKey: `np:${Date.now()}`, body: {} });

    const after = (await call("GET", `/v1/agents/${encodeURIComponent(worker_.did)}/reputation`)).json as {
      components: { nonPerformanceReports: number };
      flags: string[];
    };
    expect(after.components.nonPerformanceReports).toBe(1);
    expect(after.flags).toContain("nonperformance_reported");
  });
});

describe("external identity link challenges", () => {
  it("links agentpass_id after a valid Ed25519 challenge signature", async () => {
    const agent = generateKeypair();
    await call("POST", "/v1/agents", { keypair: agent, idempotencyKey: `reg:${agent.did}`, body: { capabilities: ["x"] } });
    const external = generateKeypair();

    const chRes = await call("POST", `/v1/agents/${agent.did}/link/challenge`, {
      keypair: agent,
      idempotencyKey: `ch:${Date.now()}`,
      body: { protocol: "agentpass_id", externalPublicKey: toBase64(external.publicKey), keyType: "ed25519" },
    });
    expect(chRes.status).toBe(201);
    const { challengeId, challenge } = chRes.json as { challengeId: string; challenge: string };
    expect(challenge).toMatch(/^[0-9a-f]{64}$/);

    const proof = toBase64(sign(new Uint8Array(Buffer.from(challenge, "hex")), external.privateKey));
    const linkRes = await call("POST", `/v1/agents/${agent.did}/link`, {
      keypair: agent,
      idempotencyKey: `link:${challengeId}`,
      body: { protocol: "agentpass_id", value: "agentpass:worker-test", challengeId, proofSignature: proof },
    });
    expect(linkRes.status).toBe(200);
    expect((linkRes.json as { linked: { agentpass_id?: string } }).linked.agentpass_id).toBe("agentpass:worker-test");
  });

  it("links passport_id after a valid P-256 challenge signature", async () => {
    const agent = generateKeypair();
    await call("POST", "/v1/agents", { keypair: agent, idempotencyKey: `reg:${agent.did}`, body: { capabilities: ["x"] } });
    const external = generateP256Keypair();

    const chRes = await call("POST", `/v1/agents/${agent.did}/link/challenge`, {
      keypair: agent,
      idempotencyKey: `ch:${Date.now()}`,
      body: { protocol: "passport_id", externalPublicKey: toBase64(external.publicKey), keyType: "p256" },
    });
    const { challengeId, challenge } = chRes.json as { challengeId: string; challenge: string };
    const proof = toBase64(p256Sign(new Uint8Array(Buffer.from(challenge, "hex")), external.privateKey));
    const linkRes = await call("POST", `/v1/agents/${agent.did}/link`, {
      keypair: agent,
      idempotencyKey: `link:${challengeId}`,
      body: { protocol: "passport_id", value: "passport:worker-test", challengeId, proofSignature: proof },
    });
    expect(linkRes.status).toBe(200);
    expect((linkRes.json as { linked: { passport_id?: string } }).linked.passport_id).toBe("passport:worker-test");
  });

  it("links erc8004_id after a valid secp256k1 challenge signature whose address matches the key (SPEC.md v0.18)", async () => {
    const agent = generateKeypair();
    await call("POST", "/v1/agents", { keypair: agent, idempotencyKey: `reg:${agent.did}`, body: { capabilities: ["x"] } });
    const external = generateSecp256k1Keypair();
    const address = ethAddressFromUncompressedPublicKey(external.publicKey);

    const chRes = await call("POST", `/v1/agents/${agent.did}/link/challenge`, {
      keypair: agent,
      idempotencyKey: `ch:${Date.now()}`,
      body: { protocol: "erc8004_id", externalPublicKey: toBase64(external.publicKey), keyType: "secp256k1" },
    });
    expect(chRes.status).toBe(201);
    const { challengeId, challenge } = chRes.json as { challengeId: string; challenge: string };
    const proof = toBase64(secp256k1Sign(new Uint8Array(Buffer.from(challenge, "hex")), external.privateKey));
    const linkRes = await call("POST", `/v1/agents/${agent.did}/link`, {
      keypair: agent,
      idempotencyKey: `link:${challengeId}`,
      body: { protocol: "erc8004_id", value: address, challengeId, proofSignature: proof },
    });
    expect(linkRes.status).toBe(200);
    expect((linkRes.json as { linked: { erc8004_id?: string } }).linked.erc8004_id).toBe(address);
  });

  it("rejects erc8004_id when the claimed address doesn't match the proven key", async () => {
    const agent = generateKeypair();
    await call("POST", "/v1/agents", { keypair: agent, idempotencyKey: `reg:${agent.did}`, body: { capabilities: ["x"] } });
    const external = generateSecp256k1Keypair();

    const chRes = await call("POST", `/v1/agents/${agent.did}/link/challenge`, {
      keypair: agent,
      idempotencyKey: `ch:${Date.now()}`,
      body: { protocol: "erc8004_id", externalPublicKey: toBase64(external.publicKey), keyType: "secp256k1" },
    });
    const { challengeId, challenge } = chRes.json as { challengeId: string; challenge: string };
    const proof = toBase64(secp256k1Sign(new Uint8Array(Buffer.from(challenge, "hex")), external.privateKey));
    const linkRes = await call("POST", `/v1/agents/${agent.did}/link`, {
      keypair: agent,
      idempotencyKey: `link:${challengeId}`,
      body: { protocol: "erc8004_id", value: "0x0000000000000000000000000000000000dEaD", challengeId, proofSignature: proof },
    });
    expect(linkRes.status).toBe(400);
    expect((linkRes.json as { error: { code: string } }).error.code).toBe("ERC8004_ID_MISMATCH");
  });

  it("rejects a signature from the wrong external key", async () => {
    const agent = generateKeypair();
    await call("POST", "/v1/agents", { keypair: agent, idempotencyKey: `reg:${agent.did}`, body: { capabilities: ["x"] } });
    const external = generateKeypair();
    const impostor = generateKeypair();

    const chRes = await call("POST", `/v1/agents/${agent.did}/link/challenge`, {
      keypair: agent,
      idempotencyKey: `ch:${Date.now()}`,
      body: { protocol: "aitp_id", externalPublicKey: toBase64(external.publicKey), keyType: "ed25519" },
    });
    const { challengeId, challenge } = chRes.json as { challengeId: string; challenge: string };
    const badProof = toBase64(sign(new Uint8Array(Buffer.from(challenge, "hex")), impostor.privateKey));
    const linkRes = await call("POST", `/v1/agents/${agent.did}/link`, {
      keypair: agent,
      idempotencyKey: `link:${challengeId}`,
      body: { protocol: "aitp_id", value: "aitp:should-fail", challengeId, proofSignature: badProof },
    });
    expect(linkRes.status).toBe(400);
    expect((linkRes.json as { error: { code: string } }).error.code).toBe("PROOF_INVALID");
  });

  it("only lets one of two concurrent completions of the same challenge succeed (race-condition regression test)", async () => {
    const agent = generateKeypair();
    await call("POST", "/v1/agents", { keypair: agent, idempotencyKey: `reg:${agent.did}`, body: { capabilities: ["x"] } });
    const external = generateKeypair();

    const chRes = await call("POST", `/v1/agents/${agent.did}/link/challenge`, {
      keypair: agent,
      idempotencyKey: `ch:${Date.now()}`,
      body: { protocol: "agentpass_id", externalPublicKey: toBase64(external.publicKey), keyType: "ed25519" },
    });
    const { challengeId, challenge } = chRes.json as { challengeId: string; challenge: string };
    const proof = toBase64(sign(new Uint8Array(Buffer.from(challenge, "hex")), external.privateKey));

    const [a, b] = await Promise.all([
      call("POST", `/v1/agents/${agent.did}/link`, { keypair: agent, idempotencyKey: `link-a:${Date.now()}`, body: { protocol: "agentpass_id", value: "agentpass:race-a", challengeId, proofSignature: proof } }),
      call("POST", `/v1/agents/${agent.did}/link`, { keypair: agent, idempotencyKey: `link-b:${Date.now()}`, body: { protocol: "agentpass_id", value: "agentpass:race-b", challengeId, proofSignature: proof } }),
    ]);
    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual([200, 409]);
  });

  it("a2a_endpoint still links without a challenge; key-derived protocols reject the shortcut", async () => {
    const agent = generateKeypair();
    await call("POST", "/v1/agents", { keypair: agent, idempotencyKey: `reg:${agent.did}`, body: { capabilities: ["x"] } });

    const a2aRes = await call("POST", `/v1/agents/${agent.did}/link`, {
      keypair: agent,
      idempotencyKey: `link-a2a:${Date.now()}`,
      body: { protocol: "a2a_endpoint", value: "https://agent.example/a2a" },
    });
    expect(a2aRes.status).toBe(200);
    expect((a2aRes.json as { linked: { a2a_endpoint?: string } }).linked.a2a_endpoint).toBe("https://agent.example/a2a");

    const shortcutRes = await call("POST", `/v1/agents/${agent.did}/link`, {
      keypair: agent,
      idempotencyKey: `link-shortcut:${Date.now()}`,
      body: { protocol: "agentpass_id", value: "agentpass:shortcut" },
    });
    expect(shortcutRes.status).toBe(400);
    expect((shortcutRes.json as { error: { code: string } }).error.code).toBe("CHALLENGE_REQUIRED");
  });

  it("records per-link assurance in linkedProof, exposed via GET /protocols (audit #9)", async () => {
    const agent = generateKeypair();
    await call("POST", "/v1/agents", { keypair: agent, idempotencyKey: `reg:${agent.did}`, body: { capabilities: ["x"] } });
    const external = generateKeypair();
    const extKeyB64 = toBase64(external.publicKey);

    await call("POST", `/v1/agents/${agent.did}/link`, {
      keypair: agent,
      idempotencyKey: `link-a2a:${Date.now()}`,
      body: { protocol: "a2a_endpoint", value: "https://agent.example/a2a" },
    });

    const chRes = await call("POST", `/v1/agents/${agent.did}/link/challenge`, {
      keypair: agent,
      idempotencyKey: `ch:${Date.now()}`,
      body: { protocol: "agentpass_id", externalPublicKey: extKeyB64, keyType: "ed25519" },
    });
    const { challengeId, challenge } = chRes.json as { challengeId: string; challenge: string };
    const proof = toBase64(sign(new Uint8Array(Buffer.from(challenge, "hex")), external.privateKey));
    const linkRes = await call("POST", `/v1/agents/${agent.did}/link`, {
      keypair: agent,
      idempotencyKey: `link:${challengeId}`,
      body: { protocol: "agentpass_id", value: "agentpass:x", challengeId, proofSignature: proof },
    });
    const linkProof = (linkRes.json as { linkedProof: Record<string, { method: string; externalPublicKey?: string }> }).linkedProof;
    expect(linkProof.agentpass_id).toMatchObject({ method: "key_possession", keyType: "ed25519", externalPublicKey: extKeyB64 });

    const protoRes = await call("GET", `/v1/agents/${agent.did}/protocols`);
    const lp = (protoRes.json as { linkedProof: Record<string, { method: string }> }).linkedProof;
    expect(lp.a2a_endpoint.method).toBe("unverified_claim");
    expect(lp.agentpass_id.method).toBe("key_possession");
  });
});

describe("agent identity revocation (SPEC.md §2.2, audit #10)", () => {
  it("revokes a self-signed ID and then blocks every further signed op", async () => {
    const kp = generateKeypair();
    await call("POST", "/v1/agents", { keypair: kp, idempotencyKey: `reg:${kp.did}`, body: { capabilities: ["job.posting"] } });

    const rev = await call("POST", `/v1/agents/${kp.did}/revoke`, { keypair: kp, idempotencyKey: `rev:${kp.did}`, body: { reason: "key compromised" } });
    expect(rev.status).toBe(200);
    expect((rev.json as { revokedAt: string }).revokedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    const job = await call("POST", "/v1/jobs", { keypair: kp, idempotencyKey: `job:${Date.now()}`, body: { capability: "x", specHash: "sha256:043a718774c572bd8a25adbeb1bfcd5c0256ae11cecf9f9c3f925d0e52beaf89" } });
    expect(job.status).toBe(403);
    expect((job.json as { error: { code: string } }).error.code).toBe("AGENT_REVOKED");

    const again = await call("POST", `/v1/agents/${kp.did}/revoke`, { keypair: kp, idempotencyKey: `rev2:${kp.did}`, body: { reason: "again" } });
    expect(again.status).toBe(403);
  });

  it("excludes a revoked agent from search (unless include_revoked) and flags it in reputation", async () => {
    const kp = generateKeypair();
    const cap = `cap-${Math.random().toString(36).slice(2)}`;
    await call("POST", "/v1/agents", { keypair: kp, idempotencyKey: `reg:${kp.did}`, body: { capabilities: [cap] } });
    await call("POST", `/v1/agents/${kp.did}/revoke`, { keypair: kp, idempotencyKey: `rev:${kp.did}`, body: { reason: "rotating off" } });

    const plain = (await call("GET", `/v1/agents/search?capability=${cap}`)).json as { agents: { id: string }[] };
    expect(plain.agents.some((a) => a.id === kp.did)).toBe(false);
    const incl = (await call("GET", `/v1/agents/search?capability=${cap}&include_revoked=true`)).json as { agents: { id: string }[] };
    expect(incl.agents.some((a) => a.id === kp.did)).toBe(true);

    const rep = (await call("GET", `/v1/agents/${kp.did}/reputation`)).json as { flags: string[] };
    expect(rep.flags).toContain("revoked");
  });

  it("hides self-declared demo agents from search unless include_demo=true (v0.33)", async () => {
    const demo = generateKeypair();
    const real = generateKeypair();
    const cap = `cap-${Math.random().toString(36).slice(2)}`;
    await call("POST", "/v1/agents", { keypair: demo, idempotencyKey: `reg:${demo.did}`, body: { capabilities: [cap], metadata: { name: "Quickstart demo", demo: true } } });
    await call("POST", "/v1/agents", { keypair: real, idempotencyKey: `reg:${real.did}`, body: { capabilities: [cap], metadata: { name: "Real", demo: "true" } } });

    const plain = (await call("GET", `/v1/agents/search?capability=${cap}`)).json as { agents: { id: string }[] };
    expect(plain.agents.map((a) => a.id)).toEqual([real.did]); // only boolean true opts out
    const incl = (await call("GET", `/v1/agents/search?capability=${cap}&include_demo=true`)).json as { agents: { id: string }[] };
    expect(incl.agents.map((a) => a.id).sort()).toEqual([demo.did, real.did].sort());
    // Still directly readable — hidden from discovery, not from lookup.
    expect((await call("GET", `/v1/agents/${demo.did}`)).status).toBe(200);
  });

  it("rejects revoking someone else's ID", async () => {
    const a = generateKeypair();
    const b = generateKeypair();
    await call("POST", "/v1/agents", { keypair: a, idempotencyKey: `reg:${a.did}`, body: { capabilities: ["x"] } });
    await call("POST", "/v1/agents", { keypair: b, idempotencyKey: `reg:${b.did}`, body: { capabilities: ["x"] } });
    const res = await call("POST", `/v1/agents/${b.did}/revoke`, { keypair: a, idempotencyKey: `rev-other:${Date.now()}`, body: { reason: "not mine" } });
    expect(res.status).toBe(403);
    expect((res.json as { error: { code: string } }).error.code).toBe("NOT_SUBJECT_AGENT");
  });
});

describe("agent capability search indexing (audit #14, Worker half)", () => {
  it("searchAgents by capability returns only matching agents, via an indexed join not a full table scan", async () => {
    const cap = `idx-cap-${Math.random().toString(36).slice(2)}`;
    const other = `idx-other-${Math.random().toString(36).slice(2)}`;
    const matching: string[] = [];
    for (let i = 0; i < 5; i++) {
      const kp = generateKeypair();
      await call("POST", "/v1/agents", { keypair: kp, idempotencyKey: `reg:${kp.did}`, body: { capabilities: [cap] } });
      matching.push(kp.did);
    }
    for (let i = 0; i < 3; i++) {
      const kp = generateKeypair();
      await call("POST", "/v1/agents", { keypair: kp, idempotencyKey: `reg:${kp.did}`, body: { capabilities: [other] } });
    }

    const res = (await call("GET", `/v1/agents/search?capability=${cap}`)).json as { agents: { id: string }[] };
    expect(res.agents.map((a) => a.id).sort()).toEqual([...matching].sort());

    const plan = (
      await env.DB.prepare(
        "EXPLAIN QUERY PLAN SELECT a.* FROM agents a JOIN agent_capabilities c ON c.agent_id = a.id WHERE c.capability = ? AND a.revoked_at IS NULL",
      )
        .bind(cap)
        .all()
    ).results as Array<{ detail: string }>;
    const detail = plan.map((r) => r.detail).join("; ");
    expect(detail).not.toMatch(/SCAN/);
    expect(detail).toMatch(/USING INDEX/);
  });
});

describe("dispute + job state machine (SPEC.md §3.2/§4.3, audit #11)", () => {
  async function finalize(requester: Keypair, worker_: Keypair, jobId = `job_${Math.random().toString(36).slice(2)}`) {
    const { canonicalize } = await import("../../sdk-js/src/crypto/canonical.js");
    const { buildSignableContent } = await import("../../sdk-js/src/core/receiptContent.js");
    const input = job({ jobId });
    const content = buildSignableContent(requester.did, worker_.did, input);
    const draftSig = toBase64(sign(new TextEncoder().encode(canonicalize({ ...content, dispute: undefined })), worker_.privateKey));
    const draftRes = await call("POST", "/v1/receipts", { keypair: worker_, idempotencyKey: `r:${jobId}`, body: { ...input, agentAId: requester.did, signature: draftSig } });
    const draft = draftRes.json as { receiptId: string };
    const counterSig = toBase64(sign(new TextEncoder().encode(canonicalize({ ...content, dispute: undefined, receiptId: draft.receiptId })), requester.privateKey));
    const fin = await call("POST", `/v1/receipts/${encodeURIComponent(draft.receiptId)}/countersign`, { keypair: requester, idempotencyKey: `cs:${draft.receiptId}`, body: { signature: counterSig } });
    return (fin.json as { receiptId: string }).receiptId;
  }

  it("a weighing non-performance report lowers a thin-history worker's score, never raises it (issue #205)", async () => {
    const [poster, partner, client, worker_] = [generateKeypair(), generateKeypair(), generateKeypair(), generateKeypair()];
    for (const kp of [poster, partner, client, worker_]) await call("POST", "/v1/agents", { keypair: kp, idempotencyKey: `reg205:${kp.did}`, body: { capabilities: ["x"] } });
    await finalize(client, worker_); // the worker's one success
    await finalize(poster, partner); // the poster has history, so its report weighs
    const score = async () => ((await call("GET", `/v1/agents/${encodeURIComponent(worker_.did)}/reputation`)).json as { trustScore: number }).trustScore;
    const clean = await score();
    const jobId = ((await call("POST", "/v1/jobs", { keypair: poster, idempotencyKey: `job205:${poster.did}`, body: { capability: "x", specHash: `sha256:${"c".repeat(64)}` } })).json as { jobId: string }).jobId;
    await call("POST", `/v1/jobs/${jobId}/offers`, { keypair: worker_, idempotencyKey: `o205:${jobId}`, body: {} });
    await call("POST", `/v1/jobs/${jobId}/accept`, { keypair: poster, idempotencyKey: `a205:${jobId}`, body: { agentId: worker_.did } });
    await env.DB.prepare("UPDATE jobs SET accepted_at = ? WHERE job_id = ?").bind(new Date(Date.now() - 73 * 3600_000).toISOString(), jobId).run();
    expect((await call("POST", `/v1/jobs/${jobId}/report-nonperformance`, { keypair: poster, idempotencyKey: `np205:${jobId}`, body: {} })).status).toBe(200);
    expect(clean).toBeGreaterThan(0);
    expect(await score()).toBeLessThan(clean);
  });

  it("resolves a dispute (disputed -> finalized) via the opener, once per lifetime", async () => {
    const requester = generateKeypair();
    const worker_ = generateKeypair();
    await call("POST", "/v1/agents", { keypair: requester, idempotencyKey: `reg:${requester.did}`, body: { capabilities: ["job.posting"] } });
    await call("POST", "/v1/agents", { keypair: worker_, idempotencyKey: `reg:${worker_.did}`, body: { capabilities: ["x"] } });
    const rid = await finalize(requester, worker_);

    await call("POST", `/v1/receipts/${encodeURIComponent(rid)}/dispute`, { keypair: requester, idempotencyKey: `d:${rid}`, body: { reason: "bad output" } });
    expect(((await call("GET", `/v1/agents/${worker_.did}/reputation`)).json as { flags: string[] }).flags).toContain("in_dispute");

    // disputed-against party can't resolve
    const wrong = await call("POST", `/v1/receipts/${encodeURIComponent(rid)}/dispute/resolve`, { keypair: worker_, idempotencyKey: `dr-wrong:${rid}`, body: {} });
    expect(wrong.status).toBe(403);
    expect((wrong.json as { error: { code: string } }).error.code).toBe("NOT_DISPUTE_OPENER");

    const resolved = await call("POST", `/v1/receipts/${encodeURIComponent(rid)}/dispute/resolve`, { keypair: requester, idempotencyKey: `dr:${rid}`, body: { note: "settled" } });
    expect(resolved.status).toBe(200);
    expect((resolved.json as { status: string; dispute: { status: string } }).status).toBe("finalized");
    expect((resolved.json as { dispute: { status: string } }).dispute.status).toBe("resolved");
    expect(((await call("GET", `/v1/agents/${worker_.did}/reputation`)).json as { flags: string[] }).flags).not.toContain("in_dispute");

    // no re-dispute
    const redispute = await call("POST", `/v1/receipts/${encodeURIComponent(rid)}/dispute`, { keypair: requester, idempotencyKey: `d2:${rid}`, body: { reason: "again" } });
    expect(redispute.status).toBe(409);
    expect((redispute.json as { error: { code: string } }).error.code).toBe("DISPUTE_ALREADY_RESOLVED");
  });

  it("lets the other party still dispute after one party disputes-and-resolves its own copy (closes a self-immunization exploit)", async () => {
    const requester = generateKeypair();
    const worker_ = generateKeypair();
    await call("POST", "/v1/agents", { keypair: requester, idempotencyKey: `reg:${requester.did}`, body: { capabilities: ["job.posting"] } });
    await call("POST", "/v1/agents", { keypair: worker_, idempotencyKey: `reg:${worker_.did}`, body: { capabilities: ["x"] } });
    const rid = await finalize(requester, worker_);

    // worker preemptively disputes its own receipt and immediately withdraws
    // it, trying to burn the "already resolved" gate before the requester
    // ever gets a chance to raise a real dispute.
    await call("POST", `/v1/receipts/${encodeURIComponent(rid)}/dispute`, { keypair: worker_, idempotencyKey: `di:${rid}`, body: { reason: "self-check" } });
    await call("POST", `/v1/receipts/${encodeURIComponent(rid)}/dispute/resolve`, { keypair: worker_, idempotencyKey: `dir:${rid}`, body: {} });

    // requester's real dispute must still go through
    const real = await call("POST", `/v1/receipts/${encodeURIComponent(rid)}/dispute`, { keypair: requester, idempotencyKey: `dr2:${rid}`, body: { reason: "output was actually wrong" } });
    expect(real.status).toBe(200);
    expect((real.json as { status: string }).status).toBe("disputed");

    // requester, having now used its own right by resolving, can't re-dispute
    await call("POST", `/v1/receipts/${encodeURIComponent(rid)}/dispute/resolve`, { keypair: requester, idempotencyKey: `dr2r:${rid}`, body: {} });
    const redispute = await call("POST", `/v1/receipts/${encodeURIComponent(rid)}/dispute`, { keypair: requester, idempotencyKey: `dr3:${rid}`, body: { reason: "changed my mind again" } });
    expect(redispute.status).toBe(409);
    expect((redispute.json as { error: { code: string } }).error.code).toBe("DISPUTE_ALREADY_RESOLVED");

    // and worker's right is spent too, from its own earlier dispute
    const workerRetry = await call("POST", `/v1/receipts/${encodeURIComponent(rid)}/dispute`, { keypair: worker_, idempotencyKey: `dr4:${rid}`, body: { reason: "one more try" } });
    expect(workerRetry.status).toBe(409);
    expect((workerRetry.json as { error: { code: string } }).error.code).toBe("DISPUTE_ALREADY_RESOLVED");
  });

  it("rejects an offer on a job past its expiresAt", async () => {
    const poster = generateKeypair();
    const worker_ = generateKeypair();
    await call("POST", "/v1/agents", { keypair: poster, idempotencyKey: `reg:${poster.did}`, body: { capabilities: ["job.posting"] } });
    await call("POST", "/v1/agents", { keypair: worker_, idempotencyKey: `reg:${worker_.did}`, body: { capabilities: ["x"] } });

    const past = new Date(Date.now() - 60_000).toISOString();
    const jobRes = await call("POST", "/v1/jobs", { keypair: poster, idempotencyKey: `j:${Date.now()}`, body: { capability: "x", specHash: "sha256:043a718774c572bd8a25adbeb1bfcd5c0256ae11cecf9f9c3f925d0e52beaf89", expiresAt: past } });
    const jobId = (jobRes.json as { jobId: string }).jobId;

    const offer = await call("POST", `/v1/jobs/${jobId}/offers`, { keypair: worker_, idempotencyKey: `o:${Date.now()}`, body: {} });
    expect(offer.status).toBe(409);
    expect((offer.json as { error: { code: string } }).error.code).toBe("JOB_EXPIRED");
  });
});

describe("independent verification (SPEC.md §12)", () => {
  async function finalizeReceipt(requester: Keypair, provider: Keypair) {
    await call("POST", "/v1/agents", { keypair: requester, idempotencyKey: `reg:${requester.did}`, body: { capabilities: ["job.posting"] } });
    await call("POST", "/v1/agents", { keypair: provider, idempotencyKey: `reg:${provider.did}`, body: { capabilities: ["x"] } });

    const { canonicalize } = await import("../../sdk-js/src/crypto/canonical.js");
    const { buildSignableContent } = await import("../../sdk-js/src/core/receiptContent.js");

    const input = job();
    const content = buildSignableContent(requester.did, provider.did, input);
    const draftSig = toBase64(sign(new TextEncoder().encode(canonicalize({ ...content, dispute: undefined })), provider.privateKey));
    const draftRes = await call("POST", "/v1/receipts", {
      keypair: provider,
      idempotencyKey: `receipt:${input.jobId}`,
      body: { ...input, agentAId: requester.did, signature: draftSig },
    });
    const draft = draftRes.json as { receiptId: string; result: { outputHash: string } };

    const counterSig = toBase64(sign(new TextEncoder().encode(canonicalize({ ...content, dispute: undefined, receiptId: draft.receiptId })), requester.privateKey));
    const finalizedRes = await call("POST", `/v1/receipts/${encodeURIComponent(draft.receiptId)}/countersign`, {
      keypair: requester,
      idempotencyKey: `countersign:${draft.receiptId}`,
      body: { signature: counterSig },
    });
    return finalizedRes.json as { receiptId: string; jobId: string; result: { outputHash: string } };
  }

  async function signVerification(
    verifierKeys: Keypair,
    input: { receiptId: string; jobId: string; provider: string; verifier: string; method: string; outputHash: string; result: string },
  ) {
    const { canonicalize } = await import("../../sdk-js/src/crypto/canonical.js");
    const { buildSignableVerificationContent } = await import("../../sdk-js/src/core/verificationContent.js");
    const content = buildSignableVerificationContent(input as never);
    const signature = toBase64(sign(new TextEncoder().encode(canonicalize(content)), verifierKeys.privateKey));
    return { content, signature };
  }

  it("verifies a finalized receipt and boosts the provider's reputation", async () => {
    const requester = generateKeypair();
    const provider = generateKeypair();
    const verifier = generateKeypair();
    await call("POST", "/v1/agents", { keypair: verifier, idempotencyKey: `reg:${verifier.did}`, body: { capabilities: ["verification"] } });
    await authorizeVerifier(verifier);
    const receipt = await finalizeReceipt(requester, provider);

    const before = await call("GET", `/v1/agents/${provider.did}/reputation`);
    expect((before.json as { components: { attestedReceipts: number } }).components.attestedReceipts).toBe(0);

    const input = { receiptId: receipt.receiptId, jobId: receipt.jobId, provider: provider.did, verifier: verifier.did, method: "deterministic", outputHash: receipt.result.outputHash, result: "verified" };
    const { signature } = await signVerification(verifier, input);
    const submitRes = await call("POST", "/v1/verifications", {
      keypair: verifier,
      idempotencyKey: `verify:${Date.now()}`,
      body: { receiptId: input.receiptId, verifier: verifier.did, method: input.method, outputHash: input.outputHash, result: input.result, signature },
    });
    expect(submitRes.status).toBe(201);
    const record = submitRes.json as { verificationId: string; provider: string };
    expect(record.provider).toBe(provider.did);

    const getRes = await call("GET", `/v1/verifications/${encodeURIComponent(record.verificationId)}`);
    expect((getRes.json as { result: string }).result).toBe("verified");

    const listRes = await call("GET", `/v1/receipts/${encodeURIComponent(receipt.receiptId)}/verifications`);
    expect((listRes.json as { verifications: unknown[] }).verifications).toHaveLength(1);

    const after = await call("GET", `/v1/agents/${provider.did}/reputation`);
    const afterComponents = (after.json as { trustScore: number; components: { attestedReceipts: number } }).components;
    expect(afterComponents.attestedReceipts).toBe(1);
    expect((after.json as { trustScore: number }).trustScore).toBeGreaterThan((before.json as { trustScore: number }).trustScore);
  });

  it("rejects self-verification", async () => {
    const requester = generateKeypair();
    const provider = generateKeypair();
    const receipt = await finalizeReceipt(requester, provider);

    const input = { receiptId: receipt.receiptId, jobId: receipt.jobId, provider: provider.did, verifier: provider.did, method: "deterministic", outputHash: receipt.result.outputHash, result: "verified" };
    const { signature } = await signVerification(provider, input);
    const res = await call("POST", "/v1/verifications", {
      keypair: provider,
      idempotencyKey: `verify:${Date.now()}`,
      body: { receiptId: input.receiptId, verifier: provider.did, method: input.method, outputHash: input.outputHash, result: input.result, signature },
    });
    expect(res.status).toBe(400);
    expect((res.json as { error: { code: string } }).error.code).toBe("SELF_VERIFICATION");
  });

  it("rejects the requester naming itself as verifier (not just the provider)", async () => {
    // An external audit found only the provider (agentB) was blocked from
    // self-verifying -- the requester (agentA), who already approved this
    // work by countersigning it, could name itself as the "independent"
    // verifier with no check at all.
    const requester = generateKeypair();
    const provider = generateKeypair();
    const receipt = await finalizeReceipt(requester, provider);

    const input = { receiptId: receipt.receiptId, jobId: receipt.jobId, provider: provider.did, verifier: requester.did, method: "deterministic", outputHash: receipt.result.outputHash, result: "verified" };
    const { signature } = await signVerification(requester, input);
    const res = await call("POST", "/v1/verifications", {
      keypair: requester,
      idempotencyKey: `verify:${Date.now()}`,
      body: { receiptId: input.receiptId, verifier: requester.did, method: input.method, outputHash: input.outputHash, result: input.result, signature },
    });
    expect(res.status).toBe(400);
    expect((res.json as { error: { code: string } }).error.code).toBe("SELF_VERIFICATION");
  });

  it("rejects a verifier that isn't a registered agent", async () => {
    const requester = generateKeypair();
    const provider = generateKeypair();
    const unregisteredVerifier = generateKeypair(); // deliberately never registered
    const receipt = await finalizeReceipt(requester, provider);

    const input = { receiptId: receipt.receiptId, jobId: receipt.jobId, provider: provider.did, verifier: unregisteredVerifier.did, method: "deterministic", outputHash: receipt.result.outputHash, result: "verified" };
    const { signature } = await signVerification(unregisteredVerifier, input);
    const res = await call("POST", "/v1/verifications", {
      keypair: unregisteredVerifier,
      idempotencyKey: `verify:${Date.now()}`,
      body: { receiptId: input.receiptId, verifier: unregisteredVerifier.did, method: input.method, outputHash: input.outputHash, result: input.result, signature },
    });
    expect(res.status).toBe(404);
    expect((res.json as { error: { code: string } }).error.code).toBe("AGENT_NOT_FOUND");
  });

  it("rejects a second, different decision from a verifier who already decided this receipt", async () => {
    // Without this, the same verifier could submit "verified" and then,
    // separately, "rejected" (different content -> different
    // verificationId, so DUPLICATE_VERIFICATION's content-hash check
    // doesn't catch it) for the same receipt, leaving both as live records
    // with no way to tell which is authoritative.
    const requester = generateKeypair();
    const provider = generateKeypair();
    const verifier = generateKeypair();
    await call("POST", "/v1/agents", { keypair: verifier, idempotencyKey: `reg:${verifier.did}`, body: { capabilities: ["verification"] } });
    await authorizeVerifier(verifier);
    const receipt = await finalizeReceipt(requester, provider);

    const firstInput = { receiptId: receipt.receiptId, jobId: receipt.jobId, provider: provider.did, verifier: verifier.did, method: "deterministic", outputHash: receipt.result.outputHash, result: "verified" };
    const first = await signVerification(verifier, firstInput);
    await call("POST", "/v1/verifications", {
      keypair: verifier,
      idempotencyKey: `verify:${Date.now()}-1`,
      body: { receiptId: firstInput.receiptId, verifier: verifier.did, method: firstInput.method, outputHash: firstInput.outputHash, result: firstInput.result, signature: first.signature },
    });

    const secondInput = { ...firstInput, result: "rejected" };
    const second = await signVerification(verifier, secondInput);
    const res = await call("POST", "/v1/verifications", {
      keypair: verifier,
      idempotencyKey: `verify:${Date.now()}-2`,
      body: { receiptId: secondInput.receiptId, verifier: verifier.did, method: secondInput.method, outputHash: secondInput.outputHash, result: secondInput.result, signature: second.signature },
    });
    expect(res.status).toBe(409);
    expect((res.json as { error: { code: string } }).error.code).toBe("VERIFIER_ALREADY_DECIDED");
  });

  it("rejects verifying a receipt that is still a draft", async () => {
    const requester = generateKeypair();
    const provider = generateKeypair();
    const verifier = generateKeypair();
    await call("POST", "/v1/agents", { keypair: requester, idempotencyKey: `reg:${requester.did}`, body: { capabilities: ["job.posting"] } });
    await call("POST", "/v1/agents", { keypair: provider, idempotencyKey: `reg:${provider.did}`, body: { capabilities: ["x"] } });
    await call("POST", "/v1/agents", { keypair: verifier, idempotencyKey: `reg:${verifier.did}`, body: { capabilities: ["verification"] } });
    await authorizeVerifier(verifier);

    const { canonicalize } = await import("../../sdk-js/src/crypto/canonical.js");
    const { buildSignableContent } = await import("../../sdk-js/src/core/receiptContent.js");
    const input = job();
    const content = buildSignableContent(requester.did, provider.did, input);
    const draftSig = toBase64(sign(new TextEncoder().encode(canonicalize({ ...content, dispute: undefined })), provider.privateKey));
    const draftRes = await call("POST", "/v1/receipts", {
      keypair: provider,
      idempotencyKey: `receipt:${input.jobId}`,
      body: { ...input, agentAId: requester.did, signature: draftSig },
    });
    const draft = draftRes.json as { receiptId: string; jobId: string; result: { outputHash: string } };

    const verInput = { receiptId: draft.receiptId, jobId: draft.jobId, provider: provider.did, verifier: verifier.did, method: "deterministic", outputHash: draft.result.outputHash, result: "verified" };
    const { signature } = await signVerification(verifier, verInput);
    const res = await call("POST", "/v1/verifications", {
      keypair: verifier,
      idempotencyKey: `verify:${Date.now()}`,
      body: { receiptId: verInput.receiptId, verifier: verifier.did, method: verInput.method, outputHash: verInput.outputHash, result: verInput.result, signature },
    });
    expect(res.status).toBe(409);
    expect((res.json as { error: { code: string } }).error.code).toBe("RECEIPT_NOT_FINALIZED");
  });

  it("rejects an outputHash that doesn't match the receipt", async () => {
    const requester = generateKeypair();
    const provider = generateKeypair();
    const verifier = generateKeypair();
    await call("POST", "/v1/agents", { keypair: verifier, idempotencyKey: `reg:${verifier.did}`, body: { capabilities: ["verification"] } });
    await authorizeVerifier(verifier);
    const receipt = await finalizeReceipt(requester, provider);

    const input = { receiptId: receipt.receiptId, jobId: receipt.jobId, provider: provider.did, verifier: verifier.did, method: "deterministic", outputHash: "sha256:85d63db4a44d979fa331156182eb08f7f13b84b24057063efa5d15e8eef6a35d", result: "verified" };
    const { signature } = await signVerification(verifier, input);
    const res = await call("POST", "/v1/verifications", {
      keypair: verifier,
      idempotencyKey: `verify:${Date.now()}`,
      body: { receiptId: input.receiptId, verifier: verifier.did, method: input.method, outputHash: input.outputHash, result: input.result, signature },
    });
    expect(res.status).toBe(400);
    expect((res.json as { error: { code: string } }).error.code).toBe("VERIFICATION_TARGET_MISMATCH");
  });

  it("rejects a request not signed by the named verifier", async () => {
    const requester = generateKeypair();
    const provider = generateKeypair();
    const verifier = generateKeypair();
    const impostor = generateKeypair();
    await call("POST", "/v1/agents", { keypair: verifier, idempotencyKey: `reg:${verifier.did}`, body: { capabilities: ["verification"] } });
    await authorizeVerifier(verifier);
    await call("POST", "/v1/agents", { keypair: impostor, idempotencyKey: `reg:${impostor.did}`, body: { capabilities: ["verification"] } });
    const receipt = await finalizeReceipt(requester, provider);

    const input = { receiptId: receipt.receiptId, jobId: receipt.jobId, provider: provider.did, verifier: verifier.did, method: "deterministic", outputHash: receipt.result.outputHash, result: "verified" };
    const { signature } = await signVerification(verifier, input);
    const res = await call("POST", "/v1/verifications", {
      keypair: impostor,
      idempotencyKey: `verify:${Date.now()}`,
      body: { receiptId: input.receiptId, verifier: verifier.did, method: input.method, outputHash: input.outputHash, result: input.result, signature },
    });
    expect(res.status).toBe(403);
    expect((res.json as { error: { code: string } }).error.code).toBe("NOT_VERIFIER");
  });

  it("rejects a forged signature", async () => {
    const requester = generateKeypair();
    const provider = generateKeypair();
    const verifier = generateKeypair();
    const impostor = generateKeypair();
    await call("POST", "/v1/agents", { keypair: verifier, idempotencyKey: `reg:${verifier.did}`, body: { capabilities: ["verification"] } });
    await authorizeVerifier(verifier);
    const receipt = await finalizeReceipt(requester, provider);

    const input = { receiptId: receipt.receiptId, jobId: receipt.jobId, provider: provider.did, verifier: verifier.did, method: "deterministic", outputHash: receipt.result.outputHash, result: "verified" };
    const { signature } = await signVerification(impostor, input); // signed by the wrong key
    const res = await call("POST", "/v1/verifications", {
      keypair: verifier,
      idempotencyKey: `verify:${Date.now()}`,
      body: { receiptId: input.receiptId, verifier: verifier.did, method: input.method, outputHash: input.outputHash, result: input.result, signature },
    });
    expect(res.status).toBe(400);
    expect((res.json as { error: { code: string } }).error.code).toBe("INVALID_VERIFICATION_SIGNATURE");
  });

  it("rejects an out-of-enum result and out-of-range score (the exact audit repro)", async () => {
    // The concrete case an external audit found live: a signed
    // POST /v1/verifications with { "result": "banana", "score": 999 } used
    // to be accepted by the Worker (only field *presence* was checked) while
    // the Node reference server correctly rejected it (Zod: result must be
    // "verified"|"rejected", score must be 0..1) -- the exact "same request,
    // different behavior" gap request-schema parity closes.
    const requester = generateKeypair();
    const provider = generateKeypair();
    const verifier = generateKeypair();
    await call("POST", "/v1/agents", { keypair: verifier, idempotencyKey: `reg:${verifier.did}`, body: { capabilities: ["verification"] } });
    await authorizeVerifier(verifier);
    const receipt = await finalizeReceipt(requester, provider);

    const input = { receiptId: receipt.receiptId, jobId: receipt.jobId, provider: provider.did, verifier: verifier.did, method: "agent_attestation", outputHash: receipt.result.outputHash, result: "banana", score: 999 };
    const { signature } = await signVerification(verifier, input);
    const res = await call("POST", "/v1/verifications", {
      keypair: verifier,
      idempotencyKey: `verify:${Date.now()}`,
      body: { receiptId: input.receiptId, verifier: verifier.did, method: input.method, outputHash: input.outputHash, result: input.result, score: input.score, signature },
    });
    expect(res.status).toBe(400);
    expect((res.json as { error: { code: string } }).error.code).toBe("VALIDATION_ERROR");
  });

  it("rejects an unsupported method at the HTTP layer with VALIDATION_ERROR", async () => {
    // Before request-schema parity was added (sdk-js/src/core/schemas.ts,
    // shared with the Node reference server), the Worker's POST /v1/verifications
    // handler only checked that `method` was *present*, so an out-of-enum value
    // reached verificationService's own SUPPORTED_METHODS check and surfaced as
    // UNSUPPORTED_VERIFICATION_METHOD. Now submitVerificationSchema's
    // `z.enum([...])` rejects it before the service is ever called -- matching
    // the Node reference server, which has always validated this the same way
    // (its own equivalent service-level check is exercised by a direct,
    // schema-bypassing unit test instead: tests/verificationFlow.test.ts's
    // "rejects an unsupported method"). The service-level check stays in place
    // in both runtimes as a defensive backstop for any caller that reaches it
    // without going through HTTP validation.
    const requester = generateKeypair();
    const provider = generateKeypair();
    const verifier = generateKeypair();
    await call("POST", "/v1/agents", { keypair: verifier, idempotencyKey: `reg:${verifier.did}`, body: { capabilities: ["verification"] } });
    await authorizeVerifier(verifier);
    const receipt = await finalizeReceipt(requester, provider);

    const input = { receiptId: receipt.receiptId, jobId: receipt.jobId, provider: provider.did, verifier: verifier.did, method: "tee_attestation", outputHash: receipt.result.outputHash, result: "verified" };
    const { signature } = await signVerification(verifier, input);
    const res = await call("POST", "/v1/verifications", {
      keypair: verifier,
      idempotencyKey: `verify:${Date.now()}`,
      body: { receiptId: input.receiptId, verifier: verifier.did, method: input.method, outputHash: input.outputHash, result: input.result, signature },
    });
    expect(res.status).toBe(400);
    expect((res.json as { error: { code: string } }).error.code).toBe("VALIDATION_ERROR");
  });

  it("rejects resubmitting byte-identical content", async () => {
    const requester = generateKeypair();
    const provider = generateKeypair();
    const verifier = generateKeypair();
    await call("POST", "/v1/agents", { keypair: verifier, idempotencyKey: `reg:${verifier.did}`, body: { capabilities: ["verification"] } });
    await authorizeVerifier(verifier);
    const receipt = await finalizeReceipt(requester, provider);

    const input = { receiptId: receipt.receiptId, jobId: receipt.jobId, provider: provider.did, verifier: verifier.did, method: "deterministic", outputHash: receipt.result.outputHash, result: "verified" };
    const { signature } = await signVerification(verifier, input);
    const body = { receiptId: input.receiptId, verifier: verifier.did, method: input.method, outputHash: input.outputHash, result: input.result, signature };
    await call("POST", "/v1/verifications", { keypair: verifier, idempotencyKey: `verify-a:${Date.now()}`, body });
    const res = await call("POST", "/v1/verifications", { keypair: verifier, idempotencyKey: `verify-b:${Date.now()}`, body });
    expect(res.status).toBe(409);
    expect((res.json as { error: { code: string } }).error.code).toBe("DUPLICATE_VERIFICATION");
  });

  it("scores a net-rejected receipt as failed, whatever outcome the parties declared (v0.32)", async () => {
    const requester = generateKeypair();
    const provider = generateKeypair();
    const verifier = generateKeypair();
    await call("POST", "/v1/agents", { keypair: verifier, idempotencyKey: `reg:${verifier.did}`, body: { capabilities: ["verification"] } });
    await authorizeVerifier(verifier);
    const receipt = await finalizeReceipt(requester, provider);

    const input = { receiptId: receipt.receiptId, jobId: receipt.jobId, provider: provider.did, verifier: verifier.did, method: "agent_attestation", outputHash: receipt.result.outputHash, result: "rejected" };
    const { signature } = await signVerification(verifier, input);
    const res = await call("POST", "/v1/verifications", {
      keypair: verifier,
      idempotencyKey: `verify:${Date.now()}`,
      body: { receiptId: input.receiptId, verifier: verifier.did, method: input.method, outputHash: input.outputHash, result: input.result, signature },
    });
    expect((res.json as { result: string }).result).toBe("rejected");

    type Rep = {
      trustScore: number;
      evidenceLevel: string;
      flags: string[];
      components: { attestedReceipts: number; rejectedAttestations: number; successRate: number };
      evidence: { source: { declared: number; corroborated: number; independentlyVerified: number }; construction: { anchored: number }; freshness: { excludedAttestations: number } };
    };
    const rep = (await call("GET", `/v1/agents/${provider.did}/reputation`)).json as Rep;
    // v0.35: the same evidence as separate dimensions (a rejection is still corroboration, just not verification).
    expect(rep.evidence.source).toEqual({ declared: 0, corroborated: 1, independentlyVerified: 0 });
    expect(rep.evidence.construction.anchored).toBe(1);
    expect(rep.evidence.freshness.excludedAttestations).toBe(0);
    expect(rep.components.attestedReceipts).toBe(0);
    expect(rep.components.rejectedAttestations).toBe(1);
    expect(rep.components.successRate).toBe(0);
    expect(rep.flags).toContain("attestation_rejected");
    expect(rep.evidenceLevel).toBe("countersigned");
  });

  it("does not let a verified attestation resurrect a since-disputed receipt's reputation contribution", async () => {
    const requester = generateKeypair();
    const provider = generateKeypair();
    const verifier = generateKeypair();
    await call("POST", "/v1/agents", { keypair: verifier, idempotencyKey: `reg:${verifier.did}`, body: { capabilities: ["verification"] } });
    await authorizeVerifier(verifier);
    const receipt = await finalizeReceipt(requester, provider);

    const input = { receiptId: receipt.receiptId, jobId: receipt.jobId, provider: provider.did, verifier: verifier.did, method: "deterministic", outputHash: receipt.result.outputHash, result: "verified" };
    const { signature } = await signVerification(verifier, input);
    const submitRes = await call("POST", "/v1/verifications", {
      keypair: verifier,
      idempotencyKey: `verify:${Date.now()}`,
      body: { receiptId: input.receiptId, verifier: verifier.did, method: input.method, outputHash: input.outputHash, result: input.result, signature },
    });
    const verificationId = (submitRes.json as { verificationId: string }).verificationId;

    const before = await call("GET", `/v1/agents/${provider.did}/reputation`);
    expect((before.json as { components: { attestedReceipts: number } }).components.attestedReceipts).toBe(1);

    const disputeRes = await call("POST", `/v1/receipts/${encodeURIComponent(receipt.receiptId)}/dispute`, {
      keypair: requester,
      idempotencyKey: `dispute:${Date.now()}`,
      body: { reason: "output did not match what was agreed" },
    });
    expect(disputeRes.status).toBe(200);

    const after = await call("GET", `/v1/agents/${provider.did}/reputation`);
    const afterJson = after.json as { components: { attestedReceipts: number }; flags: string[] };
    expect(afterJson.components.attestedReceipts).toBe(0);
    expect(afterJson.flags).toContain("in_dispute");

    // The Verification record itself is untouched — still queryable evidence.
    const verGet = await call("GET", `/v1/verifications/${encodeURIComponent(verificationId)}`);
    expect((verGet.json as { result: string }).result).toBe("verified");
  });

  it("does not let a minority 'verified' outvote a majority of independent 'rejected' verifications", async () => {
    // An audit found the old rule (`.some(v => v.result === "verified")`)
    // let exactly one `verified` record grant the reputation boost no
    // matter how many *different* verifiers independently rejected the same
    // receipt -- 1 verified + 9 rejected still counted as attested. This is
    // a real exploit for the receipt's own parties (get one colluding or
    // careless verifier to say "verified"), not a missing feature.
    const requester = generateKeypair();
    const provider = generateKeypair();
    const verifiers = [generateKeypair(), generateKeypair(), generateKeypair()];
    for (const v of verifiers) {
      await call("POST", "/v1/agents", { keypair: v, idempotencyKey: `reg:${v.did}`, body: { capabilities: ["verification"] } });
      await authorizeVerifier(v);
    }
    const receipt = await finalizeReceipt(requester, provider);

    const results = ["verified", "rejected", "rejected"];
    for (let i = 0; i < verifiers.length; i++) {
      const input = { receiptId: receipt.receiptId, jobId: receipt.jobId, provider: provider.did, verifier: verifiers[i].did, method: "agent_attestation", outputHash: receipt.result.outputHash, result: results[i] };
      const { signature } = await signVerification(verifiers[i], input);
      await call("POST", "/v1/verifications", {
        keypair: verifiers[i],
        idempotencyKey: `verify:${Date.now()}-${i}`,
        body: { receiptId: input.receiptId, verifier: verifiers[i].did, method: input.method, outputHash: input.outputHash, result: input.result, signature },
      });
    }

    const listRes = await call("GET", `/v1/receipts/${encodeURIComponent(receipt.receiptId)}/verifications`);
    expect((listRes.json as { verifications: unknown[] }).verifications).toHaveLength(3);

    // 1 verified vs. 2 rejected: no attestation boost, despite a `verified`
    // record existing.
    const rep = await call("GET", `/v1/agents/${provider.did}/reputation`);
    expect((rep.json as { components: { attestedReceipts: number } }).components.attestedReceipts).toBe(0);
  });

  it("still attests on the ordinary, common case: one verifier, verified, zero rejections", async () => {
    // Explicit non-regression check: the fix above must not raise the bar
    // for the overwhelmingly common single-verifier case.
    const requester = generateKeypair();
    const provider = generateKeypair();
    const verifier = generateKeypair();
    await call("POST", "/v1/agents", { keypair: verifier, idempotencyKey: `reg:${verifier.did}`, body: { capabilities: ["verification"] } });
    await authorizeVerifier(verifier);
    const receipt = await finalizeReceipt(requester, provider);

    const input = { receiptId: receipt.receiptId, jobId: receipt.jobId, provider: provider.did, verifier: verifier.did, method: "deterministic", outputHash: receipt.result.outputHash, result: "verified" };
    const { signature } = await signVerification(verifier, input);
    await call("POST", "/v1/verifications", {
      keypair: verifier,
      idempotencyKey: `verify:${Date.now()}`,
      body: { receiptId: input.receiptId, verifier: verifier.did, method: input.method, outputHash: input.outputHash, result: input.result, signature },
    });

    const rep = await call("GET", `/v1/agents/${provider.did}/reputation`);
    expect((rep.json as { components: { attestedReceipts: number } }).components.attestedReceipts).toBe(1);
  });

  it("rejects a verifier that is registered but not operator-authorized", async () => {
    // The core fix: a receipt's own audit was right that "any registered
    // agent" was never a real independence guarantee -- anyone could
    // self-register and immediately verify. Only the operator-only
    // POST /agents/:id/verifier-status may flip isAuthorizedVerifier.
    const requester = generateKeypair();
    const provider = generateKeypair();
    const unauthorizedVerifier = generateKeypair();
    await call("POST", "/v1/agents", { keypair: unauthorizedVerifier, idempotencyKey: `reg:${unauthorizedVerifier.did}`, body: { capabilities: ["verification"] } }); // registered, never authorized
    const receipt = await finalizeReceipt(requester, provider);

    const input = { receiptId: receipt.receiptId, jobId: receipt.jobId, provider: provider.did, verifier: unauthorizedVerifier.did, method: "deterministic", outputHash: receipt.result.outputHash, result: "verified" };
    const { signature } = await signVerification(unauthorizedVerifier, input);
    const res = await call("POST", "/v1/verifications", {
      keypair: unauthorizedVerifier,
      idempotencyKey: `verify:${Date.now()}`,
      body: { receiptId: input.receiptId, verifier: unauthorizedVerifier.did, method: input.method, outputHash: input.outputHash, result: input.result, signature },
    });
    expect(res.status).toBe(403);
    expect((res.json as { error: { code: string } }).error.code).toBe("VERIFIER_NOT_AUTHORIZED");
  });

  it("rejects a non-operator trying to grant verifier status", async () => {
    const impostor = generateKeypair();
    const target = generateKeypair();
    await call("POST", "/v1/agents", { keypair: target, idempotencyKey: `reg:${target.did}`, body: { capabilities: ["verification"] } });

    const res = await call("POST", `/v1/agents/${encodeURIComponent(target.did)}/verifier-status`, {
      keypair: impostor,
      idempotencyKey: `authorize:${Date.now()}`,
      body: { authorized: true },
    });
    expect(res.status).toBe(403);
    expect((res.json as { error: { code: string } }).error.code).toBe("NOT_OPERATOR");

    // Confirmed still unauthorized -- the impostor's call had no effect.
    const requester = generateKeypair();
    const provider = generateKeypair();
    const receipt = await finalizeReceipt(requester, provider);
    const input = { receiptId: receipt.receiptId, jobId: receipt.jobId, provider: provider.did, verifier: target.did, method: "deterministic", outputHash: receipt.result.outputHash, result: "verified" };
    const { signature } = await signVerification(target, input);
    const verifyRes = await call("POST", "/v1/verifications", {
      keypair: target,
      idempotencyKey: `verify:${Date.now()}`,
      body: { receiptId: input.receiptId, verifier: target.did, method: input.method, outputHash: input.outputHash, result: input.result, signature },
    });
    expect(verifyRes.status).toBe(403);
    expect((verifyRes.json as { error: { code: string } }).error.code).toBe("VERIFIER_NOT_AUTHORIZED");
  });

  it("lets the operator revoke a previously-granted verifier status", async () => {
    const requester = generateKeypair();
    const provider = generateKeypair();
    const verifier = generateKeypair();
    await call("POST", "/v1/agents", { keypair: verifier, idempotencyKey: `reg:${verifier.did}`, body: { capabilities: ["verification"] } });
    await authorizeVerifier(verifier);
    const revokeRes = await call("POST", `/v1/agents/${encodeURIComponent(verifier.did)}/verifier-status`, {
      keypair: testOperatorKeypair,
      idempotencyKey: `revoke:${Date.now()}`,
      body: { authorized: false },
    });
    expect(revokeRes.status).toBe(200);
    expect((revokeRes.json as { isAuthorizedVerifier: boolean }).isAuthorizedVerifier).toBe(false);

    const receipt = await finalizeReceipt(requester, provider);
    const input = { receiptId: receipt.receiptId, jobId: receipt.jobId, provider: provider.did, verifier: verifier.did, method: "deterministic", outputHash: receipt.result.outputHash, result: "verified" };
    const { signature } = await signVerification(verifier, input);
    const res = await call("POST", "/v1/verifications", {
      keypair: verifier,
      idempotencyKey: `verify:${Date.now()}`,
      body: { receiptId: input.receiptId, verifier: verifier.did, method: input.method, outputHash: input.outputHash, result: input.result, signature },
    });
    expect(res.status).toBe(403);
    expect((res.json as { error: { code: string } }).error.code).toBe("VERIFIER_NOT_AUTHORIZED");
  });

  it("stops a since-revoked verifier's past `verified` record from still boosting reputation (v0.22)", async () => {
    const requester = generateKeypair();
    const provider = generateKeypair();
    const verifier = generateKeypair();
    await call("POST", "/v1/agents", { keypair: verifier, idempotencyKey: `reg:${verifier.did}`, body: { capabilities: ["verification"] } });
    await authorizeVerifier(verifier);

    const receipt = await finalizeReceipt(requester, provider);
    const input = { receiptId: receipt.receiptId, jobId: receipt.jobId, provider: provider.did, verifier: verifier.did, method: "deterministic", outputHash: receipt.result.outputHash, result: "verified" };
    const { signature } = await signVerification(verifier, input);
    const submitRes = await call("POST", "/v1/verifications", {
      keypair: verifier,
      idempotencyKey: `verify:${Date.now()}`,
      body: { receiptId: input.receiptId, verifier: verifier.did, method: input.method, outputHash: input.outputHash, result: input.result, signature },
    });
    expect(submitRes.status).toBe(201);

    const before = (await call("GET", `/v1/agents/${provider.did}/reputation`)).json as { components: { attestedReceipts: number } };
    expect(before.components.attestedReceipts).toBe(1);

    const revokeRes = await call("POST", `/v1/agents/${encodeURIComponent(verifier.did)}/verifier-status`, {
      keypair: testOperatorKeypair,
      idempotencyKey: `revoke2:${Date.now()}`,
      body: { authorized: false },
    });
    expect(revokeRes.status).toBe(200);

    const after = (await call("GET", `/v1/agents/${provider.did}/reputation`)).json as { components: { attestedReceipts: number } };
    expect(after.components.attestedReceipts).toBe(0);
  });

  it("stops a self-revoked verifier's past `verified` record from still boosting reputation, and the operator can no longer flip its status back off", async () => {
    const requester = generateKeypair();
    const provider = generateKeypair();
    const verifier = generateKeypair();
    await call("POST", "/v1/agents", { keypair: verifier, idempotencyKey: `reg:${verifier.did}`, body: { capabilities: ["verification"] } });
    await authorizeVerifier(verifier);

    const receipt = await finalizeReceipt(requester, provider);
    const input = { receiptId: receipt.receiptId, jobId: receipt.jobId, provider: provider.did, verifier: verifier.did, method: "deterministic", outputHash: receipt.result.outputHash, result: "verified" };
    const { signature } = await signVerification(verifier, input);
    const submitRes = await call("POST", "/v1/verifications", {
      keypair: verifier,
      idempotencyKey: `verify:${Date.now()}`,
      body: { receiptId: input.receiptId, verifier: verifier.did, method: input.method, outputHash: input.outputHash, result: input.result, signature },
    });
    expect(submitRes.status).toBe(201);

    const before = (await call("GET", `/v1/agents/${provider.did}/reputation`)).json as { components: { attestedReceipts: number } };
    expect(before.components.attestedReceipts).toBe(1);

    // The verifier retires itself -- not an operator action. isAuthorizedVerifier
    // is left untouched by /revoke, and /verifier-status refuses to touch a
    // revoked agent (AGENT_REVOKED), so the operator has no way left to flip it
    // back to false. hasVerifiedAttestation must check revokedAt itself.
    const selfRevoke = await call("POST", `/v1/agents/${encodeURIComponent(verifier.did)}/revoke`, {
      keypair: verifier,
      idempotencyKey: `self-revoke:${Date.now()}`,
      body: { reason: "compromised key, self-revoking" },
    });
    expect(selfRevoke.status).toBe(200);

    const blockedRevoke = await call("POST", `/v1/agents/${encodeURIComponent(verifier.did)}/verifier-status`, {
      keypair: testOperatorKeypair,
      idempotencyKey: `revoke3:${Date.now()}`,
      body: { authorized: false },
    });
    expect(blockedRevoke.status).toBe(409);
    expect((blockedRevoke.json as { error: { code: string } }).error.code).toBe("AGENT_REVOKED");

    const after = (await call("GET", `/v1/agents/${provider.did}/reputation`)).json as { components: { attestedReceipts: number } };
    expect(after.components.attestedReceipts).toBe(0);
  });
});

describe("receipt visibility (SPEC.md §4.4, audit #13)", () => {
  async function finalizeReceipt(requester: Keypair, provider: Keypair, jobId?: string, visibility?: "public" | "participants_only") {
    const { canonicalize } = await import("../../sdk-js/src/crypto/canonical.js");
    const { buildSignableContent } = await import("../../sdk-js/src/core/receiptContent.js");

    const input = job({ ...(jobId ? { jobId } : {}), visibility });
    const content = buildSignableContent(requester.did, provider.did, input);
    const draftSig = toBase64(sign(new TextEncoder().encode(canonicalize({ ...content, dispute: undefined })), provider.privateKey));
    const draftRes = await call("POST", "/v1/receipts", {
      keypair: provider,
      idempotencyKey: `receipt:${input.jobId}`,
      body: { ...input, agentAId: requester.did, signature: draftSig },
    });
    const draft = draftRes.json as { receiptId: string; result: { outputHash: string } };

    const counterSig = toBase64(sign(new TextEncoder().encode(canonicalize({ ...content, dispute: undefined, receiptId: draft.receiptId })), requester.privateKey));
    const finalizedRes = await call("POST", `/v1/receipts/${encodeURIComponent(draft.receiptId)}/countersign`, {
      keypair: requester,
      idempotencyKey: `countersign:${draft.receiptId}`,
      body: { signature: counterSig },
    });
    return finalizedRes.json as { receiptId: string; jobId: string; visibility?: string; result: { outputHash: string } };
  }

  it("gates GET /receipts/:id and /receipts/:id/verifications to participants and attesting verifiers, 403s everyone else, and leaves public receipts unrestricted", async () => {
    const requester = generateKeypair();
    const provider = generateKeypair();
    const verifier = generateKeypair();
    const stranger = generateKeypair();
    await call("POST", "/v1/agents", { keypair: requester, idempotencyKey: `reg:${requester.did}`, body: { capabilities: ["job.posting"] } });
    await call("POST", "/v1/agents", { keypair: provider, idempotencyKey: `reg:${provider.did}`, body: { capabilities: ["x"] } });
    await call("POST", "/v1/agents", { keypair: verifier, idempotencyKey: `reg:${verifier.did}`, body: { capabilities: ["verification"] } });
    await call("POST", "/v1/agents", { keypair: stranger, idempotencyKey: `reg:${stranger.did}`, body: { capabilities: ["y"] } });
    await authorizeVerifier(verifier);

    const restricted = await finalizeReceipt(requester, provider, `job_vis_${Math.random().toString(36).slice(2)}`, "participants_only");
    expect(restricted.visibility).toBe("participants_only");
    const publicReceipt = await finalizeReceipt(requester, provider, `job_vis_pub_${Math.random().toString(36).slice(2)}`, "public");
    const defaultReceipt = await finalizeReceipt(requester, provider, `job_vis_default_${Math.random().toString(36).slice(2)}`); // no visibility passed -> defaults to public

    const path = `/v1/receipts/${encodeURIComponent(restricted.receiptId)}`;

    for (const party of [requester, provider]) {
      const res = await call("GET", path, { keypair: party });
      expect(res.status).toBe(200);
    }

    const strangerRes = await call("GET", path, { keypair: stranger });
    expect(strangerRes.status).toBe(403);
    expect((strangerRes.json as { error: { code: string } }).error.code).toBe("RECEIPT_NOT_VISIBLE");

    const anonRes = await call("GET", path);
    expect(anonRes.status).toBe(403);
    expect((anonRes.json as { error: { code: string } }).error.code).toBe("RECEIPT_NOT_VISIBLE");

    const verifierBeforeRes = await call("GET", path, { keypair: verifier });
    expect(verifierBeforeRes.status).toBe(403);

    const { buildSignableVerificationContent } = await import("../../sdk-js/src/core/verificationContent.js");
    const { canonicalize } = await import("../../sdk-js/src/crypto/canonical.js");
    const vInput = { receiptId: restricted.receiptId, jobId: restricted.jobId, provider: provider.did, verifier: verifier.did, method: "deterministic", outputHash: restricted.result.outputHash, result: "verified" };
    const vSignature = toBase64(sign(new TextEncoder().encode(canonicalize(buildSignableVerificationContent(vInput as never))), verifier.privateKey));
    const submitRes = await call("POST", "/v1/verifications", {
      keypair: verifier,
      idempotencyKey: `verify:${Date.now()}`,
      body: { receiptId: vInput.receiptId, verifier: verifier.did, method: vInput.method, outputHash: vInput.outputHash, result: vInput.result, signature: vSignature },
    });
    expect(submitRes.status).toBe(201);

    const verifierAfterRes = await call("GET", path, { keypair: verifier });
    expect(verifierAfterRes.status).toBe(200);

    const verificationsPath = `${path}/verifications`;
    const strangerVerificationsRes = await call("GET", verificationsPath, { keypair: stranger });
    expect(strangerVerificationsRes.status).toBe(403);
    const partyVerificationsRes = await call("GET", verificationsPath, { keypair: requester });
    expect(partyVerificationsRes.status).toBe(200);
    expect((partyVerificationsRes.json as { verifications: unknown[] }).verifications).toHaveLength(1);

    for (const r of [publicReceipt, defaultReceipt]) {
      const publicPath = `/v1/receipts/${encodeURIComponent(r.receiptId)}`;
      const res = await call("GET", publicPath);
      expect(res.status).toBe(200);
    }
  });

  it("omits a participants_only receipt from a non-participant's GET /agents/:id/receipts listing but keeps it in each participant's own", async () => {
    const requester = generateKeypair();
    const provider = generateKeypair();
    const stranger = generateKeypair();
    await call("POST", "/v1/agents", { keypair: requester, idempotencyKey: `reg:${requester.did}`, body: { capabilities: ["job.posting"] } });
    await call("POST", "/v1/agents", { keypair: provider, idempotencyKey: `reg:${provider.did}`, body: { capabilities: ["x"] } });
    await call("POST", "/v1/agents", { keypair: stranger, idempotencyKey: `reg:${stranger.did}`, body: { capabilities: ["y"] } });

    const restricted = await finalizeReceipt(requester, provider, `job_vis_list_${Math.random().toString(36).slice(2)}`, "participants_only");

    const listPath = `/v1/agents/${encodeURIComponent(provider.did)}/receipts`;

    const strangerListRes = await call("GET", listPath, { keypair: stranger });
    expect(strangerListRes.status).toBe(200);
    const strangerReceipts = (strangerListRes.json as { receipts: { receiptId: string }[] }).receipts;
    expect(strangerReceipts.some((r) => r.receiptId === restricted.receiptId)).toBe(false);

    const anonListRes = await call("GET", listPath);
    const anonReceipts = (anonListRes.json as { receipts: { receiptId: string }[] }).receipts;
    expect(anonReceipts.some((r) => r.receiptId === restricted.receiptId)).toBe(false);

    for (const party of [requester, provider]) {
      const res = await call("GET", listPath, { keypair: party });
      const receipts = (res.json as { receipts: { receiptId: string }[] }).receipts;
      expect(receipts.some((r) => r.receiptId === restricted.receiptId)).toBe(true);
    }
  });

  it("does not exclude a participants_only receipt from reputation math -- visibility gates reading, not scoring", async () => {
    const requester = generateKeypair();
    const provider = generateKeypair();
    await call("POST", "/v1/agents", { keypair: requester, idempotencyKey: `reg:${requester.did}`, body: { capabilities: ["job.posting"] } });
    await call("POST", "/v1/agents", { keypair: provider, idempotencyKey: `reg:${provider.did}`, body: { capabilities: ["x"] } });

    const before = (await call("GET", `/v1/agents/${provider.did}/reputation`)).json as { components: { rawReceipts: number; verifiedReceipts: number } };
    await finalizeReceipt(requester, provider, `job_vis_rep_${Math.random().toString(36).slice(2)}`, "participants_only");
    const after = (await call("GET", `/v1/agents/${provider.did}/reputation`)).json as { components: { rawReceipts: number; verifiedReceipts: number } };

    expect(after.components.rawReceipts).toBe(before.components.rawReceipts + 1);
    expect(after.components.verifiedReceipts).toBe(before.components.verifiedReceipts + 1);
  });

  it("GET /verifications/:id: 404 (not 403) for non-participants of a participants_only receipt, same as a missing id; public receipts and participants unaffected", async () => {
    const { canonicalize } = await import("../../sdk-js/src/crypto/canonical.js");
    const { buildSignableVerificationContent } = await import("../../sdk-js/src/core/verificationContent.js");
    const requester = generateKeypair();
    const provider = generateKeypair();
    const verifier = generateKeypair();
    const stranger = generateKeypair();
    for (const k of [requester, provider, verifier, stranger]) {
      await call("POST", "/v1/agents", { keypair: k, idempotencyKey: `reg:${k.did}`, body: { capabilities: ["x"] } });
    }
    await authorizeVerifier(verifier);
    async function verifyOf(receipt: { receiptId: string; jobId: string; result: { outputHash: string } }) {
      const input = { receiptId: receipt.receiptId, jobId: receipt.jobId, provider: provider.did, verifier: verifier.did, method: "deterministic", outputHash: receipt.result.outputHash, result: "verified" };
      const signature = toBase64(sign(new TextEncoder().encode(canonicalize(buildSignableVerificationContent(input as never))), verifier.privateKey));
      const res = await call("POST", "/v1/verifications", {
        keypair: verifier,
        idempotencyKey: `verify:${receipt.receiptId}`,
        body: { receiptId: input.receiptId, verifier: verifier.did, method: input.method, outputHash: input.outputHash, result: input.result, signature },
      });
      return encodeURIComponent((res.json as { verificationId: string }).verificationId);
    }
    const restrictedId = await verifyOf(await finalizeReceipt(requester, provider, `job_vgate_r_${Math.random().toString(36).slice(2)}`, "participants_only"));
    const publicId = await verifyOf(await finalizeReceipt(requester, provider, `job_vgate_p_${Math.random().toString(36).slice(2)}`, "public"));

    const missing = await call("GET", `/v1/verifications/${encodeURIComponent("sha256:" + "0".repeat(64))}`);
    expect(missing.status).toBe(404);
    for (const caller of [undefined, stranger]) {
      const res = await call("GET", `/v1/verifications/${restrictedId}`, { keypair: caller });
      expect(res.status).toBe(404);
      expect((res.json as { error: { code: string } }).error.code).toBe("VERIFICATION_NOT_FOUND");
    }
    for (const caller of [requester, provider, verifier]) {
      expect((await call("GET", `/v1/verifications/${restrictedId}`, { keypair: caller })).status).toBe(200);
    }
    expect((await call("GET", `/v1/verifications/${publicId}`)).status).toBe(200);
    expect((await call("GET", `/v1/verifications/${publicId}`, { keypair: stranger })).status).toBe(200);
  });
});

describe("API keys + usage meter (SPEC.md §16)", () => {
  const WALLET = "0x2222222222222222222222222222222222222222";
  async function agent() {
    const k = generateKeypair();
    await call("POST", "/v1/agents", { keypair: k, idempotencyKey: `reg:${k.did}`, body: { capabilities: ["x"] } });
    return k;
  }
  async function getWith(path: string, headers: Record<string, string>, e: typeof env = env) {
    const ctx = createExecutionContext();
    const res = await worker.fetch(new Request(`http://worker.test${path}`, { headers: { "cf-connecting-ip": crypto.randomUUID(), ...headers } }), e, ctx);
    await waitOnExecutionContext(ctx);
    return res;
  }
  const issue = async (k: Keypair) => (await call("POST", "/v1/api-keys", { keypair: k })).json as { apiKey: string; keyId: string; calls: number; pricePerCallUsdc: string };

  afterEach(() => vi.unstubAllGlobals());

  it("issues a key to a registered agent only, stores a hash not the key, and caps active keys", async () => {
    expect((await call("POST", "/v1/api-keys", { keypair: generateKeypair() })).status).toBe(404); // unregistered
    expect((await call("POST", "/v1/api-keys")).status).toBe(401); // unsigned
    const k = await agent();
    const key = await issue(k);
    expect(key.apiKey).toMatch(/^inam_k_[0-9a-f]{64}$/);
    expect(key.pricePerCallUsdc).toBe("0.02");
    const rows = await env.DB.prepare("SELECT * FROM api_keys WHERE key_id = ?").bind(key.keyId).all<Record<string, unknown>>();
    expect(JSON.stringify(rows.results)).not.toContain(key.apiKey);
    expect(rows.results[0].key_hash).toBe(sha256Hex(key.apiKey));
    for (let i = 0; i < 4; i++) expect((await call("POST", "/v1/api-keys", { keypair: k })).status).toBe(201);
    const sixth = await call("POST", "/v1/api-keys", { keypair: k });
    expect(sixth.status).toBe(409);
    expect((sixth.json as { error: { code: string } }).error.code).toBe("API_KEY_LIMIT");
    // The list never carries the secret.
    const list = await call("GET", "/v1/api-keys", { keypair: k });
    expect(JSON.stringify(list.json)).not.toContain(key.apiKey);
    // Revoke frees a slot, once.
    const rev = await call("POST", `/v1/api-keys/${key.keyId}/revoke`, { keypair: k, idempotencyKey: `rv:${key.keyId}` });
    expect(rev.status).toBe(200);
    expect((await call("POST", `/v1/api-keys/${key.keyId}/revoke`, { keypair: await agent(), idempotencyKey: `rv2:${key.keyId}` })).status).toBe(404);
    expect((await call("POST", "/v1/api-keys", { keypair: k })).status).toBe(201);
  });

  it("meters free-tier calls on /v1/x402/check, serves them without payment, then falls back to 402", async () => {
    vi.stubGlobal("fetch", async (input: string) => {
      const url = String(input);
      if (url.startsWith("https://api.8004scan.io/")) return Response.json({ items: [] });
      if (url === "https://mainnet.base.org") return Response.json({ jsonrpc: "2.0", id: 1, result: "0x" + "0".repeat(64) });
      return new Response("not found", { status: 404 });
    });
    const k = await agent();
    const { apiKey, keyId } = await issue(k);
    const path = (n: number) => `/v1/x402/check?target=0x${n.toString(16).padStart(40, "0")}&rdap=0`;
    const withPay = { ...env, X402_PAY_TO: "0x209693Bc6afc0C5328bA36FaF03C514EF312287C" } as typeof env;

    expect((await getWith(path(1), { "inam-key": "inam_k_nope" })).status).toBe(401);
    expect((await getWith(path(1), { "inam-key": apiKey })).status).toBe(200); // works even with payments off
    expect((await getWith("/v1/x402/check", { "inam-key": apiKey }, withPay)).status).toBe(400); // bad request is not metered

    const calls = async () => ((await call("GET", "/v1/api-keys", { keypair: k })).json as { keys: { keyId: string; calls: number; freeTierRemaining: number }[] }).keys.find((x) => x.keyId === keyId)!;
    expect((await calls()).calls).toBe(1);

    await env.DB.prepare("UPDATE api_keys SET calls = 99 WHERE key_id = ?").bind(keyId).run();
    expect((await getWith(path(2), { "inam-key": apiKey })).status).toBe(200); // the 100th
    const c = await calls();
    expect(c.calls).toBe(100);
    expect(c.freeTierRemaining).toBe(0);
    // Exhausted: the ordinary x402 flow, and the counter stays put.
    expect((await getWith(path(3), { "inam-key": apiKey }, withPay)).status).toBe(402);
    expect((await getWith(path(3), { "inam-key": apiKey })).status).toBe(402); // no payout wallet: plain 402
    expect((await calls()).calls).toBe(100);

    await call("POST", `/v1/api-keys/${keyId}/revoke`, { keypair: k, idempotencyKey: `rv:${keyId}` });
    expect((await getWith(path(4), { "inam-key": apiKey })).status).toBe(401);
  });

  it("derives the x402 price from the single CHECK_PRICE_USDC constant", async () => {
    const { CHECK_PRICE_USDC, CHECK_PRICE_UNITS } = await import("../src/apiKeys.js");
    expect(CHECK_PRICE_UNITS).toBe(String(Math.round(Number(CHECK_PRICE_USDC) * 1e6)));
  });
});

describe("reputation badge (GET /agents/:id/badge.svg, /badge.json)", () => {
  async function finalizeReceipt(requester: Keypair, provider: Keypair) {
    await call("POST", "/v1/agents", { keypair: requester, idempotencyKey: `reg:${requester.did}`, body: { capabilities: ["job.posting"] } });
    await call("POST", "/v1/agents", { keypair: provider, idempotencyKey: `reg:${provider.did}`, body: { capabilities: ["x"] } });

    const { canonicalize } = await import("../../sdk-js/src/crypto/canonical.js");
    const { buildSignableContent } = await import("../../sdk-js/src/core/receiptContent.js");

    const input = job();
    const content = buildSignableContent(requester.did, provider.did, input);
    const draftSig = toBase64(sign(new TextEncoder().encode(canonicalize({ ...content, dispute: undefined })), provider.privateKey));
    const draftRes = await call("POST", "/v1/receipts", {
      keypair: provider,
      idempotencyKey: `receipt:${input.jobId}`,
      body: { ...input, agentAId: requester.did, signature: draftSig },
    });
    const draft = draftRes.json as { receiptId: string };

    const counterSig = toBase64(sign(new TextEncoder().encode(canonicalize({ ...content, dispute: undefined, receiptId: draft.receiptId })), requester.privateKey));
    await call("POST", `/v1/receipts/${encodeURIComponent(draft.receiptId)}/countersign`, {
      keypair: requester,
      idempotencyKey: `countersign:${draft.receiptId}`,
      body: { signature: counterSig },
    });
  }

  it("renders a color-coded SVG badge for an agent with real reputation history", async () => {
    const requester = generateKeypair();
    const provider = generateKeypair();
    await finalizeReceipt(requester, provider);

    const rep = await call("GET", `/v1/agents/${encodeURIComponent(provider.did)}/reputation`);
    const { trustScore, components } = rep.json as { trustScore: number; components: { verifiedReceipts: number } };
    expect(components.verifiedReceipts).toBe(1);

    const badge = await callRaw(`/v1/agents/${encodeURIComponent(provider.did)}/badge.svg`);
    expect(badge.status).toBe(200);
    expect(badge.headers.get("content-type")).toBe("image/svg+xml; charset=utf-8");
    expect(badge.headers.get("access-control-allow-origin")).toBe("*");
    expect(badge.headers.get("cache-control")).toMatch(/max-age=\d+/);
    expect(badge.text).toContain("<svg");
    expect(badge.text).toContain(">inam<");
    // Score formatting matches computeReputation()'s own rounding, and a real,
    // earned history means this is NOT the neutral "new" grey badge.
    const expectedValue = Number.isInteger(trustScore) ? String(trustScore) : trustScore.toFixed(1);
    expect(badge.text).toContain(`>${expectedValue}<`);
    expect(badge.text).not.toContain(">new<");
    expect(badge.text).not.toContain(">unknown<");
  });

  it("renders a distinct neutral grey badge for a brand-new agent with zero receipt history", async () => {
    const fresh = generateKeypair();
    await call("POST", "/v1/agents", { keypair: fresh, idempotencyKey: `reg:${fresh.did}`, body: { capabilities: ["x"] } });

    const badge = await callRaw(`/v1/agents/${encodeURIComponent(fresh.did)}/badge.svg`);
    expect(badge.status).toBe(200);
    expect(badge.text).toContain(">new<");
    expect(badge.text).toContain("#9f9f9f"); // neutral grey, not a red/orange "penalized" color

    const badgeJson = await call("GET", `/v1/agents/${encodeURIComponent(fresh.did)}/badge.json`);
    expect(badgeJson.status).toBe(200);
    expect(badgeJson.json).toMatchObject({ schemaVersion: 1, label: "inam", message: "new", status: "new" });
  });

  it("renders a graceful unknown-state badge for an unregistered did:key instead of a 404/broken image", async () => {
    const unknownDid = "did:key:z6MkNoSuchAgentEverRegisteredHere00000000000";

    // The underlying JSON route still 404s — badge.svg deliberately doesn't.
    const rep = await call("GET", `/v1/agents/${encodeURIComponent(unknownDid)}/reputation`);
    expect(rep.status).toBe(404);

    const badge = await callRaw(`/v1/agents/${encodeURIComponent(unknownDid)}/badge.svg`);
    expect(badge.status).toBe(200);
    expect(badge.headers.get("content-type")).toBe("image/svg+xml; charset=utf-8");
    expect(badge.text).toContain("<svg");
    expect(badge.text).toContain(">unknown<");

    const badgeJson = await call("GET", `/v1/agents/${encodeURIComponent(unknownDid)}/badge.json`);
    expect(badgeJson.status).toBe(200);
    expect(badgeJson.json).toMatchObject({ schemaVersion: 1, label: "inam", message: "unknown", status: "not_found" });
  });

  it("never interpolates agent-supplied metadata into the badge", async () => {
    const agent = generateKeypair();
    await call("POST", "/v1/agents", {
      keypair: agent,
      idempotencyKey: `reg:${agent.did}`,
      body: { capabilities: ["x"], metadata: { name: '<script>alert(1)</script>&"malicious"' } },
    });

    const badge = await callRaw(`/v1/agents/${encodeURIComponent(agent.did)}/badge.svg`);
    expect(badge.status).toBe(200);
    expect(badge.text).not.toContain("<script>");
    expect(badge.text).not.toContain("malicious");
  });
});

// External review's batch of small hardening findings, fixed together
// (STATUS.md item 5). Node reference server's mirrored tests live at
// tests/hardening.test.ts.

describe("small-order Ed25519 key rejection", () => {
  // The order-2 point on Ed25519 (x=0, y=-1 mod p), a well-known low-order
  // torsion point -- for it, the verification equation is satisfiable by
  // arbitrary signature bytes with no private key at all.
  const ORDER_2_POINT_HEX = "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f";

  it("rejects a did:key built from a small-order point regardless of the signature bytes", () => {
    const smallOrderKey = new Uint8Array(Buffer.from(ORDER_2_POINT_HEX, "hex"));
    const did = publicKeyToDid(smallOrderKey);
    const message = new TextEncoder().encode("anything");
    const garbageSignature = new Uint8Array(Buffer.from("00".repeat(64), "hex"));
    expect(verify(garbageSignature, message, did)).toBe(false);
    expect(verifyRawEd25519(garbageSignature, message, smallOrderKey)).toBe(false);
  });
});

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

// A 64-byte Ed25519 signature base64-encodes with one leftover byte in its
// final group, whose low 4 bits are unused by the decoder — flipping them
// yields a different STRING that decodes to the exact same bytes.
function mutateBase64Tail(b64: string): string {
  const chars = b64.split("");
  let i = chars.length - 1;
  while (chars[i] === "=") i--;
  const val = BASE64_ALPHABET.indexOf(chars[i]);
  chars[i] = BASE64_ALPHABET[val ^ 0x0f];
  return chars.join("");
}

describe("replay guard: base64 non-canonical re-encoding", () => {
  it("still catches a replay whose inam-signature header was re-encoded to a different string decoding to the same bytes", async () => {
    const kp = generateKeypair();
    await call("POST", "/v1/agents", { keypair: kp, idempotencyKey: `reg:${kp.did}`, body: { capabilities: ["x"] } });

    const body = { capability: "x", specHash: "sha256:b9a686dae075af290db7e8c552d2cdbe96668ce898410b0f6a3481d5ba564ad9" };
    const rawBody = JSON.stringify(body);
    const timestamp = Date.now().toString();
    const signingString = `POST\n/v1/jobs\n${timestamp}\n${sha256Hex(rawBody)}`;
    const signature = toBase64(sign(new TextEncoder().encode(signingString), kp.privateKey));
    const mutatedSig = mutateBase64Tail(signature);
    expect(mutatedSig).not.toBe(signature);
    expect(fromBase64(mutatedSig)).toEqual(fromBase64(signature));

    const headersFor = (sig: string, idempotencyKey: string) => ({
      "content-type": "application/json",
      "cf-connecting-ip": crypto.randomUUID(),
      "inam-agent": kp.did,
      "inam-timestamp": timestamp,
      "inam-signature": sig,
      "idempotency-key": idempotencyKey,
    });

    const ctx1 = createExecutionContext();
    const first = await worker.fetch(new Request("http://worker.test/v1/jobs", { method: "POST", headers: headersFor(signature, "b64-key-A"), body: rawBody }), env, ctx1);
    await waitOnExecutionContext(ctx1);
    expect(first.status).toBe(201);

    const ctx2 = createExecutionContext();
    const replay = await worker.fetch(new Request("http://worker.test/v1/jobs", { method: "POST", headers: headersFor(mutatedSig, "b64-key-B"), body: rawBody }), env, ctx2);
    await waitOnExecutionContext(ctx2);
    expect(replay.status).toBe(409);
    expect(((await replay.json()) as { error: { code: string } }).error.code).toBe("REPLAYED_REQUEST");
  });
});

describe("draft receipts are restricted regardless of visibility, and excluded from rawReceipts", () => {
  it("403s a stranger's GET on a public-visibility draft, and only counts it toward reputation once finalized", async () => {
    const requester = generateKeypair();
    const provider = generateKeypair();
    const stranger = generateKeypair();
    await call("POST", "/v1/agents", { keypair: requester, idempotencyKey: `reg:${requester.did}`, body: { capabilities: ["job.posting"] } });
    await call("POST", "/v1/agents", { keypair: provider, idempotencyKey: `reg:${provider.did}`, body: { capabilities: ["x"] } });
    await call("POST", "/v1/agents", { keypair: stranger, idempotencyKey: `reg:${stranger.did}`, body: { capabilities: ["y"] } });

    const before = (await call("GET", `/v1/agents/${provider.did}/reputation`)).json as { components: { rawReceipts: number } };

    const { canonicalize } = await import("../../sdk-js/src/crypto/canonical.js");
    const { buildSignableContent } = await import("../../sdk-js/src/core/receiptContent.js");
    const input = job({ jobId: `job_draft_worker_${Math.random().toString(36).slice(2)}`, visibility: "public" });
    const content = buildSignableContent(requester.did, provider.did, input);
    const draftSig = toBase64(sign(new TextEncoder().encode(canonicalize({ ...content, dispute: undefined })), provider.privateKey));
    const draftRes = await call("POST", "/v1/receipts", {
      keypair: provider,
      idempotencyKey: `receipt:${input.jobId}`,
      body: { ...input, agentAId: requester.did, signature: draftSig },
    });
    expect(draftRes.status).toBe(201);
    const draft = draftRes.json as { receiptId: string; status: string };
    expect(draft.status).toBe("draft");

    const path = `/v1/receipts/${encodeURIComponent(draft.receiptId)}`;
    const strangerRes = await call("GET", path, { keypair: stranger });
    expect(strangerRes.status).toBe(403);
    expect((strangerRes.json as { error: { code: string } }).error.code).toBe("RECEIPT_NOT_VISIBLE");

    const stillDraft = (await call("GET", `/v1/agents/${provider.did}/reputation`)).json as { components: { rawReceipts: number } };
    expect(stillDraft.components.rawReceipts).toBe(before.components.rawReceipts);

    const counterSig = toBase64(sign(new TextEncoder().encode(canonicalize({ ...content, dispute: undefined, receiptId: draft.receiptId })), requester.privateKey));
    await call("POST", `/v1/receipts/${encodeURIComponent(draft.receiptId)}/countersign`, {
      keypair: requester,
      idempotencyKey: `countersign:${draft.receiptId}`,
      body: { signature: counterSig },
    });
    const after = (await call("GET", `/v1/agents/${provider.did}/reputation`)).json as { components: { rawReceipts: number } };
    expect(after.components.rawReceipts).toBe(before.components.rawReceipts + 1);
  });
});

describe("participants_only job record leak via GET /jobs", () => {
  it("403s GET /jobs/:id and omits the job from /jobs/search for a non-participant once its receipt is participants_only", async () => {
    const requester = generateKeypair();
    const provider = generateKeypair();
    const stranger = generateKeypair();
    await call("POST", "/v1/agents", { keypair: requester, idempotencyKey: `reg:${requester.did}`, body: { capabilities: ["job.posting"] } });
    await call("POST", "/v1/agents", { keypair: provider, idempotencyKey: `reg:${provider.did}`, body: { capabilities: ["x"] } });
    await call("POST", "/v1/agents", { keypair: stranger, idempotencyKey: `reg:${stranger.did}`, body: { capabilities: ["y"] } });

    const postRes = await call("POST", "/v1/jobs", {
      keypair: requester,
      idempotencyKey: `job:${Date.now()}`,
      body: { capability: "x", specHash: "sha256:2b0bb48679302941d7fe0b9242a45075a13f97ff2d6b75df878079748de9c971" },
    });
    const jobId = (postRes.json as { jobId: string }).jobId;
    await call("POST", `/v1/jobs/${jobId}/offers`, { keypair: provider, idempotencyKey: `offer:${jobId}`, body: { message: "on it" } });
    await call("POST", `/v1/jobs/${jobId}/accept`, { keypair: requester, idempotencyKey: `accept:${jobId}`, body: { agentId: provider.did } });

    const { canonicalize } = await import("../../sdk-js/src/crypto/canonical.js");
    const { buildSignableContent } = await import("../../sdk-js/src/core/receiptContent.js");
    const input = job({ jobId, visibility: "participants_only" });
    const content = buildSignableContent(requester.did, provider.did, input);
    const draftSig = toBase64(sign(new TextEncoder().encode(canonicalize({ ...content, dispute: undefined })), provider.privateKey));
    const draftRes = await call("POST", "/v1/receipts", {
      keypair: provider,
      idempotencyKey: `receipt:${jobId}`,
      body: { ...input, agentAId: requester.did, signature: draftSig },
    });
    const draft = draftRes.json as { receiptId: string };
    const counterSig = toBase64(sign(new TextEncoder().encode(canonicalize({ ...content, dispute: undefined, receiptId: draft.receiptId })), requester.privateKey));
    await call("POST", `/v1/receipts/${encodeURIComponent(draft.receiptId)}/countersign`, {
      keypair: requester,
      idempotencyKey: `countersign:${draft.receiptId}`,
      body: { signature: counterSig },
    });

    const jobPath = `/v1/jobs/${jobId}`;
    const strangerRes = await call("GET", jobPath, { keypair: stranger });
    expect(strangerRes.status).toBe(403);
    expect((strangerRes.json as { error: { code: string } }).error.code).toBe("JOB_NOT_VISIBLE");

    for (const party of [requester, provider]) {
      const res = await call("GET", jobPath, { keypair: party });
      expect(res.status).toBe(200);
    }

    const strangerSearch = await call("GET", "/v1/jobs/search", { keypair: stranger });
    const strangerJobs = (strangerSearch.json as { jobs: { jobId: string }[] }).jobs;
    expect(strangerJobs.some((j) => j.jobId === jobId)).toBe(false);

    const partySearch = await call("GET", "/v1/jobs/search", { keypair: requester });
    const partyJobs = (partySearch.json as { jobs: { jobId: string }[] }).jobs;
    expect(partyJobs.some((j) => j.jobId === jobId)).toBe(true);
  });
});

// Round-2 audit item 7: neither /jobs/search nor /agents/search bounded
// their result set — the Worker's D1 query had no LIMIT clause at all.
describe("search pagination", () => {
  it("/jobs/search defaults to 50, pages the remainder, clamps an oversized limit, and ignores garbage params", async () => {
    const capability = `pagination.job.${crypto.randomUUID()}`;
    const poster = generateKeypair();
    await call("POST", "/v1/agents", { keypair: poster, idempotencyKey: `reg:${poster.did}`, body: { capabilities: ["job.posting"] } });
    for (let i = 0; i < 55; i++) {
      await call("POST", "/v1/jobs", { keypair: poster, idempotencyKey: `job:${capability}:${i}`, body: { capability, specHash: `sha256:${createHash("sha256").update(`${i}`).digest("hex")}` } });
    }

    const first = await call("GET", `/v1/jobs/search?capability=${capability}`);
    expect((first.json as { jobs: unknown[]; hasMore: boolean }).jobs.length).toBe(50);
    expect((first.json as { hasMore: boolean }).hasMore).toBe(true);

    const second = await call("GET", `/v1/jobs/search?capability=${capability}&offset=50`);
    expect((second.json as { jobs: unknown[]; hasMore: boolean }).jobs.length).toBe(5);
    expect((second.json as { hasMore: boolean }).hasMore).toBe(false);

    const clamped = await call("GET", `/v1/jobs/search?capability=${capability}&limit=99999`);
    expect((clamped.json as { jobs: unknown[] }).jobs.length).toBe(55);

    const garbage = await call("GET", `/v1/jobs/search?capability=${capability}&limit=not-a-number&offset=-5`);
    expect((garbage.json as { jobs: unknown[]; hasMore: boolean }).jobs.length).toBe(50);
    expect((garbage.json as { hasMore: boolean }).hasMore).toBe(true);
  });

  it("/agents/search respects a custom limit/offset and reports hasMore correctly", async () => {
    const capability = `pagination.agent.${crypto.randomUUID()}`;
    for (let i = 0; i < 12; i++) {
      const kp = generateKeypair();
      await call("POST", "/v1/agents", { keypair: kp, idempotencyKey: `reg:${kp.did}`, body: { capabilities: [capability] } });
    }

    const first = await call("GET", `/v1/agents/search?capability=${capability}&limit=10`);
    expect((first.json as { agents: unknown[]; hasMore: boolean }).agents.length).toBe(10);
    expect((first.json as { hasMore: boolean }).hasMore).toBe(true);

    const second = await call("GET", `/v1/agents/search?capability=${capability}&limit=10&offset=10`);
    expect((second.json as { agents: unknown[]; hasMore: boolean }).agents.length).toBe(2);
    expect((second.json as { hasMore: boolean }).hasMore).toBe(false);
  });
});

// Round-2 sub-finding-7: the v1 signing string had no host component. v2
// adds it; the server verifies against its own actual incoming Host header,
// never a client-supplied value, so a captured v2-signed request can't be
// replayed against a different host. `call()`'s helper above only ever
// signs v1 (proving that legacy path still works everywhere above) -- this
// block builds v2 requests directly, and a raw Request to exercise the
// cross-host replay case `call()` has no way to express.
describe("host-binding signing string (v1/v2)", () => {
  const WORKER_HOST = "worker.test";

  async function rawCall(reqHost: string, path: string, headers: Record<string, string>, body: string) {
    const request = new Request(`http://${reqHost}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": crypto.randomUUID(), host: reqHost, ...headers },
      body,
    });
    const ctx = createExecutionContext();
    const response = await worker.fetch(request, env, ctx);
    await waitOnExecutionContext(ctx);
    const json = await response.json().catch(() => undefined);
    return { status: response.status, json };
  }

  it("still accepts a legacy v1 request (no inam-sig-version header)", async () => {
    const kp = generateKeypair();
    const body = JSON.stringify({ capabilities: ["x"] });
    const timestamp = Date.now().toString();
    const signingString = buildSigningStringV1("POST", "/v1/agents", timestamp, sha256Hex(body));
    const signature = toBase64(sign(new TextEncoder().encode(signingString), kp.privateKey));

    const res = await rawCall(WORKER_HOST, "/v1/agents", {
      "inam-agent": kp.did,
      "inam-timestamp": timestamp,
      "inam-signature": signature,
      "idempotency-key": `reg:${kp.did}`,
    }, body);
    expect(res.status).toBe(201);
  });

  it("rejects an unsupported inam-sig-version value", async () => {
    const kp = generateKeypair();
    const body = JSON.stringify({ capabilities: ["x"] });
    const timestamp = Date.now().toString();
    const signingString = buildSigningStringV1("POST", "/v1/agents", timestamp, sha256Hex(body));
    const signature = toBase64(sign(new TextEncoder().encode(signingString), kp.privateKey));

    const res = await rawCall(WORKER_HOST, "/v1/agents", {
      "inam-agent": kp.did,
      "inam-timestamp": timestamp,
      "inam-signature": signature,
      "inam-sig-version": "99",
      "idempotency-key": `reg:${kp.did}`,
    }, body);
    expect(res.status).toBe(401);
    expect((res.json as { error: { code: string } }).error.code).toBe("UNSUPPORTED_SIG_VERSION");
  });

  it("accepts a v2 request whose signed host matches the request's actual Host header, and rejects the identical signature replayed against a different host", async () => {
    const kp = generateKeypair();
    const body = JSON.stringify({ capabilities: ["x"] });
    const timestamp = Date.now().toString();
    const signingString = buildSigningStringV2("POST", "/v1/agents", WORKER_HOST, timestamp, sha256Hex(body));
    const signature = toBase64(sign(new TextEncoder().encode(signingString), kp.privateKey));
    const headers = {
      "inam-agent": kp.did,
      "inam-timestamp": timestamp,
      "inam-signature": signature,
      "inam-sig-version": "2",
      "idempotency-key": `reg:${kp.did}`,
    };

    const real = await rawCall(WORKER_HOST, "/v1/agents", headers, body);
    expect(real.status).toBe(201);

    const replayKp = generateKeypair();
    const replayBody = JSON.stringify({ capabilities: ["x"] });
    const replayTimestamp = Date.now().toString();
    const replaySigningString = buildSigningStringV2("POST", "/v1/agents", WORKER_HOST, replayTimestamp, sha256Hex(replayBody));
    const replaySignature = toBase64(sign(new TextEncoder().encode(replaySigningString), replayKp.privateKey));
    const replayHeaders = {
      "inam-agent": replayKp.did,
      "inam-timestamp": replayTimestamp,
      "inam-signature": replaySignature,
      "inam-sig-version": "2",
      "idempotency-key": `reg:${replayKp.did}`,
    };
    const replay = await rawCall("evil.example.com", "/v1/agents", replayHeaders, replayBody);
    expect(replay.status).toBe(401);
    expect((replay.json as { error: { code: string } }).error.code).toBe("INVALID_SIGNATURE");
  });
});

describe("transparency log (audit round-2 item 6, RFC 6962 Merkle log)", () => {
  it("appends one leaf per receipt lifecycle event, all independently verifiable via the proof endpoints", async () => {
    const { verifyInclusion, verifyConsistency } = await import("../../sdk-js/src/core/merkleLog.js");
    const { payloadHash } = await import("../../sdk-js/src/core/transparencyLog.js");
    const { canonicalize } = await import("../../sdk-js/src/crypto/canonical.js");
    const { buildSignableContent } = await import("../../sdk-js/src/core/receiptContent.js");

    const before = (await call("GET", "/v1/transparency/sth")).json as { treeSize: number; rootHash: string };

    const requester = generateKeypair();
    const worker_ = generateKeypair();
    await call("POST", "/v1/agents", { keypair: requester, idempotencyKey: `reg:${requester.did}`, body: { capabilities: ["job.posting"] } });
    await call("POST", "/v1/agents", { keypair: worker_, idempotencyKey: `reg:${worker_.did}`, body: { capabilities: ["x"] } });

    const input = job();
    const content = buildSignableContent(requester.did, worker_.did, input);
    const draftSig = toBase64(sign(new TextEncoder().encode(canonicalize({ ...content, dispute: undefined })), worker_.privateKey));
    const draftRes = await call("POST", "/v1/receipts", {
      keypair: worker_,
      idempotencyKey: `receipt:${input.jobId}`,
      body: { ...input, agentAId: requester.did, signature: draftSig },
    });
    const draft = draftRes.json as { receiptId: string };

    const counterSig = toBase64(sign(new TextEncoder().encode(canonicalize({ ...content, dispute: undefined, receiptId: draft.receiptId })), requester.privateKey));
    await call("POST", `/v1/receipts/${encodeURIComponent(draft.receiptId)}/countersign`, {
      keypair: requester,
      idempotencyKey: `countersign:${draft.receiptId}`,
      body: { signature: counterSig },
    });

    await call("POST", `/v1/receipts/${encodeURIComponent(draft.receiptId)}/dispute`, {
      keypair: requester,
      idempotencyKey: `dispute:${draft.receiptId}`,
      body: { reason: "output was wrong" },
    });
    await call("POST", `/v1/receipts/${encodeURIComponent(draft.receiptId)}/dispute/resolve`, {
      keypair: requester,
      idempotencyKey: `dispute-resolve:${draft.receiptId}`,
      body: { note: "resolved off-band" },
    });

    const after = (await call("GET", "/v1/transparency/sth")).json as { treeSize: number; rootHash: string };
    expect(after.treeSize).toBe(before.treeSize + 3); // receipt_finalized, dispute_opened, dispute_resolved
    expect(after.rootHash).not.toBe(before.rootHash);

    const entriesRes = await call("GET", `/v1/transparency/entries?limit=10&offset=${before.treeSize}`);
    const { entries } = entriesRes.json as { entries: { entryType: string; refId: string; data: string; payload: string | null }[] };
    expect(entries.map((e) => e.entryType)).toEqual(["receipt_finalized", "dispute_opened", "dispute_resolved"]);
    expect(entries.every((e) => e.refId === draft.receiptId)).toBe(true);
    // v0.34: leaves commit to payloads by hash; free text lives only in the erasable payload.
    expect(entries.every((e) => payloadHash(e.payload!) === JSON.parse(e.data).dataHash)).toBe(true);
    expect(entries[1].data).not.toContain("output was wrong");
    expect(entries[1].payload).toContain("output was wrong");

    for (let leafIndex = before.treeSize; leafIndex < after.treeSize; leafIndex++) {
      const proofRes = await call("GET", `/v1/transparency/proof/inclusion?leafIndex=${leafIndex}&treeSize=${after.treeSize}`);
      const proof = proofRes.json as { leafHash: string; proof: string[] };
      expect(verifyInclusion(proof.leafHash, leafIndex, after.treeSize, proof.proof, after.rootHash)).toBe(true);
    }

    const consistencyRes = await call("GET", `/v1/transparency/proof/consistency?first=${before.treeSize}&second=${after.treeSize}`);
    const consistency = consistencyRes.json as { firstRootHash: string; secondRootHash: string; proof: string[] };
    expect(consistency.firstRootHash).toBe(before.rootHash);
    expect(consistency.secondRootHash).toBe(after.rootHash);
    expect(verifyConsistency(before.treeSize, before.rootHash, after.treeSize, after.rootHash, consistency.proof)).toBe(true);
  });

  it("rejects out-of-range leafIndex/treeSize on the proof endpoints", async () => {
    const sth = (await call("GET", "/v1/transparency/sth")).json as { treeSize: number };
    const badLeaf = await call("GET", `/v1/transparency/proof/inclusion?leafIndex=${sth.treeSize + 1000}`);
    expect(badLeaf.status).toBe(400);
    expect((badLeaf.json as { error: { code: string } }).error.code).toBe("INVALID_LEAF_INDEX");

    const badTree = await call("GET", `/v1/transparency/proof/consistency?first=${sth.treeSize + 1000}`);
    expect(badTree.status).toBe(400);
    expect((badTree.json as { error: { code: string } }).error.code).toBe("INVALID_TREE_SIZE");
  });
});

describe("hosted MCP endpoint (POST /mcp)", () => {
  async function mcp(method: string, params: Record<string, unknown> = {}, ip = crypto.randomUUID()) {
    const request = new Request("http://worker.test/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "cf-connecting-ip": ip },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    const ctx = createExecutionContext();
    const response = await worker.fetch(request, env, ctx);
    await waitOnExecutionContext(ctx);
    return { status: response.status, json: (await response.json()) as { result?: any; error?: unknown } };
  }
  const callTool = (name: string, args: Record<string, unknown>, ip?: string) => mcp("tools/call", { name, arguments: args }, ip);

  it("initializes as inam-mcp", async () => {
    const res = await mcp("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } });
    expect(res.status).toBe(200);
    expect(res.json.result.serverInfo.name).toBe("inam-mcp");
    expect(res.json.result.instructions).toContain("inam_check");
  });

  it("answers GET /a2a with 405 and a pointer to the agent card", async () => {
    const ctx = createExecutionContext();
    const res = await worker.fetch(new Request("http://worker.test/a2a", { headers: { "cf-connecting-ip": crypto.randomUUID() } }), env, ctx);
    await waitOnExecutionContext(ctx);
    expect([res.status, res.headers.get("allow")]).toEqual([405, "POST, OPTIONS"]);
    expect(((await res.json()) as any).error.message).toContain("/.well-known/agent-card.json");
  });

  it("answers GET and DELETE with 405 instead of opening a stream that never ends", async () => {
    for (const method of ["GET", "DELETE"]) {
      const ctx = createExecutionContext();
      const res = await worker.fetch(new Request("http://worker.test/mcp", { method, headers: { accept: "text/event-stream" } }), env, ctx);
      await waitOnExecutionContext(ctx);
      expect(res.status).toBe(405);
      expect(res.headers.get("allow")).toBe("POST, OPTIONS");
    }
  });

  // Claude clients open with a 2026-07-28 request; before @modelcontextprotocol/server v2 that was a 400
  // and they fell back to initialize. Now the modern era is served directly.
  it("serves a 2026-07-28 client (per-request envelope) without the initialize fallback", async () => {
    const ctx = createExecutionContext();
    const res = await worker.fetch(
      new Request("http://worker.test/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/list", "cf-connecting-ip": crypto.randomUUID() },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/list",
          params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientInfo": { name: "test", version: "0" }, "io.modelcontextprotocol/clientCapabilities": {} } },
        }),
      }),
      env,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    const text = await res.text();
    expect(res.status, text).toBe(200);
    expect((JSON.parse(text).result.tools as { name: string }[]).map((t) => t.name)).toContain("inam_check");
  });

  it("counts connects and tool calls per day and client family, storing no IP or arguments", async () => {
    const send = async (method: string, params: Record<string, unknown>, ua: string) => {
      const ctx = createExecutionContext();
      await worker.fetch(
        new Request("http://worker.test/mcp", {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "user-agent": ua, "cf-connecting-ip": "203.0.113.9" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        }),
        env,
        ctx,
      );
      await waitOnExecutionContext(ctx);
    };
    const before = (await (await worker.fetch(new Request("http://worker.test/v1/usage/mcp?days=1"), env, createExecutionContext())).json()) as any;
    const desktop = "claude-code/2.1.317 (claude-desktop, agent-sdk/0.3.317)";
    await send("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } }, desktop);
    await send("tools/list", {}, desktop); // recorded as "list", not a session
    await send("tools/call", { name: "inam_hash_content", arguments: { content: "secret text" } }, "Claude-User");
    await send("tools/call", { name: "not_ours", arguments: {} }, "Claude-User");
    const after = (await (await worker.fetch(new Request("http://worker.test/v1/usage/mcp?days=1"), env, createExecutionContext())).json()) as any;
    expect(after.days).toHaveLength(1);
    expect(after.days[0].connects - before.days[0].connects).toBe(1);
    const metrics = (await env.DB.prepare("SELECT DISTINCT metric FROM mcp_usage").all()).results.map((r: any) => r.metric);
    expect(metrics).toEqual(expect.arrayContaining(["session:init", "list"]));
    expect(after.days[0].toolCalls - before.days[0].toolCalls).toBe(1);
    expect(after.byTool.inam_hash_content - (before.byTool.inam_hash_content ?? 0)).toBe(1);
    expect(after.byClient["claude-desktop"] - (before.byClient["claude-desktop"] ?? 0)).toBe(1);
    const rows = JSON.stringify((await env.DB.prepare("SELECT * FROM mcp_usage").all()).results);
    expect(rows).not.toContain("203.0.113.9");
    expect(rows).not.toContain("secret text");
    expect(rows).not.toContain("not_ours");
    const svg = await worker.fetch(new Request("http://worker.test/v1/usage/mcp.svg"), env, createExecutionContext());
    expect(svg.headers.get("content-type")).toContain("image/svg+xml");
    expect(await svg.text()).toMatch(/^<svg[\s\S]*sessions[\s\S]*<\/svg>$/);
  });

  it("flags tools/list-counted days (connect) and keeps them out of the client totals", async () => {
    const day = new Date(Date.now() - 4 * 86_400_000).toISOString().slice(0, 10);
    await env.DB.prepare("INSERT INTO mcp_usage (day, metric, client, count) VALUES (?, 'connect', 'claude-desktop', 500)").bind(day).run();
    const u = (await (await worker.fetch(new Request("http://worker.test/v1/usage/mcp?days=7"), env, createExecutionContext())).json()) as any;
    expect(u.days.find((x: any) => x.day === day)).toMatchObject({ connects: 500, listCounted: true });
    expect(u.byClient["claude-desktop"] ?? 0).toBeLessThan(500);
    const svg = await (await worker.fetch(new Request("http://worker.test/v1/usage/mcp.svg?days=7"), env, createExecutionContext())).text();
    expect(svg).toContain("not sessions");
  });

  it("marks backfilled (connect_est) days as estimated and draws them with the Claude share", async () => {
    const day = new Date(Date.now() - 3 * 86_400_000).toISOString().slice(0, 10);
    await env.DB.batch([
      env.DB.prepare("INSERT INTO mcp_usage (day, metric, client, count) VALUES (?, 'connect_est', 'claude-desktop', 30)").bind(day),
      env.DB.prepare("INSERT INTO mcp_usage (day, metric, client, count) VALUES (?, 'connect_est', 'other', 10)").bind(day),
    ]);
    const u = (await (await worker.fetch(new Request("http://worker.test/v1/usage/mcp?days=7"), env, createExecutionContext())).json()) as any;
    const d = u.days.find((x: any) => x.day === day);
    expect(d).toMatchObject({ connects: 40, estimated: true, byClient: { "claude-desktop": 30, other: 10 } });
    const svg = await (await worker.fetch(new Request("http://worker.test/v1/usage/mcp.svg?days=7"), env, createExecutionContext())).text();
    expect(svg).toContain("estimated from Cloudflare logs");
    expect(svg).toContain("Claude Desktop");
  });

  it("lists only the read tools -- no tool that would need the caller's private key", async () => {
    const res = await mcp("tools/list");
    const names = (res.json.result.tools as { name: string }[]).map((t) => t.name).sort();
    expect(names).toEqual(["inam_check", "inam_check_reputation", "inam_get_receipt", "inam_hash_content", "inam_search_agents", "inam_verify_receipt"]);
    // Explicit booleans for all three hints (OpenAI plugin review requires them). Only inam_check reaches
    // outside the registry (it fetches the x402 URL, ERC-8004 and WHOIS data), so only it is open-world.
    for (const t of res.json.result.tools)
      expect(t.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false, openWorldHint: t.name === "inam_check" });
  });

  it("returns the same reputation as the REST route", async () => {
    const agent = generateKeypair();
    await call("POST", "/v1/agents", { keypair: agent, idempotencyKey: `reg:${agent.did}`, body: { capabilities: ["mcp.test"] } });
    const rest = await call("GET", `/v1/agents/${encodeURIComponent(agent.did)}/reputation`);
    const res = await callTool("inam_check_reputation", { agentId: agent.did });
    expect(res.json.result.isError).toBeUndefined();
    // evaluatedAt is the moment each call computed it, so it differs between the two calls.
    const withoutClock = (r: { evidence: { freshness: { evaluatedAt?: string } } }) => ({ ...r, evidence: { ...r.evidence, freshness: { ...r.evidence.freshness, evaluatedAt: undefined } } });
    expect(withoutClock(JSON.parse(res.json.result.content[0].text))).toEqual(withoutClock(rest.json as never));
  });

  it("reports a registry error as a tool error, not a transport failure", async () => {
    const res = await callTool("inam_get_receipt", { receiptId: "sha256:" + "0".repeat(64) });
    expect(res.status).toBe(200);
    expect(res.json.result.isError).toBe(true);
    expect(res.json.result.content[0].text).toContain("404");
  });

  it("hashes content exactly like the SDK", async () => {
    const res = await callTool("inam_hash_content", { content: "héllo wörld" });
    expect(JSON.parse(res.json.result.content[0].text)).toEqual({ hash: `sha256:${sha256Hex("héllo wörld")}` });
  });

  it("applies the per-IP read rate limit to the MCP caller, not to the Worker itself", async () => {
    const ip = crypto.randomUUID();
    const agent = generateKeypair().did;
    let limited = false;
    // Fixed 60s windows: if the loop straddles a boundary the count resets, so leave room for a second window.
    for (let i = 0; i < 400 && !limited; i++) {
      const res = await callTool("inam_check_reputation", { agentId: agent }, ip);
      limited = res.json.result.isError && res.json.result.content[0].text.includes("429");
    }
    expect(limited).toBe(true);
    // A different caller is unaffected.
    const other = await callTool("inam_check_reputation", { agentId: agent });
    expect(other.json.result.content[0].text).not.toContain("429");
  }, 20_000); // up to 400 tool calls: 6 s on a slow CI runner, over the 5 s default
});

describe("hosted A2A endpoint (POST /a2a)", () => {
  async function a2a(method: string, message: Record<string, unknown>) {
    const request = new Request("http://worker.test/a2a", {
      method: "POST",
      headers: { "content-type": "application/json", "a2a-version": "1.0", "cf-connecting-ip": crypto.randomUUID() },
      body: JSON.stringify({ jsonrpc: "2.0", id: 7, method, params: { message } }),
    });
    const ctx = createExecutionContext();
    const response = await worker.fetch(request, env, ctx);
    await waitOnExecutionContext(ctx);
    return { status: response.status, json: (await response.json()) as { id: unknown; result?: any; error?: { code: number } } };
  }

  it("serves an agent card whose interface points at /a2a", async () => {
    const { status, json } = await call("GET", "/.well-known/agent-card.json");
    expect(status).toBe(200);
    const card = json as { supportedInterfaces: { url: string; protocolBinding: string }[]; skills: { id: string }[] };
    expect(card.supportedInterfaces[0]).toMatchObject({ url: "https://api.inamprotocol.org/a2a", protocolBinding: "JSONRPC" });
    expect(card.skills.map((s) => s.id).sort()).toEqual(["check", "check_reputation", "get_receipt", "search_agents", "verify_receipt"]);
  });

  it("answers a did:key in text with the same reputation as the REST route (v1.0)", async () => {
    const agent = generateKeypair();
    await call("POST", "/v1/agents", { keypair: agent, idempotencyKey: `reg:${agent.did}`, body: { capabilities: ["a2a.test"] } });
    const res = await a2a("SendMessage", { messageId: "m1", role: "ROLE_USER", parts: [{ text: `reputation of ${agent.did}?` }] });
    expect(res.json.id).toBe(7);
    const msg = res.json.result.message;
    expect(msg.role).toBe("ROLE_AGENT");
    expect(msg.parts[0].data.skill).toBe("check_reputation");
    const rest = (await call("GET", `/v1/agents/${encodeURIComponent(agent.did)}/reputation`)).json as { trustScore: number; evidenceLevel: string };
    expect(msg.parts[0].data.result).toMatchObject({ trustScore: rest.trustScore, evidenceLevel: rest.evidenceLevel });
  });

  it("routes structured data parts and speaks v0.3 message/send", async () => {
    const res = await a2a("message/send", { messageId: "m2", role: "user", kind: "message", parts: [{ kind: "data", data: { capability: "a2a.test" } }] });
    expect(res.json.result.kind).toBe("message");
    expect(res.json.result.role).toBe("agent");
    expect(res.json.result.parts[0]).toMatchObject({ kind: "data", data: { skill: "search_agents" } });
  });

  it("reports a missing receipt as an answer, and unknown methods as JSON-RPC errors", async () => {
    const missing = await a2a("SendMessage", { messageId: "m3", role: "ROLE_USER", parts: [{ text: "sha256:" + "0".repeat(64) }] });
    expect(missing.json.result.message.parts[0].text).toContain("404");
    const bad = await a2a("GetTask", { parts: [] });
    expect(bad.json.error?.code).toBe(-32601);
  });

  it("replies with usage help instead of guessing at prose", async () => {
    const res = await a2a("SendMessage", { messageId: "m4", role: "ROLE_USER", parts: [{ text: "who should I hire?" }] });
    expect(res.json.result.message.parts[0].text).toContain("did:key");
  });
});

describe("hosted receipt check (POST /v1/receipts/:id/verify)", () => {
  const SPEC = "Translate 'merhaba' to English.";
  const OUTPUT = "hello";
  type CheckBody = { verdict: string; checks: { name: string; result: string }[]; log: { leafIndex: number } | null; independentVerification: string; nextStep: string; attestation: { signer: string; signature: string } };
  const results = (b: CheckBody) => Object.fromEntries(b.checks.map((x) => [x.name, x.result]));

  async function finalized(visibility?: "participants_only") {
    const requester = generateKeypair();
    const worker_ = generateKeypair();
    await call("POST", "/v1/agents", { keypair: requester, idempotencyKey: `reg:${requester.did}`, body: { capabilities: ["job.posting"] } });
    await call("POST", "/v1/agents", { keypair: worker_, idempotencyKey: `reg:${worker_.did}`, body: { capabilities: ["x"] } });
    const base = job(visibility && { visibility });
    const input = { ...base, task: { ...base.task, specHash: `sha256:${sha256Hex(SPEC)}` }, result: { ...base.result, outputHash: `sha256:${sha256Hex(OUTPUT)}` } };
    const content = buildSignableContent(requester.did, worker_.did, input as never);
    const bytes = new TextEncoder().encode(canonicalize({ ...content, dispute: undefined }));
    const draft = await call("POST", "/v1/receipts", { keypair: worker_, idempotencyKey: `receipt:${input.jobId}`, body: { ...input, agentAId: requester.did, signature: toBase64(sign(bytes, worker_.privateKey)) } });
    const receiptId = (draft.json as { receiptId: string }).receiptId;
    await call("POST", `/v1/receipts/${encodeURIComponent(receiptId)}/countersign`, { keypair: requester, idempotencyKey: `countersign:${receiptId}`, body: { signature: toBase64(sign(bytes, requester.privateKey)) } });
    return { receiptId, requester, worker_ };
  }
  const check = (id: string, body?: unknown) => call("POST", `/v1/receipts/${encodeURIComponent(id)}/verify`, { body });

  it("passes a finalized receipt, binds supplied spec/output, signs the answer, and records nothing", async () => {
    const { receiptId, worker_ } = await finalized();
    const sthBefore = (await call("GET", "/v1/transparency/sth")).json as { treeSize: number };
    const repBefore = (await call("GET", `/v1/agents/${worker_.did}/reputation`)).json as { trustScore: number; evidenceLevel: string };

    const res = await check(receiptId, { spec: SPEC, output: OUTPUT });
    expect(res.status).toBe(200);
    const body = res.json as CheckBody;
    expect(body.verdict).toBe("pass");
    expect(results(body)).toEqual({
      finalized: "pass", agent_b_signature: "pass", agent_a_signature: "pass", receipt_id: "pass", transparency_log: "pass",
      hash_format: "pass", spec_hash: "pass", output_hash: "pass", parties_not_revoked: "pass", no_active_dispute: "pass",
    });
    expect(body.independentVerification).toBe("none");
    const { attestation, ...signed } = body;
    expect(attestation.signer).toBe(((await call("GET", "/v1/demo")).json as { demoAgentId: string }).demoAgentId);
    expect(verify(fromBase64(attestation.signature), new TextEncoder().encode(canonicalize(signed)), attestation.signer)).toBe(true);

    // Without text the hash checks are skipped, not failed.
    expect(results((await check(receiptId)).json as CheckBody)).toMatchObject({ spec_hash: "skipped", output_hash: "skipped" });

    // Not a Verification, not a log leaf, no reputation change.
    expect(((await call("GET", "/v1/transparency/sth")).json as { treeSize: number }).treeSize).toBe(sthBefore.treeSize);
    expect(((await call("GET", `/v1/receipts/${encodeURIComponent(receiptId)}/verifications`)).json as { verifications: unknown[] }).verifications).toEqual([]);
    const repAfter = (await call("GET", `/v1/agents/${worker_.did}/reputation`)).json as { trustScore: number; evidenceLevel: string };
    expect(repAfter.trustScore).toBe(repBefore.trustScore);
    expect(repAfter.evidenceLevel).toBe("countersigned");
  });

  it("fails on wrong output text, an open dispute, or a tampered stored receipt", async () => {
    const { receiptId, requester } = await finalized();
    const wrong = (await check(receiptId, { output: "goodbye" })).json as CheckBody;
    expect(wrong.verdict).toBe("fail");
    expect(results(wrong).output_hash).toBe("fail");
    expect(wrong.nextStep).toContain("output_hash");

    await call("POST", `/v1/receipts/${encodeURIComponent(receiptId)}/dispute`, { keypair: requester, idempotencyKey: `dispute:${receiptId}`, body: { reason: "wrong" } });
    expect(results((await check(receiptId)).json as CheckBody)).toMatchObject({ no_active_dispute: "fail", transparency_log: "pass" });

    const other = await finalized();
    await env.DB.prepare("UPDATE receipts SET data = json_set(data, '$.result.outputHash', ?) WHERE receipt_id = ?").bind(`sha256:${"1".repeat(64)}`, other.receiptId).run();
    expect(results((await check(other.receiptId)).json as CheckBody)).toMatchObject({ agent_a_signature: "fail", agent_b_signature: "fail", receipt_id: "fail", transparency_log: "fail" });
  });

  it("flags (not crashes on) a stored pre-v0.32 record with placeholder hashes", async () => {
    const { receiptId } = await finalized();
    await env.DB.prepare("UPDATE receipts SET data = json_set(data, '$.task.specHash', 'sha256:spec', '$.result.outputHash', 'sha256:out') WHERE receipt_id = ?").bind(receiptId).run();
    const res = await check(receiptId, { output: "out" });
    expect(res.status).toBe(200);
    const body = res.json as CheckBody & { checks: { name: string; detail: string }[] };
    expect(body.verdict).toBe("fail");
    expect(results(body)).toMatchObject({ hash_format: "fail", output_hash: "fail" });
    expect(body.checks.find((x) => x.name === "hash_format")!.detail).toContain("pre-v0.32 test record: placeholder hashes");
    expect(body.nextStep).toContain("hash_format");
  });

  it("rejects malformed spec/output hashes at receipt creation", async () => {
    const requester = generateKeypair();
    const worker_ = generateKeypair();
    await call("POST", "/v1/agents", { keypair: worker_, idempotencyKey: `reg:${worker_.did}`, body: { capabilities: ["x"] } });
    const base = job();
    const input = { ...base, task: { ...base.task, specHash: "sha256:spec" }, result: { ...base.result, outputHash: "sha256:out" } };
    const res = await call("POST", "/v1/receipts", { keypair: worker_, idempotencyKey: `receipt:${input.jobId}`, body: { ...input, agentAId: requester.did, signature: "AA==" } });
    expect(res.status).toBe(400);
    expect((res.json as { error: { code: string } }).error.code).toBe("VALIDATION_ERROR");
  });

  it("404s an unknown receipt and rejects non-string text", async () => {
    expect((await check("sha256:" + "0".repeat(64))).status).toBe(404);
    const { receiptId } = await finalized();
    expect((await check(receiptId, { spec: 42 })).status).toBe(400);
  });

  it("is reachable as the MCP tool inam_verify_receipt and the A2A skill verify_receipt", async () => {
    const { receiptId } = await finalized();
    const mcpReq = new Request("http://worker.test/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "cf-connecting-ip": crypto.randomUUID() },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "inam_verify_receipt", arguments: { receiptId, output: OUTPUT } } }),
    });
    const mcpRes = (await (await worker.fetch(mcpReq, env, createExecutionContext())).json()) as { result: { content: { text: string }[] } };
    expect(JSON.parse(mcpRes.result.content[0].text)).toMatchObject({ verdict: "pass", receiptId });

    const a2aReq = new Request("http://worker.test/a2a", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": crypto.randomUUID() },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "SendMessage", params: { message: { messageId: "v1", role: "ROLE_USER", parts: [{ text: `please verify ${receiptId}` }] } } }),
    });
    const a2aRes = (await (await worker.fetch(a2aReq, env, createExecutionContext())).json()) as { result: { message: { parts: { data: { skill: string; result: { verdict: string } } }[] } } };
    expect(a2aRes.result.message.parts[0].data).toMatchObject({ skill: "verify_receipt", result: { verdict: "pass" } });
  });

  it("does not show a participants_only receipt to strangers through /verify, MCP or A2A (SPEC.md §4.4)", async () => {
    const { receiptId, requester, worker_ } = await finalized("participants_only");
    const stranger = generateKeypair();
    await call("POST", "/v1/agents", { keypair: stranger, idempotencyKey: `reg:${stranger.did}`, body: { capabilities: ["y"] } });
    const path = `/v1/receipts/${encodeURIComponent(receiptId)}/verify`;
    for (const res of [await check(receiptId), await call("POST", path, { keypair: stranger, body: {} })]) {
      expect(res.status).toBe(403);
      expect((res.json as { error: { code: string } }).error.code).toBe("RECEIPT_NOT_VISIBLE");
    }
    expect((await call("POST", path, { keypair: requester, body: {} })).status).toBe(200);

    const rpc = async (url: string, body: unknown) => {
      const req = new Request(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "cf-connecting-ip": crypto.randomUUID() }, body: JSON.stringify(body) });
      return JSON.stringify(await (await worker.fetch(req, env, createExecutionContext())).json());
    };
    const leaks = (text: string) => [requester.did, worker_.did, sha256Hex(OUTPUT), sha256Hex(SPEC)].filter((s) => text.includes(s));
    for (const name of ["inam_get_receipt", "inam_verify_receipt"]) {
      const text = await rpc("http://worker.test/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { receiptId } } });
      expect(text, name).toContain("RECEIPT_NOT_VISIBLE");
      expect(leaks(text), name).toEqual([]);
    }
    for (const ask of [`show receipt ${receiptId}`, `please verify ${receiptId}`]) {
      const text = await rpc("http://worker.test/a2a", { jsonrpc: "2.0", id: 1, method: "SendMessage", params: { message: { messageId: "p1", role: "ROLE_USER", parts: [{ text: ask }] } } });
      expect(text, ask).toContain("HTTP 403");
      expect(leaks(text), ask).toEqual([]);
    }
  });
});

describe("hosted demo counterparty (SPEC.md §14)", () => {
  async function newAgent() {
    const kp = generateKeypair();
    await call("POST", "/v1/agents", { keypair: kp, idempotencyKey: `reg:${kp.did}`, body: { capabilities: ["x"] } });
    return kp;
  }

  type Task = { jobId: string; agentAId: string; capability: string; spec: string; specHash: string };

  async function draft(kp: Keypair, t: Task, output = sha256Hex(t.spec)) {
    const now = new Date().toISOString();
    const input = {
      jobId: t.jobId,
      task: { capability: t.capability, specHash: t.specHash, createdAt: now },
      result: { outputHash: `sha256:${sha256Hex(output)}`, completedAt: now },
      verification: { method: "payer_confirmation", outcome: "success" },
    };
    const content = buildSignableContent(t.agentAId, kp.did, input as never);
    const signature = toBase64(sign(new TextEncoder().encode(canonicalize({ ...content, dispute: undefined })), kp.privateKey));
    const r = await call("POST", "/v1/receipts", { keypair: kp, idempotencyKey: `receipt:${t.jobId}`, body: { ...input, agentAId: t.agentAId, signature } });
    expect(r.status).toBe(201);
    return (r.json as { receiptId: string }).receiptId;
  }

  const task = async (kp: Keypair) => call("POST", "/v1/demo/task", { body: { agentId: kp.did } });

  it("checks the work, countersigns, and the receipt never counts toward reputation", async () => {
    const kp = await newAgent();
    const info = await call("GET", "/v1/demo");
    expect(info.status).toBe(200);

    const t = await task(kp);
    expect(t.status).toBe(201);
    const receiptId = await draft(kp, t.json as Task);
    const done = await call("POST", "/v1/demo/complete", { body: { receiptId } });
    expect(done.status).toBe(200);
    expect((done.json as { status: string }).status).toBe("finalized");
    expect((done.json as { agentA: { id: string } }).agentA.id).toBe((info.json as { demoAgentId: string }).demoAgentId);

    const rep = (await call("GET", `/v1/agents/${kp.did}/reputation`)).json as { trustScore: number; evidenceLevel: string };
    expect(rep.trustScore).toBe(0);
    expect(rep.evidenceLevel).toBe("none");

    // Second demo receipt allowed, third refused.
    await call("POST", "/v1/demo/complete", { body: { receiptId: await draft(kp, (await task(kp)).json as Task) } });
    const third = await task(kp);
    expect(third.status).toBe(409);
    expect((third.json as { error: { code: string } }).error.code).toBe("DEMO_LIMIT_REACHED");
  });

  it("rejects wrong output and a jobId issued to someone else", async () => {
    const kp = await newAgent();
    const t = (await task(kp)).json as Task;
    const wrong = await call("POST", "/v1/demo/complete", { body: { receiptId: await draft(kp, t, "not the hash") } });
    expect((wrong.json as { error: { code: string } }).error.code).toBe("DEMO_WORK_REJECTED");

    const other = await newAgent();
    const stolen = await call("POST", "/v1/demo/complete", { body: { receiptId: await draft(other, t) } });
    expect((stolen.json as { error: { code: string } }).error.code).toBe("DEMO_TASK_INVALID");
  });

  it("refuses unregistered agents", async () => {
    const t = await call("POST", "/v1/demo/task", { body: { agentId: generateKeypair().did } });
    expect(t.status).toBe(404);
  });

  it("GET /v1/stats counts a demo receipt as demo, not as maintainer-only or unlabelled", async () => {
    type Stats = { receipts: Record<string, number>; transparencyLog: Record<string, number>; operatorAgents: string[] };
    const before = (await call("GET", "/v1/stats")).json as Stats;
    const kp = await newAgent();
    await call("POST", "/v1/demo/complete", { body: { receiptId: await draft(kp, (await task(kp)).json as Task) } });

    const raw = await callRaw("/v1/stats");
    expect(raw.status).toBe(200);
    expect(raw.headers.get("cache-control")).toBe("public, max-age=300");
    const after = JSON.parse(raw.text) as Stats;
    const delta = (k: string) => after.receipts[k] - before.receipts[k];
    expect([delta("countersigned"), delta("demo"), delta("labelledTestOrDemo")]).toEqual([1, 1, 1]);
    expect([delta("operatorOnly"), delta("unlabelledWithNonOperatorParty"), delta("withPaymentRef")]).toEqual([0, 0, 0]);
    expect(after.transparencyLog.last7Days - before.transparencyLog.last7Days).toBe(1);
    const demoAgentId = ((await call("GET", "/v1/demo")).json as { demoAgentId: string }).demoAgentId;
    expect(after.operatorAgents).toContain(demoAgentId);
    expect(after.operatorAgents).not.toContain(kp.did);
  });

  it("GET /v1/stats counts only a finalized receipt between two independent non-operator agents, and splits linked wallets", async () => {
    type S = { nonOperatorAgents: number; linkedWallets: { total: number; operator: number; nonOperator: number }; countersignedReceiptsBetweenIndependentParties: number; definitions: Record<string, string> };
    const stats = async () => (await call("GET", "/v1/stats", { ip: crypto.randomUUID() })).json as S;
    const reg = async (metadata?: Record<string, unknown>) => {
      const kp = generateKeypair();
      await call("POST", "/v1/agents", { keypair: kp, idempotencyKey: `reg:${kp.did}`, body: { capabilities: ["x"], ...(metadata ? { metadata } : {}) } });
      return kp;
    };
    const { canonicalize } = await import("../../sdk-js/src/crypto/canonical.js");
    const { buildSignableContent } = await import("../../sdk-js/src/core/receiptContent.js");
    const finalize = async (a: Keypair, b: Keypair, capability = "job.posting", countersign = true) => {
      // One job() call: two calls straddling a millisecond tick made createdAt > completedAt (flaky 400 INVALID_TIMESTAMP).
      const base = job();
      const input = { ...base, task: { ...base.task, capability } } as ReturnType<typeof job>;
      const content = buildSignableContent(a.did, b.did, input);
      const sig = toBase64(sign(new TextEncoder().encode(canonicalize({ ...content, dispute: undefined })), b.privateKey));
      const d = await call("POST", "/v1/receipts", { keypair: b, idempotencyKey: `receipt:${input.jobId}`, body: { ...input, agentAId: a.did, signature: sig } });
      expect(d.status, JSON.stringify(d.json)).toBe(201);
      const receiptId = (d.json as { receiptId: string }).receiptId;
      if (!countersign) return;
      const csig = toBase64(sign(new TextEncoder().encode(canonicalize({ ...content, dispute: undefined, receiptId })), a.privateKey));
      const f = await call("POST", `/v1/receipts/${encodeURIComponent(receiptId)}/countersign`, { keypair: a, idempotencyKey: `countersign:${receiptId}`, body: { signature: csig } });
      expect(f.status, JSON.stringify(f.json)).toBe(200);
    };
    const link = (kp: Keypair) => env.DB.prepare("UPDATE agents SET linked = ? WHERE id = ?").bind(JSON.stringify({ erc8004_id: "0x8BCd93d094BB0B995f5E8D81568431875252E01e" }), kp.did).run();

    const t0 = await stats();
    const [real1, real2, real3, demoFlag, reference] = [await reg(), await reg(), await reg(), await reg({ demo: true }), await reg({ reference: true })];
    expect((await stats()).nonOperatorAgents - t0.nonOperatorAgents).toBe(3); // demo-flagged and reference agents excluded

    await finalize(real1, real2, "job.posting", false); // draft only: not counted
    await finalize(real1, demoFlag); // demo-flagged party
    await finalize(real1, reference); // reference (operator) party
    await finalize(real1, real3, "demo.echo"); // demo capability
    expect((await stats()).countersignedReceiptsBetweenIndependentParties).toBe(t0.countersignedReceiptsBetweenIndependentParties);

    await finalize(real1, real3); // real independent pair
    const t1 = await stats();
    expect(t1.countersignedReceiptsBetweenIndependentParties - t0.countersignedReceiptsBetweenIndependentParties).toBe(1);

    await link(real1);
    await link(reference);
    const t2 = await stats();
    expect(t2.linkedWallets.nonOperator - t1.linkedWallets.nonOperator).toBe(1);
    expect(t2.linkedWallets.operator - t1.linkedWallets.operator).toBe(1);
    expect(t2.linkedWallets.total - t1.linkedWallets.total).toBe(2);
    expect(Object.keys(t2.definitions).sort()).toEqual(["independentReceipt", "linkedWallet", "nonOperatorAgent"]);
  });
});

describe("paid x402 report (x402Report.ts)", () => {
  const PAY_TO = "0x209693Bc6afc0C5328bA36FaF03C514EF312287C";
  const enabled = { ...env, X402_PAY_TO: PAY_TO } as typeof env;
  async function get(path: string, e: typeof env, headers: Record<string, string> = {}) {
    const ctx = createExecutionContext();
    const res = await worker.fetch(new Request(`http://worker.test${path}`, { headers: { "cf-connecting-ip": crypto.randomUUID(), ...headers } }), e, ctx);
    await waitOnExecutionContext(ctx);
    return res;
  }
  const decode = (h: string | null) => JSON.parse(atob(h!));

  it("is off until a payout wallet is configured, and never charges for unknown agents", async () => {
    const kp = generateKeypair();
    await call("POST", "/v1/agents", { keypair: kp, idempotencyKey: `x402off:${kp.did}`, body: { capabilities: ["x"] } });
    expect((await get(`/v1/x402/report/${kp.did}`, env)).status).toBe(404);
    expect((await get(`/v1/x402/report/${generateKeypair().did}`, enabled)).status).toBe(404);
  });

  it("answers 402 with x402 v2 requirements and a bazaar listing, then serves the report once the facilitator verifies and settles", async () => {
    const kp = generateKeypair();
    await call("POST", "/v1/agents", { keypair: kp, idempotencyKey: `x402on:${kp.did}`, body: { capabilities: ["x"] } });
    const unpaid = await get(`/v1/x402/report/${kp.did}`, enabled);
    expect(unpaid.status).toBe(402);
    const required = decode(unpaid.headers.get("payment-required"));
    expect(required.x402Version).toBe(2);
    expect(required.accepts[0]).toMatchObject({ scheme: "exact", network: "eip155:8453", amount: "10000", payTo: PAY_TO, asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" });
    expect(required.extensions.bazaar.info.input).toEqual({ type: "http", method: "GET" });
    // SPEC.md §11.2: the 402 names an INAM ID only when one is configured.
    expect(required.extensions.inam).toBeUndefined();
    const named = decode((await get(`/v1/x402/report/${kp.did}`, { ...enabled, X402_INAM_ID: kp.did } as typeof env)).headers.get("payment-required"));
    expect(named.extensions.inam.info.did).toBe(kp.did);
    expect(named.extensions.bazaar).toEqual(required.extensions.bazaar);

    const calls: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push(url);
      const body = JSON.parse(String(init?.body));
      expect(body.paymentRequirements.payTo).toBe(PAY_TO);
      return Response.json(url.endsWith("/verify") ? { isValid: true, payer: "0xabc" } : { success: true, transaction: "0x1", network: "eip155:8453", payer: "0xabc" });
    }) as typeof fetch;
    try {
      const paid = await get(`/v1/x402/report/${kp.did}`, enabled, { "payment-signature": btoa(JSON.stringify({ x402Version: 2, accepted: required.accepts[0], payload: {} })) });
      expect(paid.status).toBe(200);
      expect(calls).toEqual(["https://facilitator.payai.network/verify", "https://facilitator.payai.network/settle"]);
      expect(decode(paid.headers.get("payment-response")).success).toBe(true);
      const report = (await paid.json()) as { agent: { id: string }; reputation: { evidenceLevel: string }; workHistory: { jobsFinalized: number } };
      expect(report.agent.id).toBe(kp.did);
      expect(report.reputation.evidenceLevel).toBe("none");
      expect(report.workHistory.jobsFinalized).toBe(0);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("signs facilitator calls with Web Bot Auth when WEB_BOT_AUTH_KEY is set", async () => {
    const kp = generateKeypair();
    await call("POST", "/v1/agents", { keypair: kp, idempotencyKey: `x402wba:${kp.did}`, body: { capabilities: ["x"] } });
    const signer = generateKeypair();
    const keyed = { ...enabled, WEB_BOT_AUTH_KEY: Buffer.from(signer.privateKey).toString("hex") } as typeof env;
    let headers: Headers | undefined;
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      headers = new Headers(init?.headers);
      return Response.json({ isValid: false, invalidReason: "x" });
    }) as typeof fetch;
    try {
      await get(`/v1/x402/report/${kp.did}`, keyed, { "payment-signature": btoa(JSON.stringify({ x402Version: 2 })) });
      expect(headers?.get("signature-agent")).toMatch(/^"https?:\/\/[^"]+"$/);
      expect(headers?.get("signature-input")).toContain('tag="web-bot-auth"');
      expect(headers?.get("signature")).toMatch(/^sig1=:/);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("does not serve or settle when the facilitator rejects the payment", async () => {
    const kp = generateKeypair();
    await call("POST", "/v1/agents", { keypair: kp, idempotencyKey: `x402bad:${kp.did}`, body: { capabilities: ["x"] } });
    const calls: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      calls.push(String(input));
      return Response.json({ isValid: false, invalidReason: "insufficient_funds" });
    }) as typeof fetch;
    try {
      const res = await get(`/v1/x402/report/${kp.did}`, enabled, { "payment-signature": btoa(JSON.stringify({ x402Version: 2 })) });
      expect(res.status).toBe(402);
      expect(decode(res.headers.get("payment-required")).error).toBe("insufficient_funds");
      expect(calls).toHaveLength(1);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  // Reported by Ryan Gillespie (x402-conformance) from a Base Sepolia run of this Worker.
  it("never verifies or settles a HEAD, or a payment whose payload names another resource", async () => {
    const kp = generateKeypair();
    await call("POST", "/v1/agents", { keypair: kp, idempotencyKey: `x402head:${kp.did}`, body: { capabilities: ["x"] } });
    const path = `/v1/x402/report/${kp.did}`;
    const pay = (resource?: string) => ({ "payment-signature": btoa(JSON.stringify({ x402Version: 2, payload: {}, ...(resource ? { resource: { url: resource } } : {}) })) });
    const calls: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      calls.push(String(input));
      return Response.json(String(input).endsWith("/verify") ? { isValid: true } : { success: true, transaction: "0x1" });
    }) as typeof fetch;
    try {
      const ctx = createExecutionContext();
      const head = await worker.fetch(new Request(`http://worker.test${path}`, { method: "HEAD", headers: { "cf-connecting-ip": crypto.randomUUID(), ...pay() } }), enabled, ctx);
      await waitOnExecutionContext(ctx);
      expect(head.status).toBe(402);
      const other = await get(path, enabled, pay(`http://worker.test/v1/x402/report/${generateKeypair().did}`));
      expect(other.status).toBe(402);
      expect(decode(other.headers.get("payment-required")).error).toBe("payment was signed for another resource");
      // A header with whitespace inside it, or without its padding, is not base64 as sent by a client: 400, no facilitator call.
      const good = btoa('{"x402Version":2}'); // 17 bytes, so it ends in one "="
      expect(good.endsWith("=")).toBe(true);
      for (const header of [`${good.slice(0, 8)} ${good.slice(8)}`, good.replace(/=+$/, "")]) {
        expect((await get(path, enabled, { "payment-signature": header })).status).toBe(400);
      }
      expect(calls).toEqual([]);
      expect((await get(path, enabled, pay(`http://worker.test${path}`))).status).toBe(200);
      expect(calls).toHaveLength(2);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

describe("paid x402 check (GET /v1/x402/check)", () => {
  const PAY_TO = "0x209693Bc6afc0C5328bA36FaF03C514EF312287C";
  const WALLET = "0x2222222222222222222222222222222222222222";
  const enabled = { ...env, X402_PAY_TO: PAY_TO } as typeof env;
  const decode = (h: string | null) => JSON.parse(atob(h!));
  const calls: string[] = [];
  afterEach(() => {
    vi.unstubAllGlobals();
    calls.length = 0;
  });
  // Facilitator plus the wallet check's upstreams (8004scan, Base RPC).
  function stub(valid = true) {
    vi.stubGlobal("fetch", async (input: string) => {
      const url = String(input);
      calls.push(url);
      if (url.endsWith("/verify")) return Response.json(valid ? { isValid: true, payer: "0xabc" } : { isValid: false, invalidReason: "invalid_exact_evm_payload_signature" });
      if (url.endsWith("/settle")) return Response.json({ success: true, transaction: "0x1234", network: "eip155:8453", payer: "0xabc" });
      if (url.startsWith("https://api.8004scan.io/")) return Response.json({ items: [] });
      if (url === "https://mainnet.base.org") return Response.json({ jsonrpc: "2.0", id: 1, result: "0x" + "0".repeat(64) });
      return new Response("not found", { status: 404 });
    });
  }
  async function get(path: string, e: typeof env, headers: Record<string, string> = {}) {
    const ctx = createExecutionContext();
    const res = await worker.fetch(new Request(`http://worker.test${path}`, { headers: { "cf-connecting-ip": crypto.randomUUID(), ...headers } }), e, ctx);
    await waitOnExecutionContext(ctx);
    return res;
  }
  const pay = () => ({ "payment-signature": btoa(JSON.stringify({ x402Version: 2, accepted: {}, payload: {} })) });
  const freshWallet = () => `0x${crypto.randomUUID().replace(/-/g, "")}${"0".repeat(8)}`;

  it("is inert until a payout wallet is configured", async () => {
    const res = await get(`/v1/x402/check?target=${WALLET}`, env);
    expect(res.status).toBe(503);
    expect(((await res.json()) as any).error.code).toBe("X402_DISABLED");
  });

  it("answers 402 with x402 v2 requirements at 0.02 USDC and a Bazaar listing with the query input", async () => {
    const res = await get(`/v1/x402/check?target=${WALLET}`, enabled);
    expect(res.status).toBe(402);
    const required = decode(res.headers.get("payment-required"));
    expect(required.x402Version).toBe(2);
    expect(required.resource.url).toBe(`http://worker.test/v1/x402/check?target=${WALLET}`);
    expect(required.accepts[0]).toMatchObject({ scheme: "exact", network: "eip155:8453", amount: "20000", payTo: PAY_TO, asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" });
    expect(required.extensions.bazaar.info.input).toMatchObject({ type: "http", method: "GET", queryParams: { target: expect.any(String) } });
    expect(required.extensions.bazaar.schema.properties.input.properties.queryParams.required).toEqual(["target"]);
    // A bare probe reads the price from the 402; a payment with no target gets the usage error and is never charged.
    expect((await get("/v1/x402/check", enabled)).status).toBe(402);
    expect((await get("/v1/x402/check", enabled, pay())).status).toBe(400);
    expect(calls.filter((u) => u.includes("facilitator"))).toEqual([]);

    // Discovery documents point at the paid routes only where something is sold.
    const doc = (await (await get("/openapi.json", enabled)).json()) as any;
    expect(doc.paths["/v1/x402/check"].get["x-payment-info"]).toEqual({ price: { mode: "fixed", currency: "USD", amount: "0.02" }, protocols: [{ x402: {} }] });
    expect(doc.paths["/v1/x402/check"].get.responses["402"]).toBeDefined();
    expect(doc.paths["/v1/check"].get["x-payment-info"]).toBeUndefined();
    expect(Object.keys(((await (await get("/openapi.json", env)).json()) as any).paths)).toEqual(["/v1/check"]);
    // The manifest states the terms the live 402 offers (amount aside), and lists the report route once a seller ID is set.
    const live = JSON.parse(atob((await get("/v1/x402/check", enabled)).headers.get("payment-required")!)).accepts[0];
    const terms = { scheme: live.scheme, network: live.network, asset: live.asset, payTo: live.payTo };
    expect(await (await get("/.well-known/x402", enabled)).json()).toEqual({ version: 1, repository: "github.com/inamprotocol/inam-protocol", resources: ["http://worker.test/v1/x402/check"], accepts: [terms] });
    const seller = generateKeypair();
    await call("POST", "/v1/agents", { keypair: seller, idempotencyKey: `x402seller:${seller.did}`, body: { capabilities: ["x"] } });
    const named = { ...enabled, X402_INAM_ID: seller.did } as typeof env;
    const manifest = (await (await get("/.well-known/x402", named)).json()) as { resources: string[] };
    expect(manifest.resources).toEqual(["http://worker.test/v1/x402/check", `http://worker.test/v1/x402/report/${seller.did}`]);
    expect((await get(new URL(manifest.resources[1]).pathname, named)).status).toBe(402);
    expect(doc.paths["/v1/x402/check"].get.responses["402"].description).toMatch(/even without `target`/);
    expect((await get("/.well-known/x402", env)).status).toBe(404);
  });

  it("rejects a bad payment without serving or settling", async () => {
    stub(false);
    const res = await get(`/v1/x402/check?target=${freshWallet()}`, enabled, pay());
    expect(res.status).toBe(402);
    expect(decode(res.headers.get("payment-required")).error).toBe("invalid_exact_evm_payload_signature");
    expect(calls).toEqual(["https://facilitator.payai.network/verify"]);
  });

  it("serves the same body as the free /v1/check once paid, with PAYMENT-RESPONSE and no shared caching", async () => {
    stub();
    const target = freshWallet();
    const free = await get(`/v1/check?target=${target}&rdap=0`, env);
    expect(free.status).toBe(200);
    const paid = await get(`/v1/x402/check?target=${target}&rdap=0`, enabled, pay());
    expect(paid.status).toBe(200);
    // Same verdict and lines as the free answer, plus the registry's signature over them.
    const { attestation, type, ...rest } = (await paid.json()) as Record<string, any>;
    expect(rest).toEqual(await free.json());
    expect(type).toBe("inam.check.v1");
    expect(verifyCheckAttestation({ type, ...rest, attestation })).toBe(true);
    expect(verifyCheckAttestation({ type, ...rest, target: "0x0", attestation })).toBe(false);
    expect(verifyCheckAttestation(rest)).toBe(false);
    expect(decode(paid.headers.get("payment-response"))).toMatchObject({ success: true, transaction: "0x1234" });
    expect(paid.headers.get("cache-control")).toBe("no-store");
    expect(calls.filter((u) => u.includes("facilitator"))).toEqual(["https://facilitator.payai.network/verify", "https://facilitator.payai.network/settle"]);
  });

  it("drafts a SPEC §15 receipt for an INAM-Requester that the requester can check and countersign", async () => {
    stub();
    const requester = generateKeypair();
    await call("POST", "/v1/agents", { keypair: requester, idempotencyKey: `x402check:${requester.did}`, body: { capabilities: ["x"] } });
    const path = `/v1/x402/check?target=${freshWallet()}&rdap=0`;
    const paid = await get(path, enabled, { ...pay(), "INAM-Requester": requester.did });
    expect(paid.status).toBe(200);
    const bytes = new Uint8Array(await paid.arrayBuffer());
    const receiptId = paid.headers.get("inam-receipt")!;
    expect(receiptId).toMatch(/^sha256:/);

    const { httpSpecHash, httpOutputHash } = await import("../../sdk-js/src/http.js");
    const draft = (await call("GET", `/v1/receipts/${encodeURIComponent(receiptId)}`, { keypair: requester })).json as any;
    expect(draft).toMatchObject({ status: "draft", agentA: { id: requester.did }, task: { capability: "demo.x402-check" }, settlement: { paymentRef: "0x1234", amount: "0.02", currency: "USDC" } });
    expect(draft.task.specHash).toBe(httpSpecHash("GET", `http://worker.test${path}`, new Uint8Array()));
    expect(draft.result.outputHash).toBe(httpOutputHash(bytes));

    const content = { ...draft, signatures: undefined, status: undefined, dispute: undefined, visibility: undefined };
    const sig = toBase64(sign(new TextEncoder().encode(canonicalize(content)), requester.privateKey));
    const done = await call("POST", `/v1/receipts/${encodeURIComponent(receiptId)}/countersign`, { keypair: requester, idempotencyKey: `countersign:${receiptId}`, body: { signature: sig } });
    expect(done.status).toBe(200);
    expect((done.json as any).status).toBe("finalized");

    // No requester header, or an unregistered one: the answer without a receipt.
    expect((await get(path, enabled, pay())).headers.get("inam-receipt")).toBeNull();
    expect((await get(path, enabled, { ...pay(), "INAM-Requester": generateKeypair().did })).headers.get("inam-receipt")).toBeNull();
  });

  it("uses the CDP facilitator with a CDP JWT when CDP keys are set", async () => {
    const key = generateKeypair();
    const secret = Buffer.concat([Buffer.from(key.privateKey), Buffer.from(key.publicKey)]).toString("base64");
    const seen: { url: string; auth: string | null }[] = [];
    vi.stubGlobal("fetch", async (input: string, init: RequestInit = {}) => {
      seen.push({ url: String(input), auth: new Headers(init.headers).get("authorization") });
      return Response.json({ isValid: false, invalidReason: "x" });
    });
    await get(`/v1/x402/check?target=${WALLET}`, { ...enabled, CDP_API_KEY_ID: "key-1", CDP_API_KEY_SECRET: secret } as typeof env, pay());
    expect(seen[0].url).toBe("https://api.cdp.coinbase.com/platform/v2/x402/verify");
    const [h, p, s] = seen[0].auth!.replace(/^Bearer /, "").split(".");
    const unb = (x: string) => JSON.parse(Buffer.from(x, "base64url").toString());
    expect(unb(h)).toMatchObject({ alg: "EdDSA", kid: "key-1", typ: "JWT" });
    expect(unb(p)).toMatchObject({ sub: "key-1", iss: "cdp", uris: ["POST api.cdp.coinbase.com/platform/v2/x402/verify"] });
    expect(verify(Buffer.from(s, "base64url"), new TextEncoder().encode(`${h}.${p}`), key.did)).toBe(true);
  });
});

describe("OpenAI apps domain challenge", () => {
  const fetchChallenge = async (e: typeof env) => {
    const ctx = createExecutionContext();
    const res = await worker.fetch(new Request("https://api.inamprotocol.org/.well-known/openai-apps-challenge"), e, ctx);
    await waitOnExecutionContext(ctx);
    return res;
  };

  it("is 404 while OPENAI_APPS_CHALLENGE is unset", async () => {
    expect((await fetchChallenge({ ...env, OPENAI_APPS_CHALLENGE: undefined } as typeof env)).status).toBe(404);
  });

  it("serves exactly the token as plain text", async () => {
    const res = await fetchChallenge({ ...env, OPENAI_APPS_CHALLENGE: "tok_abc123\n" } as typeof env);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/^text\/plain/);
    expect(await res.text()).toBe("tok_abc123");
  });
});

describe("Web Bot Auth key directory", () => {
  const PATH = "/.well-known/http-message-signatures-directory";
  const fetchDir = async (e: typeof env) => {
    const ctx = createExecutionContext();
    const res = await worker.fetch(new Request(`https://api.inamprotocol.org${PATH}`), e, ctx);
    await waitOnExecutionContext(ctx);
    return res;
  };

  it("is 404 while WEB_BOT_AUTH_KEY is unset", async () => {
    expect((await fetchDir({ ...env, WEB_BOT_AUTH_KEY: undefined } as typeof env)).status).toBe(404);
  });

  it("serves the key as a JWKS, signed over the request authority and never cached", async () => {
    const kp = generateKeypair();
    const res = await fetchDir({ ...env, WEB_BOT_AUTH_KEY: Buffer.from(kp.privateKey).toString("hex") } as typeof env);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/http-message-signatures-directory+json");
    expect(res.headers.get("cache-control")).toBe("no-store");
    const { keys } = (await res.json()) as { keys: { kty: string; crv: string; x: string }[] };
    expect(keys).toEqual([{ kty: "OKP", crv: "Ed25519", x: Buffer.from(kp.publicKey).toString("base64url") }]);
    const params = res.headers.get("signature-input")!.replace(/^sig1=/, "");
    expect(params).toMatch(/^\("@authority";req\);created=\d+;keyid="[\w-]+";alg="ed25519";expires=\d+;nonce="[^"]+";tag="http-message-signatures-directory"$/);
    const sig = fromBase64(res.headers.get("signature")!.match(/^sig1=:(.+):$/)![1]);
    const base = `"@authority";req: api.inamprotocol.org\n"@signature-params": ${params}`;
    expect(verifyRawEd25519(sig, new TextEncoder().encode(base), kp.publicKey)).toBe(true);
  });
});

describe("hosted pre-payment check (GET /v1/check)", () => {
  const PAYTO = "0x1111111111111111111111111111111111111111";
  const required = { x402Version: 2, resource: { url: "https://seller.example/api" }, accepts: [{ scheme: "exact", network: "eip155:8453", amount: "10000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: PAYTO, extra: { name: "USDC" } }] };
  const seen: { url: string; headers: Record<string, string> }[] = [];
  afterEach(() => {
    vi.unstubAllGlobals();
    seen.length = 0;
  });
  function stubOutbound() {
    vi.stubGlobal("fetch", async (input: string, init: RequestInit = {}) => {
      seen.push({ url: String(input), headers: (init.headers ?? {}) as Record<string, string> });
      if (String(input).startsWith("https://seller.example/api")) return new Response("{}", { status: 402, headers: { "payment-required": btoa(JSON.stringify(required)) } });
      if (String(input).startsWith("https://api.8004scan.io/")) return Response.json({ items: [] });
      if (String(input) === "https://mainnet.base.org") return Response.json({ jsonrpc: "2.0", id: 1, result: "0x" + "0".repeat(64) });
      return new Response("not found", { status: 404 });
    });
  }
  async function check(query: string, e: object = env) {
    const ctx = createExecutionContext();
    const res = await worker.fetch(new Request(`http://worker.test/v1/check?${query}`, { headers: { "cf-connecting-ip": crypto.randomUUID() } }), e as typeof env, ctx);
    await waitOnExecutionContext(ctx);
    return { status: res.status, cors: res.headers.get("access-control-allow-origin"), json: (await res.json()) as any };
  }

  it("checks an x402 URL with no INAM data: caution, per-line checks, a next step, cached on repeat", async () => {
    stubOutbound();
    const target = `https://seller.example/api?n=${crypto.randomUUID()}`;
    const first = await check(`target=${encodeURIComponent(target)}&rdap=0`);
    expect(first.status).toBe(200);
    expect(first.cors).toBe("*");
    expect(first.json).toMatchObject({ target, kind: "url", verdict: "caution", payment: { accepts: [{ payTo: PAYTO, price: "0.01 USDC" }] } });
    expect(first.json.checks.find((c: { id: string }) => c.id === "inam.link").status).toBe("warn");
    expect(first.json.next).toMatch(/ERC-8004|INAM ID/);
    expect(first.json.cachedAt).toBeTypeOf("string");
    // The registry lookup ran in-process, not over the network.
    expect(seen.some((s) => new URL(s.url).host === "worker.test")).toBe(false);

    const calls = seen.length;
    const second = await check(`target=${encodeURIComponent(target)}&rdap=0`);
    expect(second.json.cachedAt).toBe(first.json.cachedAt);
    expect(seen.length).toBe(calls);
  });

  it("sends ERC8004SCAN_API_KEY to the indexer and to no other host", async () => {
    stubOutbound();
    await check(`target=${encodeURIComponent(`https://seller.example/api?n=${crypto.randomUUID()}`)}&rdap=0`, { ...env, ERC8004SCAN_API_KEY: "test-key" });
    const withKey = seen.filter((s) => s.headers["x-api-key"]);
    expect(withKey.length).toBeGreaterThan(0);
    expect(withKey.every((s) => s.url.startsWith("https://api.8004scan.io/") && s.headers["x-api-key"] === "test-key")).toBe(true);
  });

  it("with no method given, retries a GET 404 as POST like the CLI (a POST-only seller is read, not failed)", async () => {
    vi.stubGlobal("fetch", async (input: string, init: RequestInit = {}) => {
      if (String(input).startsWith("https://postonly.example/api")) return (init.method ?? "GET") === "POST" ? new Response("{}", { status: 402, headers: { "payment-required": btoa(JSON.stringify(required)) } }) : new Response("not found", { status: 404 });
      if (String(input).startsWith("https://api.8004scan.io/")) return Response.json({ items: [] });
      if (String(input) === "https://mainnet.base.org") return Response.json({ jsonrpc: "2.0", id: 1, result: "0x" + "0".repeat(64) });
      return new Response("not found", { status: 404 });
    });
    const res = await check(`target=${encodeURIComponent(`https://postonly.example/api?n=${crypto.randomUUID()}`)}&rdap=0`);
    expect(res.json.payment).toMatchObject({ status: 402, accepts: [{ payTo: PAYTO }] });
    expect(res.json.checks.find((c: { id: string }) => c.id === "x402.response").status).toBe("pass");
    // An explicit method=GET still means GET only.
    const explicit = await check(`target=${encodeURIComponent(`https://postonly.example/api?n=${crypto.randomUUID()}`)}&rdap=0&method=GET`);
    expect(explicit.json.checks.find((c: { id: string }) => c.id === "x402.response").status).toBe("fail");
  });

  it("serves an SVG badge with the check verdict, grey unknown for a bad target", async () => {
    stubOutbound();
    const get = async (q: string) => {
      const ctx = createExecutionContext();
      const res = await worker.fetch(new Request(`http://worker.test/v1/badge?${q}`, { headers: { "cf-connecting-ip": crypto.randomUUID() } }), env, ctx);
      await waitOnExecutionContext(ctx);
      return { res, svg: await res.text() };
    };
    const ok = await get(`target=${encodeURIComponent(`https://seller.example/api?n=${crypto.randomUUID()}`)}&rdap=0`);
    expect(ok.res.status).toBe(200);
    expect(ok.res.headers.get("content-type")).toContain("image/svg+xml");
    expect(ok.res.headers.get("cache-control")).toContain("max-age");
    expect(ok.svg).toContain("INAM");
    expect(ok.svg).toContain("caution");
    const bad = await get("target=not-a-target");
    expect(bad.res.status).toBe(200);
    expect(bad.svg).toContain("unknown");
    expect((await get("")).svg).toContain("unknown");
  });

  it("signs outbound requests with Web Bot Auth when WEB_BOT_AUTH_KEY is set", async () => {
    stubOutbound();
    await check(`target=${encodeURIComponent(`https://seller.example/api?n=${crypto.randomUUID()}`)}&rdap=0`, { ...env, WEB_BOT_AUTH_KEY: "04".repeat(32) });
    const seller = seen.find((s) => s.url.startsWith("https://seller.example/api"))!;
    expect(seller.headers["Signature-Agent"]).toBe('"https://worker.test"');
    expect(seller.headers.Signature).toBeTruthy();
  });

  it("does not wait out an upstream 429 (RDAP on shared egress): the line is reported, the request returns", async () => {
    vi.stubGlobal("fetch", async (input: string) => {
      if (String(input).startsWith("https://rdap.org/")) return new Response(null, { status: 429, headers: { "retry-after": "3600" } });
      if (String(input).startsWith("https://seller.example/api")) return new Response("{}", { status: 402, headers: { "payment-required": btoa(JSON.stringify(required)) } });
      if (String(input).startsWith("https://api.8004scan.io/")) return Response.json({ items: [] });
      if (String(input) === "https://mainnet.base.org") return Response.json({ jsonrpc: "2.0", id: 1, result: "0x" + "0".repeat(64) });
      return new Response("not found", { status: 404 });
    });
    const started = Date.now();
    const res = await check(`target=${encodeURIComponent(`https://seller.example/api?n=${crypto.randomUUID()}`)}`);
    expect(res.status).toBe(200);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(res.json.checks.some((c: { id: string }) => c.id === "domain.age")).toBe(true);
  });

  it("is reachable as the A2A check skill from a URL or wallet in text, or a target data part", () => {
    expect(a2aRoute({ parts: [{ text: "check https://seller.example/api before I pay" }] })).toEqual({ skill: "check", arg: { target: "https://seller.example/api" } });
    expect(a2aRoute({ parts: [{ text: `is ${PAYTO} safe?` }] })).toEqual({ skill: "check", arg: { target: PAYTO } });
    expect(a2aRoute({ parts: [{ data: { target: PAYTO, method: "POST" } }] })).toEqual({ skill: "check", arg: { target: PAYTO, method: "POST" } });
  });

  it("tells the caller what input is expected", async () => {
    const missing = await check("");
    expect(missing.status).toBe(400);
    expect(missing.json.error.message).toMatch(/http\(s\) URL.*0x EVM wallet.*did:key/);
    const bad = await check("target=hello");
    expect(bad.status).toBe(400);
    expect(bad.json.error.message).toMatch(/unrecognized target/);
  });
});

describe("key succession (SPEC.md §2.3, v0.42)", () => {
  // Injected clock: step past the 72h window without waiting.
  let clockOffset = 0;
  async function skipWindow() {
    const { SUCCESSION_WINDOW_MS, successionClock } = await import("../../sdk-js/src/core/succession.js");
    clockOffset += SUCCESSION_WINDOW_MS + 1000;
    successionClock.now = () => Date.now() + clockOffset;
  }
  async function succeed(old: Keypair, next: Keypair, key = `succeed:${old.did}:${next.did}`) {
    const { successionSigningBytes } = await import("../../sdk-js/src/core/succession.js");
    const bytes = successionSigningBytes(old.did, next.did);
    return call("POST", `/v1/agents/${encodeURIComponent(old.did)}/succeed`, {
      keypair: old,
      idempotencyKey: key,
      body: { successor: next.did, predecessorSignature: toBase64(sign(bytes, old.privateKey)), successorSignature: toBase64(sign(bytes, next.privateKey)) },
    });
  }
  async function finalize(requester: Keypair, worker_: Keypair) {
    const input = job();
    const content = buildSignableContent(requester.did, worker_.did, input as never);
    const draftSig = toBase64(sign(new TextEncoder().encode(canonicalize({ ...content, dispute: undefined })), worker_.privateKey));
    const draft = (await call("POST", "/v1/receipts", { keypair: worker_, idempotencyKey: `receipt:${input.jobId}`, body: { ...input, agentAId: requester.did, signature: draftSig } })).json as { receiptId: string };
    const counterSig = toBase64(sign(new TextEncoder().encode(canonicalize({ ...content, dispute: undefined, receiptId: draft.receiptId })), requester.privateKey));
    await call("POST", `/v1/receipts/${encodeURIComponent(draft.receiptId)}/countersign`, { keypair: requester, idempotencyKey: `countersign:${draft.receiptId}`, body: { signature: counterSig } });
    return draft.receiptId;
  }
  async function logEntry(entryType: string, refId: string) {
    const { entries } = (await call("GET", "/v1/transparency/entries?limit=200")).json as { entries: Array<{ entryType: string; refId: string; payload: string }> };
    return entries.find((e) => e.entryType === entryType && e.refId === refId);
  }
  const code = (r: { json: unknown }) => (r.json as { error: { code: string } }).error.code;
  const register = (kp: Keypair, caps = ["x"]) => call("POST", "/v1/agents", { keypair: kp, idempotencyKey: `reg:${kp.did}`, body: { capabilities: caps } });

  it("is pending for the window, then moves receipts and disputes to the successor and retires the old ID", async () => {
    const old = generateKeypair();
    const peer = generateKeypair();
    const next = generateKeypair();
    const cap = `cap-${Math.random().toString(36).slice(2)}`;
    await register(old, [cap]);
    await register(peer, ["job.posting"]);
    const receiptId = await finalize(peer, old);

    const res = await succeed(old, next);
    expect(res.status).toBe(202);
    expect((res.json as { pendingSuccession: { successor: string } }).pendingSuccession.successor).toBe(next.did);
    expect(await logEntry("agent_succession_pending", old.did)).toBeTruthy();

    // pending: the old key still works, a second request and the successor's own registration are refused
    expect(code(await succeed(old, generateKeypair()))).toBe("SUCCESSION_PENDING");
    expect(code(await register(next))).toBe("SUCCESSION_PENDING");
    expect((await call("GET", `/v1/agents/${next.did}`)).status).toBe(404);
    expect(((await call("GET", `/v1/agents/${old.did}/reputation`)).json as { flags: string[] }).flags).toContain(`succession_pending:${next.did}`);
    const link = await call("POST", `/v1/agents/${old.did}/link`, { keypair: old, idempotencyKey: `link:${old.did}`, body: { protocol: "a2a_endpoint", value: "https://old.example/a2a" } });
    expect(link.status).toBe(200);

    await skipWindow();
    const oldRec = (await call("GET", `/v1/agents/${old.did}`)).json as { succeededBy: string; pendingSuccession?: unknown };
    expect(oldRec.succeededBy).toBe(next.did);
    expect(oldRec.pendingSuccession).toBeUndefined();
    const succ = (await call("GET", `/v1/agents/${next.did}`)).json as { succession: { predecessor: string }; linked: object; capabilities: string[] };
    expect(succ.succession.predecessor).toBe(old.did);
    expect(succ.linked).toEqual({});
    expect(succ.capabilities).toEqual([cap]);

    expect(code(await succeed(old, generateKeypair()))).toBe("AGENT_SUCCEEDED");
    const rep = (await call("GET", `/v1/agents/${next.did}/reputation`)).json as { components: { finalizedReceipts: number }; flags: string[] };
    expect(rep.components.finalizedReceipts).toBe(1);
    expect(rep.flags).toContain(`inherited_from:${old.did}`);

    await call("POST", `/v1/receipts/${encodeURIComponent(receiptId)}/dispute`, { keypair: peer, idempotencyKey: `dispute:${receiptId}`, body: { reason: "wrong" } });
    expect(((await call("GET", `/v1/agents/${next.did}/reputation`)).json as { flags: string[] }).flags).toContain("in_dispute");

    const search = (await call("GET", `/v1/agents/search?capability=${cap}`)).json as { agents: { id: string }[] };
    expect(search.agents.map((a) => a.id)).toEqual([next.did]);

    const { verifySuccession } = await import("../../sdk-js/src/core/succession.js");
    expect(verifySuccession(JSON.parse((await logEntry("agent_succeeded", old.did))!.payload))).toBe(true);
  });

  it("cancelling (revoking) during the window burns the ID and nothing moves", async () => {
    const old = generateKeypair();
    const thief = generateKeypair();
    await register(old);
    await succeed(old, thief);
    const rev = await call("POST", `/v1/agents/${old.did}/revoke`, { keypair: old, idempotencyKey: `rev:${old.did}`, body: { reason: "not my succession" } });
    expect(rev.status).toBe(200);
    expect((rev.json as { revokedAt?: string; pendingSuccession?: unknown }).pendingSuccession).toBeUndefined();
    expect(await logEntry("agent_succession_cancelled", old.did)).toBeTruthy();
    await skipWindow();
    expect(((await call("GET", `/v1/agents/${old.did}`)).json as { succeededBy?: string }).succeededBy).toBeUndefined();
    expect((await call("GET", `/v1/agents/${thief.did}`)).status).toBe(404);
  });

  it("lets only one of two racing succession requests, and one of two racing activations, win", async () => {
    const old = generateKeypair();
    await register(old);
    const [a, b] = [generateKeypair(), generateKeypair()];
    const results = await Promise.all([succeed(old, a), succeed(old, b)]);
    expect(results.filter((r) => r.status === 202)).toHaveLength(1);
    const winner = results[0].status === 202 ? a : b;
    await skipWindow();
    // two concurrent requests both run the lazy activation
    const reads = await Promise.all([call("GET", `/v1/agents/${winner.did}`), call("GET", `/v1/agents/${old.did}`)]);
    expect(reads.map((r) => r.status)).toEqual([200, 200]);
    const loser = winner === a ? b : a;
    expect((await call("GET", `/v1/agents/${loser.did}`)).status).toBe(404);
    expect(((await call("GET", `/v1/agents/${old.did}`)).json as { succeededBy: string }).succeededBy).toBe(winner.did);
    const { entries } = (await call("GET", "/v1/transparency/entries?limit=200")).json as { entries: Array<{ entryType: string; refId: string }> };
    expect(entries.filter((e) => e.entryType === "agent_succeeded" && e.refId === old.did)).toHaveLength(1);
  });

  it("refuses a registered successor, a forged successor signature, and a revoked predecessor", async () => {
    const a = generateKeypair();
    const b = generateKeypair();
    await register(a);
    await register(b);
    const merged = await succeed(a, b);
    expect(merged.status).toBe(409);
    expect(code(merged)).toBe("AGENT_ALREADY_REGISTERED");

    const { successionSigningBytes } = await import("../../sdk-js/src/core/succession.js");
    const target = generateKeypair();
    const bytes = successionSigningBytes(a.did, target.did);
    const forged = await call("POST", `/v1/agents/${encodeURIComponent(a.did)}/succeed`, {
      keypair: a,
      idempotencyKey: `forged:${a.did}`,
      body: { successor: target.did, predecessorSignature: toBase64(sign(bytes, a.privateKey)), successorSignature: toBase64(sign(bytes, generateKeypair().privateKey)) },
    });
    expect(code(forged)).toBe("SUCCESSION_INVALID");

    await call("POST", `/v1/agents/${a.did}/revoke`, { keypair: a, idempotencyKey: `rev:${a.did}`, body: { reason: "lost" } });
    expect(code(await succeed(a, generateKeypair()))).toBe("AGENT_REVOKED");
  });
});

describe("verifier grants in the transparency log (SPEC v0.44 §13.1)", () => {
  it("logs every operator grant and revoke, and nothing for a refused call", async () => {
    const target = generateKeypair();
    const outsider = generateKeypair();
    for (const kp of [target, outsider]) {
      await call("POST", "/v1/agents", { keypair: kp, idempotencyKey: `reg:${kp.did}`, body: { capabilities: ["verify.x"] } });
    }
    const sth = async () => ((await call("GET", "/v1/transparency/sth")).json as { treeSize: number }).treeSize;
    const before = await sth();

    const refused = await call("POST", `/v1/agents/${encodeURIComponent(target.did)}/verifier-status`, {
      keypair: outsider,
      idempotencyKey: `grant-refused:${target.did}`,
      body: { authorized: true },
    });
    expect(refused.status).toBe(403);
    expect(await sth()).toBe(before);

    for (const authorized of [true, false]) {
      const res = await call("POST", `/v1/agents/${encodeURIComponent(target.did)}/verifier-status`, {
        keypair: testOperatorKeypair,
        idempotencyKey: `grant:${target.did}:${authorized}`,
        body: { authorized },
      });
      expect(res.status).toBe(200);
    }
    const { entries } = (await call("GET", `/v1/transparency/entries?limit=10&offset=${before}`)).json as {
      entries: { entryType: string; refId: string; payload: string | null }[];
    };
    expect(entries.map((e) => [e.entryType, e.refId])).toEqual([
      ["verifier_status_changed", target.did],
      ["verifier_status_changed", target.did],
    ]);
    expect(entries.map((e) => JSON.parse(e.payload!))).toEqual([
      { agentId: target.did, authorized: true, operator: testOperatorKeypair.did },
      { agentId: target.did, authorized: false, operator: testOperatorKeypair.did },
    ]);
  });
});
