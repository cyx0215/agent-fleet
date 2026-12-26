#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { startCoordinator } from './lib/coordinator.mjs';
import {
  assertValidTransition,
  DELEGATE_ACTIONS,
  FORBIDDEN_AGENT_ACTIONS,
  READ_ONLY_ACTIONS,
  TASK_STATES,
} from './lib/protocol.mjs';
import {
  captureRepoSnapshot,
  createIsolatedWorkspace,
  safeCleanupWorkspace,
  verifyLocalDirBoundary,
} from './lib/workspace.mjs';

const currentFile = fileURLToPath(import.meta.url);
const prototypeDir = path.dirname(currentFile);
const projectRoot = path.resolve(prototypeDir, '..', '..');
const localDir = path.join(projectRoot, '.local');
const mcpServerPath = path.join(prototypeDir, 'mcp-server.mjs');

function listDirEntriesSorted(dirPath) {
  return fs.readdirSync(dirPath).sort();
}

async function apiRequest(baseUrl, method, apiPath, { token, body } = {}) {
  const res = await fetch(`${baseUrl}${apiPath}`, {
    method,
    headers: {
      Accept: 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json; charset=utf-8' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : {};
  return { status: res.status, data };
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

async function waitForExit(child, timeoutMs = 4000) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return { exited: true, exitCode: child.exitCode, signalCode: child.signalCode };
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      cleanup();
      resolve({ exited: false, exitCode: child.exitCode, signalCode: child.signalCode });
    }, timeoutMs);
    const onExit = (exitCode, signalCode) => {
      cleanup();
      resolve({ exited: true, exitCode, signalCode });
    };
    const cleanup = () => {
      clearTimeout(timer);
      child.off('exit', onExit);
    };
    child.once('exit', onExit);
  });
}

function killProcessTree(pid) {
  return new Promise((resolve) => {
    if (process.platform === 'win32') {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      killer.once('exit', () => resolve());
      killer.once('error', () => resolve());
    } else {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // ignore
      }
      resolve();
    }
  });
}

class McpStdioClient {
  constructor({ coordinatorUrl, token, framing = 'jsonl', timeoutMs = 5000 }) {
    this.framing = framing;
    this.timeoutMs = timeoutMs;
    this.nextId = 1;
    this.pending = new Map();
    this.stderrChunks = [];
    this.buffer = Buffer.alloc(0);
    this.child = spawn(process.execPath, [mcpServerPath], {
      env: {
        ...process.env,
        FLEET_COORDINATOR_URL: coordinatorUrl,
        FLEET_ACTOR_TOKEN: token,
        FLEET_HTTP_TIMEOUT_MS: '1500',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child.stdout.on('data', (chunk) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this.drain();
    });
    this.child.stderr.on('data', (chunk) => {
      this.stderrChunks.push(chunk.toString('utf8'));
    });
    this.child.once('exit', (code, signal) => {
      for (const [, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error(`MCP server 已退出 (code=${code}, signal=${signal})`));
      }
      this.pending.clear();
    });
  }

  drain() {
    while (this.buffer.length > 0) {
      const preview = this.buffer.toString('utf8', 0, Math.min(this.buffer.length, 64));
      if (/^content-length\s*:/i.test(preview)) {
        const headerEndCrlf = this.buffer.indexOf('\r\n\r\n');
        const headerEndLf = this.buffer.indexOf('\n\n');
        let headerEnd = -1;
        let sepLen = 0;
        if (headerEndCrlf !== -1 && (headerEndLf === -1 || headerEndCrlf < headerEndLf)) {
          headerEnd = headerEndCrlf;
          sepLen = 4;
        } else if (headerEndLf !== -1) {
          headerEnd = headerEndLf;
          sepLen = 2;
        }
        if (headerEnd === -1) return;
        const headerText = this.buffer.subarray(0, headerEnd).toString('ascii');
        const match = headerText.match(/content-length\s*:\s*(\d+)/i);
        if (!match) return;
        const len = Number.parseInt(match[1], 10);
        const total = headerEnd + sepLen + len;
        if (this.buffer.length < total) return;
        const body = this.buffer.subarray(headerEnd + sepLen, total).toString('utf8');
        this.buffer = this.buffer.subarray(total);
        this.handleMessage(JSON.parse(body));
        continue;
      }

      const nl = this.buffer.indexOf('\n');
      if (nl === -1) return;
      const line = this.buffer.subarray(0, nl).toString('utf8').replace(/\r$/, '').trim();
      this.buffer = this.buffer.subarray(nl + 1);
      if (!line) continue;
      this.handleMessage(JSON.parse(line));
    }
  }

  handleMessage(msg) {
    if (!Object.prototype.hasOwnProperty.call(msg, 'id')) return;
    const entry = this.pending.get(msg.id);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.pending.delete(msg.id);
    if (msg.error) {
      entry.reject(new Error(`JSON-RPC 错误 ${msg.error.code}: ${msg.error.message}`));
    } else {
      entry.resolve(msg.result);
    }
  }

  sendRaw(payload) {
    const json = JSON.stringify(payload);
    if (this.framing === 'content-length') {
      const len = Buffer.byteLength(json, 'utf8');
      this.child.stdin.write(`Content-Length: ${len}\r\n\r\n${json}`);
    } else {
      this.child.stdin.write(`${json}\n`);
    }
  }

  notify(method, params) {
    this.sendRaw({ jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) });
  }

  request(method, params) {
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP 请求超时: ${method}`));
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.sendRaw({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) });
    });
  }

  async close() {
    if (this.child.exitCode === null && this.child.signalCode === null) {
      this.child.stdin.end();
      const exited = await waitForExit(this.child, 3000);
      if (!exited.exited) {
        await killProcessTree(this.child.pid);
        await waitForExit(this.child, 2000);
      }
    }
    return {
      exitCode: this.child.exitCode,
      stderr: this.stderrChunks.join(''),
    };
  }
}

async function main() {
  verifyLocalDirBoundary(localDir, { allowCreate: true });
  const initialLocalEntries = listDirEntriesSorted(localDir);
  const initialMainSnapshot = captureRepoSnapshot(projectRoot);

  const trackedChildren = [];
  const results = [];
  let workspace = null;
  let coordinator = null;
  let restartedCoordinator = null;
  let runError = null;

  async function runCase(name, fn) {
    const t0 = Date.now();
    await fn();
    results.push({ name, status: 'PASS', durationMs: Date.now() - t0 });
  }

  let finalMetrics = null;
  try {
    await runCase('工作区初始化失败时清理未返回的目录', async () => {
      for (const early of [true, false]) {
        const failure = new Error('模拟配置写入失败');
        let baseDir;
        assert.throws(() => createIsolatedWorkspace({
          projectRoot, prefix: 'proto', failAfterPartialWrite: !early,
          onCreated(ws) { baseDir = ws.baseDir; },
          writeConfig: early ? () => { throw failure; } : undefined,
        }), err => early ? err === failure : err.code === 'ERR_SIMULATED_INIT_FAILURE');
        assert.ok(baseDir && !fs.existsSync(baseDir));
      }
    });
    const created = createIsolatedWorkspace({
      projectRoot,
      prefix: 'proto',
      skipFixture: true,
    });
    workspace = created.workspace;
    const baseCommit = created.baselineCommit;
    const stateFile = path.join(workspace.runDir, 'coordinator-state.json');

    const delegateToken = `tok-del-${crypto.randomBytes(8).toString('hex')}`;
    const readOnlyToken = `tok-ro-${crypto.randomBytes(8).toString('hex')}`;
    const projectId = 'agent-fleet-proto';

    const initialNodes = [
      {
        nodeId: 'node-win-local',
        label: 'Local Windows Node',
        platform: 'win32',
        status: 'online',
        capabilities: ['codex', 'claude'],
        projects: [projectId],
      },
      {
        nodeId: 'node-offline',
        label: 'Offline Node',
        platform: 'linux',
        status: 'offline',
        capabilities: ['codex'],
        projects: [projectId],
      },
    ];

    const initialTokens = [
      {
        token: delegateToken,
        actorId: 'agent-coordinator',
        projectId,
        allowedActions: [...DELEGATE_ACTIONS],
        allowedNodes: ['node-win-local', 'node-offline'],
      },
      {
        token: readOnlyToken,
        actorId: 'agent-observer',
        projectId,
        allowedActions: [...READ_ONLY_ACTIONS],
        allowedNodes: ['node-win-local'],
      },
    ];

    coordinator = await startCoordinator({
      stateFile,
      nodes: initialNodes,
      tokens: initialTokens,
    });

    const post = (route, body) => apiRequest(coordinator.url, 'POST', '/v1/' + route, {
      token: delegateToken, body,
    });
    const job = { taskId: 'retry', nodeId: 'node-win-local', repoId: 'fixture/pagination',
      baseCommit, objective: 'verify attempt ownership' };

    await runCase('重试不继承上次交付，过期回报不能完成新尝试', async () => {
      const first = await post('delegate', { ...job, requestId: 'first' });
      const done = { state: 'completed', attemptId: first.data.attempt.attemptId,
        commitSha: baseCommit, exitCode: 0, stopConfirmed: true };
      coordinator.updateTaskExecution(job.taskId, done);
      const second = await post('delegate', { ...job, requestId: 'second' });
      assert.equal(second.status, 201);
      assert.equal(second.data.task.result, null);
      assert.throws(() => coordinator.updateTaskExecution(job.taskId, done), { code: 'ERR_STALE_ATTEMPT' });
      assert.throws(() => coordinator.updateTaskExecution(job.taskId, {state: 'running'}), { code: 'ERR_STALE_ATTEMPT' });
      const current = coordinator.getState().tasks.retry;
      assert.equal(current.state, 'starting');
      assert.equal(current.result, null);
      coordinator.updateTaskExecution(job.taskId, { ...done, attemptId: second.data.attempt.attemptId });
      const rejected = await post('human-decisions', { taskId: job.taskId, requestId: 'late-decision',
        reason: 'already completed', options: ['a','b'] });
      assert.equal(rejected.status, 409);
      assert.equal(Object.keys(coordinator.getState().humanDecisions).length, 0);
    });

    await runCase('派工缺失请求号时拒绝执行', async () => {
      for (const requestId of [undefined, '', '  ']) {
        const result = await post('delegate', { ...job, taskId: 'no-key', requestId });
        assert.equal(result.data.error?.code, 'ERR_INVALID_REQUEST_ID');
      }
      assert.equal(coordinator.getState().tasks['no-key'], undefined);
    });

    await runCase('状态机与特权禁止校验', async () => {
      assert.ok(TASK_STATES.includes('needs_reconciliation'));
      assertValidTransition('queued', 'starting');
      assertValidTransition('starting', 'running');
      assertValidTransition('running', 'waiting_human');
      assertValidTransition('needs_reconciliation', 'cancelled');
      assert.throws(() => assertValidTransition('completed', 'running'), { code: 'ERR_INVALID_TRANSITION' });

      // 禁止向 Agent token 授予特权动作
      assert.throws(
        () =>
          coordinator.registerToken({
            token: 'bad-token',
            actorId: 'bad-agent',
            projectId,
            allowedActions: ['approve_delivery'],
          }),
        /特权动作/,
      );

      for (const action of FORBIDDEN_AGENT_ACTIONS) {
        const res = await apiRequest(coordinator.url, 'POST', `/v1/${action}`, {
          token: delegateToken,
          body: { taskId: 'task-any' },
        });
        assert.equal(res.status, 403);
        assert.equal(res.data.error.code, 'ERR_AGENT_APPROVAL_FORBIDDEN');

        const resAction = await apiRequest(coordinator.url, 'POST', `/v1/actions/${action}`, {
          token: readOnlyToken,
          body: {},
        });
        assert.equal(resAction.status, 403);
        assert.equal(resAction.data.error.code, 'ERR_AGENT_APPROVAL_FORBIDDEN');
      }
    });

    await runCase('健康检查与只读权限拒绝', async () => {
      const health = await apiRequest(coordinator.url, 'GET', '/health');
      assert.equal(health.status, 200);
      assert.equal(health.data.ok, true);
      assert.equal(health.data.idleModelCalls, null);

      const unauth = await apiRequest(coordinator.url, 'GET', '/v1/nodes');
      assert.equal(unauth.status, 401);

      const roNodes = await apiRequest(coordinator.url, 'GET', '/v1/nodes', { token: readOnlyToken });
      assert.equal(roNodes.status, 200);
      assert.equal(roNodes.data.nodes.length, 1);
      assert.equal(roNodes.data.nodes[0].nodeId, 'node-win-local');

      const denied = await apiRequest(coordinator.url, 'POST', '/v1/delegate', {
        token: readOnlyToken,
        body: {
          requestId: 'req-ro-deny',
          nodeId: 'node-win-local',
          repoId: 'fixture/pagination',
          baseCommit,
          objective: 'attempt unauthorized delegate',
        },
      });
      assert.equal(denied.status, 403);
      assert.equal(denied.data.error.code, 'ERR_FORBIDDEN_ACTION');
    });

    await runCase('工作目录越权、基准版本与离线节点拒绝', async () => {
      const badPath = await apiRequest(coordinator.url, 'POST', '/v1/delegate', {
        token: delegateToken,
        body: {
          nodeId: 'node-win-local',
          repoId: 'E:\\other-repo',
          baseCommit,
          objective: 'abs path should fail',
        },
      });
      assert.equal(badPath.status, 400);
      assert.equal(badPath.data.error.code, 'ERR_INVALID_REPO_ID');

      const badCmd = await apiRequest(coordinator.url, 'POST', '/v1/delegate', {
        token: delegateToken,
        body: {
          nodeId: 'node-win-local',
          repoId: 'fixture/pagination',
          baseCommit,
          objective: 'cmd should fail',
          command: 'whoami',
        },
      });
      assert.equal(badCmd.status, 400);
      assert.equal(badCmd.data.error.code, 'ERR_ARBITRARY_PATH_FORBIDDEN');

      const badCommit = await apiRequest(coordinator.url, 'POST', '/v1/delegate', {
        token: delegateToken,
        body: {
          nodeId: 'node-win-local',
          repoId: 'fixture/pagination',
          baseCommit: 'not-a-sha',
          objective: 'bad commit should fail',
        },
      });
      assert.equal(badCommit.status, 400);
      assert.equal(badCommit.data.error.code, 'ERR_INVALID_BASE_COMMIT');

      const offlineNode = await apiRequest(coordinator.url, 'POST', '/v1/delegate', {
        token: delegateToken,
        body: {
          nodeId: 'node-offline',
          repoId: 'fixture/pagination',
          baseCommit,
          objective: 'offline node should fail',
        },
      });
      assert.equal(offlineNode.status, 409);
      assert.equal(offlineNode.data.error.code, 'ERR_NODE_OFFLINE');
    });

    await runCase('幂等重复请求（同号同参回放、同号异参409）', async () => {
      const payload = {
        requestId: 'req-idem-001',
        taskId: 'task-idem-001',
        nodeId: 'node-win-local',
        repoId: 'fixture/pagination',
        baseCommit,
        objective: 'implement parseLimit baseline',
      };
      const first = await apiRequest(coordinator.url, 'POST', '/v1/delegate', {
        token: delegateToken,
        body: payload,
      });
      assert.equal(first.status, 201);
      assert.equal(first.data.idempotentReplay, false);

      // 模拟回执丢失后同号同参重试
      const replay = await apiRequest(coordinator.url, 'POST', '/v1/delegate', {
        token: delegateToken,
        body: payload,
      });
      assert.equal(replay.status, 201);
      assert.equal(replay.data.idempotentReplay, true);
      assert.equal(replay.data.attempt.attemptId, first.data.attempt.attemptId);

      // 同号异参冲突
      const conflict = await apiRequest(coordinator.url, 'POST', '/v1/delegate', {
        token: delegateToken,
        body: { ...payload, objective: 'different objective' },
      });
      assert.equal(conflict.status, 409);
      assert.equal(conflict.data.error.code, 'ERR_IDEMPOTENCY_CONFLICT');
    });

    await runCase('消息重复去重与内容冲突检测', async () => {
      const msg = {
        messageId: 'msg-001',
        taskId: 'task-idem-001',
        to: 'reviewer',
        replyTo: null,
        contractVersion: 'v1',
        commitRef: baseCommit,
        content: 'ready for review',
      };
      const first = await apiRequest(coordinator.url, 'POST', '/v1/messages', {
        token: delegateToken,
        body: msg,
      });
      assert.equal(first.status, 201);
      assert.equal(first.data.duplicate, false);

      const dup = await apiRequest(coordinator.url, 'POST', '/v1/messages', {
        token: delegateToken,
        body: msg,
      });
      assert.equal(dup.status, 200);
      assert.equal(dup.data.duplicate, true);
      assert.equal(dup.data.message.messageId, 'msg-001');
      const detail = await apiRequest(coordinator.url, 'GET', '/v1/tasks/task-idem-001', { token: readOnlyToken });
      assert.deepEqual(detail.data.messages, [first.data.message]);

      const conflict = await apiRequest(coordinator.url, 'POST', '/v1/messages', {
        token: delegateToken,
        body: { ...msg, content: 'mutated content' },
      });
      assert.equal(conflict.status, 409);
      assert.equal(conflict.data.error.code, 'ERR_MESSAGE_ID_CONFLICT');
    });

    await runCase('真实子进程取消：未确认停止进 needs_reconciliation 阻止双写，确认停止转 cancelled', async () => {
      const del = await apiRequest(coordinator.url, 'POST', '/v1/delegate', {
        token: delegateToken,
        body: {
          requestId: 'req-cancel-001',
          taskId: 'task-cancel-001',
          nodeId: 'node-win-local',
          repoId: 'fixture/pagination',
          baseCommit,
          objective: 'simulate hanging subprocess',
        },
      });
      assert.equal(del.status, 201);

      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      trackedChildren.push(child);
      assert.ok(child.pid);

      const attemptId = del.data.attempt.attemptId;
      coordinator.updateTaskExecution('task-cancel-001', {
        attemptId,
        state: 'running',
        pid: child.pid,
        eventType: 'task.started',
      });

      // 未确认停止 -> 必须转 needs_reconciliation，且阻止第二个写入者
      const unconfirmed = await apiRequest(coordinator.url, 'POST', '/v1/tasks/task-cancel-001/cancel', {
        token: delegateToken,
        body: { attemptId, reason: 'cancel_requested_still_alive' },
      });
      assert.equal(unconfirmed.status, 200);
      assert.equal(unconfirmed.data.task.state, 'needs_reconciliation');
      assert.equal(isPidAlive(child.pid), true);
      const premature = await apiRequest(coordinator.url, 'POST', '/v1/tasks/task-cancel-001/cancel', {
        token: delegateToken, body: { attemptId, stopConfirmed: true },
      });
      assert.equal(premature.status, 403);
      for (const state of ['running', 'completed', 'failed']) {
        assert.throws(() => coordinator.updateTaskExecution('task-cancel-001', {
          attemptId, state,
        }), { code: 'ERR_CANCEL_PENDING' });
      }

      const secondWriter = await apiRequest(coordinator.url, 'POST', '/v1/delegate', {
        token: delegateToken,
        body: {
          requestId: 'req-cancel-second-writer',
          taskId: 'task-cancel-001',
          nodeId: 'node-win-local',
          repoId: 'fixture/pagination',
          baseCommit,
          objective: 'must not start second writer',
        },
      });
      assert.equal(secondWriter.status, 409);
      assert.equal(secondWriter.data.error.code, 'ERR_ACTIVE_WRITER_EXISTS');

      // 终止真实子进程并确认退出
      await killProcessTree(child.pid);
      const exitInfo = await waitForExit(child, 3000);
      assert.equal(exitInfo.exited, true);
      assert.equal(isPidAlive(child.pid), false);

      const confirmed = coordinator.cancelTask('task-cancel-001', {
        attemptId, stopConfirmed: true, reason: 'process_tree_terminated',
      });
      assert.equal(confirmed.task.state, 'cancelled');
      assert.equal(confirmed.task.stopConfirmed, true);
    });

    await runCase('异常退出、超时、人工决定阻塞与结果记录', async () => {
      // 异常退出
      const crash = await apiRequest(coordinator.url, 'POST', '/v1/delegate', {
        token: delegateToken,
        body: {
          requestId: 'req-crash-001',
          taskId: 'task-crash-001',
          nodeId: 'node-win-local',
          repoId: 'fixture/pagination',
          baseCommit,
          objective: 'simulate crash exit',
        },
      });
      coordinator.updateTaskExecution('task-crash-001', {
        attemptId: crash.data.attempt.attemptId,
        state: 'failed',
        exitCode: 137,
        stopConfirmed: true,
        error: { code: 'ERR_EXECUTOR_CRASH', message: 'simulated abnormal exit' },
        resourceUsage: { rssBytes: 123456, durationMs: 42 },
      });
      const crashRes = await apiRequest(coordinator.url, 'GET', '/v1/tasks/task-crash-001/result', {
        token: readOnlyToken,
      });
      assert.equal(crashRes.status, 200);
      assert.equal(crashRes.data.state, 'failed');
      assert.equal(crashRes.data.result.exitCode, 137);

      // 超时
      const timeout = await apiRequest(coordinator.url, 'POST', '/v1/delegate', {
        token: delegateToken,
        body: {
          requestId: 'req-timeout-001',
          taskId: 'task-timeout-001',
          nodeId: 'node-win-local',
          repoId: 'fixture/pagination',
          baseCommit,
          objective: 'simulate timeout',
        },
      });
      coordinator.updateTaskExecution('task-timeout-001', {
        attemptId: timeout.data.attempt.attemptId,
        state: 'failed',
        timedOut: true,
        stopConfirmed: true,
        error: { code: 'ERR_EXECUTOR_TIMEOUT', message: 'exceeded deadline' },
      });

      // 人工决定阻塞（不自动决定）
      await apiRequest(coordinator.url, 'POST', '/v1/delegate', {
        token: delegateToken,
        body: {
          requestId: 'req-human-001',
          taskId: 'task-human-001',
          nodeId: 'node-win-local',
          repoId: 'fixture/pagination',
          baseCommit,
          objective: 'needs human decision',
        },
      });
      const dec = await apiRequest(coordinator.url, 'POST', '/v1/human-decisions', {
        token: delegateToken,
        body: {
          requestId: 'req-dec-001',
          decisionId: 'dec-001',
          taskId: 'task-human-001',
          reason: '未约定输入行为待确认',
          options: ['选项 A：抛出异常', '选项 B：采用默认值'],
        },
      });
      assert.equal(dec.status, 201);
      assert.equal(dec.data.autoResolved, false);
      assert.equal(dec.data.task.state, 'waiting_human');
      assert.equal(dec.data.decision.status, 'pending_human');
      assert.equal(coordinator.resolveMockDecision, undefined);
      const note = await post('messages', {
        messageId: 'msg-human-001', taskId: 'task-human-001', to: 'node-win-local', content: '同意选项 B，继续执行',
      });
      assert.equal(note.status, 201);
      const waiting = await apiRequest(coordinator.url, 'GET', '/v1/tasks/task-human-001', { token: readOnlyToken });
      assert.equal(waiting.data.messages[0].messageId, 'msg-human-001');
      assert.equal(waiting.data.task.state, 'waiting_human');
      assert.equal(waiting.data.humanDecisions[0].status, 'pending_human');
      for (const state of ['running', 'completed']) {
        assert.throws(() => coordinator.updateTaskExecution('task-human-001', {
          attemptId: dec.data.task.activeAttemptId, state,
        }), { code: 'ERR_DECISION_PENDING' });
      }
    });

    await runCase('协调器重启加载 stateFile 恢复一致性（运行中任务进 needs_reconciliation）', async () => {
      // 创建一个仍在 running 状态的任务，然后关闭协调器模拟重启
      const running = await apiRequest(coordinator.url, 'POST', '/v1/delegate', {
        token: delegateToken,
        body: {
          requestId: 'req-restart-001',
          taskId: 'task-restart-001',
          nodeId: 'node-win-local',
          repoId: 'fixture/pagination',
          baseCommit,
          objective: 'in-flight task before restart',
        },
      });
      coordinator.updateTaskExecution('task-restart-001', {
        attemptId: running.data.attempt.attemptId, state: 'running',
      });

      await coordinator.close();
      coordinator = null;

      restartedCoordinator = await startCoordinator({
        stateFile,
        tokens: initialTokens,
      });

      const metrics = restartedCoordinator.getMetrics();
      assert.equal(metrics.idleModelCalls, null);
      assert.ok(metrics.reconciledOnRestart >= 1);

      const taskCheck = await apiRequest(restartedCoordinator.url, 'GET', '/v1/tasks/task-restart-001', {
        token: readOnlyToken,
      });
      assert.equal(taskCheck.status, 200);
      assert.equal(taskCheck.data.task.state, 'needs_reconciliation');
      const human = await apiRequest(restartedCoordinator.url, 'GET', '/v1/tasks/task-human-001', { token: readOnlyToken });
      assert.equal(human.data.task.state, 'waiting_human');
      assert.equal(human.data.humanDecisions[0].status, 'pending_human');
      assert.equal(human.data.humanDecisions[0].attemptId, human.data.task.activeAttemptId);
      const messages = await apiRequest(restartedCoordinator.url, 'GET', '/v1/tasks/task-idem-001', { token: readOnlyToken });
      assert.deepEqual(messages.data.messages.map(m => m.messageId), ['msg-001']);

      // 幂等历史也在重启后保留
      const replayAfterRestart = await apiRequest(restartedCoordinator.url, 'POST', '/v1/delegate', {
        token: delegateToken,
        body: {
          requestId: 'req-idem-001',
          taskId: 'task-idem-001',
          nodeId: 'node-win-local',
          repoId: 'fixture/pagination',
          baseCommit,
          objective: 'implement parseLimit baseline',
        },
      });
      assert.equal(replayAfterRestart.status, 201);
      assert.equal(replayAfterRestart.data.idempotentReplay, true);

      // 重启后仍阻止对 needs_reconciliation 任务启动第二个写入者
      const blocked = await apiRequest(restartedCoordinator.url, 'POST', '/v1/delegate', {
        token: delegateToken,
        body: {
          requestId: 'req-restart-second',
          taskId: 'task-restart-001',
          nodeId: 'node-win-local',
          repoId: 'fixture/pagination',
          baseCommit,
          objective: 'blocked second writer after restart',
        },
      });
      assert.equal(blocked.status, 409);
      assert.equal(blocked.data.error.code, 'ERR_ACTIVE_WRITER_EXISTS');

      // 事件游标查询
      const evts = await apiRequest(restartedCoordinator.url, 'GET', '/v1/tasks/task-restart-001/events?since=0', {
        token: readOnlyToken,
      });
      assert.equal(evts.status, 200);
      assert.ok(evts.data.events.some((e) => e.type === 'coordinator.reconcile_on_restart'));
    });

    await runCase('MCP stdio 端到端测试（JSONL + Content-Length + 只读拒绝 + 停服报错不崩溃）', async () => {
      const mcpClient = new McpStdioClient({
        coordinatorUrl: restartedCoordinator.url,
        token: readOnlyToken,
        framing: 'jsonl',
      });
      try {
        const initRes = await mcpClient.request('initialize', {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'test-protocol', version: '0.1.0' },
        });
        assert.equal(initRes.protocolVersion, '2025-03-26');
        mcpClient.notify('notifications/initialized');

        const pingRes = await mcpClient.request('ping');
        assert.deepEqual(pingRes, {});

        const toolsRes = await mcpClient.request('tools/list');
        const toolNames = toolsRes.tools.map((t) => t.name).sort();
        assert.deepEqual(toolNames, [
          'fleet_delegate',
          'fleet_get_result',
          'fleet_get_task',
          'fleet_list_nodes',
          'fleet_request_human_decision',
          'fleet_send_message',
        ]);

        const listRes = await mcpClient.request('tools/call', {
          name: 'fleet_list_nodes',
          arguments: {},
        });
        assert.notEqual(listRes.isError, true);
        const listData = JSON.parse(listRes.content[0].text);
        assert.equal(listData.nodes.length, 1);

        const denyRes = await mcpClient.request('tools/call', {
          name: 'fleet_delegate',
          arguments: {
            nodeId: 'node-win-local',
            repoId: 'fixture/pagination',
            baseCommit,
            objective: 'ro token delegate should fail',
          },
        });
        assert.equal(denyRes.isError, true);
        const denyData = JSON.parse(denyRes.content[0].text);
        assert.equal(denyData.status, 403);
        assert.equal(denyData.error.code, 'ERR_FORBIDDEN_ACTION');

        // 停服后再次调用：明确报错但不崩溃
        finalMetrics = restartedCoordinator.getMetrics();
        await restartedCoordinator.close();
        restartedCoordinator = null;

        const downRes = await mcpClient.request('tools/call', {
          name: 'fleet_list_nodes',
          arguments: {},
        });
        assert.equal(downRes.isError, true);
        const downData = JSON.parse(downRes.content[0].text);
        assert.ok(['ERR_COORDINATOR_UNREACHABLE', 'ERR_COORDINATOR_TIMEOUT'].includes(downData.error.code));

        // 停服后 ping 依然正常，证明进程未崩溃
        const pingAfterDown = await mcpClient.request('ping');
        assert.deepEqual(pingAfterDown, {});
      } finally {
        await mcpClient.close();
      }

      // 额外验证 Content-Length 帧格式兼容
      const mcpCL = new McpStdioClient({
        coordinatorUrl: 'http://127.0.0.1:1',
        token: readOnlyToken,
        framing: 'content-length',
      });
      try {
        const initCL = await mcpCL.request('initialize', {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'test-cl', version: '0.1.0' },
        });
        assert.equal(initCL.protocolVersion, '2024-11-05');
        const listCL = await mcpCL.request('tools/list');
        assert.equal(listCL.tools.length, 6);
      } finally {
        await mcpCL.close();
      }
    });
  } catch (err) {
    runError = err;
  } finally {
    if (coordinator) await coordinator.close().catch(() => {});
    if (restartedCoordinator) await restartedCoordinator.close().catch(() => {});
    for (const child of trackedChildren) {
      if (child.exitCode === null && child.signalCode === null && child.pid) {
        await killProcessTree(child.pid);
        await waitForExit(child, 2000);
      }
    }
    if (workspace) {
      safeCleanupWorkspace(workspace, { localDir });
    }
  }

  const finalLocalEntries = listDirEntriesSorted(localDir);
  const finalMainSnapshot = captureRepoSnapshot(projectRoot);
  const localDelta = finalLocalEntries.filter((e) => !initialLocalEntries.includes(e));
  const ownResidualEntries = localDelta.filter(
    (e) => e === workspace?.dirName || e.startsWith('proto-'),
  );
  const otherConcurrentEntries = localDelta.filter(
    (e) => !ownResidualEntries.includes(e),
  );
  const workspaceRemoved = workspace ? !fs.existsSync(workspace.baseDir) : true;
  const mainRepoUnchanged =
    finalMainSnapshot.head === initialMainSnapshot.head &&
    finalMainSnapshot.status === initialMainSnapshot.status;

  const report = {
    ok:
      runError === null &&
      workspaceRemoved &&
      ownResidualEntries.length === 0 &&
      mainRepoUnchanged,
    passedCount: results.length,
    cases: results,
    metrics: finalMetrics
      ? {
          idleModelCalls: finalMetrics.idleModelCalls,
          dispatchCount: finalMetrics.dispatchCount,
          avgDispatchMs: finalMetrics.avgDispatchMs,
          maxDispatchMs: finalMetrics.maxDispatchMs,
          reconciledOnRestart: finalMetrics.reconciledOnRestart,
          rssBytes: finalMetrics.memoryUsage.rss,
        }
      : null,
    cleanup: {
      workspaceDir: workspace?.dirName ?? null,
      workspaceRemoved,
      ownResidualEntries,
      otherConcurrentEntries,
      mainRepoUnchanged,
    },
    error: runError ? { message: runError.message, stack: runError.stack } : null,
  };

  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  if (!report.ok) {
    process.exitCode = 1;
  }
}

main();
