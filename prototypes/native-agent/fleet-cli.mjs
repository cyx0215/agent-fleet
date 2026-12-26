#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DEFAULT_TIMEOUT_MS = 15000;
const COMMIT_SHA_RE = /^[0-9a-f]{40}$/i;
const VALID_POLICIES = new Set(['strict_reject', 'empty_fallback_20', 'trim_empty_fallback_20']);
const FORBIDDEN_GIT_ENV_RE = /^git_/i;

function createCliError(code, message, status = undefined, details = undefined) {
  const err = new Error(message);
  err.code = code;
  if (status !== undefined) err.status = status;
  if (details !== undefined) err.details = details;
  return err;
}

function parseCliArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (tok === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (!tok.startsWith('--')) {
      if (tok === '-h') {
        flags.help = true;
      } else {
        positionals.push(tok);
      }
      continue;
    }
    const eqIdx = tok.indexOf('=');
    if (eqIdx !== -1) {
      const key = tok.slice(2, eqIdx);
      flags[key] = tok.slice(eqIdx + 1);
      continue;
    }
    const key = tok.slice(2);
    const next = argv[i + 1];
    if (next === undefined || (next.startsWith('--') && next !== '--')) {
      flags[key] = true;
    } else {
      flags[key] = next;
      i += 1;
    }
  }
  return { subcommand: positionals[0] ?? null, positionals: positionals.slice(1), flags };
}

function asString(val, name, { required = false } = {}) {
  if (val === undefined || val === null || val === false) {
    if (required) throw createCliError('ERR_INVALID_ARGS', `缺少必填参数: --${name}`);
    return undefined;
  }
  if (val === true) {
    throw createCliError('ERR_INVALID_ARGS', `参数 --${name} 需要字符串值`);
  }
  const s = String(val);
  if (required && s.trim() === '') {
    throw createCliError('ERR_INVALID_ARGS', `参数 --${name} 不能为空`);
  }
  return s;
}

function asBool(val) {
  if (val === undefined || val === null || val === false) return false;
  if (val === true) return true;
  const s = String(val).trim().toLowerCase();
  return s === 'true' || s === '1' || s === 'yes';
}

function asInt(val, name, { required = false } = {}) {
  if (val === undefined || val === null || val === false) {
    if (required) throw createCliError('ERR_INVALID_ARGS', `缺少必填参数: --${name}`);
    return undefined;
  }
  const n = Number.parseInt(String(val), 10);
  if (!Number.isInteger(n) || String(n) !== String(val).trim()) {
    throw createCliError('ERR_INVALID_ARGS', `参数 --${name} 必须是整数: ${val}`);
  }
  return n;
}

function loadConfig(configPath) {
  if (!configPath) return { config: {}, configDir: process.cwd() };
  const resolved = path.resolve(configPath);
  if (!fs.existsSync(resolved)) {
    throw createCliError('ERR_CONFIG_NOT_FOUND', `配置文件不存在: ${resolved}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(resolved, 'utf8'));
  } catch (err) {
    throw createCliError('ERR_CONFIG_INVALID', `配置文件 JSON 解析失败: ${err.message}`);
  }
  return { config: parsed, configDir: path.dirname(resolved) };
}

function resolveClientAuth(config, flags) {
  const rawUrl = asString(flags.url, 'url') ?? config.coordinatorUrl ?? config.url ?? '';
  const baseUrl = String(rawUrl).trim().replace(/\/+$/, '');
  if (!baseUrl) {
    throw createCliError('ERR_MISSING_COORDINATOR_URL', '未配置 coordinatorUrl 或 --url');
  }
  const tokenEnv = asString(flags['token-env'], 'token-env') ?? config.tokenEnv ?? null;
  let token = '';
  if (tokenEnv) {
    token = (process.env[tokenEnv] ?? '').trim();
    if (!token) {
      throw createCliError('ERR_MISSING_TOKEN_ENV', `环境变量 ${tokenEnv} 未设置或为空（未打印凭据值）`);
    }
  } else if (typeof config.token === 'string' && config.token.trim() !== '') {
    token = config.token.trim();
  } else {
    throw createCliError('ERR_MISSING_TOKEN', '未配置 tokenEnv 或 --token-env');
  }
  const timeoutMs = Number.parseInt(String(flags['http-timeout-ms'] ?? config.httpTimeoutMs ?? config.timeoutMs ?? DEFAULT_TIMEOUT_MS), 10) || DEFAULT_TIMEOUT_MS;
  return { baseUrl, token, timeoutMs };
}

async function httpJson(auth, method, apiPath, body = undefined) {
  const url = `${auth.baseUrl}${apiPath}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), auth.timeoutMs);
  try {
    const res = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${auth.token}`,
        Accept: 'application/json',
        ...(body !== undefined ? { 'Content-Type': 'application/json; charset=utf-8' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    const text = await res.text();
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = { rawText: text };
    }
    if (!res.ok) {
      const errObj = parsed?.error ?? {};
      throw createCliError(
        errObj.code ?? `ERR_HTTP_${res.status}`,
        errObj.message ?? `协调器返回 HTTP ${res.status}`,
        res.status,
        errObj.details ?? parsed,
      );
    }
    return { status: res.status, data: parsed };
  } catch (err) {
    if (err?.code && err?.status !== undefined) throw err;
    const isAbort = err?.name === 'AbortError' || err?.code === 'ABORT_ERR';
    throw createCliError(
      isAbort ? 'ERR_COORDINATOR_TIMEOUT' : 'ERR_COORDINATOR_UNREACHABLE',
      isAbort ? `连接协调器超时 (${auth.timeoutMs}ms): ${auth.baseUrl}` : `协调器不可达 (${auth.baseUrl}): ${err.message}`,
    );
  } finally {
    clearTimeout(timer);
  }
}

async function httpDownload(auth, apiPath) {
  const url = `${auth.baseUrl}${apiPath}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), auth.timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${auth.token}`,
        Accept: 'application/octet-stream, application/json',
      },
      signal: controller.signal,
    });
    if (!res.ok) {
      const text = await res.text();
      let parsed = null;
      try {
        parsed = text ? JSON.parse(text) : {};
      } catch {
        parsed = { rawText: text };
      }
      const errObj = parsed?.error ?? {};
      throw createCliError(
        errObj.code ?? `ERR_HTTP_${res.status}`,
        errObj.message ?? `下载失败 HTTP ${res.status}`,
        res.status,
        errObj.details,
      );
    }
    const contentType = res.headers.get('content-type') ?? '';
    if (contentType.includes('application/json')) {
      const parsed = await res.json();
      if (typeof parsed.contentBase64 === 'string') {
        return {
          bytes: Buffer.from(parsed.contentBase64, 'base64'),
          sha256: parsed.sha256 ?? parsed.meta?.sha256 ?? res.headers.get('x-bundle-sha256') ?? null,
          commitSha: parsed.commitSha ?? parsed.meta?.commitSha ?? res.headers.get('x-bundle-commit') ?? null,
          ref: parsed.ref ?? parsed.meta?.ref ?? res.headers.get('x-bundle-ref') ?? null,
          meta: parsed.meta ?? parsed,
        };
      }
      throw createCliError('ERR_BUNDLE_RESPONSE_INVALID', 'bundle 下载响应缺少二进制内容或 contentBase64');
    }
    const arrBuf = await res.arrayBuffer();
      return {
        bytes: Buffer.from(arrBuf),
        sha256: res.headers.get('x-bundle-sha256') ?? res.headers.get('x-content-sha256') ?? null,
        commitSha: res.headers.get('x-bundle-commit') ?? null,
        ref: res.headers.get('x-bundle-ref') ?? null,
        bundleId: res.headers.get('x-bundle-id') ?? null,
        meta: null,
      };
  } catch (err) {
    if (err?.code && err?.status !== undefined) throw err;
    const isAbort = err?.name === 'AbortError' || err?.code === 'ABORT_ERR';
    throw createCliError(
      isAbort ? 'ERR_COORDINATOR_TIMEOUT' : 'ERR_COORDINATOR_UNREACHABLE',
      isAbort ? `下载超时 (${auth.timeoutMs}ms): ${auth.baseUrl}` : `下载不可达 (${auth.baseUrl}): ${err.message}`,
    );
  } finally {
    clearTimeout(timer);
  }
}

function buildCleanGitEnv(emptyConfigPath = null) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (FORBIDDEN_GIT_ENV_RE.test(k)) continue;
    env[k] = v;
  }
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_TERMINAL_PROMPT = '0';
  if (emptyConfigPath) {
    env.GIT_CONFIG_GLOBAL = emptyConfigPath;
  }
  return env;
}

function runGit(repoDir, args, env = buildCleanGitEnv(), { allowFail = false } = {}) {
  const fullArgs = repoDir ? ['-C', repoDir, ...args] : args;
  const res = spawnSync('git', fullArgs, {
    encoding: 'utf8',
    windowsHide: true,
    env,
    timeout: 30000,
  });
  if (res.error) {
    throw createCliError('ERR_GIT_FAILED', `git 调用失败: ${res.error.message}`);
  }
  if (!allowFail && res.status !== 0) {
    throw createCliError(
      'ERR_GIT_FAILED',
      `git ${args.join(' ')} 失败 (exit=${res.status}): ${(res.stderr || res.stdout || '').trim()}`,
    );
  }
  return {
    status: res.status,
    stdout: (res.stdout ?? '').trim(),
    stderr: (res.stderr ?? '').trim(),
  };
}

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function sha256File(filePath) {
  return sha256Buffer(fs.readFileSync(filePath));
}

function normalizeCmp(p) {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function assertNotSymlinkChain(targetPath, label) {
  const resolved = path.resolve(targetPath);
  const lstat = fs.lstatSync(resolved);
  if (lstat.isSymbolicLink()) {
    throw createCliError('ERR_SYMLINK_FORBIDDEN', `${label} 不能是符号链接/联接点: ${resolved}`);
  }
  const real = fs.realpathSync.native(resolved);
  if (normalizeCmp(real) !== normalizeCmp(resolved)) {
    throw createCliError('ERR_SYMLINK_FORBIDDEN', `${label} 真实路径不一致: ${resolved} -> ${real}`);
  }
  return lstat;
}

function safeRemoveTree(targetDir, allowedRoot) {
  const resolvedTarget = path.resolve(targetDir);
  const resolvedRoot = path.resolve(allowedRoot);

  if (!path.isAbsolute(resolvedTarget) || !path.isAbsolute(resolvedRoot)) {
    throw createCliError('ERR_CLEANUP_DENIED', '清理路径与边界必须是绝对路径');
  }
  const normTarget = normalizeCmp(resolvedTarget);
  const normRoot = normalizeCmp(resolvedRoot);
  const rootPrefix = normRoot.endsWith(path.sep) ? normRoot : `${normRoot}${path.sep}`;
  if (normTarget === normRoot || !normTarget.startsWith(rootPrefix)) {
    throw createCliError(
      'ERR_CLEANUP_DENIED',
      `拒绝清理越界路径: ${resolvedTarget} 不在允许边界 ${resolvedRoot} 之内`,
    );
  }
  if (!fs.existsSync(resolvedTarget)) {
    return { cleaned: true, alreadyAbsent: true, target: resolvedTarget, removedWorktrees: 0 };
  }

  assertNotSymlinkChain(resolvedRoot, '清理边界目录');
  const targetStat = assertNotSymlinkChain(resolvedTarget, '待清理目录');
  if (!targetStat.isDirectory()) {
    throw createCliError('ERR_CLEANUP_DENIED', `待清理路径不是目录: ${resolvedTarget}`);
  }

  // 检查子树内无符号链接/联接点
  const stack = [resolvedTarget];
  const gitRepos = [];
  while (stack.length > 0) {
    const cur = stack.pop();
    for (const dirent of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, dirent.name);
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) {
        throw createCliError('ERR_SYMLINK_FORBIDDEN', `待清理目录内存在符号链接/联接点，已拒绝清理: ${full}`);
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

  // 先解除目录内部登记的附加 worktree
  let removedWorktrees = 0;
  const gitEnv = buildCleanGitEnv();
  for (const repo of gitRepos) {
    const wtList = runGit(repo, ['worktree', 'list', '--porcelain'], gitEnv, { allowFail: true });
    if (wtList.status !== 0) continue;
    const normRepo = normalizeCmp(repo);
    for (const line of wtList.stdout.split(/\r?\n/)) {
      if (!line.startsWith('worktree ')) continue;
      const wtPath = line.slice('worktree '.length).trim();
      const normWt = normalizeCmp(wtPath);
      if (normWt === normRepo) continue;
      const targetPrefix = normTarget.endsWith(path.sep) ? normTarget : `${normTarget}${path.sep}`;
      if (!normWt.startsWith(targetPrefix)) {
        throw createCliError('ERR_CLEANUP_DENIED', `发现越界 worktree 登记，已中止清理: ${wtPath}`);
      }
      const rm = runGit(repo, ['worktree', 'remove', '--force', wtPath], gitEnv, { allowFail: true });
      if (rm.status === 0) removedWorktrees += 1;
    }
  }

  fs.rmSync(resolvedTarget, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  if (fs.existsSync(resolvedTarget)) {
    throw createCliError('ERR_CLEANUP_INCOMPLETE', `清理后目录仍存在（可能文件被占用）: ${resolvedTarget}`);
  }
  return { cleaned: true, alreadyAbsent: false, target: resolvedTarget, removedWorktrees };
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runCallerTests(repoDir, fixturesPath = null) {
  const args = [path.join(repoDir, 'tests', 'caller.test.mjs'), '--json'];
  if (fixturesPath) args.push('--fixtures', fixturesPath);
  const res = spawnSync(process.execPath, args, {
    cwd: repoDir,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 20000,
  });
  let parsed = null;
  try {
    parsed = res.stdout ? JSON.parse(res.stdout) : null;
  } catch {
    parsed = null;
  }
  return {
    exitCode: res.status,
    parsed,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
  };
}

async function observeCasesInRepo(repoDir, reviewCases) {
  const paginationFile = path.join(repoDir, 'src', 'pagination.mjs');
  if (!fs.existsSync(paginationFile)) {
    throw createCliError('ERR_MISSING_IMPLEMENTATION', `缺少实现文件: ${paginationFile}`);
  }
  const cacheBust = `?t=${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const mod = await import(`${pathToFileURL(paginationFile).href}${cacheBust}`);
  if (typeof mod.parseLimit !== 'function') {
    throw createCliError('ERR_MISSING_EXPORT', 'src/pagination.mjs 未导出 parseLimit 函数');
  }
  const observations = [];
  for (const tc of reviewCases) {
    try {
      const value = mod.parseLimit(structuredClone(tc.query));
      observations.push({
        id: tc.id,
        query: tc.query,
        outcome: 'returned',
        value,
        error: null,
      });
    } catch (err) {
      observations.push({
        id: tc.id,
        query: tc.query,
        outcome: 'threw',
        value: null,
        error: {
          name: err?.name ?? 'Error',
          code: err?.code ?? null,
          message: err?.message ?? String(err),
        },
      });
    }
  }
  return observations;
}

function buildV2Cases(baseCases, reviewCases, policy) {
  if (!VALID_POLICIES.has(policy)) {
    throw createCliError('ERR_INVALID_POLICY', `非法决定策略: ${policy}（可选: ${[...VALID_POLICIES].join(', ')}）`);
  }
  const merged = baseCases.map((c) => structuredClone(c));
  const seen = new Set(merged.map((c) => c.id));
  for (const rc of reviewCases) {
    if (seen.has(rc.id)) {
      throw createCliError('ERR_DUPLICATE_CASE_ID', `V2 用例 ID 重复: ${rc.id}`);
    }
    seen.add(rc.id);
    const limitVal = rc?.query?.limit;
    let expected;
    if (policy === 'strict_reject') {
      expected = { invalid: true };
    } else if (policy === 'empty_fallback_20') {
      expected = limitVal === '' ? { value: 20 } : { invalid: true };
    } else {
      // trim_empty_fallback_20
      expected = typeof limitVal === 'string' && limitVal.trim() === '' ? { value: 20 } : { invalid: true };
    }
    merged.push({
      id: rc.id,
      query: structuredClone(rc.query),
      expected,
    });
  }
  return merged;
}

function policyContractNote(policy) {
  switch (policy) {
    case 'strict_reject':
      return '契约 V2（strict_reject）：limit 为空字符串 "" 或纯空格字符串（trim 后为空）时，均视为非法输入，必须抛出 code 为 ERR_INVALID_LIMIT 的 Error。';
    case 'empty_fallback_20':
      return '契约 V2（empty_fallback_20）：limit 严格等于空字符串 "" 时按缺省回退为 20；纯空格等其他非空空白字符串视为非法输入，必须抛出 code 为 ERR_INVALID_LIMIT 的 Error。';
    case 'trim_empty_fallback_20':
      return '契约 V2（trim_empty_fallback_20）：limit 为空字符串 "" 或仅包含空白字符（trim 后为空）时，均按缺省回退为 20。';
    default:
      return '';
  }
}

function readJsonFile(filePath, label) {
  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved)) {
    throw createCliError('ERR_FILE_NOT_FOUND', `${label} 文件不存在: ${resolved}`);
  }
  try {
    return JSON.parse(fs.readFileSync(resolved, 'utf8'));
  } catch (err) {
    throw createCliError('ERR_JSON_PARSE', `${label} JSON 解析失败: ${err.message}`);
  }
}

async function handleSubcommand(subcommand, flags) {
  const { config, configDir } = loadConfig(asString(flags.config, 'config'));
  const needsAuth = !['observe-review', 'verify-v2', 'cleanup'].includes(subcommand);
  const auth = needsAuth ? resolveClientAuth(config, flags) : null;

  switch (subcommand) {
    case 'nodes': {
      const res = await httpJson(auth, 'GET', '/v1/nodes');
      return res.data;
    }

    case 'delegate': {
      const body = {
        requestId: asString(flags['request-id'], 'request-id', { required: true }),
        nodeId: asString(flags.node ?? flags['node-id'], 'node', { required: true }),
        repoId: asString(flags['repo-id'], 'repo-id', { required: true }),
        baseCommit: asString(flags['base-commit'], 'base-commit', { required: true }),
        objective: asString(flags.objective, 'objective', { required: true }),
      };
      const optMap = [
        ['task-id', 'taskId'],
        ['parent-task-id', 'parentTaskId'],
        ['root-task-id', 'rootTaskId'],
        ['project-id', 'projectId'],
        ['offline-policy', 'offlinePolicy'],
        ['contract-version', 'contractVersion'],
        ['vendor', 'vendor'],
        ['model', 'model'],
        ['branch', 'branch'],
        ['test-bundle-id', 'testBundleId'],
        ['test-commit', 'testCommit'],
        ['decision-id', 'decisionId'],
        ['mock-fault', 'mockFault'],
      ];
      for (const [flagName, bodyKey] of optMap) {
        const val = asString(flags[flagName], flagName);
        if (val !== undefined) body[bodyKey] = val;
      }
      const timeoutMs = asInt(flags['timeout-ms'], 'timeout-ms');
      if (timeoutMs !== undefined) body.timeoutMs = timeoutMs;
      const maxAttempts = asInt(flags['max-attempts'], 'max-attempts');
      if (maxAttempts !== undefined) body.maxAttempts = maxAttempts;
      const expectedFiles = asString(flags['expected-files'], 'expected-files');
      if (expectedFiles !== undefined) {
        body.expectedFiles = expectedFiles.split(',').map((s) => s.trim()).filter(Boolean);
      }
      const allowedModels = asString(flags['allowed-models'], 'allowed-models');
      if (allowedModels !== undefined) {
        body.allowedModels = allowedModels.split(',').map((s) => s.trim()).filter(Boolean);
      }
      if (body.offlinePolicy && !['reject', 'queue'].includes(body.offlinePolicy)) {
        throw createCliError('ERR_INVALID_ARGS', `--offline-policy 仅支持 reject 或 queue`);
      }
      const res = await httpJson(auth, 'POST', '/v1/delegate', body);
      return res.data;
    }

    case 'task': {
      const taskId = asString(flags['task-id'], 'task-id', { required: true });
      const res = await httpJson(auth, 'GET', `/v1/tasks/${encodeURIComponent(taskId)}`);
      return res.data;
    }

    case 'result': {
      const taskId = asString(flags['task-id'], 'task-id', { required: true });
      const res = await httpJson(auth, 'GET', `/v1/tasks/${encodeURIComponent(taskId)}/result`);
      return res.data;
    }

    case 'message': {
      const body = {
        taskId: asString(flags['task-id'], 'task-id', { required: true }),
        messageId: asString(flags['message-id'], 'message-id', { required: true }),
        to: asString(flags.to, 'to', { required: true }),
        content: asString(flags.body ?? flags.content, 'body', { required: true }),
      };
      const optMap = [
        ['request-id', 'requestId'],
        ['reply-to', 'replyTo'],
        ['contract-version', 'contractVersion'],
        ['kind', 'kind'],
      ];
      for (const [flagName, bodyKey] of optMap) {
        const val = asString(flags[flagName], flagName);
        if (val !== undefined) body[bodyKey] = val;
      }
      const commitSha = asString(flags['commit-sha'] ?? flags['commit-ref'], 'commit-sha');
      if (commitSha !== undefined) body.commitRef = commitSha;
      const res = await httpJson(auth, 'POST', '/v1/messages', body);
      return res.data;
    }

    case 'fetch-delivery': {
      const bundleId = asString(flags['bundle-id'], 'bundle-id', { required: true });
      const repoDir = path.resolve(asString(flags.repo, 'repo', { required: true }));
      const expectedCommit = asString(flags['expected-commit'], 'expected-commit');
      const expectedSha256 = asString(flags['expected-sha256'], 'expected-sha256');
      const targetRef = asString(flags['target-ref'], 'target-ref') ?? `refs/fleet/bundles/${bundleId.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
      const worktreeDir = asString(flags.worktree, 'worktree');
      const keepBundleFile = asString(flags.out, 'out');

      if (!fs.existsSync(repoDir)) {
        throw createCliError('ERR_REPO_NOT_FOUND', `目标仓库不存在: ${repoDir}`);
      }
      if (expectedCommit && !COMMIT_SHA_RE.test(expectedCommit)) {
        throw createCliError('ERR_INVALID_COMMIT', `--expected-commit 必须是 40 位 SHA: ${expectedCommit}`);
      }

      const downloaded = await httpDownload(auth, `/v1/bundles/${encodeURIComponent(bundleId)}`);
      const actualSha = sha256Buffer(downloaded.bytes);
      const wantSha = (expectedSha256 ?? downloaded.sha256 ?? '').toLowerCase();
      if (wantSha && actualSha.toLowerCase() !== wantSha) {
        throw createCliError('ERR_BUNDLE_SHA_MISMATCH', `bundle SHA-256 校验失败: expected=${wantSha}, actual=${actualSha}`);
      }

      let tmpDir = null;
      const bundlePath = keepBundleFile
        ? path.resolve(keepBundleFile)
        : path.join((tmpDir = makeTempDir('fleet-bundle-')), `${bundleId.replace(/[^a-zA-Z0-9._-]/g, '_')}.bundle`);
      try {
        fs.mkdirSync(path.dirname(bundlePath), { recursive: true });
        fs.writeFileSync(bundlePath, downloaded.bytes);

        const gitEnv = buildCleanGitEnv();
        const verifyRes = runGit(repoDir, ['bundle', 'verify', bundlePath], gitEnv, { allowFail: true });
        if (verifyRes.status !== 0) {
          throw createCliError('ERR_BUNDLE_VERIFY_FAILED', `git bundle verify 失败: ${verifyRes.stderr || verifyRes.stdout}`);
        }
        const headsRes = runGit(repoDir, ['bundle', 'list-heads', bundlePath], gitEnv);
        const headLines = headsRes.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
        if (headLines.length === 0) {
          throw createCliError('ERR_BUNDLE_EMPTY', 'bundle 内不包含任何引用');
        }
        let sourceRef = downloaded.ref ?? null;
        if (!sourceRef) {
          const matched = expectedCommit
            ? headLines.find((l) => l.toLowerCase().startsWith(expectedCommit.toLowerCase()))
            : headLines[0];
          const chosen = matched ?? headLines[0];
          sourceRef = chosen.split(/\s+/)[1];
        }
        runGit(repoDir, ['fetch', '--force', bundlePath, `${sourceRef}:${targetRef}`], gitEnv);
        const fetchedCommit = runGit(repoDir, ['rev-parse', '--verify', targetRef], gitEnv).stdout.trim();
        const wantCommit = (expectedCommit ?? downloaded.commitSha ?? '').toLowerCase();
        if (wantCommit && fetchedCommit.toLowerCase() !== wantCommit) {
          throw createCliError('ERR_COMMIT_MISMATCH', `fetch 后提交不匹配: expected=${wantCommit}, actual=${fetchedCommit}`);
        }

        let createdWorktree = null;
        if (worktreeDir) {
          const resolvedWt = path.resolve(worktreeDir);
          if (fs.existsSync(resolvedWt)) {
            throw createCliError('ERR_WORKTREE_EXISTS', `目标 worktree 已存在: ${resolvedWt}`);
          }
          fs.mkdirSync(path.dirname(resolvedWt), { recursive: true });
          runGit(repoDir, ['worktree', 'add', '--detach', resolvedWt, fetchedCommit], gitEnv);
          createdWorktree = resolvedWt;
        }

        return {
          ok: true,
          bundleId,
          sha256: actualSha,
          sizeBytes: downloaded.bytes.length,
          sourceRef,
          targetRef,
          commitSha: fetchedCommit,
          worktreeDir: createdWorktree,
          bundlePath: keepBundleFile ? bundlePath : null,
        };
      } finally {
        if (tmpDir) {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        }
      }
    }

    case 'observe-review': {
      const repoDir = path.resolve(asString(flags.repo, 'repo', { required: true }));
      const commitSha = asString(flags.commit, 'commit');
      const reviewCasesPath = asString(flags['review-cases'], 'review-cases');
      const skipPublic = asBool(flags['skip-public']);
      const outFile = asString(flags.out, 'out');

      if (!fs.existsSync(repoDir)) {
        throw createCliError('ERR_REPO_NOT_FOUND', `仓库不存在: ${repoDir}`);
      }
      if (commitSha && !COMMIT_SHA_RE.test(commitSha)) {
        throw createCliError('ERR_INVALID_COMMIT', `--commit 必须是 40 位 SHA: ${commitSha}`);
      }

      const gitEnv = buildCleanGitEnv();
      let tmpWorktree = null;
      let inspectDir = repoDir;
      try {
        if (commitSha) {
          tmpWorktree = path.join(makeTempDir('fleet-observe-'), 'wt');
          runGit(repoDir, ['worktree', 'add', '--detach', tmpWorktree, commitSha], gitEnv);
          inspectDir = tmpWorktree;
        }
        const observedCommit = runGit(inspectDir, ['rev-parse', '--verify', 'HEAD'], gitEnv).stdout.trim();
        let publicTest = null;
        if (!skipPublic) {
          const testRun = runCallerTests(inspectDir);
          publicTest = {
            exitCode: testRun.exitCode,
            status: testRun.parsed?.status ?? null,
            discoveredCount: testRun.parsed?.discoveredCount ?? null,
            passedCount: testRun.parsed?.passedCount ?? null,
            mismatchCount: testRun.parsed?.mismatchCount ?? null,
            notImplementedCount: testRun.parsed?.notImplementedCount ?? null,
            harnessErrorCount: testRun.parsed?.harnessErrorCount ?? null,
          };
        }

        let reviewObservations = null;
        if (reviewCasesPath) {
          const reviewCases = readJsonFile(reviewCasesPath, 'review-cases');
          if (!Array.isArray(reviewCases) || reviewCases.length === 0) {
            throw createCliError('ERR_INVALID_REVIEW_CASES', 'review-cases 必须是非空数组');
          }
          reviewObservations = await observeCasesInRepo(inspectDir, reviewCases);
        }

        const report = {
          ok: true,
          commitSha: observedCommit,
          publicTest,
          reviewObservations,
          judged: false,
          note: '观察阶段仅记录实际输出，未决前不判 pass/fail。',
          observedAt: new Date().toISOString(),
        };
        if (outFile) {
          const resolvedOut = path.resolve(outFile);
          fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
          fs.writeFileSync(resolvedOut, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
        }
        return report;
      } finally {
        if (tmpWorktree) {
          runGit(repoDir, ['worktree', 'remove', '--force', tmpWorktree], gitEnv, { allowFail: true });
          fs.rmSync(path.dirname(tmpWorktree), { recursive: true, force: true });
        }
      }
    }

    case 'request-decision': {
      const taskId = asString(flags['task-id'], 'task-id', { required: true });
      const summary = asString(flags.summary ?? flags.reason, 'summary', { required: true });
      const attemptId = asString(flags['attempt-id'], 'attempt-id');
      const implCommit = asString(flags['impl-commit'], 'impl-commit');
      const decisionId = asString(flags['decision-id'], 'decision-id');
      const requestId = asString(flags['request-id'], 'request-id');
      const obsFile = asString(flags['observations-file'], 'observations-file');
      const optionsFile = asString(flags['options-file'], 'options-file');

      const options = optionsFile
        ? readJsonFile(optionsFile, 'options-file')
        : ['strict_reject', 'empty_fallback_20', 'trim_empty_fallback_20'];
      const observations = obsFile ? readJsonFile(obsFile, 'observations-file') : null;

      const body = {
        taskId,
        reason: summary,
        summary,
        options,
        ...(attemptId ? { attemptId } : {}),
        ...(implCommit ? { implCommit } : {}),
        ...(decisionId ? { decisionId } : {}),
        ...(requestId ? { requestId } : {}),
        ...(observations !== null ? { observations } : {}),
      };
      const res = await httpJson(auth, 'POST', '/v1/human-decisions', body);
      return res.data;
    }

    case 'decisions': {
      const qs = new URLSearchParams();
      const taskId = asString(flags['task-id'], 'task-id');
      const status = asString(flags.status, 'status');
      if (taskId) qs.set('taskId', taskId);
      if (status) qs.set('status', status);
      const suffix = qs.toString() ? `?${qs.toString()}` : '';
      const res = await httpJson(auth, 'GET', `/v1/human-decisions${suffix}`);
      return res.data;
    }

    case 'decide': {
      const decisionId = asString(flags['decision-id'], 'decision-id', { required: true });
      const taskId = asString(flags['task-id'], 'task-id');
      const attemptId = asString(flags['attempt-id'], 'attempt-id');
      const implCommit = asString(flags['impl-commit'], 'impl-commit');
      const expectedVersion = asInt(flags['expected-version'], 'expected-version');
      const policy = asString(flags.policy, 'policy', { required: true });
      const rationale = asString(flags.rationale, 'rationale', { required: true });
      const requestId = asString(flags['request-id'], 'request-id', { required: true });
      const mode = asString(flags.mode, 'mode') ?? 'ai_simulator';

      if (!VALID_POLICIES.has(policy)) {
        throw createCliError('ERR_INVALID_POLICY', `非法决定策略: ${policy}`);
      }
      if (!['ai_simulator', 'script_replay'].includes(mode)) {
        throw createCliError('ERR_INVALID_ARGS', `--mode 仅支持 ai_simulator 或 script_replay`);
      }
      const body = {
        requestId,
        policy,
        rationale,
        mode,
        ...(taskId ? { taskId } : {}),
        ...(attemptId ? { attemptId } : {}),
        ...(implCommit ? { implCommit } : {}),
        ...(expectedVersion !== undefined ? { expectedVersion } : {}),
      };
      const res = await httpJson(auth, 'POST', `/v1/human-decisions/${encodeURIComponent(decisionId)}/resolve`, body);
      return res.data;
    }

    case 'publish-test-v2': {
      const repoDir = path.resolve(asString(flags.repo, 'repo', { required: true }));
      const policy = asString(flags.policy, 'policy', { required: true });
      const reviewCasesPath = asString(flags['review-cases'], 'review-cases', { required: true });
      const baseCommit = asString(flags['base-commit'], 'base-commit');
      const branch = asString(flags.branch, 'branch') ?? `codex/test-v2-${crypto.randomBytes(4).toString('hex')}`;
      const taskId = asString(flags['task-id'], 'task-id', { required: true });
      const attemptId = asString(flags['attempt-id'], 'attempt-id');
      const projectId = asString(flags['project-id'], 'project-id') ?? config.projectId;
      const keepWorktree = asBool(flags['keep-worktree']);
      const bundleOut = asString(flags.out, 'out');

      if (!VALID_POLICIES.has(policy)) {
        throw createCliError('ERR_INVALID_POLICY', `非法决定策略: ${policy}`);
      }
      if (!fs.existsSync(repoDir)) {
        throw createCliError('ERR_REPO_NOT_FOUND', `仓库不存在: ${repoDir}`);
      }
      if (baseCommit && !COMMIT_SHA_RE.test(baseCommit)) {
        throw createCliError('ERR_INVALID_COMMIT', `--base-commit 必须是 40 位 SHA: ${baseCommit}`);
      }

      const reviewCases = readJsonFile(reviewCasesPath, 'review-cases');
      if (!Array.isArray(reviewCases) || reviewCases.length === 0) {
        throw createCliError('ERR_INVALID_REVIEW_CASES', 'review-cases 必须是非空数组');
      }

      const gitEnv = buildCleanGitEnv();
      const baseRef = baseCommit ?? runGit(repoDir, ['rev-parse', '--verify', 'HEAD'], gitEnv).stdout.trim();
      const tmpRoot = makeTempDir('fleet-t2-');
      const wtDir = path.join(tmpRoot, 'wt');
      try {
        runGit(repoDir, ['worktree', 'add', '-b', branch, wtDir, baseRef], gitEnv);
        const casesFile = path.join(wtDir, 'fixtures', 'cases.json');
        const baseCases = readJsonFile(casesFile, 'fixtures/cases.json');
        const v2Cases = buildV2Cases(baseCases, reviewCases, policy);
        fs.writeFileSync(casesFile, `${JSON.stringify(v2Cases, null, 2)}\n`, 'utf8');

        const agentsFile = path.join(wtDir, 'AGENTS.md');
        const prevAgents = fs.existsSync(agentsFile) ? fs.readFileSync(agentsFile, 'utf8') : '';
        const note = `\n\n## 契约 V2 补充决定\n\n${policyContractNote(policy)}\n`;
        fs.writeFileSync(agentsFile, `${prevAgents.trimEnd()}${note}`, 'utf8');

        // 严禁修改实现 src/pagination.mjs
        const changed = runGit(wtDir, ['diff', '--name-only'], gitEnv).stdout
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean);
        if (changed.some((f) => f.replace(/\\/g, '/') === 'src/pagination.mjs')) {
          throw createCliError('ERR_IMPL_MODIFIED_IN_T2', 'publish-test-v2 禁止修改 src/pagination.mjs');
        }

        runGit(wtDir, ['config', '--local', 'user.name', 'Fleet Initiator A'], gitEnv);
        runGit(wtDir, ['config', '--local', 'user.email', 'initiator-a@invalid.example'], gitEnv);
        runGit(wtDir, ['config', '--local', 'commit.gpgSign', 'false'], gitEnv);
        runGit(wtDir, ['add', 'fixtures/cases.json', 'AGENTS.md'], gitEnv);
        runGit(wtDir, ['commit', '--quiet', '-m', `test(v2): contract update (${policy})`], gitEnv);
        const testCommit = runGit(wtDir, ['rev-parse', '--verify', 'HEAD'], gitEnv).stdout.trim();
        const fullRef = `refs/heads/${branch}`;

        const bundlePath = bundleOut ? path.resolve(bundleOut) : path.join(tmpRoot, 't2.bundle');
        fs.mkdirSync(path.dirname(bundlePath), { recursive: true });
        runGit(wtDir, ['bundle', 'create', bundlePath, fullRef], gitEnv);
        const bundleBuf = fs.readFileSync(bundlePath);
        const sha256 = sha256Buffer(bundleBuf);

        // 上传到协调器 POST /v1/bundles（对齐契约 kind: 'impl'|'test'|'base'）
        const uploadRes = await httpJson(auth, 'POST', '/v1/bundles', {
          ...(projectId ? { projectId } : {}),
          taskId,
          ...(attemptId ? { attemptId } : {}),
          kind: 'test',
          ref: fullRef,
          commitSha: testCommit,
          baseCommit: baseRef,
          sha256,
          contentBase64: bundleBuf.toString('base64'),
        });
        const bundleId = uploadRes.data?.bundleId ?? uploadRes.data?.bundle?.bundleId ?? null;

        return {
          ok: true,
          testCommit,
          baseCommit: baseRef,
          branch,
          ref: fullRef,
          bundleId,
          sha256,
          sizeBytes: bundleBuf.length,
          policy,
          caseCount: v2Cases.length,
          bundlePath: bundleOut ? bundlePath : null,
          upload: uploadRes.data,
        };
      } finally {
        if (!keepWorktree) {
          runGit(repoDir, ['worktree', 'remove', '--force', wtDir], gitEnv, { allowFail: true });
          fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
      }
    }

    case 'verify-v2': {
      const repoDir = path.resolve(asString(flags.repo, 'repo', { required: true }));
      const implCommit = asString(flags['impl-commit'], 'impl-commit', { required: true });
      const testCommit = asString(flags['test-commit'], 'test-commit', { required: true });
      const compareCommit = asString(flags['compare-commit'], 'compare-commit');
      const customWt = asString(flags.worktree, 'worktree');
      const keepWorktree = asBool(flags['keep-worktree']);
      const testFilesRaw = asString(flags['test-files'], 'test-files') ?? 'fixtures/cases.json,AGENTS.md';
      const testFiles = testFilesRaw.split(',').map((s) => s.trim()).filter(Boolean);

      if (!COMMIT_SHA_RE.test(implCommit)) {
        throw createCliError('ERR_INVALID_COMMIT', `--impl-commit 必须是 40 位 SHA: ${implCommit}`);
      }
      if (!COMMIT_SHA_RE.test(testCommit)) {
        throw createCliError('ERR_INVALID_COMMIT', `--test-commit 必须是 40 位 SHA: ${testCommit}`);
      }

      const gitEnv = buildCleanGitEnv();
      let tmpRoot = null;
      const wtDir = customWt
        ? path.resolve(customWt)
        : path.join((tmpRoot = makeTempDir('fleet-verify-v2-')), 'wt');
      try {
        runGit(repoDir, ['worktree', 'add', '--detach', wtDir, implCommit], gitEnv);
        const implBlobBefore = runGit(wtDir, ['rev-parse', 'HEAD:src/pagination.mjs'], gitEnv).stdout.trim();

        runGit(wtDir, ['checkout', testCommit, '--', ...testFiles], gitEnv);
        const implBlobAfter = runGit(wtDir, ['rev-parse', 'HEAD:src/pagination.mjs'], gitEnv).stdout.trim();
        const implUnchanged = implBlobBefore === implBlobAfter &&
          runGit(wtDir, ['diff', '--name-only', '--', 'src/pagination.mjs'], gitEnv).stdout.trim() === '';
        if (!implUnchanged) {
          throw createCliError('ERR_IMPL_CLOBBERED', 'verify-v2 组合测试文件时意外改动了 src/pagination.mjs');
        }

        const testRun = runCallerTests(wtDir);
        let diffStat = null;
        if (compareCommit && COMMIT_SHA_RE.test(compareCommit)) {
          diffStat = runGit(repoDir, ['diff', '--stat', `${compareCommit}..${implCommit}`], gitEnv).stdout;
        }
        return {
          ok: testRun.exitCode === 0,
          implCommit,
          testCommit,
          compareCommit: compareCommit ?? null,
          testFiles,
          implBlobSha: implBlobAfter,
          diffStat,
          exitCode: testRun.exitCode,
          testReport: testRun.parsed ?? { rawStdout: testRun.stdout, rawStderr: testRun.stderr },
        };
      } finally {
        if (!keepWorktree && !customWt) {
          runGit(repoDir, ['worktree', 'remove', '--force', wtDir], gitEnv, { allowFail: true });
          if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
      }
    }

    case 'cancel': {
      const taskId = asString(flags['task-id'], 'task-id', { required: true });
      const attemptId = asString(flags['attempt-id'], 'attempt-id', { required: true });
      const requestId = asString(flags['request-id'], 'request-id') ?? `cancel-${crypto.randomBytes(6).toString('hex')}`;
      const reason = asString(flags.reason, 'reason') ?? 'requested_cancel';
      const stopConfirmed = flags['stop-confirmed'] !== undefined ? asBool(flags['stop-confirmed']) : undefined;
      const body = {
        requestId,
        attemptId,
        reason,
        ...(stopConfirmed !== undefined ? { stopConfirmed } : {}),
      };
      const res = await httpJson(auth, 'POST', `/v1/tasks/${encodeURIComponent(taskId)}/cancel`, body);
      return res.data;
    }

    case 'cleanup': {
      const target = asString(flags.target, 'target', { required: true });
      const allowedRoot = asString(flags['allowed-root'], 'allowed-root')
        ?? (config.allowedCleanupRoot ? path.resolve(configDir, config.allowedCleanupRoot) : path.resolve('.local'));
      return safeRemoveTree(target, allowedRoot);
    }

    default:
      throw createCliError('ERR_UNKNOWN_SUBCOMMAND', `未知子命令: ${subcommand}`);
  }
}

function printHelp() {
  process.stdout.write(`用法:
  node ./fleet-cli.mjs <subcommand> [--config <path>] [--url <url>] [--token-env <NAME>] [options] [--json]

子命令:
  nodes              列出可用节点与能力
  delegate           派工 (--request-id --node --repo-id --base-commit --objective [--task-id --parent-task-id --root-task-id --offline-policy reject|queue --contract-version --vendor --model --branch --test-bundle-id --decision-id --expected-files --timeout-ms --max-attempts --allowed-models --mock-fault])
  task               查任务详情/尝试/消息/待决事项 (--task-id)
  result             查交付结果 (--task-id)
  message            发送消息 (--task-id --message-id --to --body [--contract-version --commit-sha --reply-to --kind --request-id])
  fetch-delivery     下载并校验 Git bundle (--bundle-id --repo [--expected-commit --expected-sha256 --target-ref --worktree --out])
  observe-review     观察公开用例与外部 review 用例输出，未决不判 pass/fail (--repo [--commit --review-cases --skip-public --out])
  request-decision   提交待决事项 (--task-id --summary [--attempt-id --impl-commit --observations-file --options-file --decision-id --request-id])
  decisions          列出待决/已决事项 ([--task-id --status])
  decide             AI 模拟人工决定操作者专用 (--decision-id --policy --rationale --request-id [--task-id --attempt-id --impl-commit --expected-version --mode ai_simulator|script_replay])
  publish-test-v2    生成契约 V2 测试提交 T2 并上传 bundle (--task-id --repo --policy --review-cases [--attempt-id --project-id --base-commit --branch --out --keep-worktree])
  verify-v2          组合 H2 与 T2 到独立 worktree 运行完整 10 条用例 (--repo --impl-commit --test-commit [--compare-commit --worktree --keep-worktree --test-files])
  cancel             请求取消任务 (--task-id --attempt-id [--stop-confirmed --reason --request-id])
  cleanup            安全清理运行目录 (--target [--allowed-root])
`);
}

async function main() {
  let parsed;
  try {
    parsed = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`错误: ${err.message}\n`);
    process.exitCode = 1;
    return;
  }

  const jsonMode = asBool(parsed.flags.json);
  if (parsed.flags.help || !parsed.subcommand) {
    printHelp();
    if (!parsed.flags.help) process.exitCode = 1;
    return;
  }

  try {
    const out = await handleSubcommand(parsed.subcommand, parsed.flags);
    if (jsonMode) {
      process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
    } else {
      process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
    }
    if (parsed.subcommand === 'verify-v2' && out.ok === false) {
      process.exitCode = out.exitCode || 1;
    }
  } catch (err) {
    const payload = {
      ok: false,
      ...(err.status !== undefined ? { status: err.status } : {}),
      error: {
        code: err.code ?? 'ERR_CLI_FAILED',
        message: err.message,
        ...(err.details !== undefined ? { details: err.details } : {}),
      },
    };
    if (jsonMode) {
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    } else {
      process.stderr.write(`[fleet-cli] ${payload.error.code}${err.status ? ` (HTTP ${err.status})` : ''}: ${payload.error.message}\n`);
    }
    process.exitCode = 1;
  }
}

const isEntry =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntry) {
  main();
}
