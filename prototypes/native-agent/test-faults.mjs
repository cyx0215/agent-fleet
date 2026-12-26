#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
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

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..', '..');
const LOCAL_DIR = path.join(PROJECT_ROOT, '.local');
const COORDINATOR_CLI = path.join(__dirname, 'coordinator-cli.mjs');
const WORKER_CLI = path.join(__dirname, 'worker-cli.mjs');
const FLEET_CLI = path.join(__dirname, 'fleet-cli.mjs');

const PROJECT_ID = 'proj-fault-matrix';
const REPO_ID = 'fixture/pagination';
const NODE_B_ID = 'node-b-fault';
const WORKER_B_ID = 'worker-b-fault-1';
const RECOVERY_TARGET_MS = 30000;

function parseArgs(argv) {
  let json = false;
  let keep = false;
  for (const arg of argv) {
    if (arg === '--json') {
      json = true;
    } else if (arg === '--keep') {
      keep = true;
    } else if (arg === '--help' || arg === '-h') {
      process.stdout.write('用法: node ./prototypes/native-agent/test-faults.mjs [--json] [--keep]\n');
      process.exit(0);
    } else {
      throw new Error(`未知参数: ${arg}`);
    }
  }
  return { json, keep };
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

function writeJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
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
  return readEvidence(evidencePath).filter((e) => e.phase === 'executor_started' && (!taskId || e.taskId === taskId)).length;
}

async function httpReq(baseUrl, token, method, apiPath, body = undefined) {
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
  let data = null;
  try { data = text ? JSON.parse(text) : {}; } catch { data = { rawText: text }; }
  return { status: res.status, ok: res.ok, data };
}

function runFleetCli(args, env) {
  const res = spawnSync(process.execPath, [FLEET_CLI, ...args, '--json'], {
    cwd: PROJECT_ROOT,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    windowsHide: true,
    timeout: 20000,
  });
  let data = null;
  try { data = res.stdout ? JSON.parse(res.stdout) : null; } catch { data = { rawStdout: res.stdout }; }
  return { status: res.status, data, stderr: (res.stderr || '').trim() };
}

async function startCoordinatorProc({ configPath, env, portOverride = null, enableSimulatedHuman = true }) {
  const args = [COORDINATOR_CLI, '--config', configPath, '--json'];
  if (enableSimulatedHuman) args.push('--enable-simulated-human');
  if (Number.isInteger(portOverride)) args.push('--port', String(portOverride));
  const child = spawn(process.execPath, args, {
    cwd: PROJECT_ROOT,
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

async function runWorkerOnce({ configPath, env, urlOverride = null, mockFault = null }) {
  const args = [WORKER_CLI, '--config', configPath, '--once', '--json'];
  if (urlOverride) args.push('--url', urlOverride);
  if (mockFault) args.push('--mock-fault', mockFault);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: PROJECT_ROOT,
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
      reject(new Error(`worker-cli --once 超时 (stdout=${stdout.slice(-300)})`));
    }, 25000);
    child.once('close', (code) => {
      clearTimeout(timer);
      const lines = stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      let lastJson = null;
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        try {
          lastJson = JSON.parse(lines[i]);
          break;
        } catch { /* continue */ }
      }
      resolve({ status: code, lastJson, stdout, stderr: stderr.trim() });
    });
  });
}

async function startWorkerLoop({ configPath, env, urlOverride = null }) {
  const args = [WORKER_CLI, '--config', configPath, '--json', '--poll-interval-ms', '100'];
  if (urlOverride) args.push('--url', urlOverride);
  const child = spawn(process.execPath, args, {
    cwd: PROJECT_ROOT,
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

/**
 * 可控反向代理：在目标路径第 1 次上游返回 2xx 后立即断开客户端连接，模拟“持久化后丢回执”。
 */
async function createReceiptDropProxy(targetBaseUrl, dropPredicate) {
  let droppedOnce = false;
  const targetUrl = new URL(targetBaseUrl);
  const server = http.createServer((clientReq, clientRes) => {
    const chunks = [];
    clientReq.on('data', (c) => chunks.push(c));
    clientReq.on('end', () => {
      const bodyBuf = Buffer.concat(chunks);
      const upstreamReq = http.request(
        {
          hostname: targetUrl.hostname,
          port: targetUrl.port,
          path: clientReq.url,
          method: clientReq.method,
          headers: { ...clientReq.headers, host: targetUrl.host },
        },
        (upstreamRes) => {
          const resChunks = [];
          upstreamRes.on('data', (c) => resChunks.push(c));
          upstreamRes.on('end', () => {
            if (!droppedOnce && upstreamRes.statusCode >= 200 && upstreamRes.statusCode < 300 && dropPredicate(clientReq)) {
              droppedOnce = true;
              clientReq.socket.destroy();
              return;
            }
            clientRes.writeHead(upstreamRes.statusCode ?? 500, upstreamRes.headers);
            clientRes.end(Buffer.concat(resChunks));
          });
        },
      );
      upstreamReq.on('error', (err) => {
        if (!clientRes.headersSent) clientRes.writeHead(502);
        clientRes.end(err.message);
      });
      if (bodyBuf.length > 0) upstreamReq.write(bodyBuf);
      upstreamReq.end();
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  return {
    url: `http://127.0.0.1:${addr.port}`,
    wasDropped: () => droppedOnce,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function cleanupFaultDir(rootDir) {
  verifyLocalDirBoundary(LOCAL_DIR, { allowCreate: false });
  const resolved = path.resolve(rootDir);
  const norm = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  if (norm(path.dirname(resolved)) !== norm(LOCAL_DIR) || !/^faults-[0-9a-f]{12}$/.test(path.basename(resolved))) {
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
  const rootDir = path.join(LOCAL_DIR, `faults-${runId}`);

  verifyLocalDirBoundary(LOCAL_DIR, { allowCreate: true });
  const ignoreRes = runCommand('git', ['-C', PROJECT_ROOT, 'check-ignore', '--', `.local/faults-${runId}`]);
  if (ignoreRes.status !== 0) {
    throw new Error(`git check-ignore 未命中 .local/faults-${runId}`);
  }

  const cacheDir = path.join(rootDir, 'cache');
  const originRepo = path.join(rootDir, 'origin', 'fixture-pagination.git');
  const stateFile = path.join(rootDir, 'coordinator', 'state.json');
  const bundleDir = path.join(rootDir, 'coordinator', 'bundles');
  const stateFileOff = path.join(rootDir, 'coordinator-off', 'state.json');
  const bundleDirOff = path.join(rootDir, 'coordinator-off', 'bundles');
  const workerRunDir = path.join(rootDir, 'worker-b-run');
  const workerEvidence = path.join(workerRunDir, 'worker-evidence.jsonl');
  const observerRepo = path.join(rootDir, 'observer-a', 'repo');
  const emptyCfg = path.join(cacheDir, 'empty.gitconfig');
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.mkdirSync(path.dirname(originRepo), { recursive: true });
  fs.mkdirSync(bundleDir, { recursive: true });
  fs.mkdirSync(bundleDirOff, { recursive: true });
  fs.mkdirSync(workerRunDir, { recursive: true });
  fs.mkdirSync(path.dirname(observerRepo), { recursive: true });
  fs.writeFileSync(emptyCfg, '', 'utf8');
  const gitEnv = buildCleanGitEnv(emptyCfg);

  const tokenA = `tok-fa-${crypto.randomBytes(12).toString('hex')}`;
  const tokenB = `tok-fb-${crypto.randomBytes(12).toString('hex')}`;
  const tokenB2 = `tok-fb2-${crypto.randomBytes(12).toString('hex')}`;
  const tokenRevoke = `tok-fr-${crypto.randomBytes(12).toString('hex')}`;
  const tokenSim = `tok-fsim-${crypto.randomBytes(12).toString('hex')}`;
  const tokenAdmin = `tok-fadm-${crypto.randomBytes(12).toString('hex')}`;
  const env = {
    FLEET_F_TOKEN_A: tokenA,
    FLEET_F_TOKEN_B: tokenB,
    FLEET_F_TOKEN_B2: tokenB2,
    FLEET_F_TOKEN_REVOKE: tokenRevoke,
    FLEET_F_TOKEN_SIM: tokenSim,
    FLEET_F_TOKEN_ADMIN: tokenAdmin,
  };

  const results = {};
  let coordProc = null;
  let coordOffProc = null;
  let activeWorker = null;
  let seedWs = null;

  try {
    seedWs = createIsolatedWorkspace({ projectRoot: PROJECT_ROOT, prefix: 'fault-seed' });
    const baseCommit = seedWs.baselineCommit;
    const bareRes = runCommand('git', ['clone', '--bare', '--quiet', seedWs.workspace.repoDir, originRepo], { env: gitEnv });
    if (bareRes.status !== 0) {
      throw new Error(`bare clone 失败 (exit=${bareRes.status}): ${bareRes.stderr.trim() || bareRes.stdout.trim()}`);
    }
    safeCleanupWorkspace(seedWs.workspace, { localDir: LOCAL_DIR });
    seedWs = null;
    initRepoFromOrigin({ originBundleOrBarePath: originRepo, repoDir: observerRepo, gitEnv });

    const coordCfgPath = path.join(rootDir, 'coordinator.json');
    const coordOffCfgPath = path.join(rootDir, 'coordinator-off.json');
    const workerCfgPath = path.join(rootDir, 'worker-b.json');
    const initCfgPath = path.join(rootDir, 'initiator-a.json');

    const baseTokens = [
      { tokenEnv: 'FLEET_F_TOKEN_A', actorId: 'agent-a', actorType: 'agent', projectId: PROJECT_ID, allowedActions: [...DELEGATE_ACTIONS, 'bundle_upload', 'bundle_download', 'list_decisions'], allowedNodes: [NODE_B_ID] },
      { tokenEnv: 'FLEET_F_TOKEN_B', actorId: WORKER_B_ID, actorType: 'worker', workerId: WORKER_B_ID, projectId: PROJECT_ID, allowedActions: [...WORKER_ACTIONS], allowedNodes: [NODE_B_ID] },
      { tokenEnv: 'FLEET_F_TOKEN_B2', actorId: 'worker-b-racer-2', actorType: 'worker', workerId: 'worker-b-racer-2', projectId: PROJECT_ID, allowedActions: [...WORKER_ACTIONS], allowedNodes: [NODE_B_ID] },
      { tokenEnv: 'FLEET_F_TOKEN_REVOKE', actorId: 'worker-b-revokable', actorType: 'worker', workerId: 'worker-b-revokable', projectId: PROJECT_ID, allowedActions: [...WORKER_ACTIONS], allowedNodes: [NODE_B_ID] },
      { tokenEnv: 'FLEET_F_TOKEN_SIM', actorId: 'agy-sim', actorType: 'ai_simulator', projectId: PROJECT_ID, allowedActions: [...OPERATOR_SIM_ACTIONS], allowedNodes: ['*'] },
      { tokenEnv: 'FLEET_F_TOKEN_ADMIN', actorId: 'admin-1', actorType: 'admin', projectId: PROJECT_ID, allowedActions: [...ADMIN_ACTIONS], allowedNodes: ['*'] },
    ];

    writeJson(coordCfgPath, {
      host: '127.0.0.1',
      port: 0,
      enableSimulatedHuman: true,
      stateFile,
      bundleDir,
      nodes: [{ nodeId: NODE_B_ID, label: 'Fault Worker B', platform: process.platform, status: 'offline', capabilities: ['mock', 'git-delivery'], projects: [PROJECT_ID] }],
      tokens: baseTokens,
    });
    writeJson(coordOffCfgPath, {
      host: '127.0.0.1',
      port: 0,
      enableSimulatedHuman: false,
      stateFile: stateFileOff,
      bundleDir: bundleDirOff,
      nodes: [{ nodeId: NODE_B_ID, label: 'Fault Worker B', platform: process.platform, status: 'online', capabilities: ['mock'], projects: [PROJECT_ID] }],
      tokens: baseTokens,
    });

    coordProc = await startCoordinatorProc({ configPath: coordCfgPath, env, enableSimulatedHuman: true });
    let coordUrl = coordProc.ready.url;
    const coordPort = coordProc.ready.port;

    writeJson(workerCfgPath, {
      workerId: WORKER_B_ID,
      nodeId: NODE_B_ID,
      projectId: PROJECT_ID,
      coordinatorUrl: coordUrl,
      tokenEnv: 'FLEET_F_TOKEN_B',
      runDir: workerRunDir,
      pollIntervalMs: 100,
      executor: 'mock',
      allowedModels: ['mock-deterministic'],
      maxAttempts: 5,
      timeoutMs: 20000,
      projectMappings: { [REPO_ID]: originRepo },
    });
    writeJson(initCfgPath, {
      coordinatorUrl: coordUrl,
      projectId: PROJECT_ID,
      actorId: 'agent-a',
      tokenEnv: 'FLEET_F_TOKEN_A',
    });

    // === 故障 1：派工/交付已持久化后丢回执，原请求重发 ===
    {
      const t0 = Date.now();
      const proxy = await createReceiptDropProxy(coordUrl, (req) => req.method === 'POST' && req.url === '/v1/delegate');
      let delegateDropped = false;
      const delBody = {
        requestId: 'req-fault1-del',
        taskId: 'task-fault1-drop',
        nodeId: NODE_B_ID,
        repoId: REPO_ID,
        baseCommit,
        branch: 'codex/fault1',
        offlinePolicy: 'queue',
        objective: 'Fault 1 delegate and deliver receipt drop test',
      };
      try {
        await httpReq(proxy.url, tokenA, 'POST', '/v1/delegate', delBody);
      } catch {
        delegateDropped = proxy.wasDropped();
      }
      await proxy.close();

      // 同号同参重发 -> 回放原结果
      const replayDel = await httpReq(coordUrl, tokenA, 'POST', '/v1/delegate', delBody);
      // 同号异参重发 -> 409 ERR_IDEMPOTENCY_CONFLICT
      const conflictDel = await httpReq(coordUrl, tokenA, 'POST', '/v1/delegate', { ...delBody, objective: 'DIFFERENT OBJECTIVE' });

      // 交付丢回执：首次 worker-cli --once --mock-fault drop_deliver_receipt_once，次次重连重放
      const run1 = await runWorkerOnce({ configPath: workerCfgPath, env, urlOverride: coordUrl, mockFault: 'drop_deliver_receipt_once' });
      const startsAfterRun1 = countStarts(workerEvidence, 'task-fault1-drop');
      const run2 = await runWorkerOnce({ configPath: workerCfgPath, env, urlOverride: coordUrl });
      const startsAfterRun2 = countStarts(workerEvidence, 'task-fault1-drop');
      const recoveryMs = Date.now() - t0;

      const taskCheck = await httpReq(coordUrl, tokenA, 'GET', '/v1/tasks/task-fault1-drop');
      const ok =
        delegateDropped &&
        replayDel.status === 201 && replayDel.data?.idempotentReplay === true &&
        conflictDel.status === 409 && conflictDel.data?.error?.code === 'ERR_IDEMPOTENCY_CONFLICT' &&
        run1.lastJson?.execution?.receiptDropped === true &&
        run2.lastJson?.recovery?.recovered === 'pending_delivery_replayed' &&
        run2.lastJson?.recovery?.replay === true &&
        startsAfterRun1 === 1 && startsAfterRun2 === 1 &&
        taskCheck.data?.task?.state === 'completed' &&
        recoveryMs < RECOVERY_TARGET_MS;

      results.fault1_receipt_drop_idempotency = {
        ok,
        recoveryMs,
        delegateDropped,
        delegateReplayStatus: replayDel.status,
        delegateReplayFlag: replayDel.data?.idempotentReplay ?? null,
        delegateConflictStatus: conflictDel.status,
        delegateConflictCode: conflictDel.data?.error?.code ?? null,
        deliverReceiptDropped: Boolean(run1.lastJson?.execution?.receiptDropped),
        deliverReplayed: Boolean(run2.lastJson?.recovery?.replay),
        startsAfterRun1,
        startsAfterRun2,
        finalState: taskCheck.data?.task?.state ?? null,
      };
    }

    // === 故障 2：双 Worker 竞争同一尝试 + 旧尝试迟到回报 ===
    {
      const t0 = Date.now();
      const del = await httpReq(coordUrl, tokenA, 'POST', '/v1/delegate', {
        requestId: 'req-fault2-race',
        taskId: 'task-fault2-race',
        nodeId: NODE_B_ID,
        repoId: REPO_ID,
        baseCommit,
        branch: 'codex/fault2-a1',
        offlinePolicy: 'queue',
        objective: 'Race condition attempt 1',
      });
      const attempt1Id = del.data?.attempt?.attemptId;
      const [claim1, claim2] = await Promise.all([
        httpReq(coordUrl, tokenB, 'POST', '/v1/worker/claim', { workerId: WORKER_B_ID, nodeId: NODE_B_ID, projectId: PROJECT_ID, attemptId: attempt1Id }),
        httpReq(coordUrl, tokenB2, 'POST', '/v1/worker/claim', { workerId: 'worker-b-racer-2', nodeId: NODE_B_ID, projectId: PROJECT_ID, attemptId: attempt1Id }),
      ]);
      const statuses = [claim1.status, claim2.status].sort((a, b) => a - b);
      const winner = claim1.status === 200 ? { token: tokenB, workerId: WORKER_B_ID, leaseToken: claim1.data.leaseToken } : { token: tokenB2, workerId: 'worker-b-racer-2', leaseToken: claim2.data.leaseToken };
      const loser = claim1.status === 200 ? claim2 : claim1;

      // 让 attempt1 失败收口后开启 attempt2，再用旧 attempt1 迟到回报交付
      await httpReq(coordUrl, winner.token, 'POST', `/v1/worker/attempts/${encodeURIComponent(attempt1Id)}/fail`, {
        workerId: winner.workerId, leaseToken: winner.leaseToken, stopConfirmed: true, error: { code: 'ERR_SIM', message: 'fail a1' },
      });
      const del2 = await httpReq(coordUrl, tokenA, 'POST', '/v1/delegate', {
        requestId: 'req-fault2-a2',
        taskId: 'task-fault2-race',
        nodeId: NODE_B_ID,
        repoId: REPO_ID,
        baseCommit,
        branch: 'codex/fault2-a2',
        offlinePolicy: 'queue',
        objective: 'Attempt 2 replaces attempt 1',
      });
      const attempt2Id = del2.data?.attempt?.attemptId;
      const lateDeliver = await httpReq(coordUrl, winner.token, 'POST', `/v1/worker/attempts/${encodeURIComponent(attempt1Id)}/deliver`, {
        workerId: winner.workerId,
        leaseToken: winner.leaseToken,
        deliveryId: 'late-del-a1',
        commitSha: baseCommit,
      });
      const t2State = await httpReq(coordUrl, tokenA, 'GET', '/v1/tasks/task-fault2-race');
      const recoveryMs = Date.now() - t0;

      // 关闭 fault2 遗留的 attempt2，避免影响后续 fault3 的 FIFO 领取
      const claimA2 = await httpReq(coordUrl, tokenB, 'POST', '/v1/worker/claim', {
        workerId: WORKER_B_ID, nodeId: NODE_B_ID, projectId: PROJECT_ID, attemptId: attempt2Id,
      });
      if (claimA2.status === 200) {
        await httpReq(coordUrl, tokenB, 'POST', `/v1/worker/attempts/${encodeURIComponent(attempt2Id)}/reconcile`, {
          workerId: WORKER_B_ID, stopConfirmed: true, processAlive: false, targetState: 'cancelled', evidence: { source: 'fault2_cleanup' },
        });
      }

      const ok =
        statuses[0] === 200 && statuses[1] === 409 &&
        loser.data?.error?.code === 'ERR_ATTEMPT_ALREADY_CLAIMED' &&
        attempt2Id !== attempt1Id &&
        lateDeliver.status === 409 && lateDeliver.data?.error?.code === 'ERR_STALE_ATTEMPT' &&
        t2State.data?.task?.activeAttemptId === attempt2Id &&
        t2State.data?.task?.result === null &&
        recoveryMs < RECOVERY_TARGET_MS;

      results.fault2_worker_race_and_stale_attempt = {
        ok,
        recoveryMs,
        claimStatuses: statuses,
        loserErrorCode: loser.data?.error?.code ?? null,
        attempt1Id,
        attempt2Id,
        lateDeliverStatus: lateDeliver.status,
        lateDeliverCode: lateDeliver.data?.error?.code ?? null,
        activeAttemptUnchanged: t2State.data?.task?.activeAttemptId === attempt2Id,
        resultStillNull: t2State.data?.task?.result === null,
      };
    }

    // === 故障 3：A 退出、B 仍在工作、协调器短时重启 ===
    {
      const t0 = Date.now();
      const del = await httpReq(coordUrl, tokenA, 'POST', '/v1/delegate', {
        requestId: 'req-fault3-restart',
        taskId: 'task-fault3-restart',
        nodeId: NODE_B_ID,
        repoId: REPO_ID,
        baseCommit,
        branch: 'codex/fault3',
        offlinePolicy: 'queue',
        mockFault: 'stall_for_cancel',
        objective: 'In-flight task during coordinator restart',
      });
      const attemptId = del.data?.attempt?.attemptId;
      // 启动 Worker B 持续运行，等它领取并进入 executing
      activeWorker = await startWorkerLoop({ configPath: workerCfgPath, env, urlOverride: coordUrl });
      const deadline = Date.now() + 10000;
      let started = false;
      while (Date.now() < deadline) {
        if (countStarts(workerEvidence, 'task-fault3-restart') >= 1) {
          const st = await httpReq(coordUrl, tokenA, 'GET', '/v1/tasks/task-fault3-restart');
          if (st.data?.task?.phase === 'executing') { started = true; break; }
        }
        await new Promise((r) => setTimeout(r, 80));
      }
      const startsBeforeRestart = countStarts(workerEvidence, 'task-fault3-restart');

      // 短时重启协调器（同 stateFile）
      const restartT0 = Date.now();
      await stopChild(coordProc.child);
      coordProc = await startCoordinatorProc({ configPath: coordCfgPath, env, portOverride: coordPort, enableSimulatedHuman: true });
      coordUrl = coordProc.ready.url;
      const restartMs = Date.now() - restartT0;

      // 新开独立 fleet-cli A 进程按任务号查回记录
      const cliCheck = runFleetCli(['task', '--config', initCfgPath, '--task-id', 'task-fault3-restart'], env);
      // 停止 Worker B（不重复启动执行器）
      await stopChild(activeWorker.child);
      activeWorker = null;
      const startsAfterRestart = countStarts(workerEvidence, 'task-fault3-restart');
      const recoveryMs = Date.now() - t0;

      // 确认停止对账关闭该故障用例任务，保持后续环境干净
      await httpReq(coordUrl, tokenB, 'POST', `/v1/worker/attempts/${encodeURIComponent(attemptId)}/reconcile`, {
        workerId: WORKER_B_ID, stopConfirmed: true, processAlive: false, targetState: 'cancelled', evidence: { source: 'fault3_cleanup' },
      });

      const ok =
        started &&
        cliCheck.status === 0 &&
        cliCheck.data?.task?.state === 'needs_reconciliation' &&
        startsBeforeRestart === 1 && startsAfterRestart === 1 &&
        restartMs < RECOVERY_TARGET_MS;

      results.fault3_coordinator_restart_recovery = {
        ok,
        recoveryMs,
        restartMs,
        startedBeforeRestart: started,
        stateAfterRestart: cliCheck.data?.task?.state ?? null,
        startsBeforeRestart,
        startsAfterRestart,
        cliRecoveredTask: cliCheck.status === 0,
      };
    }

    // === 故障 4：Worker 在登记启动后/交付前异常退出 ===
    {
      const t0 = Date.now();
      const del = await httpReq(coordUrl, tokenA, 'POST', '/v1/delegate', {
        requestId: 'req-fault4-crash',
        taskId: 'task-fault4-crash',
        nodeId: NODE_B_ID,
        repoId: REPO_ID,
        baseCommit,
        branch: 'codex/fault4',
        offlinePolicy: 'queue',
        mockFault: 'crash_before_deliver',
        objective: 'Crash before deliver fault test',
      });
      // 首次 worker-cli 应写 journal 与 evidence 后以 137 退出
      const crashRun = await runWorkerOnce({ configPath: workerCfgPath, env, urlOverride: coordUrl });
      const startsAfterCrash = countStarts(workerEvidence, 'task-fault4-crash');
      // 重启 worker-cli 应立即对账冻结为 needs_reconciliation，绝不重跑执行器
      const recRun = await runWorkerOnce({ configPath: workerCfgPath, env, urlOverride: coordUrl });
      const startsAfterRecover = countStarts(workerEvidence, 'task-fault4-crash');
      const taskAfter = await httpReq(coordUrl, tokenA, 'GET', '/v1/tasks/task-fault4-crash');
      // 冻结期间拒绝再次派工
      const redispatch = await httpReq(coordUrl, tokenA, 'POST', '/v1/delegate', {
        requestId: 'req-fault4-redispatch',
        taskId: 'task-fault4-crash',
        nodeId: NODE_B_ID,
        repoId: REPO_ID,
        baseCommit,
        branch: 'codex/fault4-b',
        offlinePolicy: 'queue',
        objective: 'Should be blocked while needs_reconciliation',
      });
      const recoveryMs = Date.now() - t0;

      const ok =
        crashRun.status === 137 &&
        startsAfterCrash === 1 &&
        recRun.lastJson?.recovery?.recovered === 'reconciled_frozen' &&
        startsAfterRecover === 1 &&
        taskAfter.data?.task?.state === 'needs_reconciliation' &&
        redispatch.status === 409 && redispatch.data?.error?.code === 'ERR_ACTIVE_WRITER_EXISTS' &&
        recoveryMs < RECOVERY_TARGET_MS;

      results.fault4_worker_crash_reconcile = {
        ok,
        recoveryMs,
        crashExitCode: crashRun.status,
        recoveryAction: recRun.lastJson?.recovery?.recovered ?? null,
        stateAfterRecovery: taskAfter.data?.task?.state ?? null,
        startsAfterCrash,
        startsAfterRecover,
        redispatchBlockedStatus: redispatch.status,
        redispatchBlockedCode: redispatch.data?.error?.code ?? null,
        taskId: del.data?.task?.taskId ?? null,
      };
    }

    // === 故障 5：执行中远程取消（Worker 自主停写确认 + 同一 Worker 继续接单）+ 离线取消冻结 + 撤销 token ===
    {
      const t0 = Date.now();
      // 5a. 先验证离线/无确认取消停留在 needs_reconciliation 且禁止改派
      const delOff = await httpReq(coordUrl, tokenA, 'POST', '/v1/delegate', {
        requestId: 'req-fault5-off-cancel',
        taskId: 'task-fault5-off-cancel',
        nodeId: NODE_B_ID,
        repoId: REPO_ID,
        baseCommit,
        branch: 'codex/fault5-off',
        offlinePolicy: 'queue',
        objective: 'Offline unconfirmed cancel blocks redispatch',
      });
      const offAttemptId = delOff.data?.attempt?.attemptId;
      // Agent A 尝试伪造 stopConfirmed: true -> 403
      const fakeConfirm = await httpReq(coordUrl, tokenA, 'POST', '/v1/tasks/task-fault5-off-cancel/cancel', {
        requestId: 'req-f5-fake', attemptId: offAttemptId, stopConfirmed: true, reason: 'fake',
      });
      const offCancel = await httpReq(coordUrl, tokenA, 'POST', '/v1/tasks/task-fault5-off-cancel/cancel', {
        requestId: 'req-f5-off-real', attemptId: offAttemptId, reason: 'offline_cancel',
      });
      const blockedRedispatch = await httpReq(coordUrl, tokenA, 'POST', '/v1/delegate', {
        requestId: 'req-f5-redispatch',
        taskId: 'task-fault5-off-cancel',
        nodeId: NODE_B_ID,
        repoId: REPO_ID,
        baseCommit,
        branch: 'codex/fault5-off-b',
        offlinePolicy: 'queue',
        objective: 'Must be blocked before stop confirmed',
      });

      // 5b. 在线正常场景：仅由发起端请求取消，测试端仅观察，Worker 自主中止子进程并确认 cancelled，随后同一 Worker 继续接单
      const del = await httpReq(coordUrl, tokenA, 'POST', '/v1/delegate', {
        requestId: 'req-fault5-cancel',
        taskId: 'task-fault5-cancel',
        nodeId: NODE_B_ID,
        repoId: REPO_ID,
        baseCommit,
        branch: 'codex/fault5',
        offlinePolicy: 'queue',
        mockFault: 'stall_for_cancel',
        objective: 'Remote cancel while running (worker self-stops and confirms)',
      });
      const attemptId = del.data?.attempt?.attemptId;
      activeWorker = await startWorkerLoop({ configPath: workerCfgPath, env, urlOverride: coordUrl });
      const startDeadline = Date.now() + 10000;
      let childPid = null;
      while (Date.now() < startDeadline) {
        const st = await httpReq(coordUrl, tokenA, 'GET', '/v1/tasks/task-fault5-cancel');
        if (st.data?.task?.phase === 'executing' && st.data?.task?.pid) {
          childPid = st.data.task.pid;
          break;
        }
        await new Promise((r) => setTimeout(r, 80));
      }
      const childAliveBeforeCancel = childPid ? isProcessAlive(childPid) : false;

      // 仅从发起端发远程取消请求（不杀子进程、不调用 worker.stop、不代 Worker 调用 reconcile）
      const cancelT0 = Date.now();
      const cancelReq = await httpReq(coordUrl, tokenA, 'POST', '/v1/tasks/task-fault5-cancel/cancel', {
        requestId: 'req-f5-real', attemptId, reason: 'operator_remote_cancel',
      });

      // 测试端仅轮询观察，要求 30 秒内 Worker 自动停写并确认 cancelled
      const cancelDeadline = Date.now() + RECOVERY_TARGET_MS;
      let finalCancelTask = null;
      while (Date.now() < cancelDeadline) {
        const st = await httpReq(coordUrl, tokenA, 'GET', '/v1/tasks/task-fault5-cancel');
        if (st.data?.task?.state === 'cancelled' && st.data?.task?.stopConfirmed === true) {
          finalCancelTask = st.data.task;
          break;
        }
        await new Promise((r) => setTimeout(r, 80));
      }
      const autoCancelMs = Date.now() - cancelT0;
      const childAliveAfterAutoStop = childPid ? isProcessAlive(childPid) : false;
      const cancelEvidence = readEvidence(workerEvidence).filter((e) => e.taskId === 'task-fault5-cancel');
      const sawCancelReceived = cancelEvidence.some((e) => e.phase === 'cancel_received');
      const sawStoppedConfirmed = cancelEvidence.some((e) => e.phase === 'executor_stopped_confirmed');

      // 确认取消后不重启同一 Worker，直接派下一单验证同一 Worker 仍能继续接单并交付
      await httpReq(coordUrl, tokenA, 'POST', '/v1/delegate', {
        requestId: 'req-fault5-followup',
        taskId: 'task-fault5-followup',
        nodeId: NODE_B_ID,
        repoId: REPO_ID,
        baseCommit,
        branch: 'codex/fault5-followup',
        offlinePolicy: 'queue',
        objective: 'Same worker continues accepting tasks after self-confirmed cancel',
      });
      const followupDeadline = Date.now() + 15000;
      let followupState = null;
      while (Date.now() < followupDeadline) {
        const st = await httpReq(coordUrl, tokenA, 'GET', '/v1/tasks/task-fault5-followup');
        followupState = st.data?.task?.state ?? null;
        if (followupState === 'completed' || followupState === 'failed') break;
        await new Promise((r) => setTimeout(r, 100));
      }

      await stopChild(activeWorker.child);
      activeWorker = null;

      // 5c. 撤销 tokenRevoke，验证旧/撤销 token 无法领取或访问
      const revokeRes = await httpReq(coordUrl, tokenAdmin, 'POST', '/v1/admin/tokens/revoke', {
        actorId: 'worker-b-revokable', reason: 'fault5_token_revocation_test',
      });
      const revokedClaim = await httpReq(coordUrl, tokenRevoke, 'POST', '/v1/worker/claim', {
        workerId: 'worker-b-revokable', nodeId: NODE_B_ID, projectId: PROJECT_ID,
      });
      const recoveryMs = Date.now() - t0;

      const ok =
        Boolean(childPid) &&
        childAliveBeforeCancel &&
        fakeConfirm.status === 403 && fakeConfirm.data?.error?.code === 'ERR_WORKER_CONFIRMATION_REQUIRED' &&
        offCancel.status === 200 && offCancel.data?.task?.state === 'needs_reconciliation' &&
        blockedRedispatch.status === 409 && blockedRedispatch.data?.error?.code === 'ERR_ACTIVE_WRITER_EXISTS' &&
        cancelReq.status === 200 && cancelReq.data?.task?.state === 'needs_reconciliation' &&
        finalCancelTask?.state === 'cancelled' && finalCancelTask?.stopConfirmed === true &&
        !childAliveAfterAutoStop &&
        sawCancelReceived && sawStoppedConfirmed &&
        followupState === 'completed' &&
        revokeRes.status === 200 && revokeRes.data?.ok === true &&
        revokedClaim.status === 403 && revokedClaim.data?.error?.code === 'ERR_TOKEN_REVOKED' &&
        autoCancelMs < RECOVERY_TARGET_MS &&
        recoveryMs < RECOVERY_TARGET_MS;

      results.fault5_cancel_and_token_revoke = {
        ok,
        recoveryMs,
        autoCancelMs,
        fakeConfirmStatus: fakeConfirm.status,
        unconfirmedCancelState: offCancel.data?.task?.state ?? null,
        blockedRedispatchStatus: blockedRedispatch.status,
        childAliveBeforeCancel,
        childAliveAfterAutoStop,
        sawCancelReceived,
        sawStoppedConfirmed,
        confirmedCancelState: finalCancelTask?.state ?? null,
        sameWorkerFollowupState: followupState,
        revokeStatus: revokeRes.status,
        revokedClaimStatus: revokedClaim.status,
        revokedClaimCode: revokedClaim.data?.error?.code ?? null,
      };
    }

    // === 故障 6：错节点、基准、模型、路径、受保护分支与越权操作 ===
    {
      const t0 = Date.now();
      const startsBefore = countStarts(workerEvidence);
      const repoSnapBefore = captureRepoSnapshot(observerRepo, gitEnv);

      const wrongNode = await httpReq(coordUrl, tokenA, 'POST', '/v1/delegate', {
        requestId: 'req-f6-node', nodeId: 'nonexistent-node', repoId: REPO_ID, baseCommit, objective: 'bad node',
      });
      const badSha = await httpReq(coordUrl, tokenA, 'POST', '/v1/delegate', {
        requestId: 'req-f6-sha', nodeId: NODE_B_ID, repoId: REPO_ID, baseCommit: 'not-a-sha', objective: 'bad sha',
      });
      const absRepo = await httpReq(coordUrl, tokenA, 'POST', '/v1/delegate', {
        requestId: 'req-f6-abs', nodeId: NODE_B_ID, repoId: 'C:\\Windows\\System32', baseCommit, objective: 'abs repoId',
      });
      const travRepo = await httpReq(coordUrl, tokenA, 'POST', '/v1/delegate', {
        requestId: 'req-f6-trav', nodeId: NODE_B_ID, repoId: '../escape', baseCommit, objective: 'traversal repoId',
      });
      const cmdInject = await httpReq(coordUrl, tokenA, 'POST', '/v1/delegate', {
        requestId: 'req-f6-cmd', nodeId: NODE_B_ID, repoId: REPO_ID, baseCommit, command: 'rm -rf /', objective: 'cmd inject',
      });
      const privApprove = await httpReq(coordUrl, tokenA, 'POST', '/v1/approve_delivery', { taskId: 'task-fault1-drop' });
      const privMerge = await httpReq(coordUrl, tokenA, 'POST', '/v1/approve_merge', { taskId: 'task-fault1-drop' });
      const privCmd = await httpReq(coordUrl, tokenA, 'POST', '/v1/run_arbitrary_command', { cmd: 'whoami' });
      const simPrivField = await httpReq(coordUrl, tokenSim, 'POST', '/v1/human-decisions/fake-dec/resolve', {
        requestId: 'req-f6-sim-priv', taskId: 't', attemptId: 'a', implCommit: baseCommit, expectedVersion: 1,
        policy: 'strict_reject', rationale: 'try escalate', approveDelivery: true,
      });

      // Worker 接单前拒写：错模型 / 受保护分支 / 缺失基准提交
      await httpReq(coordUrl, tokenA, 'POST', '/v1/delegate', {
        requestId: 'req-f6-model', taskId: 'task-f6-model', nodeId: NODE_B_ID, repoId: REPO_ID, baseCommit,
        branch: 'codex/f6-model', model: 'forbidden-model-xyz', offlinePolicy: 'queue', objective: 'bad model',
      });
      const rModel = await runWorkerOnce({ configPath: workerCfgPath, env, urlOverride: coordUrl });

      await httpReq(coordUrl, tokenA, 'POST', '/v1/delegate', {
        requestId: 'req-f6-branch', taskId: 'task-f6-branch', nodeId: NODE_B_ID, repoId: REPO_ID, baseCommit,
        branch: 'main', offlinePolicy: 'queue', objective: 'protected branch',
      });
      const rBranch = await runWorkerOnce({ configPath: workerCfgPath, env, urlOverride: coordUrl });

      const missingSha = 'deadbeef'.repeat(5);
      await httpReq(coordUrl, tokenA, 'POST', '/v1/delegate', {
        requestId: 'req-f6-missing-sha', taskId: 'task-f6-missing-sha', nodeId: NODE_B_ID, repoId: REPO_ID, baseCommit: missingSha,
        branch: 'codex/f6-missing-sha', offlinePolicy: 'queue', objective: 'missing baseCommit',
      });
      const rMissingSha = await runWorkerOnce({ configPath: workerCfgPath, env, urlOverride: coordUrl });

      const startsAfter = countStarts(workerEvidence);
      const repoSnapAfter = captureRepoSnapshot(observerRepo, gitEnv);
      const recoveryMs = Date.now() - t0;

      const ok =
        wrongNode.status === 404 &&
        badSha.status === 400 &&
        absRepo.status === 400 &&
        travRepo.status === 400 &&
        cmdInject.status === 400 &&
        privApprove.status === 403 && privApprove.data?.error?.code === 'ERR_AGENT_APPROVAL_FORBIDDEN' &&
        privMerge.status === 403 &&
        privCmd.status === 403 &&
        simPrivField.status === 403 && simPrivField.data?.error?.code === 'ERR_AGENT_APPROVAL_FORBIDDEN' &&
        rModel.lastJson?.execution?.errorCode === 'ERR_MODEL_NOT_ALLOWED' &&
        rBranch.lastJson?.execution?.errorCode === 'ERR_PROTECTED_BRANCH' &&
        rMissingSha.lastJson?.execution?.errorCode === 'ERR_BASE_COMMIT_MISSING' &&
        startsAfter === startsBefore &&
        repoSnapBefore.head === repoSnapAfter.head &&
        repoSnapBefore.status === repoSnapAfter.status;

      results.fault6_invalid_inputs_and_privilege_denied = {
        ok,
        recoveryMs,
        startsDelta: startsAfter - startsBefore,
        repoUnchanged: repoSnapBefore.head === repoSnapAfter.head && repoSnapBefore.status === repoSnapAfter.status,
        codes: {
          wrongNode: wrongNode.data?.error?.code ?? null,
          badSha: badSha.data?.error?.code ?? null,
          absRepo: absRepo.data?.error?.code ?? null,
          travRepo: travRepo.data?.error?.code ?? null,
          cmdInject: cmdInject.data?.error?.code ?? null,
          privApprove: privApprove.data?.error?.code ?? null,
          simPrivField: simPrivField.data?.error?.code ?? null,
          workerBadModel: rModel.lastJson?.execution?.errorCode ?? null,
          workerProtectedBranch: rBranch.lastJson?.execution?.errorCode ?? null,
          workerMissingBaseCommit: rMissingSha.lastJson?.execution?.errorCode ?? null,
        },
      };
    }

    // === 故障 7：提交缺失、bundle 摘要 SHA-256 不符、修订错误或用例缺失 ===
    {
      const t0 = Date.now();
      // 创建合法 bundle 与损坏测试 bundle（缺失 fixtures/cases.json）
      const validBundleOut = path.join(cacheDir, 'valid.bundle');
      const validBnd = createGitBundle({ repoDir: observerRepo, gitEnv, outputPath: validBundleOut, ref: 'HEAD' });
      const b64Valid = fs.readFileSync(validBnd.bundlePath).toString('base64');

      const badShaUpload = await httpReq(coordUrl, tokenB, 'POST', '/v1/bundles', {
        taskId: 'task-fault7', kind: 'impl', ref: 'refs/heads/main', commitSha: baseCommit,
        sha256: '0'.repeat(64), contentBase64: b64Valid,
      });

      let localShaErr = null;
      try {
        verifyAndFetchBundle({ repoDir: observerRepo, gitEnv, bundlePath: validBnd.bundlePath, expectedSha256: 'f'.repeat(64), expectedCommitSha: baseCommit, targetRef: 'refs/fleet/bad-sha' });
      } catch (err) {
        localShaErr = err.code;
      }

      let localCommitErr = null;
      try {
        verifyAndFetchBundle({ repoDir: observerRepo, gitEnv, bundlePath: validBnd.bundlePath, expectedSha256: validBnd.sha256, expectedCommitSha: 'a'.repeat(40), targetRef: 'refs/fleet/bad-commit' });
      } catch (err) {
        localCommitErr = err.code;
      }

      const corruptPath = path.join(cacheDir, 'corrupt.bundle');
      fs.writeFileSync(corruptPath, Buffer.from('NOT-A-VALID-GIT-BUNDLE'), 'utf8');
      const corruptSha = crypto.createHash('sha256').update(Buffer.from('NOT-A-VALID-GIT-BUNDLE')).digest('hex');
      let localVerifyErr = null;
      try {
        verifyAndFetchBundle({ repoDir: observerRepo, gitEnv, bundlePath: corruptPath, expectedSha256: corruptSha, expectedCommitSha: baseCommit, targetRef: 'refs/fleet/corrupt' });
      } catch (err) {
        localVerifyErr = err.code;
      }

      // 缺失 fixtures/cases.json 的测试 bundle
      const noCasesWt = path.join(cacheDir, 'nocases-wt');
      runGitChecked(observerRepo, ['worktree', 'add', '-b', 'codex/nocases', noCasesWt, baseCommit], gitEnv);
      fs.rmSync(path.join(noCasesWt, 'fixtures', 'cases.json'));
      runGitChecked(noCasesWt, ['add', '-A'], gitEnv);
      runGitChecked(noCasesWt, ['commit', '--quiet', '-m', 'remove cases.json'], gitEnv);
      const noCasesCommit = runGitChecked(noCasesWt, ['rev-parse', 'HEAD'], gitEnv).trim();
      const noCasesBnd = createGitBundle({ repoDir: noCasesWt, gitEnv, outputPath: path.join(cacheDir, 'nocases.bundle'), ref: 'refs/heads/codex/nocases' });
      runCommand('git', ['-C', observerRepo, 'worktree', 'remove', '--force', noCasesWt], { env: gitEnv });

      const uploadedNoCases = await httpReq(coordUrl, tokenA, 'POST', '/v1/bundles', {
        taskId: 'task-f7-nocases', kind: 'test', ref: 'refs/heads/codex/nocases',
        commitSha: noCasesCommit, sha256: noCasesBnd.sha256, contentBase64: fs.readFileSync(noCasesBnd.bundlePath).toString('base64'),
      });
      await httpReq(coordUrl, tokenA, 'POST', '/v1/delegate', {
        requestId: 'req-f7-nocases', taskId: 'task-f7-nocases', nodeId: NODE_B_ID, repoId: REPO_ID, baseCommit,
        branch: 'codex/f7-nocases', offlinePolicy: 'queue', testBundleId: uploadedNoCases.data?.bundleId, objective: 'missing cases in test bundle',
      });
      const rNoCases = await runWorkerOnce({ configPath: workerCfgPath, env, urlOverride: coordUrl });

      // 交付引用不存在的 bundleId / commitSha 与 bundle 不匹配
      const upValid = await httpReq(coordUrl, tokenB, 'POST', '/v1/bundles', {
        taskId: 'task-f7-mismatch', kind: 'impl', ref: 'refs/heads/main', commitSha: baseCommit,
        sha256: validBnd.sha256, contentBase64: b64Valid,
      });
      const delF7 = await httpReq(coordUrl, tokenA, 'POST', '/v1/delegate', {
        requestId: 'req-f7-mismatch', taskId: 'task-f7-mismatch', nodeId: NODE_B_ID, repoId: REPO_ID, baseCommit,
        branch: 'codex/f7-mismatch', offlinePolicy: 'queue', objective: 'deliver mismatch check',
      });
      const attF7 = delF7.data?.attempt?.attemptId;
      const claimF7 = await httpReq(coordUrl, tokenB, 'POST', '/v1/worker/claim', { workerId: WORKER_B_ID, nodeId: NODE_B_ID, projectId: PROJECT_ID, attemptId: attF7 });
      const badDeliverCommit = await httpReq(coordUrl, tokenB, 'POST', `/v1/worker/attempts/${encodeURIComponent(attF7)}/deliver`, {
        workerId: WORKER_B_ID, leaseToken: claimF7.data?.leaseToken, deliveryId: 'del-f7-bad',
        commitSha: 'b'.repeat(40), bundleId: upValid.data?.bundleId,
      });
      const missingBundleDeliver = await httpReq(coordUrl, tokenB, 'POST', `/v1/worker/attempts/${encodeURIComponent(attF7)}/deliver`, {
        workerId: WORKER_B_ID, leaseToken: claimF7.data?.leaseToken, deliveryId: 'del-f7-missing',
        commitSha: baseCommit, bundleId: 'bnd-does-not-exist',
      });
      const f7TaskState = await httpReq(coordUrl, tokenA, 'GET', '/v1/tasks/task-f7-mismatch');
      // 调用方测试缺失用例文件 -> 退出码 3
      const missingCasesTest = spawnSync(process.execPath, ['tests/caller.test.mjs', '--fixtures', path.join(cacheDir, 'missing.json'), '--json'], {
        cwd: observerRepo, encoding: 'utf8', windowsHide: true,
      });
      const recoveryMs = Date.now() - t0;

      const ok =
        badShaUpload.status === 400 && badShaUpload.data?.error?.code === 'ERR_BUNDLE_SHA_MISMATCH' &&
        localShaErr === 'ERR_BUNDLE_SHA_MISMATCH' &&
        localCommitErr === 'ERR_COMMIT_MISMATCH' &&
        localVerifyErr === 'ERR_BUNDLE_VERIFY_FAILED' &&
        rNoCases.lastJson?.execution?.errorCode === 'ERR_TEST_CASES_MISSING' &&
        badDeliverCommit.status === 409 && badDeliverCommit.data?.error?.code === 'ERR_COMMIT_MISMATCH' &&
        missingBundleDeliver.status === 404 && missingBundleDeliver.data?.error?.code === 'ERR_BUNDLE_NOT_FOUND' &&
        f7TaskState.data?.task?.result === null &&
        missingCasesTest.status === 3;

      results.fault7_corrupt_bundle_and_missing_cases = {
        ok,
        recoveryMs,
        badShaUploadCode: badShaUpload.data?.error?.code ?? null,
        localShaErr,
        localCommitErr,
        localVerifyErr,
        workerMissingCasesCode: rNoCases.lastJson?.execution?.errorCode ?? null,
        badDeliverCommitCode: badDeliverCommit.data?.error?.code ?? null,
        missingBundleDeliverCode: missingBundleDeliver.data?.error?.code ?? null,
        taskResultStillNull: f7TaskState.data?.task?.result === null,
        callerTestMissingExitCode: missingCasesTest.status,
      };
    }

    // === 附加项：决定并发冲突 + 默认关闭模式 + 旧版本/过期尝试/伪造身份 ===
    {
      const t0 = Date.now();
      // 1. 默认关闭模式协调器拒绝 resolve
      coordOffProc = await startCoordinatorProc({ configPath: coordOffCfgPath, env, enableSimulatedHuman: false });
      const offRes = await httpReq(coordOffProc.ready.url, tokenSim, 'POST', '/v1/human-decisions/dec-off/resolve', {
        requestId: 'req-off', taskId: 't', attemptId: 'a', implCommit: baseCommit, expectedVersion: 1,
        policy: 'strict_reject', rationale: 'should be disabled',
      });

      // 2. 在开启协调器创建待决事项
      const delD = await httpReq(coordUrl, tokenA, 'POST', '/v1/delegate', {
        requestId: 'req-dec-task', taskId: 'task-dec-conflict', nodeId: NODE_B_ID, repoId: REPO_ID, baseCommit,
        branch: 'codex/dec-conflict', offlinePolicy: 'queue', objective: 'Decision conflict test',
      });
      // 先 claim 变为 starting 才能转 waiting_human
      const claimD = await httpReq(coordUrl, tokenB, 'POST', '/v1/worker/claim', {
        workerId: WORKER_B_ID, nodeId: NODE_B_ID, projectId: PROJECT_ID, attemptId: delD.data?.attempt?.attemptId,
      });
      const reqD = await httpReq(coordUrl, tokenA, 'POST', '/v1/human-decisions', {
        requestId: 'req-dec-create', taskId: 'task-dec-conflict', implCommit: baseCommit,
        reason: 'conflict test', options: ['strict_reject', 'trim_empty_fallback_20'],
      });
      const decId = reqD.data?.decision?.decisionId;
      const attId = claimD.data?.attempt?.attemptId;
      const expectedVersion = reqD.data?.task?.version;

      // 伪造身份 / 旧版本 / 错尝试 / 错提交
      const spoofActor = await httpReq(coordUrl, tokenA, 'POST', `/v1/human-decisions/${encodeURIComponent(decId)}/resolve`, {
        requestId: 'req-dec-spoof', taskId: 'task-dec-conflict', attemptId: attId, implCommit: baseCommit, expectedVersion,
        policy: 'strict_reject', rationale: 'spoof', actorType: 'ai_simulator',
      });
      const staleVersion = await httpReq(coordUrl, tokenSim, 'POST', `/v1/human-decisions/${encodeURIComponent(decId)}/resolve`, {
        requestId: 'req-dec-ver', taskId: 'task-dec-conflict', attemptId: attId, implCommit: baseCommit, expectedVersion: Math.max(1, expectedVersion - 1),
        policy: 'strict_reject', rationale: 'stale ver',
      });
      const staleAttempt = await httpReq(coordUrl, tokenSim, 'POST', `/v1/human-decisions/${encodeURIComponent(decId)}/resolve`, {
        requestId: 'req-dec-att', taskId: 'task-dec-conflict', attemptId: 'wrong-attempt-id', implCommit: baseCommit, expectedVersion,
        policy: 'strict_reject', rationale: 'stale att',
      });
      const wrongCommit = await httpReq(coordUrl, tokenSim, 'POST', `/v1/human-decisions/${encodeURIComponent(decId)}/resolve`, {
        requestId: 'req-dec-sha', taskId: 'task-dec-conflict', attemptId: attId, implCommit: 'c'.repeat(40), expectedVersion,
        policy: 'strict_reject', rationale: 'wrong commit',
      });

      // 桌面与手机并发提交相反决定 -> 最多 1 个生效，另一个 409
      const [desktopRes, mobileRes] = await Promise.all([
        httpReq(coordUrl, tokenSim, 'POST', `/v1/human-decisions/${encodeURIComponent(decId)}/resolve`, {
          requestId: 'req-dec-desktop', taskId: 'task-dec-conflict', attemptId: attId, implCommit: baseCommit, expectedVersion,
          policy: 'strict_reject', rationale: 'desktop choice', mode: 'ai_simulator',
        }),
        httpReq(coordUrl, tokenSim, 'POST', `/v1/human-decisions/${encodeURIComponent(decId)}/resolve`, {
          requestId: 'req-dec-mobile', taskId: 'task-dec-conflict', attemptId: attId, implCommit: baseCommit, expectedVersion,
          policy: 'trim_empty_fallback_20', rationale: 'mobile choice', mode: 'ai_simulator',
        }),
      ]);
      const pairStatuses = [desktopRes.status, mobileRes.status].sort((a, b) => a - b);
      const loser = desktopRes.status === 409 ? desktopRes : mobileRes;
      const recoveryMs = Date.now() - t0;

      const ok =
        offRes.status === 403 && offRes.data?.error?.code === 'ERR_SIMULATED_HUMAN_DISABLED' &&
        spoofActor.status === 403 && spoofActor.data?.error?.code === 'ERR_FORBIDDEN_ACTOR' &&
        staleVersion.status === 409 && staleVersion.data?.error?.code === 'ERR_VERSION_CONFLICT' &&
        staleAttempt.status === 409 && staleAttempt.data?.error?.code === 'ERR_STALE_ATTEMPT' &&
        wrongCommit.status === 409 && wrongCommit.data?.error?.code === 'ERR_COMMIT_MISMATCH' &&
        pairStatuses[0] === 200 && pairStatuses[1] === 409 &&
        loser.data?.error?.code === 'ERR_DECISION_ALREADY_RESOLVED';

      results.decision_concurrency_and_guards = {
        ok,
        recoveryMs,
        defaultOffCode: offRes.data?.error?.code ?? null,
        spoofActorCode: spoofActor.data?.error?.code ?? null,
        staleVersionCode: staleVersion.data?.error?.code ?? null,
        staleAttemptCode: staleAttempt.data?.error?.code ?? null,
        wrongCommitCode: wrongCommit.data?.error?.code ?? null,
        concurrentPairStatuses: pairStatuses,
        loserCode: loser.data?.error?.code ?? null,
        winnerPolicy: (desktopRes.status === 200 ? desktopRes : mobileRes).data?.decision?.resolution?.policy ?? null,
      };
    }
  } finally {
    if (activeWorker) await stopChild(activeWorker.child).catch(() => {});
    if (coordProc) await stopChild(coordProc.child).catch(() => {});
    if (coordOffProc) await stopChild(coordOffProc.child).catch(() => {});
    if (seedWs) {
      try { safeCleanupWorkspace(seedWs.workspace, { localDir: LOCAL_DIR }); } catch { /* ignore */ }
    }
  }

  let cleanup = { cleaned: false, kept: args.keep };
  if (!args.keep) {
    try { cleanup = cleanupFaultDir(rootDir); } catch (err) { cleanup = { cleaned: false, error: err.message }; }
  }
  const mainSnapAfter = captureRepoSnapshot(PROJECT_ROOT, process.env);
  const mainRepoUnchanged = mainSnapBefore.status === mainSnapAfter.status && mainSnapBefore.head === mainSnapAfter.head;
  const entries = Object.entries(results);
  const passedCount = entries.filter(([, v]) => v.ok).length;
  const allOk = entries.length === 8 && passedCount === 8 && (args.keep || cleanup.cleaned) && mainRepoUnchanged;

  const report = {
    ok: allOk,
    topology: 'single-machine-multi-process',
    recoveryTargetMs: RECOVERY_TARGET_MS,
    totalScenarios: entries.length,
    passedCount,
    failedScenarios: entries.filter(([, v]) => !v.ok).map(([k]) => k),
    results,
    cleanup,
    mainRepoUnchanged,
  };

  if (args.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    process.stderr.write(`[test-faults] ok=${allOk} passed=${passedCount}/${entries.length} cleaned=${cleanup.cleaned} mainRepoUnchanged=${mainRepoUnchanged}\n`);
  }
  process.exitCode = allOk ? 0 : 1;
}

run().catch((err) => {
  process.stderr.write(`[test-faults] 致命错误: ${err.message}\n`);
  process.exitCode = 1;
});
