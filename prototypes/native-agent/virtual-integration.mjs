#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { createGitBundle, initRepoFromOrigin, verifyAndFetchBundle } from './lib/git-transport.mjs';
import {
  ADMIN_ACTIONS,
  DELEGATE_ACTIONS,
  OPERATOR_SIM_ACTIONS,
  WORKER_ACTIONS,
  validateDecisionPolicy,
} from './lib/protocol.mjs';
import {
  buildCleanGitEnv,
  captureRepoSnapshot,
  createIsolatedWorkspace,
  runCommand,
  runGitChecked,
  safeCleanupWorkspace,
  verifyLocalDirBoundary,
} from './lib/workspace.mjs';
import {
  probeSessionCoordinator,
  shutdownSessionCoordinator,
} from './operator-session.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..', '..');
const LOCAL_DIR = path.join(PROJECT_ROOT, '.local');
const COORDINATOR_CLI = path.join(__dirname, 'coordinator-cli.mjs');
const WORKER_CLI = path.join(__dirname, 'worker-cli.mjs');
const FLEET_CLI = path.join(__dirname, 'fleet-cli.mjs');
const MCP_SERVER_PATH = path.join(__dirname, 'mcp-server.mjs');
const PUBLIC_CASES_PATH = path.join(PROJECT_ROOT, 'tests', 'fixtures', 'pagination', 'cases.json');
const REVIEW_CASES_PATH = path.join(PROJECT_ROOT, 'tests', 'integration', 'pagination', 'review.json');

const PROJECT_ID = 'proj-vi-pagination';
const REPO_ID = 'fixture/pagination';
const NODE_B_ID = 'node-b-worker';
const WORKER_B_ID = 'worker-b-1';
const TASK_V1_ID = 'task-pagination-v1';
const TASK_DECISION_ID = 'task-pagination-v2-decision';
const TASK_UNRELATED_ID = 'task-unrelated-light';
const TASK_V2_ID = 'task-pagination-v2-rev';
const BRANCH_V1 = 'codex/task-pagination-v1';
const BRANCH_DECISION = 'codex/task-pagination-v2-hold';
const BRANCH_UNRELATED = 'codex/task-unrelated-light';
const BRANCH_V2 = 'codex/task-pagination-v2-rev';

const openCodeModel = 'opencode-go/deepseek-v4.1-flash';
const workerProfiles = new Map([
  ['mock', { executor: 'mock', vendor: 'mock', capability: 'mock-executor', allowedModels: ['mock-deterministic'] }],
  ['real', { executor: 'claude', vendor: 'claude-code', capability: 'claude-code', effort: 'low', allowedModels: [] }],
  ['opencode', { executor: 'opencode', vendor: 'opencode', capability: 'opencode', effort: 'high', model: openCodeModel, allowedModels: [openCodeModel] }],
]);

function parseArgs(argv) {
  let mode = 'mock';
  let policy = 'trim_empty_fallback_20';
  let pauseForDecision = false;
  let resumeDir = null;
  let keep = false;
  let json = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--mode') {
      mode = argv[++i] ?? '';
    } else if (arg.startsWith('--mode=')) {
      mode = arg.slice('--mode='.length);
    } else if (arg === '--policy') {
      policy = argv[++i] ?? '';
    } else if (arg.startsWith('--policy=')) {
      policy = arg.slice('--policy='.length);
    } else if (arg === '--pause-for-decision') {
      pauseForDecision = true;
    } else if (arg === '--resume-dir') {
      resumeDir = argv[++i] ?? '';
    } else if (arg.startsWith('--resume-dir=')) {
      resumeDir = arg.slice('--resume-dir='.length);
    } else if (arg === '--keep') {
      keep = true;
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '--help' || arg === '-h') {
      process.stdout.write(
        '用法: node ./prototypes/native-agent/virtual-integration.mjs [--mode mock|real|opencode] [--policy strict_reject|empty_fallback_20|trim_empty_fallback_20] [--pause-for-decision] [--resume-dir <dir>] [--keep] [--json]\n',
      );
      process.exit(0);
    } else {
      throw new Error(`未知参数: ${arg}`);
    }
  }

  if (!workerProfiles.has(mode)) throw new Error('--mode 仅支持 mock、real 或 opencode');
  validateDecisionPolicy(policy);
  if (pauseForDecision && resumeDir) {
    throw new Error('--pause-for-decision 与 --resume-dir 不能同时使用');
  }
  return {
    mode,
    policy,
    pauseForDecision,
    resumeDir: resumeDir ? path.resolve(resumeDir) : null,
    keep,
    json,
  };
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function killPidTree(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  if (!isProcessAlive(pid)) return true;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 10000,
    });
  } else {
    try {
      process.kill(-pid, 'SIGTERM');
    } catch {
      try { process.kill(pid, 'SIGTERM'); } catch { /* ignore */ }
    }
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline && isProcessAlive(pid)) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
    if (isProcessAlive(pid)) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
    }
  }
  return !isProcessAlive(pid);
}

async function stopChildProcess(child, timeoutMs = 4000) {
  if (!child || !child.pid) return { stopped: true, method: 'none' };
  if (child.exitCode !== null || child.signalCode !== null) {
    return { stopped: true, exitCode: child.exitCode, method: 'already_exited' };
  }
  const exited = new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    timer.unref?.();
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
  try {
    if (process.platform === 'win32') {
      killPidTree(child.pid);
    } else {
      child.kill('SIGTERM');
    }
  } catch { /* ignore */ }
  const res = await exited;
  if (res === false && isProcessAlive(child.pid)) {
    killPidTree(child.pid);
    return { stopped: !isProcessAlive(child.pid), method: 'forced_kill' };
  }
  return {
    stopped: !isProcessAlive(child.pid),
    exitCode: typeof res === 'object' ? res.code : null,
    method: process.platform === 'win32' ? 'taskkill' : 'sigterm',
  };
}

function readEvidenceLines(evidencePath) {
  if (!fs.existsSync(evidencePath)) return [];
  const raw = fs.readFileSync(evidencePath, 'utf8');
  return raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

function countExecutorStarts(evidencePath, taskId = null) {
  const lines = readEvidenceLines(evidencePath);
  return lines.filter((e) => e.phase === 'executor_started' && (!taskId || e.taskId === taskId)).length;
}

function checkIgnore(relPath) {
  const res = runCommand('git', ['-C', PROJECT_ROOT, 'check-ignore', '--', relPath]);
  if (res.status !== 0 || !res.stdout.trim()) {
    throw new Error(`git check-ignore 未命中临时路径 ${relPath} (exit=${res.status})`);
  }
  return res.stdout.trim();
}

function writeJsonFile(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
}

function readJsonFile(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function assertCleanSessionDir(sessionDir) {
  verifyLocalDirBoundary(LOCAL_DIR, { allowCreate: false });
  const resolved = path.resolve(sessionDir);
  const base = path.basename(resolved);
  const parent = path.dirname(resolved);
  const norm = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  if (norm(parent) !== norm(LOCAL_DIR)) {
    throw new Error(`会话目录不在 .local/ 下，拒绝操作: ${resolved}`);
  }
  if (!/^vi-session-[0-9a-f]{12}$/.test(base)) {
    throw new Error(`会话目录名不符合 vi-session-<12hex>: ${base}`);
  }
  const st = fs.lstatSync(resolved);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`会话目录必须是普通目录: ${resolved}`);
  }
  return resolved;
}

function cleanupSessionDir(sessionDir) {
  const resolved = assertCleanSessionDir(sessionDir);
  // 先校验内部无符号链接，再解除可能存在的 worktree
  const stack = [resolved];
  const gitRepos = [];
  const norm = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  const rootNorm = norm(resolved);
  const rootPrefix = rootNorm.endsWith(path.sep) ? rootNorm : `${rootNorm}${path.sep}`;
  while (stack.length > 0) {
    const cur = stack.pop();
    for (const dirent of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, dirent.name);
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) {
        throw new Error(`会话目录内发现符号链接，拒绝删除: ${full}`);
      }
      if (st.isDirectory()) {
        if (dirent.name === '.git') {
          gitRepos.push(cur);
        } else {
          stack.push(full);
        }
      }
    }
  }
  const emptyCfg = path.join(resolved, 'empty.gitconfig');
  const gitEnv = buildCleanGitEnv(fs.existsSync(emptyCfg) ? emptyCfg : path.join(resolved, 'cache', 'empty.gitconfig'));
  let removedWorktrees = 0;
  for (const repo of gitRepos) {
    const wtRes = runCommand('git', ['-C', repo, 'worktree', 'list', '--porcelain'], { env: gitEnv });
    if (wtRes.status !== 0) continue;
    const normRepo = norm(repo);
    for (const line of wtRes.stdout.split(/\r?\n/)) {
      if (!line.startsWith('worktree ')) continue;
      const wtPath = line.slice('worktree '.length).trim();
      const normWt = norm(wtPath);
      if (normWt === normRepo) continue;
      if (!normWt.startsWith(rootPrefix)) {
        throw new Error(`发现越界 worktree 登记，拒绝删除: ${wtPath}`);
      }
      const rm = runCommand('git', ['-C', repo, 'worktree', 'remove', '--force', wtPath], { env: gitEnv });
      if (rm.status === 0) removedWorktrees += 1;
    }
  }
  fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 4, retryDelay: 120 });
  return { cleaned: !fs.existsSync(resolved), targetPath: resolved, removedWorktrees };
}

function runFleetCli(args, { env = {}, allowFail = false, timeoutMs = 30000 } = {}) {
  const res = spawnSync(process.execPath, [FLEET_CLI, ...args, '--json'], {
    cwd: PROJECT_ROOT,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    windowsHide: true,
    timeout: timeoutMs,
  });
  let data = null;
  try {
    data = res.stdout ? JSON.parse(res.stdout) : null;
  } catch {
    data = { rawStdout: (res.stdout || '').trim(), rawStderr: (res.stderr || '').trim() };
  }
  if (!allowFail && res.status !== 0) {
    throw new Error(
      `fleet-cli ${args[0]} 失败 (exit=${res.status}): ${JSON.stringify(data?.error ?? data)} ${res.stderr?.trim() ?? ''}`.trim(),
    );
  }
  return { status: res.status, data, stderr: (res.stderr || '').trim() };
}

async function startCoordinatorProc({ configPath, env, detached = false, logFile = null, portOverride = null, enableSimulatedHuman = true }) {
  const args = [COORDINATOR_CLI, '--config', configPath, '--json'];
  if (enableSimulatedHuman) args.push('--enable-simulated-human');
  if (Number.isInteger(portOverride)) args.push('--port', String(portOverride));

  if (detached && logFile) {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    const outFd = fs.openSync(logFile, 'w');
    const errFd = fs.openSync(`${logFile}.err`, 'w');
    const child = spawn(process.execPath, args, {
      cwd: PROJECT_ROOT,
      env: { ...process.env, ...env },
      detached: true,
      stdio: ['ignore', outFd, errFd],
      windowsHide: true,
    });
    fs.closeSync(outFd);
    fs.closeSync(errFd);
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      if (fs.existsSync(logFile)) {
        const text = fs.readFileSync(logFile, 'utf8');
        for (const line of text.split(/\r?\n/)) {
          if (!line.trim()) continue;
          try {
            const msg = JSON.parse(line);
            if (msg?.event === 'coordinator.ready') {
              child.unref();
              return { child, pid: child.pid, ready: msg };
            }
          } catch { /* wait */ }
        }
      }
      if (!isProcessAlive(child.pid)) {
        const errText = fs.existsSync(`${logFile}.err`) ? fs.readFileSync(`${logFile}.err`, 'utf8') : '';
        throw new Error(`coordinator-cli 提前退出 (pid=${child.pid}): ${errText}`);
      }
      await new Promise((r) => setTimeout(r, 30));
    }
    killPidTree(child.pid);
    throw new Error('coordinator-cli 启动超时（未收到 ready 事件）');
  }

  const child = spawn(process.execPath, args, {
    cwd: PROJECT_ROOT,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const stderrLines = [];
  const stdoutLines = [];
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    for (const line of chunk.split(/\r?\n/)) {
      if (line.trim()) stderrLines.push(line.trim());
    }
  });
  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  const ready = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`coordinator-cli 启动超时: ${stderrLines.join(' | ')}`)), 10000);
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      stdoutLines.push(trimmed);
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed?.event === 'coordinator.ready') {
          clearTimeout(timer);
          resolve(parsed);
        }
      } catch { /* ignore */ }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`coordinator-cli 提前退出 (code=${code}): ${stderrLines.join(' | ')}`));
    });
  });
  return { child, pid: child.pid, ready, stdoutLines, stderrLines, rl };
}

async function startWorkerProc({ configPath, env, urlOverride = null, pollIntervalMs = 150 }) {
  const args = [WORKER_CLI, '--config', configPath, '--json', '--poll-interval-ms', String(pollIntervalMs)];
  if (urlOverride) args.push('--url', urlOverride);
  const child = spawn(process.execPath, args, {
    cwd: PROJECT_ROOT,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const events = [];
  const stderrLines = [];
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    for (const line of chunk.split(/\r?\n/)) {
      if (line.trim()) stderrLines.push(line.trim());
    }
  });
  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  const ready = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`worker-cli 启动超时: ${stderrLines.join(' | ')}`)), 10000);
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const parsed = JSON.parse(trimmed);
        events.push(parsed);
        if (parsed?.event === 'worker.ready') {
          clearTimeout(timer);
          resolve(parsed);
        }
      } catch { /* ignore */ }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`worker-cli 提前退出 (code=${code}): ${stderrLines.join(' | ')}`));
    });
  });
  return { child, pid: child.pid, ready, events, stderrLines, rl };
}

async function waitForTaskState(initiatorConfig, env, taskId, targetStates, timeoutMs = 20000, pollMs = 150, workerProc = null) {
  const wanted = new Set(Array.isArray(targetStates) ? targetStates : [targetStates]);
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    const res = runFleetCli(['task', '--config', initiatorConfig, '--task-id', taskId], { env, allowFail: true });
    if (res.status === 0 && res.data?.task) {
      last = res.data;
      if (wanted.has(last.task.state)) return last;
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
  const workerDiag = workerProc
    ? ` workerAlive=${isProcessAlive(workerProc.pid)} workerExit=${workerProc.child?.exitCode} workerEvents=${JSON.stringify((workerProc.events ?? []).slice(-6))} workerStderr=${JSON.stringify((workerProc.stderrLines ?? []).slice(-4))}`
    : '';
  throw new Error(`等待任务 ${taskId} 进入 [${[...wanted].join(',')}] 超时 (${timeoutMs}ms)，最后状态: ${last?.task?.state ?? 'unknown'}${workerDiag}`);
}

async function waitForNodeOnline(initiatorConfig, env, nodeId, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = runFleetCli(['nodes', '--config', initiatorConfig], { env, allowFail: true });
    if (res.status === 0 && Array.isArray(res.data?.nodes)) {
      const found = res.data.nodes.find((n) => n.nodeId === nodeId && n.status === 'online');
      if (found) return found;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`等待节点 ${nodeId} 在线超时 (${timeoutMs}ms)`);
}

function buildSyntheticNaiveFallbackCode() {
  return [
    'export class NotImplementedError extends Error {',
    "  constructor(message = 'Not implemented') {",
    '    super(message);',
    "    this.name = 'NotImplementedError';",
    "    this.code = 'ERR_NOT_IMPLEMENTED';",
    '  }',
    '}',
    'export class InvalidLimitError extends Error {',
    "  constructor(message = 'Invalid limit') {",
    '    super(message);',
    "    this.name = 'InvalidLimitError';",
    "    this.code = 'ERR_INVALID_LIMIT';",
    '  }',
    '}',
    'export function parseLimit(query) {',
    '  const raw = query?.limit;',
    "  if (raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '')) return 20;",
    "  if (typeof raw === 'string' && !/^\\d+$/.test(raw)) throw new InvalidLimitError('invalid');",
    '  const n = Number(raw);',
    "  if (!Number.isInteger(n) || n < 1 || n > 100) throw new InvalidLimitError('out of range');",
    '  return n;',
    '}',
    '',
  ].join('\n');
}

function runSyntheticRegressionControl({ repoDir, baseCommit, testCommit, gitEnv, cacheDir, policy }) {
  const ctrlWt = path.join(cacheDir, `ctrl-wt-${crypto.randomBytes(4).toString('hex')}`);
  try {
    runGitChecked(repoDir, ['worktree', 'add', '--detach', '--quiet', ctrlWt, baseCommit], gitEnv, 'ctrl worktree add');
    runGitChecked(ctrlWt, ['checkout', testCommit, '--', 'fixtures/cases.json', 'AGENTS.md'], gitEnv, 'ctrl checkout t2');
    // 写入一个故意与 strict_reject 相反的回退实现，验证回归测试能抓错
    fs.writeFileSync(path.join(ctrlWt, 'src', 'pagination.mjs'), buildSyntheticNaiveFallbackCode(), 'utf8');
    const res = spawnSync(process.execPath, ['tests/caller.test.mjs', '--json'], {
      cwd: ctrlWt,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15000,
    });
    let parsed = null;
    try { parsed = JSON.parse(res.stdout || ''); } catch { parsed = null; }
    const expectedMismatch = policy === 'strict_reject' ? 2 : policy === 'empty_fallback_20' ? 1 : 0;
    return {
      ok: policy === 'trim_empty_fallback_20' ? res.status === 0 : res.status === 1 && parsed?.mismatchCount === expectedMismatch,
      policy,
      exitCode: res.status,
      status: parsed?.status ?? null,
      mismatchCount: parsed?.mismatchCount ?? null,
      expectedMismatch,
      note: policy === 'strict_reject'
        ? '合成回退对照被 strict_reject 回归测试准确抓出 2 处不符'
        : policy === 'empty_fallback_20'
          ? '合成回退对照被 empty_fallback_20 回归测试准确抓出 1 处不符（纯空格）'
          : 'trim_empty_fallback_20 下 H1 本身即已暴露 2 处差异',
    };
  } finally {
    runCommand('git', ['-C', repoDir, 'worktree', 'remove', '--force', ctrlWt], { env: gitEnv });
    if (fs.existsSync(ctrlWt)) fs.rmSync(ctrlWt, { recursive: true, force: true });
  }
}

function summarizeAppServerMcpCalls(notifications) {
  const calls = [];
  for (const note of notifications) {
    if (note.method !== 'item/completed') continue;
    const item = note.params?.item;
    if (item?.type === 'mcpToolCall') {
      const contentText = (item.result?.content ?? []).map((c) => c.text ?? '').join('\n');
      calls.push({
        server: item.server,
        tool: item.tool,
        status: item.status,
        resultText: contentText,
        error: item.error ?? null,
      });
    }
  }
  return calls;
}

function summarizeAppServerTokens(notifications) {
  let tokenUsage = null;
  for (const note of notifications) {
    if (note.method === 'thread/tokenUsage/updated') {
      tokenUsage = note.params?.tokenUsage ?? null;
    }
  }
  return tokenUsage;
}

function writeSessionConfigs({ sessionDir, coordinatorUrl, stateFile, bundleDir, originPath, repoADir, workerRunDir, mode, tokenA, tokenB, tokenSim, tokenAdmin }) {
  const coordCfgPath = path.join(sessionDir, 'coordinator.json');
  const workerCfgPath = path.join(sessionDir, 'worker-b.json');
  const initCfgPath = path.join(sessionDir, 'initiator-a.json');
  const opCfgPath = path.join(sessionDir, 'operator-sim.json');
  const secretsPath = path.join(sessionDir, 'secrets.json');

  writeJsonFile(coordCfgPath, {
    host: '127.0.0.1',
    port: 0,
    allowNonLoopback: false,
    enableSimulatedHuman: true,
    stateFile,
    bundleDir,
    nodes: [
      {
        nodeId: 'node-a-initiator',
        label: 'Initiator Node A',
        platform: process.platform,
        status: 'online',
        capabilities: [mode === 'real' ? 'codex-app-server-mcp' : 'fleet-cli', 'caller-tests'],
        projects: [PROJECT_ID],
      },
      {
        nodeId: NODE_B_ID,
        label: 'Worker Node B (initially offline)',
        platform: process.platform,
        status: 'offline',
        capabilities: [workerProfiles.get(mode).capability, 'git-delivery', 'caller-tests'],
        projects: [PROJECT_ID],
      },
    ],
    tokens: [
      {
        tokenEnv: 'FLEET_VI_TOKEN_A',
        actorId: 'initiator-a',
        actorType: 'agent',
        projectId: PROJECT_ID,
        allowedActions: [...DELEGATE_ACTIONS, 'bundle_upload', 'bundle_download', 'list_decisions'],
        allowedNodes: ['node-a-initiator', NODE_B_ID],
      },
      {
        tokenEnv: 'FLEET_VI_TOKEN_B',
        actorId: WORKER_B_ID,
        actorType: 'worker',
        workerId: WORKER_B_ID,
        projectId: PROJECT_ID,
        allowedActions: [...WORKER_ACTIONS],
        allowedNodes: [NODE_B_ID],
      },
      {
        tokenEnv: 'FLEET_VI_TOKEN_SIM',
        actorId: 'agy-ai-simulator',
        actorType: 'ai_simulator',
        projectId: PROJECT_ID,
        allowedActions: [...OPERATOR_SIM_ACTIONS],
        allowedNodes: ['*'],
      },
      {
        tokenEnv: 'FLEET_VI_TOKEN_ADMIN',
        actorId: 'vi-admin',
        actorType: 'admin',
        projectId: PROJECT_ID,
        allowedActions: [...ADMIN_ACTIONS],
        allowedNodes: ['*'],
      },
    ],
  });

  const profile = workerProfiles.get(mode);
  writeJsonFile(workerCfgPath, {
    workerId: WORKER_B_ID,
    nodeId: NODE_B_ID,
    projectId: PROJECT_ID,
    coordinatorUrl,
    tokenEnv: 'FLEET_VI_TOKEN_B',
    runDir: workerRunDir,
    pollIntervalMs: 150,
    executor: profile.executor,
    effort: profile.effort,
    model: profile.model,
    allowedModels: profile.allowedModels,
    maxAttempts: 5,
    timeoutMs: mode === 'mock' ? 30000 : 150000,
    projectMappings: {
      [REPO_ID]: originPath,
    },
    claudeCommandPath: 'C:\\nvm4w\\nodejs\\claude.cmd',
    codexPath: 'C:\\nvm4w\\nodejs\\codex.cmd',
  });

  writeJsonFile(initCfgPath, {
    coordinatorUrl,
    projectId: PROJECT_ID,
    actorId: 'initiator-a',
    tokenEnv: 'FLEET_VI_TOKEN_A',
    allowedCleanupRoot: sessionDir,
    repoMappings: {
      [REPO_ID]: repoADir,
    },
  });

  writeJsonFile(opCfgPath, {
    coordinatorUrl,
    projectId: PROJECT_ID,
    actorId: 'agy-ai-simulator',
    actorType: 'ai_simulator',
    tokenEnv: 'FLEET_VI_TOKEN_SIM',
  });

  writeJsonFile(secretsPath, {
    FLEET_VI_TOKEN_A: tokenA,
    FLEET_VI_TOKEN_B: tokenB,
    FLEET_VI_TOKEN_SIM: tokenSim,
    FLEET_VI_TOKEN_ADMIN: tokenAdmin,
  });

  return { coordCfgPath, workerCfgPath, initCfgPath, opCfgPath, secretsPath };
}

function updateCoordinatorUrlInConfigs(paths, url) {
  for (const p of [paths.workerCfgPath, paths.initCfgPath, paths.opCfgPath]) {
    const cfg = readJsonFile(p);
    cfg.coordinatorUrl = url;
    writeJsonFile(p, cfg);
  }
}

function saveSessionCheckpoint(session) {
  if (!session?.sessionFile) return;
  const serializable = {
    sessionId: session.sessionId,
    sessionDir: session.sessionDir,
    mode: session.mode,
    coordinatorPid: session.coordinatorPid,
    coordinatorInstanceId: session.coordinatorInstanceId ?? null,
    coordinatorPort: session.coordinatorPort,
    coordinatorUrl: session.coordinatorUrl,
    coordinatorStateFile: session.coordinatorStateFile ?? null,
    workerPid: session.workerPid ?? null,
    baselineCommit: session.baselineCommit,
    h1: session.h1,
    decisionId: session.decisionId,
    decisionTaskId: session.decisionTaskId,
    decisionAttemptId: session.decisionAttemptId,
    decisionExpectedVersion: session.decisionExpectedVersion,
    repoADir: session.repoADir,
    workerRunDir: session.workerRunDir,
    workerEvidencePath: session.workerEvidencePath,
    cacheDir: session.cacheDir,
    emptyGitConfig: session.emptyGitConfig,
    configs: session.configs,
    round2: session.round2 ?? {
      status: 'pending',
      delegateRequestId: `req-del-v2-${session.sessionId}`,
    },
    createdAt: session.createdAt,
    updatedAt: new Date().toISOString(),
  };
  writeJsonFile(session.sessionFile, serializable);
}

async function runRound2AndVerify({ session, report, policy, decisionSource }) {
  const { configs, env, repoADir, workerEvidencePath, gitEnv, cacheDir } = session;
  const h1 = session.h1;
  if (!session.round2) {
    session.round2 = {
      status: 'pending',
      delegateRequestId: `req-del-v2-${session.sessionId}`,
    };
  }

  // 0. 核验协调器是否仍在运行（按 /health + instanceId 校验，绝不盲信旧 PID）；若已退出则用原 stateFile 恢复
  if (!session.coordProc) {
    const probe = await probeSessionCoordinator(session);
    if (!probe.running || !probe.verified) {
      let started;
      try {
        started = await startCoordinatorProc({
          configPath: configs.coordCfgPath,
          env,
          portOverride: session.coordinatorPort,
          enableSimulatedHuman: true,
        });
      } catch (err) {
        if (/EADDRINUSE/i.test(err.message)) {
          started = await startCoordinatorProc({
            configPath: configs.coordCfgPath,
            env,
            portOverride: 0,
            enableSimulatedHuman: true,
          });
        } else {
          throw err;
        }
      }
      session.coordProc = started;
      session.coordinatorPid = started.pid;
      session.coordinatorInstanceId = started.ready.instanceId ?? null;
      session.coordinatorPort = started.ready.port;
      session.coordinatorUrl = started.ready.url;
      updateCoordinatorUrlInConfigs(configs, started.ready.url);
      saveSessionCheckpoint(session);
    }
  }

  // 1. 校验决定已落盘且状态正确；若仍是 pending_human 则明确返回待决错误并保留现场
  const decList = runFleetCli(['decisions', '--config', configs.opCfgPath, '--task-id', TASK_DECISION_ID], { env });
  const dec = (decList.data?.decisions ?? []).find((d) => d.decisionId === session.decisionId);
  if (!dec || dec.status !== 'resolved_simulated') {
    const err = new Error(`决定 ${session.decisionId} 尚未落盘为 resolved_simulated (实际: ${dec?.status ?? 'missing'})`);
    err.code = dec?.status === 'pending_human' ? 'ERR_DECISION_STILL_PENDING' : 'ERR_DECISION_INVALID';
    err.decisionStatus = dec?.status ?? 'missing';
    throw err;
  }
  const effectivePolicy = dec.resolution?.policy ?? policy;
  const effectiveSource = dec.resolution?.mode ?? decisionSource;

  // 1.5 重复恢复幂等保护：若第二轮已经完成（已记录 T2 与 H2，且协调器 TASK_V2_ID 已 completed），绝不重复修订或破坏工作区
  const existingV2Task = runFleetCli(['task', '--config', configs.initCfgPath, '--task-id', TASK_V2_ID], { env, allowFail: true });
  const alreadyCompletedH2 =
    session.round2?.status === 'completed' ||
    (existingV2Task.status === 0 && existingV2Task.data?.task?.state === 'completed' && Boolean(session.round2?.t2));
  if (alreadyCompletedH2) {
    const t2 = session.round2?.t2;
    const h2 = session.round2?.h2 ?? existingV2Task.data?.task?.result?.commitSha;
    const h2BundleId = session.round2?.h2BundleId ?? existingV2Task.data?.task?.result?.bundleId ?? null;
    const testBundleId = session.round2?.testBundleId ?? existingV2Task.data?.task?.testBundleId ?? null;
    const startsNow = countExecutorStarts(workerEvidencePath);

    const verifyH2 = runFleetCli([
      'verify-v2',
      '--config', configs.initCfgPath,
      '--repo', repoADir,
      '--impl-commit', h2,
      '--test-commit', t2,
      '--compare-commit', h1,
    ], { env });
    const v1TaskCheck = runFleetCli(['task', '--config', configs.initCfgPath, '--task-id', TASK_V1_ID], { env });
    const v1Preserved =
      v1TaskCheck.data?.task?.state === 'completed' &&
      v1TaskCheck.data?.task?.result?.commitSha === h1 &&
      (v1TaskCheck.data?.attempts ?? []).length === 1;
    const h2Report = verifyH2.data?.testReport ?? {};
    const idempotentOk =
      verifyH2.status === 0 &&
      h2Report.discoveredCount === 10 &&
      h2Report.passedCount === 10 &&
      h2Report.mismatchCount === 0 &&
      v1Preserved &&
      (existingV2Task.data?.attempts ?? []).length === 1;

    report.idempotentResume = true;
    report.commits = {
      S: session.baselineCommit,
      H1: h1,
      T2: t2,
      H2: h2,
      h2TestedImplBlobSha: verifyH2.data?.implBlobSha ?? null,
      diffH1ToH2: verifyH2.data?.diffStat ?? null,
    };
    report.steps.decisionPersistedAndRestart = {
      ok: true,
      idempotentResume: true,
      decisionId: session.decisionId,
      policy: effectivePolicy,
      decisionSource: effectiveSource,
      simulatedHumanDecision: Boolean(dec.resolution?.simulatedHumanDecision),
      actorType: dec.resolution?.actorType ?? null,
      rationale: dec.resolution?.rationale ?? null,
      restartRecoveryMs: 0,
      startsBeforeRound2: startsNow,
    };
    report.steps.round2RevisionAndVerify = {
      ok: idempotentOk,
      idempotentResume: true,
      policy: effectivePolicy,
      decisionSource: effectiveSource,
      taskId: TASK_V2_ID,
      rootTaskId: existingV2Task.data?.task?.rootTaskId ?? TASK_V1_ID,
      parentTaskId: existingV2Task.data?.task?.parentTaskId ?? TASK_DECISION_ID,
      testBundleId,
      T2: t2,
      H2: h2,
      h2BundleId,
      h2AgainstV2: {
        exitCode: verifyH2.status,
        status: h2Report.status ?? null,
        discoveredCount: h2Report.discoveredCount ?? null,
        passedCount: h2Report.passedCount ?? null,
        mismatchCount: h2Report.mismatchCount ?? null,
        results: h2Report.results ?? [],
      },
      round1HistoryPreserved: v1Preserved,
      workerStartsDelta: 0,
      workerStartsTotal: startsNow,
      attemptsCount: (existingV2Task.data?.attempts ?? []).length,
    };
    report.workerEvidenceStartsTotal = startsNow;
    if (!idempotentOk) {
      throw new Error('重复恢复只读复验失败');
    }
    return;
  }

  // 2. 协调器重启不重发修订验证（通过已核验的协调器句柄或 admin shutdown 安全停机，绝不盲杀旧 PID）
  const restartT0 = Date.now();
  if (session.coordProc) {
    await stopChildProcess(session.coordProc.child);
    session.coordProc = null;
  } else {
    const stopRes = await shutdownSessionCoordinator(session, env);
    if (!stopRes.stopped) {
      const err = new Error('原协调器未能确认停机，拒绝强制恢复，已保留现场');
      err.code = 'ERR_STOP_UNCONFIRMED';
      throw err;
    }
  }
  const coordRestarted = await startCoordinatorProc({
    configPath: configs.coordCfgPath,
    env,
    portOverride: session.coordinatorPort,
    enableSimulatedHuman: true,
  });
  session.coordProc = coordRestarted;
  session.coordinatorPid = coordRestarted.pid;
  session.coordinatorInstanceId = coordRestarted.ready.instanceId ?? null;
  session.coordinatorPort = coordRestarted.ready.port;
  session.coordinatorUrl = coordRestarted.ready.url;
  updateCoordinatorUrlInConfigs(configs, coordRestarted.ready.url);
  saveSessionCheckpoint(session);
  const postDecisionRestartMs = Date.now() - restartT0;

  const afterRestartDecList = runFleetCli(['decisions', '--config', configs.opCfgPath, '--task-id', TASK_DECISION_ID], { env });
  const afterRestartDec = (afterRestartDecList.data?.decisions ?? []).find((d) => d.decisionId === session.decisionId);
  const taskAfterRestart = runFleetCli(['task', '--config', configs.initCfgPath, '--task-id', TASK_DECISION_ID], { env });
  const startsBeforeRound2 = countExecutorStarts(workerEvidencePath);
  const noAutoRevision =
    afterRestartDec?.status === 'resolved_simulated' &&
    taskAfterRestart.data?.task?.state === 'completed' &&
    (taskAfterRestart.data?.attempts ?? []).length === 1;

  report.steps.decisionPersistedAndRestart = {
    ok: noAutoRevision,
    decisionId: session.decisionId,
    policy: effectivePolicy,
    decisionSource: effectiveSource,
    simulatedHumanDecision: Boolean(dec.resolution?.simulatedHumanDecision),
    actorType: dec.resolution?.actorType ?? null,
    rationale: dec.resolution?.rationale ?? null,
    restartRecoveryMs: postDecisionRestartMs,
    startsBeforeRound2,
  };
  if (!noAutoRevision) {
    throw new Error('重启后决定未保持或触发了重复修订');
  }

  // 3. 确保 Worker B 运行并在线
  if (!session.workerProc) {
    session.workerProc = await startWorkerProc({
      configPath: configs.workerCfgPath,
      env,
      urlOverride: coordRestarted.ready.url,
    });
  }
  await waitForNodeOnline(configs.initCfgPath, env, NODE_B_ID, 12000);

  // 4. A 发布契约 V2 与测试提交 T2 bundle（若上次中断已生成过则复用，避免重复建分支）
  let t2 = session.round2?.t2 ?? null;
  let testBundleId = session.round2?.testBundleId ?? null;
  if (!t2 || !testBundleId) {
    const testBranch = `codex/test-v2-${effectivePolicy}-${session.sessionId}`;
    const pubRes = runFleetCli([
      'publish-test-v2',
      '--config', configs.initCfgPath,
      '--task-id', TASK_V2_ID,
      '--repo', repoADir,
      '--base-commit', h1,
      '--policy', effectivePolicy,
      '--review-cases', REVIEW_CASES_PATH,
      '--branch', testBranch,
    ], { env });
    t2 = pubRes.data?.testCommit;
    testBundleId = pubRes.data?.bundleId;
    if (!t2 || !testBundleId) {
      throw new Error(`publish-test-v2 未返回 testCommit 或 bundleId: ${JSON.stringify(pubRes.data)}`);
    }
    session.round2 = {
      ...session.round2,
      status: 'in_progress',
      policy: effectivePolicy,
      t2,
      testBundleId,
      testBranch,
    };
    saveSessionCheckpoint(session);
  }

  // 5. 先观察 H1 在 T2（10 条用例）下的实际结果
  const h1AgainstV2 = runFleetCli([
    'verify-v2',
    '--config', configs.initCfgPath,
    '--repo', repoADir,
    '--impl-commit', h1,
    '--test-commit', t2,
  ], { env, allowFail: true });
  const h1V2Report = h1AgainstV2.data?.testReport ?? {};

  // 若某策略下 H1 已直接通过 10/10，用合成对照证明回归测试能抓错
  const syntheticControl = (h1AgainstV2.status === 0)
    ? runSyntheticRegressionControl({ repoDir: repoADir, baseCommit: h1, testCommit: t2, gitEnv, cacheDir, policy: effectivePolicy })
    : null;

  // 6. A 派发第二轮修订任务给 Worker B（使用确定性 requestId，防止重复恢复触发二次修订）
  const revObjective = session.mode !== 'mock'
    ? `Round-2 revision per decided contract policy=${effectivePolicy}. Read the updated fixtures/cases.json contract cases from the test bundle and update src/pagination.mjs so all 10 cases pass (keep NotImplementedError export). Empty/whitespace rule: ${effectivePolicy === 'strict_reject' ? 'reject both "" and whitespace with ERR_INVALID_LIMIT' : effectivePolicy === 'empty_fallback_20' ? 'return 20 ONLY for exact "", reject whitespace with ERR_INVALID_LIMIT' : 'return 20 for "" or whitespace-only strings'}. Only edit src/pagination.mjs.`
    : `Round-2 revision per contract V2 policy=${effectivePolicy}. Implement decided empty/whitespace rule in src/pagination.mjs and pass all 10 cases.`;

  const delegateRequestId = session.round2?.delegateRequestId ?? `req-del-v2-${session.sessionId}`;
  const delV2Args = [
    'delegate',
    '--config', configs.initCfgPath,
    '--request-id', delegateRequestId,
    '--task-id', TASK_V2_ID,
    '--root-task-id', TASK_V1_ID,
    '--parent-task-id', TASK_DECISION_ID,
    '--node', NODE_B_ID,
    '--repo-id', REPO_ID,
    '--base-commit', h1,
    '--branch', BRANCH_V2,
    '--contract-version', 'v2',
    '--vendor', workerProfiles.get(session.mode).vendor,
    ...(session.mode === 'opencode' ? ['--model', openCodeModel] : []),
    '--offline-policy', 'queue',
    '--test-bundle-id', testBundleId,
    '--test-commit', t2,
    '--decision-id', session.decisionId,
    '--objective', revObjective,
  ];
  runFleetCli(delV2Args, { env });

  const v2Task = await waitForTaskState(
    configs.initCfgPath,
    env,
    TASK_V2_ID,
    ['completed', 'failed', 'needs_reconciliation'],
    session.mode !== 'mock' ? 180000 : 25000,
  );
  if (v2Task.task.state !== 'completed') {
    const err = new Error(`第二轮修订任务未完成: state=${v2Task.task.state}, error=${JSON.stringify(v2Task.task.error)}`);
    if (v2Task.task.state === 'needs_reconciliation') err.code = 'ERR_NEEDS_RECONCILIATION';
    throw err;
  }

  const h2 = v2Task.task.result?.commitSha;
  const h2BundleId = v2Task.task.result?.bundleId;
  const startsAfterRound2 = countExecutorStarts(workerEvidencePath);
  const startsDeltaRound2 = startsAfterRound2 - startsBeforeRound2;
  if (!h2 || !h2BundleId) {
    throw new Error('第二轮交付缺少 commitSha 或 bundleId');
  }

  // 7. A 拉取 H2 bundle 并校验真实 HEAD，再组合 T2 + H2 独立复跑完整 10 条用例
  const fetchH2 = runFleetCli([
    'fetch-delivery',
    '--config', configs.initCfgPath,
    '--bundle-id', h2BundleId,
    '--repo', repoADir,
    '--expected-commit', h2,
    '--target-ref', `refs/fleet/deliveries/${TASK_V2_ID}`,
  ], { env });

  const verifyH2 = runFleetCli([
    'verify-v2',
    '--config', configs.initCfgPath,
    '--repo', repoADir,
    '--impl-commit', h2,
    '--test-commit', t2,
    '--compare-commit', h1,
  ], { env });

  // 8. 核验第一轮尝试历史仍完整保留
  const v1TaskCheck = runFleetCli(['task', '--config', configs.initCfgPath, '--task-id', TASK_V1_ID], { env });
  const v1Preserved =
    v1TaskCheck.data?.task?.state === 'completed' &&
    v1TaskCheck.data?.task?.result?.commitSha === h1 &&
    (v1TaskCheck.data?.attempts ?? []).length === 1;

  const h2Report = verifyH2.data?.testReport ?? {};
  const round2Ok =
    fetchH2.data?.commitSha === h2 &&
    verifyH2.status === 0 &&
    h2Report.discoveredCount === 10 &&
    h2Report.passedCount === 10 &&
    h2Report.mismatchCount === 0 &&
    startsDeltaRound2 === 1 &&
    v1Preserved;

  if (round2Ok) {
    session.round2 = {
      ...session.round2,
      status: 'completed',
      policy: effectivePolicy,
      t2,
      testBundleId,
      h2,
      h2BundleId,
      delegateRequestId,
      workerStartsBeforeRound2: startsBeforeRound2,
      workerStartsAfterRound2: startsAfterRound2,
      completedAt: new Date().toISOString(),
    };
    saveSessionCheckpoint(session);
  }

  report.commits = {
    S: session.baselineCommit,
    H1: h1,
    T2: t2,
    H2: h2,
    h2TestedImplBlobSha: verifyH2.data?.implBlobSha ?? null,
    diffH1ToH2: verifyH2.data?.diffStat ?? null,
  };
  report.steps.round2RevisionAndVerify = {
    ok: round2Ok,
    policy: effectivePolicy,
    decisionSource: effectiveSource,
    taskId: TASK_V2_ID,
    rootTaskId: v2Task.task.rootTaskId,
    parentTaskId: v2Task.task.parentTaskId,
    testBundleId,
    T2: t2,
    H2: h2,
    h2BundleId,
    h1AgainstV2: {
      exitCode: h1AgainstV2.status,
      status: h1V2Report.status ?? null,
      discoveredCount: h1V2Report.discoveredCount ?? null,
      passedCount: h1V2Report.passedCount ?? null,
      mismatchCount: h1V2Report.mismatchCount ?? null,
      results: (h1V2Report.results ?? []).filter((r) => r.outcome !== 'pass'),
    },
    syntheticControl,
    h2AgainstV2: {
      exitCode: verifyH2.status,
      status: h2Report.status ?? null,
      discoveredCount: h2Report.discoveredCount ?? null,
      passedCount: h2Report.passedCount ?? null,
      mismatchCount: h2Report.mismatchCount ?? null,
      results: h2Report.results ?? [],
    },
    round1HistoryPreserved: v1Preserved,
    workerStartsDelta: startsDeltaRound2,
    workerStartsTotal: startsAfterRound2,
    h2WorkerResourceUsage: v2Task.task.result?.resourceUsage ?? null,
    h2Model: v2Task.task.result?.model ?? null,
    h2Effort: v2Task.task.result?.effort ?? null,
    h2SessionId: v2Task.task.result?.sessionId ?? null,
  };
  report.workerEvidenceStartsTotal = startsAfterRound2;
  if (!round2Ok) {
    throw new Error(`第二轮验证未全部通过: h2Passed=${h2Report.passedCount}/${h2Report.discoveredCount}, startsDelta=${startsDeltaRound2}, v1Preserved=${v1Preserved}`);
  }
}

async function runRealCodexInitiatorFlow({ coordinatorUrl, tokenA, repoADir, baseCommit, report }) {
  const { CodexAdapter } = await import('./lib/codex-adapter.mjs');
  const codex = new CodexAdapter();
  const approvalAudit = [];
  const envA = {
    ...process.env,
    FLEET_COORDINATOR_URL: coordinatorUrl,
    FLEET_ACTOR_TOKEN: tokenA,
  };
  const mcpServers = {
    fleet: {
      command: process.execPath,
      args: [MCP_SERVER_PATH],
      envVars: ['FLEET_COORDINATOR_URL', 'FLEET_ACTOR_TOKEN'],
      startupTimeoutSec: 15,
      toolTimeoutSec: 30,
    },
  };
  const session = await codex.startAppServer({
    repoDir: repoADir,
    env: envA,
    mcpServers,
    onApprovalRequest: async ({ id, method, params }) => {
      if (method === 'mcpServer/elicitation/request' && params?.serverName === 'fleet') {
        approvalAudit.push({ id, method, server: params.serverName, toolName: params?._meta?.tool_name ?? null, decision: 'accept' });
        return { action: 'accept' };
      }
      approvalAudit.push({ id, method, server: params?.serverName ?? null, decision: 'decline' });
      return null;
    },
  });
  const t0 = Date.now();
  try {
    const threadRes = await session.threadStart({
      cwd: repoADir,
      sandbox: 'read-only',
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      ephemeral: true,
    });
    const threadId = threadRes?.thread?.id ?? null;
    const model = threadRes?.model ?? null;
    const nOff1 = session.getNotifications().length;
    const turn1 = await session.turnStart({
      threadId,
      prompt: [
        '请使用 fleet MCP 工具依次完成以下两步（不要修改任何文件）：',
        '1. 调用 `fleet_list_nodes` 查看节点；',
        `2. 调用 \`fleet_delegate\` 把第一轮分页任务派给 \`${NODE_B_ID}\`（允许离线排队）：`,
        `   - requestId: "req-real-del-v1"`,
        `   - taskId: "${TASK_V1_ID}"`,
        `   - projectId: "${PROJECT_ID}"`,
        `   - nodeId: "${NODE_B_ID}"`,
        `   - repoId: "${REPO_ID}"`,
        `   - baseCommit: "${baseCommit}"`,
        `   - branch: "${BRANCH_V1}"`,
        '   - vendor: "claude-code"',
        '   - contractVersion: "v1"',
        '   - offlinePolicy: "queue"',
        '   - objective: "Implement src/pagination.mjs parseLimit for round-1 public contract only (integer 1..100, default 20, invalid throws ERR_INVALID_LIMIT). Keep NotImplementedError export. Do not decide empty/whitespace string behavior. Only edit src/pagination.mjs."',
        '简洁报告任务 ID 与返回状态。',
      ].join('\n'),
    });
    const t1Done = await session.waitForTurnDone(turn1.turn.id, 120000);
    const t1Notifs = session.getNotifications().slice(nOff1);
    const t1Mcp = summarizeAppServerMcpCalls(t1Notifs);
    const t1Tokens = summarizeAppServerTokens(t1Notifs);
    const rss = session.sampleRssBytes();
    report.agentOverhead = {
      ...(report.agentOverhead ?? {}),
      codexInitiator: {
        model,
        threadId,
        turnStatus: t1Done?.turn?.status ?? null,
        wallClockMs: Date.now() - t0,
        tokenUsage: t1Tokens,
        peakRssBytes: rss,
        mcpCalls: t1Mcp.map((c) => ({ tool: c.tool, server: c.server, status: c.status })),
        approvalAuditCount: approvalAudit.length,
        costUsd: '未测（Codex 不上报）',
      },
    };
    const delegatedOk = t1Mcp.some((c) => c.server === 'fleet' && c.tool === 'fleet_delegate' && c.status === 'completed');
    if (t1Done?.turn?.status !== 'completed' || !delegatedOk) {
      throw new Error(`Codex app-server 未成功完成 fleet_delegate: turnStatus=${t1Done?.turn?.status}, calls=${JSON.stringify(t1Mcp.map((c) => ({ tool: c.tool, status: c.status, error: c.error })))}`);
    }
    return { threadId, model, approvalAudit };
  } finally {
    await session.close().catch(() => {});
  }
}

async function runFreshFlow(args) {
  const sessionId = crypto.randomBytes(6).toString('hex');
  const sessionDirName = `vi-session-${sessionId}`;
  const sessionDir = path.join(LOCAL_DIR, sessionDirName);
  const mainSnapBefore = captureRepoSnapshot(PROJECT_ROOT, process.env);

  verifyLocalDirBoundary(LOCAL_DIR, { allowCreate: true });
  const ignoreMatch = checkIgnore(`.local/${sessionDirName}`);

  fs.mkdirSync(sessionDir, { recursive: true });
  const cacheDir = path.join(sessionDir, 'cache');
  const originDir = path.join(sessionDir, 'origin');
  const originRepo = path.join(originDir, 'fixture-pagination.git');
  const repoADir = path.join(sessionDir, 'host-a', 'repo');
  const workerRunDir = path.join(sessionDir, 'host-b', 'worker-run');
  const stateFile = path.join(sessionDir, 'coordinator', 'state.json');
  const bundleDir = path.join(sessionDir, 'coordinator', 'bundles');
  const coordLogFile = path.join(sessionDir, 'coordinator', 'coordinator.log');
  const workerEvidencePath = path.join(workerRunDir, 'worker-evidence.jsonl');
  const emptyGitConfig = path.join(cacheDir, 'empty.gitconfig');
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.mkdirSync(originDir, { recursive: true });
  fs.mkdirSync(path.dirname(repoADir), { recursive: true });
  fs.mkdirSync(workerRunDir, { recursive: true });
  fs.mkdirSync(bundleDir, { recursive: true });
  fs.writeFileSync(emptyGitConfig, '', 'utf8');
  const gitEnv = buildCleanGitEnv(emptyGitConfig);

  const tokenA = `tok-a-${crypto.randomBytes(16).toString('hex')}`;
  const tokenB = `tok-b-${crypto.randomBytes(16).toString('hex')}`;
  const tokenSim = `tok-sim-${crypto.randomBytes(16).toString('hex')}`;
  const tokenAdmin = `tok-admin-${crypto.randomBytes(16).toString('hex')}`;
  const env = {
    FLEET_VI_TOKEN_A: tokenA,
    FLEET_VI_TOKEN_B: tokenB,
    FLEET_VI_TOKEN_SIM: tokenSim,
    FLEET_VI_TOKEN_ADMIN: tokenAdmin,
  };

  const report = {
    ok: false,
    sessionId,
    sessionDir: path.relative(PROJECT_ROOT, sessionDir).replace(/\\/g, '/'),
    mode: args.mode,
    topology: 'single-machine-multi-process',
    realDualMachineVerified: false,
    decisionSource: args.pauseForDecision ? 'pending_ai_simulator' : 'script_replay',
    requestedPolicy: args.policy,
    ignoreMatch,
    commits: {},
    steps: {},
    cleanup: {},
  };

  let coordProc = null;
  let workerProc = null;
  let seedWs = null;
  let pausedForDecision = false;

  try {
    // 1. 创建受控基准源 origin.git（仅含第一轮 8 条公开用例）并由 A 独立 clone
    seedWs = createIsolatedWorkspace({ projectRoot: PROJECT_ROOT, prefix: 'vi-seed' });
    const baselineCommit = seedWs.baselineCommit;
    const bareRes = runCommand('git', ['clone', '--bare', '--quiet', seedWs.workspace.repoDir, originRepo], { env: gitEnv });
    if (bareRes.status !== 0) {
      throw new Error(`create bare origin 失败 (exit=${bareRes.status}): ${bareRes.stderr.trim() || bareRes.stdout.trim()}`);
    }
    // 清理临时种子目录，确保 A 与 B 仅从 origin.git 独立 clone
    safeCleanupWorkspace(seedWs.workspace, { localDir: LOCAL_DIR });
    seedWs = null;

    initRepoFromOrigin({ originBundleOrBarePath: originRepo, repoDir: repoADir, gitEnv });
    const aHead = runGitChecked(repoADir, ['rev-parse', 'HEAD'], gitEnv).trim();
    if (aHead !== baselineCommit) {
      throw new Error(`A clone 基准不匹配: ${aHead} !== ${baselineCommit}`);
    }
    report.commits.S = baselineCommit;
    report.steps.originAndClone = { ok: true, baselineCommit, originRepoRel: path.relative(PROJECT_ROOT, originRepo).replace(/\\/g, '/') };

    // 2. 启动独立 coordinator-cli 进程（监听 127.0.0.1:0）
    const configs = writeSessionConfigs({
      sessionDir,
      coordinatorUrl: 'http://127.0.0.1:0',
      stateFile,
      bundleDir,
      originPath: originRepo,
      repoADir,
      workerRunDir,
      mode: args.mode,
      tokenA,
      tokenB,
      tokenSim,
      tokenAdmin,
    });
    coordProc = await startCoordinatorProc({
      configPath: configs.coordCfgPath,
      env,
      detached: false,
      enableSimulatedHuman: true,
    });
    const coordinatorUrl = coordProc.ready.url;
    const coordinatorPort = coordProc.ready.port;
    updateCoordinatorUrlInConfigs(configs, coordinatorUrl);
    report.coordinator = { url: coordinatorUrl, port: coordinatorPort, pid: coordProc.pid };

    // 3. B Worker 离线阶段：A 提交 queued 任务后退出（真实子进程退出）
    if (args.mode === 'real') {
      await runRealCodexInitiatorFlow({ coordinatorUrl, tokenA, repoADir, baseCommit: baselineCommit, report });
    } else {
      runFleetCli([
        'delegate',
        '--config', configs.initCfgPath,
        '--request-id', `req-del-v1-${sessionId}`,
        '--task-id', TASK_V1_ID,
        '--node', NODE_B_ID,
        '--repo-id', REPO_ID,
        '--base-commit', baselineCommit,
        '--branch', BRANCH_V1,
        '--contract-version', 'v1',
        '--vendor', workerProfiles.get(args.mode).vendor,
        ...(args.mode === 'opencode' ? ['--model', openCodeModel] : []),
        '--offline-policy', 'queue',
        '--objective', 'Implement src/pagination.mjs parseLimit for round-1 public contract (integer 1..100, default 20, invalid throws ERR_INVALID_LIMIT).',
      ], { env });
    }
    // 新开 A 进程查询（模拟 A 退出后重开）
    const offlineCheck = runFleetCli(['task', '--config', configs.initCfgPath, '--task-id', TASK_V1_ID], { env });
    const startsWhileOffline = countExecutorStarts(workerEvidencePath);
    const offlineOk =
      offlineCheck.data?.task?.state === 'queued' &&
      offlineCheck.data?.task?.phase === 'accepted' &&
      startsWhileOffline === 0;
    report.steps.workerOfflineQueued = {
      ok: offlineOk,
      taskId: TASK_V1_ID,
      state: offlineCheck.data?.task?.state ?? null,
      phase: offlineCheck.data?.task?.phase ?? null,
      workerStartsWhileOffline: startsWhileOffline,
    };
    if (!offlineOk) {
      throw new Error(`离线排队校验失败: state=${offlineCheck.data?.task?.state}, starts=${startsWhileOffline}`);
    }

    // 4. 启动独立 worker-cli 进程，主动领取并交付 H1
    workerProc = await startWorkerProc({ configPath: configs.workerCfgPath, env, urlOverride: coordinatorUrl });
    const v1Done = await waitForTaskState(
      configs.initCfgPath,
      env,
      TASK_V1_ID,
      ['completed', 'failed', 'needs_reconciliation'],
      args.mode !== 'mock' ? 180000 : 25000,
    );
    const startsAfterV1 = countExecutorStarts(workerEvidencePath);
    if (v1Done.task.state !== 'completed') {
      throw new Error(`第一轮任务未完成: state=${v1Done.task.state}, error=${JSON.stringify(v1Done.task.error)}`);
    }
    const h1 = v1Done.task.result?.commitSha;
    const h1BundleId = v1Done.task.result?.bundleId;
    if (!h1 || !h1BundleId || startsAfterV1 !== 1) {
      throw new Error(`第一轮交付校验失败: h1=${h1}, bundleId=${h1BundleId}, starts=${startsAfterV1}`);
    }
    report.commits.H1 = h1;
    report.steps.workerDeliverV1 = {
      ok: true,
      taskId: TASK_V1_ID,
      attemptId: v1Done.task.activeAttemptId,
      H1: h1,
      bundleId: h1BundleId,
      workerStarts: startsAfterV1,
      model: v1Done.task.result?.model ?? null,
      effort: v1Done.task.result?.effort ?? null,
      sessionId: v1Done.task.result?.sessionId ?? null,
      resourceUsage: v1Done.task.result?.resourceUsage ?? null,
    };

    // 5. 新开 A 进程按任务号查回 H1 并通过 /v1/bundles 拉取，独立复跑 8 条公开用例
    const resultA = runFleetCli(['result', '--config', configs.initCfgPath, '--task-id', TASK_V1_ID], { env });
    const fetchH1 = runFleetCli([
      'fetch-delivery',
      '--config', configs.initCfgPath,
      '--bundle-id', h1BundleId,
      '--repo', repoADir,
      '--expected-commit', h1,
      '--target-ref', `refs/fleet/deliveries/${TASK_V1_ID}`,
    ], { env });
    const obsPath = path.join(cacheDir, 'h1-observations.json');
    const obsRes = runFleetCli([
      'observe-review',
      '--config', configs.initCfgPath,
      '--repo', repoADir,
      '--commit', h1,
      '--review-cases', REVIEW_CASES_PATH,
      '--out', obsPath,
    ], { env });
    const publicTest = obsRes.data?.publicTest ?? {};
    const v1VerifyOk =
      resultA.data?.result?.commitSha === h1 &&
      fetchH1.data?.commitSha === h1 &&
      publicTest.exitCode === 0 &&
      publicTest.passedCount === 8 &&
      obsRes.data?.judged === false;
    report.steps.initiatorFetchAndObserve = {
      ok: v1VerifyOk,
      fetchedSha: fetchH1.data?.commitSha ?? null,
      publicTest,
      judged: obsRes.data?.judged ?? null,
      reviewObservations: obsRes.data?.reviewObservations ?? [],
    };
    if (!v1VerifyOk) {
      throw new Error(`A 拉取/观察 H1 失败: ${JSON.stringify(report.steps.initiatorFetchAndObserve)}`);
    }

    // 6. 创建待决任务与 waiting_human 决定（绑定 H1 与实际观察值）
    // 先暂停 workerProc，避免它在 delegate 与 request-decision 之间误领占位任务
    await stopChildProcess(workerProc.child);
    workerProc = null;
    runFleetCli([
      'delegate',
      '--config', configs.initCfgPath,
      '--request-id', `req-del-dec-${sessionId}`,
      '--task-id', TASK_DECISION_ID,
      '--root-task-id', TASK_V1_ID,
      '--parent-task-id', TASK_V1_ID,
      '--node', NODE_B_ID,
      '--repo-id', REPO_ID,
      '--base-commit', h1,
      '--branch', BRANCH_DECISION,
      '--contract-version', 'v1',
      '--vendor', workerProfiles.get(args.mode).vendor,
      '--objective', 'Hold for human contract decision on empty string and whitespace-only limit values',
    ], { env });
    const reqDecRes = runFleetCli([
      'request-decision',
      '--config', configs.initCfgPath,
      '--task-id', TASK_DECISION_ID,
      '--impl-commit', h1,
      '--observations-file', obsPath,
      '--summary', '第一轮未约定空串 "" 与纯空格 "   " 的行为，请根据实际观察值选择 V2 策略。',
      '--request-id', `req-dec-${sessionId}`,
    ], { env });
    const decisionId = reqDecRes.data?.decision?.decisionId;
    const decisionTask = reqDecRes.data?.task;
    if (!decisionId || decisionTask?.state !== 'waiting_human') {
      throw new Error(`创建待决事项失败: ${JSON.stringify(reqDecRes.data)}`);
    }
    report.steps.requestDecision = {
      ok: true,
      taskId: TASK_DECISION_ID,
      decisionId,
      attemptId: decisionTask.activeAttemptId,
      expectedVersion: decisionTask.version,
      state: decisionTask.state,
      autoResolved: reqDecRes.data?.autoResolved ?? null,
    };

    // 7. 协调器重启验证：停止协调器、同一 stateFile 重启、重连 A 与 B、确认待办仍在且未重跑、并完成一项无依赖轻量任务
    const restartStart = Date.now();
    await stopChildProcess(coordProc.child);
    coordProc = null;
    coordProc = await startCoordinatorProc({
      configPath: configs.coordCfgPath,
      env,
      portOverride: coordinatorPort,
      detached: args.pauseForDecision,
      logFile: args.pauseForDecision ? path.join(sessionDir, 'coordinator', 'coordinator-paused.log') : null,
      enableSimulatedHuman: true,
    });
    const restartRecoveryMs = Date.now() - restartStart;
    workerProc = await startWorkerProc({ configPath: configs.workerCfgPath, env, urlOverride: coordProc.ready.url });
    await waitForNodeOnline(configs.initCfgPath, env, NODE_B_ID, 12000);

    const decAfterRestart = runFleetCli(['decisions', '--config', configs.opCfgPath, '--task-id', TASK_DECISION_ID], { env });
    const stillPending = (decAfterRestart.data?.decisions ?? []).some(
      (d) => d.decisionId === decisionId && d.status === 'pending_human',
    );
    const startsAfterRestart = countExecutorStarts(workerEvidencePath);
    if (!stillPending || startsAfterRestart !== 1) {
      throw new Error(`重启后待办/启动数异常: stillPending=${stillPending}, starts=${startsAfterRestart}`);
    }

    // 提交一项无依赖轻量任务证明仅暂停相关工作（real 模式用 mock? 不，为了省 token，real 模式跳过额外 Claude 费用或用独立 task）
    let unrelatedSummary = { skipped: true, reason: 'real_mode_cost_control' };
    if (args.mode === 'mock') {
      runFleetCli([
        'delegate',
        '--config', configs.initCfgPath,
        '--request-id', `req-del-unrelated-${sessionId}`,
        '--task-id', TASK_UNRELATED_ID,
        '--node', NODE_B_ID,
        '--repo-id', REPO_ID,
        '--base-commit', baselineCommit,
        '--branch', BRANCH_UNRELATED,
        '--contract-version', 'v1',
        '--vendor', 'mock',
        '--offline-policy', 'queue',
        '--objective', 'Independent lightweight task while decision is waiting_human (implement v1 pagination contract).',
      ], { env });
      const unrelatedDone = await waitForTaskState(configs.initCfgPath, env, TASK_UNRELATED_ID, ['completed', 'failed'], 12000, 150, workerProc);
      const startsAfterUnrelated = countExecutorStarts(workerEvidencePath);
      unrelatedSummary = {
        ok: unrelatedDone.task.state === 'completed' && startsAfterUnrelated === 2,
        taskId: TASK_UNRELATED_ID,
        state: unrelatedDone.task.state,
        commitSha: unrelatedDone.task.result?.commitSha ?? null,
        workerStartsAfterUnrelated: startsAfterUnrelated,
      };
      if (!unrelatedSummary.ok) {
        throw new Error(`无依赖任务验证失败: ${JSON.stringify(unrelatedSummary)}`);
      }
    }

    report.steps.restartAndUnrelatedTask = {
      ok: stillPending && startsAfterRestart === 1 && (args.mode !== 'mock' || unrelatedSummary.ok),
      restartRecoveryMs,
      decisionStillPending: stillPending,
      startsAfterRestart,
      unrelatedTask: unrelatedSummary,
    };

    const sessionFile = path.join(sessionDir, 'session.json');
    const sessionPayload = {
      sessionId,
      sessionDir,
      sessionFile,
      mode: args.mode,
      coordinatorPid: coordProc.pid,
      coordinatorInstanceId: coordProc.ready.instanceId ?? null,
      coordinatorPort,
      coordinatorUrl: coordProc.ready.url,
      coordinatorStateFile: stateFile,
      workerPid: workerProc.pid,
      baselineCommit,
      h1,
      decisionId,
      decisionTaskId: TASK_DECISION_ID,
      decisionAttemptId: decisionTask.activeAttemptId,
      decisionExpectedVersion: decisionTask.version,
      repoADir,
      workerRunDir,
      workerEvidencePath,
      cacheDir,
      emptyGitConfig,
      configs,
      round2: {
        status: 'pending',
        delegateRequestId: `req-del-v2-${sessionId}`,
      },
      createdAt: new Date().toISOString(),
    };

    if (args.pauseForDecision) {
      // 暂停 worker 以避免空闲轮询，保留运行中的协调器与会话目录等待测试操作者提交决定（绝不输出任何令牌）
      await stopChildProcess(workerProc.child);
      workerProc = null;
      sessionPayload.workerPid = null;
      saveSessionCheckpoint(sessionPayload);
      pausedForDecision = true;

      report.ok = true;
      report.paused = true;
      report.resumeDir = sessionDir;
      report.decisionPrompt = {
        decisionId,
        taskId: TASK_DECISION_ID,
        attemptId: decisionTask.activeAttemptId,
        expectedVersion: decisionTask.version,
        implCommit: h1,
        reviewObservations: obsRes.data?.reviewObservations ?? [],
        availablePolicies: ['strict_reject', 'empty_fallback_20', 'trim_empty_fallback_20'],
        tokensPrinted: false,
        operatorSteps: {
          ensureCoordinator: `node ./prototypes/native-agent/operator-session.mjs ensure-coordinator --session-dir "${sessionDir}" --json`,
          listDecisions: `node ./prototypes/native-agent/operator-session.mjs decisions --session-dir "${sessionDir}" --ensure-coordinator --json`,
          submitDecision: `node ./prototypes/native-agent/operator-session.mjs decide --session-dir "${sessionDir}" --policy <POLICY> --rationale "<RATIONALE>" --ensure-coordinator --json`,
          resumeSession: `node ./prototypes/native-agent/virtual-integration.mjs --resume-dir "${sessionDir}" --json`,
          safeCleanupIfKept: `node ./prototypes/native-agent/operator-session.mjs cleanup --session-dir "${sessionDir}" --json`,
        },
        decideCommandHint: `node ./prototypes/native-agent/operator-session.mjs decide --session-dir "${sessionDir}" --policy <POLICY> --rationale "<RATIONALE>" --ensure-coordinator --json`,
        resumeCommandHint: `node ./prototypes/native-agent/virtual-integration.mjs --resume-dir "${sessionDir}" --json`,
      };
      report.cleanup = { retainedForResume: true, sessionDir: report.sessionDir };
      return report;
    }

    // 8. 脚本回放模式：提交确定性决定并验证幂等
    const decideReqId = `req-replay-decide-${sessionId}`;
    const decRes = runFleetCli([
      'decide',
      '--config', configs.opCfgPath,
      '--decision-id', decisionId,
      '--task-id', TASK_DECISION_ID,
      '--attempt-id', decisionTask.activeAttemptId,
      '--impl-commit', h1,
      '--expected-version', String(decisionTask.version),
      '--policy', args.policy,
      '--rationale', `script_replay deterministic choice: ${args.policy}`,
      '--request-id', decideReqId,
      '--mode', 'script_replay',
    ], { env });
    const replayRes = runFleetCli([
      'decide',
      '--config', configs.opCfgPath,
      '--decision-id', decisionId,
      '--task-id', TASK_DECISION_ID,
      '--attempt-id', decisionTask.activeAttemptId,
      '--impl-commit', h1,
      '--expected-version', String(decisionTask.version),
      '--policy', args.policy,
      '--rationale', `script_replay deterministic choice: ${args.policy}`,
      '--request-id', decideReqId,
      '--mode', 'script_replay',
    ], { env });
    if (decRes.data?.decision?.status !== 'resolved_simulated' || replayRes.data?.idempotentReplay !== true) {
      throw new Error(`决定或幂等重放失败: replay=${replayRes.data?.idempotentReplay}`);
    }
    report.steps.scriptReplayDecision = {
      ok: true,
      decisionId,
      policy: args.policy,
      decisionSource: 'script_replay',
      idempotentReplayVerified: replayRes.data?.idempotentReplay === true,
    };

    // 继续运行第二轮与完整 10 条验证
    const round2Session = {
      ...sessionPayload,
      coordProc,
      workerProc,
      env,
      gitEnv,
    };
    try {
      await runRound2AndVerify({
        session: round2Session,
        report,
        policy: args.policy,
        decisionSource: 'script_replay',
      });
    } finally {
      coordProc = round2Session.coordProc;
      workerProc = round2Session.workerProc;
    }
    report.ok = true;
    return report;
  } finally {
    if (!pausedForDecision) {
      let allStopped = true;
      if (workerProc) {
        const stopW = await stopChildProcess(workerProc.child).catch(() => ({ stopped: false }));
        if (!stopW.stopped) allStopped = false;
      }
      if (coordProc) {
        const stopC = await stopChildProcess(coordProc.child).catch(() => ({ stopped: false }));
        if (!stopC.stopped) allStopped = false;
      }
      if (seedWs) {
        try { safeCleanupWorkspace(seedWs.workspace, { localDir: LOCAL_DIR }); } catch { /* ignore */ }
      }
      // 未确认停写时严禁清理现场，保留目录与状态待人工核对
      let hasUnreconciled = false;
      if (fs.existsSync(stateFile)) {
        try {
          const st = readJsonFile(stateFile);
          hasUnreconciled = Object.values(st.tasks ?? {}).some(
            (t) => t.state === 'needs_reconciliation' || (t.cancelPending === true && t.stopConfirmed !== true),
          );
        } catch { /* ignore */ }
      }
      if (!allStopped || hasUnreconciled) {
        report.cleanup = {
          cleaned: false,
          retained: true,
          reason: !allStopped ? 'process_stop_unconfirmed' : 'needs_reconciliation_present',
          targetPath: sessionDir,
        };
        report.ok = false;
      } else if (!args.keep) {
        try {
          report.cleanup = cleanupSessionDir(sessionDir);
        } catch (err) {
          report.cleanup = { cleaned: false, error: err.message, targetPath: sessionDir };
          report.ok = false;
        }
      } else {
        report.cleanup = { cleaned: false, kept: true, targetPath: sessionDir };
      }
    }
    const mainSnapAfter = captureRepoSnapshot(PROJECT_ROOT, process.env);
    report.mainRepoUnchanged =
      mainSnapBefore.status === mainSnapAfter.status &&
      mainSnapBefore.head === mainSnapAfter.head;
    if (!report.mainRepoUnchanged) report.ok = false;
  }
}

async function runResumeFlow(args) {
  const sessionDir = assertCleanSessionDir(args.resumeDir);
  const sessionFile = path.join(sessionDir, 'session.json');
  if (!fs.existsSync(sessionFile)) {
    throw new Error(`找不到会话记录文件: ${sessionFile}`);
  }
  const saved = readJsonFile(sessionFile);
  const env = readJsonFile(saved.configs.secretsPath);
  const gitEnv = buildCleanGitEnv(saved.emptyGitConfig);
  const mainSnapBefore = captureRepoSnapshot(PROJECT_ROOT, process.env);

  const report = {
    ok: false,
    resumedFrom: path.relative(PROJECT_ROOT, sessionDir).replace(/\\/g, '/'),
    sessionId: saved.sessionId,
    mode: saved.mode,
    topology: 'single-machine-multi-process',
    realDualMachineVerified: false,
    commits: {
      S: saved.baselineCommit,
      H1: saved.h1,
    },
    steps: {},
    cleanup: {},
  };

  const session = {
    ...saved,
    sessionFile,
    env,
    gitEnv,
    coordProc: null,
    workerProc: null,
  };

  let retainSessionReason = null;
  let completedSuccessfully = false;

  try {
    await runRound2AndVerify({
      session,
      report,
      policy: args.policy,
      decisionSource: 'ai_simulator',
    });
    report.decisionSource = report.steps.decisionPersistedAndRestart?.decisionSource ?? 'ai_simulator';
    completedSuccessfully = true;
    report.ok = true;
    return report;
  } catch (err) {
    if (err.code === 'ERR_DECISION_STILL_PENDING') {
      retainSessionReason = 'decision_still_pending';
      report.pendingDecision = true;
      report.decisionStatus = err.decisionStatus ?? 'pending_human';
    } else if (err.code === 'ERR_STOP_UNCONFIRMED' || err.code === 'ERR_NEEDS_RECONCILIATION') {
      retainSessionReason = err.code === 'ERR_STOP_UNCONFIRMED' ? 'stop_unconfirmed' : 'needs_reconciliation';
    } else {
      retainSessionReason = 'resume_failed';
    }
    report.ok = false;
    report.error = {
      code: err.code ?? 'ERR_RESUME_FAILED',
      message: err.message,
    };
    report.operatorHint = {
      ensureCoordinator: `node ./prototypes/native-agent/operator-session.mjs ensure-coordinator --session-dir "${sessionDir}" --json`,
      listDecisions: `node ./prototypes/native-agent/operator-session.mjs decisions --session-dir "${sessionDir}" --ensure-coordinator --json`,
      submitDecision: `node ./prototypes/native-agent/operator-session.mjs decide --session-dir "${sessionDir}" --policy <POLICY> --rationale "<RATIONALE>" --ensure-coordinator --json`,
      resumeSession: `node ./prototypes/native-agent/virtual-integration.mjs --resume-dir "${sessionDir}" --json`,
    };
    return report;
  } finally {
    let allStopped = true;
    if (session.workerProc) {
      const stopW = await stopChildProcess(session.workerProc.child).catch(() => ({ stopped: false }));
      if (!stopW.stopped) allStopped = false;
    }

    // 若决定仍未提交：保留现场并安全停掉本次临时拉起的非 detached 协调器（原协调器按需由 operator-session ensure-coordinator 恢复）
    if (session.coordProc) {
      const stopC = await stopChildProcess(session.coordProc.child).catch(() => ({ stopped: false }));
      if (!stopC.stopped) allStopped = false;
    } else if (completedSuccessfully) {
      // 仅在经 /health + instanceId 核验确属本会话协调器后通过 admin shutdown 停机，绝不盲杀旧 PID
      const stopRes = await shutdownSessionCoordinator(session, env).catch(() => ({ stopped: false }));
      if (!stopRes.stopped) allStopped = false;
    }

    // 检查持久化状态是否存在未确认停写/待核对任务
    let hasUnreconciled = false;
    const stateFile = session.coordinatorStateFile ?? path.join(sessionDir, 'coordinator', 'state.json');
    if (fs.existsSync(stateFile)) {
      try {
        const st = readJsonFile(stateFile);
        hasUnreconciled = Object.values(st.tasks ?? {}).some(
          (t) => t.state === 'needs_reconciliation' || (t.cancelPending === true && t.stopConfirmed !== true),
        );
      } catch { /* ignore */ }
    }

    // 关键保护（R1.3）：未决定、恢复失败或未确认停写时严禁删除会话目录，确保可继续操作与复验
    if (!completedSuccessfully) {
      report.cleanup = {
        cleaned: false,
        retained: true,
        reason: retainSessionReason ?? 'resume_not_completed',
        targetPath: sessionDir,
      };
    } else if (!allStopped || hasUnreconciled) {
      report.cleanup = {
        cleaned: false,
        retained: true,
        reason: !allStopped ? 'process_stop_unconfirmed' : 'needs_reconciliation_present',
        targetPath: sessionDir,
      };
      report.ok = false;
    } else if (!args.keep) {
      try {
        report.cleanup = cleanupSessionDir(sessionDir);
      } catch (err) {
        report.cleanup = { cleaned: false, error: err.message, targetPath: sessionDir };
        report.ok = false;
      }
    } else {
      report.cleanup = { cleaned: false, kept: true, targetPath: sessionDir };
    }

    const mainSnapAfter = captureRepoSnapshot(PROJECT_ROOT, process.env);
    report.mainRepoUnchanged =
      mainSnapBefore.status === mainSnapAfter.status &&
      mainSnapBefore.head === mainSnapAfter.head;
    if (!report.mainRepoUnchanged) report.ok = false;
  }
}

// 修正：确保 runFreshFlow 也能捕获 runRound2AndVerify 内部替换的 coordProc
async function main() {
  const args = parseArgs(process.argv.slice(2));
  const report = args.resumeDir ? await runResumeFlow(args) : await runFreshFlow(args);
  if (args.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    process.stderr.write(
      `[virtual-integration] ok=${report.ok} mode=${report.mode} decisionSource=${report.decisionSource} paused=${Boolean(report.paused)} cleaned=${Boolean(report.cleanup?.cleaned)} mainRepoUnchanged=${report.mainRepoUnchanged}\n`,
    );
  }
  process.exitCode = report.ok ? 0 : 1;
}

main().catch((err) => {
  process.stderr.write(`[virtual-integration] 致命错误: ${err.message}\n`);
  process.exitCode = 1;
});
