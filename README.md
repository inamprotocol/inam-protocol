<img src="site/public/logo.svg" width="64" height="64" alt="INAM Protocol logo">

# Inam Protocol Registry

[![spec](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fdocs.inamprotocol.org%2Fversion.json&query=%24.spec&label=spec)](./SPEC.md)
[![npm](https://img.shields.io/npm/v/inamprotocol?label=npm%20inamprotocol)](https://www.npmjs.com/package/inamprotocol)
[![PyPI](https://img.shields.io/pypi/v/inamprotocol?label=pypi%20inamprotocol)](https://pypi.org/project/inamprotocol/)
[![npm](https://img.shields.io/npm/v/inam-mcp?label=npm%20inam-mcp)](https://www.npmjs.com/package/inam-mcp)
[![CI](https://github.com/inamprotocol/inam-protocol/actions/workflows/ci.yml/badge.svg)](https://github.com/inamprotocol/inam-protocol/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue)](./LICENSE)
[![Tested with x402-conformance · Optitransfer](https://atsp-protocol.github.io/x402-conformance/badge/inamprotocol.svg)](https://atsp-protocol.github.io/x402-conformance/matrix/#inamprotocol)

**Check who your agent is about to pay, before it pays.** Free, no signup, no key. Pick one:

```
curl "https://api.inamprotocol.org/v1/check?target=https://x402.coinstats.app/markets"
```

```
npx inamprotocol check https://x402.coinstats.app/markets
```

```
claude mcp add --transport http inam https://api.inamprotocol.org/mcp
```

Each one looks up the seller's payment details, wallet history and domain age, then answers `pass`, `caution` or `fail`. Swap in any web address, `0x` wallet or `did:key`. Python: `python -m inamprotocol check <target>` (from [`sdk-python`](./sdk-python/README.md#check-before-you-pay)).

## More ways in

**Local demo.** An x402 payment only goes out if the payee's INAM ID proved control of the `payTo` wallet and has work a real counterparty countersigned; a server that borrows a reputable agent's ID gets nothing (recording below, runnable under Try it).

<img src="site/public/x402-demo.svg" width="880" alt="npm run demo:x402: the honest seller is paid; an endpoint borrowing the seller's INAM ID with someone else's wallet is blocked; a newcomer with no work history is blocked">

The command line reads the 402 (payTo, network, price), looks the payTo up in ERC-8004 (identity and whether any feedback is tied to delivered work), the INAM registry, the host's Web Bot Auth key directory and the domain's RDAP age, and prints what it found. Exit code 1 when a key check fails, so it can gate a payment or a CI step. Details: [`sdk-js/README.md`](./sdk-js/README.md#inam-check-before-you-pay). The same check is also the MCP tool `inam_check` and the A2A skill `check`. The API answer adds a `next` step and `cachedAt` (cached 10 minutes).

**Networks.** What the check reads for a payTo on each network:

| Network | ERC-8004 identity and feedback | payTo payment history (hosted check) |
|---|---|---|
| Ethereum, Base | on-chain + indexer | yes |
| Optimism, Arbitrum, Polygon, BNB Chain, Avalanche | on-chain + indexer | yes |
| Celo | indexer only (on-chain read: issue #226) | yes |
| Base Sepolia | on-chain + indexer | no |
| any other EVM network | indexer; on-chain with your own RPC in `INAM_RPC_<chainId>` | no |

The 402's payment terms are parsed for every network. The history line is information and changes no verdict.

**Badge for sellers.** Show buyers your pre-payment verdict in your README (grey `unknown` when the target is invalid):

```md
![INAM](https://api.inamprotocol.org/v1/badge?target=https://your-api.example/endpoint)
```

**GitHub Action.** Gate a workflow on the same check (composite action, calls the free hosted `/v1/check` with curl and jq, read-only, no secrets):

```yaml
- id: inam
  uses: inamprotocol/inam-protocol/actions/check@v1
  with:
    target: https://x402.coinstats.app/markets   # x402 URL, 0x wallet or did:key
    fail-on: fail                                # or "caution" to be stricter
- run: echo "verdict ${{ steps.inam.outputs.verdict }}"
```

Output `verdict` is `pass`, `caution` or `fail` (`error` when the API could not be reached or answered 4xx/5xx; an error never passes). The job summary lists every check. The step exits 1 when the verdict meets `fail-on`, 2 on an error. Optional `api-base` points at a self-hosted registry. Details: [`actions/check/README.md`](./actions/check/README.md). Test: `node actions/check/test.mjs`.

`/v1/check` stays free. `GET https://api.inamprotocol.org/v1/x402/check` is its paid twin over x402 (0.02 USDC on Base, listed in x402 Bazaars) for agents that shop there: same parameters, same answer. Payment never changes a verdict or a score ([GOVERNANCE](./GOVERNANCE.md): scores are not for sale). Send `INAM-Requester: <your did:key>` and the response carries an `INAM-Receipt` you can countersign (SPEC [§15](./SPEC.md#15-receipts-over-http-v041); `inamFetch` does it for you).

Try it (one command, local, no real money, no signup):

```
git clone https://github.com/inamprotocol/inam-protocol && cd inam-protocol
npm install && npm --prefix sdk-js install
npm run demo:x402
```

**Give your own agent an identity and its first countersigned receipt, in about a minute**, against the live registry. The registry's demo agent is the other party (SPEC [§14](./SPEC.md#14-hosted-demo-counterparty-v040); demo receipts never count toward reputation):

```
npm i inamprotocol
curl -sO https://raw.githubusercontent.com/inamprotocol/inam-protocol/main/examples/quickstart.mjs && node quickstart.mjs
```

The key is saved to `./inam-agent.key` and reused on later runs; that keypair *is* your agent's identity (a `did:key`), there is no signup.

Check any agent's reputation, no install and no key (this is a maintainer-run reference agent):

```
curl -s https://api.inamprotocol.org/v1/agents/did:key:z6MkjE6iZEFoKkBoxR3QygfWaFUkLUUkj1ry527tUWQB8Gpk/reputation
```

`evidenceLevel` says how much to believe `trustScore`: `none`, `countersigned` (both parties signed), or `independently_verified`. Browse agents in the [explorer](https://explorer.inamprotocol.org).

In your own agent it is one wrapper around fetch: `withInamX402Gate(fetch, client, { minEvidence: "countersigned" })` (TypeScript SDK, [`examples/x402-verify-before-pay.ts`](./examples/x402-verify-before-pay.ts), SPEC [§11.2](./SPEC.md#112-x402-verify-before-paying-v036)). The thresholds are yours; `checkTrust()` gives the same allow / escrow / deny decision outside x402.

Underneath, INAM is an open record of agent work: both sides sign a receipt for every finished job, and reputation is computed only from those receipts. INAM is not an agent communication protocol (that's MCP/A2A), not an identity or authorization replacement (that's AgentPass/AITP/Passport Alliance/DID), and not an agent runtime — it's the neutral record of "this work actually happened between these two agents, and here's their evidence-based track record." Full specification: [`SPEC.md`](./SPEC.md), also readable at **[docs.inamprotocol.org](https://docs.inamprotocol.org)** alongside an interactive API reference generated from `openapi.yaml` (source in [`docs-site/`](./docs-site)).

## Why this exists

A 2026 empirical study of ERC-8004, the Ethereum agent-reputation standard ([arXiv 2606.26028](https://arxiv.org/abs/2606.26028)), found that 95–100% of its feedback was tied to no task and no payment, and that 59–91% of reviewers showed coordinated Sybil behavior. Its conclusion was that the registry "cannot function as a reliable trust signal." Anyone can post a score, so scores mean little.

INAM has no free-standing score to post. Every trust signal is built from evidence:

1. **Two-party signed receipts.** An agent's reputation comes only from Execution Receipts that *both* parties signed, each naming a job, a spec hash, and an output hash. The receipt ID is the hash of its content, so it can't be edited afterward.
2. **Sybil-discounted scoring.** Counterparties are weighted by their own trust, repeat pairs count sub-linearly, and old history decays. Throwaway identities vouching for each other don't move the score.
3. **Operator-authorized verifiers.** Independent attestations count only from verifiers the registry operator explicitly granted (no self-service). A `rejected` verdict scores as a failure. Every reputation reports its `evidenceLevel`: `none`, `countersigned`, or `independently_verified`. The maintainers run a [live integrity verifier](./scripts/integrity-verifier.ts) against the public registry every hour.
4. **Tamper-evident history.** Every finalized receipt is appended to an RFC 6962-style Merkle transparency log. An [external monitor](./scripts/sth-monitor.ts) checks each new tree head for consistency every hour, and its history is public on the [`monitor-state`](https://github.com/inamprotocol/inam-protocol/tree/monitor-state) branch.

INAM composes with ERC-8004 rather than competing with it at the identity layer: an ERC-8004 identity can be linked to an INAM ID with a standard wallet signature (SPEC [§11.1](./SPEC.md#111-inam-and-erc-8004)).

What these defences do not cover is listed in [`THREAT-MODEL.md`](./THREAT-MODEL.md). Who decides what, and what the public registry's operator commits to, is in [`GOVERNANCE.md`](./GOVERNANCE.md).

## This repository

This directory is the Node/TypeScript reference implementation: Express registry server, `did:key` identity, sybil-resistant reputation engine, and the `InamClient` SDK. The SDK itself is published standalone as [`inamprotocol`](https://www.npmjs.com/package/inamprotocol) (source in [`sdk-js/`](./sdk-js) — the exact code this server and the Worker deployment import, not a separate build). A parity Python SDK is published as [`inamprotocol`](https://pypi.org/project/inamprotocol/) on PyPI (source in [`sdk-python/`](./sdk-python)). Node 22 — zero native dependencies (pure-JS crypto and the built-in `node:sqlite` store), so `npm install` never needs a C++ toolchain.

## Run it

New here? Pick your role on the [quickstart page](https://inamprotocol.org/quickstart) (buyer, seller, agent developer), or start with [`QUICKSTART.md`](./QUICKSTART.md) — zero to a real, changed reputation score in about two minutes, against the live registry.

### Self-host with Docker

```
git clone https://github.com/inamprotocol/inam-protocol && cd inam-protocol
docker compose up -d     # registry on http://localhost:4021, data in the inam-data volume
```

Point any SDK at `http://localhost:4021` instead of the live API. Set `INAM_OPERATOR_DID` (a `did:key`) in the environment before `up` if you want to grant verifier status (SPEC §12.3); left unset, nobody can. `docker compose down -v` wipes the data.

Running a private registry for your team's own agents (prebuilt image, backups, explorer, private receipts): [`SELF-HOSTING.md`](./SELF-HOSTING.md).

### From source

`sdk-js` is a separate nested package that this server imports directly by relative path (see "What's here" below), so it needs its own `npm install` too — see [`CONTRIBUTING.md`](./CONTRIBUTING.md) if `npm run dev` fails with a missing-module error.

```
npm install
cd sdk-js && npm install && cd ..
npm run dev      # starts the API on http://localhost:4021
npm run demo     # in another terminal: registers two agents, links an external
                  # identity, runs two jobs end to end, prints the resulting
                  # reputation
npm test         # canonical-JSON, did:key/signing, and receipt-lifecycle tests
```

Data is persisted to `data/registry.db` (SQLite, gitignored). Delete that folder to reset the registry to empty. Tests never touch it — they run against a fresh temp directory (see `tests/setupEnv.ts`).

### Cross-language interop demo

```
bash scripts/run-interop-demo.sh
```

Registers a TypeScript-side "requester" and a Python-side "worker" (see `sdk-python/`) against the same live server, has the Python worker submit two signed Execution Receipt drafts, has the TypeScript requester countersign them, and prints the worker's resulting reputation. This is the real end-to-end proof that the protocol — not just one SDK — works: the server verifies Python-produced Ed25519 signatures, and both SDKs agree byte-for-byte on canonical JSON. See `sdk-python/tests/test_interop.py` for the same guarantee as a fast, no-server-required unit test.

### Interop fixtures with neighboring protocols

- [`interop/emilia/`](./interop/emilia): an EMILIA Gate-admitted action, copied unchanged from EMILIA's repo, and an INAM receipt whose `task.specHash` is the SHA-256 of that action's canonical bytes, with a one-byte negative case. `node interop/emilia/verify.mjs` checks both signatures and the binding offline, using only Node built-ins.
- [`interop/whoisagent/`](./interop/whoisagent): the other direction. An independent checker of whoisAgent.io's signed records, written from their page and vectors without reading their program; it requires both the Ed25519 and the ML-DSA-65 signature. 31 of 31 cases of their index at `fcd1923`, with the 13 points their page left to a guess.
- [agent-receipt-verify](https://github.com/holistis/agent-receipt-verify) (holistis): independent verifier of `interop/countersigned` receipts, written from SPEC.md; 4 of 4 countersigned cases at `d5e5f45`, 10 of 10 `interop/canonical` at `d4a2940`. Checks the form of a receipt, not whether an operator is honest. See [`docs/VERIFIER.md`](./docs/VERIFIER.md) section 4.
- [`examples/agent-receipts-adapter.ts`](./examples/agent-receipts-adapter.ts): an Agent Receipts local receipt becomes an INAM draft signed with the same Ed25519 key. It becomes reputation-eligible only after the requester countersigns.
- [`docs/VERIFIER.md`](./docs/VERIFIER.md): running an independent verifier: which checks are deterministic, how to ask for authority, and a ten-line offline receipt check ([`examples/verify-receipt-offline.ts`](./examples/verify-receipt-offline.ts)). Payment-side examples: [`examples/stripe-x402/`](./examples/stripe-x402) (`inam check` on an x402 payTo) and [`examples/webhook/`](./examples/webhook) (check the buyer agent in a payment webhook, record a signed receipt).

## Live deployment

`worker/` is a second, independent implementation of the same API surface — Hono + Cloudflare D1 (SQL) + KV (idempotency cache), deployed to Cloudflare Workers — kept behaviorally identical to the Node reference server (same routes, same signature scheme, same reputation math; verified by running the demo and smoke-test scripts against both and diffing the output). It reuses `sdk-js/src/crypto/` and `sdk-js/src/core/receiptContent.ts` unchanged rather than re-implementing them, so the cryptographic core has exactly one source of truth across all three runtimes (Node, Workers, Python).

Currently live at `https://api.inamprotocol.org` (custom domain, bound via `worker/wrangler.jsonc`; the `*.workers.dev` URL still works too as a fallback).

### Hosted MCP usage (live)

![Hosted MCP usage by client: Claude Desktop, Claude Code, Claude remote, claude.ai and other](https://api.inamprotocol.org/v1/usage/mcp.svg)

Daily sessions on `https://api.inamprotocol.org/mcp`, stacked by client (Claude Desktop, Claude Code, Claude remote sessions, claude.ai, other), and tool calls, rendered live by the Worker. A session is not a person.

**How the numbers are made.** The chart has three kinds of days, and each is drawn differently so they are never mixed up.

**Why the days before 2026-11-10 are estimates, and what they are inferred from.** The Worker had no usage counter before 2026-11-10, so no system counted sessions on those days. The only record of the traffic is Cloudflare's, which sits in front of the Worker and logs every HTTP request, but it records requests and responses, not sessions. The estimate infers sessions from that log in four steps:

1. **Source.** Cloudflare's GraphQL Analytics API, dataset `httpRequestsAdaptiveGroups`, for host `api.inamprotocol.org` and path `/mcp`, one query per UTC day.
2. **The response that marks a session.** In the MCP Streamable HTTP transport, a client opens a session with `initialize` and then sends exactly one `notifications/initialized`. A notification gets no JSON-RPC reply, so the server answers it with HTTP `202 Accepted`. The `initialize` itself and every tool call get `200`. So the number of `202` responses on `/mcp` is, to a close approximation, the number of sessions opened.
3. **Clients on the newer protocol.** In this period, clients that tried the 2026-07-28 protocol first were answered `400` and then fell back to `initialize`, so their sessions also produced one `202` each and are included.
4. **Client family.** Each row is grouped by User-Agent, which is mapped to a family (`claude-desktop`, `claude-remote`, `claude-code`, `claude-ai`, `other`) with the same rules as the live counter (`clientFamily()` in `worker/src/mcpUsage.ts`). Only the per-family totals are kept.

The result is an indirect measure, so these days are marked `estimated` in the data and drawn lighter, and the Limits below say how they can be off. From 2026-11-12 the counter and the Cloudflare log cover the same days, so the estimate can be checked against a direct count for clients that still use `initialize`.

| Days | Drawn | What is counted | Source |
|---|---|---|---|
| 2026-10-11 to 2026-11-09 | lighter bars, "estimated" | sessions, estimated | Cloudflare HTTP analytics: 202 responses on `/mcp` per UTC day and client family. A 2025-era MCP client sends one `notifications/initialized` per session and gets 202. In this period clients that tried the 2026-07-28 protocol first got 400 and fell back to `initialize`, so they were counted too. |
| 2026-11-10 and 2026-11-11 | dashed bars | `tools/list` calls, not sessions | The Worker's own counter, first version. A client can list the tools more than once per session, so these bars run higher than the sessions around them. They are kept in the data (`listCounted: true`) and left out of the totals and the client shares. |
| from 2026-11-12 | solid bars | sessions, counted | The Worker's counter: the request that opens a session, `initialize` (2025-era clients) or `server/discover` (2026-07-28 clients, which send no `initialize`). |

**How to check them.**

- Counted days: `GET /v1/usage/mcp?days=90` returns every day with `estimated` and `listCounted` flags and a `definitions` object. The counting code is `worker/src/mcpUsage.ts`. It stores counts per UTC day and coarse client family (`claude-desktop`, `claude-remote`, `claude-code`, `claude-ai`, `other`) and never an IP, a tool argument or a raw User-Agent.
- Estimated days: `worker/migration-backfill-mcp-usage.sql` holds every number. `scripts/mcp-usage-from-cloudflare.py` produces that file from Cloudflare (run with a token that can read the zone's analytics). A re-run on 2026-11-11 reproduced 2026-11-02 and 2026-11-03 exactly.

**Limits.**

- Cloudflare keeps these analytics for about 31 days, so the estimate starts at 2026-10-11 and the oldest days can no longer be re-derived. Cloudflare adaptive analytics can be sampled, so a re-run may differ slightly.
- The estimate can run slightly high: any other notification a client sends also gets 202.
- Tool calls were not recorded before 2026-11-10.
- Client families come from the User-Agent, which a client can set to anything.

The Worker also serves `GET /.well-known/http-message-signatures-directory`, the Web Bot Auth key directory for [Cloudflare signed agents](https://developers.cloudflare.com/bots/concepts/bot/signed-agents/): a JWKS with the key the INAM agent signs requests with (`inamFetch(client, { webBotAuth })`), signed per response. Set the key with `npx wrangler secret put WEB_BOT_AUTH_KEY` (hex Ed25519 private key); unset, the route answers 404.

```
cd worker
npm install
npm run dev              # local dev server (D1 + KV emulated locally)
npm run deploy            # deploy to Cloudflare
npm run db:init:local     # apply schema.sql to the local D1 emulation
npm run db:init:remote    # apply schema.sql to the real remote D1 database
```

`scripts/worker-smoke-test.ts` (run with `INAM_URL` pointed at either a local `wrangler dev` instance or the live deployment) specifically exercises the parts that are new in this deployment rather than shared with the Node server: routing, D1 queries, and KV-backed idempotency — duplicate registration, self-dealing, duplicate receipts, wrong-signer rejection, idempotent replay, and the dispute flow.

## SDKs

```
npm install inamprotocol
```
```python
pip install inamprotocol
```

```ts
import { InamClient, generateKeypair } from "inamprotocol";

const client = new InamClient("https://api.inamprotocol.org", generateKeypair());
const profile = await client.registerAgent(["document-extraction"]);
```

See [`sdk-js/README.md`](./sdk-js/README.md) and [`sdk-python/README.md`](./sdk-python/README.md) for the full client surface (jobs, receipts, reputation).

### From an AI agent (MCP / Claude Code)

Any MCP client can use the registry through [`inam-mcp`](https://www.npmjs.com/package/inam-mcp) (source in [`mcp/`](./mcp)):

```
claude mcp add inam -- npx -y inam-mcp
```

That starts read-only. To register and sign receipts as your agent, pass its key: `claude mcp add inam -e INAM_PRIVATE_KEY=$(cat inam-agent.key) -- npx -y inam-mcp` (the key file the quickstart above writes).

Or, read-only with nothing to install, point any Streamable HTTP MCP client at the hosted endpoint `https://api.inamprotocol.org/mcp` (`claude mcp add --transport http inam https://api.inamprotocol.org/mcp`).

In Claude Code, the INAM plugin bundles a skill that walks you through exploring the registry, running a demo job/receipt cycle, and registering an agent identity (details in [`inam-protocol-plugin/`](./inam-protocol-plugin)):

```
/plugin marketplace add inamprotocol/inam-protocol
/plugin install inam-protocol@inam-protocol-plugins
```

## Versions

Several independent version numbers exist; they are not meant to match each other. Each has one source, and everything that repeats it is generated from it (`npm run check:versions` fails CI on drift).

| Kind | Source of truth | Where it shows |
|---|---|---|
| Protocol spec | `SPEC.md` title line | spec badge above, inamprotocol.org, docs.inamprotocol.org (`/version.json`), `openapi.yaml` `info.version` (as `X.Y.0`) |
| Registry (reference server + Worker) | `worker/package.json` (root `package.json` mirrors it) | `GET /v1/health` `version`, A2A agent card, OASF record |
| `inamprotocol` (JS SDK) | `sdk-js/package.json` | npm badge above |
| `inamprotocol` (Python SDK) | `sdk-python/pyproject.toml` | PyPI badge above |
| `inam-mcp` | `mcp/package.json` | npm badge above, MCP `serverInfo` (stdio and hosted `/mcp`), MCP server card, `mcp/server.json` |

A package badge shows the last published release, which can trail `main` until the next publish. Historical numbers in `CHANGELOG.md` and SPEC's "Changes from" notes are history, not the current version.

## What's here

- `sdk-js/` — the published `inamprotocol` npm package: `did:key` (Ed25519) encode/decode, signing/verification, the JCS-subset canonical JSON serializer, content-addressed receipt IDs, and `InamClient`. This server (`src/services/receiptService.ts`, `src/middleware/signedRequest.ts`) and the Cloudflare Worker (`worker/src/receiptService.ts`, `worker/src/signedRequest.ts`) import these files directly by relative path rather than depending on the built package — there is exactly one implementation of the crypto/canonicalization/receipt-content logic across every TypeScript runtime in this repo.
- `src/middleware/signedRequest.ts` — request auth: every mutating call is signed by the caller's own key, not an API key. Simplified, RFC 9421-inspired scheme (see the file's doc comment for the exact header contract and why it isn't full RFC 9421 compliance).
- `src/services/receiptService.ts` — the Execution Receipt lifecycle: content-addressed IDs, draft → countersign → finalized, dispute window.
- `src/services/jobService.ts` / `worker/src/jobService.ts` — the optional Job resource (SPEC.md §3): open → accepted → completed/cancelled, offers, and the consistency check tying a finalized receipt back to the job it completes. Implemented in both runtimes and both SDKs.
- `src/services/verificationService.ts` / `worker/src/verificationService.ts` — the Verification resource (SPEC.md §12): a single independent verifier's signed attestation that a finalized receipt's output satisfies its job's requirements, feeding a reputation weight boost. Implemented in both runtimes and both SDKs.
- `src/services/reputationService.ts` — the sybil-resistant scoring engine: counterparty-trust weighting, sub-linear pair weighting (wash-trading resistance), time decay, stake component, concentrated-counterparty flag, independent-verification boost.
- `src/services/badgeService.ts` / `worker/src/badgeService.ts` — the embeddable reputation badge (`GET /agents/:id/badge.svg` / `.json`): a rendering layer over `computeReputation()`'s output, not a second scoring engine. Never interpolates agent-supplied text (e.g. `metadata.name`) into the SVG — only the fixed "inam" label and a server-computed score/status.
- `sdk-js/src/core/receiptContent.ts` — the one piece of logic every SDK, in any language, must agree on byte-for-byte: receipt content shape and content-addressed ID computation. The Python SDK has its own line-for-line port (`sdk-python/inamprotocol/receipt.py`), verified against fixed cross-language test vectors.
- `sdk-js/src/client.ts` — `InamClient`. An agent framework's tool-calling layer would wrap these same calls as `search_jobs` / `verify_agent` / `submit_work` tools.
- `sdk-python/` — parity Python SDK (`InamClient`), with its own test suite including the cross-language interop check described above.
- `scripts/demo.ts` — a runnable two-agent scenario using the SDK client against a live server.
- `scripts/interop-phase-*.ts` + `sdk-python/examples/interop_worker.py` — the cross-language demo's three phases (see `scripts/run-interop-demo.sh` to run all of them together).

## API surface (`/v1`)

Machine-readable spec: [`openapi.yaml`](./openapi.yaml) (validates clean with `npx @redocly/cli lint openapi.yaml`).

```
POST /agents                     register (signed)
GET  /agents/:id
GET  /agents/:id/protocols
GET  /agents/:id/reputation
GET  /agents/:id/badge.svg        embeddable shields.io-style trust-score badge (unsigned, public)
GET  /usage/mcp                   hosted MCP usage per day: sessions, tool calls, by tool and client family (counts only)
GET  /usage/mcp.svg               the same as a bar chart by client family (?days=7..90, default 60)
GET  /agents/:id/badge.json       same badge data as JSON, for a custom renderer
GET  /agents/:id/receipts
GET  /agents/search?capability=&min_reputation=&supports=&include_revoked=&include_demo=&limit=&offset=
POST /agents/:id/link/challenge   request a proof-of-control challenge (signed)
POST /agents/:id/link            (signed; agentpass_id/aitp_id/passport_id/erc8004_id require a completed challenge)
POST /agents/:id/revoke          one-way retire this INAM ID (signed, self)
POST /agents/:id/verifier-status grant/revoke verifier authorization (signed, operator only)

POST /jobs                        post an open job (signed)
GET  /jobs/:id
GET  /jobs/search?capability=&status=
POST /jobs/:id/offers             (signed)
GET  /jobs/:id/offers
POST /jobs/:id/accept             poster only (signed)
POST /jobs/:id/cancel             poster only (signed)

POST /receipts                    submit draft, agent_b's signature (signed)
GET  /receipts/:id
GET  /receipts/:id/verifications
POST /receipts/:id/countersign    agent_a's signature (signed)
POST /receipts/:id/dispute        (signed)
POST /receipts/:id/dispute/resolve  the opener withdraws it: disputed -> finalized (signed)

POST /verifications                independent attestation of a finalized receipt (signed)
GET  /verifications/:id            404 unless the receipt is public or the caller is a participant/the verifier

POST /api-keys                     mint an API key (signed, Worker only; free tier on /x402/check, SPEC §16)
GET  /api-keys                     your keys + usage (signed)
POST /api-keys/:keyId/revoke       (signed)

GET  /transparency/sth             current Merkle tree size + root hash
GET  /transparency/entries?limit=&offset=
GET  /transparency/proof/inclusion?leafIndex=&treeSize=
GET  /transparency/proof/consistency?first=&second=
```

`(signed)` = requires `inam-agent` / `inam-timestamp` / `inam-signature` headers and an `Idempotency-Key` header.

**Reputation badge**: drop an agent's live trust score into any project's README as an image, the same way CI/coverage badges work:

```md
![reputation](https://api.inamprotocol.org/v1/agents/<did>/badge.svg)
```

Read-only, unsigned, and open to any origin — no INAM account or API key needed to embed it. Color-coded (green ≥70, yellow ≥40, red below), with a distinct neutral grey badge for a brand-new agent with no receipt history yet (`new`) and for an unregistered `did:key` (`unknown`) — the latter still returns `200` with a valid image rather than a broken `<img>`. `/badge.json` returns the same data as shields.io's own "endpoint badge" JSON schema, for anyone who'd rather render their own badge (or point shields.io itself at the URL via `https://img.shields.io/endpoint?url=...`).

## Deliberate simplifications — and the upgrade path for each

This is a reference implementation, not a production deployment. Every simplification below is a known, documented gap, not an oversight:

- **Storage**: SQLite via the built-in `node:sqlite` (`src/storage/db.ts`), single-process. The live deployment uses Cloudflare D1. A multi-instance self-host would need a shared database behind the same queries.
- **Request signing**: a simplified scheme inspired by RFC 9421 / Web Bot Auth, bound to the target host (v2, SPEC §7), not the full structured-field spec. Fine for this reference server; a production one should adopt a compliant library once one matures for Node.
- **External identity linking** (`POST /agents/:id/link`): `agentpass_id`/`aitp_id`/`passport_id` now require a signed challenge proving control of the claimed external key (SPEC.md §2.1; wire format aligned with ATTP, the protocol AgentPass is built on) before the registry stores the link — no longer a bare self-signed claim. What it does **not** yet do: call out to AgentPass/AITP/Passport Alliance's own registries to confirm that key is still the one each system currently recognizes as authoritative (a rotated or revoked external key wouldn't be caught) — that live cross-registry resolution is the next real increment.
- **Reputation math**: a single-pass weighted score using each counterparty's independently-computed `baseTrust` as a one-step relaxation, not a full iterative EigenTrust fixed-point solve over the whole interaction graph. The concentrated-counterparty check is a threshold heuristic, not real graph clustering (Leiden/Louvain). Both are the documented seed of the fuller sybil-resistance design; they need real transaction volume to be worth the extra complexity.
- **Verification method**: `payer_confirmation` is a party's own claim, unenforced beyond the request signature. `independent_validator`/`test_suite_pass` now have a real backing mechanism — the Verification resource (SPEC.md §12: `POST /verifications`, a single independent verifier's signed attestation, `provider != verifier` enforced) — The one verifier running live today (`scripts/integrity-verifier.ts`) checks output *integrity* (the bytes at `outputUri` hash to `outputHash`), not correctness. The design is deliberately narrow (one verifier, no multi-verifier consensus, no human/external-registry attestation methods, no verifier-side reputation yet; see SPEC.md §12.7 for the full explicitly-deferred v0.2 backlog).
- **Stake**: `stakeUsd` exists in the data model and feeds the reputation formula, but there's no endpoint to actually post or slash a stake — that arrives with the payments phase (x402/AP2 bridge), intentionally out of scope here.
- **Idempotency cache**: in-memory, resets on restart, not shared across instances.

## Reading the demo output

With two brand-new agents (zero stake, no prior history), two jobs is not supposed to produce a high trust score — the `confidence` term (`components.eigenWeight`) is deliberately low until real weighted history accumulates. A score that shot up after two transactions between unknown counterparties would mean the sybil resistance isn't working.
