#!/usr/bin/env bun
/**
 * Agent Client - Connects to orchestrator via WebSocket
 * Spawns interactive zsh shell for task execution
 * Streams output back to orchestrator
 */

import { WebSocket } from 'ws';
import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { nanoid } from 'nanoid';

const DEFAULT_ORCHESTRATOR_URL = 'ws://127.0.0.1:9999';
const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
export const DEFAULT_MAX_RESULT_BYTES = 256 * 1024; // 256 KiB (safely below 1 MiB WS maxPayload)
export const DEFAULT_MAX_OUTPUT_CHUNK_BYTES = 64 * 1024; // 64 KiB per WS task_output frame
export const DEFAULT_OUTPUT_FLUSH_MS = 16; // coalesce bursty stdout/stderr into ~60fps WS frames
const INITIAL_RECONNECT_DELAY_MS = 1000;
const MAX_RECONNECT_DELAY_MS = 30_000;

/**
 * Coalesces rapid stdout/stderr chunks into bounded WebSocket frames so chatty
 * tool calls do not flood the orchestrator with per-line WS frames and
 * synchronous transcript writes.
 */
export class OutputBatcher {
  private readonly maxChunkBytes: number;
  private readonly flushMs: number;
  private readonly onFlush: (chunk: string) => void;
  private buffer = '';
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    onFlush: (chunk: string) => void,
    maxChunkBytes: number = DEFAULT_MAX_OUTPUT_CHUNK_BYTES,
    flushMs: number = DEFAULT_OUTPUT_FLUSH_MS
  ) {
    this.onFlush = onFlush;
    this.maxChunkBytes = Math.max(1024, Math.floor(maxChunkBytes));
    this.flushMs = Math.max(0, Math.floor(flushMs));
  }

  push(text: string): void {
    if (!text) return;
    this.buffer += text;
    if (this.buffer.length >= this.maxChunkBytes) {
      this.flush();
      return;
    }
    if (this.timer === undefined) {
      this.timer = setTimeout(() => {
        this.timer = undefined;
        this.flush();
      }, this.flushMs);
      this.timer.unref?.();
    }
  }

  flush(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (!this.buffer) return;
    const payload = this.buffer;
    this.buffer = '';
    for (let offset = 0; offset < payload.length; offset += this.maxChunkBytes) {
      this.onFlush(payload.slice(offset, offset + this.maxChunkBytes));
    }
  }
}

/**
 * Keep only the trailing `maxBytes` of streamed output so chatty tasks cannot
 * grow heap memory unboundedly or exceed the orchestrator's WebSocket maxPayload.
 */
export class BoundedTailBuffer {
  private readonly maxBytes: number;
  private chunks: Buffer[] = [];
  private currentBytes = 0;
  private droppedBytes = 0;

  constructor(maxBytes: number = DEFAULT_MAX_RESULT_BYTES) {
    this.maxBytes = Math.max(1024, Math.floor(maxBytes));
  }

  append(text: string): void {
    if (!text) return;
    const buf = Buffer.from(text, 'utf8');
    if (buf.length >= this.maxBytes) {
      this.droppedBytes += this.currentBytes + (buf.length - this.maxBytes);
      this.chunks = [buf.subarray(buf.length - this.maxBytes)];
      this.currentBytes = this.maxBytes;
      return;
    }

    this.chunks.push(buf);
    this.currentBytes += buf.length;

    while (this.currentBytes > this.maxBytes && this.chunks.length > 0) {
      const overflow = this.currentBytes - this.maxBytes;
      const head = this.chunks[0]!;
      if (head.length <= overflow) {
        this.chunks.shift();
        this.currentBytes -= head.length;
        this.droppedBytes += head.length;
      } else {
        this.chunks[0] = head.subarray(overflow);
        this.currentBytes -= overflow;
        this.droppedBytes += overflow;
      }
    }
  }

  get truncated(): boolean {
    return this.droppedBytes > 0;
  }

  get byteLength(): number {
    return this.currentBytes;
  }

  toString(): string {
    const body = this.chunks.length === 0 ? '' : Buffer.concat(this.chunks).toString('utf8');
    if (this.droppedBytes > 0) {
      return `[... truncated ${this.droppedBytes} earlier bytes ...]\n${body}`;
    }
    return body;
  }
}

export function getReconnectDelayMs(attempt: number): number {
  const safeAttempt = Math.max(0, Math.min(10, Math.floor(attempt)));
  return Math.min(MAX_RECONNECT_DELAY_MS, INITIAL_RECONNECT_DELAY_MS * 2 ** safeAttempt);
}

function parseNonNegativeInt(raw: string | undefined, fallback: number): number {
  if (!raw || !/^\d+$/.test(raw)) return fallback;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) ? parsed : fallback;
}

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

  const maxResultBytes = parseNonNegativeInt(
    process.env.AGENT_OS_MAX_RESULT_BYTES,
    DEFAULT_MAX_RESULT_BYTES
  );
  const taskTimeoutMs = parseNonNegativeInt(process.env.AGENT_OS_TASK_TIMEOUT_MS, 0);
  const writeLocalTranscript = process.env.AGENT_OS_CLIENT_TRANSCRIPT === '1';

  let ws: WebSocket;
  let busy = false;
  let shuttingDown = false;
  let reconnectAttempt = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let activeShell: ChildProcess | undefined;

  function killProcessTree(child: ChildProcess | undefined) {
    if (!child || child.exitCode !== null || child.killed) return;
    try {
      if (typeof child.pid === 'number' && child.pid > 0) {
        process.kill(-child.pid, 'SIGTERM');
        return;
      }
    } catch {
      // fall back to direct child kill
    }
    try {
      child.kill('SIGTERM');
    } catch {
      // ignore if already exited
    }
  }

  function sendMessage(type: string, payload: Record<string, unknown>): boolean {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type, ...payload }));
      return true;
    }
    return false;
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

    let transcriptFd: number | undefined;
    const appendLocalTranscript = (line: string) => {
      if (transcriptFd === undefined) return;
      try {
        fs.writeSync(transcriptFd, `${line}\n`);
      } catch {
        // ignore secondary local transcript write error
      }
    };

    if (writeLocalTranscript) {
      try {
        fs.mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
        const transcriptPath = resolveSafeTranscriptPath(sessionDir, sessionId);
        transcriptFd = fs.openSync(transcriptPath, 'w', 0o600);
        appendLocalTranscript(`Task: ${task.title}`);
        appendLocalTranscript(`Description: ${task.description}`);
        appendLocalTranscript(`Started: ${new Date().toISOString()}`);
        appendLocalTranscript('');
      } catch (err) {
        console.error(`[${agentName}] Failed to open local transcript:`, err);
      }
    }

    const shell = spawn('zsh', getShellSpawnArgs(buildShellCommand(task.description)), {
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
      env: {
        ...process.env,
        AGENT_NAME: agentName,
        TASK_ID: taskId,
        SESSION_ID: sessionId,
      },
    });
    activeShell = shell;

    const stdoutTail = new BoundedTailBuffer(maxResultBytes);
    const stderrTail = new BoundedTailBuffer(maxResultBytes);
    const outputBatcher = new OutputBatcher((chunk) => {
      sendMessage('task_output', { output: chunk, sessionId });
    });
    let finished = false;
    let timedOut = false;

    const timeoutTimer =
      taskTimeoutMs > 0
        ? setTimeout(() => {
            if (finished) return;
            timedOut = true;
            killProcessTree(shell);
          }, taskTimeoutMs)
        : undefined;
    timeoutTimer?.unref?.();

    const finalize = (code: number | null, spawnError?: string) => {
      if (finished) return;
      finished = true;
      busy = false;
      outputBatcher.flush();
      if (activeShell === shell) {
        activeShell = undefined;
      }
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
      }

      if (transcriptFd !== undefined) {
        appendLocalTranscript(`Completed: ${new Date().toISOString()}`);
        appendLocalTranscript(`Exit code: ${code ?? -1}`);
        if (spawnError) {
          appendLocalTranscript(`Spawn error: ${spawnError}`);
        }
        try {
          fs.closeSync(transcriptFd);
        } catch {
          // ignore close errors
        }
        transcriptFd = undefined;
      }

      if (code === 0 && !spawnError && !timedOut) {
        sendMessage('task_complete', {
          taskId,
          sessionId,
          result: stdoutTail.toString(),
        });
        console.log(`[${agentName}] Task completed successfully`);
      } else {
        const reason = timedOut
          ? `Task timed out after ${taskTimeoutMs}ms`
          : spawnError
            ? `Failed to spawn zsh: ${spawnError}`
            : `Exited with code ${code}: ${stderrTail.toString() || stdoutTail.toString()}`;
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
      stdoutTail.append(text);
      appendLocalTranscript(text.trimEnd());
      outputBatcher.push(text);
    });

    shell.stderr.on('data', (data) => {
      const text = data.toString();
      stderrTail.append(text);
      appendLocalTranscript(`ERROR: ${text.trimEnd()}`);
      outputBatcher.push(`[ERROR] ${text}`);
    });

    shell.on('close', (code) => {
      finalize(code);
    });
  }

  function scheduleReconnect() {
    if (shuttingDown || reconnectTimer) return;
    const delay = getReconnectDelayMs(reconnectAttempt);
    reconnectAttempt += 1;
    console.log(`[${agentName}] Disconnected. Reconnecting in ${(delay / 1000).toFixed(1)}s...`);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      if (!shuttingDown) {
        connect();
      }
    }, delay);
  }

  function connect() {
    if (shuttingDown) return;
    const wsOptions = authToken
      ? { headers: { Authorization: `Bearer ${authToken}` } }
      : undefined;
    ws = new WebSocket(orchestratorUrl, wsOptions);

    ws.on('open', () => {
      reconnectAttempt = 0;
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
      scheduleReconnect();
    });
  }

  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
    }
    killProcessTree(activeShell);
    try {
      ws?.close();
    } catch {
      // ignore close errors
    }
    process.exit(0);
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);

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
