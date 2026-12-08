// Client for the `orca` command-line tool: board reads/writes and agent transcripts.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const BUNDLED_ORCA = '/Applications/Orca.app/Contents/Resources/bin/orca';
const TIMEOUT_MS = 12_000;

export class OrcaError extends Error {
  constructor(message) {
    super(message);
    this.name = 'OrcaError';
  }
}

// The CLI inside Orca.app: the app running this worker first, then the usual install folders,
// then whatever `orca` is on PATH.
export function defaultOrcaPath({ execPath = process.execPath, exists = existsSync } = {}) {
  const app = /^(.*?\.app)\/Contents\//.exec(execPath || '');
  const candidates = [
    app && join(app[1], 'Contents/Resources/bin/orca'),
    BUNDLED_ORCA,
    join(homedir(), 'Applications/Orca.app/Contents/Resources/bin/orca'),
  ].filter(Boolean);
  return candidates.find((path) => exists(path)) || 'orca';
}

export function selector(workspace) {
  return workspace.startsWith('folder:') ? workspace : `id:${workspace}`;
}

// Runs the CLI and resolves {stdout, exitCode} whatever the exit code, as
// subprocess.run did. A missing executable rejects (OSError in the Python
// original); a timeout rejects with an OrcaError.
export function execOrca(file, args, { timeout = TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8' }, (error, stdout) => {
      if (error) {
        if (error.killed || error.signal) {
          reject(new OrcaError('orca_timeout'));
          return;
        }
        if (typeof error.code !== 'number') {
          reject(error);
          return;
        }
      }
      resolve({ stdout: stdout || '', exitCode: error ? error.code : 0 });
    });
  });
}

export class Orca {
  constructor({ orcaPath = defaultOrcaPath(), exec = execOrca, timeout = TIMEOUT_MS } = {}) {
    this.orcaPath = orcaPath;
    this.exec = exec;
    this.timeout = timeout;
  }

  async call(...args) {
    const { stdout, exitCode } = await this.exec(this.orcaPath, [...args, '--environment', 'local', '--json'],
      { timeout: this.timeout });
    if (!stdout) throw new OrcaError(`Orca returned no JSON (exit ${exitCode})`);
    const payload = JSON.parse(stdout);
    if (exitCode || !payload?.ok) {
      throw new OrcaError(payload?.error?.code ?? 'orca_command_failed');
    }
    return payload.result;
  }

  selector(workspace) {
    return selector(workspace);
  }

  async agents(workspace = null) {
    const result = await this.call('agent', 'list');
    if (result.truncated) throw new OrcaError('Orca returned an incomplete list of agents');
    const agents = result.agents;
    if (workspace === null || workspace === undefined) return agents;
    return agents.filter((agent) => agent.worktreeId === workspace);
  }

  async worktree(workspace) {
    const result = (await this.call('worktree', 'show', '--worktree', selector(workspace))).worktree;
    if (workspace.startsWith('folder:') && (result.workspaceStatus === undefined || result.workspaceStatus === null)) {
      return { ...result, workspaceStatus: 'in-progress' };
    }
    return result;
  }

  async history(session) {
    try {
      return await this.call('agent', 'read', session, '--limit', '100');
    } catch (error) {
      if (error instanceof OrcaError && error.message === 'agent_no_transcript') return {};
      throw error;
    }
  }

  async setStatus(workspace, status) {
    const result = await this.call('worktree', 'set', '--worktree', selector(workspace),
      '--workspace-status', status);
    if (result?.worktree?.workspaceStatus !== status) {
      if ((await this.worktree(workspace)).workspaceStatus !== status) {
        throw new OrcaError('Orca did not confirm the board update');
      }
    }
  }
}
