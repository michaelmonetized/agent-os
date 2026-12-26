import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { WebSocket } from 'ws';

import * as cli from '../cli.ts';
import * as core from '../core.ts';
import { defineMissionControlTasks } from '../mission-control-tasks.ts';
import {
  BoundedTailBuffer,
  OutputBatcher,
  buildShellCommand,
  buildWebSocketUrl,
  getReconnectDelayMs,
  getShellSpawnArgs,
  isSafeSessionId as clientIsSafeSessionId,
  resolveSafeTranscriptPath,
} from '../agent-client.ts';
import * as orchestrator from '../orchestrator.ts';

const REPO_ROOT = resolve(import.meta.dir, '..');
const CLI_PATH = resolve(REPO_ROOT, 'cli.ts');
const RUNNER_PATH = resolve(REPO_ROOT, 'agent-runner.sh');

let tempDir: string;
const origStateDir = process.env.AGENT_OS_STATE_DIR;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'agent-os-test-'));
  process.env.AGENT_OS_STATE_DIR = tempDir;
  core.resetProjectState();
  orchestrator.resetOrchestratorState();
});

afterEach(() => {
  if (origStateDir === undefined) {
    delete process.env.AGENT_OS_STATE_DIR;
  } else {
    process.env.AGENT_OS_STATE_DIR = origStateDir;
  }
  rmSync(tempDir, { recursive: true, force: true });
});

describe('core.ts (offline state, queue, and loadEnv)', () => {
  test('generates unique task IDs in rapid succession and respects dependencies', () => {
    const tasks = defineMissionControlTasks();
    const ids = Object.values(tasks).map((t) => t.id);
    expect(new Set(ids).size).toBe(7);

    // Initially only tasks without unmet dependencies are eligible
    const first = core.getNextTask();
    expect(first).toBeDefined();
    expect(first!.dependencies).toEqual([]);
    expect(first!.id).not.toBe(tasks.smokeTest.id);
  });

  test('saveState and loadState round-trip into isolated AGENT_OS_STATE_DIR', () => {
    const added = core.addTask({
      type: 'code',
      title: 'Test round-trip',
      description: 'echo hi',
      deadline: new Date('2026-12-31T00:00:00Z'),
      priority: 'critical',
      assignee: 'codex-dev',
      dependencies: [],
    });
    expect(existsSync(join(tempDir, 'agent-os-state.json'))).toBe(true);

    core.resetProjectState();
    expect(core.getProjectState().tasks.length).toBe(0);

    core.loadState();
    expect(core.getProjectState().tasks.length).toBe(1);
    expect(core.getProjectState().tasks[0]?.id).toBe(added.id);
    expect(core.getProjectState().tasks[0]?.deadline instanceof Date).toBe(true);
  });

  test('processQueue marks unsupported task types blocked instead of spinning forever', async () => {
    const docTask = core.addTask({
      type: 'docs',
      title: 'Write docs',
      description: 'Generate README',
      deadline: new Date('2026-12-31T00:00:00Z'),
      priority: 'low',
      assignee: 'auto',
      dependencies: [],
    });

    await core.processQueue();
    const updated = core.getProjectState().tasks.find((t) => t.id === docTask.id);
    expect(updated?.status).toBe('blocked');
    expect(updated?.error).toContain('No configured agent supports task type: docs');
  });

  test('loadState and processQueue recover stale busy agents instead of spinning forever', async () => {
    const t = core.addTask({
      type: 'test',
      title: 'Recoverable task',
      description: 'verify recovery',
      deadline: new Date('2026-12-31T00:00:00Z'),
      priority: 'high',
      assignee: 'qa-auditor',
      dependencies: [],
    });
    // Simulate a process crash leaving the only qa agent busy and task running
    const qa = core.getProjectState().agents.find((a) => a.id === 'qa-auditor')!;
    qa.busy = true;
    qa.currentTask = t.id;
    t.status = 'running';
    core.saveState();

    core.resetProjectState();
    core.loadState();
    expect(core.getProjectState().agents.find((a) => a.id === 'qa-auditor')?.busy).toBe(false);
    expect(core.getProjectState().tasks.find((x) => x.id === t.id)?.status).toBe('pending');

    // Also test in-memory stale busy recovery directly inside processQueue
    core.getProjectState().agents.find((a) => a.id === 'qa-auditor')!.busy = true;
    const mockClient = {
      messages: {
        create: async () => ({ content: [{ type: 'text', text: 'recovered-ok' }] }),
      },
    } as any;
    await core.processQueue(mockClient);
    const done = core.getProjectState().tasks.find((x) => x.id === t.id);
    expect(done?.status).toBe('completed');
    expect(done?.result).toBe('recovered-ok');
  });

  test('processQueue runs independent tasks concurrently across agents and wakes dependent tasks without 2s polling', async () => {
    const deadline = new Date('2026-12-31T00:00:00Z');
    const tCode = core.addTask(
      { type: 'code', title: 'Code', description: 'c', deadline, priority: 'critical', assignee: 'codex-dev', dependencies: [] },
      { persist: false }
    );
    const tDesign = core.addTask(
      { type: 'design', title: 'Design', description: 'd', deadline, priority: 'critical', assignee: 'sr-designer', dependencies: [] },
      { persist: false }
    );
    const tArch = core.addTask(
      { type: 'architecture', title: 'Arch', description: 'a', deadline, priority: 'critical', assignee: 'sr-architect', dependencies: [] },
      { persist: false }
    );
    const tDep = core.addTask(
      {
        type: 'test',
        title: 'QA',
        description: 'q',
        deadline,
        priority: 'high',
        assignee: 'qa-auditor',
        dependencies: [tCode.id, tDesign.id, tArch.id],
      },
      { persist: false }
    );

    let active = 0;
    let maxConcurrent = 0;
    const order: string[] = [];
    const mockClient = {
      messages: {
        create: async (req: { messages: Array<{ content: string }> }) => {
          active += 1;
          maxConcurrent = Math.max(maxConcurrent, active);
          const prompt = req.messages[0]?.content ?? '';
          await new Promise((r) => setTimeout(r, 25));
          active -= 1;
          if (prompt.includes('Task: QA')) order.push('QA');
          else order.push('stage1');
          return { content: [{ type: 'text', text: 'ok' }] };
        },
      },
    } as any;

    const t0 = performance.now();
    await core.processQueue(mockClient);
    const elapsedMs = performance.now() - t0;

    expect(maxConcurrent).toBe(3);
    expect(order.at(-1)).toBe('QA');
    expect(core.getProjectState().tasks.every((t) => t.status === 'completed')).toBe(true);
    expect(core.getProjectState().tasks.find((t) => t.id === tDep.id)?.status).toBe('completed');
    // Must complete far faster than serial (4x) or 2000ms poll wait
    expect(elapsedMs).toBeLessThan(1500);
  });

  test('extractTextBlocks joins text blocks and ignores non-text blocks', () => {
    expect(core.extractTextBlocks([])).toBe('');
    expect(
      core.extractTextBlocks([
        { type: 'thinking', thinking: 'hidden' },
        { type: 'text', text: 'first' },
        { type: 'text', text: 'second' },
      ])
    ).toBe('first\nsecond');
  });

  test('loadEnv strips matching quotes and never clobbers already-set variables', () => {
    const envPath = join(tempDir, 'sample.env');
    writeFileSync(
      envPath,
      [
        '# comment',
        'AGENT_OS_TEST_A="quoted=value"',
        "AGENT_OS_TEST_B='single'",
        'AGENT_OS_TEST_EXISTING=from-file',
      ].join('\n')
    );

    process.env.AGENT_OS_TEST_EXISTING = 'already-set';
    delete process.env.AGENT_OS_TEST_A;
    delete process.env.AGENT_OS_TEST_B;
    try {
      core.loadEnv(envPath);
      const envMap: Record<string, string | undefined> = process.env;
      expect(envMap.AGENT_OS_TEST_A).toBe('quoted=value');
      expect(envMap.AGENT_OS_TEST_B).toBe('single');
      expect(envMap.AGENT_OS_TEST_EXISTING).toBe('already-set');
    } finally {
      delete process.env.AGENT_OS_TEST_A;
      delete process.env.AGENT_OS_TEST_B;
      delete process.env.AGENT_OS_TEST_EXISTING;
    }
  });
});

describe('cli.ts (offline CLI & state helpers)', () => {
  function captureLogs(fn: () => void): string {
    const lines: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => {
      lines.push(args.map(String).join(' '));
    };
    try {
      fn();
    } finally {
      console.log = origLog;
    }
    return lines.join('\n');
  }

  test('help subprocess smoke test, load-mission-control (idempotent + pending status), add-task, and status work cleanly', () => {
    // 1 subprocess smoke test verifies CLI arg dispatch + clean exit
    const help = spawnSync(process.execPath, ['--no-env-file', CLI_PATH, 'help'], {
      cwd: REPO_ROOT,
      env: { ...process.env, AGENT_OS_STATE_DIR: tempDir, HOME: tempDir },
      encoding: 'utf8',
      timeout: 5000,
    });
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('HurleyUS Agent OS CLI');

    // Direct in-process calls exercise the exact CLI handlers without 5 extra Bun boots
    const load1 = captureLogs(() => cli.loadMissionControlTasks());
    expect(load1).toContain('Loaded Mission Control Phase 1 tasks');
    cli.loadMissionControlTasks();

    const status1 = captureLogs(() => cli.showStatus());
    expect(status1).toContain('Pending: 4');
    expect(status1).not.toContain('undefined');

    const added = captureLogs(() => cli.addTask('Ship local CI'));
    expect(added).toContain('Ship local CI');

    const status2 = captureLogs(() => cli.showStatus());
    expect(status2).toContain('Pending: 5');
  });
});

describe('agent-client.ts safety helpers', () => {
  test('sessionId validation and containment reject path traversal', () => {
    expect(clientIsSafeSessionId('valid_Session-123')).toBe(true);
    expect(clientIsSafeSessionId('../escape')).toBe(false);
    expect(clientIsSafeSessionId('a/b')).toBe(false);
    expect(clientIsSafeSessionId('')).toBe(false);
    expect(() => resolveSafeTranscriptPath(tempDir, '../../.bashrc')).toThrow('Invalid sessionId');
    expect(resolveSafeTranscriptPath(tempDir, 'sess_1')).toBe(join(tempDir, 'sess_1.log'));
  });

  test('buildWebSocketUrl validates protocol and encodes agent query param', () => {
    expect(buildWebSocketUrl('ws://127.0.0.1:9999?existing=1', 'dev agent/1')).toBe(
      'ws://127.0.0.1:9999/?existing=1&agent=dev+agent%2F1'
    );
    expect(() => buildWebSocketUrl('http://127.0.0.1:9999', 'dev')).toThrow('Unsupported');
  });

  test('buildShellCommand uses env vars, gates auto-commit, avoids double-sourcing, and preserves exit code', () => {
    const script = buildShellCommand('echo ok');
    expect(script).toContain('task_status=$?');
    expect(script).toContain('exit "$task_status"');
    expect(script).toContain('AGENT_OS_AUTO_COMMIT:-0');
    expect(script).toContain('[$AGENT_NAME] $TASK_ID');
    expect(script).toContain('[ -f ~/.zshrc ] && source ~/.zshrc');
    expect(script).toContain('AGENT_OS_SKIP_ZSHRC:-0');
    expect(script).toContain('[[ ! -o interactive ]]');

    expect(getShellSpawnArgs('echo ok', {})).toEqual(['-c', 'echo ok']);
    expect(getShellSpawnArgs('echo ok', { AGENT_OS_INTERACTIVE_SHELL: '1' })).toEqual([
      '-i',
      '-c',
      'echo ok',
    ]);
  });
  test('BoundedTailBuffer caps memory and preserves trailing output; reconnect backoff caps at 30s', () => {
    const buf = new BoundedTailBuffer(1024);
    for (let i = 0; i < 20; i++) {
      buf.append(`chunk-${i}-${'x'.repeat(200)}\n`);
    }
    expect(buf.truncated).toBe(true);
    expect(buf.byteLength).toBeLessThanOrEqual(1024);
    const out = buf.toString();
    expect(out).toContain('truncated');
    expect(out).toContain('chunk-19-');

    expect(getReconnectDelayMs(0)).toBe(1000);
    expect(getReconnectDelayMs(1)).toBe(2000);
    expect(getReconnectDelayMs(4)).toBe(16000);
    expect(getReconnectDelayMs(8)).toBe(30000);
  });

  test('OutputBatcher coalesces bursty output into bounded frames and flushes synchronously', () => {
    const frames: string[] = [];
    const batcher = new OutputBatcher((chunk) => frames.push(chunk), 4096, 50);
    for (let i = 0; i < 200; i++) {
      batcher.push(`line-${i}\n`);
    }
    // 200 small lines (<4 KiB total) stay coalesced until flush()
    expect(frames.length).toBe(0);
    batcher.flush();
    expect(frames.length).toBe(1);
    expect(frames[0]).toContain('line-0\n');
    expect(frames[0]).toContain('line-199\n');

    // Burst exceeding maxChunkBytes flushes immediately in <= maxChunkBytes slices
    batcher.push('x'.repeat(10_000));
    expect(frames.length).toBe(4);
    expect(frames.slice(1).every((f) => f.length <= 4096)).toBe(true);
    expect(frames.slice(1).join('').length).toBe(10_000);
  });
});

function waitForOrchestratorCondition(
  predicate: (snap: ReturnType<typeof orchestrator.getOrchestratorSnapshot>) => boolean,
  timeoutMs: number,
  timeoutMessage: string
): Promise<void> {
  return new Promise<void>((resolveWait, rejectWait) => {
    let settled = false;
    let unsub: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      unsub?.();
    };

    const check = () => {
      if (settled) return;
      if (predicate(orchestrator.getOrchestratorSnapshot())) {
        settled = true;
        cleanup();
        resolveWait();
      }
    };

    unsub = orchestrator.subscribeOrchestratorState(check);
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectWait(new Error(timeoutMessage));
    }, timeoutMs);
    check();
  });
}

describe('orchestrator.ts (loopback WebSocket lifecycle & security)', () => {
  test('streams large transcripts to disk while keeping in-memory transcript and task detail bounded', async () => {
    const handle = orchestrator.startWebSocketServer({ host: '127.0.0.1', port: 0 });
    try {
      const taskId = orchestrator.addTask({
        type: 'code',
        title: 'Chatty task',
        description: 'echo big',
        deadline: new Date().toISOString(),
        priority: 'high',
        assignee: 'auto',
      });

      const bigChunk = `${'a'.repeat(16 * 1024)}\n`;
      let sid = '';
      let inRamBytes = 0;

      await new Promise<void>((resolveDone, rejectDone) => {
        const ws = new WebSocket(`ws://127.0.0.1:${handle.port}?agent=stream-worker`);
        ws.on('error', rejectDone);
        ws.on('message', (raw) => {
          const msg = JSON.parse(raw.toString());
          if (msg.type === 'task_dispatch') {
            sid = msg.sessionId;
            for (let i = 0; i < 32; i++) {
              ws.send(JSON.stringify({ type: 'task_output', sessionId: sid, output: bigChunk }));
            }
            ws.send(
              JSON.stringify({
                type: 'task_complete',
                taskId,
                sessionId: sid,
                result: 'r'.repeat(400 * 1024),
              })
            );
            waitForOrchestratorCondition(
              (snap) => {
                const sess = snap.activeSessions.get(sid);
                if (sess) {
                  inRamBytes = Math.max(inRamBytes, sess.transcriptBytes);
                }
                const done = snap.tasks.find((t) => t.id === taskId);
                return done?.status === 'completed' && snap.activeSessions.size === 0;
              },
              2000,
              'Timed out waiting for chatty task'
            ).then(
              () => {
                ws.close();
                resolveDone();
              },
              (err) => {
                ws.close();
                rejectDone(err);
              }
            );
          }
        });
      });

      expect(inRamBytes).toBeLessThanOrEqual(orchestrator.MAX_IN_MEMORY_TRANSCRIPT_BYTES);
      const sessFile = join(tempDir, 'sessions', `${sid}.log`);
      expect(existsSync(sessFile)).toBe(true);
      expect(readFileSync(sessFile, 'utf8').length).toBeGreaterThan(500 * 1024);

      const completedTask = orchestrator.getOrchestratorSnapshot().tasks.find((t) => t.id === taskId);
      expect(completedTask?.result).toContain('truncated');
      expect(Buffer.byteLength(completedTask?.result ?? '', 'utf8')).toBeLessThan(
        orchestrator.MAX_TASK_DETAIL_BYTES + 128
      );
    } finally {
      await handle.close();
    }
  });
  test('subscribeOrchestratorState notifies on mutations and stays silent when idle', async () => {
    let calls = 0;
    const unsub = orchestrator.subscribeOrchestratorState(() => {
      calls += 1;
    });
    try {
      await new Promise((r) => setTimeout(r, 15));
      expect(calls).toBe(0);

      orchestrator.addTask({
        type: 'code',
        title: 'Notify check',
        description: 'echo ok',
        deadline: new Date().toISOString(),
        priority: 'medium',
        assignee: 'auto',
      });
      expect(calls).toBeGreaterThan(0);

      const afterAdd = calls;
      await new Promise((r) => setTimeout(r, 15));
      expect(calls).toBe(afterAdd);
    } finally {
      unsub();
    }
  });

  test('refuses non-loopback bind without AGENT_OS_TOKEN and parses port 0 cleanly', () => {
    expect(() => orchestrator.startWebSocketServer({ host: '0.0.0.0', port: 0, token: '' })).toThrow(
      'Refusing to bind non-loopback'
    );
    expect(orchestrator.parsePort('0')).toBe(0);
    expect(orchestrator.tokensMatch('abc', 'abc')).toBe(true);
    expect(orchestrator.tokensMatch('abc', 'longer-token')).toBe(false);
  });

  test('dispatches tasks, rejects Origin header, enforces token, handles invalid JSON & failures, cleans up sessions', async () => {
    const token = 'test-local-bearer-token';
    const handle = orchestrator.startWebSocketServer({ host: '127.0.0.1', port: 0, token });
    const baseUrl = `ws://127.0.0.1:${handle.port}`;

    try {
      // 1. Rejects browser Origin (CSWSH)
      const originClosed = await new Promise<number>((resolveClose) => {
        const ws = new WebSocket(`${baseUrl}?agent=evil`, {
          headers: { Origin: 'https://evil.example', Authorization: `Bearer ${token}` },
        });
        ws.on('close', (code) => resolveClose(code));
      });
      expect(originClosed).toBe(1008);

      // 2. Rejects missing/wrong token
      const unauthClosed = await new Promise<number>((resolveClose) => {
        const ws = new WebSocket(`${baseUrl}?agent=unauth`, {
          headers: { Authorization: 'Bearer wrong' },
        });
        ws.on('close', (code) => resolveClose(code));
      });
      expect(unauthClosed).toBe(1008);

      // 3. Queue two tasks and execute end-to-end with an authenticated agent
      const t1 = orchestrator.addTask({
        type: 'code',
        title: 'Task One',
        description: 'echo one',
        deadline: new Date().toISOString(),
        priority: 'high',
        assignee: 'auto',
      });
      const t2 = orchestrator.addTask({
        type: 'test',
        title: 'Task Two',
        description: 'echo two',
        deadline: new Date().toISOString(),
        priority: 'high',
        assignee: 'auto',
      });

      const receivedDispatches: Array<{ taskId: string; sessionId: string }> = [];

      await new Promise<void>((resolveDone, rejectDone) => {
        const ws = new WebSocket(`${baseUrl}?agent=worker-1`, {
          headers: { Authorization: `Bearer ${token}` },
        });

        ws.on('error', rejectDone);
        ws.on('message', (raw) => {
          const msg = JSON.parse(raw.toString());
          if (msg.type === 'task_dispatch') {
            receivedDispatches.push({ taskId: msg.task.id, sessionId: msg.sessionId });
            if (msg.task.id === t1) {
              // Send malformed JSON + traversal sessionId (must not crash or escape)
              ws.send('{invalid json');
              ws.send(
                JSON.stringify({ type: 'task_output', sessionId: '../../evil', output: 'bad' })
              );
              ws.send(
                JSON.stringify({ type: 'task_output', sessionId: msg.sessionId, output: 'line-1' })
              );
              ws.send(
                JSON.stringify({
                  type: 'task_failed',
                  taskId: t1,
                  sessionId: msg.sessionId,
                  error: 'boom',
                })
              );
            } else if (msg.task.id === t2) {
              ws.send(
                JSON.stringify({ type: 'task_output', sessionId: msg.sessionId, output: 'ok-out' })
              );
              ws.send(
                JSON.stringify({
                  type: 'task_complete',
                  taskId: t2,
                  sessionId: msg.sessionId,
                  result: 'done',
                })
              );
              waitForOrchestratorCondition(
                (cur) => {
                  const doneTask = cur.tasks.find((t) => t.id === t2);
                  return doneTask?.status === 'completed' && cur.activeSessions.size === 0;
                },
                2000,
                'Timed out waiting for orchestrator to complete t2'
              ).then(
                () => {
                  ws.close();
                  resolveDone();
                },
                (err) => {
                  ws.close();
                  rejectDone(err);
                }
              );
            }
          }
        });
      });

      const snap = orchestrator.getOrchestratorSnapshot();
      expect(receivedDispatches.map((d) => d.taskId)).toEqual([t1, t2]);
      expect(snap.activeSessions.size).toBe(0);

      const task1 = snap.tasks.find((t) => t.id === t1);
      const task2 = snap.tasks.find((t) => t.id === t2);
      expect(task1?.status).toBe('failed');
      expect(task1?.error).toBe('boom');
      expect(task1?.result).toBeUndefined();
      expect(task2?.status).toBe('completed');
      expect(task2?.result).toBe('done');

      const sess2File = join(tempDir, 'sessions', `${receivedDispatches[1]!.sessionId}.log`);
      expect(existsSync(sess2File)).toBe(true);
      expect(readFileSync(sess2File, 'utf8')).toContain('ok-out');
      expect(existsSync(join(tempDir, 'evil.log'))).toBe(false);
    } finally {
      await handle.close();
    }
  });
});

describe('agent-runner.sh JSON helper', () => {
  test('format_message, parse_inbox, and format_message_from_file handle escaping, multiline fields, and large transcripts in 1 bash boot', () => {
    const inboxPath = join(tempDir, 'inbox.json');
    writeFileSync(
      inboxPath,
      JSON.stringify({
        sessionId: 'sess-9',
        task: { id: 'task-9', title: 'Multi\nline title', description: 'echo "hi"\necho "bye"' },
      })
    );
    const bigLog = join(tempDir, 'big-transcript.log');
    writeFileSync(bigLog, `${'A'.repeat(300 * 1024)}\nTAIL_MARKER\n`);

    const res = spawnSync(
      'bash',
      [
        '-c',
        [
          'set -euo pipefail',
          'source "$1"',
          `format_message "task_complete" "sess-1" "task-1" "result" $'line1 "quoted" \\\\ slash\\nline2'`,
          `{ IFS= read -r -d '' sid; IFS= read -r -d '' tid; IFS= read -r -d '' title; IFS= read -r -d '' desc; } < <(parse_inbox "$2")`,
          `jq -cn --arg sid "$sid" --arg tid "$tid" --arg title "$title" --arg desc "$desc" '{sid:$sid,tid:$tid,title:$title,desc:$desc}'`,
          `format_message_from_file "task_complete" "sess-9" "task-9" "result" "$3" 4096`,
        ].join('\n'),
        '--',
        RUNNER_PATH,
        inboxPath,
        bigLog,
      ],
      { encoding: 'utf8', timeout: 5000 }
    );
    expect(res.status).toBe(0);
    const lines = res.stdout.trim().split('\n');
    expect(lines.length).toBe(3);

    expect(JSON.parse(lines[0]!)).toEqual({
      type: 'task_complete',
      sessionId: 'sess-1',
      taskId: 'task-1',
      result: 'line1 "quoted" \\ slash\nline2',
    });

    expect(JSON.parse(lines[1]!)).toEqual({
      sid: 'sess-9',
      tid: 'task-9',
      title: 'Multi\nline title',
      desc: 'echo "hi"\necho "bye"',
    });

    const msg = JSON.parse(lines[2]!);
    expect(msg.type).toBe('task_complete');
    expect(msg.result).toContain('truncated');
    expect(msg.result).toContain('TAIL_MARKER');
    expect(msg.result.length).toBeLessThan(4300);
  });
});
