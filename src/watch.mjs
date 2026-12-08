// Update Orca board cards as agent turns need review or resume working.
// Port of watch.py: the rules are tuned against real sessions; change them with care.
import { createHash } from 'node:crypto';
import { appendFile, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { OrcaError } from './orca.mjs';

export const POLICY = 'completed-work-v3-public';
export const ELIGIBLE = new Set(['todo', 'in-progress']);
export const WAITING = new Set(['waiting', 'blocked']);
const TRUNCATED_REPLY = '\n… (truncated)';
const REFERENCES_PRIOR_REPLY = /\b(?:my|the) (?:last|previous) (?:message|reply|response)\b/i;
const LOG_MAX_BYTES = 5 * 1024 * 1024;
const LOG_BACKUPS = 2;

// Errors a scan retries on the next pass, like SCAN_ERRORS in the Python original.
// Programming errors (TypeError, ReferenceError, failed assertions) still propagate.
export function isScanError(error) {
  if (!(error instanceof Error)) return false;
  if (error instanceof TypeError || error instanceof ReferenceError || error instanceof RangeError) return false;
  return error.code !== 'ERR_ASSERTION';
}

export class Turn {
  constructor(prompt, reply) {
    this.prompt = prompt;
    this.reply = reply;
    Object.freeze(this);
  }
}

// --- Python-compatible JSON, so digests match the ones the Python watcher saved ---

function pyString(text) {
  let out = '"';
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    const code = text.charCodeAt(index);
    if (char === '"') out += '\\"';
    else if (char === '\\') out += '\\\\';
    else if (char === '\n') out += '\\n';
    else if (char === '\r') out += '\\r';
    else if (char === '\t') out += '\\t';
    else if (char === '\b') out += '\\b';
    else if (char === '\f') out += '\\f';
    else if (code < 0x20 || code > 0x7e) out += '\\u' + code.toString(16).padStart(4, '0');
    else out += char;
  }
  return out + '"';
}

// json.dumps with its defaults: ", " and ": " separators, ASCII escaping.
export function pyJson(value) {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'string') return pyString(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return 'NaN';
    if (!Number.isFinite(value)) return value > 0 ? 'Infinity' : '-Infinity';
    return String(value);
  }
  if (Array.isArray(value)) return '[' + value.map(pyJson).join(', ') + ']';
  if (value instanceof Set) return pyJson([...value]);
  if (typeof value === 'object') {
    return '{' + Object.entries(value).filter(([, item]) => item !== undefined)
      .map(([key, item]) => pyString(key) + ': ' + pyJson(item)).join(', ') + '}';
  }
  return pyString(String(value));
}

export function digest(...values) {
  return createHash('sha256').update(pyJson(values), 'utf8').digest('hex');
}

// --- Helpers ---

const text = (entry) => (entry.text || '').trim();

export function latestTurn(history, preview = '', { paneDone = false } = {}) {
  const state = history.state ?? null;
  const rows = history.entries || [];
  preview = (preview || '').trim();
  const needsConfirmation = state === null && paneDone && Boolean(preview);
  if (state !== 'done' && !needsConfirmation) return null;
  if (needsConfirmation && !rows.length) return new Turn('', preview);

  let reply = null;
  let prior = null;
  let prompt = '';
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const entry = rows[index];
    const body = text(entry);
    if (entry.role === 'user') {
      prompt = body;
      break;
    }
    if (needsConfirmation && reply === null && (truthy(entry.tools) || entry.kind === 'tool')) return null;
    if (entry.role !== 'assistant' || !body || truthy(entry.tools)) continue;
    if (reply === null) {
      reply = body;
      if (body.endsWith(TRUNCATED_REPLY)) {
        const prefix = body.slice(0, -TRUNCATED_REPLY.length).trimEnd();
        if (prefix && preview.startsWith(prefix)) reply = preview;
      }
      if (needsConfirmation && reply !== preview) return null;
    } else if (prior === null && REFERENCES_PRIOR_REPLY.test(reply)) {
      prior = body;
    }
  }
  if (reply === null) return null;
  return new Turn(prompt, prior ? `${prior}\n\n${reply}` : reply);
}

// Python truthiness for the values a transcript entry can carry.
function truthy(value) {
  if (Array.isArray(value)) return value.length > 0;
  if (value && typeof value === 'object') return Object.keys(value).length > 0;
  return Boolean(value);
}

export function transcriptWorking(history) {
  const state = history.state ?? null;
  if (state !== null) return state === 'working';
  // Terminal adapters can omit state while a turn has newer prompts or tools.
  const entries = history.entries || [];
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (truthy(entry.tools) || entry.kind === 'tool' || entry.role === 'user') return true;
    if (entry.role === 'assistant' && text(entry)) return false;
  }
  return false;
}

export function activePromptKey(history) {
  const entries = history.entries || [];
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry.role === 'user') {
      const body = text(entry);
      return body ? digest(body) : null;
    }
  }
  return null;
}

export function turnToken(agent) {
  return digest(agent.state, agent.updatedAt, agent.lastAssistantMessage);
}

export function newestLocalSessions(agents) {
  const newest = new Map();
  const sorted = [...agents].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  for (const agent of sorted) {
    const workspace = agent.worktreeId;
    if (workspace && agent.hostId === 'local' && agent.orcaSessionId && !newest.has(workspace)) {
      newest.set(workspace, agent);
    }
  }
  return [...newest.values()];
}

export function eligible(worktree) {
  return !worktree.isArchived && ELIGIBLE.has(worktree.workspaceStatus);
}

export function inReview(worktree) {
  return !worktree.isArchived && worktree.workspaceStatus === 'in-review';
}

const isEmpty = (object) => !object || Object.keys(object).length === 0;
const sortedArray = (items) => [...new Set(items)].sort();
const paneDoneOf = (agent) => agent.kind === 'terminal';

// --- Decision log: JSON lines, rotated at 5 MiB keeping 2 old files ---

function pyIsoNow() {
  // datetime.now(timezone.utc).isoformat(): microseconds and +00:00.
  return new Date().toISOString().replace(/\.(\d{3})Z$/, '.$1000+00:00');
}

export class DecisionLog {
  constructor(path, model, { policy = POLICY, maxBytes = LOG_MAX_BYTES, backupCount = LOG_BACKUPS } = {}) {
    this.path = path;
    this.model = model;
    this.policy = policy;
    this.maxBytes = maxBytes;
    this.backupCount = backupCount;
    this.write = this.write.bind(this);
  }

  async write(event) {
    const row = { at: pyIsoNow(), model: this.model, policy: this.policy, ...event };
    const line = pyJson(row) + '\n';
    let size = 0;
    try {
      size = (await stat(this.path)).size;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (this.maxBytes > 0 && size > 0 && size + Buffer.byteLength(line) >= this.maxBytes) await this.rollover();
    await appendFile(this.path, line, 'utf8');
  }

  async rollover() {
    for (let index = this.backupCount - 1; index >= 1; index -= 1) {
      await moveIfExists(`${this.path}.${index}`, `${this.path}.${index + 1}`);
    }
    if (this.backupCount > 0) await moveIfExists(this.path, `${this.path}.1`);
    else await rm(this.path, { force: true });
  }
}

async function moveIfExists(from, to) {
  try {
    await rm(to, { force: true });
    await rename(from, to);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

// --- The watcher ---

export class ReviewWatcher {
  constructor({ orca, classify, state, save, apply = true, emit, audit, classifyPremarked, takeInstantResumes } = {}) {
    this.orca = orca;
    // classify: a function (turn) => decision, or a classifier object with classify(turn).
    this.classify = classify;
    this.classifyPremarked = classifyPremarked || (async () => 'no_action');
    this.state = state;
    this.save = save || (async () => {});
    this.apply = apply;
    this.emit = emit || (() => {});
    this.audit = audit || (() => {});
    // Returns the workspace ids the Instant In Progress logic moved out of review since the last scan.
    this.takeInstantResumes = takeInstantResumes || null;
  }

  async runClassifier(turn) {
    const classify = this.classify;
    return typeof classify === 'function' ? classify(turn) : classify.classify(turn);
  }

  // Preview logs too, marked preview: true, so it shows what it would have done.
  async recordEvent(event, workspace, worktree, sessions, details = {}) {
    await this.audit({
      event, workspace: worktree.displayName || workspace,
      worktree_id: workspace, sessions: sortedArray(sessions), ...details,
      ...(this.apply ? {} : { preview: true }),
    });
  }

  async scan({ recheck = false, workspaces = null } = {}) {
    const agents = await this.orca.agents();
    if (this.state.started_at === undefined) this.state.started_at = Date.now();
    const startedAt = this.state.started_at;
    const seen = (this.state.agents ??= {});
    const reviews = (this.state.reviews ??= {});
    await this.save();
    const counts = { agents: agents.length };
    const count = (key) => { counts[key] = (counts[key] || 0) + 1; };
    if (!recheck) {
      for (const result of await this.adoptInstantResumes()) count(result);
    }
    const unconfirmed = new Set();
    const scope = workspaces === null || workspaces === undefined ? null : new Set(workspaces);
    const scopedRecheck = recheck && scope !== null;
    const candidates = recheck && !scopedRecheck ? newestLocalSessions(agents) : agents;
    for (const agent of candidates) {
      const session = agent.orcaSessionId;
      const workspace = agent.worktreeId;
      if (!session || !workspace || agent.hostId !== 'local') continue;
      if (scopedRecheck && !scope.has(workspace)) continue;
      const previous = seen[session] || {};
      const token = turnToken(agent);
      const waitingForReply = agent.state === 'working' && !previous.working_reply_checked;
      if (!recheck && previous.token === token && !previous.pending && !waitingForReply) continue;
      try {
        const result = await this.inspect(agent, workspace, session, previous, token, startedAt,
          { recheck, scopedRecheck });
        if (result !== null && result !== undefined) count(result);
        if (result === 'awaiting_transcript') unconfirmed.add(workspace);
      } catch (error) {
        if (!isScanError(error)) throw error;
        unconfirmed.add(workspace);
        count('errors');
        this.emit('retry', error.name);
      }
    }
    let closeCandidates = new Set(agents.filter((agent) => agent.worktreeId && agent.hostId === 'local'
      && (seen[agent.orcaSessionId] || {}).close_pending).map((agent) => agent.worktreeId));
    if (scopedRecheck) closeCandidates = new Set([...closeCandidates].filter((workspace) => scope.has(workspace)));
    for (const workspace of closeCandidates) {
      if (unconfirmed.has(workspace)) continue;
      try {
        const result = await this.closeOut(workspace);
        if (result) count(result);
      } catch (error) {
        if (!isScanError(error)) throw error;
        count('errors');
        this.emit('close_out_retry', error.name);
      }
    }
    for (const workspace of recheck ? [] : Object.keys(reviews)) {
      if (unconfirmed.has(workspace)) continue;
      try {
        const result = await this.resume(workspace, agents);
        if (result !== null && result !== undefined) count(result);
      } catch (error) {
        if (!isScanError(error)) throw error;
        count('errors');
        this.emit('resume_retry', error.name);
      }
    }
    const held = (this.state.held ??= {});
    for (const workspace of recheck ? [] : Object.keys(held)) {
      if (unconfirmed.has(workspace)) continue;
      try {
        const result = await this.restoreHeld(workspace);
        if (result !== null && result !== undefined) count(result);
      } catch (error) {
        if (!isScanError(error)) throw error;
        count('errors');
        this.emit('restore_retry', error.name);
      }
    }
    await this.save();
    return counts;
  }

  // Take over cards the Instant In Progress logic already moved from In Review to In Progress.
  // Runs before agents are inspected, because inspecting a working agent on an
  // In Progress card forgets the card's review list.
  // A workspace whose adoption failed stays queued in state.instant_retry for the next scan,
  // as the Python watcher left its note file in place.
  async adoptInstantResumes() {
    const fresh = this.takeInstantResumes ? (await this.takeInstantResumes()) || [] : [];
    const queued = [...new Set([...(this.state.instant_retry || []), ...fresh])];
    delete this.state.instant_retry;
    const results = [];
    const failed = [];
    for (const workspace of queued) {
      let result;
      try {
        result = workspace ? await this.adoptInstantResume(workspace) : null;
      } catch (error) {
        if (!isScanError(error)) throw error;
        this.emit('instant_retry', error.name);
        results.push('errors');
        failed.push(workspace);
        continue;
      }
      if (result) results.push(result);
    }
    if (failed.length) this.state.instant_retry = failed;
    return results;
  }

  async adoptInstantResume(workspace) {
    const reviews = this.state.reviews;
    if (!(workspace in reviews)) return null;
    let worktree;
    try {
      worktree = await this.orca.worktree(workspace);
    } catch (error) {
      if (!(error instanceof OrcaError) || error.message !== 'selector_not_found') throw error;
      delete reviews[workspace];
      return null;
    }
    if (worktree.isArchived || worktree.workspaceStatus !== 'in-progress') {
      // Moved again since, by hand or by this watcher: the normal rules apply.
      return null;
    }
    const seen = this.state.agents;
    const agents = (await this.orca.agents(workspace)).filter((agent) => agent.hostId === 'local' && agent.orcaSessionId);
    const started = [];
    for (const agent of agents) {
      const session = agent.orcaSessionId;
      const history = await this.orca.history(session);
      if (agent.state === 'working' && transcriptWorking(history)) {
        started.push(session);
        continue;
      }
      const turn = latestTurn(history, agent.lastAssistantMessage, { paneDone: paneDoneOf(agent) });
      const known = (seen[session] || {}).turn;
      if (turn !== null && digest(turn.prompt, turn.reply) !== known) started.push(session);
    }
    const owners = reviews[workspace];
    delete reviews[workspace];
    if (!started.length) {
      // Orca showed "working" but no new turn exists: put the card back.
      if (this.apply) {
        await this.orca.setStatus(workspace, 'in-review');
        await this.recordEvent('board_changed', workspace, worktree, owners, {
          decision: 'instant_resume_unconfirmed', from_status: 'in-progress', to_status: 'in-review',
        });
      }
      reviews[workspace] = owners;
      await this.save();
      this.emit('instant_reverted', 'instant_resume_unconfirmed');
      return 'instant_reverted';
    }
    // As in resume(): chats that started again answered their own review.
    const waitingOnUser = owners.filter((session) => !started.includes(session));
    const held = (this.state.held ??= {});
    if (waitingOnUser.length) held[workspace] = sortedArray([...(held[workspace] || []), ...waitingOnUser]);
    await this.recordEvent('instant_resumed', workspace, worktree, started, {
      held: held[workspace] || [], decision: 'agent_working', from_status: 'in-review', to_status: 'in-progress',
    });
    await this.save();
    this.emit('instant_adopted', 'agent_working');
    return 'instant_adopted';
  }

  async closeOut(workspace) {
    const agents = await this.orca.agents(workspace);
    const seen = this.state.agents;
    const records = agents.map((agent) => seen[agent.orcaSessionId] || {});
    const worktree = await this.orca.worktree(workspace);
    if (worktree.workspaceStatus !== 'in-progress' || worktree.isArchived) {
      for (const record of records) delete record.close_pending;
      return null;
    }
    if (!agents.length || workspace in this.state.reviews || workspace in (this.state.held || {})) return null;
    // The newest session says the work is finished; older ones only have to
    // be done, read, and not awaiting anyone.
    const newest = agents.reduce((best, agent) => ((agent.updatedAt || 0) > (best.updatedAt || 0) ? agent : best));
    if (!(seen[newest.orcaSessionId] || {}).close_pending) return null;
    for (const [index, agent] of agents.entries()) {
      const record = records[index];
      if (agent.state !== 'done' || !record.turn || record.pending || record.token !== turnToken(agent)) return null;
    }
    for (const [index, agent] of agents.entries()) {
      const turn = latestTurn(await this.orca.history(agent.orcaSessionId), agent.lastAssistantMessage,
        { paneDone: paneDoneOf(agent) });
      if (turn === null || digest(turn.prompt, turn.reply) !== records[index].turn) return null;
    }
    const key = (agent) => pyJson([agent.orcaSessionId, turnToken(agent)]);
    const roster = new Set(agents.map(key));
    const current = new Set((await this.orca.agents(workspace)).map(key));
    if (current.size !== roster.size || [...current].some((item) => !roster.has(item))) return null;
    const latest = await this.orca.worktree(workspace);
    if (latest.workspaceStatus !== 'in-progress' || latest.isArchived) return null;
    if (this.apply) {
      await this.orca.setStatus(workspace, 'completed');
      await this.recordEvent('board_changed', workspace, latest, agents.map((agent) => agent.orcaSessionId), {
        decision: 'closed_out', from_status: 'in-progress', to_status: 'completed',
      });
    }
    for (const record of records) delete record.close_pending;
    await this.save();
    const result = this.apply ? 'completed' : 'would_complete';
    this.emit(result, 'closed_out', latest.displayName ?? workspace);
    return result;
  }

  async resume(workspace, snapshot) {
    const reviews = this.state.reviews;
    const owners = new Set(reviews[workspace]);
    let worktree;
    try {
      worktree = await this.orca.worktree(workspace);
    } catch (error) {
      if (!(error instanceof OrcaError) || error.message !== 'selector_not_found') throw error;
      worktree = {};
    }
    if (!inReview(worktree)) {
      delete reviews[workspace];
      return null;
    }
    if (!snapshot.some((agent) => agent.worktreeId === workspace && agent.hostId === 'local'
        && agent.state === 'working')) return null;
    const agents = await this.orca.agents(workspace);
    const visible = new Set(agents.filter((agent) => agent.hostId === 'local' && agent.orcaSessionId)
      .map((agent) => agent.orcaSessionId));
    const visibleOwners = [...owners].filter((session) => visible.has(session));
    // Any chat doing real work pulls the card out of review, not only the review chats.
    const working = new Set();
    for (const agent of agents) {
      const session = agent.orcaSessionId;
      if (agent.state === 'working' && visible.has(session) && transcriptWorking(await this.orca.history(session))) {
        working.add(session);
      }
    }
    if (!working.size) return null;
    // Another turn may have changed while a review decision was in flight.
    const seen = this.state.agents;
    if (agents.some((agent) => WAITING.has(agent.state) || (
      agent.state === 'done' && (seen[agent.orcaSessionId] || {}).token !== turnToken(agent)
    ))) return null;
    if (!inReview(await this.orca.worktree(workspace))) {
      delete reviews[workspace];
      return null;
    }
    if (this.apply) {
      await this.orca.setStatus(workspace, 'in-progress');
      await this.recordEvent('board_changed', workspace, worktree, working, {
        from_status: 'in-review', to_status: 'in-progress', decision: 'agent_working',
      });
    }
    // Finished chats whose review is still unanswered return the card to review later.
    const held = sortedArray(visibleOwners.filter((session) => !working.has(session)));
    if (held.length) (this.state.held ??= {})[workspace] = held;
    delete reviews[workspace];
    await this.save();
    const result = this.apply ? 'resumed' : 'would_resume';
    this.emit(result, 'agent_working');
    return result;
  }

  async restoreHeld(workspace) {
    const held = this.state.held;
    const reviews = this.state.reviews;
    const seen = this.state.agents;
    let worktree;
    try {
      worktree = await this.orca.worktree(workspace);
    } catch (error) {
      if (!(error instanceof OrcaError) || error.message !== 'selector_not_found') throw error;
      worktree = {};
    }
    const status = worktree.workspaceStatus;
    if (worktree.isArchived || !['in-progress', 'in-review'].includes(status)) {
      delete held[workspace];
      return null;
    }
    const mine = (await this.orca.agents(workspace)).filter((agent) => agent.hostId === 'local');
    const outstanding = mine.filter((agent) => held[workspace].includes(agent.orcaSessionId) && agent.state === 'done'
      && (seen[agent.orcaSessionId] || {}).token === turnToken(agent)).map((agent) => agent.orcaSessionId).sort();
    if (!outstanding.length) {
      delete held[workspace];
      return null;
    }
    if (status === 'in-review') {
      // The card came back on its own, so the review list keeps both sets of chats.
      if (workspace in reviews) reviews[workspace] = sortedArray([...reviews[workspace], ...outstanding]);
      delete held[workspace];
      return null;
    }
    for (const agent of mine) {
      if (agent.orcaSessionId && agent.state === 'working'
          && transcriptWorking(await this.orca.history(agent.orcaSessionId))) return null;
    }
    if (mine.some((agent) => (seen[agent.orcaSessionId] || {}).pending)) return null;
    const latest = await this.orca.worktree(workspace);
    if (latest.workspaceStatus !== 'in-progress' || latest.isArchived) return null;
    if (this.apply) {
      await this.orca.setStatus(workspace, 'in-review');
      await this.recordEvent('board_changed', workspace, latest, outstanding, {
        decision: 'review_outstanding', from_status: 'in-progress', to_status: 'in-review',
      });
      reviews[workspace] = outstanding;
    }
    delete held[workspace];
    await this.save();
    const result = this.apply ? 'restored' : 'would_restore';
    this.emit(result, 'review_outstanding');
    return result;
  }

  async markWorking(workspace, session, token, record, fromStatus) {
    const current = await this.orca.agents(workspace);
    if (!current.some((row) => row.orcaSessionId === session && turnToken(row) === token)) return 'superseded';
    if (!transcriptWorking(await this.orca.history(session))) return 'superseded';
    const worktree = await this.orca.worktree(workspace);
    if (worktree.isArchived || worktree.workspaceStatus !== fromStatus) return 'superseded';
    if (this.apply) {
      await this.orca.setStatus(workspace, 'in-progress');
      await this.recordEvent('board_changed', workspace, worktree, [session], {
        decision: 'new_turn_started', from_status: fromStatus, to_status: 'in-progress',
      });
    }
    this.state.agents[session] = record;
    await this.save();
    let result = fromStatus === 'completed' ? 'reopened' : 'started';
    if (!this.apply) result = `would_${result}`;
    this.emit(result, 'new_turn_started');
    return result;
  }

  async inspect(agent, workspace, session, previous, token, startedAt, { recheck = false, scopedRecheck = false } = {}) {
    const seen = this.state.agents;
    const state = agent.state;
    const preview = agent.lastAssistantMessage || '';
    const working = state === 'working';
    const paneDone = state === 'done' && agent.kind === 'terminal';
    const record = { token, turn: previous.turn ?? null };
    if (!recheck && state === 'done' && isEmpty(previous) && (agent.updatedAt || 0) <= startedAt) {
      const turn = preview ? latestTurn(await this.orca.history(session), preview, { paneDone }) : null;
      if (turn !== null) record.turn = digest(turn.prompt, turn.reply);
      seen[session] = record;
      return 'seeded';
    }
    if (state !== 'done' && !WAITING.has(state) && !working) {
      seen[session] = record;
      return null;
    }
    const worktree = await this.orca.worktree(workspace);
    const reviews = this.state.reviews;
    const alreadyReviewing = inReview(worktree) && workspace in reviews;
    if (recheck && !((worktree.workspaceStatus === 'in-progress' && eligible(worktree))
        || (scopedRecheck && alreadyReviewing))) return 'outside_recheck';
    if (!alreadyReviewing) delete reviews[workspace];
    const active = previous.active ?? null;
    let history = null;
    const status = worktree.workspaceStatus;
    const canStart = !recheck && !worktree.isArchived && (status === 'todo' || status === 'completed');
    const doneCard = canStart && status === 'completed';
    if (canStart && working) {
      history = await this.orca.history(session);
      if (transcriptWorking(history)) {
        const promptKey = activePromptKey(history);
        const previousKey = active ? (active.prompt ?? null) : null;
        if (active && (!previousKey || !promptKey || previousKey === promptKey)) {
          record.active = { prompt: promptKey || previousKey };
          seen[session] = record;
          return null;
        }
        record.active = { prompt: promptKey };
        return this.markWorking(workspace, session, token, record, status);
      }
    }
    const premarked = doneCard && active !== null;
    if (!(eligible(worktree) || alreadyReviewing || premarked)) {
      if (working && !doneCard) record.working_reply_checked = true;
      seen[session] = record;
      return 'protected';
    }

    const pending = !recheck && previous.token === token ? (previous.pending ?? null) : null;
    if (pending && previous.board_status !== worktree.workspaceStatus) {
      seen[session] = record;
      return 'superseded';
    }
    let replySource = null;
    let decision;
    if (WAITING.has(state)) {
      decision = 'agent_waiting';
    } else if (pending) {
      decision = pending;
      if (working) record.working_reply_checked = true;
    } else {
      if (history === null) history = await this.orca.history(session);
      const turn = latestTurn(history, preview, { paneDone });
      if (turn === null) {
        if (working) {
          if (premarked) record.active = active;
          else if (transcriptWorking(history)) record.active = { prompt: activePromptKey(history) };
          seen[session] = record;
          return recheck ? 'working' : null;
        }
        // A state update can reach Orca before the transcript is flushed.
        if ((agent.updatedAt || 0) > Date.now() - 120_000) return 'awaiting_transcript';
        seen[session] = record;
        await this.recordEvent('no_transcript', workspace, worktree, [session], { agent_state: state, snapshot: token });
        return 'no_transcript';
      }
      const fingerprint = digest(turn.prompt, turn.reply);
      if (working) record.working_reply_checked = true;
      if (premarked && active.prompt && turn.prompt && digest(turn.prompt) !== active.prompt) {
        seen[session] = record;
        return 'superseded';
      }
      if (!recheck && fingerprint === previous.turn) {
        if (premarked && working) {
          record.active = active;
          delete record.working_reply_checked;
        }
        if (previous.close_pending) record.close_pending = true;
        seen[session] = record;
        return 'same_turn';
      }
      record.turn = fingerprint;
      replySource = history.state === 'done' ? (history.source || 'transcript') : 'done_pane';
      decision = premarked ? await this.classifyPremarked(turn) : await this.runClassifier(turn);
    }

    if (!pending) {
      const details = {};
      if (!WAITING.has(state)) {
        const backend = this.classify?.lastBackend;
        if (backend) details.classifier_backend = backend;
        const actualModel = this.classify?.lastModel;
        if (actualModel) details.model = actualModel;
      }
      await this.recordEvent('decision', workspace, worktree, [session], {
        decision, source: WAITING.has(state) ? 'orca_wait' : 'classifier',
        agent_state: state, board_status: worktree.workspaceStatus,
        snapshot: token, turn_sha256: record.turn, recheck, reply_source: replySource,
        premarked_done: premarked, ...details,
      });
    }
    if (decision === 'no_action' || decision === 'closed_out') {
      if (decision === 'closed_out') record.close_pending = true;
      seen[session] = record;
      return decision;
    }

    // Keep a successful decision if the CLI write is temporarily unavailable.
    seen[session] = { ...record, pending: decision, board_status: worktree.workspaceStatus };
    if (premarked) seen[session].active = active;
    await this.save();
    let current = await this.orca.agents(workspace);
    if (recheck && !scopedRecheck) current = newestLocalSessions(current);
    let unchanged = current.some((row) => row.orcaSessionId === session && turnToken(row) === token);
    if (unchanged && (state === 'done' || working)) {
      const confirmed = latestTurn(await this.orca.history(session), preview, { paneDone });
      unchanged = confirmed !== null && digest(confirmed.prompt, confirmed.reply) === record.turn;
    }
    if (!unchanged) {
      seen[session] = { turn: previous.turn ?? null };
      await this.recordEvent('superseded', workspace, worktree, [session], {
        decision, cause: 'session_changed', snapshot: token,
      });
      return 'superseded';
    }
    const latest = await this.orca.worktree(workspace);
    let canUpdate = alreadyReviewing ? inReview(latest) : eligible(latest);
    if (premarked) canUpdate = !latest.isArchived && latest.workspaceStatus === 'completed';
    if (!canUpdate || latest.workspaceStatus !== worktree.workspaceStatus) {
      seen[session] = record;
      await this.recordEvent('superseded', workspace, latest, [session], {
        decision, cause: 'board_changed', snapshot: token,
      });
      return 'superseded';
    }
    if (this.apply) {
      if (!alreadyReviewing) {
        await this.orca.setStatus(workspace, 'in-review');
        await this.recordEvent('board_changed', workspace, latest, [session], {
          decision, from_status: latest.workspaceStatus, to_status: 'in-review', snapshot: token,
        });
      } else {
        await this.recordEvent('review_added', workspace, latest, [session], { decision, snapshot: token });
      }
      reviews[workspace] = sortedArray([session, ...(reviews[workspace] || [])]);
    }
    seen[session] = record;
    await this.save();
    let result;
    if (alreadyReviewing) result = this.apply ? 'review_added' : 'would_add_review';
    else result = this.apply ? 'promoted' : 'would_promote';
    if (recheck) this.emit(result, decision, latest.displayName ?? workspace);
    else this.emit(result, decision);
    return result;
  }
}

// --- One scan with state.json loaded and saved, as main() did ---

const NOTABLE = ['promoted', 'resumed', 'restored', 'reopened', 'started', 'completed', 'errors', 'seeded',
  'instant_adopted', 'instant_reverted'];

// classifier: an object {classify(turn), recheckPremarkedDone(turn), lastBackend, lastModel, close()?},
// or a factory ({state, save, apply, recheck}) => classifier, so a backoff can live in state.json
// (Python built LocalBackoff(state, save) only for an applying, non-recheck scan). A classifier
// made by a factory is closed after the scan.
export async function runScan({
  dataDir, orca, classifier, apply = false, recheck = false, workspaces = null, takeInstantResumes = null,
  log = () => {}, quiet = true, includeExisting = false, model = null, policy = POLICY,
  stateFile = 'state.json', persist = apply,
} = {}) {
  if (workspaces && !recheck) throw new Error('workspaces requires recheck');
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const path = join(dataDir, stateFile);
  let savedState;
  try {
    savedState = await readFile(path, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    savedState = '{}';
  }
  let state = JSON.parse(savedState);
  if (includeExisting) state = { started_at: 1 };

  const save = async () => {
    const updated = pyJson(state);
    if (persist && updated !== savedState) {
      const temporary = join(dataDir, `${stateFile}.tmp`);
      await writeFile(temporary, updated, 'utf8');
      await rename(temporary, path);
      savedState = updated;
    }
  };

  const fromFactory = typeof classifier === 'function';
  const classify = fromFactory ? await classifier({ state, save, apply, recheck }) : classifier;
  const modelName = model ?? (classify.modelName || (classify.model ? basename(String(classify.model)) : null));
  const audit = new DecisionLog(join(dataDir, 'decisions.jsonl'), modelName, { policy });
  try {
    const targets = workspaces ? [...workspaces] : null;
    const scope = targets
      ? new Set(await Promise.all(targets.map(async (target) => (await orca.call('worktree', 'show', '--worktree', target)).worktree.id)))
      : null;
    const watcher = new ReviewWatcher({
      orca, classify, state, save, apply,
      emit: (...parts) => log(parts.join(' ')),
      audit: audit.write,
      classifyPremarked: classify.recheckPremarkedDone ? (turn) => classify.recheckPremarkedDone(turn) : undefined,
      takeInstantResumes,
    });
    const counts = await watcher.scan({ recheck, workspaces: scope });
    if (!quiet || NOTABLE.some((key) => counts[key])) {
      const ordered = Object.fromEntries(Object.entries(counts).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
      log(pyJson(ordered));
    }
    return counts;
  } finally {
    if (fromFactory) await classify.close?.();
  }
}
