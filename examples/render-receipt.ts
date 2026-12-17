import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";
import { buildSignableContent, canonicalize, publicKeyToDid, sha256Hex, sign, toBase64, type Keypair } from "../sdk-js/src/index.js";

/** A receipt for a render (or any build step) with no hook in the renderer: hash the input bundle, run the
 * command, and only if it exits 0 hash the output file and sign a draft Execution Receipt as the worker.
 * The requester countersigns after recomputing `outputHash` from the file they received.
 *
 * What it proves: this signer claims that this command, at this renderer version, turned this bundle into this
 * file. It does not prove the renderer ran; that needs an observer the requester trusts, or a second render that
 * reproduces the same bytes.
 *
 *   npx tsx examples/render-receipt.ts     # self-check with a stand-in render command */

const SKIP = new Set(["node_modules", ".git"]);
const hash = (data: Uint8Array | string) => `sha256:${sha256Hex(data)}`;

/** One hash over the bundle: every file's path and content hash, in sorted order. `exclude` keeps a previous
 * output inside the bundle directory from changing the input hash. */
export function hashBundle(dir: string, exclude: string[] = []) {
  const skip = new Set(exclude.map((p) => resolve(p)));
  const files = readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => join(e.parentPath, e.name))
    .filter((p) => !skip.has(resolve(p)) && !relative(dir, p).split(sep).some((part) => SKIP.has(part)))
    .map((p) => ({ path: relative(dir, p).split(sep).join("/"), hash: hash(readFileSync(p)) }))
    .sort((a, b) => (a.path < b.path ? -1 : 1));
  return { files, bundleHash: hash(canonicalize(files)) };
}

export interface RenderJob {
  bundleDir: string;
  outputFile: string;
  /** The render command and its options, as argv. It is part of what is signed. */
  command: string[];
  rendererVersion: string;
  requesterId: string;
  worker: Keypair;
  capability?: string;
}

export function renderWithReceipt(job: RenderJob) {
  const createdAt = new Date().toISOString();
  // The spec is published next to the receipt so anyone can recompute specHash from it.
  const spec = { v: "inam-render-spec/1", bundleHash: hashBundle(job.bundleDir, [job.outputFile]).bundleHash, command: job.command, rendererVersion: job.rendererVersion };
  const run = spawnSync(job.command[0], job.command.slice(1), { cwd: job.bundleDir, stdio: "inherit" });
  if (run.status !== 0) throw new Error(`render failed (exit ${run.status ?? run.error?.message}); no receipt signed`);
  const specHash = hash(canonicalize(spec));
  const { dispute, ...content } = buildSignableContent(job.requesterId, publicKeyToDid(job.worker.publicKey), {
    jobId: `render_${specHash.slice(7, 23)}`,
    task: { capability: job.capability ?? "render.video", specHash, createdAt },
    result: { outputHash: hash(readFileSync(job.outputFile)), completedAt: new Date().toISOString() },
    verification: { method: "payer_confirmation", outcome: "success" },
  });
  const signature = toBase64(sign(new TextEncoder().encode(canonicalize(content)), job.worker.privateKey));
  return { spec, draft: { ...content, dispute, signatures: { agentB: signature } } };
}

export async function selfCheck() {
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { generateKeypair, verify, fromBase64, computeReceiptId } = await import("../sdk-js/src/index.js");
  const dir = mkdtempSync(join(tmpdir(), "render-receipt-"));
  writeFileSync(join(dir, "index.html"), "<h1>scene</h1>");
  const [worker, requester] = [generateKeypair(), generateKeypair()];
  const job = {
    bundleDir: dir, outputFile: join(dir, "out.mp4"), rendererVersion: "stand-in 1.0", requesterId: publicKeyToDid(requester.publicKey), worker,
    command: [process.execPath, "-e", "require('fs').writeFileSync('out.mp4', require('fs').readFileSync('index.html'))"],
  };
  const { spec, draft } = renderWithReceipt(job);
  // What the requester checks before countersigning: the worker's signature, the id, and both hashes from the bytes.
  const { signatures, dispute, ...content } = draft;
  assert.ok(verify(fromBase64(signatures.agentB), new TextEncoder().encode(canonicalize(content)), draft.agentB.id));
  assert.equal(computeReceiptId(draft.agentA.id, draft.agentB.id, draft), draft.receiptId);
  assert.equal(draft.task.specHash, hash(canonicalize(spec)));
  assert.equal(draft.result.outputHash, hash(readFileSync(job.outputFile)));
  // A second run sees out.mp4 inside the bundle directory; the input hash must not move.
  assert.equal(renderWithReceipt(job).spec.bundleHash, spec.bundleHash);
  writeFileSync(join(dir, "index.html"), "<h1>changed</h1>");
  assert.notEqual(hashBundle(dir, [job.outputFile]).bundleHash, spec.bundleHash);
  assert.throws(() => renderWithReceipt({ ...job, command: [process.execPath, "-e", "process.exit(3)"] }), /no receipt signed/);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await selfCheck();
  console.log("render-receipt: ok");
}
