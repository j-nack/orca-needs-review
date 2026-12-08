# Plan: public "Needs Review" Orca plugin

Decided 2026-12-08: one self-contained plugin; it downloads llama.cpp and the Qwen model itself; submit to Orca's community catalog once it passes on a clean Mac account; build now.

## Source being ported
The author's Python watcher: watch.py, classifier.py, provision.py, evaluate.py and their tests. Instant In Progress plugin: instant-plugin/worker.mjs.

## Shape
- `execution: trusted-worker`, `engines.orca >=1.4.246`, macOS Apple Silicon only. Worker `src/worker.mjs` is plain ESM, no npm dependencies, no build step.
- Board reads/writes and transcripts go through the `orca` CLI (the host API has no transcript read or board-status write). CLI path: `/Applications/Orca.app/Contents/Resources/bin/orca`, falling back to `orca` on PATH.
- Data folder: `~/Library/Application Support/Orca Needs Review Plugin/` (state.json, decisions.jsonl, runtime/, model/). Never touches the existing `Orca Needs Review` folder.
- Scheduler replaces launchd + orca-lifecycle: the worker stays alive while enabled (a status bar item keeps it running), scans every 30 s, and runs an extra scan ~1.5 s after an `agent.status.changed` switch into working. One scan at a time (in-process mutex).
- Instant In Progress logic folds into the worker: the "instant resume" notes become an in-memory queue the watcher drains at the start of each scan.
- First run: a components panel shows RAM, the recommended model (4B at <=24 GB, 9B above), sizes, and a Download button with progress. Nothing downloads without that click. Files are SHA-256 checked (pins from provision.py).
- Settings: move cards on/off (preview mode logs only), model choice override.
- Coexistence: if `~/Library/LaunchAgents/local.orca.needs-review.plist` exists, the plugin runs in preview mode and says why, so it never fights Josh's current watcher.
- Dropped: SSH remote classifier, sync.py, install.py, OrcaLifecycle.swift.
- Prompts: "Josh" becomes "the user"; POLICY bumps to `completed-work-v3-public`. Check with the evaluate cases that decisions do not change.

## Modules (each with node:test tests ported from the Python tests)
- `src/classifier.mjs` — llama-server spawn on a private Unix socket, prompts, JSON-schema answer parsing, low-memory flags, memory-pressure skip, backoff. API: `createClassifier({server, model, lowMemory, backoff, log}) -> {classify(turn), recheckPremarkedDone(turn), closeOut(turn)?, close(), lastBackend, lastModel}` mirroring the Python methods.
- `src/provision.mjs` — RAM detection, model pick, download with progress callback + SHA-256 + tar extract (`/usr/bin/tar`), resumable temp file.
- `src/watch.mjs` — ReviewWatcher port; async; Orca client injected; state object + save() injected.
- `src/orca.mjs` — CLI client (execFile, 12 s timeout, JSON parse, error codes).
- `src/worker.mjs` — activate(): scheduler, event handler, panel handlers, status bar.
- `src/panel.tsx` — setup + status panel.
- `test/*.test.mjs`, `scripts/evaluate.mjs`.

## Steps
1. In parallel: (A) classifier + provision + evaluate; (B) watch + orca client.
2. Worker, panel, manifest, README; `orca plugin validate/check/test`.
3. Dev-load on this Mac in preview mode (legacy watcher present) and confirm it logs the same decisions the live watcher makes.
4. Clean-account test: needs a second macOS login with Orca installed (Josh creates it).
5. Push to github.com/jnackenson/orca-needs-review, tag v0.1.0, `orca-plugin` topic, submit the catalog entry.
