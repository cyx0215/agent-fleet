import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { OpenCodeAdapter, resolveOpenCodeExecutable } from './opencode-adapter.mjs';
import {
  computeFileSha256,
  createAttemptWorktree,
  createGitBundle,
  initRepoFromOrigin,
  isProtectedBranch,
  runGitCommand,
  verifyAndFetchBundle,
} from './git-transport.mjs';
import {
  isProtectedBranch as isProtocolProtectedBranch,
  isSafeRelativeFilePath,
  isSafeRelativeRepoId,
  isValidCommitSha,
  normalizeExecutorVendor,
  PROTECTED_FIXTURE_FILES,
  SUPPORTED_WORKER_EXECUTORS,
} from './protocol.mjs';

const DEFAULT_EXPECTED_FILES = Object.freeze(['src/pagination.mjs']);
const PROTECTED_FIXTURE_SET = new Set(PROTECTED_FIXTURE_FILES);
const DEFAULT_POLL_INTERVAL_MS = 500;
const DEFAULT_TIMEOUT_MS = 120000;
const DEFAULT_HTTP_TIMEOUT_MS = 10000;

function createWorkerError(code, message, details = undefined) {
  const err = new Error(message);
  err.code = code;
  if (details !== undefined) err.details = details;
  return err;
}

function atomicWriteJson(filePath, data) {
  const resolved = path.resolve(filePath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const tmpPath = `${resolved}.${process.pid}.${crypto.randomBytes(5).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, resolved);
}

function appendJsonLine(filePath, record) {
  const resolved = path.resolve(filePath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  fs.appendFileSync(resolved, `${JSON.stringify(record)}\n`, 'utf8');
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

function killProcessTreeSync(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (process.platform === 'win32') {
    const res = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 8000,
    });
    return res.status === 0 || !isProcessAlive(pid);
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // ignore
    }
  }
  return !isProcessAlive(pid);
}

function buildCleanGitEnv(emptyGitConfigPath) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (/^(git_|fleet_)/i.test(key)) continue;
    env[key] = value;
  }
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_CONFIG_GLOBAL = emptyGitConfigPath;
  env.GIT_TERMINAL_PROMPT = '0';
  return env;
}

function buildCleanToolEnv() {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (/^git_/i.test(key)) continue;
    env[key] = value;
  }
  return env;
}

function safeRepoDirName(repoId) {
  return repoId.replace(/[^a-zA-Z0-9._-]/g, '_');
}

function isValidBranchName(branchName, repoDir, gitEnv, extraProtectedBranches = []) {
  if (typeof branchName !== 'string' || !branchName.trim()) return false;
  const trimmed = branchName.trim();
  if (isProtectedBranch(trimmed) || isProtocolProtectedBranch(trimmed, extraProtectedBranches)) return false;
  if (/[\x00-\x20~^:?*\[\\]/.test(trimmed)) return false;
  const res = runGitCommand(repoDir, ['check-ref-format', '--branch', trimmed], gitEnv);
  return res.status === 0;
}

function normalizeRelFile(filePath) {
  return String(filePath).trim().replace(/\\/g, '/').replace(/^\.\//, '');
}

function matchesAllowedPath(relFile, allowedPattern) {
  const normFile = normalizeRelFile(relFile);
  const normPat = String(allowedPattern).trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!normPat) return false;
  if (normPat.endsWith('/')) {
    return normFile.startsWith(normPat);
  }
  return normFile === normPat;
}

function sha256FileIfExists(filePath) {
  if (!fs.existsSync(filePath)) return null;
  const st = fs.lstatSync(filePath);
  if (!st.isFile()) return null;
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function normalizeModelMatches(requested, detected) {
  if (!requested) return true;
  if (!detected) return false;
  const reqNorm = requested.trim().toLowerCase();
  const detNorm = detected.trim().toLowerCase();
  if (reqNorm === detNorm) return true;
  if (detNorm.startsWith(`${reqNorm}-`)) return true;
  return false;
}

// 预检与实际接单使用同一套本机配置。模型名中的后缀可能表示另一种计费方式。
export function resolveOpenCodeWorkerConfig(config, configDir = process.cwd()) {
  const { model, allowedModels, effort, opencodeCommandPath } = config;
  const fullName = (value) => typeof value === 'string' && /^[a-z0-9][a-z0-9_.-]*\/[a-z0-9][a-z0-9_.:-]*$/i.test(value);
  if (!fullName(model) || !Array.isArray(allowedModels) || !allowedModels.every(fullName) || !allowedModels.includes(model)) {
    throw createWorkerError('ERR_MODEL_NOT_ALLOWED', 'OpenCode 需配置完整 provider/model，且必须精确列入本机 allowedModels');
  }
  if (effort != null && (typeof effort !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(effort))) {
    throw createWorkerError('ERR_INVALID_EFFORT', 'OpenCode effort 必须是本机指定的单个档位名称');
  }
  if (opencodeCommandPath != null && (typeof opencodeCommandPath !== 'string' || !opencodeCommandPath.trim())) {
    throw createWorkerError('ERR_OPENCODE_UNAVAILABLE', 'opencodeCommandPath 必须是有效的本机命令路径');
  }
  const configuredPath = opencodeCommandPath ? path.resolve(configDir, opencodeCommandPath) : undefined;
  const resolved = resolveOpenCodeExecutable(configuredPath);
  if (!resolved.resolvedExecutable || (configuredPath && resolved.commandPath !== configuredPath) ||
      !fs.statSync(resolved.resolvedExecutable).isFile()) {
    throw createWorkerError('ERR_OPENCODE_UNAVAILABLE', '无法解析指定的 OpenCode 入口，拒绝切换其他可执行文件');
  }
  return resolved;
}

function generateMockPaginationCode({ allowEmpty = false, allowWhitespace = false } = {}) {
  const lines = [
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
  ];
  if (allowEmpty && allowWhitespace) {
    lines.push("    if (raw.trim() === '') return 20;");
  } else if (allowEmpty) {
    lines.push("    if (raw === '') return 20;");
  }
  lines.push(
    "    if (!/^\\d+$/.test(raw)) {",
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
  );
  return lines.join('\n');
}

function inferPolicyFromCasesOrObjective(casesList, objective) {
  if (Array.isArray(casesList)) {
    const emptyCase = casesList.find((c) => c?.query && c.query.limit === '');
    const wsCase = casesList.find(
      (c) => c?.query && typeof c.query.limit === 'string' && c.query.limit.length > 0 && c.query.limit.trim() === '',
    );
    if (emptyCase || wsCase) {
      const allowEmpty = Boolean(emptyCase && emptyCase.expected?.value === 20);
      const allowWhitespace = Boolean(wsCase && wsCase.expected?.value === 20);
      return { allowEmpty, allowWhitespace, source: 'test_bundle_cases' };
    }
  }
  const text = String(objective ?? '').toLowerCase();
  if (text.includes('trim_empty_fallback_20')) {
    return { allowEmpty: true, allowWhitespace: true, source: 'objective' };
  }
  if (text.includes('empty_fallback_20')) {
    return { allowEmpty: true, allowWhitespace: false, source: 'objective' };
  }
  return { allowEmpty: false, allowWhitespace: false, source: 'default_v1' };
}

function parsePorcelainZ(output) {
  if (!output) return [];
  const entries = [];
  const parts = output.split('\0').filter((s) => s.length > 0);
  for (let i = 0; i < parts.length; i += 1) {
    const entry = parts[i];
    const xy = entry.slice(0, 2);
    const filePath = entry.slice(3).replace(/\\/g, '/');
    entries.push({ xy, path: filePath });
    if (xy.startsWith('R') || xy.startsWith('C')) {
      i += 1;
    }
  }
  return entries;
}

export class WorkerClient {
  constructor(config) {
    if (!config || typeof config !== 'object') {
      throw new TypeError('WorkerClient 需要配置对象');
    }
    this.workerId = config.workerId;
    this.nodeId = config.nodeId;
    this.projectId = config.projectId;
    this.coordinatorUrl = String(config.coordinatorUrl ?? '').replace(/\/+$/, '');
    this.token = config.token;
    const rawExecutor = config.executor ?? 'mock';
    const normalizedExecutor = normalizeExecutorVendor(rawExecutor);
    if (!normalizedExecutor || !SUPPORTED_WORKER_EXECUTORS.includes(normalizedExecutor)) {
      throw createWorkerError(
        'ERR_UNSUPPORTED_EXECUTOR',
        `不支持或未知的 Worker 执行器: ${String(rawExecutor)}（支持: ${SUPPORTED_WORKER_EXECUTORS.join(', ')}，禁止回落 mock）`,
      );
    }
    this.executor = normalizedExecutor;
    this.runDir = path.resolve(config.runDir);
    this.projectMappings = config.projectMappings ?? {};
    this.allowedModels = Array.isArray(config.allowedModels) ? [...config.allowedModels] : null;
    this.protectedBranches = Array.isArray(config.protectedBranches) ? [...config.protectedBranches] : [];
    this.allowedBranchPrefixes =
      Array.isArray(config.allowedBranchPrefixes) && config.allowedBranchPrefixes.length > 0
        ? [...config.allowedBranchPrefixes]
        : null;
    this.allowedPaths =
      Array.isArray(config.allowedPaths) && config.allowedPaths.length > 0
        ? [...config.allowedPaths]
        : null;
    this.confirmNativeModelBeforeWrite = config.confirmNativeModelBeforeWrite !== false;
    this.claudeAdapterFactory = typeof config.claudeAdapterFactory === 'function' ? config.claudeAdapterFactory : null;
    this.codexAdapterFactory = typeof config.codexAdapterFactory === 'function' ? config.codexAdapterFactory : null;
    this.defaultModel = config.model ?? null;
    this.defaultEffort = config.effort ?? null;
    this.defaultTimeoutMs = Number.isInteger(config.timeoutMs) && config.timeoutMs > 0
      ? config.timeoutMs
      : DEFAULT_TIMEOUT_MS;
    this.defaultMaxAttempts = Number.isInteger(config.maxAttempts) && config.maxAttempts > 0
      ? config.maxAttempts
      : null;
    this.pollIntervalMs = Number.isInteger(config.pollIntervalMs) && config.pollIntervalMs >= 10
      ? config.pollIntervalMs
      : DEFAULT_POLL_INTERVAL_MS;
    this.httpTimeoutMs = Number.isInteger(config.httpTimeoutMs) && config.httpTimeoutMs > 0
      ? config.httpTimeoutMs
      : DEFAULT_HTTP_TIMEOUT_MS;
    this.capabilities = Array.isArray(config.capabilities)
      ? [...config.capabilities]
      : [this.executor, 'git-delivery', 'caller-tests', 'bundle-exchange'];
    this.version = config.version ?? '0.3.0-proto';
    this.mockFaultOverride = config.mockFault ?? process.env.FLEET_MOCK_FAULT ?? null;
    this.claudeCommandPath = config.claudeCommandPath;
    this.codexPath = config.codexPath;
    if (this.executor === 'opencode') {
      this.opencodeCommandPath = resolveOpenCodeWorkerConfig(config, config.configDir).resolvedExecutable;
    }
    this.cleanupWorktreeOnSuccess = Boolean(config.cleanupWorktreeOnSuccess);
    this.onLog = typeof config.onLog === 'function' ? config.onLog : () => {};

    if (!this.workerId) throw new TypeError('workerId 必填');
    if (!this.nodeId) throw new TypeError('nodeId 必填');
    if (!this.projectId) throw new TypeError('projectId 必填');
    if (!this.coordinatorUrl) throw new TypeError('coordinatorUrl 必填');
    if (!this.token) throw new TypeError('token 必填');

    this.reposDir = path.join(this.runDir, 'repos');
    this.worktreesDir = path.join(this.runDir, 'worktrees');
    this.cacheDir = path.join(this.runDir, 'cache');
    this.bundlesDir = path.join(this.runDir, 'bundles');
    this.emptyGitConfigPath = path.join(this.cacheDir, 'empty.gitconfig');
    this.journalPath = path.join(this.runDir, 'worker-journal.json');
    this.evidencePath = path.join(this.runDir, 'worker-evidence.jsonl');

    fs.mkdirSync(this.reposDir, { recursive: true });
    fs.mkdirSync(this.worktreesDir, { recursive: true });
    fs.mkdirSync(this.cacheDir, { recursive: true });
    fs.mkdirSync(this.bundlesDir, { recursive: true });
    if (!fs.existsSync(this.emptyGitConfigPath)) {
      fs.writeFileSync(this.emptyGitConfigPath, '', 'utf8');
    }

    this.gitEnv = buildCleanGitEnv(this.emptyGitConfigPath);
    this.toolEnv = buildCleanToolEnv();
    this.journal = this.loadJournal();
    this.currentChildPid = null;
    this.currentAbortController = null;
    this.localShutdownRequested = false;
    this.pollTimer = null;
    this.pollResolve = null;
    this.stopped = false;
  }

  loadJournal() {
    if (!fs.existsSync(this.journalPath)) {
      return {
        workerId: this.workerId,
        nodeId: this.nodeId,
        activeAttempt: null,
        pendingDelivery: null,
        pendingReconcile: null,
        attemptCountsByTask: {},
        completedAttempts: [],
        frozenAttempts: [],
        updatedAt: new Date().toISOString(),
      };
    }
    const parsed = JSON.parse(fs.readFileSync(this.journalPath, 'utf8'));
    return {
      workerId: this.workerId,
      nodeId: this.nodeId,
      activeAttempt: parsed.activeAttempt ?? null,
      pendingDelivery: parsed.pendingDelivery ?? null,
      pendingReconcile: parsed.pendingReconcile ?? null,
      attemptCountsByTask: parsed.attemptCountsByTask && typeof parsed.attemptCountsByTask === 'object'
        ? parsed.attemptCountsByTask
        : {},
      completedAttempts: Array.isArray(parsed.completedAttempts) ? parsed.completedAttempts : [],
      frozenAttempts: Array.isArray(parsed.frozenAttempts) ? parsed.frozenAttempts : [],
      updatedAt: parsed.updatedAt ?? new Date().toISOString(),
    };
  }

  saveJournal() {
    this.journal.updatedAt = new Date().toISOString();
    atomicWriteJson(this.journalPath, this.journal);
  }

  appendEvidence(entry) {
    appendJsonLine(this.evidencePath, {
      ts: new Date().toISOString(),
      workerId: this.workerId,
      nodeId: this.nodeId,
      ...entry,
    });
  }

  async apiRequest(method, apiPath, body = undefined) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.httpTimeoutMs);
    timer.unref?.();
    try {
      const res = await fetch(`${this.coordinatorUrl}${apiPath}`, {
        method,
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${this.token}`,
          ...(body !== undefined ? { 'Content-Type': 'application/json; charset=utf-8' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
      const text = await res.text();
      let data = {};
      if (text) {
        try {
          data = JSON.parse(text);
        } catch {
          data = { rawText: text };
        }
      }
      return { status: res.status, ok: res.ok, data };
    } catch (err) {
      const code = err?.name === 'AbortError' ? 'ERR_COORDINATOR_TIMEOUT' : 'ERR_COORDINATOR_UNREACHABLE';
      throw createWorkerError(code, `协调器请求失败 (${method} ${apiPath}): ${err.message}`);
    } finally {
      clearTimeout(timer);
    }
  }

  async sendHeartbeat(status = 'online') {
    return this.apiRequest('POST', '/v1/worker/heartbeat', {
      nodeId: this.nodeId,
      workerId: this.workerId,
      platform: process.platform,
      status,
      capabilities: this.capabilities,
      projects: [this.projectId],
      version: this.version,
    });
  }

  async recoverPendingState() {
    // 0. 优先重放尚未确认回执的 pendingReconcile（远程取消核实停写后回报丢失时）
    if (this.journal.pendingReconcile) {
      const pendingRec = this.journal.pendingReconcile;
      try {
        const res = await this.apiRequest(
          'POST',
          `/v1/worker/attempts/${encodeURIComponent(pendingRec.attemptId)}/reconcile`,
          pendingRec.payload,
        );
        if (res.ok) {
          this.onLog({
            event: 'worker.pending_reconcile_replayed',
            attemptId: pendingRec.attemptId,
            frozen: Boolean(res.data?.frozen),
            replay: Boolean(res.data?.idempotentReplay),
            resolvedState: res.data?.resolvedState ?? null,
          });
          if (!res.data?.frozen) {
            this.journal.pendingReconcile = null;
            this.journal.activeAttempt = null;
            this.saveJournal();
            return {
              recovered: 'pending_reconcile_replayed',
              attemptId: pendingRec.attemptId,
              replay: Boolean(res.data?.idempotentReplay),
              resolvedState: res.data?.resolvedState ?? null,
            };
          }
          return {
            recovered: 'pending_reconcile_frozen',
            attemptId: pendingRec.attemptId,
            frozen: true,
          };
        }
        if (res.status === 403 && res.data?.error?.code === 'ERR_TOKEN_REVOKED') {
          return { recovered: 'pending_reconcile_revoked', attemptId: pendingRec.attemptId, status: 403 };
        }
        if (res.status === 409 || res.status === 404) {
          this.journal.pendingReconcile = null;
          this.journal.activeAttempt = null;
          this.saveJournal();
          return { recovered: 'pending_reconcile_rejected', attemptId: pendingRec.attemptId, status: res.status };
        }
        return { recovered: 'pending_reconcile_deferred', attemptId: pendingRec.attemptId, status: res.status };
      } catch (err) {
        return { recovered: 'pending_reconcile_unreachable', attemptId: pendingRec.attemptId, error: err.code };
      }
    }

    // 1. 优先重试尚未确认回执的 pendingDelivery（绝不重复启动执行器）
    if (this.journal.pendingDelivery) {
      const pending = this.journal.pendingDelivery;
      try {
        const res = await this.apiRequest(
          'POST',
          `/v1/worker/attempts/${encodeURIComponent(pending.attemptId)}/deliver`,
          pending.payload,
        );
        if (res.ok) {
          this.onLog({ event: 'worker.pending_delivery_replayed', attemptId: pending.attemptId, replay: Boolean(res.data?.idempotentReplay) });
          this.journal.completedAttempts.push({
            attemptId: pending.attemptId,
            taskId: pending.taskId,
            commitSha: pending.payload.commitSha,
            bundleId: pending.payload.bundleId ?? null,
            replayed: Boolean(res.data?.idempotentReplay),
            completedAt: new Date().toISOString(),
          });
          this.journal.pendingDelivery = null;
          this.journal.activeAttempt = null;
          this.saveJournal();
          return { recovered: 'pending_delivery_replayed', attemptId: pending.attemptId, replay: Boolean(res.data?.idempotentReplay) };
        }
        if (res.status === 409 || res.status === 404) {
          this.onLog({ event: 'worker.pending_delivery_rejected', attemptId: pending.attemptId, status: res.status, code: res.data?.error?.code });
          this.journal.pendingDelivery = null;
          this.journal.activeAttempt = null;
          this.saveJournal();
          return { recovered: 'pending_delivery_rejected', attemptId: pending.attemptId, status: res.status, code: res.data?.error?.code };
        }
        return { recovered: 'pending_delivery_deferred', attemptId: pending.attemptId, status: res.status };
      } catch (err) {
        return { recovered: 'pending_delivery_unreachable', attemptId: pending.attemptId, error: err.code };
      }
    }

    // 2. 检查是否存在未完成执行记录（例如启动后/交付前崩溃）-> 强制上报对账冻结
    if (this.journal.activeAttempt) {
      const active = this.journal.activeAttempt;
      const alive = active.pid ? isProcessAlive(active.pid) : false;
      const worktreeExists = active.worktreeDir ? fs.existsSync(active.worktreeDir) : false;
      let currentCommit = null;
      let worktreeClean = null;
      if (worktreeExists) {
        const revRes = runGitCommand(active.worktreeDir, ['rev-parse', '--verify', 'HEAD'], this.gitEnv);
        if (revRes.status === 0) currentCommit = revRes.stdout.trim().toLowerCase();
        const stRes = runGitCommand(active.worktreeDir, ['status', '--porcelain=v1'], this.gitEnv);
        if (stRes.status === 0) worktreeClean = stRes.stdout.trim() === '';
      }
      try {
        const recRes = await this.apiRequest(
          'POST',
          `/v1/worker/attempts/${encodeURIComponent(active.attemptId)}/reconcile`,
          {
            workerId: this.workerId,
            stopConfirmed: false,
            processAlive: alive,
            currentCommit,
            worktreeClean,
            evidence: {
              source: 'worker_journal_recovery',
              operationId: active.operationId,
              journalPhase: active.phase,
              recordedPid: active.pid ?? null,
              processAlive: alive,
              worktreeExists,
              worktreeClean,
              currentCommit,
            },
            note: 'Worker restarted with incomplete activeAttempt journal; freezing in needs_reconciliation without re-running executor',
          },
        );
        this.onLog({
          event: 'worker.reconcile_reported',
          attemptId: active.attemptId,
          status: recRes.status,
          frozen: Boolean(recRes.data?.frozen),
        });
        if (recRes.ok || recRes.status === 409) {
          this.journal.activeAttempt = null;
          this.saveJournal();
        }
        return {
          recovered: 'reconciled_frozen',
          attemptId: active.attemptId,
          frozen: Boolean(recRes.data?.frozen),
          status: recRes.status,
        };
      } catch (err) {
        return { recovered: 'reconcile_unreachable', attemptId: active.attemptId, error: err.code };
      }
    }

    return { recovered: 'none' };
  }

  ensureLocalRepo(repoId) {
    if (!isSafeRelativeRepoId(repoId)) {
      throw createWorkerError('ERR_INVALID_REPO_ID', `非法的 repoId: ${String(repoId)}`);
    }
    const mapped = this.projectMappings[repoId];
    if (!mapped) {
      throw createWorkerError('ERR_UNKNOWN_REPO_ID', `本机未配置 repoId 映射: ${repoId}`);
    }
    const originPath = typeof mapped === 'string' ? mapped : mapped.originPath ?? mapped.repoPath;
    if (typeof originPath !== 'string' || !originPath.trim()) {
      throw createWorkerError('ERR_INVALID_REPO_MAPPING', `repoId 映射缺少 originPath: ${repoId}`);
    }
    const resolvedOrigin = path.resolve(originPath);
    if (!fs.existsSync(resolvedOrigin)) {
      throw createWorkerError('ERR_ORIGIN_NOT_FOUND', `基准源路径不存在: ${resolvedOrigin}`);
    }

    const localRepoDir = path.join(this.reposDir, safeRepoDirName(repoId));
    if (!fs.existsSync(path.join(localRepoDir, '.git'))) {
      initRepoFromOrigin({
        originBundleOrBarePath: resolvedOrigin,
        repoDir: localRepoDir,
        gitEnv: this.gitEnv,
      });
    } else {
      // 独立从配置的基准源刷新引用（不修改源仓）
      runGitCommand(localRepoDir, ['fetch', '--quiet', '--no-tags', resolvedOrigin, '+refs/heads/*:refs/remotes/origin/*'], this.gitEnv);
    }
    return localRepoDir;
  }

  async reportProgress(attemptId, leaseToken, patch) {
    return this.apiRequest('POST', `/v1/worker/attempts/${encodeURIComponent(attemptId)}/progress`, {
      workerId: this.workerId,
      leaseToken,
      ...patch,
    });
  }

  async reportFail(attemptId, leaseToken, { code, message, exitCode = 1, timedOut = false, stopConfirmed = true, resourceUsage = null }) {
    return this.apiRequest('POST', `/v1/worker/attempts/${encodeURIComponent(attemptId)}/fail`, {
      workerId: this.workerId,
      leaseToken,
      stopConfirmed,
      exitCode,
      timedOut,
      error: { code, message },
      summary: message,
      resourceUsage,
    });
  }

  async downloadAndVerifyBundle(localRepoDir, bundleId, targetRef) {
    const res = await this.apiRequest('GET', `/v1/bundles/${encodeURIComponent(bundleId)}`);
    if (!res.ok) {
      throw createWorkerError(
        res.data?.error?.code ?? 'ERR_BUNDLE_DOWNLOAD_FAILED',
        `下载 bundle ${bundleId} 失败 (status=${res.status})`,
      );
    }
    const meta = res.data;
    if (!meta?.contentBase64 || !meta?.sha256 || !meta?.commitSha) {
      throw createWorkerError('ERR_BUNDLE_INVALID', `bundle ${bundleId} 响应缺少必要元数据`);
    }
    const buf = Buffer.from(meta.contentBase64, 'base64');
    const localBundlePath = path.join(this.bundlesDir, `${bundleId}.bundle`);
    fs.writeFileSync(localBundlePath, buf);

    const fetched = verifyAndFetchBundle({
      repoDir: localRepoDir,
      gitEnv: this.gitEnv,
      bundlePath: localBundlePath,
      expectedSha256: meta.sha256,
      expectedCommitSha: meta.commitSha,
      targetRef,
      ref: meta.ref,
    });
    return {
      ...fetched,
      bundleId,
      kind: meta.kind,
      baseCommit: meta.baseCommit ?? null,
    };
  }

  async uploadBundle({ taskId, attemptId, kind = 'impl', ref, commitSha, baseCommit, bundlePath, sha256 }) {
    const contentBase64 = fs.readFileSync(bundlePath).toString('base64');
    const res = await this.apiRequest('POST', '/v1/bundles', {
      projectId: this.projectId,
      taskId,
      attemptId,
      kind,
      ref,
      commitSha,
      baseCommit,
      sha256,
      contentBase64,
    });
    if (!res.ok) {
      throw createWorkerError(
        res.data?.error?.code ?? 'ERR_BUNDLE_UPLOAD_FAILED',
        `上传 bundle 失败 (status=${res.status}): ${res.data?.error?.message ?? ''}`,
      );
    }
    return res.data;
  }

  runCallerTests(worktreeDir, fixturesPath = null) {
    const args = ['tests/caller.test.mjs', '--json'];
    if (fixturesPath) {
      args.push('--fixtures', fixturesPath);
    }
    const res = spawnSync(process.execPath, args, {
      cwd: worktreeDir,
      env: this.toolEnv,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 30000,
    });
    let parsed = null;
    try {
      parsed = JSON.parse(res.stdout || '');
    } catch {
      parsed = null;
    }
    return {
      exitCode: res.status,
      parsed,
      stdout: (res.stdout || '').trim().slice(0, 2000),
      stderr: (res.stderr || '').trim().slice(0, 1000),
    };
  }

  runMarkerCheck(worktreeDir, { corruptMarker = false } = {}) {
    if (corruptMarker) {
      return { ok: false, reason: 'simulated_corrupt_marker', expected: null, actual: null };
    }
    const markerTool = path.join(worktreeDir, 'tools', 'read-marker.mjs');
    const markerFile = path.join(worktreeDir, '.fleet-marker.json');
    if (!fs.existsSync(markerTool)) {
      return { ok: false, reason: 'missing_marker_tool', markerTool };
    }
    if (!fs.existsSync(markerFile)) {
      return { ok: false, reason: 'missing_marker_file', markerFile };
    }
    let expected;
    try {
      const parsedFile = JSON.parse(fs.readFileSync(markerFile, 'utf8'));
      expected = parsedFile?.marker;
    } catch (err) {
      return { ok: false, reason: `invalid_marker_file: ${err.message}` };
    }
    if (typeof expected !== 'string' || !expected.trim()) {
      return { ok: false, reason: 'empty_expected_marker' };
    }
    const res = spawnSync(process.execPath, ['tools/read-marker.mjs'], {
      cwd: worktreeDir,
      env: this.toolEnv,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 10000,
    });
    if (res.status !== 0) {
      return { ok: false, reason: `marker_tool_exit_${res.status}`, stderr: (res.stderr || '').trim() };
    }
    try {
      const out = JSON.parse(res.stdout || '');
      const norm = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
      const rootMatch = typeof out?.repoRoot === 'string' && norm(out.repoRoot) === norm(worktreeDir);
      const markerMatch = out?.marker === expected;
      if (!markerMatch || !rootMatch) {
        return {
          ok: false,
          reason: !markerMatch ? 'marker_value_mismatch' : 'marker_repo_root_mismatch',
          markerMatch,
          rootMatch,
        };
      }
      return { ok: true, marker: expected, repoRoot: out.repoRoot };
    } catch (err) {
      return { ok: false, reason: `invalid_marker_tool_output: ${err.message}` };
    }
  }

  captureWorktreeSnapshot(worktreeDir, expectedFiles) {
    const stRes = runGitCommand(worktreeDir, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], this.gitEnv);
    if (stRes.status !== 0) {
      throw createWorkerError('ERR_GIT_STATUS_FAILED', `读取工作树快照失败: ${stRes.stderr.trim()}`);
    }
    const entries = parsePorcelainZ(stRes.stdout);
    const fileSet = new Set([
      ...expectedFiles.map(normalizeRelFile),
      ...entries.map((e) => normalizeRelFile(e.path)),
      'fixtures/cases.json',
      'tests/caller.test.mjs',
      '.fleet-marker.json',
    ]);
    const hashes = {};
    for (const rel of [...fileSet].sort()) {
      const abs = path.resolve(worktreeDir, ...rel.split('/'));
      hashes[rel] = sha256FileIfExists(abs);
    }
    const fingerprint = crypto
      .createHash('sha256')
      .update(JSON.stringify({ status: stRes.stdout, hashes }))
      .digest('hex');
    return { status: stRes.stdout, entries, hashes, fingerprint };
  }

  startAttemptControlWatcher({ task, attempt, abortController, onRemoteCancel, onTokenRevoked }) {
    let active = true;
    let timer = null;
    const intervalMs = Math.max(60, Math.min(this.pollIntervalMs, 200));

    const pollOnce = async () => {
      if (!active || abortController.signal.aborted) return;
      try {
        const res = await this.apiRequest(
          'GET',
          `/v1/worker/attempts/${encodeURIComponent(attempt.attemptId)}/control`,
        );
        if (!active) return;
        if (res.status === 403 && res.data?.error?.code === 'ERR_TOKEN_REVOKED') {
          active = false;
          onTokenRevoked();
          return;
        }
        if (res.ok && res.data?.shouldStop === true) {
          active = false;
          onRemoteCancel(res.data.cancelReason ?? 'remote_cancel');
          return;
        }
      } catch {
        // 协调器暂时不可达：不贸然中止正在运行的合法执行，下个周期继续轮询
      }
      if (active && !abortController.signal.aborted) {
        timer = setTimeout(pollOnce, intervalMs);
        timer.unref?.();
      }
    };

    timer = setTimeout(pollOnce, intervalMs);
    timer.unref?.();
    return () => {
      active = false;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    };
  }

  validateWorktreeScope(worktreeDir, expectedFiles) {
    const stRes = runGitCommand(worktreeDir, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], this.gitEnv);
    if (stRes.status !== 0) {
      throw createWorkerError('ERR_GIT_STATUS_FAILED', `读取工作树状态失败: ${stRes.stderr.trim()}`);
    }
    const allowedSet = new Set(expectedFiles.map((f) => f.replace(/\\/g, '/')));
    const changed = parsePorcelainZ(stRes.stdout);
    const unexpected = changed.filter((item) => !allowedSet.has(item.path));
    if (unexpected.length > 0) {
      throw createWorkerError(
        'ERR_SCOPE_VIOLATION',
        `执行修改了约定范围外的文件: ${unexpected.map((u) => u.path).join(', ')}`,
        { expectedFiles, unexpected },
      );
    }
    return changed;
  }

  async runMockExecutor({ task, attempt, worktreeDir, casesList, mockFault, signal }) {
    if (mockFault === 'crash_before_deliver') {
      fs.writeFileSync(path.join(worktreeDir, 'src', 'pagination.mjs'), generateMockPaginationCode(), 'utf8');
      this.journal.activeAttempt.phase = 'executing';
      this.journal.activeAttempt.pid = process.pid;
      this.saveJournal();
      this.appendEvidence({
        operationId: attempt.operationId,
        taskId: task.taskId,
        attemptId: attempt.attemptId,
        executor: 'mock',
        pid: process.pid,
        model: task.model ?? this.defaultModel ?? 'mock-deterministic',
        phase: 'executor_started',
        mockFault,
      });
      // 模拟真实崩溃（非零退出且未清理 activeAttempt journal）
      process.exit(137);
    }

    if (
      mockFault === 'stall_for_cancel' ||
      mockFault === 'insufficient_stop_evidence' ||
      mockFault === 'drop_reconcile_receipt_once'
    ) {
      const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], {
        cwd: worktreeDir,
        windowsHide: true,
        stdio: 'ignore',
      });
      this.currentChildPid = sleeper.pid;
      this.journal.activeAttempt.pid = sleeper.pid;
      this.journal.activeAttempt.phase = 'executing';
      this.saveJournal();
      this.appendEvidence({
        operationId: attempt.operationId,
        taskId: task.taskId,
        attemptId: attempt.attemptId,
        executor: 'mock',
        pid: sleeper.pid,
        model: task.model ?? this.defaultModel ?? 'mock-deterministic',
        phase: 'executor_started',
        mockFault,
      });
      await this.reportProgress(attempt.attemptId, attempt.leaseToken, {
        phase: 'executing',
        pid: sleeper.pid,
        vendor: 'mock',
        model: task.model ?? 'mock-deterministic',
      }).catch(() => {});

      const exitInfo = await new Promise((resolve) => {
        const onAbort = () => {
          killProcessTreeSync(sleeper.pid);
        };
        if (signal?.aborted) {
          onAbort();
        } else {
          signal?.addEventListener('abort', onAbort, { once: true });
        }
        sleeper.once('close', (code, sig) => {
          signal?.removeEventListener('abort', onAbort);
          resolve({ code, sig });
        });
      });
      this.currentChildPid = null;
      const aliveAfter = isProcessAlive(sleeper.pid);
      return {
        exitCode: exitInfo.code ?? 1,
        aborted: Boolean(signal?.aborted),
        pid: sleeper.pid,
        exitVerified: !aliveAfter && mockFault !== 'insufficient_stop_evidence',
        model: task.model ?? 'mock-deterministic',
        effort: null,
        sessionId: `mock-${attempt.attemptId}`,
        resourceUsage: { wallClockMs: 0, pid: sleeper.pid },
      };
    }

    const t0 = Date.now();
    if (mockFault === 'unconfirmed_model' || mockFault === 'wrong_model') {
      // 在发出任何写入前拦截，工作区保持零改动
      this.appendEvidence({
        operationId: attempt.operationId,
        taskId: task.taskId,
        attemptId: attempt.attemptId,
        executor: 'mock',
        pid: process.pid,
        model: mockFault === 'wrong_model' ? 'wrong-model-999' : null,
        phase: 'model_unconfirmed_before_write',
        mockFault,
      });
      return {
        exitCode: 1,
        aborted: false,
        pid: process.pid,
        model: mockFault === 'wrong_model' ? 'wrong-model-999' : null,
        effort: null,
        sessionId: `mock-${attempt.attemptId}`,
        error: {
          code: mockFault === 'wrong_model' ? 'ERR_MODEL_MISMATCH' : 'ERR_MODEL_UNCONFIRMED',
          message:
            mockFault === 'wrong_model'
              ? '模型确认失败: actual=wrong-model-999，已中止且未写入'
              : '未能确认要求的模型，已中止且未写入',
        },
        resourceUsage: { wallClockMs: Date.now() - t0 },
      };
    }

    this.appendEvidence({
      operationId: attempt.operationId,
      taskId: task.taskId,
      attemptId: attempt.attemptId,
      executor: 'mock',
      pid: process.pid,
      model: task.model ?? this.defaultModel ?? 'mock-deterministic',
      phase: 'executor_started',
      ...(mockFault ? { mockFault } : {}),
    });

    if (mockFault === 'exit_nonzero') {
      return {
        exitCode: 42,
        aborted: false,
        pid: process.pid,
        model: task.model ?? 'mock-deterministic',
        effort: null,
        sessionId: `mock-${attempt.attemptId}`,
        error: { code: 'ERR_MOCK_EXIT_NONZERO', message: 'simulated nonzero exit' },
        resourceUsage: { wallClockMs: Date.now() - t0 },
      };
    }

    const policy = inferPolicyFromCasesOrObjective(casesList, task.objective);
    const paginationPath = path.join(worktreeDir, 'src', 'pagination.mjs');
    fs.mkdirSync(path.dirname(paginationPath), { recursive: true });
    fs.writeFileSync(paginationPath, generateMockPaginationCode(policy), 'utf8');

    if (mockFault === 'extra_file') {
      fs.writeFileSync(path.join(worktreeDir, 'unexpected.txt'), 'out-of-scope write\n', 'utf8');
    }

    return {
      exitCode: 0,
      aborted: false,
      pid: process.pid,
      model: task.model ?? this.defaultModel ?? 'mock-deterministic',
      effort: null,
      sessionId: `mock-${attempt.attemptId}`,
      policyApplied: policy,
      resourceUsage: { wallClockMs: Date.now() - t0 },
    };
  }

  async runClaudeExecutor({ task, attempt, worktreeDir, expectedFiles, casesFilePath, effectiveTimeoutMs, signal }) {
    let adapter;
    if (this.claudeAdapterFactory) {
      adapter = await this.claudeAdapterFactory({
        commandPath: this.claudeCommandPath,
        env: this.toolEnv,
        defaultTimeoutMs: effectiveTimeoutMs,
      });
    } else {
      const { ClaudeAdapter } = await import('./claude-adapter.mjs');
      adapter = new ClaudeAdapter({
        commandPath: this.claudeCommandPath,
        env: this.toolEnv,
        defaultTimeoutMs: effectiveTimeoutMs,
      });
    }
    const allowedTools = [
      'Read',
      'Glob',
      'Grep',
      ...expectedFiles.flatMap((f) => [`Edit(${f})`, `Write(${f})`]),
      'Bash(node tests/caller.test.mjs*)',
      'Bash(node tools/read-marker.mjs*)',
    ];
    const requestedModel = task.model ?? this.defaultModel ?? undefined;
    const requestedEffort = this.defaultEffort ?? undefined;

    // 原生模型写入前确认：若显式要求模型，先以只读 plan 且禁用全部写入工具确认实际模型，未确认前绝不发写入指令
    if (requestedModel && this.confirmNativeModelBeforeWrite) {
      const probeAbort = new AbortController();
      const forwardAbort = () => probeAbort.abort();
      signal?.addEventListener('abort', forwardAbort, { once: true });
      let probedModel = null;
      try {
        const probeRes = await adapter.runPrint({
          repoDir: worktreeDir,
          prompt: 'Read-only model verification probe. Reply OK only. Do not modify any files.',
          model: requestedModel,
          effort: requestedEffort,
          permissionMode: 'plan',
          permissionPrompts: 'none',
          allowedTools: [],
          disallowedTools: ['Edit', 'Write', 'Bash', 'NotebookEdit', 'MultiEdit'],
          noSessionPersistence: true,
          timeoutMs: Math.min(effectiveTimeoutMs, 30000),
          signal: probeAbort.signal,
          onEvent: (evt) => {
            if (evt?.type === 'system' && evt?.subtype === 'init') {
              if (typeof evt?.raw?.model === 'string') {
                probedModel = evt.raw.model;
                probeAbort.abort();
              }
            }
          },
        });
        probedModel = probedModel ?? probeRes?.model ?? null;
      } finally {
        signal?.removeEventListener('abort', forwardAbort);
      }

      if (signal?.aborted) {
        return { exitCode: 130, aborted: true, exitVerified: true, model: probedModel, pid: null };
      }
      if (!probedModel || !normalizeModelMatches(requestedModel, probedModel)) {
        this.appendEvidence({
          operationId: attempt.operationId,
          taskId: task.taskId,
          attemptId: attempt.attemptId,
          executor: 'claude',
          pid: process.pid,
          requestedModel,
          detectedModel: probedModel,
          phase: 'model_unconfirmed_before_write',
        });
        return {
          exitCode: 1,
          aborted: false,
          pid: null,
          model: probedModel,
          effort: requestedEffort ?? null,
          sessionId: null,
          error: {
            code: 'ERR_MODEL_UNCONFIRMED',
            message: `Claude 未能确认要求模型 (expected=${requestedModel}, actual=${String(probedModel)})，已中止且未发送写入指令`,
          },
        };
      }
    }

    this.appendEvidence({
      operationId: attempt.operationId,
      taskId: task.taskId,
      attemptId: attempt.attemptId,
      executor: 'claude',
      pid: process.pid,
      model: requestedModel ?? null,
      phase: 'executor_started',
    });

    const fixtureHint = casesFilePath
      ? `\n\n请参考额外测试用例文件 ${casesFilePath} 的预期行为修订实现。`
      : '';
    const prompt = `${task.objective}${fixtureHint}\n\n严格约束：\n- 仅允许修改 ${expectedFiles.join(', ')}。\n- 不要运行 git commit 或 git push，提交由 Worker 统一完成。\n- 不要决定未约定的输入行为。`;

    const writeAbort = new AbortController();
    const forwardWriteAbort = () => writeAbort.abort();
    signal?.addEventListener('abort', forwardWriteAbort, { once: true });
    let modelMismatchDuringRun = null;

    let res;
    try {
      res = await adapter.runPrint({
        repoDir: worktreeDir,
        prompt,
        model: requestedModel,
        effort: requestedEffort,
        permissionMode: 'acceptEdits',
        permissionPrompts: 'none',
        allowedTools,
        timeoutMs: effectiveTimeoutMs,
        signal: writeAbort.signal,
        onEvent: (evt) => {
          if (evt?.pid) {
            this.currentChildPid = evt.pid;
          }
          if (requestedModel) {
            const seenModel =
              (evt?.type === 'system' && evt?.subtype === 'init' && typeof evt?.raw?.model === 'string' && evt.raw.model) ||
              (evt?.type === 'assistant' && typeof evt?.raw?.message?.model === 'string' && evt.raw.message.model) ||
              null;
            if (seenModel && !normalizeModelMatches(requestedModel, seenModel)) {
              modelMismatchDuringRun = seenModel;
              writeAbort.abort();
            }
          }
        },
      });
    } finally {
      signal?.removeEventListener('abort', forwardWriteAbort);
      this.currentChildPid = null;
    }

    if (modelMismatchDuringRun) {
      return {
        exitCode: 1,
        aborted: false,
        pid: res.pid,
        model: modelMismatchDuringRun,
        effort: res.effort,
        sessionId: res.sessionId,
        error: {
          code: 'ERR_MODEL_UNCONFIRMED',
          message: `Claude 运行期模型不匹配 (expected=${requestedModel}, actual=${modelMismatchDuringRun})，已中止执行`,
        },
        resourceUsage: {
          wallClockMs: res.durationMs,
          peakRssBytes: res.peakRssBytes,
          tokenUsage: res.tokenUsage,
          totalCostUsd: res.totalCostUsd,
          permissionDenialsCount: res.permissionDenials?.length ?? 0,
        },
      };
    }

    return {
      exitCode: res.exitCode ?? (res.isError ? 1 : 0),
      aborted: Boolean(signal?.aborted || res.aborted),
      timedOut: res.timedOut,
      exitVerified: !res.aliveAfterExit,
      pid: res.pid,
      model: res.model,
      effort: res.effort,
      sessionId: res.sessionId,
      resourceUsage: {
        wallClockMs: res.durationMs,
        peakRssBytes: res.peakRssBytes,
        tokenUsage: res.tokenUsage,
        totalCostUsd: res.totalCostUsd,
        permissionDenialsCount: res.permissionDenials?.length ?? 0,
      },
      stderr: res.stderr,
    };
  }

  async runCodexExecutor({ task, attempt, worktreeDir, expectedFiles, casesFilePath, effectiveTimeoutMs, signal }) {
    let adapter;
    if (this.codexAdapterFactory) {
      adapter = await this.codexAdapterFactory({
        codexPath: this.codexPath,
        defaultEnv: this.toolEnv,
      });
    } else {
      const { CodexAdapter } = await import('./codex-adapter.mjs');
      adapter = new CodexAdapter({
        codexPath: this.codexPath,
        defaultEnv: this.toolEnv,
      });
    }
    const allowedSet = new Set(expectedFiles.map((f) => f.replace(/\\/g, '/')));
    const requestedModel = task.model ?? this.defaultModel ?? undefined;
    const requestedEffort = this.defaultEffort ?? undefined;

    const appServer = await adapter.startAppServer({
      repoDir: worktreeDir,
      env: this.toolEnv,
      onApprovalRequest: async ({ method, params }) => {
        if (method === 'item/fileChange/requestApproval') {
          const changes = params?.changes ?? [];
          const ok = changes.length === 0 || changes.every((c) => {
            const p = String(c?.path ?? '').replace(/\\/g, '/');
            return allowedSet.has(p) || [...allowedSet].some((af) => p.endsWith(`/${af}`));
          });
          return { decision: ok ? 'accept' : 'decline' };
        }
        if (method === 'item/commandExecution/requestApproval') {
          const cmd = String(params?.command ?? '');
          if (/^node\s+(tests\/caller\.test\.mjs|tools\/read-marker\.mjs)/i.test(cmd.trim())) {
            return { decision: 'accept' };
          }
          return { decision: 'decline' };
        }
        return { decision: 'decline' };
      },
    });

    this.currentChildPid = appServer.pid ?? null;

    const t0 = Date.now();
    try {
      const threadRes = await appServer.threadStart({
        cwd: worktreeDir,
        sandbox: 'workspace-write',
        approvalPolicy: 'untrusted',
        approvalsReviewer: 'user',
        ...(requestedModel ? { model: requestedModel } : {}),
      });
      const threadId = threadRes?.thread?.id ?? null;
      const detectedModel = threadRes?.model ?? threadRes?.thread?.model ?? null;

      // 原生模型写入前确认：threadStart 未能确认要求的原生模型时，绝不调用 turnStart 发送写入指令
      if (requestedModel && (!detectedModel || !normalizeModelMatches(requestedModel, detectedModel))) {
        this.appendEvidence({
          operationId: attempt.operationId,
          taskId: task.taskId,
          attemptId: attempt.attemptId,
          executor: 'codex',
          pid: appServer.pid ?? process.pid,
          requestedModel,
          detectedModel,
          phase: 'model_unconfirmed_before_write',
        });
        return {
          exitCode: 1,
          aborted: false,
          pid: appServer.pid,
          model: detectedModel,
          effort: requestedEffort ?? null,
          sessionId: threadId,
          error: {
            code: 'ERR_MODEL_UNCONFIRMED',
            message: `Codex 未能确认要求模型 (expected=${requestedModel}, actual=${String(detectedModel)})，已中止且未发送写入指令`,
          },
          resourceUsage: { wallClockMs: Date.now() - t0 },
        };
      }

      this.appendEvidence({
        operationId: attempt.operationId,
        taskId: task.taskId,
        attemptId: attempt.attemptId,
        executor: 'codex',
        pid: appServer.pid ?? process.pid,
        model: detectedModel ?? requestedModel ?? null,
        phase: 'executor_started',
      });

      const fixtureHint = casesFilePath ? `\n额外测试用例文件: ${casesFilePath}` : '';
      const prompt = `${task.objective}${fixtureHint}\n\n严格约束：仅允许修改 ${expectedFiles.join(', ')}；不要执行 git commit。`;

      if (signal?.aborted) {
        return { exitCode: 130, aborted: true, exitVerified: true, model: detectedModel, sessionId: threadId, pid: appServer.pid };
      }
      const turnStartRes = await appServer.turnStart({
        threadId,
        prompt,
        ...(requestedEffort ? { effort: requestedEffort } : {}),
      });
      const turnId = turnStartRes?.turn?.id ?? null;
      const onAbort = () => {
        if (threadId && turnId) {
          appServer.turnInterrupt({ threadId, turnId }).catch(() => {});
        }
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        const done = turnId
          ? await appServer.waitForTurnDone(turnId, effectiveTimeoutMs)
          : null;
        const turnStatus = done?.turn?.status ?? null;
        const aborted = Boolean(signal?.aborted || turnStatus === 'interrupted');
        const failed = turnStatus === 'failed';
        return {
          exitCode: aborted ? 130 : failed ? 1 : 0,
          aborted,
          exitVerified: true,
          pid: appServer.pid,
          model: detectedModel,
          effort: requestedEffort ?? null,
          sessionId: threadId,
          error: failed ? { code: 'ERR_CODEX_TURN_FAILED', message: done?.turn?.error?.message ?? 'Codex turn failed' } : undefined,
          resourceUsage: { wallClockMs: Date.now() - t0 },
        };
      } finally {
        signal?.removeEventListener('abort', onAbort);
      }
    } finally {
      this.currentChildPid = null;
      await appServer.close().catch(() => {});
    }
  }

  async runOpenCodeExecutor({ task, attempt, worktreeDir, casesList, model, effectiveTimeoutMs, signal }) {
    const prompt = [
      task.objective,
      '请先用 read 读取 src/pagination.mjs，再用 edit 直接修改此文件。只允许这两个工具和这一个文件。',
      '实现导出的 parseLimit(query)，缺省值为 20，合法范围为 1 到 100 的整数。invalid 表示抛出 code 为 ERR_INVALID_LIMIT 的异常。',
      '遵守以下当前契约用例。不要执行 Bash、测试或 Git 命令，测试和提交由 Worker 负责。',
      JSON.stringify(casesList),
    ].join('\n');
    let confirmedSessionId = null;
    try {
      const adapter = new OpenCodeAdapter({
        commandPath: this.opencodeCommandPath,
        env: this.toolEnv,
        defaultTimeoutMs: effectiveTimeoutMs,
      });
      if (adapter.resolvedExecutable !== this.opencodeCommandPath) {
        throw createWorkerError('ERR_OPENCODE_UNAVAILABLE', 'OpenCode 入口已变化');
      }
      const result = await adapter.runManaged({
        repoDir: worktreeDir,
        prompt,
        model,
        effort: this.defaultEffort,
        signal,
        cacheDir: this.cacheDir,
        onSpawn: (pid) => {
          this.currentChildPid = pid;
          this.journal.activeAttempt.pid = pid;
          this.saveJournal();
        },
        onConfirmed: (session) => {
          if (confirmedSessionId || signal.aborted || !session.sessionId || !session.pid ||
              session.pid !== this.currentChildPid || session.model !== model ||
              (this.defaultEffort && session.effort !== this.defaultEffort)) {
            throw createWorkerError('ERR_MODEL_UNCONFIRMED', 'OpenCode 会话或模型确认失败');
          }
          this.appendEvidence({
            operationId: attempt.operationId,
            taskId: task.taskId,
            attemptId: attempt.attemptId,
            executor: 'opencode',
            pid: session.pid,
            model: session.model,
            effort: session.effort,
            sessionId: session.sessionId,
            phase: 'executor_started',
          });
          confirmedSessionId = session.sessionId;
        },
      });
      if (result.exitCode === 0 && (!confirmedSessionId || result.sessionId !== confirmedSessionId || result.model !== model ||
          (this.defaultEffort && result.effort !== this.defaultEffort))) {
        return { ...result, exitCode: 1, error: { code: 'ERR_MODEL_UNCONFIRMED', message: 'OpenCode 未返回一致的会话、模型和档位' } };
      }
      return result;
    } catch (err) {
      const pid = this.currentChildPid;
      if (isProcessAlive(pid)) killProcessTreeSync(pid);
      return {
        pid, exitCode: 1, aborted: signal.aborted, exitVerified: !isProcessAlive(pid),
        error: { code: err.code ?? 'ERR_OPENCODE_EXECUTOR', message: 'OpenCode 执行失败，未交付' },
      };
    } finally {
      this.currentChildPid = null;
    }
  }

  async executeClaimedAttempt(claimData) {
    const { task, attempt, leaseToken } = claimData;
    const rawExpectedFiles = Array.isArray(task.expectedFiles) && task.expectedFiles.length > 0
      ? task.expectedFiles
      : [...DEFAULT_EXPECTED_FILES];
    const requestedModel = task.model ?? this.defaultModel ?? null;
    const branchName = task.branch || `codex/${task.taskId}-${attempt.attemptId}`;
    const worktreeDir = path.join(this.worktreesDir, `${attempt.attemptId}-${crypto.randomBytes(3).toString('hex')}`);
    const mockFault = task.mockFault ?? this.mockFaultOverride ?? null;

    // 1. 本地接单前校验（严禁任务扩大本机执行器、模型、时限、尝试次数、允许路径、保护/允许分支范围；拒绝零启动、无交付）

    // 1.1 执行器 / vendor 与已知别名核对（未知执行器不得回落 mock）
    if (task.vendor !== null && task.vendor !== undefined && String(task.vendor).trim() !== '') {
      const requestedVendor = normalizeExecutorVendor(task.vendor);
      if (!requestedVendor) {
        await this.reportFail(attempt.attemptId, leaseToken, {
          code: 'ERR_UNSUPPORTED_EXECUTOR',
          message: `未知或不支持的任务执行器 vendor: ${String(task.vendor)}（禁止回落 mock）`,
        });
        return { ok: false, attemptId: attempt.attemptId, errorCode: 'ERR_UNSUPPORTED_EXECUTOR' };
      }
      if (requestedVendor !== this.executor) {
        await this.reportFail(attempt.attemptId, leaseToken, {
          code: 'ERR_EXECUTOR_MISMATCH',
          message: `任务要求执行器 ${String(task.vendor)} (规范化: ${requestedVendor}) 与本机 Worker 执行器 (${this.executor}) 不匹配`,
        });
        return { ok: false, attemptId: attempt.attemptId, errorCode: 'ERR_EXECUTOR_MISMATCH' };
      }
    }

    // 1.2 时限校验（任务不得扩大节点默认时限）
    if (task.timeoutMs !== null && task.timeoutMs !== undefined) {
      if (!Number.isInteger(task.timeoutMs) || task.timeoutMs <= 0) {
        await this.reportFail(attempt.attemptId, leaseToken, {
          code: 'ERR_INVALID_TIMEOUT',
          message: `非法任务时限 timeoutMs: ${String(task.timeoutMs)}`,
        });
        return { ok: false, attemptId: attempt.attemptId, errorCode: 'ERR_INVALID_TIMEOUT' };
      }
      if (task.timeoutMs > this.defaultTimeoutMs) {
        await this.reportFail(attempt.attemptId, leaseToken, {
          code: 'ERR_TIMEOUT_EXCEEDS_NODE_LIMIT',
          message: `任务时限 (${task.timeoutMs}ms) 超出本机节点上限 (${this.defaultTimeoutMs}ms)`,
        });
        return { ok: false, attemptId: attempt.attemptId, errorCode: 'ERR_TIMEOUT_EXCEEDS_NODE_LIMIT' };
      }
    }
    const effectiveTimeoutMs = task.timeoutMs ?? this.defaultTimeoutMs;

    // 1.3 尝试次数校验（任务不得扩大节点最大尝试次数，取更严格上限）
    const prevCount = this.journal.attemptCountsByTask[task.taskId] ?? 0;
    if (task.maxAttempts !== null && task.maxAttempts !== undefined) {
      if (!Number.isInteger(task.maxAttempts) || task.maxAttempts <= 0) {
        await this.reportFail(attempt.attemptId, leaseToken, {
          code: 'ERR_BUDGET_EXCEEDED',
          message: `非法任务尝试次数上限 maxAttempts: ${String(task.maxAttempts)}`,
        });
        return { ok: false, attemptId: attempt.attemptId, errorCode: 'ERR_BUDGET_EXCEEDED' };
      }
      if (this.defaultMaxAttempts !== null && task.maxAttempts > this.defaultMaxAttempts) {
        await this.reportFail(attempt.attemptId, leaseToken, {
          code: 'ERR_MAX_ATTEMPTS_EXCEEDS_NODE_LIMIT',
          message: `任务 maxAttempts (${task.maxAttempts}) 超出本机节点上限 (${this.defaultMaxAttempts})`,
        });
        return { ok: false, attemptId: attempt.attemptId, errorCode: 'ERR_MAX_ATTEMPTS_EXCEEDS_NODE_LIMIT' };
      }
    }
    const effectiveMaxAttempts =
      this.defaultMaxAttempts !== null && task.maxAttempts !== null && task.maxAttempts !== undefined
        ? Math.min(this.defaultMaxAttempts, task.maxAttempts)
        : (task.maxAttempts ?? this.defaultMaxAttempts);
    if (
      effectiveMaxAttempts !== null &&
      (prevCount >= effectiveMaxAttempts || (Number.isInteger(attempt.number) && attempt.number > effectiveMaxAttempts))
    ) {
      await this.reportFail(attempt.attemptId, leaseToken, {
        code: 'ERR_BUDGET_EXCEEDED',
        message: `任务 ${task.taskId} 已达最大尝试次数 (${effectiveMaxAttempts})`,
      });
      return { ok: false, attemptId: attempt.attemptId, errorCode: 'ERR_BUDGET_EXCEEDED' };
    }

    // 1.4 模型限制校验（任务侧 allowedModels 只能收窄，绝不能扩大节点本机 allowedModels）
    const nodeAllowedModels = Array.isArray(this.allowedModels) ? this.allowedModels : null;
    const taskAllowedModels =
      Array.isArray(task.allowedModels) && task.allowedModels.length > 0 ? task.allowedModels : null;

    const matchesRequested = (allowed) => this.executor === 'opencode'
      ? allowed === requestedModel
      : normalizeModelMatches(allowed, requestedModel);
    if (requestedModel || this.executor === 'opencode') {
      if (nodeAllowedModels !== null && !nodeAllowedModels.some(matchesRequested)) {
        await this.reportFail(attempt.attemptId, leaseToken, {
          code: 'ERR_MODEL_NOT_ALLOWED',
          message: `模型 ${requestedModel} 不在本机允许列表 (${nodeAllowedModels.join(', ') || '空'}) 内（任务侧模型列表不得扩大本机范围）`,
        });
        return { ok: false, attemptId: attempt.attemptId, errorCode: 'ERR_MODEL_NOT_ALLOWED' };
      }
      if (taskAllowedModels !== null && !taskAllowedModels.some(matchesRequested)) {
        await this.reportFail(attempt.attemptId, leaseToken, {
          code: 'ERR_MODEL_NOT_ALLOWED',
          message: `模型 ${requestedModel} 不在任务允许列表 (${taskAllowedModels.join(', ')}) 内`,
        });
        return { ok: false, attemptId: attempt.attemptId, errorCode: 'ERR_MODEL_NOT_ALLOWED' };
      }
    } else if (taskAllowedModels !== null) {
      // 未显式指定 model 但任务附带了 allowedModels：检查本机默认模型同时被节点与任务允许
      const implicitModel = this.defaultModel ?? (this.executor === 'mock' ? 'mock-deterministic' : null);
      const allowedByTask = implicitModel && taskAllowedModels.some((m) => normalizeModelMatches(m, implicitModel));
      const allowedByNode =
        nodeAllowedModels === null || (implicitModel && nodeAllowedModels.some((m) => normalizeModelMatches(m, implicitModel)));
      if (!allowedByTask || !allowedByNode) {
        await this.reportFail(attempt.attemptId, leaseToken, {
          code: 'ERR_MODEL_NOT_ALLOWED',
          message: `任务限定模型列表 (${taskAllowedModels.join(', ')}) 与本机允许范围 (${nodeAllowedModels ? nodeAllowedModels.join(', ') || '空' : '未限制'}) 无可用匹配`,
        });
        return { ok: false, attemptId: attempt.attemptId, errorCode: 'ERR_MODEL_NOT_ALLOWED' };
      }
    }

    // 1.5 允许路径与预期修改文件校验（任务不得扩大节点允许路径或修改受保护测试/标记文件）
    const expectedFiles = [];
    for (const rawFile of rawExpectedFiles) {
      if (!isSafeRelativeFilePath(rawFile)) {
        await this.reportFail(attempt.attemptId, leaseToken, {
          code: 'ERR_PATH_NOT_ALLOWED',
          message: `非法或越界修改路径: ${String(rawFile)}`,
        });
        return { ok: false, attemptId: attempt.attemptId, errorCode: 'ERR_PATH_NOT_ALLOWED' };
      }
      const normFile = normalizeRelFile(rawFile);
      if (PROTECTED_FIXTURE_SET.has(normFile)) {
        await this.reportFail(attempt.attemptId, leaseToken, {
          code: 'ERR_PATH_NOT_ALLOWED',
          message: `禁止通过任务修改受保护测试/标记文件: ${normFile}`,
        });
        return { ok: false, attemptId: attempt.attemptId, errorCode: 'ERR_PATH_NOT_ALLOWED' };
      }
      if (this.allowedPaths && !this.allowedPaths.some((pat) => matchesAllowedPath(normFile, pat))) {
        await this.reportFail(attempt.attemptId, leaseToken, {
          code: 'ERR_PATH_NOT_ALLOWED',
          message: `文件路径 ${normFile} 超出本机允许路径范围 (${this.allowedPaths.join(', ')})`,
        });
        return { ok: false, attemptId: attempt.attemptId, errorCode: 'ERR_PATH_NOT_ALLOWED' };
      }
      expectedFiles.push(normFile);
    }

    if (this.executor === 'opencode' && (task.repoId !== 'fixture/pagination' ||
        expectedFiles.length !== 1 || expectedFiles[0] !== DEFAULT_EXPECTED_FILES[0])) {
      await this.reportFail(attempt.attemptId, leaseToken, {
        code: 'ERR_PATH_NOT_ALLOWED',
        message: 'OpenCode 原型仅允许合成项目 fixture/pagination 的 src/pagination.mjs',
      });
      return { ok: false, attemptId: attempt.attemptId, errorCode: 'ERR_PATH_NOT_ALLOWED' };
    }

    // 1.6 仓库映射校验
    let localRepoDir;
    try {
      localRepoDir = this.ensureLocalRepo(task.repoId);
    } catch (err) {
      await this.reportFail(attempt.attemptId, leaseToken, {
        code: err.code ?? 'ERR_INVALID_REPO_ID',
        message: err.message,
      });
      return { ok: false, attemptId: attempt.attemptId, errorCode: err.code };
    }

    // 1.7 分支范围校验（节点保护分支 + 允许分支前缀）
    if (!isValidBranchName(branchName, localRepoDir, this.gitEnv, this.protectedBranches)) {
      await this.reportFail(attempt.attemptId, leaseToken, {
        code: 'ERR_PROTECTED_BRANCH',
        message: `禁止写入受保护或非法分支: ${branchName}`,
      });
      return { ok: false, attemptId: attempt.attemptId, errorCode: 'ERR_PROTECTED_BRANCH' };
    }
    if (this.allowedBranchPrefixes && !this.allowedBranchPrefixes.some((prefix) => branchName.startsWith(prefix))) {
      await this.reportFail(attempt.attemptId, leaseToken, {
        code: 'ERR_BRANCH_NOT_ALLOWED',
        message: `目标分支 ${branchName} 超出本机允许分支前缀 (${this.allowedBranchPrefixes.join(', ')})`,
      });
      return { ok: false, attemptId: attempt.attemptId, errorCode: 'ERR_BRANCH_NOT_ALLOWED' };
    }

    if (!isValidCommitSha(task.baseCommit)) {
      await this.reportFail(attempt.attemptId, leaseToken, {
        code: 'ERR_INVALID_BASE_COMMIT',
        message: `baseCommit 非法: ${String(task.baseCommit)}`,
      });
      return { ok: false, attemptId: attempt.attemptId, errorCode: 'ERR_INVALID_BASE_COMMIT' };
    }

    // 1.8 校验基准提交存在且包含公开用例（缺少公开用例直接阻断，零启动）
    const baseExistsRes = runGitCommand(localRepoDir, ['cat-file', '-e', `${task.baseCommit}^{commit}`], this.gitEnv);
    if (baseExistsRes.status !== 0) {
      await this.reportFail(attempt.attemptId, leaseToken, {
        code: 'ERR_BASE_COMMIT_MISSING',
        message: `仓库中缺少指定的 baseCommit: ${task.baseCommit}（拒绝回退本地 HEAD）`,
      });
      return { ok: false, attemptId: attempt.attemptId, errorCode: 'ERR_BASE_COMMIT_MISSING' };
    }

    let baseCasesList = null;
    try {
      const showBaseCases = runGitCommand(localRepoDir, ['show', `${task.baseCommit}:fixtures/cases.json`], this.gitEnv);
      if (showBaseCases.status !== 0 || !showBaseCases.stdout.trim()) {
        throw createWorkerError('ERR_TEST_CASES_MISSING', `基准提交 ${task.baseCommit} 缺少公开用例 fixtures/cases.json`);
      }
      const parsedBase = JSON.parse(showBaseCases.stdout);
      if (!Array.isArray(parsedBase) || parsedBase.length === 0) {
        throw createWorkerError('ERR_TEST_CASES_MISSING', '公开用例 fixtures/cases.json 必须是非空数组');
      }
      baseCasesList = parsedBase;
    } catch (err) {
      await this.reportFail(attempt.attemptId, leaseToken, {
        code: err.code ?? 'ERR_TEST_CASES_MISSING',
        message: err.message,
      });
      return { ok: false, attemptId: attempt.attemptId, errorCode: err.code ?? 'ERR_TEST_CASES_MISSING' };
    }
    const baseCaseIds = baseCasesList.map((c) => c.id);

    // 2. 约定版本与测试 bundle 校验（v2 缺少约定测试包、错测试提交、错基准、缺公开/约定用例均阻断）
    if (task.contractVersion === 'v2' && !task.testBundleId) {
      await this.reportFail(attempt.attemptId, leaseToken, {
        code: 'ERR_TEST_BUNDLE_REQUIRED',
        message: 'contractVersion=v2 任务必须提供 testBundleId 以绑定约定测试用例',
      });
      return { ok: false, attemptId: attempt.attemptId, errorCode: 'ERR_TEST_BUNDLE_REQUIRED' };
    }

    let v2CasesFilePath = null;
    let v2CasesList = null;
    let fetchedTestBundle = null;
    if (task.testBundleId) {
      try {
        fetchedTestBundle = await this.downloadAndVerifyBundle(
          localRepoDir,
          task.testBundleId,
          `refs/fleet/tests/${task.testBundleId}`,
        );
        if (fetchedTestBundle.kind !== 'test') {
          throw createWorkerError('ERR_INVALID_TEST_BUNDLE', `testBundleId 必须为 test 类型，实际为: ${String(fetchedTestBundle.kind)}`);
        }
        if (task.testCommit && fetchedTestBundle.commitSha.toLowerCase() !== task.testCommit.toLowerCase()) {
          throw createWorkerError(
            'ERR_TEST_COMMIT_MISMATCH',
            `测试提交不匹配: expected=${task.testCommit}, actual=${fetchedTestBundle.commitSha}`,
          );
        }
        if (fetchedTestBundle.baseCommit && fetchedTestBundle.baseCommit.toLowerCase() !== task.baseCommit.toLowerCase()) {
          throw createWorkerError(
            'ERR_BASE_COMMIT_MISMATCH',
            `测试包基准提交 (${fetchedTestBundle.baseCommit}) 与当前任务基准 (${task.baseCommit}) 不一致`,
          );
        }
        const showCases = runGitCommand(localRepoDir, ['show', `${fetchedTestBundle.commitSha}:fixtures/cases.json`], this.gitEnv);
        if (showCases.status !== 0 || !showCases.stdout.trim()) {
          throw createWorkerError('ERR_TEST_CASES_MISSING', `测试提交 ${fetchedTestBundle.commitSha} 缺少 fixtures/cases.json`);
        }
        v2CasesList = JSON.parse(showCases.stdout);
        if (!Array.isArray(v2CasesList) || v2CasesList.length === 0) {
          throw createWorkerError('ERR_TEST_CASES_MISSING', '测试提交中的 fixtures/cases.json 必须是非空数组');
        }
        const v2IdSet = new Set(v2CasesList.map((c) => c.id));
        const missingPublicIds = baseCaseIds.filter((id) => !v2IdSet.has(id));
        if (missingPublicIds.length > 0) {
          throw createWorkerError(
            'ERR_TEST_CASES_MISSING',
            `测试提交缺少第一轮公开用例: ${missingPublicIds.join(', ')}`,
          );
        }
        if (task.contractVersion === 'v2' && v2CasesList.length <= baseCaseIds.length) {
          throw createWorkerError(
            'ERR_TEST_CASES_MISSING',
            `contractVersion=v2 缺少第二轮新增约定用例 (public=${baseCaseIds.length}, v2=${v2CasesList.length})`,
          );
        }
        v2CasesFilePath = path.join(this.bundlesDir, `${attempt.attemptId}-cases-v2.json`);
        fs.writeFileSync(v2CasesFilePath, showCases.stdout, 'utf8');
      } catch (err) {
        await this.reportFail(attempt.attemptId, leaseToken, {
          code: err.code ?? 'ERR_BUNDLE_VERIFY_FAILED',
          message: err.message,
        });
        return { ok: false, attemptId: attempt.attemptId, errorCode: err.code ?? 'ERR_BUNDLE_VERIFY_FAILED' };
      }
    }

    const expectedCasesList = v2CasesList ?? baseCasesList;
    const expectedCaseIds = expectedCasesList.map((c) => c.id);

    // 3. 创建独立分支与工作树（严格校验 baseCommit 存在，绝不回退 HEAD）
    let uniqueBranch = branchName;
    const branchExistsCheck = runGitCommand(localRepoDir, ['show-ref', '--verify', '--quiet', `refs/heads/${uniqueBranch}`], this.gitEnv);
    if (branchExistsCheck.status === 0) {
      uniqueBranch = `${branchName}-${attempt.attemptId}`;
    }
    try {
      createAttemptWorktree({
        repoDir: localRepoDir,
        worktreeDir,
        branchName: uniqueBranch,
        baseCommit: task.baseCommit,
        gitEnv: this.gitEnv,
      });
    } catch (err) {
      await this.reportFail(attempt.attemptId, leaseToken, {
        code: err.code ?? 'ERR_WORKTREE_CREATE_FAILED',
        message: err.message,
      });
      return { ok: false, attemptId: attempt.attemptId, errorCode: err.code };
    }

    // 4. 在真正启动执行器前，必须先落盘 worker-journal.json
    this.journal.attemptCountsByTask[task.taskId] = prevCount + 1;
    this.journal.activeAttempt = {
      operationId: attempt.operationId,
      taskId: task.taskId,
      attemptId: attempt.attemptId,
      leaseToken,
      worktreeDir,
      branchName: uniqueBranch,
      baseCommit: task.baseCommit,
      testCommit: fetchedTestBundle?.commitSha ?? null,
      phase: 'session_attached',
      pid: process.pid,
      cancelRequested: false,
      startedAt: new Date().toISOString(),
    };
    this.saveJournal();

    const startAck = await this.reportProgress(attempt.attemptId, leaseToken, {
      phase: 'session_attached',
      operationId: attempt.operationId,
      vendor: this.executor,
      model: requestedModel,
    }).catch(() => null);
    if (this.stopped || !startAck?.ok || startAck.data?.task?.state !== 'running') {
      // 保留启动记录，重连时对账。没有执行确认前不能调用原生工具。
      return { ok: false, attemptId: attempt.attemptId, errorCode: startAck?.data?.error?.code ?? 'ERR_START_UNCONFIRMED' };
    }

    // 5. 启动执行器 + 后台监听远端停止意图 / 撤销事件（R1.2）
    const abortController = new AbortController();
    this.currentAbortController = abortController;
    let remoteCancelRequested = false;
    let remoteCancelReason = null;
    let revokedAbort = false;

    const stopWatcher = this.startAttemptControlWatcher({
      task,
      attempt,
      abortController,
      onRemoteCancel: (reason) => {
        remoteCancelRequested = true;
        remoteCancelReason = reason;
        this.appendEvidence({
          operationId: attempt.operationId,
          taskId: task.taskId,
          attemptId: attempt.attemptId,
          executor: this.executor,
          pid: this.currentChildPid,
          phase: 'cancel_received',
          cancelReason: reason,
        });
        if (this.journal.activeAttempt) {
          this.journal.activeAttempt.cancelRequested = true;
          this.journal.activeAttempt.cancelReason = reason;
          this.saveJournal();
        }
        abortController.abort();
      },
      onTokenRevoked: () => {
        revokedAbort = true;
        this.appendEvidence({
          operationId: attempt.operationId,
          taskId: task.taskId,
          attemptId: attempt.attemptId,
          executor: this.executor,
          pid: this.currentChildPid,
          phase: 'token_revoked_abort',
        });
        if (this.journal.activeAttempt) {
          this.journal.activeAttempt.revokedAbort = true;
          this.saveJournal();
        }
        abortController.abort();
      },
    });

    let execResult;
    try {
      if (this.executor === 'claude') {
        execResult = await this.runClaudeExecutor({
          task,
          attempt: { ...attempt, leaseToken },
          worktreeDir,
          expectedFiles,
          casesFilePath: v2CasesFilePath,
          effectiveTimeoutMs,
          signal: abortController.signal,
        });
      } else if (this.executor === 'codex') {
        execResult = await this.runCodexExecutor({
          task,
          attempt: { ...attempt, leaseToken },
          worktreeDir,
          expectedFiles,
          casesFilePath: v2CasesFilePath,
          effectiveTimeoutMs,
          signal: abortController.signal,
        });
      } else if (this.executor === 'opencode') {
        execResult = await this.runOpenCodeExecutor({
          task, attempt, worktreeDir,
          casesList: expectedCasesList,
          model: requestedModel,
          effectiveTimeoutMs,
          signal: abortController.signal,
        });
      } else if (this.executor === 'mock') {
        execResult = await this.runMockExecutor({
          task,
          attempt: { ...attempt, leaseToken },
          worktreeDir,
          casesList: v2CasesList,
          mockFault,
          signal: abortController.signal,
        });
      } else {
        throw createWorkerError('ERR_UNSUPPORTED_EXECUTOR', `未知执行器: ${this.executor}（禁止回落 mock）`);
      }
    } finally {
      stopWatcher();
      this.currentAbortController = null;
    }

    if (execResult.aborted || remoteCancelRequested || revokedAbort ||
        (this.executor === 'opencode' && execResult.exitVerified !== true)) {
      const targetPid = execResult.pid ?? this.currentChildPid;
      if (targetPid && isProcessAlive(targetPid)) {
        const waitEnd = Date.now() + 500;
        while (Date.now() < waitEnd && isProcessAlive(targetPid)) {
          await new Promise((r) => setTimeout(r, 50));
        }
      }
      const stillAlive = targetPid ? isProcessAlive(targetPid) : false;
      const exitVerified =
        !stillAlive &&
        (this.executor === 'opencode' ? execResult.exitVerified === true : execResult.exitVerified !== false) &&
        mockFault !== 'insufficient_stop_evidence';

      if (revokedAbort) {
        this.appendEvidence({
          operationId: attempt.operationId,
          taskId: task.taskId,
          attemptId: attempt.attemptId,
          executor: this.executor,
          pid: targetPid ?? null,
          processAlive: stillAlive,
          exitVerified,
          phase: 'executor_stopped_on_revoke',
        });
        this.journal.frozenAttempts.push({
          attemptId: attempt.attemptId,
          taskId: task.taskId,
          reason: 'token_revoked_during_execution',
          pid: targetPid ?? null,
          processAlive: stillAlive,
          exitVerified,
          recordedAt: new Date().toISOString(),
        });
        // 凭据已撤销无法向协调器编造确认，保留冻结记录并停止继续轮询
        this.journal.activeAttempt = null;
        this.saveJournal();
        this.stopped = true;
        return {
          ok: false,
          attemptId: attempt.attemptId,
          aborted: true,
          revokedAbort: true,
          stopConfirmed: false,
        };
      }

      if (!exitVerified) {
        this.appendEvidence({
          operationId: attempt.operationId,
          taskId: task.taskId,
          attemptId: attempt.attemptId,
          executor: this.executor,
          pid: targetPid ?? null,
          processAlive: stillAlive,
          exitVerified: false,
          phase: 'stop_evidence_insufficient',
        });
        this.journal.frozenAttempts.push({
          attemptId: attempt.attemptId,
          taskId: task.taskId,
          reason: 'insufficient_stop_evidence',
          pid: targetPid ?? null,
          processAlive: stillAlive,
          recordedAt: new Date().toISOString(),
        });
        this.saveJournal();
        const freezeRes = await this.apiRequest('POST', `/v1/worker/attempts/${encodeURIComponent(attempt.attemptId)}/reconcile`, {
          requestId: `rec-freeze-${attempt.attemptId}`,
          workerId: this.workerId,
          leaseToken,
          stopConfirmed: false,
          processAlive: stillAlive,
          evidence: null,
          note: 'Insufficient stop verification evidence; freezing in needs_reconciliation without fabricating confirmation',
        }).catch(() => null);
        // 若冻结对账已成功送达协调器，冻结记录已留存在 frozenAttempts 中，清理活跃指针避免重复上报
        if (freezeRes && (freezeRes.ok || freezeRes.status === 409)) {
          this.journal.activeAttempt = null;
          this.saveJournal();
        }
        return {
          ok: false,
          attemptId: attempt.attemptId,
          aborted: true,
          frozen: true,
          stopConfirmed: false,
        };
      }

      // 核实子进程已真实退出：先写 evidence 与 pendingReconcile，再自主确认
      this.appendEvidence({
        operationId: attempt.operationId,
        taskId: task.taskId,
        attemptId: attempt.attemptId,
        executor: this.executor,
        pid: targetPid ?? null,
        exitCode: execResult.exitCode ?? null,
        processAlive: false,
        exitVerified: true,
        cancelReason: remoteCancelReason ?? 'worker_abort',
        phase: 'executor_stopped_confirmed',
      });

      const reconcilePayload = {
        requestId: `rec-${attempt.attemptId}`,
        workerId: this.workerId,
        leaseToken,
        stopConfirmed: true,
        processAlive: false,
        targetState: 'cancelled',
        evidence: {
          source: remoteCancelRequested ? 'worker_remote_cancel_verified' : 'worker_abort_verified',
          operationId: attempt.operationId,
          pid: targetPid ?? null,
          exitCode: execResult.exitCode ?? null,
          processAlive: false,
          exitVerified: true,
          cancelReason: remoteCancelReason ?? 'worker_abort',
        },
        note: 'Managed executor subprocess terminated and exit verified by worker',
      };

      this.journal.pendingReconcile = {
        taskId: task.taskId,
        attemptId: attempt.attemptId,
        payload: reconcilePayload,
        simulatedReceiptDropDone: false,
        savedAt: new Date().toISOString(),
      };
      this.saveJournal();

      if (mockFault === 'drop_reconcile_receipt_once') {
        // 模拟停写确认回报丢失：不发送或丢弃回执，保留 pendingReconcile 等待重连重放，绝不编造已确认
        this.journal.pendingReconcile.simulatedReceiptDropDone = true;
        this.saveJournal();
        this.appendEvidence({
          operationId: attempt.operationId,
          taskId: task.taskId,
          attemptId: attempt.attemptId,
          executor: this.executor,
          phase: 'reconcile_receipt_dropped',
        });
        return {
          ok: false,
          attemptId: attempt.attemptId,
          aborted: true,
          reconcileReceiptDropped: true,
          stopConfirmed: false,
        };
      }

      try {
        const recRes = await this.apiRequest(
          'POST',
          `/v1/worker/attempts/${encodeURIComponent(attempt.attemptId)}/reconcile`,
          reconcilePayload,
        );
        if (recRes.ok && !recRes.data?.frozen) {
          this.journal.pendingReconcile = null;
          this.journal.activeAttempt = null;
          this.saveJournal();
          return {
            ok: true,
            attemptId: attempt.attemptId,
            aborted: true,
            cancelledConfirmed: true,
            resolvedState: recRes.data?.resolvedState ?? 'cancelled',
          };
        }
        // 未确认或被拒绝时保留记录
        return {
          ok: false,
          attemptId: attempt.attemptId,
          aborted: true,
          frozen: Boolean(recRes.data?.frozen),
          status: recRes.status,
          stopConfirmed: false,
        };
      } catch (err) {
        // 离线/网络故障：保留 pendingReconcile 等待重连恢复，不编造确认
        this.onLog({ event: 'worker.reconcile_deferred', attemptId: attempt.attemptId, error: err.code });
        return {
          ok: false,
          attemptId: attempt.attemptId,
          aborted: true,
          deferred: true,
          errorCode: err.code,
          stopConfirmed: false,
        };
      }
    }

    if (execResult.exitCode !== 0 || execResult.timedOut) {
      await this.reportFail(attempt.attemptId, leaseToken, {
        code: execResult.timedOut
          ? 'ERR_EXECUTOR_TIMEOUT'
          : execResult.error?.code ?? 'ERR_EXECUTOR_FAILED',
        message: execResult.error?.message ?? `执行器退出码非零: ${execResult.exitCode}`,
        exitCode: execResult.exitCode ?? 1,
        timedOut: Boolean(execResult.timedOut),
        resourceUsage: execResult.resourceUsage ?? null,
      }).catch(() => {});
      this.journal.activeAttempt = null;
      this.saveJournal();
      return {
        ok: false,
        attemptId: attempt.attemptId,
        exitCode: execResult.exitCode,
        errorCode: execResult.timedOut
          ? 'ERR_EXECUTOR_TIMEOUT'
          : execResult.error?.code ?? 'ERR_EXECUTOR_FAILED',
      };
    }

    // 6. 模型核验（严禁默默换模型）
    if (requestedModel && !normalizeModelMatches(requestedModel, execResult.model)) {
      await this.reportFail(attempt.attemptId, leaseToken, {
        code: 'ERR_MODEL_MISMATCH',
        message: `实际模型与指定模型不一致: expected=${requestedModel}, actual=${String(execResult.model)}`,
        exitCode: 1,
        resourceUsage: execResult.resourceUsage ?? null,
      }).catch(() => {});
      this.journal.activeAttempt = null;
      this.saveJournal();
      return { ok: false, attemptId: attempt.attemptId, errorCode: 'ERR_MODEL_MISMATCH' };
    }

    // 7. 交付前范围校验、marker 严格校验、测试校验与测试后额外改动校验（R1.4）
    let changedFiles;
    try {
      changedFiles = this.validateWorktreeScope(worktreeDir, expectedFiles);
    } catch (err) {
      await this.reportFail(attempt.attemptId, leaseToken, {
        code: err.code ?? 'ERR_SCOPE_VIOLATION',
        message: err.message,
        resourceUsage: execResult.resourceUsage ?? null,
      }).catch(() => {});
      this.journal.activeAttempt = null;
      this.saveJournal();
      return { ok: false, attemptId: attempt.attemptId, errorCode: err.code };
    }

    // 7.1 marker 校验失败必须阻断成功交付
    const markerCheck = this.runMarkerCheck(worktreeDir, {
      corruptMarker: mockFault === 'corrupt_marker',
    });
    if (!markerCheck.ok) {
      await this.reportFail(attempt.attemptId, leaseToken, {
        code: 'ERR_MARKER_CHECK_FAILED',
        message: `marker 校验失败，阻断交付 (${markerCheck.reason})`,
        resourceUsage: execResult.resourceUsage ?? null,
      }).catch(() => {});
      this.journal.activeAttempt = null;
      this.saveJournal();
      return { ok: false, attemptId: attempt.attemptId, errorCode: 'ERR_MARKER_CHECK_FAILED' };
    }

    // 7.2 测试前快照 + 运行测试 + 核对发现用例覆盖全部公开/约定用例
    const preTestSnapshot = this.captureWorktreeSnapshot(worktreeDir, expectedFiles);
    const testRun = this.runCallerTests(worktreeDir, v2CasesFilePath);
    if (testRun.exitCode !== 0 || testRun.parsed?.status !== 'PASS') {
      await this.reportFail(attempt.attemptId, leaseToken, {
        code: 'ERR_CALLER_TESTS_FAILED',
        message: `调用方测试未通过 (exit=${testRun.exitCode}, status=${testRun.parsed?.status ?? 'UNKNOWN'})`,
        exitCode: testRun.exitCode ?? 1,
        resourceUsage: execResult.resourceUsage ?? null,
      }).catch(() => {});
      this.journal.activeAttempt = null;
      this.saveJournal();
      return { ok: false, attemptId: attempt.attemptId, errorCode: 'ERR_CALLER_TESTS_FAILED' };
    }

    const runCaseIds = Array.isArray(testRun.parsed?.caseIds) ? testRun.parsed.caseIds : [];
    const runCaseIdSet = new Set(runCaseIds);
    const missingExecutedCases = expectedCaseIds.filter((id) => !runCaseIdSet.has(id));
    if (
      testRun.parsed.discoveredCount < expectedCaseIds.length ||
      testRun.parsed.passedCount !== testRun.parsed.discoveredCount ||
      missingExecutedCases.length > 0
    ) {
      await this.reportFail(attempt.attemptId, leaseToken, {
        code: 'ERR_TEST_CASES_MISSING',
        message: `测试未覆盖全部公开/约定用例 (missing=${missingExecutedCases.join(', ')}, passed=${testRun.parsed.passedCount}/${expectedCaseIds.length})`,
        exitCode: 1,
        resourceUsage: execResult.resourceUsage ?? null,
      }).catch(() => {});
      this.journal.activeAttempt = null;
      this.saveJournal();
      return { ok: false, attemptId: attempt.attemptId, errorCode: 'ERR_TEST_CASES_MISSING' };
    }

    // 7.3 可控故障注入：模拟测试通过后工作区又出现额外改动
    if (mockFault === 'post_test_mutation') {
      const targetFile = path.join(worktreeDir, ...expectedFiles[0].split('/'));
      fs.appendFileSync(targetFile, '\n// unverified post-test mutation\n', 'utf8');
    } else if (mockFault === 'post_test_extra_file') {
      fs.writeFileSync(path.join(worktreeDir, 'post-test-untracked.txt'), 'mutated after tests\n', 'utf8');
    }

    // 7.4 测试后复核工作区范围与文件摘要，出现任何额外改动立即阻断成功交付
    let postTestSnapshot;
    try {
      this.validateWorktreeScope(worktreeDir, expectedFiles);
      postTestSnapshot = this.captureWorktreeSnapshot(worktreeDir, expectedFiles);
    } catch (err) {
      await this.reportFail(attempt.attemptId, leaseToken, {
        code: 'ERR_POST_TEST_MUTATION',
        message: `测试后工作区出现范围外改动: ${err.message}`,
        resourceUsage: execResult.resourceUsage ?? null,
      }).catch(() => {});
      this.journal.activeAttempt = null;
      this.saveJournal();
      return { ok: false, attemptId: attempt.attemptId, errorCode: 'ERR_POST_TEST_MUTATION' };
    }
    if (postTestSnapshot.fingerprint !== preTestSnapshot.fingerprint) {
      await this.reportFail(attempt.attemptId, leaseToken, {
        code: 'ERR_POST_TEST_MUTATION',
        message: '测试完成后检测到文件被修改或出现额外改动，阻断交付',
        resourceUsage: execResult.resourceUsage ?? null,
      }).catch(() => {});
      this.journal.activeAttempt = null;
      this.saveJournal();
      return { ok: false, attemptId: attempt.attemptId, errorCode: 'ERR_POST_TEST_MUTATION' };
    }

    // 8. 提交 Git（若无改动则复用当前 HEAD；否则只暂存预期文件，提交后再核对干净状态）
    let commitSha = null;
    if (changedFiles.length > 0) {
      const addRes = runGitCommand(worktreeDir, ['add', '--', ...expectedFiles], this.gitEnv);
      if (addRes.status !== 0) {
        await this.reportFail(attempt.attemptId, leaseToken, {
          code: 'ERR_GIT_ADD_FAILED',
          message: addRes.stderr.trim() || addRes.stdout.trim(),
        }).catch(() => {});
        this.journal.activeAttempt = null;
        this.saveJournal();
        return { ok: false, attemptId: attempt.attemptId, errorCode: 'ERR_GIT_ADD_FAILED' };
      }
      const commitRes = runGitCommand(
        worktreeDir,
        ['commit', '--quiet', '-m', `feat(fleet): deliver ${attempt.attemptId}`],
        this.gitEnv,
      );
      if (commitRes.status !== 0) {
        await this.reportFail(attempt.attemptId, leaseToken, {
          code: 'ERR_GIT_COMMIT_FAILED',
          message: commitRes.stderr.trim() || commitRes.stdout.trim(),
        }).catch(() => {});
        this.journal.activeAttempt = null;
        this.saveJournal();
        return { ok: false, attemptId: attempt.attemptId, errorCode: 'ERR_GIT_COMMIT_FAILED' };
      }
    }
    const postCommitStatus = runGitCommand(worktreeDir, ['status', '--porcelain=v1', '--untracked-files=all'], this.gitEnv);
    if (postCommitStatus.status !== 0 || postCommitStatus.stdout.trim() !== '') {
      await this.reportFail(attempt.attemptId, leaseToken, {
        code: 'ERR_POST_TEST_MUTATION',
        message: `提交后工作区仍不干净: ${postCommitStatus.stdout.trim()}`,
      }).catch(() => {});
      this.journal.activeAttempt = null;
      this.saveJournal();
      return { ok: false, attemptId: attempt.attemptId, errorCode: 'ERR_POST_TEST_MUTATION' };
    }
    const revRes = runGitCommand(worktreeDir, ['rev-parse', '--verify', 'HEAD'], this.gitEnv);
    commitSha = revRes.stdout.trim().toLowerCase();
    if (!isValidCommitSha(commitSha)) {
      await this.reportFail(attempt.attemptId, leaseToken, {
        code: 'ERR_INVALID_COMMIT_SHA',
        message: `无法解析提交 SHA: ${commitSha}`,
      }).catch(() => {});
      this.journal.activeAttempt = null;
      this.saveJournal();
      return { ok: false, attemptId: attempt.attemptId, errorCode: 'ERR_INVALID_COMMIT_SHA' };
    }

    // 9. 生成并上传 Git bundle
    const bundleOut = path.join(this.bundlesDir, `${attempt.attemptId}.bundle`);
    const bundleInfo = createGitBundle({
      repoDir: worktreeDir,
      gitEnv: this.gitEnv,
      outputPath: bundleOut,
      ref: uniqueBranch,
      baseCommit: task.baseCommit,
    });
    const uploaded = await this.uploadBundle({
      taskId: task.taskId,
      attemptId: attempt.attemptId,
      kind: 'impl',
      ref: `refs/heads/${uniqueBranch}`,
      commitSha,
      baseCommit: task.baseCommit,
      bundlePath: bundleInfo.bundlePath,
      sha256: bundleInfo.sha256,
    });

    // 10. 交付前先持久化 pendingDelivery（支持回执丢失后同号重试且不重复启动执行器）
    const deliveryId = `del-${attempt.attemptId}`;
    const deliveryPayload = {
      workerId: this.workerId,
      leaseToken,
      deliveryId,
      contractVersion: task.contractVersion,
      baseCommit: task.baseCommit,
      testBundleId: task.testBundleId ?? null,
      testCommit: fetchedTestBundle?.commitSha ?? null,
      commitSha,
      bundleId: uploaded.bundleId,
      artifactDigest: uploaded.sha256,
      markerMatched: true,
      postTestClean: true,
      exitCode: 0,
      vendor: this.executor,
      model: execResult.model ?? null,
      effort: execResult.effort ?? null,
      sessionId: execResult.sessionId ?? null,
      testSummary: {
        status: testRun.parsed.status,
        discoveredCount: testRun.parsed.discoveredCount,
        passedCount: testRun.parsed.passedCount,
        mismatchCount: testRun.parsed.mismatchCount,
        notImplementedCount: testRun.parsed.notImplementedCount,
        harnessErrorCount: testRun.parsed.harnessErrorCount,
      },
      resourceUsage: execResult.resourceUsage ?? null,
      summary: `delivered ${commitSha.slice(0, 10)} (${testRun.parsed.passedCount}/${testRun.parsed.discoveredCount} PASS)`,
    };

    this.journal.pendingDelivery = {
      taskId: task.taskId,
      attemptId: attempt.attemptId,
      deliveryId,
      payload: deliveryPayload,
      simulatedReceiptDropDone: false,
      savedAt: new Date().toISOString(),
    };
    this.saveJournal();

    try {
      const delRes = await this.apiRequest(
        'POST',
        `/v1/worker/attempts/${encodeURIComponent(attempt.attemptId)}/deliver`,
        deliveryPayload,
      );
      if (mockFault === 'drop_deliver_receipt_once' && !this.journal.pendingDelivery.simulatedReceiptDropDone) {
        this.journal.pendingDelivery.simulatedReceiptDropDone = true;
        this.saveJournal();
        this.onLog({ event: 'worker.simulated_receipt_drop', attemptId: attempt.attemptId, deliveryId });
        return {
          ok: false,
          attemptId: attempt.attemptId,
          commitSha,
          bundleId: uploaded.bundleId,
          receiptDropped: true,
        };
      }
      if (!delRes.ok) {
        if (delRes.status === 409 || delRes.status === 404) {
          this.journal.pendingDelivery = null;
          this.journal.activeAttempt = null;
          this.saveJournal();
        }
        return {
          ok: false,
          attemptId: attempt.attemptId,
          status: delRes.status,
          errorCode: delRes.data?.error?.code,
        };
      }
      this.journal.completedAttempts.push({
        attemptId: attempt.attemptId,
        taskId: task.taskId,
        commitSha,
        bundleId: uploaded.bundleId,
        sha256: uploaded.sha256,
        completedAt: new Date().toISOString(),
      });
      this.journal.pendingDelivery = null;
      this.journal.activeAttempt = null;
      this.saveJournal();
      return {
        ok: true,
        attemptId: attempt.attemptId,
        taskId: task.taskId,
        commitSha,
        bundleId: uploaded.bundleId,
        sha256: uploaded.sha256,
        branchName: uniqueBranch,
        testSummary: deliveryPayload.testSummary,
        markerMatched: true,
      };
    } catch (err) {
      // 网络中断：保留 pendingDelivery 等待重连同号重发
      this.onLog({ event: 'worker.deliver_deferred', attemptId: attempt.attemptId, error: err.code });
      return {
        ok: false,
        attemptId: attempt.attemptId,
        deferred: true,
        errorCode: err.code,
      };
    }
  }

  async runOnce() {
    // 1. 心跳
    try {
      const hbRes = await this.sendHeartbeat('online');
      if (hbRes.status === 403 && hbRes.data?.error?.code === 'ERR_TOKEN_REVOKED') {
        this.stopped = true;
        return { ok: false, step: 'heartbeat', status: 403, errorCode: 'ERR_TOKEN_REVOKED', message: '凭据已被撤销' };
      }
    } catch (err) {
      return { ok: false, step: 'heartbeat', errorCode: err.code, message: err.message };
    }

    // 2. 启动/周期恢复对账
    const recovery = await this.recoverPendingState();
    if (
      recovery.recovered === 'pending_reconcile_deferred' ||
      recovery.recovered === 'pending_reconcile_unreachable' ||
      recovery.recovered === 'pending_reconcile_frozen' ||
      recovery.recovered === 'pending_reconcile_revoked' ||
      recovery.recovered === 'pending_delivery_deferred' ||
      recovery.recovered === 'pending_delivery_unreachable'
    ) {
      return { ok: false, step: 'recover', recovery };
    }
    if (recovery.recovered === 'reconcile_unreachable') {
      return { ok: false, step: 'recover', recovery };
    }
    if (recovery.recovered === 'pending_delivery_replayed' || recovery.recovered === 'pending_reconcile_replayed') {
      return { ok: true, step: 'recover', recovery, claimed: false };
    }

    // 3. 主动领取本节点任务
    const claimRes = await this.apiRequest('POST', '/v1/worker/claim', {
      workerId: this.workerId,
      nodeId: this.nodeId,
      projectId: this.projectId,
    });
    if (!claimRes.ok) {
      if (claimRes.status === 403 && claimRes.data?.error?.code === 'ERR_TOKEN_REVOKED') {
        this.stopped = true;
      }
      return { ok: false, step: 'claim', status: claimRes.status, errorCode: claimRes.data?.error?.code };
    }
    if (!claimRes.data?.claimed) {
      return { ok: true, claimed: false, recovery };
    }

    // 4. 执行已领取尝试
    const execSummary = await this.executeClaimedAttempt(claimRes.data);
    return {
      ok: Boolean(execSummary.ok),
      claimed: true,
      recovery,
      execution: execSummary,
    };
  }

  stop() {
    this.stopped = true;
    this.localShutdownRequested = true;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.pollResolve) {
      const resolve = this.pollResolve;
      this.pollResolve = null;
      resolve();
    }
    if (this.currentAbortController) {
      this.currentAbortController.abort();
    }
    if (this.currentChildPid) {
      killProcessTreeSync(this.currentChildPid);
    }
  }

  async runLoop() {
    while (!this.stopped) {
      try {
        const res = await this.runOnce();
        this.onLog({ event: 'worker.tick', ...res });
      } catch (err) {
        this.onLog({ event: 'worker.tick_error', code: err.code ?? 'ERR_WORKER', message: err.message });
      }
      if (this.stopped) break;
      await new Promise((resolve) => {
        this.pollResolve = resolve;
        this.pollTimer = setTimeout(() => {
          this.pollTimer = null;
          this.pollResolve = null;
          resolve();
        }, this.pollIntervalMs);
      });
    }
  }
}

export { computeFileSha256 };
