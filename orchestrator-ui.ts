/**
 * HurleyUS Agent OS - Ink Terminal UI (lazy-loaded only in interactive TUI mode)
 *
 * Uses event-driven subscriptions with 50ms burst coalescing instead of
 * unconditional 500ms polling so an idle orchestrator triggers 0 renders/sec.
 */

import React, { useState, useEffect } from 'react';
import { render, Box, Text } from 'ink';
import type { Agent, Task } from './orchestrator.ts';
import { getOrchestratorSnapshot, subscribeOrchestratorState } from './orchestrator.ts';

const UI_COALESCE_MS = 50;

export function summarizeTasks(tasks: Task[]) {
  let pending = 0;
  let running = 0;
  let completed = 0;
  let failed = 0;
  const active: Task[] = [];

  for (const t of tasks) {
    switch (t.status) {
      case 'pending':
        pending += 1;
        if (active.length < 3) active.push(t);
        break;
      case 'running':
        running += 1;
        if (active.length < 3) active.push(t);
        break;
      case 'completed':
        completed += 1;
        break;
      case 'failed':
        failed += 1;
        break;
    }
  }

  return { pending, running, completed, failed, active };
}

const TaskQueueView: React.FC<{ tasks: Task[] }> = ({ tasks }) => {
  const { pending, running, completed, failed, active } = summarizeTasks(tasks);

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

function snapshotUiState() {
  const snap = getOrchestratorSnapshot();
  return {
    taskQueue: [...snap.tasks],
    agents: new Map(snap.agents),
    logs: [...snap.logs],
  };
}

export const OrchestratorUI: React.FC<{ host: string; port: number; openclawWs: string }> = ({
  host,
  port,
  openclawWs,
}) => {
  const [state, setState] = useState(snapshotUiState);

  useEffect(() => {
    let flushTimer: ReturnType<typeof setTimeout> | undefined;

    const unsubscribe = subscribeOrchestratorState(() => {
      if (flushTimer !== undefined) {
        return;
      }
      flushTimer = setTimeout(() => {
        flushTimer = undefined;
        setState(snapshotUiState());
      }, UI_COALESCE_MS);
    });

    return () => {
      unsubscribe();
      if (flushTimer !== undefined) {
        clearTimeout(flushTimer);
      }
    };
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

export function mountOrchestratorUI(host: string, port: number, openclawWs: string) {
  return render(
    React.createElement(OrchestratorUI, {
      host,
      port,
      openclawWs,
    })
  );
}
