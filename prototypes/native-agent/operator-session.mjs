#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import {
  buildCleanGitEnv,
  runCommand,
  verifyLocalDirBoundary,
} from './lib/workspace.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..', '..');
const LOCAL_DIR = path.join(PROJECT_ROOT, '.local');
const COORDINATOR_CLI = path.join(__dirname, 'coordinator-cli.mjs');
const FLEET_CLI = path.join(__dirname, 'fleet-cli.mjs');
const VALID_POLICIES = new Set(['strict_reject', 'empty_fallback_20', 'trim_empty_fallback_20']);

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (!tok.startsWith('--')) {
      if (tok === '-h') flags.help = true;
      else positionals.push(tok);
      continue;
    }
    const eqIdx = tok.indexOf('=');
    if (eqIdx !== -1) {
      flags[tok.slice(2, eqIdx)] = tok.slice(eqIdx + 1);
      continue;
    }
    const key = tok.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      flags[key] = true;
    } else {
      flags[key] = next;
      i += 1;
    }
  }
  return { subcommand: positionals[0] ?? null, flags };
}

function asString(val, name, { required = false } = {}) {
  if (val === undefined || val === null || val === false) {
    if (required) throw new Error(`缺少必填参数: --${name}`);
    return undefined;
  }
  if (val === true) throw new Error(`参数 --${name} 需要字符串值`);
  const s = String(val);
  if (required && s.trim() === '') throw new Error(`参数 --${name} 不能为空`);
  return s;
}

function asBool(val) {
  if (val === undefined || val === null || val === false) return false;
  if (val === true) return true;
  const s = String(val).trim().toLowerCase();
  return s === 'true' || s === '1' || s === 'yes';
}

function normalizeCmp(p) {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function assertSafeSessionDir(sessionDir) {
  verifyLocalDirBoundary(LOCAL_DIR, { allowCreate: false });
  const resolved = path.resolve(sessionDir);
  const base = path.basename(resolved);
  const parent = path.dirname(resolved);
  if (normalizeCmp(parent) !== normalizeCmp(LOCAL_DIR)) {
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

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function writeJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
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
    try { process.kill(-pid, 'SIGTERM'); } catch {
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

function redactSecrets(value, secretValues) {
  if (!secretValues || secretValues.length === 0) return value;
  const raw = typeof value === 'string' ? value : JSON.stringify(value);
  let out = raw;
  for (const s of secretValues) {
    if (typeof s === 'string' && s.length >= 6) {
      out = out.split(s).join('[REDACTED]');
    }
  }
  return typeof value === 'string' ? out : JSON.parse(out);
}

export async function probeSessionCoordinator(session) {
  if (!session?.coordinatorUrl) {
    return { running: false, verified: false, reason: 'missing_coordinator_url' };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2000);
  timer.unref?.();
  try {
    const res = await fetch(`${session.coordinatorUrl.replace(/\/+$/, '')}/health`, {
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!res.ok) {
      return { running: false, verified: false, reason: `http_${res.status}` };
    }
    const data = await res.json();
    if (!data?.ok) {
      return { running: false, verified: false, reason: 'health_not_ok' };
    }
    if (session.coordinatorInstanceId && data.instanceId !== session.coordinatorInstanceId) {
      return {
        running: false,
        verified: false,
        reason: 'instance_id_mismatch',
        observedInstanceId: data.instanceId ?? null,
      };
    }
    if (session.coordinatorStateFile && data.stateFile) {
      if (normalizeCmp(data.stateFile) !== normalizeCmp(session.coordinatorStateFile)) {
        return {
          running: false,
          verified: false,
          reason: 'state_file_mismatch',
        };
      }
    }
    return {
      running: true,
      verified: true,
      pid: data.pid ?? null,
      instanceId: data.instanceId ?? null,
      url: session.coordinatorUrl,
      port: data.port ?? session.coordinatorPort,
    };
  } catch (err) {
    return {
      running: false,
      verified: false,
      reason: err?.name === 'AbortError' ? 'health_timeout' : 'unreachable',
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function shutdownSessionCoordinator(session, secrets) {
  const probe = await probeSessionCoordinator(session);
  if (!probe.running || !probe.verified) {
    return {
      stopped: true,
      method: 'already_stopped_or_unowned',
      probeReason: probe.reason,
    };
  }

  const adminToken = secrets?.FLEET_VI_TOKEN_ADMIN;
  if (adminToken) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 3000);
      timer.unref?.();
      try {
        await fetch(`${session.coordinatorUrl.replace(/\/+$/, '')}/v1/admin/shutdown`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${adminToken}`,
            'Content-Type': 'application/json; charset=utf-8',
            Accept: 'application/json',
          },
          body: JSON.stringify({
            instanceId: probe.instanceId ?? session.coordinatorInstanceId,
            reason: 'operator_session_shutdown',
          }),
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }
    } catch {
      // 可能在响应前已退出，继续核实
    }
  }

  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    const check = await probeSessionCoordinator(session);
    if (!check.running && (!Number.isInteger(probe.pid) || !isProcessAlive(probe.pid))) {
      return {
        stopped: true,
        method: 'admin_shutdown',
        verifiedPid: probe.pid ?? null,
        instanceId: probe.instanceId ?? null,
      };
    }
    await new Promise((r) => setTimeout(r, 80));
  }

  // 仅对刚刚通过 /health + instanceId 核验确属本会话的 PID 做兜底终止，绝不盲杀旧 PID
  if (Number.isInteger(probe.pid)) {
    const recheck = await probeSessionCoordinator(session);
    if (recheck.running && recheck.verified && recheck.pid === probe.pid) {
      killPidTree(probe.pid);
      await new Promise((r) => setTimeout(r, 120));
      const alive = isProcessAlive(probe.pid);
      return {
        stopped: !alive,
        method: 'verified_pid_kill',
        verifiedPid: probe.pid,
        unconfirmedStop: alive,
      };
    }
  }

  const finalCheck = await probeSessionCoordinator(session);
  return {
    stopped: !finalCheck.running,
    method: 'post_shutdown_check',
    unconfirmedStop: finalCheck.running,
  };
}

function updateCoordinatorUrlInSessionFiles(session, sessionFile, newUrl, newPort, newPid, newInstanceId) {
  session.coordinatorUrl = newUrl;
  session.coordinatorPort = newPort;
  session.coordinatorPid = newPid;
  session.coordinatorInstanceId = newInstanceId;
  for (const cfgPath of [
    session.configs.workerCfgPath,
    session.configs.initCfgPath,
    session.configs.opCfgPath,
  ]) {
    if (cfgPath && fs.existsSync(cfgPath)) {
      const cfg = readJson(cfgPath);
      cfg.coordinatorUrl = newUrl;
      writeJson(cfgPath, cfg);
    }
  }
  writeJson(sessionFile, session);
}

async function spawnDetachedCoordinator({ configPath, env, logFile, portOverride }) {
  const args = [COORDINATOR_CLI, '--config', configPath, '--enable-simulated-human', '--json'];
  if (Number.isInteger(portOverride)) {
    args.push('--port', String(portOverride));
  }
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
            return { pid: child.pid, ready: msg };
          }
        } catch { /* wait */ }
      }
    }
    if (!isProcessAlive(child.pid)) {
      const errText = fs.existsSync(`${logFile}.err`) ? fs.readFileSync(`${logFile}.err`, 'utf8') : '';
      const err = new Error(`协调器启动退出 (pid=${child.pid}): ${errText.trim()}`);
      err.stderr = errText;
      throw err;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  killPidTree(child.pid);
  throw new Error('协调器恢复启动超时（未收到 coordinator.ready）');
}

export async function ensureSessionCoordinator(session, sessionFile, secrets) {
  const probe = await probeSessionCoordinator(session);
  if (probe.running && probe.verified) {
    return {
      ok: true,
      started: false,
      alreadyRunning: true,
      url: probe.url,
      port: probe.port,
      pid: probe.pid,
      instanceId: probe.instanceId,
    };
  }

  const logFile = path.join(session.sessionDir, 'coordinator', `coordinator-restored-${Date.now()}.log`);
  let started;
  try {
    started = await spawnDetachedCoordinator({
      configPath: session.configs.coordCfgPath,
      env: secrets,
      logFile,
      portOverride: session.coordinatorPort,
    });
  } catch (err) {
    // 若原端口已被占用，则回退绑定 127.0.0.1:0 并同步更新本会话配置文件
    if (/EADDRINUSE/i.test(String(err.message) + String(err.stderr ?? ''))) {
      started = await spawnDetachedCoordinator({
        configPath: session.configs.coordCfgPath,
        env: secrets,
        logFile: path.join(session.sessionDir, 'coordinator', `coordinator-restored-ephemeral-${Date.now()}.log`),
        portOverride: 0,
      });
    } else {
      throw err;
    }
  }

  updateCoordinatorUrlInSessionFiles(
    session,
    sessionFile,
    started.ready.url,
    started.ready.port,
    started.pid,
    started.ready.instanceId,
  );
  return {
    ok: true,
    started: true,
    alreadyRunning: false,
    url: started.ready.url,
    port: started.ready.port,
    pid: started.pid,
    instanceId: started.ready.instanceId,
  };
}

function runOperatorFleetCli(args, operatorEnv) {
  const res = spawnSync(process.execPath, [FLEET_CLI, ...args, '--json'], {
    cwd: PROJECT_ROOT,
    env: { ...process.env, ...operatorEnv },
    encoding: 'utf8',
    windowsHide: true,
    timeout: 20000,
  });
  let data = null;
  try {
    data = res.stdout ? JSON.parse(res.stdout) : null;
  } catch {
    data = { rawStdout: (res.stdout || '').trim() };
  }
  return { status: res.status, data, stderr: (res.stderr || '').trim() };
}

function cleanupSessionDirectorySafe(sessionDir) {
  const resolved = assertSafeSessionDir(sessionDir);
  const stack = [resolved];
  const gitRepos = [];
  const rootNorm = normalizeCmp(resolved);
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
        if (dirent.name === '.git') gitRepos.push(cur);
        else stack.push(full);
      }
    }
  }

  const emptyCfg = path.join(resolved, 'cache', 'empty.gitconfig');
  const gitEnv = buildCleanGitEnv(emptyCfg);
  let removedWorktrees = 0;
  for (const repo of gitRepos) {
    const wtRes = runCommand('git', ['-C', repo, 'worktree', 'list', '--porcelain'], { env: gitEnv });
    if (wtRes.status !== 0) continue;
    for (const line of wtRes.stdout.split(/\r?\n/)) {
      if (!line.startsWith('worktree ')) continue;
      const wtPath = line.slice('worktree '.length).trim();
      const normWt = normalizeCmp(wtPath);
      if (normWt === normalizeCmp(repo)) continue;
      if (!normWt.startsWith(rootPrefix)) {
        throw new Error(`发现越界 worktree 登记，拒绝删除: ${wtPath}`);
      }
      const rm = runCommand('git', ['-C', repo, 'worktree', 'remove', '--force', wtPath], { env: gitEnv });
      if (rm.status === 0) removedWorktrees += 1;
    }
  }

  fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 4, retryDelay: 120 });
  return {
    cleaned: !fs.existsSync(resolved),
    targetPath: resolved,
    removedWorktrees,
  };
}

function printHelp() {
  process.stdout.write(`用法（独立测试操作者入口，绝不输出任何令牌值）:
  node ./prototypes/native-agent/operator-session.mjs status --session-dir <dir> [--ensure-coordinator] [--json]
  node ./prototypes/native-agent/operator-session.mjs ensure-coordinator --session-dir <dir> [--json]
  node ./prototypes/native-agent/operator-session.mjs decisions --session-dir <dir> [--ensure-coordinator] [--json]
  node ./prototypes/native-agent/operator-session.mjs decide --session-dir <dir> --policy <strict_reject|empty_fallback_20|trim_empty_fallback_20> --rationale "<理由>" [--mode ai_simulator|script_replay] [--request-id <id>] [--ensure-coordinator] [--json]
  node ./prototypes/native-agent/operator-session.mjs stop --session-dir <dir> [--json]
  node ./prototypes/native-agent/operator-session.mjs cleanup --session-dir <dir> [--json]
`);
}

async function handle(subcommand, flags) {
  const sessionDir = assertSafeSessionDir(asString(flags['session-dir'], 'session-dir', { required: true }));
  const sessionFile = path.join(sessionDir, 'session.json');
  if (!fs.existsSync(sessionFile)) {
    throw new Error(`会话文件不存在: ${sessionFile}`);
  }
  const session = readJson(sessionFile);
  const secrets = readJson(session.configs.secretsPath);
  const secretValues = Object.values(secrets).filter((v) => typeof v === 'string');
  // 仅向操作者子进程注入独立测试操作者令牌（不传递发起端或 Worker 凭据）
  const operatorOnlyEnv = { FLEET_VI_TOKEN_SIM: secrets.FLEET_VI_TOKEN_SIM };

  const emitSafe = (obj) => redactSecrets(obj, secretValues);

  switch (subcommand) {
    case 'ensure-coordinator': {
      const ensured = await ensureSessionCoordinator(session, sessionFile, secrets);
      return emitSafe({
        ok: true,
        sessionId: session.sessionId,
        sessionDir: path.relative(PROJECT_ROOT, sessionDir).replace(/\\/g, '/'),
        coordinator: ensured,
      });
    }

    case 'status': {
      let ensured = null;
      if (asBool(flags['ensure-coordinator'])) {
        ensured = await ensureSessionCoordinator(session, sessionFile, secrets);
      }
      const probe = await probeSessionCoordinator(session);
      let decisions = null;
      if (probe.running && probe.verified) {
        const res = runOperatorFleetCli(
          ['decisions', '--config', session.configs.opCfgPath, '--task-id', session.decisionTaskId],
          operatorOnlyEnv,
        );
        if (res.status === 0) decisions = res.data?.decisions ?? [];
      }
      return emitSafe({
        ok: true,
        sessionId: session.sessionId,
        sessionDir: path.relative(PROJECT_ROOT, sessionDir).replace(/\\/g, '/'),
        coordinator: probe,
        ensured,
        decisionId: session.decisionId,
        decisionTaskId: session.decisionTaskId,
        decisionAttemptId: session.decisionAttemptId,
        expectedVersion: session.decisionExpectedVersion,
        implCommit: session.h1,
        round2Status: session.round2?.status ?? 'pending',
        decisions,
      });
    }

    case 'decisions': {
      let ensured = null;
      if (asBool(flags['ensure-coordinator'])) {
        ensured = await ensureSessionCoordinator(session, sessionFile, secrets);
      }
      const probe = await probeSessionCoordinator(session);
      if (!probe.running || !probe.verified) {
        const err = new Error('协调器当前未运行，请先执行 ensure-coordinator 或附加 --ensure-coordinator');
        err.code = 'ERR_COORDINATOR_NOT_RUNNING';
        throw err;
      }
      const res = runOperatorFleetCli(
        ['decisions', '--config', session.configs.opCfgPath, '--task-id', session.decisionTaskId],
        operatorOnlyEnv,
      );
      if (res.status !== 0) {
        const err = new Error(res.data?.error?.message ?? '查询待决事项失败');
        err.code = res.data?.error?.code ?? 'ERR_DECISIONS_FAILED';
        throw err;
      }
      return emitSafe({
        ok: true,
        sessionId: session.sessionId,
        coordinatorRestored: Boolean(ensured?.started),
        ...res.data,
      });
    }

    case 'decide': {
      const policy = asString(flags.policy, 'policy', { required: true });
      const rationale = asString(flags.rationale, 'rationale', { required: true });
      const mode = asString(flags.mode, 'mode') ?? 'ai_simulator';
      if (!VALID_POLICIES.has(policy)) {
        throw new Error(`非法决定策略: ${policy}（允许: ${[...VALID_POLICIES].join(', ')}）`);
      }
      if (!['ai_simulator', 'script_replay'].includes(mode)) {
        throw new Error(`非法 mode: ${mode}（允许: ai_simulator | script_replay）`);
      }
      const decisionId = asString(flags['decision-id'], 'decision-id') ?? session.decisionId;
      const taskId = asString(flags['task-id'], 'task-id') ?? session.decisionTaskId;
      const attemptId = asString(flags['attempt-id'], 'attempt-id') ?? session.decisionAttemptId;
      const implCommit = asString(flags['impl-commit'], 'impl-commit') ?? session.h1;
      const expectedVersion = asString(flags['expected-version'], 'expected-version') ?? String(session.decisionExpectedVersion);
      const requestId =
        asString(flags['request-id'], 'request-id') ??
        `req-op-decide-${session.sessionId}-${crypto.randomBytes(4).toString('hex')}`;

      let ensured = null;
      if (asBool(flags['ensure-coordinator'])) {
        ensured = await ensureSessionCoordinator(session, sessionFile, secrets);
      }
      const probe = await probeSessionCoordinator(session);
      if (!probe.running || !probe.verified) {
        const err = new Error('协调器当前未运行，请先执行 ensure-coordinator 恢复服务或附加 --ensure-coordinator');
        err.code = 'ERR_COORDINATOR_NOT_RUNNING';
        throw err;
      }

      const res = runOperatorFleetCli(
        [
          'decide',
          '--config', session.configs.opCfgPath,
          '--decision-id', decisionId,
          '--task-id', taskId,
          '--attempt-id', attemptId,
          '--impl-commit', implCommit,
          '--expected-version', String(expectedVersion),
          '--policy', policy,
          '--rationale', rationale,
          '--request-id', requestId,
          '--mode', mode,
        ],
        operatorOnlyEnv,
      );
      if (res.status !== 0) {
        const err = new Error(res.data?.error?.message ?? '提交决定失败');
        err.code = res.data?.error?.code ?? 'ERR_DECIDE_FAILED';
        err.details = res.data;
        throw err;
      }
      return emitSafe({
        ok: true,
        sessionId: session.sessionId,
        coordinatorRestored: Boolean(ensured?.started),
        decision: res.data?.decision ?? null,
        simulatedHumanDecision: Boolean(res.data?.simulatedHumanDecision),
        idempotentReplay: Boolean(res.data?.idempotentReplay),
        nextResumeCommand: `node ./prototypes/native-agent/virtual-integration.mjs --resume-dir "${sessionDir}" --json`,
      });
    }

    case 'stop': {
      const stopRes = await shutdownSessionCoordinator(session, secrets);
      return emitSafe({
        ok: Boolean(stopRes.stopped),
        sessionId: session.sessionId,
        coordinatorStop: stopRes,
      });
    }

    case 'cleanup': {
      const stopRes = await shutdownSessionCoordinator(session, secrets);
      if (!stopRes.stopped) {
        const err = new Error('协调器未能确认停止，已保留会话目录待核对');
        err.code = 'ERR_STOP_UNCONFIRMED';
        throw err;
      }
      // 校验协调器持久化状态中是否存在未确认停写的 needs_reconciliation 任务
      if (session.coordinatorStateFile && fs.existsSync(session.coordinatorStateFile)) {
        const coordState = readJson(session.coordinatorStateFile);
        const unreconciled = Object.values(coordState.tasks ?? {}).filter(
          (t) => t.state === 'needs_reconciliation' || (t.cancelPending === true && t.stopConfirmed !== true),
        );
        if (unreconciled.length > 0) {
          const err = new Error(`存在未确认停写/待核对任务 (${unreconciled.map((t) => t.taskId).join(', ')})，已拒绝清理并保留现场`);
          err.code = 'ERR_UNRECONCILED_STATE';
          throw err;
        }
      }
      const cleanupRes = cleanupSessionDirectorySafe(sessionDir);
      return emitSafe({
        ok: Boolean(cleanupRes.cleaned),
        sessionId: session.sessionId,
        coordinatorStop: stopRes,
        cleanup: cleanupRes,
      });
    }

    default:
      throw new Error(`未知子命令: ${subcommand}`);
  }
}

async function main() {
  const { subcommand, flags } = parseArgs(process.argv.slice(2));
  const jsonMode = asBool(flags.json);
  if (flags.help || !subcommand) {
    printHelp();
    if (!flags.help) process.exitCode = 1;
    return;
  }
  try {
    const out = await handle(subcommand, flags);
    process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
    if (out.ok === false) process.exitCode = 1;
  } catch (err) {
    const payload = {
      ok: false,
      error: {
        code: err.code ?? 'ERR_OPERATOR_SESSION',
        message: err.message,
      },
    };
    if (jsonMode) {
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    } else {
      process.stderr.write(`[operator-session] ${payload.error.code}: ${payload.error.message}\n`);
    }
    process.exitCode = 1;
  }
}

const isEntry =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntry) {
  main();
}
