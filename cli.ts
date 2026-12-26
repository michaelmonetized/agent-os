#!/usr/bin/env bun
/**
 * Agent OS CLI - Manage tasks, agents, and orchestrator
 *
 * Usage:
 *   bun cli.ts status                  - Show current state
 *   bun cli.ts add-task <title>        - Add new task
 *   bun cli.ts run-orchestrator        - Start the orchestrator
 *   bun cli.ts spawn-agent <name>      - Spawn an agent
 *   bun cli.ts load-mission-control    - Load Phase 1 tasks
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { nanoid } from 'nanoid';

export interface CliTask {
  id: string;
  title: string;
  description: string;
  type: string;
  priority: string;
  assignee: string;
  status: string;
  deadline: string;
}

export interface CliState {
  tasks: CliTask[];
  logs: string[];
}

const STATUS_ICONS: Record<string, string> = {
  pending: '⏳',
  running: '🔄',
  completed: '✅',
  failed: '❌',
  blocked: '🚧',
};

export function getStateDir(): string {
  return process.env.AGENT_OS_STATE_DIR || path.join(os.homedir(), '.hurleyus', 'agent-os');
}

export function getStateFile(): string {
  return path.join(getStateDir(), 'state.json');
}

function ensureStateDir(): void {
  fs.mkdirSync(getStateDir(), { recursive: true, mode: 0o700 });
}

export function loadState(): CliState {
  const stateFile = getStateFile();
  if (!fs.existsSync(stateFile)) {
    return { tasks: [], logs: [] };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf-8'));
    return {
      tasks: Array.isArray(parsed?.tasks) ? parsed.tasks : [],
      logs: Array.isArray(parsed?.logs) ? parsed.logs : [],
    };
  } catch {
    return { tasks: [], logs: [] };
  }
}

export function saveState(state: CliState): void {
  ensureStateDir();
  fs.writeFileSync(getStateFile(), JSON.stringify(state, null, 2), { mode: 0o600 });
}

function getOrchestratorUrl(): string {
  const host = process.env.AGENT_OS_HOST || '127.0.0.1';
  const port = process.env.AGENT_OS_PORT || '9999';
  const formattedHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `ws://${formattedHost}:${port}`;
}

const MAX_CLI_LOGS = 500;

function appendCliLog(state: CliState, message: string): void {
  state.logs.push(`[${new Date().toISOString()}] ${message}`);
  if (state.logs.length > MAX_CLI_LOGS) {
    state.logs.splice(0, state.logs.length - MAX_CLI_LOGS);
  }
}

export function showStatus(): void {
  ensureStateDir();
  const state = loadState();

  let pending = 0;
  let running = 0;
  let completed = 0;
  let failed = 0;
  for (const t of state.tasks) {
    switch (t?.status) {
      case 'pending':
        pending += 1;
        break;
      case 'running':
        running += 1;
        break;
      case 'completed':
        completed += 1;
        break;
      case 'failed':
        failed += 1;
        break;
    }
  }

  console.log('\n📊 Agent OS Status\n');
  console.log('Tasks:');
  console.log(`  ⏳ Pending: ${pending}`);
  console.log(`  🔄 Running: ${running}`);
  console.log(`  ✅ Completed: ${completed}`);
  console.log(`  ❌ Failed: ${failed}`);

  console.log('\nRecent Tasks:');
  state.tasks.slice(-5).forEach((task) => {
    const icon = STATUS_ICONS[task?.status] ?? '❓';
    const shortId = typeof task?.id === 'string' ? task.id.slice(0, 8) : 'unknown';
    console.log(`  ${icon} ${task?.title ?? 'Untitled'} (${shortId})`);
  });

  console.log('\nRecent Logs:');
  state.logs.slice(-3).forEach((log) => {
    console.log(`  ${String(log).slice(0, 80)}`);
  });
  console.log('');
}

export function addTask(title: string): CliTask {
  ensureStateDir();
  const state = loadState();

  const task: CliTask = {
    id: nanoid(8),
    title,
    description: `Execute: ${title}`,
    type: 'code',
    priority: 'high',
    assignee: 'auto',
    status: 'pending',
    deadline: new Date(Date.now() + 3600000).toISOString(),
  };

  state.tasks.push(task);
  appendCliLog(state, `Task added: ${title}`);
  saveState(state);

  console.log(`✅ Task added: ${title} (${task.id})`);
  return task;
}

function runOrchestrator(): void {
  const url = getOrchestratorUrl();
  console.log('🚀 Starting Agent OS Orchestrator...');
  console.log(`Listening on ${url}\n`);

  const result = spawnSync(process.execPath, [path.join(import.meta.dir, 'orchestrator.ts')], {
    cwd: import.meta.dir,
    stdio: 'inherit',
  });
  if (result.error) {
    console.error('Failed to start orchestrator:', result.error.message);
    process.exit(1);
  }
  if (result.status !== null && result.status !== 0) {
    process.exit(result.status);
  }
}

function spawnAgent(name: string): void {
  const url = getOrchestratorUrl();
  console.log(`🤖 Spawning agent: ${name}`);

  const agent = spawn(process.execPath, [path.join(import.meta.dir, 'agent-client.ts'), name, url], {
    cwd: import.meta.dir,
    stdio: 'inherit',
  });

  agent.on('error', (err) => {
    console.error(`Failed to spawn agent ${name}:`, err.message);
    process.exit(1);
  });

  agent.on('exit', (code) => {
    console.log(`Agent ${name} exited with code ${code}`);
    if (code && code !== 0) {
      process.exit(code);
    }
  });
}

export function loadMissionControlTasks(): CliTask[] {
  ensureStateDir();
  const state = loadState();
  const deadline = new Date(Date.now() + 3600000).toISOString();

  const tasks: CliTask[] = [
    {
      id: 'mc-convex',
      title: 'Deploy Convex Backend',
      description: 'cd ~/Projects/hurley-mission-control && convex deploy',
      type: 'deploy',
      priority: 'critical',
      assignee: 'codex-dev',
      status: 'pending',
      deadline,
    },
    {
      id: 'mc-web',
      title: 'Build Web App',
      description: 'cd ~/Projects/hurley-mission-control/apps/web && bun run build',
      type: 'code',
      priority: 'critical',
      assignee: 'codex-dev',
      status: 'pending',
      deadline,
    },
    {
      id: 'mc-vercel',
      title: 'Deploy to Vercel',
      description: 'cd ~/Projects/hurley-mission-control && vercel deploy --prod',
      type: 'deploy',
      priority: 'critical',
      assignee: 'codex-dev',
      status: 'pending',
      deadline,
    },
    {
      id: 'mc-test',
      title: 'Smoke Test',
      description: 'echo "Testing live deployment..." && curl https://hurley-mission-control.vercel.app',
      type: 'test',
      priority: 'high',
      assignee: 'qa-auditor',
      status: 'pending',
      deadline,
    },
  ];

  state.tasks = [
    ...state.tasks.filter((t) => !(typeof t?.id === 'string' && t.id.startsWith('mc-'))),
    ...tasks,
  ];
  appendCliLog(state, 'Loaded Mission Control tasks');
  saveState(state);

  console.log('✅ Loaded Mission Control Phase 1 tasks');
  tasks.forEach((t) => console.log(`  - ${t.title}`));
  return tasks;
}

function showHelp(): void {
  console.log(`
HurleyUS Agent OS CLI

Usage:
  bun cli.ts status                  - Show current state
  bun cli.ts add-task <title>        - Add new task
  bun cli.ts run-orchestrator        - Start the orchestrator
  bun cli.ts spawn-agent <name>      - Spawn an agent
  bun cli.ts load-mission-control    - Load Phase 1 tasks
  bun cli.ts help                    - Show this help

Example workflow:
  1. bun cli.ts run-orchestrator          # Start in one terminal
  2. bun cli.ts spawn-agent codex-dev     # Start in another terminal
  3. bun cli.ts load-mission-control      # Load tasks
  4. bun cli.ts status                    # Check progress
  `);
}

if (import.meta.main) {
  const command = process.argv[2];

  switch (command) {
    case 'status':
      showStatus();
      break;
    case 'add-task': {
      const title = process.argv.slice(3).join(' ').trim() || 'Untitled Task';
      addTask(title);
      break;
    }
    case 'run-orchestrator':
      runOrchestrator();
      break;
    case 'spawn-agent':
      spawnAgent(process.argv[3] || 'agent-1');
      break;
    case 'load-mission-control':
      loadMissionControlTasks();
      if (process.argv.includes('--status')) {
        showStatus();
      }
      break;
    case 'help':
    case '--help':
    case '-h':
    default:
      showHelp();
  }
}
