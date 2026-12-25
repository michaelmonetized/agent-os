/**
 * HurleyUS Agent OS — Autonomous task orchestration for tight deadlines
 *
 * Design:
 * - Task queue (pull-based, not cron)
 * - Agent pools (parallel execution)
 * - Deadline tracking (fail fast)
 * - Real-time reporting
 * - Multi-provider support
 */

import Anthropic from "@anthropic-ai/sdk";
import { nanoid } from "nanoid";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/**
 * Load key=value pairs from a .env file without clobbering already-set
 * environment variables. Strips matching surrounding single or double quotes.
 */
export function loadEnv(envFile: string = path.join(import.meta.dir, ".env")): void {
  if (!fs.existsSync(envFile)) {
    return;
  }
  const envContent = fs.readFileSync(envFile, "utf-8");
  for (const line of envContent.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }
    const eqIndex = trimmed.indexOf("=");
    if (eqIndex <= 0) {
      continue;
    }
    const key = trimmed.slice(0, eqIndex).trim();
    let value = trimmed.slice(eqIndex + 1).trim();
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }
    if (key && process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

// Types
export interface Task {
  id: string;
  type: "code" | "design" | "architecture" | "test" | "deploy" | "docs";
  title: string;
  description: string;
  deadline: Date;
  priority: "critical" | "high" | "medium" | "low";
  assignee: string;
  dependencies: string[];
  status: "pending" | "running" | "completed" | "failed" | "blocked";
  result?: string;
  error?: string;
  startedAt?: Date;
  completedAt?: Date;
}

export interface Agent {
  id: string;
  name: string;
  persona: string;
  types: Task["type"][];
  model: string;
  busy: boolean;
  currentTask?: string;
}

export interface ProjectState {
  name: string;
  deadline: Date;
  tasks: Task[];
  agents: Agent[];
  progress: number;
  updatedAt: Date;
}

function createDefaultAgents(): Agent[] {
  return [
    {
      id: "codex-dev",
      name: "Codex Dev",
      persona: "Full-stack TypeScript engineer. Pragmatic. Hates meetings. Ships fast.",
      types: ["code", "deploy"],
      model: "claude-opus-4-6",
      busy: false,
    },
    {
      id: "sr-designer",
      name: "SR Designer",
      persona: "Pixel-perfect. Frontend-first. Motion junkie.",
      types: ["design", "code"],
      model: "claude-opus-4-6",
      busy: false,
    },
    {
      id: "sr-architect",
      name: "SR Architect",
      persona: "Systems thinker. Reviews before code. Opinionated.",
      types: ["architecture", "code"],
      model: "claude-opus-4-6",
      busy: false,
    },
    {
      id: "qa-auditor",
      name: "QA Auditor",
      persona: "Paranoid tester. Catches edge cases.",
      types: ["test"],
      model: "claude-opus-4-6",
      busy: false,
    },
  ];
}

function createInitialState(): ProjectState {
  return {
    name: "Mission Control",
    deadline: new Date("2026-03-19T22:00:00-04:00"),
    tasks: [],
    agents: createDefaultAgents(),
    progress: 0,
    updatedAt: new Date(),
  };
}

// Global State
let projectState: ProjectState = createInitialState();

export function getProjectState(): ProjectState {
  return projectState;
}

export function resetProjectState(): void {
  projectState = createInitialState();
}

export function getCoreStateFile(): string {
  if (process.env.AGENT_OS_STATE_DIR) {
    return path.join(process.env.AGENT_OS_STATE_DIR, "agent-os-state.json");
  }
  return path.join(os.homedir(), ".hurleyus", "agent-os-state.json");
}

let cachedAnthropic: { apiKey: string; client: Anthropic } | undefined;

function createAnthropicClient(): Anthropic {
  if (!process.env.ANTHROPIC_API_KEY) {
    loadEnv();
  }
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    throw new Error("ANTHROPIC_API_KEY not set. Export it or configure a local .env file.");
  }
  if (cachedAnthropic && cachedAnthropic.apiKey === apiKey) {
    return cachedAnthropic.client;
  }
  const client = new Anthropic({ apiKey });
  cachedAnthropic = { apiKey, client };
  return client;
}

export function extractTextBlocks(content: unknown): string {
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .filter(
      (block): block is { type: "text"; text: string } =>
        typeof block === "object" &&
        block !== null &&
        (block as { type?: unknown }).type === "text" &&
        typeof (block as { text?: unknown }).text === "string"
    )
    .map((block) => block.text)
    .join("\n");
}

// Core Functions
export async function executeTask(
  task: Task,
  agent: Agent,
  client?: Pick<Anthropic, "messages">
): Promise<void> {
  console.log(`\n🚀 Agent ${agent.name} starting: ${task.title}`);

  const agentObj = projectState.agents.find((a) => a.id === agent.id);
  if (agentObj) {
    agentObj.busy = true;
    agentObj.currentTask = task.id;
  }

  task.status = "running";
  task.startedAt = new Date();

  const prompt = `You are ${agent.name}. ${agent.persona}

Task: ${task.title}
Description: ${task.description}
Deadline: ${task.deadline.toISOString()}

Deliver concrete results. No fluff. Output must be actionable code, design, or analysis.`;

  try {
    const anthropic = client ?? createAnthropicClient();
    const message = await anthropic.messages.create({
      model: agent.model,
      max_tokens: 4096,
      messages: [
        {
          role: "user",
          content: prompt,
        },
      ],
    });

    task.result = extractTextBlocks(message.content);
    task.status = "completed";
    task.completedAt = new Date();

    console.log(`✅ ${agent.name} completed: ${task.title}`);
  } catch (error) {
    task.status = "failed";
    task.error = error instanceof Error ? error.message : String(error);
    task.completedAt = new Date();

    console.error(`❌ ${agent.name} failed: ${task.title}`);
    console.error(error);
  } finally {
    if (agentObj) {
      agentObj.busy = false;
      agentObj.currentTask = undefined;
    }
  }

  saveState();
}

export function getNextTask(): Task | undefined {
  const completedIds = new Set<string>();
  for (const t of projectState.tasks) {
    if (t.status === "completed") {
      completedIds.add(t.id);
    }
  }

  let best: Task | undefined;
  let bestDeadline = Infinity;
  let bestCritical = false;

  for (const t of projectState.tasks) {
    if (t.status !== "pending") continue;
    if (t.dependencies.length > 0) {
      let depsReady = true;
      for (const dep of t.dependencies) {
        if (!completedIds.has(dep)) {
          depsReady = false;
          break;
        }
      }
      if (!depsReady) continue;
    }

    const isCritical = t.priority === "critical";
    const deadlineMs = t.deadline.getTime();
    if (
      !best ||
      (isCritical && !bestCritical) ||
      (isCritical === bestCritical && deadlineMs < bestDeadline)
    ) {
      best = t;
      bestCritical = isCritical;
      bestDeadline = deadlineMs;
    }
  }

  return best;
}

export function getAvailableAgent(taskType: Task["type"]): Agent | undefined {
  return projectState.agents.find((a) => a.types.includes(taskType) && !a.busy);
}

function hasCapableAgent(taskType: Task["type"]): boolean {
  return projectState.agents.some((a) => a.types.includes(taskType));
}

export async function processQueue(client?: Pick<Anthropic, "messages">): Promise<void> {
  console.log("\n📋 Processing task queue...");

  while (true) {
    const task = getNextTask();
    if (!task) {
      console.log("✅ No more tasks in queue");
      break;
    }

    if (!hasCapableAgent(task.type)) {
      task.status = "blocked";
      task.error = `No configured agent supports task type: ${task.type}`;
      saveState();
      console.error(`⚠️  Blocked task ${task.id}: ${task.error}`);
      continue;
    }

    const agent = getAvailableAgent(task.type);
    if (!agent) {
      const hasRunningTask = projectState.tasks.some((t) => t.status === "running");
      if (!hasRunningTask) {
        // Recover from stale busy flags instead of spinning forever in a 2s polling loop
        for (const a of projectState.agents) {
          if (a.types.includes(task.type) && a.busy) {
            a.busy = false;
            a.currentTask = undefined;
          }
        }
        continue;
      }
      console.log(`⏳ No available agent for ${task.type}. Waiting...`);
      await new Promise((resolve) => setTimeout(resolve, 2000));
      continue;
    }

    await executeTask(task, agent, client);
  }
}

export function saveState(): void {
  const stateFile = getCoreStateFile();
  projectState.updatedAt = new Date();
  fs.mkdirSync(path.dirname(stateFile), { recursive: true, mode: 0o700 });
  fs.writeFileSync(stateFile, JSON.stringify(projectState, null, 2), { mode: 0o600 });
}

export function loadState(): void {
  const stateFile = getCoreStateFile();
  if (!fs.existsSync(stateFile)) {
    return;
  }
  try {
    const data = JSON.parse(fs.readFileSync(stateFile, "utf-8"));
    if (typeof data !== "object" || data === null) {
      return;
    }
    const rawTasks = Array.isArray(data.tasks) ? data.tasks : [];
    const rawAgents = Array.isArray(data.agents) ? data.agents : projectState.agents;
    projectState = {
      ...projectState,
      ...data,
      deadline: data.deadline ? new Date(data.deadline) : projectState.deadline,
      updatedAt: data.updatedAt ? new Date(data.updatedAt) : new Date(),
      // Clear stale busy flags from prior processes so processQueue cannot deadlock on restart
      agents: rawAgents.map((a: any) => ({
        ...a,
        busy: false,
        currentTask: undefined,
      })),
      tasks: rawTasks.map((t: any) => ({
        ...t,
        status: t.status === "running" ? "pending" : t.status,
        dependencies: Array.isArray(t.dependencies) ? t.dependencies : [],
        deadline: new Date(t.deadline),
        startedAt: t.startedAt ? new Date(t.startedAt) : undefined,
        completedAt: t.completedAt ? new Date(t.completedAt) : undefined,
      })),
    };
  } catch (err) {
    console.error("Failed to load core state file:", err instanceof Error ? err.message : String(err));
  }
}

export function addTask(
  task: Omit<Task, "status" | "id">,
  options?: { persist?: boolean }
): Task {
  const newTask: Task = {
    ...task,
    id: `task-${Date.now()}-${nanoid(6)}`,
    status: "pending",
  };
  projectState.tasks.push(newTask);
  if (options?.persist !== false) {
    saveState();
  }
  return newTask;
}

export function getStatus(): void {
  const completed = projectState.tasks.filter((t) => t.status === "completed").length;
  const total = projectState.tasks.length;
  const progress = total > 0 ? Math.round((completed / total) * 100) : 0;

  console.log("\n📊 PROJECT STATUS");
  console.log(`━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`);
  console.log(`Project: ${projectState.name}`);
  console.log(`Deadline: ${projectState.deadline.toLocaleString()}`);
  console.log(`Progress: ${completed}/${total} (${progress}%)`);
  console.log(`\nTasks:`);

  projectState.tasks.forEach((t) => {
    const icon =
      t.status === "completed"
        ? "✅"
        : t.status === "running"
          ? "🚀"
          : t.status === "failed"
            ? "❌"
            : t.status === "blocked"
              ? "⏳"
              : "⭕";
    console.log(`  ${icon} [${t.type}] ${t.title} (${t.priority})`);
    if (t.error) console.log(`     Error: ${t.error}`);
  });

  console.log(`\nAgents:`);
  projectState.agents.forEach((a) => {
    const status = a.busy ? `🚀 Running: ${a.currentTask}` : "✅ Available";
    console.log(`  ${a.name}: ${status}`);
  });
}
