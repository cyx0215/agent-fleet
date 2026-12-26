#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { createGitBundle, initRepoFromOrigin } from './lib/git-transport.mjs';
import {
  ADMIN_ACTIONS,
  DELEGATE_ACTIONS,
  OPERATOR_SIM_ACTIONS,
  WORKER_ACTIONS,
} from './lib/protocol.mjs';
import { WorkerClient } from './lib/worker-core.mjs';
import {
  buildCleanGitEnv,
  captureRepoSnapshot,
  createIsolatedWorkspace,
  runCommand,
  runGitChecked,
  safeCleanupWorkspace,
  verifyLocalDirBoundary,
} from './lib/workspace.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..', '..');
const LOCAL_DIR = path.join(PROJECT_ROOT, '.local');
const COORDINATOR_CLI = path.join(__dirname, 'coordinator-cli.mjs');
const WORKER_CLI = path.join(__dirname, 'worker-cli.mjs');
const FLEET_CLI = path.join(__dirname, 'fleet-cli.mjs');
const PACK_BUNDLE = path.join(__dirname, 'pack-bundle.mjs');
const VIRTUAL_INTEGRATION = path.join(__dirname, 'virtual-integration.mjs');
const OPERATOR_SESSION = path.join(__dirname, 'operator-session.mjs');

const PROJECT_ID = 'proj-r1-regressions';
const REPO_ID = 'fixture/pagination';
const NODE_B_ID = 'node-b-r1';
const WORKER_B_ID = 'worker-b-r1';
const RECOVERY_TARGET_MS = 30000;

function parseArgs(argv) {
  let json = false;
  let keep = false;
  for (const arg of argv) {
    if (arg === '--json') json = true;
    else if (arg === '--keep') keep = true;
    else if (arg === '--help' || arg === '-h') {
      process.stdout.write('用法: node ./prototypes/native-agent/test-r1-regressions.mjs [--json] [--keep]\n');
      process.exit(0);
    } else {
      throw new Error(`未知参数: ${arg}`);
    }
  }
  return { json, keep };
}

function writeJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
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
  if (!Number.isInteger(pid) || pid <= 0 || !isProcessAlive(pid)) return true;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 10000,
    });
  } else {
    try { process.kill(-pid, 'SIGKILL'); } catch {
      try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
    }
  }
  return !isProcessAlive(pid);
}

async function stopChild(child) {
  if (!child || !child.pid) return;
  if (child.exitCode !== null || child.signalCode !== null) return;
  const done = new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), 3000);
    timer.unref?.();
    child.once('close', () => { clearTimeout(timer); resolve(true); });
  });
  killPidTree(child.pid);
  await done;
}

// 失败回报必须保留退出信息，且不得包含任何成功交付的引用。
function failedWithoutDelivery(task) {
  const result = task?.result;
  return task?.state === 'failed' && task.stopConfirmed === true &&
    Number.isInteger(result?.exitCode) && result.exitCode !== 0 &&
    !result.commitSha && !result.bundleId && !result.deliveryId && !result.testSummary;
}

function readEvidence(evidencePath) {
  if (!fs.existsSync(evidencePath)) return [];
  return fs.readFileSync(evidencePath, 'utf8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

function countStarts(evidencePath, taskId = null) {
  return readEvidence(evidencePath).filter(
    (e) => e.phase === 'executor_started' && (!taskId || e.taskId === taskId),
  ).length;
}

async function httpReq(baseUrl, token, method, apiPath, body = undefined) {
  const res = await fetch(`${baseUrl}${apiPath}`, {
    method,
    headers: {
      // 同步子进程可能占用数秒。测试请求不复用这期间已被协调器关闭的连接。
      Connection: 'close',
      Accept: 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json; charset=utf-8' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  }).catch(err => {
    throw new Error(`请求失败 ${method} ${apiPath} (${err.cause?.code ?? err.message})`, { cause: err });
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : {}; } catch { data = { rawText: text }; }
  return { status: res.status, ok: res.ok, data };
}

function runNodeScript(scriptPath, args = [], { cwd = PROJECT_ROOT, env = {}, timeoutMs = 60000 } = {}) {
  const res = spawnSync(process.execPath, [scriptPath, ...args], {
    cwd,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    windowsHide: true,
    timeout: timeoutMs,
  });
  let parsed = null;
  const trimmed = (res.stdout || '').trim();
  if (trimmed) {
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      const lines = trimmed.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        try { parsed = JSON.parse(lines[i]); break; } catch { /* continue */ }
      }
    }
  }
  return {
    status: res.status,
    stdout: res.stdout ?? '',
    stderr: (res.stderr ?? '').trim(),
    parsed,
  };
}

async function startCoordinatorProc({ configPath, env, portOverride = null, enableSimulatedHuman = true, cwd = PROJECT_ROOT, cliPath = COORDINATOR_CLI }) {
  const args = [cliPath, '--config', configPath, '--json'];
  if (enableSimulatedHuman) args.push('--enable-simulated-human');
  if (Number.isInteger(portOverride)) args.push('--port', String(portOverride));
  const child = spawn(process.execPath, args, {
    cwd,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const stderrLines = [];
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
      try {
        const msg = JSON.parse(line.trim());
        if (msg?.event === 'coordinator.ready') {
          clearTimeout(timer);
          resolve(msg);
        }
      } catch { /* ignore */ }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`coordinator-cli 退出 (code=${code}): ${stderrLines.join(' | ')}`));
    });
  });
  return { child, pid: child.pid, ready, rl };
}

async function runWorkerOnce({ configPath, env, urlOverride = null, mockFault = null, cwd = PROJECT_ROOT, cliPath = WORKER_CLI }) {
  const args = [cliPath, '--config', configPath, '--once', '--json'];
  if (urlOverride) args.push('--url', urlOverride);
  if (mockFault) args.push('--mock-fault', mockFault);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    const timer = setTimeout(() => {
      killPidTree(child.pid);
      reject(new Error(`worker-cli --once 超时`));
    }, 25000);
    child.once('close', (code) => {
      clearTimeout(timer);
      const lines = stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      let lastJson = null;
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        try { lastJson = JSON.parse(lines[i]); break; } catch { /* continue */ }
      }
      resolve({ status: code, lastJson, stdout, stderr: stderr.trim() });
    });
  });
}

async function startWorkerLoop({ configPath, env, urlOverride = null, cwd = PROJECT_ROOT, cliPath = WORKER_CLI }) {
  const args = [cliPath, '--config', configPath, '--json', '--poll-interval-ms', '80'];
  if (urlOverride) args.push('--url', urlOverride);
  const child = spawn(process.execPath, args, {
    cwd,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  const ready = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('worker-cli loop 启动超时')), 10000);
    rl.on('line', (line) => {
      try {
        const msg = JSON.parse(line.trim());
        if (msg?.event === 'worker.ready') {
          clearTimeout(timer);
          resolve(msg);
        }
      } catch { /* ignore */ }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`worker-cli loop 退出 code=${code}`));
    });
  });
  return { child, pid: child.pid, ready, rl };
}

function cleanupRegDir(rootDir) {
  verifyLocalDirBoundary(LOCAL_DIR, { allowCreate: false });
  const resolved = path.resolve(rootDir);
  const norm = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  if (norm(path.dirname(resolved)) !== norm(LOCAL_DIR) || !/^r1-reg-[0-9a-f]{12}$/.test(path.basename(resolved))) {
    throw new Error(`拒绝清理越界目录: ${resolved}`);
  }
  const stack = [resolved];
  const gitRepos = [];
  const rootNorm = norm(resolved);
  const rootPrefix = rootNorm.endsWith(path.sep) ? rootNorm : `${rootNorm}${path.sep}`;
  while (stack.length > 0) {
    const cur = stack.pop();
    for (const dirent of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, dirent.name);
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) throw new Error(`存在符号链接，拒绝删除: ${full}`);
      if (st.isDirectory()) {
        if (dirent.name === '.git') gitRepos.push(cur);
        else stack.push(full);
      }
    }
  }
  const emptyCfg = path.join(resolved, 'cache', 'empty.gitconfig');
  const gitEnv = buildCleanGitEnv(emptyCfg);
  for (const repo of gitRepos) {
    const wtRes = runCommand('git', ['-C', repo, 'worktree', 'list', '--porcelain'], { env: gitEnv });
    if (wtRes.status !== 0) continue;
    for (const line of wtRes.stdout.split(/\r?\n/)) {
      if (!line.startsWith('worktree ')) continue;
      const wt = line.slice('worktree '.length).trim();
      if (norm(wt) === norm(repo)) continue;
      if (!norm(wt).startsWith(rootPrefix)) throw new Error(`越界 worktree: ${wt}`);
      runCommand('git', ['-C', repo, 'worktree', 'remove', '--force', wt], { env: gitEnv });
    }
  }
  fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 4, retryDelay: 120 });
  return { cleaned: !fs.existsSync(resolved), targetPath: resolved };
}

async function run() {
  const args = parseArgs(process.argv.slice(2));
  const mainSnapBefore = captureRepoSnapshot(PROJECT_ROOT, process.env);
  const runId = crypto.randomBytes(6).toString('hex');
  const rootDir = path.join(LOCAL_DIR, `r1-reg-${runId}`);

  verifyLocalDirBoundary(LOCAL_DIR, { allowCreate: true });
  const ignoreRes = runCommand('git', ['-C', PROJECT_ROOT, 'check-ignore', '--', `.local/r1-reg-${runId}`]);
  if (ignoreRes.status !== 0) {
    throw new Error(`git check-ignore 未命中 .local/r1-reg-${runId}`);
  }

  const cacheDir = path.join(rootDir, 'cache');
  const originRepo = path.join(rootDir, 'origin', 'fixture-pagination.git');
  const observerRepo = path.join(rootDir, 'observer-a', 'repo');
  const stateFile = path.join(rootDir, 'coordinator', 'state.json');
  const bundleDir = path.join(rootDir, 'coordinator', 'bundles');
  const workerRunDir = path.join(rootDir, 'worker-b-run');
  const workerEvidence = path.join(workerRunDir, 'worker-evidence.jsonl');
  const emptyCfg = path.join(cacheDir, 'empty.gitconfig');
  fs.mkdirSync(rootDir);
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.mkdirSync(path.dirname(originRepo), { recursive: true });
  fs.mkdirSync(path.dirname(observerRepo), { recursive: true });
  fs.mkdirSync(bundleDir, { recursive: true });
  fs.mkdirSync(workerRunDir, { recursive: true });
  fs.writeFileSync(emptyCfg, '', 'utf8');
  const gitEnv = buildCleanGitEnv(emptyCfg);

  const tokenA = `tok-r1a-${crypto.randomBytes(12).toString('hex')}`;
  const tokenARevoke = `tok-r1ar-${crypto.randomBytes(12).toString('hex')}`;
  const tokenB = `tok-r1b-${crypto.randomBytes(12).toString('hex')}`;
  const tokenB2 = `tok-r1b2-${crypto.randomBytes(12).toString('hex')}`;
  const tokenBRevoke = `tok-r1br-${crypto.randomBytes(12).toString('hex')}`;
  const tokenAdmin = `tok-r1adm-${crypto.randomBytes(12).toString('hex')}`;
  const env = {
    FLEET_R1_TOKEN_A: tokenA,
    FLEET_R1_TOKEN_A_REV: tokenARevoke,
    FLEET_R1_TOKEN_B: tokenB,
    FLEET_R1_TOKEN_B2: tokenB2,
    FLEET_R1_TOKEN_B_REV: tokenBRevoke,
    FLEET_R1_TOKEN_ADMIN: tokenAdmin,
  };

  const results = {};
  let coordProc = null;
  let activeWorker = null;
  let activeWorker2 = null;
  let dryCoordProc = null;
  let seedWs = null;
  let r13ResumeDir = null;
  let failure = null;

  try {
    seedWs = createIsolatedWorkspace({ projectRoot: PROJECT_ROOT, prefix: 'r1-seed' });
    const baseCommit = seedWs.baselineCommit;
    const bareRes = runCommand('git', ['clone', '--bare', '--quiet', seedWs.workspace.repoDir, originRepo], { env: gitEnv });
    if (bareRes.status !== 0) throw new Error(`bare clone 失败: ${bareRes.stderr}`);
    safeCleanupWorkspace(seedWs.workspace, { localDir: LOCAL_DIR });
    seedWs = null;
    initRepoFromOrigin({ originBundleOrBarePath: originRepo, repoDir: observerRepo, gitEnv });

    const coordCfgPath = path.join(rootDir, 'coordinator.json');
    const workerCfgPath = path.join(rootDir, 'worker-b.json');
    const workerModelCfgPath = path.join(rootDir, 'worker-b-model.json');
    const workerRevCfgPath = path.join(rootDir, 'worker-b-rev.json');

    writeJson(coordCfgPath, {
      host: '127.0.0.1',
      port: 0,
      enableSimulatedHuman: true,
      stateFile,
      bundleDir,
      nodes: [
        { nodeId: NODE_B_ID, label: 'R1 Worker B', platform: process.platform, status: 'offline', capabilities: ['mock', 'git-delivery'], projects: [PROJECT_ID] },
        { nodeId: 'node-b-r1-rev', label: 'R1 Revokable Worker', platform: process.platform, status: 'offline', capabilities: ['mock', 'git-delivery'], projects: [PROJECT_ID] },
      ],
      tokens: [
        { tokenEnv: 'FLEET_R1_TOKEN_A', actorId: 'agent-r1-a', actorType: 'agent', projectId: PROJECT_ID, allowedActions: [...DELEGATE_ACTIONS, 'bundle_upload', 'bundle_download', 'list_decisions'], allowedNodes: [NODE_B_ID, 'node-b-r1-rev'] },
        { tokenEnv: 'FLEET_R1_TOKEN_A_REV', actorId: 'agent-r1-revokable', actorType: 'agent', projectId: PROJECT_ID, allowedActions: [...DELEGATE_ACTIONS, 'bundle_upload', 'bundle_download', 'list_decisions'], allowedNodes: [NODE_B_ID, 'node-b-r1-rev'] },
        { tokenEnv: 'FLEET_R1_TOKEN_B', actorId: WORKER_B_ID, actorType: 'worker', workerId: WORKER_B_ID, projectId: PROJECT_ID, allowedActions: [...WORKER_ACTIONS], allowedNodes: [NODE_B_ID] },
        { tokenEnv: 'FLEET_R1_TOKEN_B2', actorId: 'worker-b-r1-impostor', actorType: 'worker', workerId: 'worker-b-r1-impostor', projectId: PROJECT_ID, allowedActions: [...WORKER_ACTIONS], allowedNodes: [NODE_B_ID] },
        { tokenEnv: 'FLEET_R1_TOKEN_B_REV', actorId: 'worker-b-r1-rev', actorType: 'worker', workerId: 'worker-b-r1-rev', projectId: PROJECT_ID, allowedActions: [...WORKER_ACTIONS], allowedNodes: ['node-b-r1-rev'] },
        { tokenEnv: 'FLEET_R1_TOKEN_ADMIN', actorId: 'admin-r1', actorType: 'admin', projectId: PROJECT_ID, allowedActions: [...ADMIN_ACTIONS], allowedNodes: ['*'] },
      ],
    });

    coordProc = await startCoordinatorProc({ configPath: coordCfgPath, env, enableSimulatedHuman: true });
    const coordUrl = coordProc.ready.url;

    // 贴近示例配置：executor=mock, allowedModels=[]，并配置节点级限制
    writeJson(workerCfgPath, {
      workerId: WORKER_B_ID,
      nodeId: NODE_B_ID,
      projectId: PROJECT_ID,
      coordinatorUrl: coordUrl,
      tokenEnv: 'FLEET_R1_TOKEN_B',
      runDir: workerRunDir,
      pollIntervalMs: 80,
      executor: 'mock',
      allowedModels: [],
      maxAttempts: 2,
      timeoutMs: 15000,
      protectedBranches: ['main', 'master', 'release/prod'],
      allowedBranchPrefixes: ['codex/'],
      allowedPaths: ['src/pagination.mjs'],
      projectMappings: { [REPO_ID]: originRepo },
    });

    // 允许 mock-deterministic 的对照 Worker（验证匹配模型成功）
    const workerModelRunDir = path.join(rootDir, 'worker-b-model-run');
    writeJson(workerModelCfgPath, {
      workerId: WORKER_B_ID,
      nodeId: NODE_B_ID,
      projectId: PROJECT_ID,
      coordinatorUrl: coordUrl,
      tokenEnv: 'FLEET_R1_TOKEN_B',
      runDir: workerModelRunDir,
      pollIntervalMs: 80,
      executor: 'mock',
      allowedModels: ['mock-deterministic'],
      maxAttempts: 3,
      timeoutMs: 15000,
      protectedBranches: ['main', 'master'],
      allowedBranchPrefixes: ['codex/'],
      allowedPaths: ['src/pagination.mjs'],
      projectMappings: { [REPO_ID]: originRepo },
    });

    const workerRevRunDir = path.join(rootDir, 'worker-b-rev-run');
    writeJson(workerRevCfgPath, {
      workerId: 'worker-b-r1-rev',
      nodeId: 'node-b-r1-rev',
      projectId: PROJECT_ID,
      coordinatorUrl: coordUrl,
      tokenEnv: 'FLEET_R1_TOKEN_B_REV',
      runDir: workerRevRunDir,
      pollIntervalMs: 80,
      executor: 'mock',
      allowedModels: [],
      maxAttempts: 3,
      timeoutMs: 15000,
      projectMappings: { [REPO_ID]: originRepo },
    });

    // =========================================================================
    // R1.1 执行器和本机限制回归
    // =========================================================================
    {
      const startsBefore = countStarts(workerEvidence);
      const repoSnapBefore = captureRepoSnapshot(observerRepo, gitEnv);

      // 1. 构造未知执行器 Worker 必须直接报错，绝不回落 mock
      let unknownCtorCode = null;
      try {
        new WorkerClient({
          workerId: 'w-bad',
          nodeId: NODE_B_ID,
          projectId: PROJECT_ID,
          coordinatorUrl: coordUrl,
          token: tokenB,
          executor: 'gemini-unknown',
          runDir: path.join(rootDir, 'bad-ctor-run'),
        });
      } catch (err) {
        unknownCtorCode = err.code ?? 'ERR';
      }

      const rejectCases = [
        { id: 'r11-vendor-claude', body: { vendor: 'claude' }, wantCode: 'ERR_EXECUTOR_MISMATCH' },
        { id: 'r11-vendor-claude-alias', body: { vendor: 'claude-code' }, wantCode: 'ERR_EXECUTOR_MISMATCH' },
        { id: 'r11-vendor-unknown', body: { vendor: 'unknown-runner' }, wantCode: 'ERR_UNSUPPORTED_EXECUTOR' },
        { id: 'r11-model-denied', body: { model: 'forbidden-test-model' }, wantCode: 'ERR_MODEL_NOT_ALLOWED' },
        // 关键复现：附加任务侧同名 allowedModels 绝不能扩大节点本机模型限制
        { id: 'r11-model-expand-attempt', body: { model: 'forbidden-test-model', allowedModels: ['forbidden-test-model'] }, wantCode: 'ERR_MODEL_NOT_ALLOWED' },
        { id: 'r11-timeout-expand', body: { timeoutMs: 25000 }, wantCode: 'ERR_TIMEOUT_EXCEEDS_NODE_LIMIT' },
        { id: 'r11-max-attempts-expand', body: { maxAttempts: 5 }, wantCode: 'ERR_MAX_ATTEMPTS_EXCEEDS_NODE_LIMIT' },
        { id: 'r11-path-expand', body: { expectedFiles: ['README.md'] }, wantCode: 'ERR_PATH_NOT_ALLOWED' },
        { id: 'r11-path-protected', body: { expectedFiles: ['tests/caller.test.mjs'] }, wantCode: 'ERR_PATH_NOT_ALLOWED' },
        { id: 'r11-branch-protected', body: { branch: 'release/prod' }, wantCode: 'ERR_PROTECTED_BRANCH' },
        { id: 'r11-branch-prefix', body: { branch: 'feat/escape-prefix' }, wantCode: 'ERR_BRANCH_NOT_ALLOWED' },
      ];

      const rejectObserved = {};
      for (const rc of rejectCases) {
        await httpReq(coordUrl, tokenA, 'POST', '/v1/delegate', {
          requestId: `req-${rc.id}`,
          taskId: rc.id,
          nodeId: NODE_B_ID,
          repoId: REPO_ID,
          baseCommit,
          branch: rc.body.branch ?? `codex/${rc.id}`,
          offlinePolicy: 'queue',
          objective: `R1.1 reject check ${rc.id}`,
          ...rc.body,
        });
        const wRes = await runWorkerOnce({ configPath: workerCfgPath, env, urlOverride: coordUrl });
        const tState = await httpReq(coordUrl, tokenA, 'GET', `/v1/tasks/${rc.id}`);
        rejectObserved[rc.id] = {
          code: wRes.lastJson?.execution?.errorCode ?? null,
          wantCode: rc.wantCode,
          state: tState.data?.task?.state ?? null,
          noDelivery: failedWithoutDelivery(tState.data?.task),
        };
      }

      const startsAfterRejects = countStarts(workerEvidence);
      const repoSnapAfterRejects = captureRepoSnapshot(observerRepo, gitEnv);

      // 2. 合理默认（未指定 vendor/model）与别名/匹配模型成功路径
      await httpReq(coordUrl, tokenA, 'POST', '/v1/delegate', {
        requestId: 'req-r11-default-ok',
        taskId: 'r11-default-ok',
        nodeId: NODE_B_ID,
        repoId: REPO_ID,
        baseCommit,
        branch: 'codex/r11-default-ok',
        offlinePolicy: 'queue',
        objective: 'Default vendor/model succeeds',
      });
      const defaultOkRes = await runWorkerOnce({ configPath: workerCfgPath, env, urlOverride: coordUrl });
      const defaultTask = await httpReq(coordUrl, tokenA, 'GET', '/v1/tasks/r11-default-ok');

      await httpReq(coordUrl, tokenA, 'POST', '/v1/delegate', {
        requestId: 'req-r11-alias-model-ok',
        taskId: 'r11-alias-model-ok',
        nodeId: NODE_B_ID,
        repoId: REPO_ID,
        baseCommit,
        branch: 'codex/r11-alias-model-ok',
        vendor: 'mock-executor',
        model: 'mock-deterministic',
        offlinePolicy: 'queue',
        objective: 'Matching vendor alias and allowed model succeeds',
      });
      const aliasOkRes = await runWorkerOnce({ configPath: workerModelCfgPath, env, urlOverride: coordUrl });
      const aliasTask = await httpReq(coordUrl, tokenA, 'GET', '/v1/tasks/r11-alias-model-ok');

      // 3. 原生模型写入前确认（离线零费用替身：Codex threadStart 与 Claude plan 探测均在发写入指令前拦截）
      let codexTurnStartCalls = 0;
      const codexWorker = new WorkerClient({
        workerId: WORKER_B_ID,
        nodeId: NODE_B_ID,
        projectId: PROJECT_ID,
        coordinatorUrl: coordUrl,
        token: tokenB,
        executor: 'codex',
        allowedModels: ['gpt-6.3-astra'],
        runDir: path.join(rootDir, 'codex-unconfirmed-run'),
        projectMappings: { [REPO_ID]: originRepo },
        codexAdapterFactory: async () => ({
          startAppServer: async () => ({
            pid: process.pid,
            threadStart: async () => ({ thread: { id: 'thr-1' }, model: 'unexpected-model-x' }),
            turnStart: async () => { codexTurnStartCalls += 1; return { turn: { id: 'turn-1' } }; },
            waitForTurnDone: async () => ({ turn: { status: 'completed' } }),
            close: async () => {},
          }),
        }),
      });
      await httpReq(coordUrl, tokenA, 'POST', '/v1/delegate', {
        requestId: 'req-r11-codex-unconfirmed',
        taskId: 'r11-codex-unconfirmed',
        nodeId: NODE_B_ID,
        repoId: REPO_ID,
        baseCommit,
        branch: 'codex/r11-codex-unconfirmed',
        vendor: 'codex-cli',
        model: 'gpt-6.3-astra',
        offlinePolicy: 'queue',
        objective: 'Codex unconfirmed model must not invoke turnStart',
      });
      const codexUnconfRes = await codexWorker.runOnce();
      const codexUnconfTask = await httpReq(coordUrl, tokenA, 'GET', '/v1/tasks/r11-codex-unconfirmed');

      let claudeWriteCalls = 0;
      let claudeProbeCalls = 0;
      const claudeWorker = new WorkerClient({
        workerId: WORKER_B_ID,
        nodeId: NODE_B_ID,
        projectId: PROJECT_ID,
        coordinatorUrl: coordUrl,
        token: tokenB,
        executor: 'claude',
        allowedModels: ['claude-opus-5-5'],
        runDir: path.join(rootDir, 'claude-unconfirmed-run'),
        projectMappings: { [REPO_ID]: originRepo },
        claudeAdapterFactory: async () => ({
          runPrint: async (opts) => {
            if (opts.permissionMode === 'plan') {
              claudeProbeCalls += 1;
              opts.onEvent?.({ type: 'system', subtype: 'init', raw: { model: 'claude-wrong-1' } });
              return { exitCode: 0, model: 'claude-wrong-1', aborted: true, aliveAfterExit: false };
            }
            claudeWriteCalls += 1;
            return { exitCode: 0, model: 'claude-wrong-1', aborted: false, aliveAfterExit: false };
          },
        }),
      });
      await httpReq(coordUrl, tokenA, 'POST', '/v1/delegate', {
        requestId: 'req-r11-claude-unconfirmed',
        taskId: 'r11-claude-unconfirmed',
        nodeId: NODE_B_ID,
        repoId: REPO_ID,
        baseCommit,
        branch: 'codex/r11-claude-unconfirmed',
        vendor: 'claude-code',
        model: 'claude-opus-5-5',
        offlinePolicy: 'queue',
        objective: 'Claude unconfirmed model must not invoke write runPrint',
      });
      const claudeUnconfRes = await claudeWorker.runOnce();
      const claudeUnconfTask = await httpReq(coordUrl, tokenA, 'GET', '/v1/tasks/r11-claude-unconfirmed');

      const allRejectsPassed = rejectCases.every(
        (rc) =>
          rejectObserved[rc.id].code === rc.wantCode &&
          rejectObserved[rc.id].state === 'failed' &&
          rejectObserved[rc.id].noDelivery === true,
      );

      const ok =
        unknownCtorCode === 'ERR_UNSUPPORTED_EXECUTOR' &&
        allRejectsPassed &&
        startsAfterRejects === startsBefore &&
        repoSnapBefore.head === repoSnapAfterRejects.head &&
        repoSnapBefore.status === repoSnapAfterRejects.status &&
        defaultOkRes.lastJson?.ok === true && defaultTask.data?.task?.state === 'completed' &&
        aliasOkRes.lastJson?.ok === true && aliasTask.data?.task?.state === 'completed' &&
        codexUnconfRes.execution?.errorCode === 'ERR_MODEL_UNCONFIRMED' &&
        codexTurnStartCalls === 0 &&
        failedWithoutDelivery(codexUnconfTask.data?.task) &&
        claudeUnconfRes.execution?.errorCode === 'ERR_MODEL_UNCONFIRMED' &&
        claudeProbeCalls === 1 &&
        claudeWriteCalls === 0 &&
        failedWithoutDelivery(claudeUnconfTask.data?.task);

      results.r1_1_executor_and_node_limits = {
        ok,
        unknownCtorCode,
        startsDeltaDuringRejects: startsAfterRejects - startsBefore,
        repoUnchangedDuringRejects: repoSnapBefore.head === repoSnapAfterRejects.head && repoSnapBefore.status === repoSnapAfterRejects.status,
        rejectObserved,
        defaultPathCompleted: defaultTask.data?.task?.state === 'completed',
        aliasAndModelMatchedCompleted: aliasTask.data?.task?.state === 'completed',
        codexUnconfirmed: { code: codexUnconfRes.execution?.errorCode, turnStartCalls: codexTurnStartCalls },
        claudeUnconfirmed: { code: claudeUnconfRes.execution?.errorCode, probeCalls: claudeProbeCalls, writeCalls: claudeWriteCalls },
      };
    }

    // =========================================================================
    // R1.2 远程取消自主停写、证据不足冻结、回报丢失重放与撤销规则回归
    // =========================================================================
    {
      // 1. 在线正常场景：仅发起端请求取消，测试端观察 30s 内停写确认，且同一 Worker 继续接单
      const del1 = await httpReq(coordUrl, tokenA, 'POST', '/v1/delegate', {
        requestId: 'req-r12-online-cancel',
        taskId: 'r12-online-cancel',
        nodeId: NODE_B_ID,
        repoId: REPO_ID,
        baseCommit,
        branch: 'codex/r12-online-cancel',
        offlinePolicy: 'queue',
        mockFault: 'stall_for_cancel',
        objective: 'R1.2 online remote cancel',
      });
      const att1 = del1.data?.attempt?.attemptId;
      activeWorker = await startWorkerLoop({ configPath: workerCfgPath, env, urlOverride: coordUrl });

      let pid1 = null;
      const d1 = Date.now() + 10000;
      while (Date.now() < d1) {
        const st = await httpReq(coordUrl, tokenA, 'GET', '/v1/tasks/r12-online-cancel');
        if (st.data?.task?.phase === 'executing' && st.data?.task?.pid) {
          pid1 = st.data.task.pid;
          break;
        }
        await new Promise((r) => setTimeout(r, 60));
      }
      const aliveBefore1 = pid1 ? isProcessAlive(pid1) : false;
      const tCancel0 = Date.now();
      await httpReq(coordUrl, tokenA, 'POST', '/v1/tasks/r12-online-cancel/cancel', {
        requestId: 'req-r12-cancel-1', attemptId: att1, reason: 'r12_remote_cancel',
      });
      let state1 = null;
      let stopConf1 = false;
      const c1Deadline = Date.now() + RECOVERY_TARGET_MS;
      while (Date.now() < c1Deadline) {
        const st = await httpReq(coordUrl, tokenA, 'GET', '/v1/tasks/r12-online-cancel');
        state1 = st.data?.task?.state ?? null;
        stopConf1 = Boolean(st.data?.task?.stopConfirmed);
        if (state1 === 'cancelled' && stopConf1) break;
        await new Promise((r) => setTimeout(r, 60));
      }
      const onlineCancelMs = Date.now() - tCancel0;
      const aliveAfter1 = pid1 ? isProcessAlive(pid1) : false;

      // 同一 Worker 不重启立即接下一单
      await httpReq(coordUrl, tokenA, 'POST', '/v1/delegate', {
        requestId: 'req-r12-after-cancel-ok',
        taskId: 'r12-after-cancel-ok',
        nodeId: NODE_B_ID,
        repoId: REPO_ID,
        baseCommit,
        branch: 'codex/r12-after-cancel-ok',
        offlinePolicy: 'queue',
        objective: 'Same worker accepts new task after confirmed cancel',
      });
      let followState = null;
      const fDeadline = Date.now() + 15000;
      while (Date.now() < fDeadline) {
        const st = await httpReq(coordUrl, tokenA, 'GET', '/v1/tasks/r12-after-cancel-ok');
        followState = st.data?.task?.state ?? null;
        if (followState === 'completed' || followState === 'failed') break;
        await new Promise((r) => setTimeout(r, 80));
      }

      // 2. 回报丢失（drop_reconcile_receipt_once）：先保留 pendingReconcile，下个周期自动重放并确认 cancelled
      const delDrop = await httpReq(coordUrl, tokenA, 'POST', '/v1/delegate', {
        requestId: 'req-r12-drop-reconcile',
        taskId: 'r12-drop-reconcile',
        nodeId: NODE_B_ID,
        repoId: REPO_ID,
        baseCommit,
        branch: 'codex/r12-drop-reconcile',
        offlinePolicy: 'queue',
        mockFault: 'drop_reconcile_receipt_once',
        objective: 'R1.2 dropped reconcile receipt replays on next tick',
      });
      const attDrop = delDrop.data?.attempt?.attemptId;
      const dDrop = Date.now() + 10000;
      while (Date.now() < dDrop) {
        const st = await httpReq(coordUrl, tokenA, 'GET', '/v1/tasks/r12-drop-reconcile');
        if (st.data?.task?.phase === 'executing' && st.data?.task?.pid) break;
        await new Promise((r) => setTimeout(r, 60));
      }
      await httpReq(coordUrl, tokenA, 'POST', '/v1/tasks/r12-drop-reconcile/cancel', {
        requestId: 'req-r12-cancel-drop', attemptId: attDrop, reason: 'r12_drop_receipt_test',
      });
      let dropFinalState = null;
      const dropDeadline = Date.now() + RECOVERY_TARGET_MS;
      while (Date.now() < dropDeadline) {
        const st = await httpReq(coordUrl, tokenA, 'GET', '/v1/tasks/r12-drop-reconcile');
        dropFinalState = st.data?.task?.state ?? null;
        if (dropFinalState === 'cancelled' && st.data?.task?.stopConfirmed === true) break;
        await new Promise((r) => setTimeout(r, 80));
      }
      const sawReceiptDropped = readEvidence(workerEvidence).some(
        (e) => e.taskId === 'r12-drop-reconcile' && e.phase === 'reconcile_receipt_dropped',
      );

      // 3. 停止证据不足（insufficient_stop_evidence）：保持 needs_reconciliation 冻结，绝不编造确认
      const delInsuff = await httpReq(coordUrl, tokenA, 'POST', '/v1/delegate', {
        requestId: 'req-r12-insuff',
        taskId: 'r12-insuff',
        nodeId: NODE_B_ID,
        repoId: REPO_ID,
        baseCommit,
        branch: 'codex/r12-insuff',
        offlinePolicy: 'queue',
        mockFault: 'insufficient_stop_evidence',
        objective: 'R1.2 insufficient stop evidence must freeze',
      });
      const attInsuff = delInsuff.data?.attempt?.attemptId;
      const dInsuff = Date.now() + 10000;
      while (Date.now() < dInsuff) {
        const st = await httpReq(coordUrl, tokenA, 'GET', '/v1/tasks/r12-insuff');
        if (st.data?.task?.phase === 'executing' && st.data?.task?.pid) break;
        await new Promise((r) => setTimeout(r, 60));
      }
      await httpReq(coordUrl, tokenA, 'POST', '/v1/tasks/r12-insuff/cancel', {
        requestId: 'req-r12-cancel-insuff', attemptId: attInsuff, reason: 'r12_insuff_test',
      });
      let sawInsuffEv = false;
      const insuffDeadline = Date.now() + 10000;
      while (Date.now() < insuffDeadline) {
        if (readEvidence(workerEvidence).some((e) => e.taskId === 'r12-insuff' && e.phase === 'stop_evidence_insufficient')) {
          sawInsuffEv = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 60));
      }
      await new Promise((r) => setTimeout(r, 200));
      const insuffTask = await httpReq(coordUrl, tokenA, 'GET', '/v1/tasks/r12-insuff');
      const insuffRedispatch = await httpReq(coordUrl, tokenA, 'POST', '/v1/delegate', {
        requestId: 'req-r12-insuff-redispatch',
        taskId: 'r12-insuff',
        nodeId: NODE_B_ID,
        repoId: REPO_ID,
        baseCommit,
        branch: 'codex/r12-insuff-2',
        offlinePolicy: 'queue',
        objective: 'Must be blocked while frozen',
      });

      // 4. 撤销活跃任务发起方授权：协调器自动发停止意图，Worker 自主停写并确认，旧发起方不能再派工
      await httpReq(coordUrl, tokenARevoke, 'POST', '/v1/delegate', {
        requestId: 'req-r12-rev-agent',
        taskId: 'r12-rev-agent',
        nodeId: NODE_B_ID,
        repoId: REPO_ID,
        baseCommit,
        branch: 'codex/r12-rev-agent',
        offlinePolicy: 'queue',
        mockFault: 'stall_for_cancel',
        objective: 'Active task whose requester gets revoked',
      });
      let revAgentPid = null;
      const dRevA = Date.now() + 10000;
      while (Date.now() < dRevA) {
        const st = await httpReq(coordUrl, tokenA, 'GET', '/v1/tasks/r12-rev-agent');
        if (st.data?.task?.phase === 'executing' && st.data?.task?.pid) {
          revAgentPid = st.data.task.pid;
          break;
        }
        await new Promise((r) => setTimeout(r, 60));
      }
      const revokeAgentRes = await httpReq(coordUrl, tokenAdmin, 'POST', '/v1/admin/tokens/revoke', {
        actorId: 'agent-r1-revokable', reason: 'r12_revoke_requester',
      });
      let revAgentState = null;
      const dRevADone = Date.now() + RECOVERY_TARGET_MS;
      while (Date.now() < dRevADone) {
        const st = await httpReq(coordUrl, tokenA, 'GET', '/v1/tasks/r12-rev-agent');
        revAgentState = st.data?.task?.state ?? null;
        if (revAgentState === 'cancelled' && st.data?.task?.stopConfirmed === true) break;
        await new Promise((r) => setTimeout(r, 80));
      }
      const revAgentAliveAfter = revAgentPid ? isProcessAlive(revAgentPid) : false;
      const revAgentNewDelegate = await httpReq(coordUrl, tokenARevoke, 'POST', '/v1/delegate', {
        requestId: 'req-r12-rev-agent-new',
        taskId: 'r12-rev-agent-new',
        nodeId: NODE_B_ID,
        repoId: REPO_ID,
        baseCommit,
        branch: 'codex/r12-rev-agent-new',
        offlinePolicy: 'queue',
        objective: 'Revoked requester must be denied',
      });

      await stopChild(activeWorker.child);
      activeWorker = null;

      // 5. 撤销活跃执行中的 Worker 授权：Worker 收到 403 自主中止子进程、不编造确认，协调器保持 needs_reconciliation 冻结
      await httpReq(coordUrl, tokenA, 'POST', '/v1/delegate', {
        requestId: 'req-r12-rev-worker',
        taskId: 'r12-rev-worker',
        nodeId: 'node-b-r1-rev',
        repoId: REPO_ID,
        baseCommit,
        branch: 'codex/r12-rev-worker',
        offlinePolicy: 'queue',
        mockFault: 'stall_for_cancel',
        objective: 'Active task whose worker token gets revoked',
      });
      activeWorker2 = await startWorkerLoop({ configPath: workerRevCfgPath, env, urlOverride: coordUrl });
      let revWorkerPid = null;
      const dRevW = Date.now() + 10000;
      while (Date.now() < dRevW) {
        const st = await httpReq(coordUrl, tokenA, 'GET', '/v1/tasks/r12-rev-worker');
        if (st.data?.task?.phase === 'executing' && st.data?.task?.pid) {
          revWorkerPid = st.data.task.pid;
          break;
        }
        await new Promise((r) => setTimeout(r, 60));
      }
      const revokeWorkerRes = await httpReq(coordUrl, tokenAdmin, 'POST', '/v1/admin/tokens/revoke', {
        actorId: 'worker-b-r1-rev', reason: 'r12_revoke_worker',
      });
      const revWorkerEvidencePath = path.join(workerRevRunDir, 'worker-evidence.jsonl');
      let sawWorkerRevokedStop = false;
      const dRevWDone = Date.now() + 15000;
      while (Date.now() < dRevWDone) {
        if (readEvidence(revWorkerEvidencePath).some((e) => e.phase === 'executor_stopped_on_revoke')) {
          sawWorkerRevokedStop = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 80));
      }
      const revWorkerChildAliveAfter = revWorkerPid ? isProcessAlive(revWorkerPid) : false;
      const revWorkerTask = await httpReq(coordUrl, tokenA, 'GET', '/v1/tasks/r12-rev-worker');
      const revWorkerClaimAfter = await httpReq(coordUrl, tokenBRevoke, 'POST', '/v1/worker/claim', {
        workerId: 'worker-b-r1-rev', nodeId: 'node-b-r1-rev', projectId: PROJECT_ID,
      });
      await stopChild(activeWorker2.child);
      activeWorker2 = null;

      const ok =
        Boolean(pid1) && aliveBefore1 && !aliveAfter1 &&
        state1 === 'cancelled' && stopConf1 === true && onlineCancelMs < RECOVERY_TARGET_MS &&
        followState === 'completed' &&
        sawReceiptDropped && dropFinalState === 'cancelled' &&
        sawInsuffEv && insuffTask.data?.task?.state === 'needs_reconciliation' && insuffTask.data?.task?.stopConfirmed === false &&
        insuffRedispatch.status === 409 &&
        revokeAgentRes.status === 200 && revAgentState === 'cancelled' && !revAgentAliveAfter &&
        revAgentNewDelegate.status === 403 && revAgentNewDelegate.data?.error?.code === 'ERR_TOKEN_REVOKED' &&
        revokeWorkerRes.status === 200 && sawWorkerRevokedStop && !revWorkerChildAliveAfter &&
        revWorkerTask.data?.task?.state === 'needs_reconciliation' && revWorkerTask.data?.task?.stopConfirmed === false &&
        revWorkerClaimAfter.status === 403 && revWorkerClaimAfter.data?.error?.code === 'ERR_TOKEN_REVOKED';

      results.r1_2_remote_cancel_and_revocation = {
        ok,
        onlineCancelMs,
        onlineCancelState: state1,
        sameWorkerFollowupState: followState,
        dropReceiptReplayedState: dropFinalState,
        sawReceiptDropped,
        insufficientEvidenceState: insuffTask.data?.task?.state ?? null,
        insufficientEvidenceStopConfirmed: insuffTask.data?.task?.stopConfirmed ?? null,
        revokeRequesterTaskState: revAgentState,
        revokeWorkerStoppedChild: sawWorkerRevokedStop && !revWorkerChildAliveAfter,
        revokeWorkerTaskFrozen: revWorkerTask.data?.task?.state === 'needs_reconciliation' && revWorkerTask.data?.task?.stopConfirmed === false,
      };
    }

    // =========================================================================
    // R1.3 保护暂停现场、独立测试操作者入口（无令牌输出）、重启协调器、重复恢复幂等与安全清理
    // =========================================================================
    {
      const pauseRes = runNodeScript(VIRTUAL_INTEGRATION, ['--mode', 'mock', '--pause-for-decision', '--json']);
      const resumeDir = pauseRes.parsed?.resumeDir;
      r13ResumeDir = resumeDir ?? null;
      const secretsFile = resumeDir ? path.join(resumeDir, 'secrets.json') : null;
      const secretValues = secretsFile && fs.existsSync(secretsFile)
        ? Object.values(readJson(secretsFile)).filter((v) => typeof v === 'string')
        : [];
      const noTokenInPauseOut = secretValues.length > 0 && secretValues.every((s) => !pauseRes.stdout.includes(s));

      // 1. 未决定时立即 --resume-dir -> 应失败但必须保留整个目录
      const prematureResume = runNodeScript(VIRTUAL_INTEGRATION, ['--resume-dir', resumeDir, '--json']);
      const dirPreservedAfterPending = Boolean(resumeDir && fs.existsSync(resumeDir) && fs.existsSync(path.join(resumeDir, 'session.json')));

      // 2. 停止协调器模拟协调器已退出 -> 使用独立测试操作者入口先恢复服务再查待办与提交决定（全程不输出令牌）
      const stopCoordRes = runNodeScript(OPERATOR_SESSION, ['stop', '--session-dir', resumeDir, '--json']);
      const ensureCoordRes = runNodeScript(OPERATOR_SESSION, ['ensure-coordinator', '--session-dir', resumeDir, '--json']);
      const listDecRes = runNodeScript(OPERATOR_SESSION, ['decisions', '--session-dir', resumeDir, '--json']);
      const decideRes = runNodeScript(OPERATOR_SESSION, [
        'decide',
        '--session-dir', resumeDir,
        '--policy', 'empty_fallback_20',
        '--rationale', 'R1.3 regression: empty fallback 20, whitespace reject',
        '--json',
      ]);
      const opCombinedOut = `${stopCoordRes.stdout}\n${ensureCoordRes.stdout}\n${listDecRes.stdout}\n${decideRes.stdout}`;
      const noTokenInOperatorOut = secretValues.every((s) => !opCombinedOut.includes(s));

      // 3. 决定后首次 --resume-dir --keep -> 10/10 通过，启动计数 +1
      const resume1 = runNodeScript(VIRTUAL_INTEGRATION, ['--resume-dir', resumeDir, '--keep', '--json']);
      // 4. 重复恢复 --resume-dir --keep -> 幂等返回 10/10，启动计数增量必须为 0（不重复修订）
      const resume2 = runNodeScript(VIRTUAL_INTEGRATION, ['--resume-dir', resumeDir, '--keep', '--json']);
      // 5. 安全清理
      const cleanOpRes = runNodeScript(OPERATOR_SESSION, ['cleanup', '--session-dir', resumeDir, '--json']);
      const dirRemovedAfterCleanup = Boolean(resumeDir && !fs.existsSync(resumeDir));

      const ok =
        pauseRes.status === 0 && pauseRes.parsed?.paused === true &&
        noTokenInPauseOut &&
        prematureResume.status === 1 && prematureResume.parsed?.pendingDecision === true &&
        prematureResume.parsed?.cleanup?.retained === true &&
        dirPreservedAfterPending &&
        stopCoordRes.status === 0 &&
        ensureCoordRes.status === 0 && ensureCoordRes.parsed?.coordinator?.started === true &&
        listDecRes.status === 0 &&
        decideRes.status === 0 && decideRes.parsed?.decision?.status === 'resolved_simulated' &&
        noTokenInOperatorOut &&
        resume1.status === 0 && resume1.parsed?.steps?.round2RevisionAndVerify?.h2AgainstV2?.passedCount === 10 &&
        resume1.parsed?.steps?.round2RevisionAndVerify?.workerStartsDelta === 1 &&
        resume2.status === 0 && resume2.parsed?.idempotentResume === true &&
        resume2.parsed?.steps?.round2RevisionAndVerify?.h2AgainstV2?.passedCount === 10 &&
        resume2.parsed?.steps?.round2RevisionAndVerify?.workerStartsDelta === 0 &&
        cleanOpRes.status === 0 && dirRemovedAfterCleanup;

      results.r1_3_pause_resume_protection_and_operator_entry = {
        ok,
        noTokenInPauseOut,
        noTokenInOperatorOut,
        prematureResumeExit: prematureResume.status,
        prematurePendingFlag: Boolean(prematureResume.parsed?.pendingDecision),
        dirPreservedAfterPending,
        coordinatorRestoredByOperator: Boolean(ensureCoordRes.parsed?.coordinator?.started),
        resume1Passed: resume1.parsed?.steps?.round2RevisionAndVerify?.h2AgainstV2?.passedCount ?? null,
        resume1StartsDelta: resume1.parsed?.steps?.round2RevisionAndVerify?.workerStartsDelta ?? null,
        resume2Idempotent: Boolean(resume2.parsed?.idempotentResume),
        resume2Passed: resume2.parsed?.steps?.round2RevisionAndVerify?.h2AgainstV2?.passedCount ?? null,
        resume2StartsDelta: resume2.parsed?.steps?.round2RevisionAndVerify?.workerStartsDelta ?? null,
        dirRemovedAfterCleanup,
      };
    }

    // =========================================================================
    // R1.4 Worker 交付前阻断 + 协调器交付一致性校验 + 分发包自包含双目录演练
    // =========================================================================
    {
      // 1. Worker 交付前阻断对照：v2 缺测试包、v2 少约定用例、错测试提交、marker 失败、测试后改文件、测试后增文件
      // 构造一个仅含 8 条公开用例（无第二轮新增用例）的 test bundle，用于校验 v2 少约定用例阻断
      const v2ShortBndFile = createGitBundle({ repoDir: observerRepo, gitEnv, outputPath: path.join(cacheDir, 'r14-v2-short.bundle'), ref: 'HEAD' });
      const v2ShortUp = await httpReq(coordUrl, tokenA, 'POST', '/v1/bundles', {
        taskId: 'r14-v2-short-cases',
        kind: 'test',
        ref: 'refs/heads/main',
        commitSha: baseCommit,
        baseCommit,
        sha256: v2ShortBndFile.sha256,
        contentBase64: fs.readFileSync(v2ShortBndFile.bundlePath).toString('base64'),
      });
      // 错误 testCommit 与 testBundle 不匹配应在派工阶段即被协调器阻断（409 ERR_TEST_COMMIT_MISMATCH）
      const badTestCommitDel = await httpReq(coordUrl, tokenA, 'POST', '/v1/delegate', {
        requestId: 'req-r14-bad-test-commit',
        taskId: 'r14-bad-test-commit',
        nodeId: NODE_B_ID,
        repoId: REPO_ID,
        baseCommit,
        branch: 'codex/r14-bad-test-commit',
        contractVersion: 'v2',
        testBundleId: v2ShortUp.data?.bundleId,
        testCommit: 'd'.repeat(40),
        offlinePolicy: 'queue',
        objective: 'Mismatched testCommit must be rejected',
      });

      const workerBlockCases = [
        { id: 'r14-v2-no-testbundle', body: { contractVersion: 'v2' }, wantCode: 'ERR_TEST_BUNDLE_REQUIRED' },
        { id: 'r14-v2-short-cases', body: { contractVersion: 'v2', testBundleId: v2ShortUp.data?.bundleId }, wantCode: 'ERR_TEST_CASES_MISSING' },
        { id: 'r14-corrupt-marker', body: { mockFault: 'corrupt_marker' }, wantCode: 'ERR_MARKER_CHECK_FAILED' },
        { id: 'r14-post-test-mutation', body: { mockFault: 'post_test_mutation' }, wantCode: 'ERR_POST_TEST_MUTATION' },
        { id: 'r14-post-test-extra-file', body: { mockFault: 'post_test_extra_file' }, wantCode: 'ERR_POST_TEST_MUTATION' },
      ];
      const workerBlocked = {};
      for (const wc of workerBlockCases) {
        await httpReq(coordUrl, tokenA, 'POST', '/v1/delegate', {
          requestId: `req-${wc.id}`,
          taskId: wc.id,
          nodeId: NODE_B_ID,
          repoId: REPO_ID,
          baseCommit,
          branch: `codex/${wc.id}`,
          offlinePolicy: 'queue',
          objective: `R1.4 worker pre-delivery block ${wc.id}`,
          ...wc.body,
        });
        const wRes = await runWorkerOnce({ configPath: workerCfgPath, env, urlOverride: coordUrl });
        const tState = await httpReq(coordUrl, tokenA, 'GET', `/v1/tasks/${wc.id}`);
        workerBlocked[wc.id] = {
          code: wRes.lastJson?.execution?.errorCode ?? null,
          wantCode: wc.wantCode,
          state: tState.data?.task?.state ?? null,
          noDelivery: failedWithoutDelivery(tState.data?.task),
        };
      }

      // 2. 协调器交付一致性校验对照
      const delCoord = await httpReq(coordUrl, tokenA, 'POST', '/v1/delegate', {
        requestId: 'req-r14-coord-check',
        taskId: 'r14-coord-check',
        nodeId: NODE_B_ID,
        repoId: REPO_ID,
        baseCommit,
        branch: 'codex/r14-coord-check',
        contractVersion: 'v1',
        offlinePolicy: 'queue',
        objective: 'Coordinator delivery consistency checks',
      });
      const attCoord = delCoord.data?.attempt?.attemptId;
      const claimCoord = await httpReq(coordUrl, tokenB, 'POST', '/v1/worker/claim', {
        workerId: WORKER_B_ID, nodeId: NODE_B_ID, projectId: PROJECT_ID, attemptId: attCoord,
      });
      const leaseCoord = claimCoord.data?.leaseToken;

      const sampleBundle = createGitBundle({ repoDir: observerRepo, gitEnv, outputPath: path.join(cacheDir, 'r14.bundle'), ref: 'HEAD' });
      const b64Sample = fs.readFileSync(sampleBundle.bundlePath).toString('base64');

      // 上传一个 kind=test 的 bundle 与一个归属其他任务的 impl bundle
      const testKindBnd = await httpReq(coordUrl, tokenB, 'POST', '/v1/bundles', {
        taskId: 'r14-coord-check', attemptId: attCoord, kind: 'test', ref: 'refs/heads/main',
        commitSha: baseCommit, baseCommit, sha256: sampleBundle.sha256, contentBase64: b64Sample,
      });
      const otherTaskBnd = await httpReq(coordUrl, tokenB, 'POST', '/v1/bundles', {
        taskId: 'some-other-task', kind: 'impl', ref: 'refs/heads/main',
        commitSha: baseCommit, baseCommit, sha256: sampleBundle.sha256, contentBase64: b64Sample,
      });
      const validImplBnd = await httpReq(coordUrl, tokenB, 'POST', '/v1/bundles', {
        taskId: 'r14-coord-check', attemptId: attCoord, kind: 'impl', ref: 'refs/heads/main',
        commitSha: baseCommit, baseCommit, sha256: sampleBundle.sha256, contentBase64: b64Sample,
      });

      const deliverUrl = `/v1/worker/attempts/${encodeURIComponent(attCoord)}/deliver`;
      const cNoWorker = await httpReq(coordUrl, tokenB, 'POST', deliverUrl, {
        leaseToken: leaseCoord, deliveryId: 'd1', commitSha: baseCommit, bundleId: validImplBnd.data?.bundleId,
      });
      const cNoLease = await httpReq(coordUrl, tokenB, 'POST', deliverUrl, {
        workerId: WORKER_B_ID, deliveryId: 'd2', commitSha: baseCommit, bundleId: validImplBnd.data?.bundleId,
      });
      const cImpostor = await httpReq(coordUrl, tokenB2, 'POST', deliverUrl, {
        workerId: WORKER_B_ID, leaseToken: leaseCoord, deliveryId: 'd3', commitSha: baseCommit, bundleId: validImplBnd.data?.bundleId,
      });
      const cWrongContract = await httpReq(coordUrl, tokenB, 'POST', deliverUrl, {
        workerId: WORKER_B_ID, leaseToken: leaseCoord, deliveryId: 'd4', commitSha: baseCommit,
        bundleId: validImplBnd.data?.bundleId, contractVersion: 'v2',
      });
      const cBadMarker = await httpReq(coordUrl, tokenB, 'POST', deliverUrl, {
        workerId: WORKER_B_ID, leaseToken: leaseCoord, deliveryId: 'd5', commitSha: baseCommit,
        bundleId: validImplBnd.data?.bundleId, markerMatched: false,
      });
      const cPostMut = await httpReq(coordUrl, tokenB, 'POST', deliverUrl, {
        workerId: WORKER_B_ID, leaseToken: leaseCoord, deliveryId: 'd6', commitSha: baseCommit,
        bundleId: validImplBnd.data?.bundleId, postTestClean: false,
      });
      const cWrongKind = await httpReq(coordUrl, tokenB, 'POST', deliverUrl, {
        workerId: WORKER_B_ID, leaseToken: leaseCoord, deliveryId: 'd7', commitSha: baseCommit,
        bundleId: testKindBnd.data?.bundleId,
      });
      const cOtherTaskBnd = await httpReq(coordUrl, tokenB, 'POST', deliverUrl, {
        workerId: WORKER_B_ID, leaseToken: leaseCoord, deliveryId: 'd8', commitSha: baseCommit,
        bundleId: otherTaskBnd.data?.bundleId,
      });
      const cNoBundle = await httpReq(coordUrl, tokenB, 'POST', deliverUrl, {
        workerId: WORKER_B_ID, leaseToken: leaseCoord, deliveryId: 'd9', commitSha: baseCommit,
      });
      const cFailSummary = await httpReq(coordUrl, tokenB, 'POST', deliverUrl, {
        workerId: WORKER_B_ID, leaseToken: leaseCoord, deliveryId: 'd10', commitSha: baseCommit,
        bundleId: validImplBnd.data?.bundleId,
        testSummary: { status: 'ASSERTION_FAILURE', discoveredCount: 8, passedCount: 6, mismatchCount: 2, notImplementedCount: 0, harnessErrorCount: 0 },
      });
      const ownership = { workerId: WORKER_B_ID, leaseToken: leaseCoord };
      const cIncomplete = await httpReq(coordUrl, tokenB, 'POST', deliverUrl, {
        ...ownership, deliveryId: 'd11', commitSha: baseCommit, bundleId: validImplBnd.data?.bundleId,
      });
      const cProgress = await httpReq(coordUrl, tokenB, 'POST', deliverUrl.replace('/deliver', '/progress'), {
        ...ownership, state: 'completed', phase: 'delivered',
      });
      const cReconcile = await httpReq(coordUrl, tokenB, 'POST', deliverUrl.replace('/deliver', '/reconcile'), {
        ...ownership, targetState: 'completed', currentCommit: baseCommit, processAlive: false,
        stopConfirmed: true, evidence: { exitVerified: true },
      });
      const coordTaskAfterRejects = await httpReq(coordUrl, tokenA, 'GET', '/v1/tasks/r14-coord-check');

      // 3. 分发包自包含独立双目录演练（零主仓相对路径依赖，A 与 B 各自独立来源同一 S，不泄露第二轮材料）
      const dryRoot = path.join(rootDir, 'dual-dir-dryrun');
      const bundleArchive = path.join(dryRoot, 'fleet-bundle.tar.gz');
      const hostA = path.join(dryRoot, 'host-a');
      const hostB = path.join(dryRoot, 'host-b');

      const packRes = runNodeScript(PACK_BUNDLE, ['--out', bundleArchive, '--json']);
      const unpackARes = runNodeScript(PACK_BUNDLE, ['--unpack', hostA, '--from', bundleArchive, '--verify', '--json']);
      const unpackBRes = runNodeScript(PACK_BUNDLE, ['--unpack', hostB, '--from', bundleArchive, '--verify', '--json']);

      // 在 hostB 内用分发包自带 init-fixture-origin.mjs 创建 bare 源与 base-s.bundle
      const initBRes = runNodeScript(
        path.join(hostB, 'init-fixture-origin.mjs'),
        ['--out-origin', './origin/fixture-pagination.git', '--out-bundle', './origin/base-s.bundle', '--json'],
        { cwd: hostB },
      );
      const dryS = initBRes.parsed?.baselineCommit;
      const dryBaseSha = initBRes.parsed?.bundleSha256;

      // 模拟跨机分发 base-s.bundle 到 hostA 并独立 clone 验证同一 S
      fs.mkdirSync(path.join(hostA, 'incoming'), { recursive: true });
      fs.copyFileSync(path.join(hostB, 'origin', 'base-s.bundle'), path.join(hostA, 'incoming', 'base-s.bundle'));
      const cloneARes = runNodeScript(
        path.join(hostA, 'init-fixture-origin.mjs'),
        ['--clone-from', './incoming/base-s.bundle', '--expected-sha256', dryBaseSha, '--expected-commit', dryS, '--dest', './initiator-a-run/repo', '--json'],
        { cwd: hostA },
      );

      // 在各自解包目录派生隔离配置与令牌
      const dryEnv = {
        FLEET_INITIATOR_TOKEN: `tok-dry-a-${crypto.randomBytes(12).toString('hex')}`,
        FLEET_WORKER_B_TOKEN: `tok-dry-b-${crypto.randomBytes(12).toString('hex')}`,
        FLEET_OPERATOR_SIM_TOKEN: `tok-dry-sim-${crypto.randomBytes(12).toString('hex')}`,
      };
      const dryCoordCfg = readJson(path.join(hostB, 'configs', 'coordinator.example.json'));
      dryCoordCfg.port = 0;
      writeJson(path.join(hostB, 'coordinator.json'), dryCoordCfg);

      const preCoord = runNodeScript(
        path.join(hostB, 'preflight.mjs'),
        ['--role', 'coordinator', '--config', './coordinator.json', '--skip-health', '--json'],
        { cwd: hostB, env: dryEnv },
      );
      dryCoordProc = await startCoordinatorProc({
        configPath: path.join(hostB, 'coordinator.json'),
        env: dryEnv,
        enableSimulatedHuman: false,
        cwd: hostB,
        cliPath: path.join(hostB, 'coordinator-cli.mjs'),
      });
      const dryUrl = dryCoordProc.ready.url;

      const dryWorkerCfg = readJson(path.join(hostB, 'configs', 'worker-b.example.json'));
      dryWorkerCfg.coordinatorUrl = dryUrl;
      writeJson(path.join(hostB, 'worker-b.json'), dryWorkerCfg);

      const dryInitCfg = readJson(path.join(hostA, 'configs', 'initiator-a.example.json'));
      dryInitCfg.coordinatorUrl = dryUrl;
      dryInitCfg.allowedCleanupRoot = dryRoot;
      writeJson(path.join(hostA, 'initiator-a.json'), dryInitCfg);

      const preWorker = runNodeScript(
        path.join(hostB, 'preflight.mjs'),
        ['--role', 'worker', '--config', './worker-b.json', '--repo-id', 'fixture/pagination', '--base-commit', dryS, '--json'],
        { cwd: hostB, env: dryEnv },
      );
      const preInit = runNodeScript(
        path.join(hostA, 'preflight.mjs'),
        ['--role', 'initiator', '--config', './initiator-a.json', '--base-commit', dryS, '--json'],
        { cwd: hostA, env: dryEnv },
      );

      // A 离线派工 -> B 执行一次 -> A 拉取与复验 8/8
      const dryDel = runNodeScript(
        path.join(hostA, 'fleet-cli.mjs'),
        ['delegate', '--config', './initiator-a.json', '--request-id', `req-dry-${runId}`, '--task-id', `task-dry-${runId}`, '--node', 'node-b-win', '--repo-id', 'fixture/pagination', '--base-commit', dryS, '--branch', `codex/dry-${runId}`, '--offline-policy', 'queue', '--objective', 'Implement parseLimit v1 public contract only', '--json'],
        { cwd: hostA, env: dryEnv },
      );
      const dryWorkerRun = await runWorkerOnce({
        configPath: path.join(hostB, 'worker-b.json'),
        env: dryEnv,
        cwd: hostB,
        cliPath: path.join(hostB, 'worker-cli.mjs'),
      });
      const dryResult = runNodeScript(
        path.join(hostA, 'fleet-cli.mjs'),
        ['result', '--config', './initiator-a.json', '--task-id', `task-dry-${runId}`, '--json'],
        { cwd: hostA, env: dryEnv },
      );
      const dryH1 = dryResult.parsed?.result?.commitSha;
      const dryH1Bundle = dryResult.parsed?.result?.bundleId;
      const dryFetch = runNodeScript(
        path.join(hostA, 'fleet-cli.mjs'),
        ['fetch-delivery', '--config', './initiator-a.json', '--bundle-id', dryH1Bundle, '--repo', './initiator-a-run/repo', '--expected-commit', dryH1, '--target-ref', `refs/fleet/deliveries/task-dry-${runId}`, '--json'],
        { cwd: hostA, env: dryEnv },
      );
      const dryObserve = runNodeScript(
        path.join(hostA, 'fleet-cli.mjs'),
        ['observe-review', '--config', './initiator-a.json', '--repo', './initiator-a-run/repo', '--commit', dryH1, '--json'],
        { cwd: hostA, env: dryEnv },
      );
      const dryStarts = countStarts(path.join(hostB, 'worker-b-run', 'worker-evidence.jsonl'));
      await stopChild(dryCoordProc.child);
      dryCoordProc = null;

      const allWorkerBlocked =
        badTestCommitDel.status === 409 &&
        badTestCommitDel.data?.error?.code === 'ERR_TEST_COMMIT_MISMATCH' &&
        workerBlockCases.every(
          (wc) =>
            workerBlocked[wc.id].code === wc.wantCode &&
            workerBlocked[wc.id].state === 'failed' &&
            workerBlocked[wc.id].noDelivery === true,
        );
      const allCoordBlocked =
        cNoWorker.status === 409 && cNoWorker.data?.error?.code === 'ERR_WORKER_MISMATCH' &&
        cNoLease.status === 409 && cNoLease.data?.error?.code === 'ERR_INVALID_LEASE' &&
        cImpostor.status === 403 && cImpostor.data?.error?.code === 'ERR_WORKER_MISMATCH' &&
        cWrongContract.status === 409 && cWrongContract.data?.error?.code === 'ERR_CONTRACT_VERSION_MISMATCH' &&
        cBadMarker.status === 409 && cBadMarker.data?.error?.code === 'ERR_MARKER_CHECK_FAILED' &&
        cPostMut.status === 409 && cPostMut.data?.error?.code === 'ERR_POST_TEST_MUTATION' &&
        cWrongKind.status === 409 && cWrongKind.data?.error?.code === 'ERR_BUNDLE_KIND_MISMATCH' &&
        cOtherTaskBnd.status === 409 && cOtherTaskBnd.data?.error?.code === 'ERR_BUNDLE_MISMATCH' &&
        cNoBundle.status === 400 && cNoBundle.data?.error?.code === 'ERR_BUNDLE_REQUIRED' &&
        cFailSummary.status === 409 && cFailSummary.data?.error?.code === 'ERR_DELIVERY_TESTS_FAILED' &&
        cIncomplete.data?.error?.code === 'ERR_INCOMPLETE_DELIVERY' &&
        cProgress.data?.error?.code === 'ERR_INVALID_PROGRESS' &&
        cReconcile.data?.error?.code === 'ERR_INCOMPLETE_DELIVERY' &&
        coordTaskAfterRejects.data?.task?.state === 'starting' &&
        coordTaskAfterRejects.data?.task?.result === null;

      const dualDirOk =
        packRes.status === 0 && packRes.parsed?.fileCount === 22 &&
        unpackARes.status === 0 && unpackBRes.status === 0 &&
        initBRes.status === 0 && initBRes.parsed?.publicCaseCount === 8 && initBRes.parsed?.leakedReviewMaterial === false &&
        cloneARes.status === 0 && cloneARes.parsed?.baselineCommit === dryS && cloneARes.parsed?.leakedReviewMaterial === false &&
        preCoord.status === 0 && preWorker.status === 0 && preInit.status === 0 &&
        dryDel.status === 0 && dryDel.parsed?.task?.state === 'queued' &&
        dryWorkerRun.lastJson?.ok === true && dryStarts === 1 &&
        dryFetch.status === 0 && dryFetch.parsed?.commitSha === dryH1 &&
        dryObserve.status === 0 && dryObserve.parsed?.publicTest?.passedCount === 8;

      results.r1_4_delivery_verification_and_dual_dir_repro = {
        ok: allWorkerBlocked && allCoordBlocked && dualDirOk,
        allWorkerBlocked,
        allCoordBlocked,
        badTestCommitDelegateCode: badTestCommitDel.data?.error?.code ?? null,
        workerBlocked,
        coordBlockedCodes: {
          incomplete: cIncomplete.data?.error?.code,
          progress: cProgress.data?.error?.code,
          reconcile: cReconcile.data?.error?.code,
          noWorker: cNoWorker.data?.error?.code ?? null,
          noLease: cNoLease.data?.error?.code ?? null,
          impostor: cImpostor.data?.error?.code ?? null,
          wrongContract: cWrongContract.data?.error?.code ?? null,
          badMarker: cBadMarker.data?.error?.code ?? null,
          postMut: cPostMut.data?.error?.code ?? null,
          wrongKind: cWrongKind.data?.error?.code ?? null,
          otherTaskBnd: cOtherTaskBnd.data?.error?.code ?? null,
          noBundle: cNoBundle.data?.error?.code ?? null,
          failSummary: cFailSummary.data?.error?.code ?? null,
        },
        dualDirRepro: {
          ok: dualDirOk,
          cloneExit: cloneARes.status,
          preflightExits: [preCoord.status, preWorker.status, preInit.status],
          bundleFileCount: packRes.parsed?.fileCount ?? null,
          S: dryS,
          H1: dryH1,
          workerStarts: dryStarts,
          publicPassed: dryObserve.parsed?.publicTest?.passedCount ?? null,
        },
      };
    }
  } catch (err) {
    failure = err.message;
  } finally {
    if (activeWorker) await stopChild(activeWorker.child).catch(() => {});
    if (activeWorker2) await stopChild(activeWorker2.child).catch(() => {});
    if (dryCoordProc) await stopChild(dryCoordProc.child).catch(() => {});
    if (coordProc) await stopChild(coordProc.child).catch(() => {});
    if (seedWs) {
      try { safeCleanupWorkspace(seedWs.workspace, { localDir: LOCAL_DIR }); } catch { /* ignore */ }
    }
    if (r13ResumeDir && fs.existsSync(r13ResumeDir) && !args.keep) {
      try { runNodeScript(OPERATOR_SESSION, ['cleanup', '--session-dir', r13ResumeDir, '--json']); } catch { /* ignore */ }
    }
  }

  let cleanup = { cleaned: false, kept: args.keep };
  if (!args.keep) {
    try { cleanup = cleanupRegDir(rootDir); } catch (err) { cleanup = { cleaned: false, error: err.message }; }
  }
  const mainSnapAfter = captureRepoSnapshot(PROJECT_ROOT, process.env);
  const mainRepoUnchanged = mainSnapBefore.status === mainSnapAfter.status && mainSnapBefore.head === mainSnapAfter.head;
  const entries = Object.entries(results);
  const passedCount = entries.filter(([, v]) => v.ok).length;
  const allOk = !failure && entries.length === 4 && passedCount === 4 && (args.keep || cleanup.cleaned) && mainRepoUnchanged;

  const report = {
    ok: allOk,
    topology: 'single-machine-multi-process',
    totalSuites: entries.length,
    failure,
    passedCount,
    failedSuites: entries.filter(([, v]) => !v.ok).map(([k]) => k),
    results,
    cleanup,
    mainRepoUnchanged,
  };

  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  if (!args.json) {
    process.stderr.write(`[test-r1-regressions] ok=${allOk} passed=${passedCount}/${entries.length} cleaned=${cleanup.cleaned} mainRepoUnchanged=${mainRepoUnchanged}\n`);
  }
  process.exitCode = allOk ? 0 : 1;
}

run().catch((err) => {
  process.stderr.write(`[test-r1-regressions] 致命错误: ${err.message}\n`);
  process.exitCode = 1;
});
