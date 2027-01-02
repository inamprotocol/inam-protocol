import { afterEach, describe, expect, it, vi } from "vitest";
import { checkTarget, formatReport, nextStep, paymentOptions, registrableDomain } from "../sdk-js/src/check.js";
import { keypairFromPrivateKey } from "../sdk-js/src/crypto/keys.js";
import { directoryResponseHeaders, httpMessageSignaturesDirectory, verifyDirectoryResponse } from "../sdk-js/src/webBotAuth.js";

const PAYTO = "0x1111111111111111111111111111111111111111";
const DID = "did:key:z6MkpayeeEXAMPLE";
const REG = "https://registry.test";
const key = keypairFromPrivateKey(new Uint8Array(Buffer.from("n4Ni-HpISpVObnQMW0wOhCKROaIKqKtW_2ZYb2p9KcU", "base64url")));

const HISTORY = "https://history.test/v2/SECRETKEY";
const word = (n: number) => n.toString(16).padStart(64, "0");
const rpcResult = (hex: string) => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: `0x${hex}` }));
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });

interface World {
  extensions?: object;
  linked?: string; // wallet the INAM agent proved
  erc8004Owned?: number;
  feedback?: { clients: string[]; total: number; receiptBacked: number };
  status?: number;
  postOnly?: boolean; // GET answers 405, POST answers the 402
  directory?: boolean;
  registryDown?: boolean;
  agentDown?: boolean; // search works, per-agent lookups 503
  erc8004Down?: boolean;
  rpcPrimary429?: boolean;
  history?: { from: string[]; more?: boolean } | "down";
}

function stub(w: World) {
  const required = {
    x402Version: 2,
    resource: { url: "https://seller.example/api", description: "weather" },
    accepts: [{ scheme: "exact", network: "eip155:8453", amount: "10000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: PAYTO, extra: { name: "USDC" } }],
    ...(w.extensions ? { extensions: w.extensions } : {}),
  };
  const agent = { id: DID, linked: w.linked ? { erc8004_id: w.linked } : {}, createdAt: "2026-01-01T00:00:00Z", metadata: {}, capabilities: [] };
  const reputation = { trustScore: 40, evidenceLevel: "countersigned", components: { finalizedReceipts: 3, attestedReceipts: 0 }, flags: [] };
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === "https://seller.example/api" && w.postOnly && (init?.method ?? "GET") === "GET") return new Response("method not allowed", { status: 405 });
    if (url === "https://seller.example/api") return new Response("{}", { status: w.status ?? 402, headers: { "payment-required": Buffer.from(JSON.stringify(required)).toString("base64") } });
    if (url.endsWith("/.well-known/http-message-signatures-directory")) {
      if (!w.directory) return new Response("not found", { status: 404 });
      return new Response(JSON.stringify(httpMessageSignaturesDirectory([key.publicKey])), { headers: directoryResponseHeaders("seller.example", key.privateKey) });
    }
    if (url.startsWith("https://rdap.org/domain/seller.example")) return json({ events: [{ eventAction: "registration", eventDate: "1995-08-14T04:00:00Z" }] });
    if (w.registryDown && new URL(url).origin === REG) return new Response("unavailable", { status: 503 });
    if (w.agentDown && url.startsWith(`${REG}/v1/agents/did`)) return new Response("unavailable", { status: 503 });
    if (url.startsWith(`${REG}/v1/agents/search`)) return json({ agents: w.linked ? [agent] : [], hasMore: false });
    if (url === `${REG}/v1/agents/${encodeURIComponent(DID)}`) return json(agent);
    if (url === `${REG}/v1/agents/${encodeURIComponent(DID)}/reputation`) return json(reputation);
    if (w.erc8004Down && ["https://api.8004scan.io", "https://mainnet.base.org", "https://base-rpc.publicnode.com"].includes(new URL(url).origin)) return new Response("unavailable", { status: 503 });
    if (url.startsWith("https://api.8004scan.io/api/v1/agents")) {
      const items = w.erc8004Owned ? [{ chain_id: 8453, token_id: 7, owner_address: PAYTO, name: "Seller", total_feedbacks: w.feedback?.total ?? 0, is_testnet: false }] : [];
      return json({ items });
    }
    if (w.rpcPrimary429 && url === "https://base-rpc.publicnode.com") return new Response(JSON.stringify({ code: -32007, message: "25/second request limit reached" }), { status: 429 });
    if (url === "https://mainnet.base.org" || url === "https://base-rpc.publicnode.com") {
      const data: string = JSON.parse(String(init?.body)).params[0].data;
      if (data.startsWith("0x70a08231")) return rpcResult(word(w.erc8004Owned ?? 0)); // balanceOf
      if (data.startsWith("0x42dd519c")) {
        const c = w.feedback?.clients ?? [];
        return rpcResult(word(32) + word(c.length) + c.map((a) => a.slice(2).padStart(64, "0")).join("")); // getClients
      }
      if (data.startsWith("0x81bbba58")) {
        const tagged = data.includes(Buffer.from("inam-receipt").toString("hex"));
        return rpcResult(word(tagged ? (w.feedback?.receiptBacked ?? 0) : (w.feedback?.total ?? 0)) + word(0) + word(0)); // getSummary
      }
    }
    if (url === HISTORY) {
      if (w.history === "down" || !w.history) return json({ error: { message: `bad key in ${HISTORY}` } }, 401);
      const p = JSON.parse(String(init?.body)).params[0];
      if (p.toAddress !== PAYTO || p.order !== "asc") return json({ error: { message: "unexpected params" } }, 400);
      return json({ result: { transfers: w.history.from.map((from, i) => ({ from, metadata: { blockTimestamp: `2026-09-0${i + 1}T10:00:00.000Z` } })), ...(w.history.more ? { pageKey: "next" } : {}) } });
    }
    if (url.startsWith(`${REG}/v1/agents/did`)) return json({ error: "AGENT_NOT_FOUND" }, 404);
    return new Response("unexpected", { status: 599 });
  });
}

const run = (target: string) => checkTarget(target, { registryUrl: REG });
const status = (r: Awaited<ReturnType<typeof run>>, id: string) => r.checks.filter((c) => c.id === id).map((c) => c.status);

afterEach(() => vi.unstubAllGlobals());

describe("inam check", () => {
  it("with no INAM data and no ERC-8004: reads the 402 and returns caution, not fail", async () => {
    stub({});
    const r = await run("https://seller.example/api");
    expect(r.verdict).toBe("caution");
    expect(r.payment?.accepts[0]).toMatchObject({ payTo: PAYTO, chainId: 8453, price: "0.01 USDC" });
    expect(r.payment?.description).toBe("weather");
    expect(status(r, "x402.response")).toEqual(["pass"]);
    expect(status(r, "erc8004.identity")).toEqual(["warn"]);
    expect(status(r, "inam.link")).toEqual(["warn"]);
    expect(status(r, "webbotauth.directory")).toEqual(["info"]);
    expect(status(r, "domain.age")).toEqual(["pass"]);
    expect(formatReport(r)).toMatch(/CAUTION[\s\S]*payTo\s+0x1111.*0\.01 USDC on Base/);
  });

  it("flags ERC-8004 feedback that no task receipt backs, and passes receipt-backed feedback", async () => {
    stub({ erc8004Owned: 1, feedback: { clients: ["0x2222222222222222222222222222222222222222"], total: 5, receiptBacked: 0 } });
    let r = await run(PAYTO);
    expect(status(r, "erc8004.identity")).toEqual(["pass"]);
    expect(r.checks.find((c) => c.id === "erc8004.feedback")).toMatchObject({ status: "warn", label: expect.stringMatching(/5, none tied/) });

    stub({ erc8004Owned: 1, feedback: { clients: ["0x2222222222222222222222222222222222222222"], total: 5, receiptBacked: 2 } });
    r = await run(PAYTO);
    expect(r.checks.find((c) => c.id === "erc8004.feedback")).toMatchObject({ status: "pass", label: expect.stringMatching(/2 backed/) });
  });

  it("fails when the 402 names an INAM ID whose proven wallet is not payTo (borrowed identity)", async () => {
    stub({ extensions: { inam: { info: { did: DID } } }, linked: "0x9999999999999999999999999999999999999999" });
    const r = await run("https://seller.example/api");
    expect(r.verdict).toBe("fail");
    expect(r.checks.find((c) => c.id === "inam.extension")?.label).toMatch(/payTo is not an address this INAM ID proved control of/);
  });

  it("passes the binding and reads receipts when payTo is the INAM ID's proven wallet", async () => {
    stub({ extensions: { inam: { info: { did: DID } } }, linked: PAYTO, directory: true });
    const r = await run("https://seller.example/api");
    expect(status(r, "inam.link")).toEqual(["pass"]);
    expect(status(r, "inam.extension")).toEqual(["pass"]);
    expect(r.checks.find((c) => c.id === "inam.reputation")?.label).toMatch(/countersigned, 3 countersigned receipts/);
    expect(status(r, "webbotauth.directory")).toEqual(["pass"]);
  });

  it("a 402 whose headers overflow Node's limit is a warn that names the cause, not 'unreachable'", async () => {
    const overflow = Object.assign(new TypeError("fetch failed"), { cause: { code: "UND_ERR_HEADERS_OVERFLOW" } });
    const f = (async (u: string) => (String(u) === "https://seller.example/api" ? Promise.reject(overflow) : new Response(null, { status: 404 }))) as typeof fetch;
    const r = await checkTarget("https://seller.example/api", { registryUrl: REG, fetch: f, noRdap: true });
    expect(r.checks.find((c) => c.id === "x402.response")).toMatchObject({ status: "warn", label: expect.stringMatching(/headers exceed/) });
    expect(r.verdict).toBe("caution");
    const down = await checkTarget("https://seller.example/api", { registryUrl: REG, fetch: (async () => Promise.reject(new TypeError("fetch failed"))) as typeof fetch, noRdap: true });
    expect(down.checks.find((c) => c.id === "x402.response")).toMatchObject({ status: "fail", label: "Endpoint unreachable" });
  });

  it("an unreachable registry is a warn, never a pass (wallet and URL targets)", async () => {
    stub({ erc8004Owned: 1, feedback: { clients: ["0x2222222222222222222222222222222222222222"], total: 5, receiptBacked: 2 }, registryDown: true });
    const r = await run(PAYTO);
    expect(r.checks.find((c) => c.id === "inam.link")).toMatchObject({ status: "warn", label: expect.stringMatching(/registry unreachable/) });
    expect(r.verdict).toBe("caution");
    expect((await run("https://seller.example/api")).verdict).not.toBe("pass");
  });

  it("a registry that lists the wallet but 503s on the agent lookup never yields a pass (wallet, did and URL targets)", async () => {
    stub({ extensions: { inam: { info: { did: DID } } }, linked: PAYTO, agentDown: true, erc8004Owned: 1, feedback: { clients: ["0x2222222222222222222222222222222222222222"], total: 5, receiptBacked: 2 } });
    const w = await run(PAYTO);
    expect(w.checks.find((c) => c.id === "inam.reputation")).toMatchObject({ status: "warn", label: expect.stringMatching(/unreachable/) });
    expect(w.verdict).toBe("caution");
    const d = await run(DID);
    expect(d.checks.find((c) => c.id === "inam.agent")).toMatchObject({ status: "warn", label: expect.stringMatching(/unreachable/) });
    expect(d.verdict).toBe("caution");
    const u = await run("https://seller.example/api");
    expect(u.checks.find((c) => c.id === "inam.extension")).toMatchObject({ status: "warn" });
    expect(u.verdict).not.toBe("pass");
  });

  it("ERC-8004 sources down is a warn, never a pass", async () => {
    stub({ erc8004Owned: 1, erc8004Down: true });
    const r = await run(PAYTO);
    expect(r.checks.find((c) => c.id === "erc8004.identity")).toMatchObject({ status: "warn", label: expect.stringMatching(/could not check/) });
    expect(r.verdict).not.toBe("pass");
  });

  it("a rate-limited default RPC falls back to the second one", async () => {
    stub({ erc8004Owned: 1, rpcPrimary429: true });
    const r = await run(PAYTO);
    expect(r.checks.find((c) => c.id === "erc8004.identity")).toMatchObject({ status: "pass", label: expect.stringMatching(/on-chain on Base: 1/) });
  });

  it("payTo history is an info line that never moves the verdict, and never shows the keyed endpoint", async () => {
    const withHistory = (w: World) => (stub(w), checkTarget("https://seller.example/api", { registryUrl: REG, transfersRpc: { 8453: HISTORY } }));
    const line = (r: Awaited<ReturnType<typeof run>>) => r.checks.find((c) => c.id === "payto.history");

    const none = await (stub({}), run("https://seller.example/api"));
    expect(line(none)).toBeUndefined(); // no source configured: no line

    const busy = await withHistory({ history: { from: ["0xAAA", "0xaaa", "0xbbb"] } });
    expect(line(busy)).toMatchObject({ status: "info", label: "payTo 0x111111…1111 has received 3 USDC transfers from 2 senders on Base since 2026-09-01" });
    expect(busy.verdict).toBe(none.verdict);

    expect(line(await withHistory({ history: { from: [] } }))?.label).toBe("payTo 0x111111…1111 has never received USDC on Base");
    expect(line(await withHistory({ history: { from: ["0xa"], more: true } }))?.label).toContain("over 1000 USDC transfers");

    const down = await withHistory({ history: "down" });
    expect(line(down)).toMatchObject({ status: "info", label: "payTo history on Base: could not read" });
    expect(JSON.stringify(down)).not.toContain("SECRETKEY");
    expect(down.verdict).toBe(none.verdict);
  });

  it("fails on a non-402 answer and on plain http", async () => {
    stub({ status: 200 });
    expect((await run("https://seller.example/api")).checks.find((c) => c.id === "x402.response")).toMatchObject({ status: "fail" });
    expect(status(await run("http://seller.example/api"), "tls")).toEqual(["fail"]);
  });

  it("retries POST when GET is refused and reads the 402 there", async () => {
    stub({ status: 402, postOnly: true });
    const r = await run("https://seller.example/api");
    expect(status(r, "x402.response")).toEqual(["pass"]);
  });

  it("warns, not fails, when GET is refused with 405 (POST-only / MCP endpoint)", async () => {
    stub({ status: 405 });
    const r = await run("https://seller.example/api");
    expect(status(r, "x402.response")).toEqual(["warn"]);
    expect(r.verdict).not.toBe("fail");
  });

  it("checks a did: unknown is fail, known shows evidence and its wallet", async () => {
    stub({ linked: PAYTO });
    const r = await run(DID);
    expect(status(r, "inam.agent")).toEqual(["pass"]);
    expect(status(r, "inam.reputation")).toEqual(["warn"]); // countersigned only -> escrow
    expect(r.checks.some((c) => c.id === "erc8004.identity")).toBe(true);
    expect((await run("did:key:z6MkUnknown")).verdict).toBe("fail");
  });

  it("rejects an unrecognized target", () => {
    expect(() => checkTarget("seller.example")).toThrow(/unrecognized target/);
  });

  it("parses x402 v1 options and picks registrable domains", () => {
    expect(paymentOptions({ accepts: [{ network: "base-sepolia", maxAmountRequired: "500", payTo: PAYTO, asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e" }] })[0]).toMatchObject({ chainId: 84532, testnet: true, price: "0.0005 USDC" });
    expect(registrableDomain("api.weather.example.co.uk")).toBe("example.co.uk");
    expect(registrableDomain("x402.coinstats.app")).toBe("coinstats.app");
  });
});

describe("verifyDirectoryResponse", () => {
  const body = JSON.stringify(httpMessageSignaturesDirectory([key.publicKey]));
  it("accepts a directory signed by a key it lists, for the right authority", () => {
    const h = new Headers(directoryResponseHeaders("agent.example", key.privateKey));
    expect(verifyDirectoryResponse("agent.example", h, body)).toMatchObject({ valid: true, keys: 1 });
    expect(verifyDirectoryResponse("other.example", h, body)).toMatchObject({ valid: false, reason: "signature does not verify" });
  });
  it("rejects unsigned, expired, and foreign-key directories", () => {
    expect(verifyDirectoryResponse("agent.example", new Headers(), body).reason).toBe("response is not signed");
    const old = new Headers(directoryResponseHeaders("agent.example", key.privateKey, { created: 1000 }));
    expect(verifyDirectoryResponse("agent.example", old, body).reason).toBe("signature expired");
    const other = keypairFromPrivateKey(new Uint8Array(32).fill(7));
    const h = new Headers(directoryResponseHeaders("agent.example", other.privateKey));
    expect(verifyDirectoryResponse("agent.example", h, body).reason).toBe("keyid matches no listed key");
  });
});

describe("injected fetch and next step (hosted check)", () => {
  it("routes every outbound request through opts.fetch, with the same result as global fetch", async () => {
    stub({ linked: PAYTO, erc8004Owned: 1 });
    const viaGlobal = await run("https://seller.example/api");
    const stubbed = globalThis.fetch;
    const urls: string[] = [];
    vi.stubGlobal("fetch", () => Promise.reject(new Error("global fetch used")));
    const viaOpt = await checkTarget("https://seller.example/api", { registryUrl: REG, fetch: ((u: string, i?: RequestInit) => (urls.push(u), stubbed(u, i))) as typeof fetch });
    expect({ ...viaOpt, checkedAt: "" }).toEqual({ ...viaGlobal, checkedAt: "" });
    expect(urls).toContain(`${REG}/v1/agents/${encodeURIComponent(DID)}/reputation`);
  });

  // A Celo seller: one agent on Celo and one on Base, with different counts, so the source of the number shows.
  const celoFetch = (network: string, celoRpcDown = false) => {
    const celoCalls: string[] = [];
    const baseCalls: string[] = [];
    const f = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url === "https://celo.example/api") return json({ x402Version: 1, accepts: [{ scheme: "exact", network, maxAmountRequired: "1000", asset: "0xcebA9300f2b948710d2653dD7B07f33A8B32118C", payTo: PAYTO, extra: { name: "USDC" } }] }, 402);
      if (url.startsWith("https://api.8004scan.io/api/v1/agents")) return json({ items: [{ chain_id: 42220, token_id: 9, owner_address: PAYTO, total_feedbacks: 2 }, { chain_id: 8453, token_id: 7, owner_address: PAYTO, total_feedbacks: 3 }] });
      if (url.startsWith(`${REG}/v1/agents/search`)) return json({ agents: [], hasMore: false });
      if (url.includes("base.org") || url.includes("base-rpc")) baseCalls.push(url);
      if (url === "https://celo-rpc.publicnode.com") {
        const data: string = JSON.parse(String(init?.body)).params[0].data;
        celoCalls.push(data.slice(0, 10));
        if (celoRpcDown) return new Response("unavailable", { status: 503 });
        if (data.startsWith("0x70a08231")) return rpcResult(word(1)); // balanceOf
        if (data.startsWith("0x42dd519c")) return rpcResult(word(32) + word(1) + "22".repeat(20).padStart(64, "0")); // getClients
        if (data.startsWith("0x81bbba58")) return rpcResult(word(data.includes(Buffer.from("inam-receipt").toString("hex")) ? 0 : 4) + word(0) + word(0)); // getSummary
      }
      return new Response("unexpected", { status: 599 });
    }) as typeof fetch;
    return { f, celoCalls, baseCalls };
  };

  it.each(["eip155:42220", "celo"])("reads ERC-8004 on Celo for a payTo on %s, never on Base", async (network) => {
    const { f, celoCalls, baseCalls } = celoFetch(network);
    const r = await checkTarget("https://celo.example/api", { registryUrl: REG, fetch: f });
    expect(r.payment?.accepts[0]).toMatchObject({ chainId: 42220 });
    expect(r.checks.find((c) => c.id === "erc8004.identity")?.label).toMatch(/on-chain on Celo: 1/);
    expect(r.checks.find((c) => c.id === "erc8004.feedback")).toMatchObject({ status: "warn", label: "ERC-8004 feedback: 4, none tied to a task receipt" });
    expect(celoCalls).toContain("0x81bbba58");
    expect(baseCalls).toEqual([]);
  });

  it("says so when the feedback count comes from the indexer", async () => {
    const { f } = celoFetch("eip155:42220", true);
    const r = await checkTarget("https://celo.example/api", { registryUrl: REG, fetch: f });
    expect(r.checks.find((c) => c.id === "erc8004.feedback")).toMatchObject({ status: "warn", label: "ERC-8004 feedback: 5 across all chains (indexer count, not read on-chain)" });
  });

  it("suggests a step from the worst line", async () => {
    stub({});
    expect(nextStep(await run("https://seller.example/api"))).toMatch(/ERC-8004/);
    stub({ status: 200 });
    expect(nextStep(await run("https://seller.example/api"))).toMatch(/x402 paywall/);
    expect(nextStep({ target: "x", kind: "url", verdict: "pass", checkedAt: "", checks: [{ id: "tls", status: "pass", label: "ok" }] })).toMatch(/Nothing failed/);
  });
});
