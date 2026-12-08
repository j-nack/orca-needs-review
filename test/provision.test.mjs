import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { LOW_MEMORY_MODEL_NAME, STANDARD_MODEL_NAME } from "../src/classifier.mjs";
import {
  ChecksumError, MODELS, RUNTIME, UnsupportedPlatformError, download, ensureModel, ensureRuntime, isAppleSilicon,
  modelPath, recommendedModel, serverPath, status,
} from "../src/provision.mjs";

const GB = 1024 ** 3;
const APPLE = { platform: "darwin", arch: "arm64" };
const sha256 = (data) => createHash("sha256").update(data).digest("hex");

async function tempDir() {
  return mkdtemp(join(tmpdir(), "onr-provision-test-"));
}

/** A fetch stand-in serving one payload, honoring Range requests, in small chunks. */
function fakeFetch(payload, { failAfter = null, ignoreRange = false } = {}) {
  const requests = [];
  const impl = async (url, init = {}) => {
    const range = init.headers?.Range;
    requests.push({ url, range });
    let start = 0;
    let status = 200;
    if (range && !ignoreRange) {
      start = Number(/bytes=(\d+)-/.exec(range)[1]);
      if (start >= payload.length) return new Response(null, { status: 416 });
      status = 206;
    }
    const slice = payload.subarray(start);
    let sent = 0;
    const body = new ReadableStream({
      pull(controller) {
        if (failAfter !== null && sent >= failAfter) {
          failAfter = null; // fail once, then behave
          controller.error(new Error("connection reset"));
          return;
        }
        const chunk = slice.subarray(sent, sent + 7);
        sent += chunk.length;
        if (chunk.length) controller.enqueue(chunk);
        else controller.close();
      },
    });
    return new Response(body, { status, headers: { "content-length": String(slice.length) } });
  };
  return { impl, requests };
}

test("pins match provision.py and carry exact sizes", () => {
  assert.equal(RUNTIME.sha256, "3eca6041c3a4e1a42c56136c34b88c55f5dc52028b8947f3e688548de1d7b1c9");
  assert.equal(RUNTIME.bytes, 17066377);
  assert.equal(MODELS[STANDARD_MODEL_NAME].sha256, "03b74727a860a56338e042c4420bb3f04b2fec5734175f4cb9fa853daf52b7e8");
  assert.equal(MODELS[STANDARD_MODEL_NAME].bytes, 5680522464);
  assert.equal(MODELS[LOW_MEMORY_MODEL_NAME].sha256, "00fe7986ff5f6b463e62455821146049db6f9313603938a70800d1fb69ef11a4");
  assert.equal(MODELS[LOW_MEMORY_MODEL_NAME].bytes, 2740937888);
  for (const entry of [RUNTIME, ...Object.values(MODELS)]) assert.match(entry.url, /^https:\/\//);
  for (const [name, entry] of Object.entries(MODELS)) {
    assert.equal(entry.name, name);
    assert.ok(entry.url.endsWith("/" + name));
  }
});

test("recommends 4B at 24 GB or less and 9B above", () => {
  assert.equal(recommendedModel(16 * GB), LOW_MEMORY_MODEL_NAME);
  assert.equal(recommendedModel(24 * GB), LOW_MEMORY_MODEL_NAME);
  assert.equal(recommendedModel(32 * GB), STANDARD_MODEL_NAME);
});

test("Apple Silicon detection", () => {
  assert.equal(isAppleSilicon("darwin", "arm64"), true);
  assert.equal(isAppleSilicon("darwin", "x64"), false);
  assert.equal(isAppleSilicon("linux", "arm64"), false);
});

test("refuses to provision anywhere but Apple Silicon", async () => {
  await assert.rejects(ensureRuntime("/nonexistent", { platform: "darwin", arch: "x64" }), UnsupportedPlatformError);
  await assert.rejects(ensureModel("/nonexistent", LOW_MEMORY_MODEL_NAME, { platform: "linux", arch: "arm64" }),
    UnsupportedPlatformError);
});

test("download verifies SHA-256 and reports progress", async () => {
  const dir = await tempDir();
  try {
    const payload = Buffer.from("model bytes ".repeat(20));
    const { impl } = fakeFetch(payload);
    const events = [];
    const dest = join(dir, "m.gguf");
    await download("https://example.test/m.gguf", dest, sha256(payload), {
      file: "m.gguf", total: payload.length, fetchImpl: impl, onProgress: (event) => events.push(event),
    });
    assert.deepEqual(await readFile(dest), payload);
    assert.deepEqual(events[0], { file: "m.gguf", received: 0, total: payload.length });
    assert.deepEqual(events.at(-1), { file: "m.gguf", received: payload.length, total: payload.length });
    assert.ok(events.length > 3);
    assert.deepEqual(await readdir(dir), ["m.gguf"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a checksum mismatch leaves nothing behind", async () => {
  const dir = await tempDir();
  try {
    const { impl } = fakeFetch(Buffer.from("tampered"));
    await assert.rejects(download("https://example.test/m.gguf", join(dir, "m.gguf"), sha256("original"), {
      fetchImpl: impl,
    }), ChecksumError);
    assert.deepEqual(await readdir(dir), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a dropped connection resumes from the partial file", async () => {
  const dir = await tempDir();
  try {
    const payload = Buffer.from("0123456789".repeat(10));
    const { impl, requests } = fakeFetch(payload, { failAfter: 35 });
    const dest = join(dir, "m.gguf");
    await download("https://example.test/m.gguf", dest, sha256(payload), { total: payload.length, fetchImpl: impl });
    assert.deepEqual(await readFile(dest), payload);
    assert.equal(requests.length, 2);
    assert.equal(requests[0].range, undefined);
    assert.match(requests[1].range, /^bytes=\d+-$/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a server that ignores Range restarts the file from zero", async () => {
  const dir = await tempDir();
  try {
    const payload = Buffer.from("abcdefghij".repeat(5));
    const dest = join(dir, "m.gguf");
    await writeFile(dest + ".part", "stale-partial");
    const { impl, requests } = fakeFetch(payload, { ignoreRange: true });
    await download("https://example.test/m.gguf", dest, sha256(payload), { total: payload.length, fetchImpl: impl });
    assert.deepEqual(await readFile(dest), payload);
    assert.equal(requests[0].range, "bytes=13-");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("an aborted download stops and keeps the partial file for later", async () => {
  const dir = await tempDir();
  try {
    const payload = Buffer.alloc(700, 1);
    const { impl } = fakeFetch(payload);
    const controller = new AbortController();
    const dest = join(dir, "m.gguf");
    const run = download("https://example.test/m.gguf", dest, sha256(payload), {
      total: payload.length, fetchImpl: impl, signal: controller.signal,
      onProgress: ({ received }) => { if (received > 100) controller.abort(); },
    });
    await assert.rejects(run, { name: "AbortError" });
    const partial = (await stat(dest + ".part")).size;
    assert.ok(partial > 0 && partial < payload.length);
    await assert.rejects(stat(dest), { code: "ENOENT" });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("refuses plain HTTP", async () => {
  await assert.rejects(download("http://example.test/m", "/nonexistent/m", "x"), /non-HTTPS/);
});

test("ensureModel downloads into model/ and is a no-op once present", async () => {
  const dir = await tempDir();
  try {
    const payload = Buffer.from("tiny model");
    const { impl, requests } = fakeFetch(payload);
    const opts = { ...APPLE, fetchImpl: impl, url: "https://example.test/4b.gguf", sha256: sha256(payload) };
    const path = await ensureModel(dir, LOW_MEMORY_MODEL_NAME, opts);
    assert.equal(path, modelPath(dir, LOW_MEMORY_MODEL_NAME));
    assert.deepEqual(await readFile(path), payload);
    await ensureModel(dir, LOW_MEMORY_MODEL_NAME, opts);
    assert.equal(requests.length, 1);
    await assert.rejects(ensureModel(dir, "Other.gguf", opts), /Unknown model/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("ensureRuntime unpacks the release with tar and reports status", async () => {
  const dir = await tempDir();
  const src = await tempDir();
  try {
    await mkdir(join(src, RUNTIME.name));
    await writeFile(join(src, RUNTIME.name, "llama-server"), "#!/bin/sh\n", { mode: 0o755 });
    await writeFile(join(src, RUNTIME.name, "libggml.dylib"), "lib");
    const archive = join(src, "release.tar.gz");
    await promisify(execFile)("/usr/bin/tar", ["-czf", archive, "-C", src, RUNTIME.name]);
    const payload = await readFile(archive);
    const { impl } = fakeFetch(payload);

    assert.deepEqual(await status(dir), {
      runtime: false, models: { [STANDARD_MODEL_NAME]: false, [LOW_MEMORY_MODEL_NAME]: false },
    });
    const server = await ensureRuntime(dir, { ...APPLE, fetchImpl: impl, url: "https://example.test/r.tgz", sha256: sha256(payload) });
    assert.equal(server, serverPath(dir));
    assert.equal(server, join(dir, "runtime", "llama-b12977", "llama-server"));
    assert.ok((await stat(server)).mode & 0o100);
    assert.deepEqual((await readdir(join(dir, "runtime"))).sort(), [RUNTIME.name], "no archive or staging left");
    assert.equal((await status(dir)).runtime, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(src, { recursive: true, force: true });
  }
});

test("ensureRuntime rejects a release without llama-server", async () => {
  const dir = await tempDir();
  const src = await tempDir();
  try {
    await mkdir(join(src, RUNTIME.name));
    await writeFile(join(src, RUNTIME.name, "other"), "x");
    const archive = join(src, "release.tar.gz");
    await promisify(execFile)("/usr/bin/tar", ["-czf", archive, "-C", src, RUNTIME.name]);
    const payload = await readFile(archive);
    const { impl } = fakeFetch(payload);
    await assert.rejects(
      ensureRuntime(dir, { ...APPLE, fetchImpl: impl, url: "https://example.test/r.tgz", sha256: sha256(payload) }),
      /did not contain llama-server/,
    );
    assert.deepEqual(await readdir(join(dir, "runtime")), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(src, { recursive: true, force: true });
  }
});

import { defaultOrcaPath } from '../src/orca.mjs';
test('finds the orca CLI inside the app that runs the worker', () => {
  const seen = [];
  const path = defaultOrcaPath({ execPath: '/Volumes/Apps/Orca.app/Contents/Frameworks/Orca Helper.app/Contents/MacOS/Orca Helper', exists: (p) => { seen.push(p); return p.startsWith('/Volumes/Apps/Orca.app/Contents/Resources'); } });
  assert.equal(path, '/Volumes/Apps/Orca.app/Contents/Resources/bin/orca');
  assert.equal(defaultOrcaPath({ execPath: '/usr/local/bin/node', exists: () => false }), 'orca');
});

test('refuses to start a model download that will not fit on disk', async () => {
  const dir = await tempDir();
  try {
    await assert.rejects(
      ensureModel(dir, LOW_MEMORY_MODEL_NAME, { ...APPLE, freeBytes: async () => 1e9, fetchImpl: () => { throw new Error('should not fetch'); } }),
      /Not enough free disk space/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
