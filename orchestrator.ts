#!/usr/bin/env bun
/**
 * HurleyUS Agent OS - Live Interactive Orchestrator
 *
 * - WebSocket server (agents connect here)
 * - Ink terminal UI (task queue, agent status, live logs)
 * - Full session transcripts + state persistence
 * - Optional OpenClaw integration (configured via OPENCLAW_GATEWAY, default ws://127.0.0.1:18789)
 */

import React, { useState, useEffect } from 'react';
import { render, Box, Text } from 'ink';
import { WebSocket, WebSocketServer } from 'ws';
import { nanoid } from 'nanoid';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

// Types
export interface Task {
  id: string;
  type: 'code' | 'design' | 'architecture' | 'test' | 'deploy' | 'docs';
  title: string;
  description: string;
  deadline: Date | string;
  priority: 'critical' | 'high' | 'medium' | 'low';
  assignee: string;
  status: 'pending' | 'running' | 'completed' | 'failed' | 'blocked';
  result?: string;
  error?: string;
  startedAt?: Date | string;
  completedAt?: Date | string;
}

export interface Agent {
  id: string;
  name: string;
  ws?: WebSocket;
  busy: boolean;
  currentTask?: string;
  currentSessionId?: string;
  lastSeen: Date;
}

export interface AgentSession {
  id: string;
  agentName: string;
  taskId: string;
  startedAt: Date;
  endedAt?: Date;
  transcript: string[];
  transcriptBytes: number;
  transcriptFd?: number;
  status: 'running' | 'completed' | 'failed';
}

export interface ServerStartOptions {
  host?: string;
  port?: number;
  token?: string;
  maxPayload?: number;
}

export interface OrchestratorServerHandle {
  wss: WebSocketServer;
  host: string;
  port: number;
  close: () => Promise<void>;
}

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 9999;
const DEFAULT_MAX_PAYLOAD = 1024 * 1024; // 1 MiB
export const MAX_IN_MEMORY_TRANSCRIPT_LINES = 200;
export const MAX_IN_MEMORY_TRANSCRIPT_BYTES = 64 * 1024; // 64 KiB in-RAM tail per active session
export const MAX_TASK_DETAIL_BYTES = 256 * 1024; // 256 KiB cap for persisted task result/error
const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const AGENT_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

let taskQueue: Task[] = [];
let agents: Map<string, Agent> = new Map();
let activeSessions: Map<string, AgentSession> = new Map();
let logs: string[] = [];

export function getStatePaths() {
  const stateDir =
    process.env.AGENT_OS_STATE_DIR || path.join(os.homedir(), '.hurleyus', 'agent-os');
  return {
    stateDir,
    sessionsDir: path.join(stateDir, 'sessions'),
    stateFile: path.join(stateDir, 'state.json'),
  };
}

function ensureStateDirs(): ReturnType<typeof getStatePaths> {
  const paths = getStatePaths();
  fs.mkdirSync(paths.stateDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(paths.sessionsDir, { recursive: true, mode: 0o700 });
  return paths;
}

export function isSafeSessionId(sessionId: unknown): sessionId is string {
  return typeof sessionId === 'string' && SESSION_ID_RE.test(sessionId);
}

export function resolveSafeSessionPath(sessionsDir: string, sessionId: string): string {
  if (!isSafeSessionId(sessionId)) {
    throw new Error(`Invalid sessionId: ${String(sessionId)}`);
  }
  const baseDir = path.resolve(sessionsDir);
  const target = path.resolve(baseDir, `${sessionId}.log`);
  if (!target.startsWith(`${baseDir}${path.sep}`)) {
    throw new Error(`Session path escapes sessions directory: ${sessionId}`);
  }
  return target;
}

export function sanitizeAgentName(raw: string | null | undefined, fallbackId: string): string {
  if (typeof raw === 'string' && AGENT_NAME_RE.test(raw)) {
    return raw;
  }
  return `agent-${fallbackId.slice(0, 4)}`;
}

export function parsePort(raw: string | undefined, fallback: number = DEFAULT_PORT): number {
  if (raw === undefined || raw === '') {
    return fallback;
  }
  if (!/^\d+$/.test(raw)) {
    throw new Error(`Invalid AGENT_OS_PORT: ${raw}`);
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
    throw new Error(`AGENT_OS_PORT out of range (0-65535): ${raw}`);
  }
  return parsed;
}

export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.trim().toLowerCase());
}

export function tokensMatch(expected: string, actual: string): boolean {
  const expectedDigest = crypto.createHash('sha256').update(expected, 'utf8').digest();
  const actualDigest = crypto.createHash('sha256').update(actual, 'utf8').digest();
  return crypto.timingSafeEqual(expectedDigest, actualDigest);
}

function closeSessionFd(session: AgentSession): void {
  if (session.transcriptFd === undefined) {
    return;
  }
  try {
    fs.closeSync(session.transcriptFd);
  } catch {
    // ignore close errors
  }
  session.transcriptFd = undefined;
}

export function truncateTaskDetail(detail: string, maxBytes: number = MAX_TASK_DETAIL_BYTES): string {
  const buf = Buffer.from(detail, 'utf8');
  if (buf.length <= maxBytes) {
    return detail;
  }
  const dropped = buf.length - maxBytes;
  return `[... truncated ${dropped} earlier bytes ...]\n${buf.subarray(buf.length - maxBytes).toString('utf8')}`;
}

export function resetOrchestratorState(): void {
  for (const session of activeSessions.values()) {
    closeSessionFd(session);
  }
  taskQueue = [];
  agents = new Map();
  activeSessions = new Map();
  logs = [];
}

export function getOrchestratorSnapshot() {
  return {
    tasks: taskQueue,
    agents,
    activeSessions,
    logs,
  };
}

// Load state on startup
export function loadState(): void {
  const { stateFile } = ensureStateDirs();
  if (!fs.existsSync(stateFile)) {
    return;
  }
  try {
    const data = JSON.parse(fs.readFileSync(stateFile, 'utf-8'));
    taskQueue = Array.isArray(data?.tasks) ? data.tasks : [];
    logs = Array.isArray(data?.logs) ? data.logs : [];
  } catch (err) {
    addLog(`Failed to parse state file; starting with empty queue (${err instanceof Error ? err.message : String(err)})`);
    taskQueue = [];
    logs = [];
  }
}

// Save state
export function saveState(): void {
  const { stateFile } = ensureStateDirs();
  fs.writeFileSync(
    stateFile,
    JSON.stringify(
      {
        tasks: taskQueue,
        logs,
        timestamp: new Date().toISOString(),
      },
      null,
      2
    ),
    { mode: 0o600 }
  );
}

// Add log entry
export function addLog(message: string): void {
  const timestamp = new Date().toISOString();
  const entry = `[${timestamp}] ${message}`;
  logs.push(entry);
  if (logs.length > 500) {
    logs.splice(0, logs.length - 500);
  }
  console.error(entry);
}

// Session transcript (streamed directly to disk with bounded in-RAM tail)
function appendTranscriptLine(session: AgentSession, line: string): void {
  if (session.transcriptFd !== undefined) {
    try {
      fs.writeSync(session.transcriptFd, `${line}\n`);
    } catch (err) {
      addLog(
        `Failed to append session transcript ${session.id}: ${err instanceof Error ? err.message : String(err)}`
      );
      closeSessionFd(session);
    }
  }

  const lineBytes = Buffer.byteLength(line, 'utf8');
  if (lineBytes > MAX_IN_MEMORY_TRANSCRIPT_BYTES) {
    const tail = Buffer.from(line, 'utf8')
      .subarray(lineBytes - MAX_IN_MEMORY_TRANSCRIPT_BYTES)
      .toString('utf8');
    session.transcript = [tail];
    session.transcriptBytes = Buffer.byteLength(tail, 'utf8');
    return;
  }

  session.transcript.push(line);
  session.transcriptBytes += lineBytes;
  while (
    session.transcript.length > MAX_IN_MEMORY_TRANSCRIPT_LINES ||
    session.transcriptBytes > MAX_IN_MEMORY_TRANSCRIPT_BYTES
  ) {
    const removed = session.transcript.shift();
    if (removed === undefined) break;
    session.transcriptBytes -= Buffer.byteLength(removed, 'utf8');
  }
}

function logToSession(sessionId: string, message: string): void {
  const session = activeSessions.get(sessionId);
  if (session) {
    appendTranscriptLine(session, `[${new Date().toISOString()}] ${message}`);
  }
}

function flushAndCloseSession(sessionId: string, status: 'completed' | 'failed'): void {
  const session = activeSessions.get(sessionId);
  if (!session) {
    return;
  }
  session.status = status;
  session.endedAt = new Date();
  activeSessions.delete(sessionId);

  if (session.transcriptFd !== undefined) {
    closeSessionFd(session);
    return;
  }

  try {
    const { sessionsDir } = ensureStateDirs();
    const transcriptPath = resolveSafeSessionPath(sessionsDir, session.id);
    fs.writeFileSync(transcriptPath, session.transcript.join('\n'), { mode: 0o600 });
  } catch (err) {
    addLog(`Failed to save session transcript ${sessionId}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// Task queue management
export function addTask(task: Omit<Task, 'id' | 'status'>): string {
  const id = nanoid();
  taskQueue.push({
    ...task,
    id,
    status: 'pending',
  });
  addLog(`Task added: ${task.title} (${id.slice(0, 8)})`);
  saveState();
  return id;
}

export function getNextTask(): Task | undefined {
  return taskQueue.find((t) => t.status === 'pending');
}

export function updateTaskStatus(taskId: string, status: Task['status'], detail?: string): void {
  const task = taskQueue.find((t) => t.id === taskId);
  if (task) {
    task.status = status;
    if (status === 'failed' && detail !== undefined) {
      task.error = truncateTaskDetail(detail);
    } else if (detail !== undefined) {
      task.result = truncateTaskDetail(detail);
    }
    if (status === 'running') task.startedAt = new Date();
    if (status === 'completed' || status === 'failed') task.completedAt = new Date();
  }
  saveState();
}

// Ink UI Components (pure React.createElement so orchestrator.ts stays valid .ts)
const TaskQueueView: React.FC<{ tasks: Task[] }> = ({ tasks }) => {
  const pending = tasks.filter((t) => t.status === 'pending').length;
  const running = tasks.filter((t) => t.status === 'running').length;
  const completed = tasks.filter((t) => t.status === 'completed').length;
  const failed = tasks.filter((t) => t.status === 'failed').length;
  const active = tasks.filter((t) => t.status === 'pending' || t.status === 'running').slice(0, 3);

  return React.createElement(
    Box,
    { flexDirection: 'column', marginBottom: 1 },
    React.createElement(Text, { color: 'cyan' }, '📋 Task Queue'),
    React.createElement(
      Text,
      null,
      `  ⏳ Pending: ${pending} | 🔄 Running: ${running} | ✅ Completed: ${completed} | ❌ Failed: ${failed}`
    ),
    ...active.map((task) =>
      React.createElement(
        Text,
        { key: task.id, color: task.status === 'running' ? 'yellow' : 'gray' },
        `${task.status === 'running' ? '▶ ' : '  '}${task.title.slice(0, 40)}`
      )
    )
  );
};

const AgentPoolView: React.FC<{ agents: Map<string, Agent> }> = ({ agents: pool }) => {
  return React.createElement(
    Box,
    { flexDirection: 'column', marginBottom: 1 },
    React.createElement(Text, { color: 'magenta' }, '👥 Agent Pool'),
    ...Array.from(pool.values()).map((agent) =>
      React.createElement(
        Text,
        { key: agent.id, color: agent.busy ? 'green' : 'gray' },
        `${agent.busy ? '● ' : '○ '}${agent.name}${agent.currentTask ? ` (${agent.currentTask.slice(0, 20)})` : ''}`
      )
    )
  );
};

const LogViewerView: React.FC<{ logs: string[] }> = ({ logs: entries }) => {
  const recentLogs = entries.slice(-5);
  return React.createElement(
    Box,
    { flexDirection: 'column', marginBottom: 1 },
    React.createElement(Text, { color: 'white' }, '📜 Recent Logs'),
    ...recentLogs.map((log, i) =>
      React.createElement(Text, { key: i, color: 'gray' }, log.slice(0, 80))
    )
  );
};

export const OrchestratorUI: React.FC<{ host: string; port: number; openclawWs: string }> = ({
  host,
  port,
  openclawWs,
}) => {
  const [state, setState] = useState({ taskQueue, agents, logs });

  useEffect(() => {
    const interval = setInterval(() => {
      setState({ taskQueue: [...taskQueue], agents: new Map(agents), logs: [...logs] });
    }, 500);
    return () => clearInterval(interval);
  }, []);

  return React.createElement(
    Box,
    { flexDirection: 'column', padding: 1 },
    React.createElement(Text, { color: 'blue', bold: true }, '🚀 HurleyUS Agent OS'),
    React.createElement(
      Box,
      { marginBottom: 1 },
      React.createElement(Text, { color: 'gray' }, `ws://${host}:${port} | OpenClaw: ${openclawWs}`)
    ),
    React.createElement(TaskQueueView, { tasks: state.taskQueue }),
    React.createElement(AgentPoolView, { agents: state.agents }),
    React.createElement(LogViewerView, { logs: state.logs }),
    React.createElement(Text, { color: 'green' }, 'Ready to execute. Awaiting task assignments.')
  );
};

// Dispatch task to agent
export function dispatchTask(agentId: string, task: Task): boolean {
  const agent = agents.get(agentId);
  if (!agent || agent.busy || !agent.ws || agent.ws.readyState !== WebSocket.OPEN) {
    return false;
  }

  const sessionId = nanoid();
  let transcriptFd: number | undefined;
  try {
    const { sessionsDir } = ensureStateDirs();
    const transcriptPath = resolveSafeSessionPath(sessionsDir, sessionId);
    transcriptFd = fs.openSync(transcriptPath, 'w', 0o600);
  } catch (err) {
    addLog(
      `Failed to open session transcript ${sessionId}: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  const session: AgentSession = {
    id: sessionId,
    agentName: agent.name,
    taskId: task.id,
    startedAt: new Date(),
    transcript: [],
    transcriptBytes: 0,
    transcriptFd,
    status: 'running',
  };
  appendTranscriptLine(session, `Task: ${task.title}`);
  appendTranscriptLine(session, `Description: ${task.description}`);
  appendTranscriptLine(session, '');

  agent.busy = true;
  agent.currentTask = task.id;
  agent.currentSessionId = sessionId;
  activeSessions.set(sessionId, session);
  updateTaskStatus(task.id, 'running');

  try {
    agent.ws.send(
      JSON.stringify({
        type: 'task_dispatch',
        task,
        sessionId,
      })
    );
    return true;
  } catch (err) {
    // Roll back state cleanly if ws.send fails
    agent.busy = false;
    agent.currentTask = undefined;
    agent.currentSessionId = undefined;
    activeSessions.delete(sessionId);
    closeSessionFd(session);
    task.status = 'pending';
    task.startedAt = undefined;
    saveState();
    addLog(`Failed to dispatch task ${task.id.slice(0, 8)} to ${agent.name}: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

// WebSocket Server
export function startWebSocketServer(options: ServerStartOptions = {}): OrchestratorServerHandle {
  const host = options.host ?? process.env.AGENT_OS_HOST ?? DEFAULT_HOST;
  const port = options.port ?? parsePort(process.env.AGENT_OS_PORT, DEFAULT_PORT);
  const token = options.token ?? process.env.AGENT_OS_TOKEN;
  const maxPayload = options.maxPayload ?? DEFAULT_MAX_PAYLOAD;

  if (!isLoopbackHost(host) && !token) {
    throw new Error(
      `Refusing to bind non-loopback host "${host}" without AGENT_OS_TOKEN configured`
    );
  }

  ensureStateDirs();

  const wss = new WebSocketServer({ host, port, maxPayload });

  wss.on('connection', (ws, req) => {
    // CSWSH mitigation: reject browser-originated WebSocket upgrades
    if (req.headers.origin !== undefined) {
      addLog(`Rejected WebSocket connection with Origin header: ${String(req.headers.origin)}`);
      ws.close(1008, 'Browser Origin connections are not permitted');
      return;
    }

    // Optional Bearer token check (mandatory for non-loopback binds)
    if (token) {
      const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
      const prefix = 'Bearer ';
      const provided = authHeader.startsWith(prefix) ? authHeader.slice(prefix.length) : '';
      if (!provided || !tokensMatch(token, provided)) {
        addLog('Rejected unauthorized WebSocket connection');
        ws.close(1008, 'Unauthorized');
        return;
      }
    }

    const agentId = nanoid();
    let parsedAgentParam: string | null = null;
    try {
      const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
      parsedAgentParam = parsedUrl.searchParams.get('agent');
    } catch {
      parsedAgentParam = null;
    }
    const agentName = sanitizeAgentName(parsedAgentParam, agentId);

    const agent: Agent = {
      id: agentId,
      name: agentName,
      ws,
      busy: false,
      lastSeen: new Date(),
    };

    agents.set(agentId, agent);
    addLog(`Agent connected: ${agentName} (${agentId.slice(0, 8)})`);

    ws.on('message', (data) => {
      agent.lastSeen = new Date();
      let message: Record<string, unknown>;
      try {
        const parsed = JSON.parse(data.toString());
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
          addLog(`Ignored non-object message from ${agentName}`);
          return;
        }
        message = parsed as Record<string, unknown>;
      } catch {
        addLog(`Ignored malformed JSON message from ${agentName}`);
        return;
      }

      switch (message.type) {
        case 'task_start': {
          if (typeof message.taskId !== 'string' || !message.taskId) {
            return;
          }
          agent.busy = true;
          agent.currentTask = message.taskId;
          updateTaskStatus(message.taskId, 'running');
          addLog(`Agent ${agentName} started task ${message.taskId.slice(0, 8)}`);
          break;
        }

        case 'task_output': {
          if (
            isSafeSessionId(message.sessionId) &&
            typeof message.output === 'string'
          ) {
            logToSession(message.sessionId, message.output);
          }
          break;
        }

        case 'task_complete': {
          if (typeof message.taskId !== 'string' || !message.taskId) {
            return;
          }
          const resultText = typeof message.result === 'string' ? message.result : '';
          agent.busy = false;
          agent.currentTask = undefined;
          const sid = isSafeSessionId(message.sessionId)
            ? message.sessionId
            : agent.currentSessionId;
          agent.currentSessionId = undefined;

          updateTaskStatus(message.taskId, 'completed', resultText);
          addLog(`Agent ${agentName} completed task ${message.taskId.slice(0, 8)}`);

          if (sid) {
            flushAndCloseSession(sid, 'completed');
          }

          const nextTask = getNextTask();
          if (nextTask) {
            dispatchTask(agentId, nextTask);
          }
          break;
        }

        case 'task_failed': {
          if (typeof message.taskId !== 'string' || !message.taskId) {
            return;
          }
          const errorText = typeof message.error === 'string' ? message.error : 'Unknown error';
          agent.busy = false;
          agent.currentTask = undefined;
          const sid = isSafeSessionId(message.sessionId)
            ? message.sessionId
            : agent.currentSessionId;
          agent.currentSessionId = undefined;

          updateTaskStatus(message.taskId, 'failed', errorText);
          addLog(`❌ Agent ${agentName} failed: ${errorText}`);

          if (sid) {
            flushAndCloseSession(sid, 'failed');
          }

          const nextTask = getNextTask();
          if (nextTask) {
            dispatchTask(agentId, nextTask);
          }
          break;
        }
      }
    });

    ws.on('error', (err) => {
      addLog(`WebSocket error from ${agentName}: ${err.message}`);
    });

    ws.on('close', () => {
      if (agent.currentTask) {
        updateTaskStatus(
          agent.currentTask,
          'failed',
          `Agent ${agentName} disconnected before task completion`
        );
      }
      if (agent.currentSessionId) {
        flushAndCloseSession(agent.currentSessionId, 'failed');
      }
      agents.delete(agentId);
      addLog(`Agent disconnected: ${agentName}`);
    });

    const nextTask = getNextTask();
    if (nextTask) {
      dispatchTask(agentId, nextTask);
    }
  });

  const addr = wss.address();
  const boundPort = typeof addr === 'object' && addr !== null ? addr.port : port;
  addLog(`WebSocket server listening on ws://${host}:${boundPort}`);

  const close = () =>
    new Promise<void>((resolve) => {
      for (const session of activeSessions.values()) {
        closeSessionFd(session);
      }
      for (const agent of agents.values()) {
        try {
          agent.ws?.terminate();
        } catch {
          // ignore close errors
        }
      }
      wss.close(() => resolve());
    });

  return { wss, host, port: boundPort, close };
}

if (import.meta.main) {
  const openclawWs = process.env.OPENCLAW_GATEWAY || 'ws://127.0.0.1:18789';
  loadState();
  const handle = startWebSocketServer();

  render(
    React.createElement(OrchestratorUI, {
      host: handle.host,
      port: handle.port,
      openclawWs,
    })
  );

  addLog('Agent OS ready. Awaiting agent connections and task assignments.');

  process.on('SIGINT', async () => {
    saveState();
    addLog('Agent OS shutting down gracefully.');
    await handle.close();
    process.exit(0);
  });
}
