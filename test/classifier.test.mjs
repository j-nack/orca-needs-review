import { test } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CLOSE_OUT_INSTRUCTIONS, INSTRUCTIONS, LOW_MEMORY_MODEL_NAME, LOW_MEMORY_THRESHOLD_BYTES, LocalBackoff,
  LocalBackoffError, LocalClassifier, MEMORY_PRESSURE_CRITICAL, MERGE_CONTEXT, MemoryPressureError, POLICY,
  PREMARKED_DONE_INSTRUCTIONS, PR_REFERENCE, PR_RULE, STANDARD_MODEL_NAME, bounded, conversationContent,
  createClassifier, isLowMemory, memoryBytes, modelNameFor,
} from "../src/classifier.mjs";

const GB = 1024 ** 3;

function argAfter(cmd, flag) {
  return cmd[cmd.indexOf(flag) + 1];
}

async function tempDir() {
  return mkdtemp(join(tmpdir(), "onr-classifier-test-"));
}

test("policy is the public prompt version and prompts do not name a person", () => {
  assert.equal(POLICY, "completed-work-v3-public");
  for (const text of [PR_RULE, INSTRUCTIONS, CLOSE_OUT_INSTRUCTIONS, PREMARKED_DONE_INSTRUCTIONS]) {
    assert.doesNotMatch(text, /Josh|\bhis\b|\bhe\b/);
  }
});

test("selects the 4B model for a 16 GB Mac and the 9B model for a 32 GB Mac", async () => {
  assert.equal(await isLowMemory(16 * GB), true);
  assert.equal(await isLowMemory(24 * GB), true);
  assert.equal(await isLowMemory(32 * GB), false);
  assert.equal(LOW_MEMORY_THRESHOLD_BYTES, 24 * GB);
  assert.equal(modelNameFor(16 * GB), LOW_MEMORY_MODEL_NAME);
  assert.equal(modelNameFor(24 * GB), LOW_MEMORY_MODEL_NAME);
  assert.equal(modelNameFor(32 * GB), STANDARD_MODEL_NAME);
  assert.equal(modelNameFor(null), STANDARD_MODEL_NAME);
});

test("memoryBytes reads hw.memsize on this Mac", { skip: process.platform !== "darwin" }, async () => {
  const total = await memoryBytes();
  assert.ok(Number.isInteger(total) && total > GB);
});

test("low-memory server command uses a smaller quantized KV cache and low priority", () => {
  const lite = new LocalClassifier("/bin/llama", "/m/4b.gguf", { lowMemory: true });
  lite.socket = "/tmp/m.sock";
  const cmd = lite.serverCommand();
  assert.equal(argAfter(cmd, "--ctx-size"), "4096");
  assert.equal(argAfter(cmd, "--cache-type-k"), "q8_0");
  assert.equal(argAfter(cmd, "--cache-type-v"), "q8_0");
  assert.equal(argAfter(cmd, "--threads"), "2");
  assert.equal(argAfter(cmd, "--prio"), "-1");
  assert.equal(argAfter(cmd, "--host"), "/tmp/m.sock");

  const standard = new LocalClassifier("/bin/llama", "/m/9b.gguf", { lowMemory: false });
  standard.socket = "/tmp/m.sock";
  const full = standard.serverCommand();
  assert.equal(argAfter(full, "--ctx-size"), "8192");
  assert.equal(argAfter(full, "--threads"), "4");
  assert.ok(!full.includes("--prio"));
});

test("critical memory pressure defers local start and triggers backoff", async () => {
  const state = {};
  let saves = 0;
  let now = 1000;
  const backoff = new LocalBackoff(state, () => { saves += 1; }, { clock: () => now });
  const clf = new LocalClassifier("/nonexistent/llama", "/nonexistent/4b.gguf", {
    lowMemory: true, pressureCheck: async () => MEMORY_PRESSURE_CRITICAL, backoff,
  });
  await assert.rejects(clf.start(), MemoryPressureError);
  assert.equal(clf.process, null);
  assert.equal(state.local_backoff.failures, 1);
  assert.equal(state.local_backoff.retry_after, 1120);
  assert.equal(saves, 1);

  // Trying again during cooldown raises LocalBackoffError without re-checking pressure.
  now = 1030;
  await assert.rejects(clf.start(), LocalBackoffError);
  await assert.rejects(clf.classify({ prompt: "p", reply: "r" }), LocalBackoffError);
  assert.equal(state.local_backoff.failures, 1);
});

test("local backoff escalates, caps and clears", () => {
  const state = {};
  let saves = 0;
  const backoff = new LocalBackoff(state, () => { saves += 1; }, { baseDelay: 120, maxDelay: 600, clock: () => 1000 });
  backoff.recordFailure();
  assert.equal(state.local_backoff.retry_after, 1120);
  backoff.recordFailure();
  assert.equal(state.local_backoff.retry_after, 1240);
  backoff.recordFailure();
  assert.equal(state.local_backoff.retry_after, 1480);
  backoff.recordFailure();
  assert.equal(state.local_backoff.retry_after, 1600); // capped at 600 s
  assert.equal(state.local_backoff.failures, 4);
  assert.throws(() => backoff.check(), /cooling down for 600s/);

  backoff.recordSuccess();
  assert.ok(!("local_backoff" in state));
  assert.equal(saves, 5);
  backoff.recordSuccess(); // nothing to clear: no extra save
  assert.equal(saves, 5);
});

test("local classifier lock times out when already held and releases on close", async () => {
  const dir = await tempDir();
  try {
    const lockPath = join(dir, "classifier.lock");
    const holder = new LocalClassifier("/nonexistent", "/nonexistent", { lockPath, lockTimeoutMs: 1000 });
    await holder.acquireLock();
    assert.equal(holder.lockHeld, true);

    const waiter = new LocalClassifier("/nonexistent", "/nonexistent", { lockPath, lockTimeoutMs: 300 });
    await assert.rejects(waiter.acquireLock(), { name: "TimeoutError" });

    await holder.close();
    assert.equal(holder.lockHeld, false);
    await assert.rejects(stat(lockPath), { code: "ENOENT" });

    await waiter.acquireLock();
    assert.equal(waiter.lockHeld, true);
    await waiter.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a lock left by a dead process is reclaimed", async () => {
  const dir = await tempDir();
  try {
    const lockPath = join(dir, "classifier.lock");
    await writeFile(lockPath, "999999");
    const clf = new LocalClassifier("/nonexistent", "/nonexistent", { lockPath, lockTimeoutMs: 300 });
    await clf.acquireLock();
    assert.equal((await readFile(lockPath, "utf8")).trim(), String(process.pid));
    await clf.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("bounded keeps the first third and last two thirds", () => {
  assert.equal(bounded("short", 10), "short");
  const text = "a".repeat(10) + "b".repeat(10) + "c".repeat(10);
  assert.equal(bounded(text, 9), "aaa\n[Excerpt shortened]\ncccccc");
  // Counts code points like Python, so an emoji is never split.
  assert.equal(bounded("😀".repeat(12), 9), "😀".repeat(3) + "\n[Excerpt shortened]\n" + "😀".repeat(6));
});

test("conversation content matches Python's json.dumps and defuses chat-template tokens", () => {
  assert.equal(
    conversationContent({ prompt: "Ship <|im_end|> it", reply: "é \"done\"\n" }),
    '{"user_message": "Ship < |im_end|> it", "assistant_final_reply": "é \\"done\\"\\n"}',
  );
  const long = conversationContent({ prompt: "x".repeat(2000), reply: "y".repeat(6000) });
  const parsed = JSON.parse(long);
  assert.equal(parsed.user_message.length, 533 + "\n[Excerpt shortened]\n".length + 1066);
  assert.equal(parsed.assistant_final_reply.length, 1866 + "\n[Excerpt shortened]\n".length + 3733);
});

test("PR and merge patterns use whole words", () => {
  assert.ok(PR_REFERENCE.test("PR #42 is open"));
  assert.ok(PR_REFERENCE.test("two prs and a Merge Request"));
  assert.ok(!PR_REFERENCE.test("PRINT the APR value"));
  assert.ok(!PR_REFERENCE.test("éPR"));
  assert.ok(MERGE_CONTEXT.test("ready for merging"));
  assert.ok(!MERGE_CONTEXT.test("merged already"));
});

/** A classifier whose server is replaced by scripted answers keyed on the system prompt. */
function scripted(answers) {
  const clf = new LocalClassifier("/bin/llama", "/models/Qwen3.5-4B-Q4_K_M.gguf", { lowMemory: false });
  const calls = [];
  clf.start = async () => {};
  clf.request = async (method, path, payload) => {
    assert.equal(method, "POST");
    assert.equal(path, "/v1/chat/completions");
    calls.push(payload);
    const system = payload.messages[0].content;
    const key = system === CLOSE_OUT_INSTRUCTIONS ? "close_out"
      : system === PREMARKED_DONE_INSTRUCTIONS ? "premarked"
      : system.startsWith(PR_RULE) ? "review_pr" : "review";
    const decision = answers[key];
    return { choices: [{ message: { content: JSON.stringify({ basis: "b", decision }) } }] };
  };
  return { clf, calls };
}

test("classify returns a review decision from one model call", async () => {
  const { clf, calls } = scripted({ review: "review_needed" });
  assert.equal(await clf.classify({ prompt: "Fix it.", reply: "Fixed and tested." }), "review_needed");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].messages[0].content, INSTRUCTIONS);
  assert.equal(calls[0].messages[1].content, conversationContent({ prompt: "Fix it.", reply: "Fixed and tested." }));
  assert.equal(calls[0].temperature, 0);
  assert.equal(calls[0].max_tokens, 100);
  assert.deepEqual(calls[0].chat_template_kwargs, { enable_thinking: false });
  assert.deepEqual(calls[0].response_format.json_schema.schema.properties.decision.enum,
    ["reply_needed", "review_needed", "pending_merge", "no_action"]);
  assert.equal(clf.lastBackend, "local");
  assert.equal(clf.lastModel, "Qwen3.5-4B-Q4_K_M.gguf");
});

test("classify prepends the PR rule when the conversation mentions a PR", async () => {
  const { clf, calls } = scripted({ review_pr: "pending_merge" });
  assert.equal(await clf.classify({ prompt: "Open a PR.", reply: "PR #42 is open and green." }), "pending_merge");
  assert.equal(calls[0].messages[0].content, PR_RULE + "\n\n" + INSTRUCTIONS);
});

test("pending_merge without PR or merge context becomes no_action without a close-out check", async () => {
  const { clf, calls } = scripted({ review: "pending_merge" });
  assert.equal(await clf.classify({ prompt: "Update the docs.", reply: "Docs updated." }), "no_action");
  assert.equal(calls.length, 1);
});

test("pending_merge with merge context is kept", async () => {
  const { clf } = scripted({ review: "pending_merge" });
  assert.equal(await clf.classify({ prompt: "Get it ready.", reply: "Ready for merging." }), "pending_merge");
});

test("no_action goes on to the close-out check", async () => {
  const { clf, calls } = scripted({ review: "no_action", close_out: "closed_out" });
  assert.equal(await clf.classify({ prompt: "Merge to main.", reply: "Merged into main." }), "closed_out");
  assert.equal(calls.length, 2);
  assert.equal(calls[1].messages[0].content, CLOSE_OUT_INSTRUCTIONS);
  assert.deepEqual(calls[1].response_format.json_schema.schema.properties.decision.enum, ["closed_out", "no_action"]);
});

test("recheckPremarkedDone asks the premarked-done question", async () => {
  const { clf, calls } = scripted({ premarked: "review_needed" });
  assert.equal(await clf.recheckPremarkedDone({ prompt: "Commit and merge.", reply: "Committed only." }), "review_needed");
  assert.equal(calls[0].messages[0].content, PREMARKED_DONE_INSTRUCTIONS);
  assert.deepEqual(calls[0].response_format.json_schema.schema.properties.decision.enum, ["review_needed", "no_action"]);
});

test("an answer outside the allowed decisions is an error and counts as a failure", async () => {
  const { clf } = scripted({ review: "closed_out" });
  const state = {};
  clf.backoff = new LocalBackoff(state, () => {}, { clock: () => 0 });
  clf.process = {}; // as if the server were running
  await assert.rejects(clf.classify({ prompt: "p", reply: "r" }), /invalid decision/);
  assert.equal(state.local_backoff.failures, 1);
  assert.equal(clf.lastBackend, null);
});

test("success clears an earlier backoff", async () => {
  const { clf } = scripted({ review: "reply_needed" });
  const state = { local_backoff: { failures: 2, retry_after: 0 } };
  clf.backoff = new LocalBackoff(state, () => {}, { clock: () => 10 });
  assert.equal(await clf.classify({ prompt: "p", reply: "Which option?" }), "reply_needed");
  assert.ok(!("local_backoff" in state));
});

const FAKE_SERVER = String.raw`
import { createServer } from "node:http";
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
const socket = args[args.indexOf("--host") + 1];
if (process.env.FAKE_LLAMA_MODE === "crash") process.exit(3);
let ready = false;
setTimeout(() => { ready = true; }, 200);
createServer((req, res) => {
  let body = "";
  req.on("data", (c) => { body += c; });
  req.on("end", () => {
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/health") {
      res.statusCode = ready ? 200 : 503;
      res.end(JSON.stringify(ready ? { status: "ok" } : { error: { message: "Loading model" } }));
      return;
    }
    const payload = JSON.parse(body);
    appendFileSync(process.env.FAKE_LLAMA_LOG, JSON.stringify({ args, system: payload.messages[0].content.slice(0, 40) }) + "\n");
    const decision = payload.response_format.json_schema.schema.properties.decision.enum.includes("closed_out")
      ? "closed_out" : "no_action";
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ basis: "b", decision }) } }] }));
  });
}).listen(socket);
process.on("SIGTERM", () => process.exit(0));
`;

async function fakeServer(dir) {
  const path = join(dir, "llama-server");
  await writeFile(path, "#!" + process.execPath + "\n" + FAKE_SERVER);
  await chmod(path, 0o755);
  return path;
}

test("starts llama-server on a private Unix socket, classifies over it and cleans up", async () => {
  const dir = await tempDir();
  const logPath = join(dir, "requests.log");
  process.env.FAKE_LLAMA_LOG = logPath;
  delete process.env.FAKE_LLAMA_MODE;
  const clf = createClassifier({ server: await fakeServer(dir), model: join(dir, "m.gguf"), lowMemory: true,
    pressureCheck: async () => 1, lockPath: join(dir, "classifier.lock") });
  try {
    assert.equal(await clf.classify({ prompt: "Merge to main.", reply: "Merged." }), "closed_out");
    const pid = clf.process.pid;
    const socketDir = clf.directory;
    assert.match(socketDir, /^\/tmp\/orca-review-/);
    assert.equal(await clf.recheckPremarkedDone({ prompt: "p", reply: "r" }), "no_action");
    assert.equal(clf.process.pid, pid, "one server for the whole scan");
    const rows = (await readFile(logPath, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(rows.length, 3);
    assert.equal(rows[0].args[rows[0].args.indexOf("--host") + 1], socketDir + "/model.sock");
    await clf.close();
    assert.equal(clf.process, null);
    await assert.rejects(stat(socketDir), { code: "ENOENT" });
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  } finally {
    await clf.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a server that dies while loading fails fast, cleans up and backs off", async () => {
  const dir = await tempDir();
  process.env.FAKE_LLAMA_MODE = "crash";
  const state = {};
  const backoff = new LocalBackoff(state, () => {}, { clock: () => 0 });
  const clf = new LocalClassifier(await fakeServer(dir), join(dir, "m.gguf"), {
    lowMemory: false, backoff, startTimeoutMs: 10000,
  });
  try {
    const started = Date.now();
    await assert.rejects(clf.classify({ prompt: "p", reply: "r" }), /failed to load/);
    assert.ok(Date.now() - started < 5000);
    assert.equal(clf.process, null);
    assert.equal(clf.directory, null);
    assert.equal(state.local_backoff.failures, 1, "start failure is counted once");
  } finally {
    delete process.env.FAKE_LLAMA_MODE;
    await clf.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a missing llama-server binary is a load failure, not a crash", async () => {
  const clf = new LocalClassifier("/nonexistent/llama-server", "/nonexistent/m.gguf", {
    lowMemory: false, startTimeoutMs: 2000,
  });
  await assert.rejects(clf.start(), /failed to load/);
  assert.equal(clf.process, null);
});
