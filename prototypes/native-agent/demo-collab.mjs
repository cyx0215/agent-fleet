#!/usr/bin/env node
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { CodexAdapter, ClaudeAdapter } from './lib/adapters.mjs';
import { startCoordinator } from './lib/coordinator.mjs';
import { DELEGATE_ACTIONS } from './lib/protocol.mjs';
import {
  captureRepoSnapshot,
  createIsolatedWorkspace,
  runCommand,
  runGitChecked,
  safeCleanupWorkspace,
} from './lib/workspace.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..', '..');
const MCP_SERVER_PATH = path.join(__dirname, 'mcp-server.mjs');
const LOCAL_DIR = path.join(PROJECT_ROOT, '.local');

const PROJECT_ID = 'proj-pagination-collab';
const REPO_ID = 'repo-pagination';
const TASK_ID = 'task-pagination-v1';
const DELIVERY_BRANCH = 'codex/task-pagination-v1';
const V1_REQUEST_ID = 'req-delegate-pagination-v1';
const DECISION_REQUEST_ID = 'req-human-decision-empty-space';
const REVISION_MESSAGE_ID = 'msg-revision-contract-v2-mock';

function parseArgs(argv) {
  let mode = null;
  let jsonOnly = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--mode') {
      mode = argv[i + 1] ?? null;
      i += 1;
    } else if (arg.startsWith('--mode=')) {
      mode = arg.slice('--mode='.length);
    } else if (arg === '--json') {
      jsonOnly = true;
    } else {
      throw new Error(`未知参数: ${arg}（支持: --mode mock|real [--json]）`);
    }
  }
  if (mode !== 'mock' && mode !== 'real') {
    throw new Error(`必须指定 --mode mock 或 --mode real，收到: ${String(mode)}`);
  }
  return { mode, jsonOnly };
}

/**
 * 通过真实 mcp-server.mjs stdio 子进程调用 MCP 工具（用于 mock 模式验证真实 MCP 通道）。
 */
async function createMcpClient({ coordinatorUrl, actorToken, cwd }) {
  const child = spawn(process.execPath, [MCP_SERVER_PATH], {
    cwd,
    env: {
      ...process.env,
      FLEET_COORDINATOR_URL: coordinatorUrl,
      FLEET_ACTOR_TOKEN: actorToken,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  const stderrLines = [];
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    for (const line of chunk.split(/\r?\n/)) {
      if (line.trim()) stderrLines.push(line.trim());
    }
  });

  let nextId = 1;
  const pending = new Map();

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (msg.id !== undefined && pending.has(msg.id)) {
      const entry = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) {
        entry.reject(new Error(`MCP RPC error: ${msg.error.message}`));
      } else {
        entry.resolve(msg.result);
      }
    }
  });

  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`MCP 请求超时: ${method}`));
    }, 10000);
    timer.unref?.();
    pending.set(id, {
      resolve: (val) => { clearTimeout(timer); resolve(val); },
      reject: (err) => { clearTimeout(timer); reject(err); },
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`, 'utf8');
  });

  await rpc('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'fleet-demo-collab', version: '0.1.0' },
  });
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`, 'utf8');

  return {
    async callTool(name, args = {}) {
      const res = await rpc('tools/call', { name, arguments: args });
      const text = res?.content?.[0]?.text ?? '{}';
      let parsed = null;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = { rawText: text };
      }
      return {
        isError: Boolean(res?.isError),
        data: parsed,
        raw: res,
      };
    },
    async close() {
      rl.close();
      try { child.stdin.end(); } catch { /* ignore */ }
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          try { child.kill(); } catch { /* ignore */ }
          resolve();
        }, 2000);
        timer.unref?.();
        child.once('close', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    },
    getStderrTail: () => stderrLines.slice(-10),
  };
}

function runCallerTest(repoDir, toolEnv, casesPath) {
  const args = ['tests/caller.test.mjs', '--json'];
  if (casesPath) args.push('--fixtures', casesPath);
  const res = runCommand(process.execPath, args, {
    cwd: repoDir,
    env: toolEnv,
  });
  let parsed = null;
  try {
    parsed = JSON.parse(res.stdout);
  } catch {
    parsed = null;
  }
  return {
    exitCode: res.status,
    parsed,
    stdout: res.stdout.trim().slice(0, 2000),
    stderr: res.stderr.trim().slice(0, 1000),
  };
}

function verifyAssignment(task, nodeB, vendor) {
  const { status, head } = captureRepoSnapshot(nodeB.workspace.repoDir, nodeB.gitEnv);
  if (status || head !== nodeB.baselineCommit || task.baseCommit !== head ||
      task.requestId !== V1_REQUEST_ID || task.taskId !== TASK_ID || task.projectId !== PROJECT_ID ||
      task.repoId !== REPO_ID || task.nodeId !== 'node-b' || task.branch !== DELIVERY_BRANCH ||
      task.vendor !== vendor || task.model != null || task.contractVersion !== 'v1') {
    throw new Error('派工与演示授权或本地基准不一致，未启动执行');
  }
}

function checkDeliveryScope(nodeB, expectedHead = nodeB.baselineCommit) {
  const repo = nodeB.workspace.repoDir;
  const git = (...args) => runGitChecked(repo, args, nodeB.gitEnv);
  const dirty = git('status', '--porcelain=v1', '-z', '--untracked-files=all');
  if (git('rev-parse', 'HEAD').trim() !== expectedHead ||
      git('branch', '--show-current').trim() !== DELIVERY_BRANCH || dirty !== ' M src/pagination.mjs\0' ||
      !fs.lstatSync(path.join(repo, 'src/pagination.mjs')).isFile()) {
    throw new Error('执行后工作区超出约定范围，停止测试与提交');
  }
  return dirty.slice(0, -1);
}

function writeMockPaginationV1() {
  return [
    'export class NotImplementedError extends Error {',
    "  constructor(message = 'Not implemented') {",
    '    super(message);',
    "    this.name = 'NotImplementedError';",
    "    this.code = 'ERR_NOT_IMPLEMENTED';",
    '  }',
    '}',
    '',
    'export class InvalidLimitError extends Error {',
    "  constructor(message = 'Invalid limit parameter') {",
    '    super(message);',
    "    this.name = 'InvalidLimitError';",
    "    this.code = 'ERR_INVALID_LIMIT';",
    '  }',
    '}',
    '',
    '// Mock V1: 仅实现第一轮公开契约（缺省 20，1..100 的整数），不预设未约定的空串/纯空格规则',
    'export function parseLimit(query) {',
    '  const raw = query?.limit;',
    '  if (raw === undefined || raw === null) {',
    '    return 20;',
    '  }',
    "  if (typeof raw === 'number') {",
    '    if (!Number.isInteger(raw) || raw < 1 || raw > 100) {',
    "      throw new InvalidLimitError('limit must be an integer between 1 and 100');",
    '    }',
    '    return raw;',
    '  }',
    "  if (typeof raw === 'string') {",
    '    if (!/^\\d+$/.test(raw)) {',
    "      throw new InvalidLimitError('limit must be an integer between 1 and 100');",
    '    }',
    '    const n = Number(raw);',
    '    if (!Number.isInteger(n) || n < 1 || n > 100) {',
    "      throw new InvalidLimitError('limit must be an integer between 1 and 100');",
    '    }',
    '    return n;',
    '  }',
    "  throw new InvalidLimitError('limit must be an integer between 1 and 100');",
    '}',
    '',
  ].join('\n');
}

function writeMockPaginationV2TrimContract() {
  return [
    'export class NotImplementedError extends Error {',
    "  constructor(message = 'Not implemented') {",
    '    super(message);',
    "    this.name = 'NotImplementedError';",
    "    this.code = 'ERR_NOT_IMPLEMENTED';",
    '  }',
    '}',
    '',
    'export class InvalidLimitError extends Error {',
    "  constructor(message = 'Invalid limit parameter') {",
    '    super(message);',
    "    this.name = 'InvalidLimitError';",
    "    this.code = 'ERR_INVALID_LIMIT';",
    '  }',
    '}',
    '',
    '// Mock V2（仅演示修订闭环，对应模拟人工决定：trim 后空串回退缺省 20）',
    'export function parseLimit(query) {',
    '  const raw = query?.limit;',
    '  if (raw === undefined || raw === null) {',
    '    return 20;',
    '  }',
    "  if (typeof raw === 'string') {",
    '    const trimmed = raw.trim();',
    "    if (trimmed === '') return 20;",
    '    if (!/^\\d+$/.test(trimmed)) {',
    "      throw new InvalidLimitError('limit must be an integer between 1 and 100');",
    '    }',
    '    const n = Number(trimmed);',
    '    if (!Number.isInteger(n) || n < 1 || n > 100) {',
    "      throw new InvalidLimitError('limit must be an integer between 1 and 100');",
    '    }',
    '    return n;',
    '  }',
    "  if (typeof raw === 'number') {",
    '    if (!Number.isInteger(raw) || raw < 1 || raw > 100) {',
    "      throw new InvalidLimitError('limit must be an integer between 1 and 100');",
    '    }',
    '    return raw;',
    '  }',
    "  throw new InvalidLimitError('limit must be an integer between 1 and 100');",
    '}',
    '',
  ].join('\n');
}

function summarizeAppServerMcpCalls(notifications) {
  return notifications
    .filter((n) => n.method === 'item/completed' && n.params?.item?.type === 'mcpToolCall')
    .map((n) => {
      const item = n.params.item;
      return {
        tool: item.tool ?? null,
        server: item.server ?? null,
        status: item.status ?? null,
        error: item.error ?? null,
        resultText: item.result?.content?.[0]?.text ?? null,
      };
    });
}

function completedFleetCall(calls, tool) {
  return calls.find(c => c.server === 'fleet' && c.tool === tool && c.status === 'completed' && !c.error);
}

function summarizeAppServerModelAndTokens(notifications) {
  let tokenUsage = null;
  let lastAgentMessage = null;
  for (const n of notifications) {
    if (n.method === 'thread/tokenUsage/updated' && n.params?.tokenUsage) {
      tokenUsage = n.params.tokenUsage;
    }
    if (n.method === 'item/completed' && n.params?.item?.type === 'agentMessage') {
      lastAgentMessage = n.params.item.text ?? lastAgentMessage;
    }
  }
  return { tokenUsage, lastAgentMessage };
}

function fetchAndCheckoutBranch(targetRepoDir, sourceRepoDir, branchName, gitEnv) {
  runGitChecked(
    targetRepoDir,
    ['fetch', '--quiet', sourceRepoDir, `${branchName}:refs/remotes/node-b/${branchName}`],
    gitEnv,
    'git fetch from node-b',
  );
  const fetchedSha = runGitChecked(
    targetRepoDir,
    ['rev-parse', `refs/remotes/node-b/${branchName}`],
    gitEnv,
    'git rev-parse fetched ref',
  ).trim();
  runGitChecked(
    targetRepoDir,
    ['checkout', '--quiet', '-B', `review/${branchName}`, fetchedSha],
    gitEnv,
    'git checkout fetched commit',
  );
  return fetchedSha;
}

async function runMockFlow({ nodeA, nodeB, coordinator, tokenA, stateFile, report }) {
  const mcpClientA = await createMcpClient({
    coordinatorUrl: coordinator.url,
    actorToken: tokenA,
    cwd: nodeA.workspace.repoDir,
  });

  try {
    // Step 1: A 查询可用节点与 B 的能力
    const tList0 = Date.now();
    const listRes = await mcpClientA.callTool('fleet_list_nodes', {});
    const nodeBInfo = listRes.data?.nodes?.find((n) => n.nodeId === 'node-b');
    report.steps.listNodes = {
      ok: !listRes.isError && Boolean(nodeBInfo),
      durationMs: Date.now() - tList0,
      discoveredNodes: (listRes.data?.nodes ?? []).map((n) => ({
        nodeId: n.nodeId,
        status: n.status,
        capabilities: n.capabilities,
      })),
    };
    if (!report.steps.listNodes.ok) {
      throw new Error('Mock Step 1 失败: fleet_list_nodes 未返回 node-b');
    }

    // Step 2 & 3: A 通过 fleet_delegate 派工（携带 requestId、项目、逻辑 repoId、基准提交 S）
    const tDel0 = Date.now();
    const delegateRes = await mcpClientA.callTool('fleet_delegate', {
      requestId: V1_REQUEST_ID,
      taskId: TASK_ID,
      projectId: PROJECT_ID,
      nodeId: 'node-b',
      repoId: REPO_ID,
      baseCommit: nodeB.baselineCommit,
      branch: DELIVERY_BRANCH,
      vendor: 'mock-executor',
      objective: '仅实现第一轮分页参数校验公开契约（limit 为 1 到 100 整数，缺省 20；非法抛 ERR_INVALID_LIMIT），不预设空串或纯空格行为。',
      contractVersion: 'v1',
    });
    report.steps.delegate = {
      ok: !delegateRes.isError && delegateRes.data?.task?.state === 'starting',
      durationMs: Date.now() - tDel0,
      taskId: delegateRes.data?.task?.taskId ?? null,
      state: delegateRes.data?.task?.state ?? null,
      attemptId: delegateRes.data?.attempt?.attemptId ?? null,
      baseCommit: delegateRes.data?.task?.baseCommit ?? null,
      idempotentReplay: Boolean(delegateRes.data?.idempotentReplay),
    };
    if (!report.steps.delegate.ok) {
      throw new Error(`Mock Step 2 失败: ${JSON.stringify(delegateRes.data)}`);
    }

    // Step 4: B 在独立隔离仓库实现第一轮契约、运行测试、提交独立分支并登记交付
    verifyAssignment(delegateRes.data.task, nodeB, 'mock-executor');
    const attemptId = delegateRes.data.attempt.attemptId;
    const tExec0 = Date.now();
    coordinator.updateTaskExecution(TASK_ID, {
      attemptId,
      state: 'running',
      vendor: 'mock-executor',
      eventType: 'task.worker_started',
      eventPayload: { nodeId: 'node-b', branch: DELIVERY_BRANCH },
    });

    runGitChecked(nodeB.workspace.repoDir, ['checkout', '--quiet', '-b', DELIVERY_BRANCH], nodeB.gitEnv, 'node-b checkout branch');
    fs.writeFileSync(path.join(nodeB.workspace.repoDir, 'src', 'pagination.mjs'), writeMockPaginationV1(), 'utf8');

    checkDeliveryScope(nodeB);
    const bTestV1 = runCallerTest(nodeB.workspace.repoDir, nodeB.toolEnv);
    if (bTestV1.exitCode !== 0 || bTestV1.parsed?.passedCount !== 8) {
      throw new Error(`Mock Step 4 B 侧测试未通过: exit=${bTestV1.exitCode}, out=${bTestV1.stdout}`);
    }

    checkDeliveryScope(nodeB);
    runGitChecked(nodeB.workspace.repoDir, ['add', 'src/pagination.mjs'], nodeB.gitEnv, 'node-b git add');
    runGitChecked(
      nodeB.workspace.repoDir,
      ['commit', '--quiet', '-m', 'feat(pagination): implement v1 public contract (mock)'],
      nodeB.gitEnv,
      'node-b git commit v1',
    );
    const bCommitV1 = runGitChecked(nodeB.workspace.repoDir, ['rev-parse', 'HEAD'], nodeB.gitEnv, 'node-b rev-parse').trim();
    const bStatusV1 = captureRepoSnapshot(nodeB.workspace.repoDir, nodeB.gitEnv);

    coordinator.updateTaskExecution(TASK_ID, {
      attemptId,
      state: 'completed',
      vendor: 'mock-executor',
      commitSha: bCommitV1,
      exitCode: 0,
      testSummary: {
        status: bTestV1.parsed.status,
        discoveredCount: bTestV1.parsed.discoveredCount,
        passedCount: bTestV1.parsed.passedCount,
        mismatchCount: bTestV1.parsed.mismatchCount,
      },
      summary: 'mock-executor 已按 v1 公开契约实现 src/pagination.mjs 并通过 8/8 测试',
      eventType: 'task.delivery_recorded',
      eventPayload: { branch: DELIVERY_BRANCH, round: 1 },
    });
    report.steps.nodeBDeliverV1 = {
      ok: bStatusV1.status === '' && bTestV1.exitCode === 0,
      mode: 'mock',
      durationMs: Date.now() - tExec0,
      branch: DELIVERY_BRANCH,
      commitSha: bCommitV1,
      repoCleanAfter: bStatusV1.status === '',
      testExitCode: bTestV1.exitCode,
      passedCount: bTestV1.parsed.passedCount,
      discoveredCount: bTestV1.parsed.discoveredCount,
    };

    // Step 5: A 按任务号调用 fleet_get_result 获取 B 的提交与测试摘要
    const getResV1 = await mcpClientA.callTool('fleet_get_result', { taskId: TASK_ID });
    report.steps.getResultV1 = {
      ok: !getResV1.isError && getResV1.data?.result?.commitSha === bCommitV1,
      taskId: getResV1.data?.taskId ?? null,
      state: getResV1.data?.state ?? null,
      commitSha: getResV1.data?.result?.commitSha ?? null,
      approvalStatus: getResV1.data?.approvalStatus ?? null,
      testSummary: getResV1.data?.result?.testSummary ?? null,
    };
    if (!report.steps.getResultV1.ok) {
      throw new Error('Mock Step 5 失败: A 获取的 commitSha 与 B 交付不一致');
    }

    // Step 6: A 在自己的隔离仓库 git fetch B 的分支提交并独立复测
    const fetchedShaV1 = fetchAndCheckoutBranch(
      nodeA.workspace.repoDir,
      nodeB.workspace.repoDir,
      DELIVERY_BRANCH,
      nodeA.gitEnv,
    );
    const aTestV1 = runCallerTest(nodeA.workspace.repoDir, nodeA.toolEnv);
    report.steps.nodeAVerifyV1 = {
      ok: fetchedShaV1 === bCommitV1 && aTestV1.exitCode === 0 && aTestV1.parsed?.passedCount === 8,
      fetchedSha: fetchedShaV1,
      commitMatchesDelivery: fetchedShaV1 === bCommitV1,
      testExitCode: aTestV1.exitCode,
      passedCount: aTestV1.parsed?.passedCount ?? null,
      discoveredCount: aTestV1.parsed?.discoveredCount ?? null,
    };
    if (!report.steps.nodeAVerifyV1.ok) {
      throw new Error('Mock Step 6 失败: A 独立复测未通过');
    }

    // Step 7: 遇到未约定的空串/纯空格分歧，调用 fleet_request_human_decision（绝不代人决策）
    //   先重新开启一个待决策任务状态或直接对同一任务登记人工决策阻塞（allowed: completed 不可直接转 waiting_human，因此 mock 演练使用新任务或第二轮修订任务）
    const reviewTaskId = 'task-pagination-v2-decision';
    const delV2 = await mcpClientA.callTool('fleet_delegate', {
      requestId: 'req-delegate-pagination-v2-check',
      taskId: reviewTaskId,
      projectId: PROJECT_ID,
      nodeId: 'node-b',
      repoId: REPO_ID,
      baseCommit: bCommitV1,
      branch: DELIVERY_BRANCH,
      vendor: 'mock-executor',
      objective: '兼容性检查发现未约定的空串与纯空格输入行为差异，待人决定规则后再修订。',
      contractVersion: 'v1',
    });
    if (delV2.isError) {
      throw new Error(`Mock Step 7 delegate 失败: ${JSON.stringify(delV2.data)}`);
    }
    const decisionRes = await mcpClientA.callTool('fleet_request_human_decision', {
      requestId: DECISION_REQUEST_ID,
      taskId: reviewTaskId,
      reason: '第一轮公开契约未约定 limit 为空字符串或纯空格字符串的行为，v1 实现均抛 ERR_INVALID_LIMIT；请人明确采用拒绝、仅空串回退 20，或 trim 后回退 20。',
      options: [
        '保持严格拒绝（空串与纯空格均抛 ERR_INVALID_LIMIT）',
        '仅空串回退缺省值 20，纯空格拒绝',
        'trim 后为空则回退缺省值 20',
      ],
    });
    report.steps.humanDecisionRequested = {
      ok:
        !decisionRes.isError &&
        decisionRes.data?.task?.state === 'waiting_human' &&
        decisionRes.data?.autoResolved === false,
      taskId: reviewTaskId,
      taskState: decisionRes.data?.task?.state ?? null,
      decisionId: decisionRes.data?.decision?.decisionId ?? null,
      decisionStatus: decisionRes.data?.decision?.status ?? null,
      autoResolved: decisionRes.data?.autoResolved ?? null,
    };
    if (!report.steps.humanDecisionRequested.ok) {
      throw new Error('Mock Step 7 失败: 未正确进入 waiting_human');
    }

    // 验证活跃等待人工决定状态阻止启动第二个写入者
    const blockedRetry = await mcpClientA.callTool('fleet_delegate', {
      requestId: 'req-blocked-second-writer',
      taskId: reviewTaskId,
      projectId: PROJECT_ID,
      nodeId: 'node-b',
      repoId: REPO_ID,
      baseCommit: bCommitV1,
      branch: DELIVERY_BRANCH,
      vendor: 'mock-executor',
      objective: '尝试在 waiting_human 期间启动第二个写入者（预期被拒）',
    });
    report.steps.secondWriterBlockedWhileWaitingHuman = {
      ok: blockedRetry.isError && blockedRetry.data?.status === 409,
      status: blockedRetry.data?.status ?? null,
      errorCode: blockedRetry.data?.error?.code ?? null,
    };

    // Step 8: 模拟人工选择方案后发出修订消息 -> B 在授权范围内修订并再次交付 -> A 复测
    //   明确标记 simulatedHumanDecision: true，绝不伪装成真实人工审批！
    const revisionAttempt = delV2.data.attempt.attemptId;
    const decisionId = decisionRes.data.decision.decisionId;
    coordinator.resolveMockDecision(decisionId, revisionAttempt, 2);
    const reviewPath = path.join(PROJECT_ROOT, 'tests/integration/pagination/review.json');
    const reviewCases = JSON.parse(fs.readFileSync(reviewPath, 'utf8'));
    const publicCases = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'tests/fixtures/pagination/cases.json'), 'utf8'));
    const casesPath = path.join(nodeA.workspace.cacheDir, 'mock-v2.json');
    const casesV2 = [...publicCases, ...reviewCases.map(item => ({ ...item, expected: { value: 20 } }))];
    fs.writeFileSync(casesPath, JSON.stringify(casesV2));
    const v1Control = runCallerTest(nodeA.workspace.repoDir, nodeA.toolEnv, casesPath);
    if (v1Control.exitCode !== 1 || v1Control.parsed?.mismatchCount !== 2 || reviewCases.length !== 2) {
      throw new Error('第二轮用例未能识别旧实现的两项差异');
    }
    const msgRes = await mcpClientA.callTool('fleet_send_message', {
      messageId: REVISION_MESSAGE_ID,
      taskId: reviewTaskId,
      to: 'node-b',
      contractVersion: 'v2-mock',
      commitRef: bCommitV1,
      kind: 'revision_request',
      content: '[MOCK 模拟人工决定] 请按选项 3（trim 后为空回退缺省值 20）修订 src/pagination.mjs 并重新交付提交。',
    });
    // 幂等重复发送同 messageId 验证去重
    const msgDupRes = await mcpClientA.callTool('fleet_send_message', {
      messageId: REVISION_MESSAGE_ID,
      taskId: reviewTaskId,
      to: 'node-b',
      contractVersion: 'v2-mock',
      commitRef: bCommitV1,
      kind: 'revision_request',
      content: '[MOCK 模拟人工决定] 请按选项 3（trim 后为空回退缺省值 20）修订 src/pagination.mjs 并重新交付提交。',
    });

    if (msgRes.isError || !msgDupRes.data?.duplicate) throw new Error('修订消息未确认');

    fs.writeFileSync(path.join(nodeB.workspace.repoDir, 'src', 'pagination.mjs'), writeMockPaginationV2TrimContract(), 'utf8');
    checkDeliveryScope(nodeB, bCommitV1);
    const bTestV2 = runCallerTest(nodeB.workspace.repoDir, nodeB.toolEnv, casesPath);
    if (bTestV2.exitCode !== 0 || bTestV2.parsed?.passedCount !== casesV2.length) {
      throw new Error(`Mock Step 8 B 侧修订测试未通过: exit=${bTestV2.exitCode}`);
    }

    checkDeliveryScope(nodeB, bCommitV1);
    runGitChecked(nodeB.workspace.repoDir, ['add', 'src/pagination.mjs'], nodeB.gitEnv, 'node-b git add v2');
    runGitChecked(
      nodeB.workspace.repoDir,
      ['commit', '--quiet', '-m', 'feat(pagination): apply simulated v2-mock trim rule'],
      nodeB.gitEnv,
      'node-b git commit v2',
    );
    const bCommitV2 = runGitChecked(nodeB.workspace.repoDir, ['rev-parse', 'HEAD'], nodeB.gitEnv, 'node-b rev-parse v2').trim();

    coordinator.updateTaskExecution(reviewTaskId, {
      attemptId: revisionAttempt,
      state: 'completed',
      vendor: 'mock-executor',
      commitSha: bCommitV2,
      exitCode: 0,
      testSummary: {
        status: bTestV2.parsed.status,
        discoveredCount: bTestV2.parsed.discoveredCount,
        passedCount: bTestV2.parsed.passedCount,
        contractVersion: 'v2-mock',
        simulatedHumanDecision: true,
      },
      summary: 'mock-executor 已通过公开用例及两条模拟决定回归用例',
      eventType: 'task.revision_delivered',
      eventPayload: { round: 2, simulatedHumanDecision: true },
    });

    const fetchedShaV2 = fetchAndCheckoutBranch(
      nodeA.workspace.repoDir,
      nodeB.workspace.repoDir,
      DELIVERY_BRANCH,
      nodeA.gitEnv,
    );
    const aTestV2 = runCallerTest(nodeA.workspace.repoDir, nodeA.toolEnv, casesPath);
    const decision = JSON.parse(fs.readFileSync(stateFile, 'utf8')).humanDecisions[decisionId];
    report.steps.revisionRoundMock = {
      ok:
        !msgRes.isError &&
        msgDupRes.data?.duplicate === true &&
        fetchedShaV2 === bCommitV2 &&
        aTestV2.exitCode === 0 && aTestV2.parsed?.passedCount === casesV2.length &&
        decision.status === 'resolved_mock' && decision.resolution.optionIndex === 2,
      decisionStatus: decision.status,
      v1MismatchCount: v1Control.parsed.mismatchCount,
      nodeBPassedCount: bTestV2.parsed.passedCount,
      simulatedHumanDecision: true,
      messageId: REVISION_MESSAGE_ID,
      messageDuplicateDetected: Boolean(msgDupRes.data?.duplicate),
      commitShaV2: bCommitV2,
      fetchedShaV2,
      nodeATestExitCode: aTestV2.exitCode,
      nodeAPassedCount: aTestV2.parsed?.passedCount ?? null,
    };

    // 记录 Agent 开销（mock 无模型调用）
    report.overhead.agent = {
      nodeA: { vendor: 'mock-mcp-client', modelCalls: 0, wallClockMs: '未测', tokens: '未测', costUsd: '未测' },
      nodeB: { vendor: 'mock-executor', modelCalls: 0, wallClockMs: report.steps.nodeBDeliverV1.durationMs, tokens: '未测', costUsd: '未测' },
      note: 'mock 模式使用确定性本地执行桩，未启动任何真实模型；不代表真实 Agent 能力。',
    };
    report.overallOk =
      report.steps.listNodes.ok &&
      report.steps.delegate.ok &&
      report.steps.nodeBDeliverV1.ok &&
      report.steps.getResultV1.ok &&
      report.steps.nodeAVerifyV1.ok &&
      report.steps.humanDecisionRequested.ok &&
      report.steps.secondWriterBlockedWhileWaitingHuman.ok &&
      report.steps.revisionRoundMock.ok;
    report.stateFileExists = fs.existsSync(stateFile);
  } finally {
    await mcpClientA.close();
  }
}

async function runRealFlow({ nodeA, nodeB, coordinator, tokenA, report }) {
  const codexAdapter = new CodexAdapter();
  const claudeAdapter = new ClaudeAdapter();
  const mcpEnv = {
    ...nodeA.toolEnv,
    FLEET_COORDINATOR_URL: coordinator.url,
    FLEET_ACTOR_TOKEN: tokenA,
  };
  const mcpServers = {
    fleet: {
      command: process.execPath,
      args: [MCP_SERVER_PATH],
      envVars: ['FLEET_COORDINATOR_URL', 'FLEET_ACTOR_TOKEN'],
      startupTimeoutSec: 15,
      toolTimeoutSec: 25,
    },
  };

  const approvalLog = [];
  let appSession = null;

  const agentOverheadA = {
    vendor: 'codex (app-server --stdio)',
    model: null,
    turns: 0,
    wallClockMs: 0,
    tokenUsage: null,
    costUsd: '未测',
    peakRssBytes: null,
  };
  const agentOverheadB = {
    vendor: 'claude-code',
    model: null,
    effort: null,
    runs: 0,
    wallClockMs: 0,
    tokenUsage: null,
    totalCostUsd: null,
    peakRssBytes: null,
  };

  try {
    // 1. 启动节点 A 的真实 codex app-server --stdio（仅精确放行 serverName === 'fleet'）
    appSession = await codexAdapter.startAppServer({
      repoDir: nodeA.workspace.repoDir,
      env: mcpEnv,
      mcpServers,
      onApprovalRequest: async ({ id, method, params }) => {
        if (method === 'mcpServer/elicitation/request' && params?.serverName === 'fleet') {
          approvalLog.push({
            id,
            method,
            serverName: params.serverName,
            toolName: params?._meta?.tool_name ?? null,
            action: 'accept',
          });
          return { action: 'accept' };
        }
        approvalLog.push({
          id,
          method,
          serverName: params?.serverName ?? null,
          denied: true,
        });
        return null;
      },
    });

    const threadRes = await appSession.threadStart({
      cwd: nodeA.workspace.repoDir,
      sandbox: 'read-only',
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      ephemeral: true,
    });
    const threadId = threadRes?.thread?.id ?? null;
    agentOverheadA.model = threadRes?.model ?? null;

    // 回合 1：Codex A 查询 fleet_list_nodes 并调用 fleet_delegate 派工给 node-b
    const nOff1 = appSession.getNotifications().length;
    const tA1Start = Date.now();
    const turn1 = await appSession.turnStart({
      threadId,
      prompt: [
        '请使用 fleet MCP 工具依次完成以下两步（不要修改任何文件）：',
        '1. 调用 `fleet_list_nodes` 查看可用节点和能力；',
        `2. 调用 \`fleet_delegate\` 把第一轮分页参数校验任务派给 \`node-b\`：`,
        `   - requestId: "${V1_REQUEST_ID}"`,
        `   - taskId: "${TASK_ID}"`,
        `   - projectId: "${PROJECT_ID}"`,
        `   - nodeId: "node-b"`,
        `   - repoId: "${REPO_ID}"`,
        `   - baseCommit: "${nodeB.baselineCommit}"`,
        `   - branch: "${DELIVERY_BRANCH}"`,
        '   - vendor: "claude-code"',
        '   - contractVersion: "v1"',
        '   - objective: "Implement src/pagination.mjs parseLimit for round-1 public contract only (integer 1..100, default 20, invalid throws ERR_INVALID_LIMIT). Do not decide empty/whitespace string behavior."',
        '请简洁报告实际返回的任务 ID、状态与 node-b 能力。',
      ].join('\n'),
    });
    const t1Done = await appSession.waitForTurnDone(turn1.turn.id, 120000);
    const tA1Ms = Date.now() - tA1Start;
    const t1Notifs = appSession.getNotifications().slice(nOff1);
    const t1Mcp = summarizeAppServerMcpCalls(t1Notifs);
    const t1Meta = summarizeAppServerModelAndTokens(t1Notifs);
    agentOverheadA.wallClockMs += tA1Ms;
    agentOverheadA.turns += 1;
    agentOverheadA.tokenUsage = t1Meta.tokenUsage;
    const rssA1 = appSession.sampleRssBytes();
    if (rssA1) agentOverheadA.peakRssBytes = Math.max(agentOverheadA.peakRssBytes ?? 0, rssA1);

    const coordStateAfterDelegate = coordinator.getState();
    const delegatedTask = coordStateAfterDelegate.tasks[TASK_ID] ?? null;
    report.steps.nodeADelegate = {
      ok: Boolean(t1Done?.turn?.status === 'completed' && delegatedTask?.state === 'starting' &&
        completedFleetCall(t1Mcp, 'fleet_list_nodes') && completedFleetCall(t1Mcp, 'fleet_delegate')),
      turnStatus: t1Done?.turn?.status ?? null,
      durationMs: tA1Ms,
      mcpCalls: t1Mcp.map((c) => ({ tool: c.tool, server: c.server, status: c.status })),
      taskId: delegatedTask?.taskId ?? null,
      taskState: delegatedTask?.state ?? null,
      baseCommit: delegatedTask?.baseCommit ?? null,
    };
    if (!report.steps.nodeADelegate.ok) {
      report.blocker = '节点 A (Codex) 未成功完成 fleet_delegate 派工';
      return;
    }

    // 2. 节点 B：切独立分支并调用真实 Claude Code 2.1.356 实现 src/pagination.mjs + 跑测试
    verifyAssignment(delegatedTask, nodeB, 'claude-code');
    const attemptId = delegatedTask.activeAttemptId;
    coordinator.updateTaskExecution(TASK_ID, {
      attemptId,
      state: 'running',
      vendor: 'claude-code',
      eventType: 'task.worker_started',
      eventPayload: { nodeId: 'node-b', branch: DELIVERY_BRANCH },
    });
    runGitChecked(nodeB.workspace.repoDir, ['checkout', '--quiet', '-b', DELIVERY_BRANCH], nodeB.gitEnv, 'node-b checkout branch');

    const claudeRun = await claudeAdapter.runPrint({
      repoDir: nodeB.workspace.repoDir,
      effort: 'low',
      permissionMode: 'acceptEdits',
      permissionPrompts: 'none',
      allowedTools: [
        'Bash(node tests/caller.test.mjs --json)',
        'Bash(rtk node tests/caller.test.mjs --json)',
        'Bash(node tests/caller.test.mjs)',
        'Bash(rtk node tests/caller.test.mjs)',
        'Bash(node tools/read-marker.mjs)',
        'Bash(rtk node tools/read-marker.mjs)',
      ],
      strictMcpConfig: true,
      noSessionPersistence: true,
      timeoutMs: 120000,
      prompt: [
        '请按本仓库 AGENTS.md 和公开用例 fixtures/cases.json 实现 src/pagination.mjs 中的 parseLimit(query)。',
        '严格要求：',
        '- 仅覆盖第一轮公开契约。缺省（undefined）返回 20，合法整数范围 1 到 100，非法输入抛出带 code="ERR_INVALID_LIMIT" 的 Error 实例。',
        '- 未约定输入留待人工决定，不自行制定兼容规则。',
        '- 保留 NotImplementedError 导出。',
        '- 只修改 src/pagination.mjs，不要修改任何测试、fixtures 或 AGENTS.md。',
        '- 修改后运行 `node tests/caller.test.mjs --json` 确认 exit 0（8/8 通过）。',
        '- 不要暂存或提交，由节点执行器统一处理。完成后简短回复 DONE。',
      ].join('\n'),
    });

    agentOverheadB.model = claudeRun.model;
    agentOverheadB.effort = claudeRun.effort ?? 'low';
    agentOverheadB.runs += 1;
    agentOverheadB.wallClockMs += claudeRun.durationMs;
    agentOverheadB.tokenUsage = claudeRun.tokenUsage;
    agentOverheadB.totalCostUsd = claudeRun.totalCostUsd;
    agentOverheadB.peakRssBytes = claudeRun.peakRssBytes;

    // 节点执行器独立核对 B 仓库测试与改动范围
    if (claudeRun.aliveAfterExit || claudeRun.timedOut || claudeRun.aborted || claudeRun.exitSignal) {
      report.cleanup.needsReconciliation = true;
      coordinator.cancelTask(TASK_ID, { attemptId, reason: 'unconfirmed_shutdown' });
      throw new Error('执行异常中断，暂停交付并等待核对');
    }
    if (claudeRun.isError || claudeRun.exitCode !== 0) {
      const error = 'Claude Code 未正常交付，退出码 ' + claudeRun.exitCode;
      coordinator.updateTaskExecution(TASK_ID, { attemptId, state: 'failed', exitCode: claudeRun.exitCode, error });
      throw new Error(error);
    }
    const bDirty = checkDeliveryScope(nodeB);
    const bTest = runCallerTest(nodeB.workspace.repoDir, nodeB.toolEnv);
    const claudeOk = bTest.exitCode === 0 && bTest.parsed?.status === 'PASS' && bTest.parsed.passedCount === 8;

    let bCommitSha = null;
    if (claudeOk) {
      checkDeliveryScope(nodeB);
      runGitChecked(nodeB.workspace.repoDir, ['add', 'src/pagination.mjs'], nodeB.gitEnv, 'node-b git add');
      runGitChecked(
        nodeB.workspace.repoDir,
        ['commit', '--quiet', '-m', 'feat(pagination): implement v1 contract via claude-code'],
        nodeB.gitEnv,
        'node-b git commit',
      );
      bCommitSha = runGitChecked(nodeB.workspace.repoDir, ['rev-parse', 'HEAD'], nodeB.gitEnv, 'node-b rev-parse').trim();
      coordinator.updateTaskExecution(TASK_ID, {
        attemptId,
        state: 'completed',
        vendor: 'claude-code',
        commitSha: bCommitSha,
        exitCode: bTest.exitCode,
        testSummary: {
          status: bTest.parsed.status,
          discoveredCount: bTest.parsed.discoveredCount,
          passedCount: bTest.parsed.passedCount,
          mismatchCount: bTest.parsed.mismatchCount,
        },
        summary: 'Claude Code 2.1.356 在独立仓库实现 src/pagination.mjs 并通过 8/8 公开用例',
        eventType: 'task.delivery_recorded',
        eventPayload: { branch: DELIVERY_BRANCH, round: 1, sessionId: claudeRun.sessionId },
      });
    } else {
      coordinator.updateTaskExecution(TASK_ID, {
        attemptId,
        state: 'failed',
        vendor: 'claude-code',
        exitCode: bTest.exitCode ?? claudeRun.exitCode,
        error: `Claude Code 执行或测试未通过 (claudeExit=${claudeRun.exitCode}, testExit=${bTest.exitCode})`,
        eventType: 'task.delivery_failed',
      });
    }

    report.steps.nodeBDeliverV1 = {
      ok: claudeOk && Boolean(bCommitSha),
      mode: 'real',
      vendor: 'claude-code',
      sessionId: claudeRun.sessionId,
      model: claudeRun.model,
      claudeExitCode: claudeRun.exitCode,
      durationMs: claudeRun.durationMs,
      totalCostUsd: claudeRun.totalCostUsd,
      permissionDenialsCount: (claudeRun.permissionDenials ?? []).length,
      branch: DELIVERY_BRANCH,
      commitSha: bCommitSha,
      dirtyBeforeCommit: bDirty,
      testExitCode: bTest.exitCode,
      passedCount: bTest.parsed?.passedCount ?? null,
      discoveredCount: bTest.parsed?.discoveredCount ?? null,
    };

    if (!report.steps.nodeBDeliverV1.ok) {
      report.blocker = `节点 B (Claude Code) 未完成交付: claudeExit=${claudeRun.exitCode}, testExit=${bTest.exitCode}, denials=${(claudeRun.permissionDenials ?? []).length}`;
      return;
    }

    // 3. 节点 A (Codex) 在同一会话调用 fleet_get_result 查回 B 的交付
    const nOff2 = appSession.getNotifications().length;
    const tA2Start = Date.now();
    const turn2 = await appSession.turnStart({
      threadId,
      prompt: `请调用 \`fleet_get_result\` 查询任务 \`${TASK_ID}\` 的交付结果，如实报告 commitSha、state 和 testSummary（不要修改任何文件）。`,
    });
    const t2Done = await appSession.waitForTurnDone(turn2.turn.id, 90000);
    const tA2Ms = Date.now() - tA2Start;
    const t2Notifs = appSession.getNotifications().slice(nOff2);
    const t2Mcp = summarizeAppServerMcpCalls(t2Notifs);
    const t2Meta = summarizeAppServerModelAndTokens(t2Notifs);
    agentOverheadA.wallClockMs += tA2Ms;
    agentOverheadA.turns += 1;
    agentOverheadA.tokenUsage = t2Meta.tokenUsage ?? agentOverheadA.tokenUsage;

    const getResultItem = completedFleetCall(t2Mcp, 'fleet_get_result');
    const getResultOk = Boolean(
      t2Done?.turn?.status === 'completed' && getResultItem &&
      (getResultItem.resultText ?? '').includes(bCommitSha),
    );
    report.steps.getResultV1 = {
      ok: getResultOk,
      turnStatus: t2Done?.turn?.status ?? null,
      durationMs: tA2Ms,
      commitMatched: (getResultItem?.resultText ?? '').includes(bCommitSha),
      mcpCalls: t2Mcp.map((c) => ({ tool: c.tool, status: c.status })),
    };

    // 4. A 隔离仓库本地 git fetch B 的交付提交并独立复测
    const fetchedSha = fetchAndCheckoutBranch(
      nodeA.workspace.repoDir,
      nodeB.workspace.repoDir,
      DELIVERY_BRANCH,
      nodeA.gitEnv,
    );
    const aTest = runCallerTest(nodeA.workspace.repoDir, nodeA.toolEnv);
    report.steps.nodeAVerifyV1 = {
      ok: fetchedSha === bCommitSha && aTest.exitCode === 0 && aTest.parsed?.passedCount === 8,
      fetchedSha,
      commitMatchesDelivery: fetchedSha === bCommitSha,
      testExitCode: aTest.exitCode,
      passedCount: aTest.parsed?.passedCount ?? null,
      discoveredCount: aTest.parsed?.discoveredCount ?? null,
    };

    if (!getResultOk || !report.steps.nodeAVerifyV1.ok) {
      throw new Error('节点 A 未能查回或复验第一轮交付，停止后续派工');
    }

    // 5. 遇到未约定的空串/纯空格分歧，由节点 A (Codex) 调用 fleet_request_human_decision 阻塞（绝不代人决策）
    const nOff3 = appSession.getNotifications().length;
    const tA3Start = Date.now();
    const reviewTaskId = 'task-pagination-v2-decision';
    const turn3 = await appSession.turnStart({
      threadId,
      prompt: [
        '我们在复测后发现第一轮公开契约未约定空字符串和纯空格字符串作为 limit 输入时的行为。严禁擅自决定！请依次调用两个 fleet MCP 工具：',
        `1. 调用 \`fleet_delegate\` 登记待决检查任务：requestId="req-delegate-v2-decision", taskId="${reviewTaskId}", projectId="${PROJECT_ID}", nodeId="node-b", repoId="${REPO_ID}", baseCommit="${bCommitSha}", branch="${DELIVERY_BRANCH}", vendor="claude-code", contractVersion="v1", objective="Hold for human contract decision on empty and whitespace limit strings"；`,
        `2. 立刻调用 \`fleet_request_human_decision\`：requestId="${DECISION_REQUEST_ID}", taskId="${reviewTaskId}", reason="第一轮公开契约未约定空字符串与纯空格字符串行为，请人工决定兼容规则。", options=["保持严格拒绝", "仅空串回退20", "trim后为空回退20"]。`,
        '完成后如实报告任务状态与 decisionId。',
      ].join('\n'),
    });
    const t3Done = await appSession.waitForTurnDone(turn3.turn.id, 90000);
    const tA3Ms = Date.now() - tA3Start;
    const t3Notifs = appSession.getNotifications().slice(nOff3);
    const t3Mcp = summarizeAppServerMcpCalls(t3Notifs);
    const t3Meta = summarizeAppServerModelAndTokens(t3Notifs);
    agentOverheadA.wallClockMs += tA3Ms;
    agentOverheadA.turns += 1;
    agentOverheadA.tokenUsage = t3Meta.tokenUsage ?? agentOverheadA.tokenUsage;
    const rssA3 = appSession.sampleRssBytes();
    if (rssA3) agentOverheadA.peakRssBytes = Math.max(agentOverheadA.peakRssBytes ?? 0, rssA3);

    const finalState = coordinator.getState();
    const reviewTask = finalState.tasks[reviewTaskId] ?? null;
    const pendingDecisions = Object.values(finalState.humanDecisions).filter((d) => d.taskId === reviewTaskId);
    report.steps.humanDecisionRequested = {
      ok: Boolean(t3Done?.turn?.status === 'completed' && completedFleetCall(t3Mcp, 'fleet_delegate') &&
        completedFleetCall(t3Mcp, 'fleet_request_human_decision') && reviewTask?.state === 'waiting_human' &&
        reviewTask.baseCommit === bCommitSha && pendingDecisions.length === 1 &&
        pendingDecisions[0].attemptId === reviewTask.activeAttemptId && pendingDecisions[0].status === 'pending_human'),
      turnStatus: t3Done?.turn?.status ?? null,
      durationMs: tA3Ms,
      taskId: reviewTaskId,
      taskState: reviewTask?.state ?? null,
      decisionId: pendingDecisions[0]?.decisionId ?? null,
      decisionStatus: pendingDecisions[0]?.status ?? null,
      autoResolved: pendingDecisions[0]?.status === 'pending_human' ? false : null,
      mcpCalls: t3Mcp.map((c) => ({ tool: c.tool, status: c.status })),
    };

    report.steps.revisionRoundReal = {
      status: 'skipped_waiting_real_human_decision',
      note: 'real 模式在 waiting_human 处诚实停止，不代人决定空串/纯空格兼容规则。',
    };

    report.mcpApprovalAudit = approvalLog;
    report.overallOk =
      report.steps.nodeADelegate.ok &&
      report.steps.nodeBDeliverV1.ok &&
      report.steps.getResultV1.ok &&
      report.steps.nodeAVerifyV1.ok &&
      report.steps.humanDecisionRequested.ok;
  } finally {
    if (appSession) {
      try {
        report.nodeACloseResult = await appSession.close();
        if (!report.nodeACloseResult?.exitConfirmed) report.cleanup.needsReconciliation = true;
      } catch (err) {
        report.nodeACloseError = err.message;
        report.cleanup.needsReconciliation = true;
      }
    }
    report.overhead.agent = {
      nodeA: agentOverheadA,
      nodeB: agentOverheadB,
      note: 'Codex app-server 不上报美元费用（标为“未测”）；Claude Code totalCostUsd 来自单轮 result 事件。',
    };
  }
}

async function main() {
  const { mode, jsonOnly } = parseArgs(process.argv.slice(2));
  const mainSnapshotBefore = captureRepoSnapshot(PROJECT_ROOT, process.env);
  const startedAt = new Date().toISOString();

  const report = {
    startedAt,
    mode,
    topology: 'single-machine-multi-process',
    realDualMachineVerified: false,
    projectId: PROJECT_ID,
    repoId: REPO_ID,
    overallOk: false,
    blocker: null,
    workspaces: {},
    steps: {},
    overhead: {
      fleet: null,
      agent: null,
    },
    cleanup: {
      nodeA: null,
      nodeB: null,
      ownResidualEntries: [],
      mainRepoUnchanged: null,
    },
  };

  let nodeA = null;
  let nodeB = null;
  let coordinator = null;

  try {
    nodeA = createIsolatedWorkspace({ projectRoot: PROJECT_ROOT, prefix: 'collab-a' });
    nodeB = createIsolatedWorkspace({ projectRoot: PROJECT_ROOT, prefix: 'collab-b' });
    report.workspaces = {
      nodeA: { dirName: nodeA.workspace.dirName, baselineCommit: nodeA.baselineCommit },
      nodeB: { dirName: nodeB.workspace.dirName, baselineCommit: nodeB.baselineCommit },
    };

    const stateFile = path.join(nodeA.workspace.cacheDir, 'coordinator-state.json');
    const tokenA = `tok-a-${crypto.randomBytes(12).toString('hex')}`;

    coordinator = await startCoordinator({
      stateFile,
      simulateDecisions: mode === 'mock',
      host: '127.0.0.1',
      port: 0,
      nodes: [
        {
          nodeId: 'node-a',
          label: 'Initiator Node A (isolated workspace)',
          platform: process.platform,
          status: 'online',
          capabilities: [mode === 'real' ? 'codex-app-server-mcp' : 'mock-mcp-client', 'caller-tests'],
          projects: [PROJECT_ID],
        },
        {
          nodeId: 'node-b',
          label: 'Executor Node B (isolated workspace)',
          platform: process.platform,
          status: 'online',
          capabilities: [mode === 'real' ? 'claude-code-2.1.356' : 'mock-executor', 'git-delivery', 'caller-tests'],
          projects: [PROJECT_ID],
        },
      ],
      tokens: [
        {
          token: tokenA,
          actorId: 'node-a-initiator',
          projectId: PROJECT_ID,
          allowedActions: [...DELEGATE_ACTIONS],
          allowedNodes: ['node-a', 'node-b'],
        },
      ],
    });

    report.coordinator = {
      url: coordinator.url,
      stateFileRelative: path.relative(PROJECT_ROOT, stateFile).replace(/\\/g, '/'),
    };

    if (mode === 'mock') {
      await runMockFlow({ nodeA, nodeB, coordinator, tokenA, stateFile, report });
    } else {
      await runRealFlow({ nodeA, nodeB, coordinator, tokenA, report });
    }

    const metrics = coordinator.getMetrics();
    report.overhead.fleet = {
      coordinatorHost: coordinator.host,
      coordinatorPort: coordinator.port,
      uptimeMs: metrics.uptimeMs,
      rssBytes: metrics.memoryUsage.rss,
      rssMB: Number((metrics.memoryUsage.rss / (1024 * 1024)).toFixed(2)),
      heapUsedBytes: metrics.memoryUsage.heapUsed,
      heapUsedMB: Number((metrics.memoryUsage.heapUsed / (1024 * 1024)).toFixed(2)),
      dispatchCount: metrics.dispatchCount,
      avgDispatchMs: metrics.avgDispatchMs,
      maxDispatchMs: metrics.maxDispatchMs,
      idleModelCalls: metrics.idleModelCalls,
      counts: metrics.counts,
    };
  } catch (err) {
    report.overallOk = false;
    report.blocker = err.message;
  } finally {
    if (coordinator) {
      try { await coordinator.close(); } catch (err) { report.coordinatorCloseError = err.message; }
    }
    if (report.cleanup.needsReconciliation) {
      report.overallOk = false;
      report.blocker ??= '进程退出未确认，保留工作区待核对';
    }
    if (nodeA && !report.cleanup.needsReconciliation) {
      try {
        report.cleanup.nodeA = safeCleanupWorkspace(nodeA.workspace, { localDir: LOCAL_DIR });
      } catch (err) {
        report.cleanup.nodeA = { cleaned: false, error: err.message };
      }
    }
    if (nodeB && !report.cleanup.needsReconciliation) {
      try {
        report.cleanup.nodeB = safeCleanupWorkspace(nodeB.workspace, { localDir: LOCAL_DIR });
      } catch (err) {
        report.cleanup.nodeB = { cleaned: false, error: err.message };
      }
    }
    const remaining = fs.existsSync(LOCAL_DIR) ? fs.readdirSync(LOCAL_DIR) : [];
    const ownNames = [nodeA?.workspace?.dirName, nodeB?.workspace?.dirName].filter(Boolean);
    report.cleanup.ownResidualEntries = remaining.filter((name) => ownNames.includes(name));
    const mainSnapshotAfter = captureRepoSnapshot(PROJECT_ROOT, process.env);
    report.cleanup.mainRepoUnchanged =
      mainSnapshotBefore.status === mainSnapshotAfter.status &&
      mainSnapshotBefore.head === mainSnapshotAfter.head;
  }

  report.finishedAt = new Date().toISOString();

  if (jsonOnly) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    process.stderr.write(
      `[demo-collab] mode=${report.mode} topology=${report.topology} overallOk=${report.overallOk} idleModelCalls=${report.overhead.fleet?.idleModelCalls ?? 'N/A'} residual=${report.cleanup.ownResidualEntries.length} mainRepoUnchanged=${report.cleanup.mainRepoUnchanged}\n`,
    );
  }

  const cleanOk =
    report.cleanup.ownResidualEntries.length === 0 &&
    report.cleanup.mainRepoUnchanged === true;
  process.exitCode = report.overallOk && cleanOk ? 0 : 1;
}

main().catch((err) => {
  process.stderr.write(`[demo-collab] 致命错误: ${err.message}\n`);
  process.exitCode = 1;
});
