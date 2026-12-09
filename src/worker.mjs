// Status Updater: the plugin worker. Orca keeps it running while the plugin is enabled
// (it owns a status bar item). It checks the board every 30 seconds and right after an agent
// starts working, and runs the local model only when a reply needs classifying.
import { existsSync } from 'node:fs'
import { mkdir, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Orca } from './orca.mjs'
import { runScan } from './watch.mjs'
import { LocalClassifier, LocalBackoff, memoryBytes } from './classifier.mjs'
import { MODELS, recommendedModel, ensureRuntime, ensureModel, status as installStatus, serverPath, modelPath } from './provision.mjs'

const LABELS = { 'Qwen3.5-4B-Q4_K_M.gguf': 'Small (Qwen3.5 4B)', 'Qwen3.5-9B-Q4_K_M.gguf': 'Standard (Qwen3.5 9B)' }

const DATA_DIR = join(homedir(), 'Library/Application Support/Orca Status Updater')
// An older script-based copy of this watcher; when present, this plugin only previews so the two never fight.
const LEGACY_JOB = join(homedir(), 'Library/LaunchAgents/local.orca.needs-review.plist')
const SCAN_EVERY_MS = 30_000
const SETTLE_MS = 1500
const DIRECT = new Set(['todo', 'completed'])

export default function activate(orca) {
  const client = new Orca()
  // No card moves once the plugin is turned off, even from a check that was already running.
  const setStatus = client.setStatus.bind(client)
  client.setStatus = (...args) => (disposed ? Promise.reject(new Error('plugin stopped')) : setStatus(...args))
  const instantQueue = new Set()
  const lastAgentState = new Map()
  let memory = 0
  let download = null      // { file, received, total, controller }
  let lastScan = null
  let scanning = null      // the running check's promise
  let again = false
  let classifierNow = null  // the model client of the running check, closed on dispose
  let settleTimer = null
  let disposed = false

  const log = (line) => orca.log(line)

  async function settings() {
    const all = await orca.settings.get().catch(() => ({}))
    return { moveCards: all.moveCards !== false, model: typeof all.model === 'string' ? all.model : 'auto' }
  }

  async function chosenModel() {
    const { model } = await settings()
    return MODELS[model] ? model : recommendedModel(memory)
  }

  const supported = () => process.platform === 'darwin' && process.arch === 'arm64'

  async function currentStatus() {
    const model = await chosenModel()
    const installed = await installStatus(DATA_DIR)
    const ready = installed.runtime && installed.models[model]
    const { moveCards } = await settings()
    let mode, reason = null
    if (!supported()) { mode = 'unsupported'; reason = 'Needs a Mac with Apple silicon (M1 or later).' }
    else if (download) mode = 'downloading'
    else if (!ready) mode = 'setup'
    else if (existsSync(LEGACY_JOB)) { mode = 'preview'; reason = 'A script-based copy of this watcher (launchd job local.orca.needs-review) runs on this Mac, so this plugin only previews.' }
    else if (!moveCards) { mode = 'preview'; reason = 'Move cards is off in Settings.' }
    else mode = 'active'
    return {
      mode, reason,
      memoryGb: Math.round(memory / 1024 ** 3),
      model, modelLabel: LABELS[model] || model, modelBytes: MODELS[model].bytes,
      installed: { runtime: installed.runtime, model: Boolean(installed.models[model]) },
      download: download && { file: download.file, received: download.received, total: download.total },
      lastScan, dataDir: DATA_DIR,
    }
  }

  async function publish() {
    const s = await currentStatus()
    orca.panels.post('status.changed', s)
    const text = {
      unsupported: 'Status Updater: not supported', setup: 'Status Updater: set up',
      downloading: s.download ? `Status Updater: downloading ${Math.floor(100 * s.download.received / (s.download.total || 1))}%` : 'Status Updater: downloading',
      preview: 'Status Updater: preview', active: 'Status Updater',
    }[s.mode]
    const tone = { unsupported: 'danger', setup: 'warning', downloading: 'accent', preview: 'neutral', active: 'success' }[s.mode]
    const errorTone = s.lastScan?.error ? 'warning' : tone
    orca.host.call('statusBar.update', { id: 'status', text, tone: errorTone,
      tooltip: s.reason || (s.lastScan?.error ? `Last check failed: ${s.lastScan.error}` : 'Status Updater is watching the board') }).catch(() => {})
    return s
  }

  async function startDownload() {
    if (download || !supported()) return publish()
    const model = await chosenModel()
    const controller = new AbortController()
    download = { file: 'llama.cpp', received: 0, total: 0, controller }
    let lastPost = 0
    const onProgress = ({ file, received, total }) => {
      Object.assign(download, { file, received, total })
      if (Date.now() - lastPost > 500) { lastPost = Date.now(); publish() }
    }
    ;(async () => {
      try {
        await mkdir(DATA_DIR, { recursive: true, mode: 0o700 })
        await ensureRuntime(DATA_DIR, { onProgress, signal: controller.signal })
        await ensureModel(DATA_DIR, model, { onProgress, signal: controller.signal })
        log(`setup complete model=${model}`)
        download = null
        schedule(0)
      } catch (error) {
        log(`setup failed: ${error?.message || error}`)
        lastScan = { at: Date.now(), counts: {}, error: controller.signal.aborted ? 'Download cancelled' : `Download failed: ${error?.message || error}` }
        download = null
      }
      publish()
    })()
    return publish()
  }

  // Runs a check, or if one is running, asks for another right after it.
  function scan() {
    if (disposed) return Promise.resolve()
    if (scanning) { again = true; return scanning }
    scanning = runOnce().finally(() => {
      scanning = null
      if (again && !disposed) { again = false; schedule(SETTLE_MS) }
    })
    return scanning
  }

  // For "Check the board now": wait out a running check, then run a fresh one.
  async function scanNow() {
    while (scanning) await scanning.catch(() => {})
    await scan()
  }

  async function runOnce() {
    const s = await currentStatus()
    if (s.mode === 'unsupported' || s.mode === 'setup' || s.mode === 'downloading') return
    const apply = s.mode === 'active'
    // Built per scan; runScan closes it (and the model process) when the scan ends.
    const classifier = ({ state, save, apply: applying, recheck }) => (classifierNow = new LocalClassifier(serverPath(DATA_DIR), modelPath(DATA_DIR, s.model), {
      lockPath: join(DATA_DIR, 'classifier.lock'),
      backoff: applying && !recheck ? new LocalBackoff(state, save) : null,
      log,
    }))
    try {
      const counts = await runScan({
        dataDir: DATA_DIR, orca: client, classifier, apply, log,
        // Preview keeps its own memory of what it has read, so it logs each new reply once
        // and switching to active starts from a clean state.json.
        stateFile: apply ? 'state.json' : 'preview-state.json', persist: true,
        takeInstantResumes: () => { const ids = [...instantQueue]; instantQueue.clear(); return ids },
      })
      lastScan = { at: Date.now(), counts, error: null }
      const moved = ['promoted', 'resumed', 'restored', 'reopened', 'started', 'completed', 'instant_reverted', 'errors']
        .filter((k) => counts[k])
      if (moved.length) log(`scan ${JSON.stringify(counts)}`)
    } catch (error) {
      lastScan = { at: Date.now(), counts: {}, error: String(error?.message || error) }
      log(`scan failed: ${lastScan.error}`)
    } finally {
      classifierNow = null
      if (!disposed) publish()
    }
  }

  function schedule(delay) {
    clearTimeout(settleTimer)
    if (!disposed) settleTimer = setTimeout(() => { scan() }, delay)
  }

  async function watcherOwnsReview(workspaceId) {
    try {
      const state = JSON.parse(await readFile(join(DATA_DIR, 'state.json'), 'utf8'))
      return Boolean(state.reviews && state.reviews[workspaceId])
    } catch { return false }
  }

  // A turn just started: move the card to In Progress now instead of on the next check.
  async function moveDirect(workspaceId) {
    const card = await client.worktree(workspaceId).catch(() => null)
    const from = card?.workspaceStatus
    if (!card || card.isArchived) return
    if (from === 'in-review') {
      if (!(await watcherOwnsReview(workspaceId))) return
      instantQueue.add(workspaceId)
    } else if (!DIRECT.has(from)) return
    await client.setStatus(workspaceId, 'in-progress')
    log(`direct_move from=${from} workspace=${workspaceId}`)
  }

  orca.panels.handle('status.get', () => publish())
  orca.panels.handle('setup.download', () => startDownload())
  orca.panels.handle('setup.cancel', () => { download?.controller.abort(); return publish() })
  orca.panels.handle('scan.now', async () => { await scanNow(); return publish() })
  orca.commands.register('status-updater.scan', async () => { await scanNow(); const s = await publish(); return s.lastScan?.error ? `Check failed: ${s.lastScan.error}` : 'Board checked.' })
  orca.commands.register('status-updater.open', async () => {
    const s = await publish()
    return s.reason || `Status Updater: ${s.mode}. Open the Status Updater panel in the right sidebar for details.`
  })

  const events = orca.events.on('agent.status.changed', async (event) => {
    const key = event.paneKey || event.terminalId || event.sessionId || 'unknown'
    const before = lastAgentState.get(key)
    lastAgentState.set(key, event.state)
    if (event.state === before) return
    const s = await currentStatus()
    if (event.state === 'working' && event.workspaceId && s.mode === 'active') {
      await moveDirect(event.workspaceId).catch((e) => log(`direct_move_error ${e?.message || e}`))
    }
    schedule(SETTLE_MS)
  })

  ;(async () => {
    memory = (await memoryBytes()) || 0
    await publish()
    schedule(2000)
  })()
  const interval = setInterval(() => { scan() }, SCAN_EVERY_MS)

  return {
    async dispose() {
      disposed = true
      clearInterval(interval)
      clearTimeout(settleTimer)
      download?.controller.abort()
      events?.dispose?.()
      // Stop the model now; the running check then fails its remaining replies and makes no more moves.
      await classifierNow?.close().catch(() => {})
      await scanning?.catch(() => {})
    },
  }
}
