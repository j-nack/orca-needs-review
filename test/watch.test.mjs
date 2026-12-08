// Port of test_watch.py: every case, same assertions, with fakes for Orca and the classifier.
import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DecisionLog, ReviewWatcher, Turn, digest, latestTurn, pyJson, runScan } from '../src/watch.mjs';
import { Orca, OrcaError } from '../src/orca.mjs';

const copy = (object) => ({ ...object });

class OrcaFixture {
  constructor() {
    this.session = {
      orcaSessionId: 'session-a',
      worktreeId: 'repo-a::/some/worktree',
      hostId: 'local',
      state: 'done',
      updatedAt: 1000,
      lastAssistantMessage: 'PR is open and green.',
    };
    this.board = { displayName: 'Review Test', workspaceStatus: 'in-progress', isArchived: false };
    this.boards = null;
    this.turn = new Turn('Open the PR.', 'PR is open and green.');
    this.transcriptState = null;
    this.moves = 0;
    this.extraAgents = [];
    this.failWrite = false;
  }

  rows(workspace = null) {
    const rows = [copy(this.session), ...this.extraAgents.map(copy)];
    if (workspace === null) return rows;
    return rows.filter((row) => row.worktreeId === workspace);
  }

  async agents(workspace = null) {
    return this.rows(workspace);
  }

  async worktree(workspace) {
    if (this.boards && workspace in this.boards) return copy(this.boards[workspace]);
    return copy(this.board);
  }

  async history(session) {
    const agent = this.rows().find((row) => row.orcaSessionId === session);
    return { state: this.transcriptState || agent.state, entries: [
      { role: 'user', text: this.turn.prompt },
      { role: 'assistant', text: this.turn.reply },
    ] };
  }

  async setStatus(workspace, status) {
    if (this.failWrite) throw new Error('write failed');
    this.moves += 1;
    this.board.workspaceStatus = status;
  }
}

describe('ReviewWatcher', () => {
  let orca;
  let state;
  let classified;
  let watcher;

  beforeEach(() => {
    orca = new OrcaFixture();
    state = {};
    classified = [];
    watcher = new ReviewWatcher({
      orca,
      classify: (turn) => {
        classified.push(turn);
        return 'pending_merge';
      },
      state,
      save: () => {},
    });
  });

  function finishFreshTurn() {
    orca.session.updatedAt = state.started_at + 100;
    orca.session.lastAssistantMessage = 'PR #17 is open and green.';
    orca.turn = new Turn('Open another PR.', 'PR #17 is open and green.');
  }

  async function flagForReview() {
    await watcher.scan();
    finishFreshTurn();
    await watcher.scan();
    assert.equal(orca.board.workspaceStatus, 'in-review');
  }

  test('the agent that needs review can move the card back', async () => {
    await flagForReview();
    orca.session.state = 'working';
    assert.equal((await watcher.scan()).resumed, 1);
    assert.equal(orca.board.workspaceStatus, 'in-progress');
  });

  test('a new working chat resumes review after the previous chat closes', async () => {
    await flagForReview();
    Object.assign(orca.session, { orcaSessionId: 'session-b', kind: 'chat', state: 'working' });
    orca.turn = new Turn('Continue with the next change.', '');
    assert.equal((await watcher.scan()).resumed, 1);
    assert.equal(orca.board.workspaceStatus, 'in-progress');
    assert.deepEqual(state.reviews, {});
  });

  test('a replacement pane with a finished transcript cannot clear review', async () => {
    await flagForReview();
    Object.assign(orca.session, { orcaSessionId: 'session-b', kind: 'chat', state: 'working' });
    orca.transcriptState = 'done';
    await watcher.scan();
    assert.equal(orca.board.workspaceStatus, 'in-review');
  });

  test('an unlabelled terminal transcript with new tool activity can resume', async () => {
    await flagForReview();
    orca.session.state = 'working';
    orca.history = async () => ({ entries: [
      { role: 'assistant', text: 'Please approve the change.' },
      { role: 'assistant', tools: [{ name: 'Bash' }] },
    ] });
    assert.equal((await watcher.scan()).resumed, 1);
    assert.equal(orca.board.workspaceStatus, 'in-progress');
  });

  test('a missing transcript state alone cannot clear a review', async () => {
    await flagForReview();
    orca.session.state = 'working';
    orca.history = async () => ({ entries: [
      { role: 'assistant', text: 'Please approve the change.' },
    ] });
    await watcher.scan();
    assert.equal(orca.board.workspaceStatus, 'in-review');
  });

  test('a working pane with a finished decision handoff stays in review', async () => {
    await watcher.scan();
    finishFreshTurn();
    Object.assign(orca.session, { state: 'working', lastAssistantMessage:
      'The checks passed. Your decisions are open. Pick your options and send them to me.' });
    orca.transcriptState = 'done';
    orca.turn = new Turn('Prepare the brief.', 'The checks passed.\n… (truncated)');
    await watcher.scan();
    assert.equal(orca.board.workspaceStatus, 'in-review');
    assert.ok(classified.at(-1).reply.includes('Pick your options'));

    orca.session.updatedAt += 100;
    await watcher.scan();
    assert.equal(orca.board.workspaceStatus, 'in-review');
    assert.equal(classified.length, 1);

    orca.transcriptState = 'working';
    await watcher.scan();
    assert.equal(orca.board.workspaceStatus, 'in-progress');
  });

  test('a working pane without a finished transcript stays in progress', async () => {
    await watcher.scan();
    finishFreshTurn();
    orca.session.state = 'working';
    await watcher.scan();
    assert.equal(orca.board.workspaceStatus, 'in-progress');
    assert.deepEqual(classified, []);
  });

  test('a finished reply without a list preview can be reviewed', async () => {
    await watcher.scan();
    finishFreshTurn();
    Object.assign(orca.session, { state: 'working', lastAssistantMessage: null });
    orca.transcriptState = 'done';
    assert.equal((await watcher.scan()).promoted, 1);
    assert.equal(orca.board.workspaceStatus, 'in-review');
  });

  test('recheck classifies a seen turn under the new policy', async () => {
    await watcher.scan();
    assert.deepEqual(classified, []);
    assert.equal((await watcher.scan({ recheck: true })).promoted, 1);
    assert.equal(orca.board.workspaceStatus, 'in-review');
    assert.equal(classified.length, 1);
  });

  test('recheck keeps an older reply behind a newer working session', async () => {
    orca.extraAgents = [{ ...orca.session, orcaSessionId: 'session-b', state: 'working', updatedAt: 2000 }];
    await watcher.scan({ recheck: true });
    assert.deepEqual(classified, []);
    assert.equal(orca.board.workspaceStatus, 'in-progress');
  });

  test('recheck leaves to do cards out of the in progress sweep', async () => {
    orca.board.workspaceStatus = 'todo';
    await watcher.scan({ recheck: true });
    assert.deepEqual(classified, []);
    assert.equal(orca.board.workspaceStatus, 'todo');
  });

  test('a scoped recheck classifies both sessions on one card', async () => {
    orca.extraAgents = [{ ...orca.session, orcaSessionId: 'session-b', updatedAt: 2000 }];
    const workspace = orca.session.worktreeId;
    const result = await watcher.scan({ recheck: true, workspaces: new Set([workspace]) });
    assert.equal(result.promoted, 1);
    assert.deepEqual(state.reviews[workspace], ['session-a', 'session-b']);
  });

  test('folder without a saved status uses the board default', async () => {
    const client = new Orca({ orcaPath: 'test-orca' });
    client.call = async () => ({ worktree: { displayName: 'Folder' } });
    assert.equal((await client.worktree('folder:test')).workspaceStatus, 'in-progress');
    assert.equal((await client.worktree('repo::/git')).workspaceStatus, undefined);
  });

  test('workspace agents keep shared checkout cards isolated', async () => {
    const client = new Orca({ orcaPath: 'test-orca' });
    const calls = [];
    client.call = async (...args) => {
      calls.push(args);
      if (args.includes('--worktree')) {
        const target = args[args.indexOf('--worktree') + 1].replace(/^id:/, '');
        return { truncated: false, agents: [
          { orcaSessionId: 'card-chat', worktreeId: target, updatedAt: 100 },
          { orcaSessionId: 'base-terminal', worktreeId: target, updatedAt: 900 },
        ] };
      }
      return { truncated: false, agents: [
        { orcaSessionId: 'card-chat', worktreeId: 'repo::/ems::workspace:card-b', updatedAt: 100 },
        { orcaSessionId: 'base-terminal', worktreeId: 'repo::/ems', updatedAt: 900 },
        { orcaSessionId: 'sibling-chat', worktreeId: 'repo::/ems::workspace:card-c', updatedAt: 500 },
      ] };
    };
    const matched = await client.agents('repo::/ems::workspace:card-b');
    assert.deepEqual(matched.map((row) => row.orcaSessionId), ['card-chat']);
    assert.deepEqual(calls, [['agent', 'list']]);
  });

  test('shared checkout base session does not interfere with workspace card', async () => {
    const cardId = 'repo::/ems::workspace:card-b';
    const baseId = 'repo::/ems';
    Object.assign(orca.session, { worktreeId: cardId, updatedAt: 100 });
    orca.boards = {
      [cardId]: orca.board,
      [baseId]: { displayName: 'EMS', workspaceStatus: 'in-progress', isArchived: false },
    };
    orca.extraAgents = [{
      orcaSessionId: 'base-terminal',
      worktreeId: baseId,
      hostId: 'local',
      state: 'working',
      updatedAt: 900,
      lastAssistantMessage: '',
    }];
    assert.equal((await watcher.scan({ recheck: true })).promoted, 1);
    assert.equal(orca.board.workspaceStatus, 'in-review');
    await watcher.scan();
    assert.equal(orca.board.workspaceStatus, 'in-review');
  });

  test('manual review cards do not resume the card', async () => {
    await flagForReview();
    for (const key of Object.keys(state)) delete state[key];
    orca.session.state = 'working';
    await watcher.scan();
    assert.equal(orca.board.workspaceStatus, 'in-review');
  });

  function startOtherChat(changes = {}) {
    const chat = { ...orca.session, orcaSessionId: 'session-b', kind: 'terminal',
      state: 'working', updatedAt: state.started_at + 200, ...changes };
    orca.extraAgents = [chat];
    return chat;
  }

  test('another chat working pulls the card out of review', async () => {
    await flagForReview();
    startOtherChat();
    assert.equal((await watcher.scan()).resumed, 1);
    assert.equal(orca.board.workspaceStatus, 'in-progress');
  });

  test('the unanswered review returns when the other chat finishes with nothing to review', async () => {
    await flagForReview();
    const chat = startOtherChat();
    await watcher.scan();
    assert.equal(orca.board.workspaceStatus, 'in-progress');
    watcher.classify = () => 'no_action';
    Object.assign(chat, { state: 'done', updatedAt: chat.updatedAt + 100, lastAssistantMessage: 'Done.' });
    orca.turn = new Turn('Verify the setup script.', 'Done.');
    assert.equal((await watcher.scan()).restored, 1);
    assert.equal(orca.board.workspaceStatus, 'in-review');
    assert.deepEqual(state.reviews[orca.session.worktreeId], ['session-a']);
    assert.deepEqual(state.held, {});
  });

  test('the card stays in progress while any chat is still working', async () => {
    await flagForReview();
    startOtherChat();
    await watcher.scan();
    await watcher.scan();
    assert.equal(orca.board.workspaceStatus, 'in-progress');
    assert.equal(orca.moves, 2);
  });

  test('the other chats own review joins the unanswered one', async () => {
    await flagForReview();
    const chat = startOtherChat();
    await watcher.scan();
    Object.assign(chat, { state: 'done', updatedAt: chat.updatedAt + 100, lastAssistantMessage: 'PR #18 is open.' });
    orca.turn = new Turn('Open the next PR.', 'PR #18 is open.');
    await watcher.scan();
    assert.equal(orca.board.workspaceStatus, 'in-review');
    assert.deepEqual(state.reviews[orca.session.worktreeId], ['session-a', 'session-b']);
    assert.deepEqual(state.held, {});
  });

  test('a card moved by hand while work runs is not pulled back to review', async () => {
    await flagForReview();
    const chat = startOtherChat();
    await watcher.scan();
    orca.board.workspaceStatus = 'completed';
    watcher.classify = () => 'no_action';
    Object.assign(chat, { state: 'done', updatedAt: chat.updatedAt + 100, lastAssistantMessage: 'Done.' });
    orca.turn = new Turn('Verify the setup script.', 'Done.');
    await watcher.scan();
    assert.equal(orca.board.workspaceStatus, 'completed');
    assert.deepEqual(state.held, {});
  });

  test('a review chat that was answered is not restored', async () => {
    await flagForReview();
    const chat = startOtherChat();
    await watcher.scan();
    Object.assign(orca.session, { state: 'working', updatedAt: orca.session.updatedAt + 50 });
    watcher.classify = () => 'no_action';
    Object.assign(chat, { state: 'done', updatedAt: chat.updatedAt + 100, lastAssistantMessage: 'Done.' });
    orca.turn = new Turn('Verify the setup script.', 'Done.');
    await watcher.scan();
    assert.equal(orca.board.workspaceStatus, 'in-progress');
  });

  test('a second outstanding review keeps the card in review', async () => {
    await flagForReview();
    const second = { ...orca.session, orcaSessionId: 'session-b', state: 'waiting' };
    orca.extraAgents = [second];
    orca.session.state = 'working';
    await watcher.scan();
    assert.equal(orca.board.workspaceStatus, 'in-review');
    second.state = 'working';
    await watcher.scan();
    assert.equal(orca.board.workspaceStatus, 'in-progress');
  });

  test('new work reopens a done card', async () => {
    await flagForReview();
    orca.board.workspaceStatus = 'completed';
    orca.session.state = 'working';
    assert.equal((await watcher.scan()).reopened, 1);
    assert.equal(orca.board.workspaceStatus, 'in-progress');
  });

  test('new work starts a to do card', async () => {
    orca.board.workspaceStatus = 'todo';
    orca.session.state = 'working';
    assert.equal((await watcher.scan()).started, 1);
    assert.equal(orca.board.workspaceStatus, 'in-progress');
  });

  async function markDoneWhileWorking() {
    await watcher.scan();
    orca.session.state = 'working';
    orca.turn = new Turn('Commit and merge.', 'Working on it.');
    await watcher.scan();
    orca.board.workspaceStatus = 'completed';
    await watcher.scan();
    assert.equal(orca.board.workspaceStatus, 'completed');
  }

  test('manual done during the same turn is provisional', async () => {
    await markDoneWhileWorking();
    watcher.classifyPremarked = () => 'review_needed';
    orca.session.state = 'done';
    orca.turn = new Turn('Commit and merge.', 'Committed. Merge failed and requires your approval.');
    assert.equal((await watcher.scan()).promoted, 1);
    assert.equal(orca.board.workspaceStatus, 'in-review');
  });

  test('success with an optional follow up stays done', async () => {
    await markDoneWhileWorking();
    const checked = [];
    watcher.classifyPremarked = (turn) => {
      checked.push(turn);
      return 'no_action';
    };
    orca.session.state = 'done';
    orca.turn = new Turn('Commit and merge.', 'Committed and merged. I can clean up the docs too.');
    await watcher.scan();
    await watcher.scan();
    assert.equal(orca.board.workspaceStatus, 'completed');
    assert.deepEqual(checked, [orca.turn]);
  });

  test('a distinct new prompt reopens a card premarked for an older turn', async () => {
    await markDoneWhileWorking();
    orca.session.updatedAt += 100;
    orca.turn = new Turn('Do a separate task now.', 'Working on the new request.');
    assert.equal((await watcher.scan()).reopened, 1);
    assert.equal(orca.board.workspaceStatus, 'in-progress');
  });

  test('old finished reply cannot reopen done when pane looks busy', async () => {
    await watcher.scan();
    orca.board.workspaceStatus = 'completed';
    orca.session.state = 'working';
    orca.transcriptState = 'done';
    await watcher.scan();
    assert.equal(orca.board.workspaceStatus, 'completed');
  });

  test('premarked done can catch a new final reply between polls', async () => {
    await watcher.scan();
    orca.session.state = 'working';
    orca.turn = new Turn('Commit and merge.', 'Working on it.');
    await watcher.scan();
    orca.board.workspaceStatus = 'completed';
    orca.session.state = 'done';
    orca.turn = new Turn('Commit and merge.', "Commit succeeded, but I couldn't merge.");
    watcher.classifyPremarked = () => 'review_needed';
    await watcher.scan();
    assert.equal(orca.board.workspaceStatus, 'in-review');
  });

  test('existing replies are seeded and a manual move stays moved', async () => {
    await watcher.scan();
    assert.deepEqual(classified, []);
    finishFreshTurn();
    await watcher.scan();
    assert.equal(orca.board.workspaceStatus, 'in-review');
    orca.board.workspaceStatus = 'in-progress';
    await watcher.scan();
    assert.equal(classified.length, 1);
    assert.equal(orca.moves, 1);
  });

  test('waiting and blocked agents bypass the model', async () => {
    for (const agentState of ['waiting', 'blocked']) {
      Object.assign(orca.session, { state: agentState, lastAssistantMessage: null });
      orca.board.workspaceStatus = 'todo';
      await watcher.scan();
      assert.equal(orca.board.workspaceStatus, 'in-review', agentState);
    }
    assert.deepEqual(classified, []);
  });

  test('completed and archived cards are preserved', async () => {
    const cases = [
      { workspaceStatus: 'completed' },
      { workspaceStatus: 'in-progress', isArchived: true },
    ];
    for (const [index, metadata] of cases.entries()) {
      orca.board = copy(metadata);
      Object.assign(orca.session, { state: 'waiting', updatedAt: index });
      await watcher.scan();
      assert.deepEqual(orca.board, metadata);
    }
    assert.equal(orca.moves, 0);
  });

  test('a superseded reply cannot move the card', async () => {
    await watcher.scan();
    finishFreshTurn();
    watcher.classify = () => {
      orca.session.state = 'working';
      return 'pending_merge';
    };
    await watcher.scan();
    assert.equal(orca.moves, 0);
  });

  test('a card manually completed during classification stays done', async () => {
    await watcher.scan();
    finishFreshTurn();
    watcher.classify = () => {
      orca.board.workspaceStatus = 'completed';
      return 'pending_merge';
    };
    await watcher.scan();
    assert.equal(orca.board.workspaceStatus, 'completed');
  });

  test('a card moved to todo during classification stays in todo', async () => {
    await watcher.scan();
    finishFreshTurn();
    watcher.classify = () => {
      orca.board.workspaceStatus = 'todo';
      return 'pending_merge';
    };
    await watcher.scan();
    assert.equal(orca.board.workspaceStatus, 'todo');
  });

  test('restored session with the same reply does not reopen a seeded turn', async () => {
    await watcher.scan();
    orca.session.updatedAt = state.started_at + 100;
    await watcher.scan();
    assert.equal(orca.moves, 0);
  });

  test('a failed write retries without reclassifying', async () => {
    await watcher.scan();
    finishFreshTurn();
    orca.failWrite = true;
    assert.equal((await watcher.scan()).errors, 1);
    orca.failWrite = false;
    await watcher.scan();
    assert.equal(orca.moves, 1);
    assert.equal(classified.length, 1);
  });

  test('a manual move wins over a pending write retry', async () => {
    await watcher.scan();
    finishFreshTurn();
    orca.failWrite = true;
    await watcher.scan();
    orca.failWrite = false;
    orca.board.workspaceStatus = 'todo';
    await watcher.scan();
    assert.equal(orca.board.workspaceStatus, 'todo');
  });

  test('an updated transcript cannot promote a stale board decision', async () => {
    await watcher.scan();
    finishFreshTurn();
    watcher.classify = () => {
      orca.turn = new Turn('I merged it already.', 'All done.');
      return 'pending_merge';
    };
    await watcher.scan();
    assert.equal(orca.moves, 0);
  });

  test('no action leaves card in current column', async () => {
    await watcher.scan();
    finishFreshTurn();
    watcher.classify = () => 'no_action';
    await watcher.scan();
    assert.equal(orca.board.workspaceStatus, 'in-progress');
  });

  test('audit file traces both board updates to the triggering session', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'onr-watch-'));
    let content;
    try {
      const path = join(temp, 'decisions.jsonl');
      const log = new DecisionLog(path, 'test-model.gguf');
      watcher.audit = log.write;
      await flagForReview();
      orca.session.state = 'working';
      await watcher.scan();
      content = await readFile(path, 'utf8');
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
    const records = content.split('\n').filter(Boolean).map((line) => JSON.parse(line));
    assert.deepEqual(records.map((record) => record.event), ['decision', 'board_changed', 'board_changed']);
    assert.ok(records.every((record) => record.workspace === 'Review Test'));
    assert.ok(records.every((record) => JSON.stringify(record.sessions) === JSON.stringify(['session-a'])));
    assert.equal(records[0].decision, 'pending_merge');
    assert.equal(records[0].model, 'test-model.gguf');
    assert.deepEqual(records.slice(1).map((row) => [row.from_status, row.to_status]),
      [['in-progress', 'in-review'], ['in-review', 'in-progress']]);
    assert.ok(!content.includes(orca.turn.reply));
  });

  test('no action is logged without a board change', async () => {
    await watcher.scan();
    finishFreshTurn();
    watcher.classify = () => 'no_action';
    const events = [];
    watcher.audit = (event) => events.push(event);
    await watcher.scan();
    assert.deepEqual(events.map((row) => [row.event, row.decision]), [['decision', 'no_action']]);
  });

  test('recheck can complete a card when both sessions confirm close out', async () => {
    orca.extraAgents = [{ ...orca.session, orcaSessionId: 'session-b' }];
    watcher.classify = () => 'closed_out';
    const workspace = orca.session.worktreeId;
    assert.equal((await watcher.scan({ recheck: true, workspaces: new Set([workspace]) })).completed, 1);
    assert.equal(orca.board.workspaceStatus, 'completed');
    orca.board.workspaceStatus = 'in-progress';
    await watcher.scan();
    assert.equal(orca.board.workspaceStatus, 'in-progress');
  });

  test('one close out cannot close a card when another session needs review', async () => {
    orca.extraAgents = [{ ...orca.session, orcaSessionId: 'session-b' }];
    const decisions = ['closed_out', 'review_needed'];
    watcher.classify = () => decisions.shift();
    const workspace = orca.session.worktreeId;
    await watcher.scan({ recheck: true, workspaces: new Set([workspace]) });
    assert.equal(orca.board.workspaceStatus, 'in-review');
  });

  async function olderAndNewerSessions(older, newer) {
    orca.extraAgents = [{ ...orca.session, orcaSessionId: 'session-b', updatedAt: 2000 }];
    const decisions = [older, newer];
    watcher.classify = () => decisions.shift();
    const workspace = orca.session.worktreeId;
    await watcher.scan({ recheck: true, workspaces: new Set([workspace]) });
    return orca.board.workspaceStatus;
  }

  test('the latest close out closes a card whose older session needs nothing', async () => {
    assert.equal(await olderAndNewerSessions('no_action', 'closed_out'), 'completed');
  });

  test('an older close out cannot close over a newer session that did not', async () => {
    assert.equal(await olderAndNewerSessions('closed_out', 'no_action'), 'in-progress');
  });

  test('a set aside review prevents a close out', async () => {
    state.held = { [orca.session.worktreeId]: ['session-z'] };
    watcher.classify = () => 'closed_out';
    const workspace = orca.session.worktreeId;
    await watcher.scan({ recheck: true, workspaces: new Set([workspace]) });
    assert.equal(orca.board.workspaceStatus, 'in-progress');
  });

  test('a working peer prevents a close out', async () => {
    orca.extraAgents = [{ ...orca.session, orcaSessionId: 'session-b', state: 'working' }];
    watcher.classify = () => 'closed_out';
    const workspace = orca.session.worktreeId;
    await watcher.scan({ recheck: true, workspaces: new Set([workspace]) });
    assert.equal(orca.board.workspaceStatus, 'in-progress');
  });

  test('a peer started during final verification prevents close out', async () => {
    await watcher.scan();
    finishFreshTurn();
    const history = orca.history.bind(orca);
    watcher.classify = () => {
      orca.history = async (session) => {
        const result = await history(session);
        orca.extraAgents = [{ ...orca.session, orcaSessionId: 'session-b', state: 'working' }];
        return result;
      };
      return 'closed_out';
    };
    await watcher.scan();
    assert.equal(orca.board.workspaceStatus, 'in-progress');
  });

  test('a failed done write retries using the verified decision', async () => {
    await watcher.scan();
    finishFreshTurn();
    watcher.classify = () => 'closed_out';
    orca.failWrite = true;
    assert.equal((await watcher.scan()).errors, 1);
    orca.failWrite = false;
    watcher.classify = () => assert.fail('The saved decision should be reused');
    assert.equal((await watcher.scan()).completed, 1);
    assert.equal(orca.board.workspaceStatus, 'completed');
  });

  test('a sleeping session reappearing with an old reply is seeded', async () => {
    await watcher.scan();
    Object.assign(orca.session, { orcaSessionId: 'restored-session', updatedAt: 7 });
    await watcher.scan();
    assert.deepEqual(classified, []);
  });
});

describe('latestTurn', () => {
  test('previous reply is ignored after a new user message', () => {
    const history = { state: 'done', entries: [
      { role: 'assistant', text: 'Please review the design.' },
      { role: 'user', text: 'Approved. Implement it.' },
      { kind: 'tool', name: 'exec' },
    ] };
    assert.equal(latestTurn(history), null);
  });

  test('returns final reply and its user context', () => {
    const history = { state: 'done', entries: [
      { role: 'user', text: 'Open a PR.' },
      { role: 'assistant', text: 'Opening it.', tools: ['gh'] },
      { role: 'assistant', text: 'Ready to merge.' },
    ] };
    assert.deepEqual(latestTurn(history), new Turn('Open a PR.', 'Ready to merge.'));
  });

  test('a shortened transcript accepts only its matching reply', () => {
    const history = { state: 'done', entries: [
      { role: 'assistant', text: 'Work summary.\n… (truncated)' },
    ] };
    assert.deepEqual(latestTurn(history, 'Work summary. Please approve.'),
      new Turn('', 'Work summary. Please approve.'));
    assert.deepEqual(latestTurn(history, 'An older reply.'),
      new Turn('', 'Work summary.\n… (truncated)'));
  });

  test('a done terminal can confirm the reply referenced in its closing note', () => {
    const note = 'Nothing more from me this turn. The SOP is in my last message.';
    const history = { entries: [
      { role: 'assistant', text: 'The SOP is live and the draft announcement is ready.' },
      { role: 'system', text: 'Bookkeeping' },
      { role: 'assistant', text: note },
    ] };
    const turn = latestTurn(history, note, { paneDone: true });
    assert.ok(turn.reply.includes('The SOP is live'));
    assert.ok(turn.reply.endsWith(note));
    assert.equal(latestTurn(history, 'An older preview.', { paneDone: true }), null);
  });

  test('a done terminal can use a preview when history is unavailable', () => {
    const preview = 'The check is installed and I verified the alerts.';
    assert.deepEqual(latestTurn({}, preview, { paneDone: true }), new Turn('', preview));
    assert.equal(latestTurn({ state: 'working' }, preview, { paneDone: true }), null);
    assert.equal(latestTurn({}, preview), null);
  });

  test('a pending user message blocks an older preview', () => {
    const history = { entries: [{ role: 'assistant', text: 'Ready.' },
      { role: 'user', text: 'Please check the new report.' }] };
    assert.equal(latestTurn(history, 'Ready.', { paneDone: true }), null);
  });
});

// The Instant In Progress logic moves a watcher-placed review card and queues the workspace.
describe('instant resume', () => {
  let orca;
  let state;
  let queue;
  let watcher;

  beforeEach(() => {
    orca = new OrcaFixture();
    state = {};
    queue = [];
    watcher = new ReviewWatcher({
      orca, classify: () => 'pending_merge', state, save: () => {},
      takeInstantResumes: () => queue.splice(0),
    });
  });

  async function flagForReview() {
    await watcher.scan();
    orca.session.updatedAt = state.started_at + 100;
    orca.session.lastAssistantMessage = 'PR #17 is open and green.';
    orca.turn = new Turn('Open another PR.', 'PR #17 is open and green.');
    await watcher.scan();
    assert.equal(orca.board.workspaceStatus, 'in-review');
  }

  function pluginMovesCard() {
    queue.push(orca.session.worktreeId);
    orca.board.workspaceStatus = 'in-progress';
  }

  test('same chat new turn is adopted and nothing is held', async () => {
    await flagForReview();
    Object.assign(orca.session, { state: 'working', updatedAt: orca.session.updatedAt + 1 });
    orca.turn = new Turn('Merge it.', '');
    pluginMovesCard();
    const counts = await watcher.scan();
    assert.equal(counts.instant_adopted, 1);
    assert.equal(orca.board.workspaceStatus, 'in-progress');
    assert.deepEqual(state.reviews, {});
    assert.deepEqual(state.held ?? {}, {});
    assert.deepEqual(queue, []);
  });

  test('other chat starting keeps the unanswered review and returns it', async () => {
    await flagForReview();
    const reviewed = copy(orca.session);
    orca.extraAgents = [reviewed];
    Object.assign(orca.session, { orcaSessionId: 'session-b', kind: 'chat', state: 'working', updatedAt: 5000 });
    orca.turn = new Turn('Start the next change.', '');
    pluginMovesCard();
    assert.equal((await watcher.scan()).instant_adopted, 1);
    assert.deepEqual(state.held, { [orca.session.worktreeId]: ['session-a'] });
    assert.equal(orca.board.workspaceStatus, 'in-progress');
    // The other chat finishes with routine work: the earlier review comes back.
    watcher.classify = () => 'no_action';
    Object.assign(orca.session, { state: 'done', updatedAt: 6000, lastAssistantMessage: 'Done.' });
    orca.history = async (session) => ({ state: 'done', entries: [
      { role: 'user', text: session === 'session-b' ? 'Start the next change.' : 'Open another PR.' },
      { role: 'assistant', text: session === 'session-b' ? 'Done.' : 'PR #17 is open and green.' },
    ] });
    await watcher.scan();
    assert.equal(orca.board.workspaceStatus, 'in-review');
  });

  test('working without a new turn puts the card back', async () => {
    await flagForReview();
    orca.session.state = 'working';
    orca.transcriptState = 'done';
    pluginMovesCard();
    assert.equal((await watcher.scan()).instant_reverted, 1);
    assert.equal(orca.board.workspaceStatus, 'in-review');
    assert.ok(orca.session.worktreeId in state.reviews);
  });

  test('a card moved again by hand is left alone', async () => {
    await flagForReview();
    pluginMovesCard();
    orca.board.workspaceStatus = 'completed';
    await watcher.scan();
    assert.equal(orca.board.workspaceStatus, 'completed');
    assert.deepEqual(queue, []);
  });

  test('a note for a card the watcher did not review is ignored', async () => {
    await watcher.scan();
    pluginMovesCard();
    await watcher.scan();
    assert.equal(orca.board.workspaceStatus, 'in-progress');
    assert.deepEqual(queue, []);
  });

  // Not in the Python tests: replaces "a note stays on disk when adoption fails".
  test('a failed adoption is retried on the next scan', async () => {
    await flagForReview();
    pluginMovesCard();
    const worktree = orca.worktree.bind(orca);
    orca.worktree = async () => { throw new OrcaError('orca_timeout'); };
    assert.equal((await watcher.scan()).errors >= 1, true);
    assert.deepEqual(state.instant_retry, [orca.session.worktreeId]);
    orca.worktree = worktree;
    orca.session.state = 'working';
    orca.transcriptState = 'done';
    assert.equal((await watcher.scan()).instant_reverted, 1);
    assert.equal(state.instant_retry, undefined);
  });
});

// Not in the Python tests: the JS-only pieces.
describe('port details', () => {
  test('digest matches Python json.dumps output', () => {
    // python3 -c "import json,hashlib;print(hashlib.sha256(json.dumps(('a',None,'é\n\"😀\x7f')).encode()).hexdigest())"
    assert.equal(digest('a', null, 'é\n"😀\x7f'), '2b25a6351e1326e233960b302c42ad77c8d07806ff7f2d9c6bd2188ba86d571c');
    assert.equal(pyJson(['a', null, 1000, undefined]), '["a", null, 1000, null]');
  });

  test('orca call adds the local JSON flags and raises the error code', async () => {
    const seen = [];
    const client = new Orca({ orcaPath: '/bin/orca', exec: async (file, args) => {
      seen.push([file, args]);
      return { stdout: JSON.stringify({ ok: false, error: { code: 'selector_not_found' } }), exitCode: 1 };
    } });
    await assert.rejects(client.worktree('repo::/a'), (error) => error instanceof OrcaError
      && error.message === 'selector_not_found');
    assert.deepEqual(seen, [['/bin/orca', ['worktree', 'show', '--worktree', 'id:repo::/a', '--environment', 'local', '--json']]]);
  });

  test('a missing transcript reads as empty history', async () => {
    const client = new Orca({ orcaPath: 'orca', exec: async () => ({
      stdout: JSON.stringify({ ok: false, error: { code: 'agent_no_transcript' } }), exitCode: 1 }) });
    assert.deepEqual(await client.history('s'), {});
  });

  test('decision log rotates keeping two old files', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'onr-log-'));
    try {
      const path = join(temp, 'decisions.jsonl');
      const log = new DecisionLog(path, 'm', { maxBytes: 200 });
      for (let index = 0; index < 12; index += 1) await log.write({ event: 'decision', index });
      const { readdir } = await import('node:fs/promises');
      assert.deepEqual((await readdir(temp)).sort(), ['decisions.jsonl', 'decisions.jsonl.1', 'decisions.jsonl.2']);
      const last = (await readFile(path, 'utf8')).trim().split('\n').map((line) => JSON.parse(line)).at(-1);
      assert.equal(last.index, 11);
      assert.equal(last.policy, 'completed-work-v3-public');
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });
});

describe('runScan preview', () => {
  test('remembers what it read in its own state file, so each new reply is classified and logged once', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'nr-preview-'));
    try {
      const orca = new OrcaFixture();
      let calls = 0;
      const classifier = { classify: async () => { calls += 1; return 'pending_merge'; }, modelName: 'fake' };
      const opts = { dataDir: dir, orca, classifier, apply: false, stateFile: 'preview-state.json', persist: true };
      await runScan(opts); // seeds the existing turn
      const seeded = JSON.parse(await readFile(join(dir, 'preview-state.json'), 'utf8'));
      orca.session.updatedAt = seeded.started_at + 100;
      orca.session.lastAssistantMessage = 'PR #17 is open and green.';
      orca.turn = new Turn('Open another PR.', 'PR #17 is open and green.');
      const first = await runScan(opts);
      const second = await runScan(opts);
      assert.equal(calls, 1);
      assert.equal(first.would_promote, 1);
      assert.equal(second.would_promote, undefined);
      assert.equal(orca.moves, 0);
      await assert.rejects(readFile(join(dir, 'state.json'), 'utf8'));
      const log = await readFile(join(dir, 'decisions.jsonl'), 'utf8');
      assert.match(log, /"preview": true/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
