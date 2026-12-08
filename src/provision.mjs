// Downloads the pinned llama.cpp runtime and Qwen model on Apple Silicon Macs.
// Ported from provision.py: same pinned URLs and SHA-256 hashes; adds progress,
// cancellation and resumable downloads for the plugin's setup panel.

import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, open, rename, rm, stat, statfs, unlink } from "node:fs/promises";
import { join } from "node:path";
import { LOW_MEMORY_MODEL_NAME, STANDARD_MODEL_NAME, modelNameFor } from "./classifier.mjs";

export const RUNTIME = Object.freeze({
  name: "llama-b12977",
  url: "https://github.com/ggml-org/llama.cpp/releases/download/b12977/llama-b12977-bin-macos-arm64.tar.gz",
  sha256: "3eca6041c3a4e1a42c56136c34b88c55f5dc52028b8947f3e688548de1d7b1c9",
  bytes: 17066377,
});

export const MODELS = Object.freeze({
  [STANDARD_MODEL_NAME]: Object.freeze({
    name: STANDARD_MODEL_NAME,
    url: "https://huggingface.co/unsloth/Qwen3.5-9B-GGUF/resolve/3885219b6810b007914f3a7950a8d1b469d598a5/Qwen3.5-9B-Q4_K_M.gguf",
    sha256: "03b74727a860a56338e042c4420bb3f04b2fec5734175f4cb9fa853daf52b7e8",
    bytes: 5680522464,
  }),
  [LOW_MEMORY_MODEL_NAME]: Object.freeze({
    name: LOW_MEMORY_MODEL_NAME,
    url: "https://huggingface.co/unsloth/Qwen3.5-4B-GGUF/resolve/e87f176479d0855a907a41277aca2f8ee7a09523/Qwen3.5-4B-Q4_K_M.gguf",
    sha256: "00fe7986ff5f6b463e62455821146049db6f9313603938a70800d1fb69ef11a4",
    bytes: 2740937888,
  }),
});

const RETRIES = 3;
const CONNECT_TIMEOUT_MS = 15000;
const STALL_TIMEOUT_MS = 60000;

export class UnsupportedPlatformError extends Error {
  constructor() { super("Orca Needs Review requires an Apple Silicon Mac."); this.name = "UnsupportedPlatformError"; }
}

export class ChecksumError extends Error {
  constructor(file) { super(`Checksum mismatch for ${file}`); this.name = "ChecksumError"; }
}

export function isAppleSilicon(platform = process.platform, arch = process.arch) {
  return platform === "darwin" && arch === "arm64";
}

/** 4B model at 24 GB of RAM or less, 9B above. */
export function recommendedModel(totalBytes) {
  return modelNameFor(totalBytes);
}

export function serverPath(dataDir) {
  return join(dataDir, "runtime", RUNTIME.name, "llama-server");
}

export function modelPath(dataDir, name) {
  return join(dataDir, "model", name);
}

async function isFile(path) {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

async function fileSize(path) {
  try {
    return (await stat(path)).size;
  } catch {
    return 0;
  }
}

async function hashFile(path, hash) {
  for await (const chunk of createReadStream(path)) hash.update(chunk);
}

function abortError(signal) {
  return signal.reason instanceof Error ? signal.reason : Object.assign(new Error("Download cancelled"), { name: "AbortError" });
}

/** One attempt: fetch (resuming from partPath when it has bytes) and append to partPath. */
async function fetchInto(url, partPath, { file, total, onProgress, signal, fetchImpl }) {
  const existing = await fileSize(partPath);
  const controller = new AbortController();
  const onAbort = () => controller.abort(abortError(signal));
  if (signal) {
    if (signal.aborted) throw abortError(signal);
    signal.addEventListener("abort", onAbort, { once: true });
  }
  let timer = setTimeout(() => controller.abort(new Error(`Timed out connecting for ${file}`)), CONNECT_TIMEOUT_MS);
  try {
    const headers = existing > 0 ? { Range: `bytes=${existing}-` } : {};
    const response = await fetchImpl(url, { headers, redirect: "follow", signal: controller.signal });
    if (response.url && !response.url.startsWith("https:")) throw new Error(`Refusing non-HTTPS download for ${file}`);
    if (response.status === 416 && existing > 0) {
      await response.body?.cancel();
      return; // Already complete; the caller verifies the hash.
    }
    if (!response.ok) throw new Error(`Download of ${file} failed: HTTP ${response.status}`);
    const resumed = response.status === 206 && existing > 0;
    let received = resumed ? existing : 0;
    const length = Number(response.headers.get("content-length"));
    const expectedTotal = total ?? (Number.isFinite(length) && length > 0 ? received + length : null);
    const restartStall = () => {
      clearTimeout(timer);
      timer = setTimeout(() => controller.abort(new Error(`Download of ${file} stalled`)), STALL_TIMEOUT_MS);
    };
    restartStall();
    onProgress?.({ file, received, total: expectedTotal });
    // Each chunk is on disk before the next is read, so the .part file is always a clean prefix to resume from.
    const handle = await open(partPath, resumed ? "a" : "w", 0o600);
    try {
      for await (const chunk of response.body) {
        if (controller.signal.aborted) throw controller.signal.reason;
        await handle.write(chunk);
        received += chunk.length;
        restartStall();
        onProgress?.({ file, received, total: expectedTotal });
      }
      if (controller.signal.aborted) throw controller.signal.reason;
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (signal?.aborted) throw abortError(signal);
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

/**
 * Download url to destination, verifying SHA-256. Partial data is kept in destination + ".part"
 * so a later call resumes it. Retries transient failures up to 3 times (as curl --retry 3 did).
 */
export async function download(url, destination, expectedHash, {
  file = destination.split("/").pop(), total = null, onProgress = null, signal = null, fetchImpl = fetch,
  retryDelaysMs = [2000, 5000, 10000],
} = {}) {
  if (!url.startsWith("https:")) throw new Error(`Refusing non-HTTPS download for ${file}`);
  const partPath = `${destination}.part`;
  let lastError = null;
  for (let attempt = 0; attempt <= RETRIES; attempt += 1) {
    try {
      const have = await fileSize(partPath);
      if (total === null || have < total) {
        await fetchInto(url, partPath, { file, total, onProgress, signal, fetchImpl });
      }
      lastError = null;
      break;
    } catch (error) {
      lastError = error;
      if (signal?.aborted) throw error;
      if (attempt < RETRIES) await pause(retryDelaysMs[attempt] ?? 0, signal);
    }
  }
  if (lastError) throw lastError;
  const hash = createHash("sha256");
  await hashFile(partPath, hash);
  if (hash.digest("hex") !== expectedHash) {
    await unlink(partPath).catch(() => {});
    throw new ChecksumError(file);
  }
  await rename(partPath, destination);
  return destination;
}

function pause(ms, signal) {
  if (!ms) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
  });
}

/** Free bytes on the volume holding path, or null when unknown. */
export async function freeBytes(path) {
  try {
    const s = await statfs(path);
    return Number(s.bavail) * Number(s.bsize);
  } catch { return null; }
}

function untar(archive, directory) {
  return new Promise((resolve, reject) => {
    execFile("/usr/bin/tar", ["-xzf", archive, "-C", directory], (error, _stdout, stderr) => {
      if (error) reject(new Error(`Could not unpack llama.cpp: ${String(stderr).trim() || error.message}`));
      else resolve();
    });
  });
}

function requireAppleSilicon(opts) {
  if (!isAppleSilicon(opts.platform, opts.arch)) throw new UnsupportedPlatformError();
}

/** Make sure the pinned llama.cpp runtime is unpacked in dataDir; returns the llama-server path. */
export async function ensureRuntime(dataDir, opts = {}) {
  requireAppleSilicon(opts);
  const server = serverPath(dataDir);
  if (await isFile(server)) return server;
  const runtimeDir = join(dataDir, "runtime");
  await mkdir(runtimeDir, { recursive: true, mode: 0o700 });
  const archive = join(runtimeDir, `${RUNTIME.name}.tar.gz`);
  await download(opts.url ?? RUNTIME.url, archive, opts.sha256 ?? RUNTIME.sha256, {
    file: "llama.cpp", total: opts.url ? null : RUNTIME.bytes,
    onProgress: opts.onProgress, signal: opts.signal, fetchImpl: opts.fetchImpl ?? fetch,
  });
  const stage = await mkdtemp(join(runtimeDir, "stage-"));
  try {
    await untar(archive, stage);
    const extracted = join(stage, RUNTIME.name);
    if (!(await isFile(join(extracted, "llama-server")))) {
      throw new Error("llama.cpp release did not contain llama-server");
    }
    const target = join(runtimeDir, RUNTIME.name);
    await rm(target, { recursive: true, force: true });
    await rename(extracted, target);
  } finally {
    await rm(stage, { recursive: true, force: true });
    await rm(archive, { force: true });
  }
  return server;
}

/** Make sure the named pinned model is in dataDir/model; returns its path. */
export async function ensureModel(dataDir, name, opts = {}) {
  requireAppleSilicon(opts);
  const entry = MODELS[name];
  if (!entry) throw new Error(`Unknown model: ${name}`);
  const destination = modelPath(dataDir, name);
  if (await isFile(destination)) return destination;
  await mkdir(join(dataDir, "model"), { recursive: true, mode: 0o700 });
  if (!opts.url) {
    const needed = entry.bytes - ((await fileSize(`${destination}.part`)) || 0) + 500e6;
    const free = await (opts.freeBytes ?? freeBytes)(join(dataDir, "model"));
    if (free !== null && free < needed) {
      throw new Error(`Not enough free disk space: the model needs ${(needed / 1e9).toFixed(1)} GB and ${(free / 1e9).toFixed(1)} GB is free`);
    }
  }
  await download(opts.url ?? entry.url, destination, opts.sha256 ?? entry.sha256, {
    file: name, total: opts.url ? null : entry.bytes,
    onProgress: opts.onProgress, signal: opts.signal, fetchImpl: opts.fetchImpl ?? fetch,
  });
  return destination;
}

/** What is already installed in dataDir. */
export async function status(dataDir) {
  const models = {};
  for (const name of Object.keys(MODELS)) models[name] = await isFile(modelPath(dataDir, name));
  return { runtime: await isFile(serverPath(dataDir)), models };
}
