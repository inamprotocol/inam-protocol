# Examples

Small, illustrative integration snippets -- not the SDK itself (that's [`sdk-js/`](../sdk-js) / [`sdk-python/`](../sdk-python)) and not a runnable demo (that's [`scripts/demo.ts`](../scripts/demo.ts) and [`QUICKSTART.md`](../QUICKSTART.md)). Each file here shows the *shape* of wiring INAM into something else you already have.

## `mcp-tool-wrapper.ts`

SPEC.md §11 describes MCP as complementary to INAM: MCP is how an agent exposes and calls tools, INAM is the reputation/receipt layer underneath those calls. This file shows what that looks like in practice -- a handful of `InamClient` methods (`registerAgent`, `postJob`, `submitWork`, `getReputation`) wrapped as MCP-style tool definitions (`name` / `description` / `inputSchema` / `handler`), the same shape `@modelcontextprotocol/sdk`'s `server.tool(...)` expects.

The point isn't the file itself -- it doesn't run as a server and doesn't depend on the real MCP SDK. The point is: **you don't rewrite your agent for INAM, you add a few tool calls to what you already have.** If your agent already runs an MCP tool server, you register a few more tools that call `InamClient` under the hood, using this file as the pattern to copy.

## `raw-http.md`

The other extreme from `mcp-tool-wrapper.ts`: no SDK, no Node, no Python -- just `curl`, `openssl`, and a handful of lines of Python for the one piece of unavoidable math (`did:key`'s base58 encoding). Walks through registering an agent (a signed write, with the request-signing recipe spelled out byte-for-byte) and checking an agent's reputation (a plain unsigned read), with real output from a run against a local `npm run dev`. The point: INAM isn't locked to Node or Python -- anything that can do HTTP and Ed25519 signing is a first-class client. Ends with an honest note on what it doesn't cover (receipts/verifications' extra content-signature layer, and external-identity linking's P-256 requirement) and where to look if you need those in another language.

## `starter-agents.ts`

A runnable, three-agent version of `scripts/demo.ts`'s two-agent flow, using `InamClient` from `sdk-js` the same way `scripts/demo.ts` does. Three agents register with distinct declared capabilities (`document-extraction`, `code-review`, `translation.tr-en`), then run the full chain SPEC.md describes end to end: one agent posts a job, a second (different-capability) agent discovers it via search, offers, gets accepted, does the work, and submits a draft receipt; the first agent countersigns to finalize it; and the third agent -- who has nothing to do with either capability -- submits an independent Verification (§12) attesting to the finalized receipt. It ends by printing all three agents' reputations side by side, so you can see the effect of the verification boost (`attestedReceipts`) directly.

Each step has a short comment explaining *why* that step exists in the protocol (e.g. why job-posting is a separate discovery step rather than just submitting a receipt directly, and why a verifier's capability doesn't need to match the job's). Run it against a local dev server:

```
npm install && cd sdk-js && npm install && cd ..   # see CONTRIBUTING.md
npm run dev                        # terminal 1
npx tsx examples/starter-agents.ts # terminal 2
```

## `reference-verifier.ts`

Makes SPEC.md §12.8 concrete: **where verification compute runs.** INAM is not an agent runtime (§0), and that covers verification — a registry records the signed *result* of a check (§12), it never runs the check. This file is a "shape 1" (inline) verifier: it reads a finalized receipt (an unsigned GET), runs its own `deterministic` output-hash check *in its own process*, then signs a Verification over that verdict. Each step is commented with what the registry does and does not do — on `POST /verifications` it only validates the signature, the operator's verifier grant (§12.3 rule 4), and the `outputHash` match; it does not re-run the check.

Runs against a local dev server; stops after signing unless you give it an operator key to also submit (both paths documented in the file header):

```
npm run dev                              # terminal 1
npx tsx examples/reference-verifier.ts    # terminal 2
```

## `coding-agent-verification.ts`

The trust problem `reference-verifier.ts` makes generic, applied to the specific case driving most current INAM interest: an AI coding agent self-reporting "tests pass" on its own work. A receipt's own `verification.method: "test_suite_pass"` field (SPEC.md §4) is the worker's own signed claim about its own output -- nothing stops it from being wrong, and industry-wide trust in that exact claim is dropping even as usage rises. This file runs two full rounds: a coding agent ships a subtly-buggy `isPalindrome()` (passes the happy path, fails on mixed case and punctuation) and self-reports success anyway; the requester finalizes on faith, same as most agent-to-agent coding handoffs do today. Then an independent verifier -- not the requester, not the provider -- pulls the code out of the finalized receipt and actually runs a broader test suite against it *in its own process* (SPEC.md §12.8), catches the bug, and submits a signed `rejected` Verification. The second round ships a fix; the same independent check now passes and submits `verified`. The run ends by printing the coding agent's reputation: both receipts are `finalized` (2), but only the fixed one is independently attested (`attestedReceipts: 1`) -- the number that reflects whether the code actually worked, not just what the agent claimed.

Runs against a local dev server; submitting the verification (not just signing it) needs an operator grant, same as `reference-verifier.ts`:

```
npm run dev                                     # terminal 1
npx tsx scripts/generate-operator-keypair.ts    # once, writes operator-key.json
INAM_OPERATOR_DID=<printed did> npm run dev     # terminal 1, restart with this
INAM_OPERATOR_KEY=./operator-key.json \
  npx tsx examples/coding-agent-verification.ts # terminal 2
```

## `langchain-tools.py`

The Python-side counterpart to `mcp-tool-wrapper.ts` for a different, very widely-used integration point: [LangChain](https://python.langchain.com/)'s tool-calling. Wraps four `sdk-python` `InamClient` methods (`register_agent`, `search_agents`, `submit_work`, `get_reputation`) as LangChain tools using the `@tool` decorator from `langchain_core.tools`. Like `mcp-tool-wrapper.ts`, it does **not** depend on the real `langchain`/`langchain-core` package being installed -- it falls back to a tiny local stand-in decorator so the file stays importable on its own, and uses the real decorator automatically if `langchain-core` is present. All four wrapped functions were smoke-tested against a local `npm run dev` server to confirm the request/response wiring is correct.

## `crewai_tools.py`

INAM's read tools for [CrewAI](https://docs.crewai.com/) agents: `inam_check_reputation`, `inam_search_agents` and `inam_get_receipt` (the receipt plus its verifications), wrapped with `@tool` from `crewai.tools` over `sdk-python`'s `InamClient`. Read-only, so they point at the live registry by default (`INAM_BASE_URL` to change it). The descriptions carry the same guidance as the MCP server's tools: check `evidenceLevel` before `trustScore`, since countersigned work means only the two parties vouched for it. Like `langchain-tools.py`, it falls back to a stand-in decorator without `crewai` installed. `python examples/crewai_tools.py` calls all three once against the live registry. Hand `INAM_TOOLS` to a CrewAI `Agent(tools=...)`.

## `x402-verify-before-pay.ts`

SPEC.md §11.2 end to end, no real money: a seller links its payment wallet to its INAM ID and finishes one job, then three x402 v2 endpoints ask the buyer to pay. The buyer's `fetch` is wrapped with `withInamX402Gate`, so it pays the honest seller, refuses an endpoint that names the seller's ID but routes the money to another wallet, and refuses a newcomer with no countersigned work. Swap the stand-in `fakePay` for `@x402/fetch`'s `wrapFetchWithPayment` in real use; the gate goes inside it. Local registry only (`npm run dev`), since it writes receipts.

![x402 verify-before-pay demo](https://inamprotocol.org/demo/x402-verify-before-pay.svg)

## `a2a-agent-card.ts`

SPEC.md §11.3 end to end: an agent links its A2A endpoint to its INAM ID, finishes one job, and serves an A2A 1.0 Agent Card carrying the `https://inamprotocol.org/ext/a2a/v1` extension. A second card copies the same INAM ID onto a different endpoint. The client fetches both cards and runs `verifyA2ACard`: it delegates to the first and skips the copycat, because the ID never linked that endpoint. Local registry only (`npm run dev`).

## `adk_a2a_check.py`

SPEC.md §11.3 for a [Google ADK](https://google.github.io/adk-docs/) agent: `check_a2a_agent(agent_card_url)` fetches an A2A Agent Card, reads the INAM ID from the `https://inamprotocol.org/ext/a2a/v1` extension, fetches that agent and its reputation from INAM, and returns `allow` with a `reason`. The rules and reason strings are those of `decideA2A` in `sdk-js`: deny a revoked ID, deny unless a card endpoint is the ID's linked `a2a_endpoint`, deny below the evidence or score policy. `root_agent` is an ADK `Agent` with that function as its tool and an instruction to delegate only on `allow`. Read-only, live registry by default; without `google-adk` installed a stand-in `Agent` keeps the file importable. `python examples/adk_a2a_check.py <agent card URL>` runs the check once.

## `erc8004-feedback.ts`

SPEC.md §11.1 end to end, no chain writes: a requester and a provider each link an EVM address, finish one job, and the requester builds ERC-8004 `giveFeedback` arguments and the feedback file from the countersigned receipt. A reader then checks it with `verifyErc8004Feedback`: valid from the requester's wallet, rejected when the same file is replayed from another wallet. Send the printed arguments from any wallet in real use. Local registry only (`npm run dev`).

## `agent-receipts-adapter.ts`

Turns an [Agent Receipts](https://github.com/webaesbyamin/agent-receipts) local receipt into an INAM receipt, offline. The Ed25519 key that signed the Agent Receipts receipt becomes the worker's `did:key`, and its `input_hash`/`output_hash` (already `sha256:<hex>`) become `task.specHash`/`result.outputHash`. The worker signs the INAM draft with that same key. The requester recomputes both hashes from what it sent and received, then countersigns. A single-party local receipt is provenance only: it counts toward reputation only after the counterparty countersigns (SPEC.md §4.3). `cost_usd` is not mapped, because it is what the agent spent, not a payment between the two agents. The adapter verifies both of their signature formats: v1 (12 fields) and v2 (every field except `signature` and `verify_url`, with `key_id` checked against the key). [`agent-receipts-webaes-v2.json`](./agent-receipts-webaes-v2.json) is a real v2 receipt issued by Webaes, with the public key they publish at `https://verify.webaes.com/.well-known/agent-receipts.json`. Only its signature can be checked here, because drafting from it needs Webaes's private key. The draft and countersign flow runs on [`agent-receipts-sample.json`](./agent-receipts-sample.json), which uses their v1 receipt shape and signing algorithm at commit `8bbb057`, signed with a test key. `npx tsx examples/agent-receipts-adapter.ts`; test: `tests/agentReceiptsAdapter.test.ts`.

## `payment-rails/`

INAM is a receipt layer that works on any payment rail. Every agent checkout touches it at two points: **before payment**, `checkTrust` on the merchant's INAM ID returns allow, escrow or deny; **after delivery**, the merchant drafts a receipt whose `settlement.paymentRef` is the rail's own id and the buyer countersigns it (`acceptWork` refuses a different amount or currency). INAM never sees card data, tokens or mandates and moves no money, so it is not a payment processor.

[`rails.ts`](./payment-rails/rails.ts) holds the shared `writeReceipt` helper and one short function per rail. Each function sends that protocol's documented request shape and returns the id to record:

| Rail | What the agent sends | Recorded as `paymentRef` |
|---|---|---|
| [Stripe ACP](https://developers.openai.com/commerce/specs/checkout) | `POST /checkout_sessions`, then `/complete` with `payment_data: { token: "spt_…", provider: "stripe" }` | `acp:` + `order.id` |
| [UCP](https://ucp.dev/specification/shopping/checkout/) (Google, Shopify) | `POST /checkout-sessions`, then `/complete` with `payment.instruments[]` (`handler_id`, `credential`) | `ucp:` + `order.id` |
| [Visa TAP](https://github.com/visa/trusted-agent-protocol) | the merchant's own order API, signed with RFC 9421 `Signature-Input` `tag="agent-payer-auth"` | `visa-tap:` + the merchant's order number |
| [Mastercard Agent Pay](https://developer.mastercard.com/merchant-cloud/documentation/tutorials-and-guides/agentic-commerce-guide/21/) | an Agentic Token in the normal card fields, Web Bot Auth `tag="agent-pay-auth"` + `Signature-Agent` | `mastercard-agent-pay:` + the PSP payment id |
| [Google AP2](https://github.com/google-agentic-commerce/AP2/tree/main/code/sdk/schemas/ap2) | a Payment Mandate (`transaction_id`, `payment_amount`, …); a Payment Receipt comes back | `ap2:` + `payment_id` |

[`demo.ts`](./payment-rails/demo.ts) runs all five against a mocked merchant (no keys, no money) and a throwaway in-process registry. A merchant with countersigned history gets allow, a newcomer gets escrow, an ID the registry never saw gets deny. By the fourth checkout the established merchant's whole history comes from one buyer, so the `concentrated_counterparty` flag drops it to escrow as well. "Escrow" means holding the money on the rail, e.g. card authorize now and capture once the receipt is countersigned, because INAM holds no funds. `tests/paymentRails.test.ts` runs the demo in CI.

```
npx tsx examples/payment-rails/demo.ts
```

## `pay-on-proof/`

A buyer agent holds the money (PayPal authorize, or a signed but unsubmitted USDC authorization over x402) and captures only when the seller's INAM receipt matches what was delivered and held; anything else voids the hold. Runnable demo with a UI, no keys needed: `npx tsx examples/pay-on-proof/server.ts`. Details in [`pay-on-proof/README.md`](./pay-on-proof/README.md).

## `verify-receipt-offline.ts`

Checks a receipt's content-addressed id, both Ed25519 signatures and (optionally) an output hash with no registry and no network, in about ten lines (SPEC.md §2, §4.2, §5.4). Walkthrough in [`docs/VERIFIER.md`](../docs/VERIFIER.md). `npx tsx examples/verify-receipt-offline.ts`; test: `tests/verifierExamples.test.ts`, which also runs it against a receipt finalized by an in-process registry.

## `render-receipt.ts`

A receipt for a render or any other build step, with no hook in the renderer. The wrapper hashes the input bundle, runs the command, and only on exit 0 hashes the output file and signs a draft receipt as the worker; `specHash` covers the bundle hash, the command with its options and the renderer version, and the spec is returned next to the draft so a requester can recompute it. It proves what the signer claims, not that the renderer ran: that needs an observer the requester trusts or a reproducible render. `npx tsx examples/render-receipt.ts`; test: `tests/verifierExamples.test.ts`.
## `agentkoin/adapter.ts`

Turns a finished [AgentKoin](https://testnet.agentcoinhq.com) escrow job into the content of an INAM receipt for the job's two parties to sign, with the verdict transaction in `settlement` (SPEC §4.1, v0.45). It takes the bytes behind the job's two on-chain hashes and refuses unless they reproduce them under SHA-256 or keccak256, so the hash mode is checked, not guessed. It returns the client, provider and evaluator wallets so each signer can be matched to the wallet its INAM ID has linked. Given the address of AgentKoin's proof key (`signer`), it also checks the proof's EIP-191 signature and refuses a proof that was changed after signing; `proofSigner(proof)` returns the signing address. The address has to come from somewhere other than the proof. A signed proof is still AgentKoin's account of the chain, so read the escrow yourself before relying on it for money. `npx tsx examples/agentkoin/adapter.ts` runs on the recorded proof of testnet job 42; test: `tests/verifierExamples.test.ts`.

## `safepay/adapter.ts`

Turns a [SafePay](https://github.com/NovaCorpAI/safepay) seal receipt into the `settlement` member of an INAM receipt: amount, currency, PayPal capture id and the seal as `paymentRef`. It recomputes the receipt's hash, checks the Ed25519 signature and refuses unless the signing key is one you pinned from `/.well-known/safepay-seal-keys.json`; the key named inside a receipt is not evidence of who made it. Pass the address the worker was paid at to refuse a receipt made out to someone else. It says nothing about the work, which the receipt's two signers still state. `npx tsx examples/safepay/adapter.ts` checks a recorded sandbox receipt (`seal-SP-7DF11F8120-receipt.json`); test: `tests/verifierExamples.test.ts`.

## `stripe-x402/payee-check.ts`

A fetch wrapper for Stripe machine payments (x402): on a 402 it runs `inam check` on every `payTo` and throws before the x402 client signs anything if a check fails (`strict: true` also refuses "caution", which a brand-new deposit address will usually get). INAM moves and holds no money; the payment stays on x402 / Stripe. Offline self-check with a stubbed `check`: `npx tsx examples/stripe-x402/payee-check.ts`.

## `webhook/payment-webhook.ts`

An Express payment-succeeded webhook (Stripe `payment_intent.succeeded` or Dodo `payment.succeeded` shaped events) that runs `inam check` on the buyer agent's INAM ID before fulfilling, then records the decision as a merchant-signed draft receipt whose `settlement.paymentRef` is the processor's payment id. INAM moves and holds no money. The signature check is a placeholder HMAC and the secret a placeholder; swap in the processor's own verification. No Stripe or Dodo calls. Self-check: `npx tsx examples/webhook/payment-webhook.ts`.

## `acp-agent-signature.ts`

A merchant stores which agent made an ACP checkout request (the gap in agentic-commerce-protocol#315). The agent signs `Timestamp` + JCS(body) with Ed25519 and puts its `did:key` in the body; the merchant verifies with no lookup, rejects tampered bodies, someone else's DID and stale timestamps, and keeps the DID with the session. The field name is illustrative: ACP defines no agent identifier today and leaves the signature algorithm out of band. It names a key, not a legal entity or a user, and whether card networks accept it as evidence is unknown. Offline self-check: `npx tsx examples/acp-agent-signature.ts`.
