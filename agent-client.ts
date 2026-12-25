#!/usr/bin/env bun
/**
 * Agent Client - Connects to orchestrator via WebSocket
 * Spawns interactive zsh shell for task execution
 * Streams output back to orchestrator
 */

import { WebSocket } from 'ws';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { nanoid } from 'nanoid';

const DEFAULT_ORCHESTRATOR_URL = 'ws://127.0.0.1:9999';
const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export interface DispatchedTask {
  id: string;
  title: string;
  description: string;
  type: string;
}

export interface TaskMessage {
  type: 'task_dispatch';
  task: DispatchedTask;
  sessionId: string;
}

export function getSessionDir(): string {
  const base =
    process.env.AGENT_OS_STATE_DIR || path.join(os.homedir(), '.hurleyus', 'agent-os');
  return path.join(base, 'sessions');
}

export function isSafeSessionId(sessionId: unknown): sessionId is string {
  return typeof sessionId === 'string' && SESSION_ID_RE.test(sessionId);
}

export function resolveSafeTranscriptPath(sessionDir: string, sessionId: string): string {
  if (!isSafeSessionId(sessionId)) {
    throw new Error(`Invalid sessionId: ${String(sessionId)}`);
  }
  const baseDir = path.resolve(sessionDir);
  const target = path.resolve(baseDir, `${sessionId}.log`);
  if (!target.startsWith(`${baseDir}${path.sep}`)) {
    throw new Error(`Transcript path escapes session directory: ${sessionId}`);
  }
  return target;
}

export function buildWebSocketUrl(baseUrl: string, agentName: string): string {
  const parsed = new URL(baseUrl);
  if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
    throw new Error(`Unsupported orchestrator URL protocol: ${parsed.protocol}`);
  }
  parsed.searchParams.set('agent', agentName);
  return parsed.toString();
}

/**
 * Determine zsh spawn arguments.
 * Defaults to non-interactive (`-c`) because child stdio is piped (no TTY) and
 * `buildShellCommand` sources `~/.zshrc` at most once. Set
 * `AGENT_OS_INTERACTIVE_SHELL=1` to opt into interactive (`-i -c`) mode.
 */
export function getShellSpawnArgs(
  command: string,
  env: NodeJS.ProcessEnv = process.env
): string[] {
  return env.AGENT_OS_INTERACTIVE_SHELL === '1'
    ? ['-i', '-c', command]
    : ['-c', command];
}

/**
 * Build the zsh script executed for a dispatched task.
 * Metadata (`AGENT_NAME`, `TASK_ID`, `SESSION_ID`) are read strictly from child
 * environment variables passed to `spawn()` — never interpolated into shell source.
 * Sources `~/.zshrc` at most once (skipped if already interactive or when
 * `AGENT_OS_SKIP_ZSHRC=1`).
 * Auto-commit/push is opt-in via `AGENT_OS_AUTO_COMMIT=1` and only runs on exit 0.
 * Preserves and exits with the task's actual exit status.
 */
export function buildShellCommand(description: string): string {
  return `
    if [ "\${AGENT_OS_SKIP_ZSHRC:-0}" != "1" ] && [[ ! -o interactive ]]; then
      [ -f ~/.zshrc ] && source ~/.zshrc
    fi

    # Load HurleyUS context if available
    [ -f ~/.hurleyus/GOALS ] && source ~/.hurleyus/GOALS
    [ -f ~/.hurleyus/TASKS ] && source ~/.hurleyus/TASKS

    # Execute task and capture its exact exit status
    (
      ${description}
    )
    task_status=$?

    # Opt-in auto-commit/push only when explicitly enabled and the task succeeded
    if [ "\${AGENT_OS_AUTO_COMMIT:-0}" = "1" ] && [ "$task_status" -eq 0 ] && git rev-parse --git-dir > /dev/null 2>&1; then
      echo ''
      echo 'Auto-committing changes...'
      git add -A 2>/dev/null || true
      if ! git diff --cached --quiet 2>/dev/null; then
        git commit -m "[$AGENT_NAME] $TASK_ID" 2>/dev/null || true
        git push origin HEAD 2>/dev/null || true
      fi
    fi

    exit "$task_status"
  `;
}

function startAgentClient() {
  const agentName = process.argv[2] || `agent-${nanoid(4)}`;
  const orchestratorUrl = buildWebSocketUrl(
    process.argv[3] || DEFAULT_ORCHESTRATOR_URL,
    agentName
  );
  const authToken = process.env.AGENT_OS_TOKEN;

  const sessionDir = getSessionDir();
  fs.mkdirSync(sessionDir, { recursive: true, mode: 0o700 });

  let ws: WebSocket;
  let busy = false;

  function sendMessage(type: string, payload: Record<string, unknown>) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type, ...payload }));
    }
  }

  function executeTask(task: DispatchedTask, sessionId: string) {
    if (busy) {
      sendMessage('task_failed', {
        taskId: task.id,
        sessionId,
        error: `Agent ${agentName} is already executing a task`,
      });
      return;
    }

    if (!isSafeSessionId(sessionId)) {
      console.error(`[${agentName}] Refusing unsafe sessionId`);
      sendMessage('task_failed', {
        taskId: task.id,
        sessionId: '',
        error: 'Invalid sessionId received from orchestrator',
      });
      return;
    }

    busy = true;
    const taskId = task.id;
    console.log(`[${agentName}] Executing: ${task.title}`);
    sendMessage('task_start', { taskId, sessionId });

    const transcript: string[] = [
      `Task: ${task.title}`,
      `Description: ${task.description}`,
      `Started: ${new Date().toISOString()}`,
      '',
    ];

    const shell = spawn('zsh', getShellSpawnArgs(buildShellCommand(task.description)), {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        AGENT_NAME: agentName,
        TASK_ID: taskId,
        SESSION_ID: sessionId,
      },
    });

    let stdout = '';
    let stderr = '';
    let finished = false;

    const finalize = (code: number | null, spawnError?: string) => {
      if (finished) return;
      finished = true;
      busy = false;

      transcript.push(`Completed: ${new Date().toISOString()}`);
      transcript.push(`Exit code: ${code ?? -1}`);
      if (spawnError) {
        transcript.push(`Spawn error: ${spawnError}`);
      }

      try {
        fs.mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
        const transcriptPath = resolveSafeTranscriptPath(sessionDir, sessionId);
        fs.writeFileSync(transcriptPath, transcript.join('\n'), { mode: 0o600 });
      } catch (err) {
        console.error(`[${agentName}] Failed to write transcript:`, err);
      }

      if (code === 0 && !spawnError) {
        sendMessage('task_complete', {
          taskId,
          sessionId,
          result: stdout,
        });
        console.log(`[${agentName}] Task completed successfully`);
      } else {
        const reason = spawnError
          ? `Failed to spawn zsh: ${spawnError}`
          : `Exited with code ${code}: ${stderr || stdout}`;
        sendMessage('task_failed', {
          taskId,
          sessionId,
          error: reason,
        });
        console.log(`[${agentName}] Task failed: ${reason}`);
      }
    };

    shell.on('error', (err) => {
      finalize(null, err.message);
    });

    shell.stdout.on('data', (data) => {
      const text = data.toString();
      stdout += text;
      transcript.push(text.trim());
      sendMessage('task_output', {
        output: text,
        sessionId,
      });
    });

    shell.stderr.on('data', (data) => {
      const text = data.toString();
      stderr += text;
      transcript.push(`ERROR: ${text.trim()}`);
      sendMessage('task_output', {
        output: `[ERROR] ${text}`,
        sessionId,
      });
    });

    shell.on('close', (code) => {
      finalize(code);
    });
  }

  function connect() {
    const wsOptions = authToken
      ? { headers: { Authorization: `Bearer ${authToken}` } }
      : undefined;
    ws = new WebSocket(orchestratorUrl, wsOptions);

    ws.on('open', () => {
      console.log(`[${agentName}] Connected to orchestrator`);
    });

    ws.on('message', (data) => {
      let message: Partial<TaskMessage>;
      try {
        const parsed = JSON.parse(data.toString());
        if (typeof parsed !== 'object' || parsed === null) return;
        message = parsed as Partial<TaskMessage>;
      } catch {
        console.error(`[${agentName}] Ignored malformed JSON from orchestrator`);
        return;
      }

      if (
        message.type === 'task_dispatch' &&
        message.task &&
        typeof message.task.id === 'string' &&
        typeof message.task.description === 'string' &&
        typeof message.sessionId === 'string'
      ) {
        executeTask(message.task, message.sessionId);
      }
    });

    ws.on('error', (err) => {
      console.error(`[${agentName}] WebSocket error:`, err);
    });

    ws.on('close', () => {
      console.log(`[${agentName}] Disconnected. Reconnecting in 5s...`);
      setTimeout(connect, 5000);
    });
  }

  connect();

  const pingInterval = setInterval(() => {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.ping();
    }
  }, 30000);
  pingInterval.unref?.();
}

if (import.meta.main) {
  startAgentClient();
}
