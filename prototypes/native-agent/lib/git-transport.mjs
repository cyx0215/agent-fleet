import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  isProtectedBranch,
  isValidCommitSha,
  isValidSha256,
} from './protocol.mjs';

const LOCAL_CLONE_GIT_CONFIG = [
  ['user.name', 'Fleet Node'],
  ['user.email', 'fleet-node@invalid.example'],
  ['commit.gpgSign', 'false'],
  ['core.hooksPath', 'disabled-hooks'],
  ['gc.auto', '0'],
  ['core.autocrlf', 'false'],
];

function createTransportError(code, message, details = undefined) {
  const err = new Error(message);
  err.code = code;
  if (details !== undefined) {
    err.details = details;
  }
  return err;
}

export function runGitCommand(repoDir, args = [], gitEnv = process.env) {
  const fullArgs = repoDir ? ['-C', repoDir, ...args.map(String)] : args.map(String);
  const res = spawnSync('git', fullArgs, {
    encoding: 'utf8',
    windowsHide: true,
    env: gitEnv,
  });
  if (res.error) {
    throw createTransportError(
      'ERR_GIT_EXEC_FAILED',
      `执行 git 失败 (git ${fullArgs.join(' ')}): ${res.error.message}`,
    );
  }
  return {
    status: res.status,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
    signal: res.signal,
  };
}

function runGitChecked(repoDir, args, gitEnv, code = 'ERR_GIT_FAILED', label = 'git') {
  const res = runGitCommand(repoDir, args, gitEnv);
  if (res.status !== 0) {
    throw createTransportError(
      code,
      `${label} 失败 (git ${args.join(' ')}, exit=${res.status}): ${res.stderr.trim() || res.stdout.trim()}`,
    );
  }
  return res.stdout;
}

export function computeFileSha256(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    throw createTransportError('ERR_BUNDLE_NOT_FOUND', '文件路径必须是非空字符串');
  }
  const resolved = path.resolve(filePath);
  let stat;
  try {
    stat = fs.lstatSync(resolved);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      throw createTransportError('ERR_BUNDLE_NOT_FOUND', `文件不存在: ${resolved}`);
    }
    throw createTransportError('ERR_BUNDLE_READ_FAILED', `无法读取文件状态: ${resolved} (${err.message})`);
  }
  if (!stat.isFile()) {
    throw createTransportError('ERR_BUNDLE_NOT_FOUND', `目标不是普通文件: ${resolved}`);
  }
  const data = fs.readFileSync(resolved);
  return crypto.createHash('sha256').update(data).digest('hex');
}

export function verifyArtifactDigest(filePath, expectedSha256) {
  if (!isValidSha256(expectedSha256)) {
    throw createTransportError(
      'ERR_BUNDLE_SHA_MISMATCH',
      `预期 SHA-256 格式非法: ${String(expectedSha256)}`,
    );
  }
  const normalizedExpected = expectedSha256.toLowerCase();
  const actualSha256 = computeFileSha256(filePath);
  if (actualSha256 !== normalizedExpected) {
    throw createTransportError(
      'ERR_BUNDLE_SHA_MISMATCH',
      `产物 SHA-256 不匹配: expected=${normalizedExpected}, actual=${actualSha256}`,
      { filePath: path.resolve(filePath), expectedSha256: normalizedExpected, actualSha256 },
    );
  }
  return {
    ok: true,
    filePath: path.resolve(filePath),
    sha256: actualSha256,
    sizeBytes: fs.statSync(path.resolve(filePath)).size,
  };
}

export function createGitBundle({
  repoDir,
  gitEnv = process.env,
  outputPath,
  ref,
  baseCommit = null,
} = {}) {
  if (typeof repoDir !== 'string' || !repoDir.trim()) {
    throw createTransportError('ERR_INVALID_REPO', 'repoDir 必须是非空字符串');
  }
  if (typeof outputPath !== 'string' || !outputPath.trim()) {
    throw createTransportError('ERR_INVALID_OUTPUT_PATH', 'outputPath 必须是非空字符串');
  }
  if (typeof ref !== 'string' || !ref.trim()) {
    throw createTransportError('ERR_INVALID_REF', 'ref 必须是非空字符串');
  }

  const resolvedRepo = path.resolve(repoDir);
  const resolvedOut = path.resolve(outputPath);
  const trimmedRef = ref.trim();

  const commitSha = runGitChecked(
    resolvedRepo,
    ['rev-parse', '--verify', `${trimmedRef}^{commit}`],
    gitEnv,
    'ERR_REF_NOT_FOUND',
    '解析引用提交',
  ).trim().toLowerCase();

  if (!isValidCommitSha(commitSha)) {
    throw createTransportError('ERR_COMMIT_MISMATCH', `解析到的提交哈希非法: ${commitSha}`);
  }

  let normalizedBase = null;
  let bundleArgs;
  if (baseCommit !== null && baseCommit !== undefined && String(baseCommit).trim() !== '') {
    normalizedBase = String(baseCommit).trim().toLowerCase();
    if (!isValidCommitSha(normalizedBase)) {
      throw createTransportError('ERR_INVALID_BASE_COMMIT', `baseCommit 格式非法: ${normalizedBase}`);
    }
    runGitChecked(
      resolvedRepo,
      ['cat-file', '-e', `${normalizedBase}^{commit}`],
      gitEnv,
      'ERR_BASE_COMMIT_MISSING',
      '校验 baseCommit 存在',
    );
    const ancRes = runGitCommand(
      resolvedRepo,
      ['merge-base', '--is-ancestor', normalizedBase, commitSha],
      gitEnv,
    );
    if (ancRes.status !== 0) {
      throw createTransportError(
        'ERR_BASE_NOT_ANCESTOR',
        `baseCommit ${normalizedBase} 不是目标提交 ${commitSha} 的祖先`,
      );
    }
    if (normalizedBase === commitSha) {
      // git bundle 不允许空提交范围，退回打包完整 ref
      bundleArgs = ['bundle', 'create', resolvedOut, trimmedRef];
    } else {
      bundleArgs = ['bundle', 'create', resolvedOut, `${normalizedBase}..${trimmedRef}`];
    }
  } else {
    bundleArgs = ['bundle', 'create', resolvedOut, trimmedRef];
  }

  fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
  if (fs.existsSync(resolvedOut)) {
    fs.rmSync(resolvedOut, { force: true });
  }

  runGitChecked(resolvedRepo, bundleArgs, gitEnv, 'ERR_BUNDLE_CREATE_FAILED', '创建 Git bundle');

  // 生成后立即在源仓库校验可解包性
  const verifyRes = runGitCommand(resolvedRepo, ['bundle', 'verify', resolvedOut], gitEnv);
  if (verifyRes.status !== 0) {
    throw createTransportError(
      'ERR_BUNDLE_VERIFY_FAILED',
      `生成的 bundle 校验失败: ${verifyRes.stderr.trim() || verifyRes.stdout.trim()}`,
    );
  }

  const stat = fs.statSync(resolvedOut);
  const sha256 = computeFileSha256(resolvedOut);

  return {
    bundlePath: resolvedOut,
    sha256,
    sizeBytes: stat.size,
    commitSha,
    baseCommit: normalizedBase,
    ref: trimmedRef,
  };
}

function parseBundleHeads(output) {
  const heads = [];
  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length >= 2 && isValidCommitSha(parts[0])) {
      heads.push({ commitSha: parts[0].toLowerCase(), ref: parts[1] });
    }
  }
  return heads;
}

export function verifyAndFetchBundle({
  repoDir,
  gitEnv = process.env,
  bundlePath,
  expectedSha256,
  expectedCommitSha,
  targetRef,
  ref = null,
} = {}) {
  if (typeof repoDir !== 'string' || !repoDir.trim()) {
    throw createTransportError('ERR_INVALID_REPO', 'repoDir 必须是非空字符串');
  }
  if (typeof targetRef !== 'string' || !targetRef.trim()) {
    throw createTransportError('ERR_INVALID_TARGET_REF', 'targetRef 必须是非空字符串');
  }
  if (isProtectedBranch(targetRef)) {
    throw createTransportError(
      'ERR_PROTECTED_BRANCH',
      `禁止通过 bundle fetch 直接覆盖受保护分支: ${targetRef}`,
    );
  }
  if (!isValidCommitSha(expectedCommitSha)) {
    throw createTransportError(
      'ERR_COMMIT_MISMATCH',
      `expectedCommitSha 必须是 40 位十六进制提交哈希: ${String(expectedCommitSha)}`,
    );
  }

  const resolvedRepo = path.resolve(repoDir);
  const resolvedBundle = path.resolve(bundlePath);
  const normalizedExpectedCommit = expectedCommitSha.toLowerCase();
  const trimmedTargetRef = targetRef.trim();

  // 1. 文件存在 + SHA-256 精确匹配
  const digest = verifyArtifactDigest(resolvedBundle, expectedSha256);

  // 2. git bundle verify
  const verifyRes = runGitCommand(resolvedRepo, ['bundle', 'verify', resolvedBundle], gitEnv);
  if (verifyRes.status !== 0) {
    throw createTransportError(
      'ERR_BUNDLE_VERIFY_FAILED',
      `git bundle verify 失败: ${verifyRes.stderr.trim() || verifyRes.stdout.trim()}`,
      { bundlePath: resolvedBundle, stdout: verifyRes.stdout.trim(), stderr: verifyRes.stderr.trim() },
    );
  }

  // 3. 解析 bundle 头部引用
  const headsOutput = runGitChecked(
    resolvedRepo,
    ['bundle', 'list-heads', resolvedBundle],
    gitEnv,
    'ERR_BUNDLE_VERIFY_FAILED',
    '读取 bundle refs',
  );
  const heads = parseBundleHeads(headsOutput);
  if (heads.length === 0) {
    throw createTransportError('ERR_BUNDLE_VERIFY_FAILED', 'bundle 不包含任何引用');
  }

  let selected = null;
  if (ref) {
    const wanted = ref.trim();
    selected = heads.find(
      (h) => h.ref === wanted || h.ref === `refs/heads/${wanted}` || h.ref.endsWith(`/${wanted}`),
    );
  }
  if (!selected) {
    selected = heads.find((h) => h.commitSha === normalizedExpectedCommit) ?? heads[0];
  }
  if (selected.commitSha !== normalizedExpectedCommit) {
    throw createTransportError(
      'ERR_COMMIT_MISMATCH',
      `bundle 头部提交与预期不一致: expected=${normalizedExpectedCommit}, actual=${selected.commitSha}`,
      { expectedCommitSha: normalizedExpectedCommit, actualCommitSha: selected.commitSha, ref: selected.ref },
    );
  }

  // 4. git fetch <bundlePath> +<sourceRef>:<targetRef>
  const fetchSpec = `+${selected.ref}:${trimmedTargetRef}`;
  runGitChecked(
    resolvedRepo,
    ['fetch', '--no-tags', '--quiet', resolvedBundle, fetchSpec],
    gitEnv,
    'ERR_BUNDLE_FETCH_FAILED',
    'fetch bundle',
  );

  // 5. 回读并严格验证目标提交
  const resolvedCommit = runGitChecked(
    resolvedRepo,
    ['rev-parse', '--verify', `${trimmedTargetRef}^{commit}`],
    gitEnv,
    'ERR_COMMIT_MISMATCH',
    '校验目标引用提交',
  ).trim().toLowerCase();

  if (resolvedCommit !== normalizedExpectedCommit) {
    throw createTransportError(
      'ERR_COMMIT_MISMATCH',
      `fetch 后提交哈希与预期不一致: expected=${normalizedExpectedCommit}, actual=${resolvedCommit}`,
      { expectedCommitSha: normalizedExpectedCommit, actualCommitSha: resolvedCommit, targetRef: trimmedTargetRef },
    );
  }

  return {
    bundlePath: resolvedBundle,
    sha256: digest.sha256,
    sizeBytes: digest.sizeBytes,
    commitSha: resolvedCommit,
    sourceRef: selected.ref,
    targetRef: trimmedTargetRef,
  };
}

export function initRepoFromOrigin({
  originBundleOrBarePath,
  repoDir,
  branchName,
  gitEnv = process.env,
} = {}) {
  if (typeof originBundleOrBarePath !== 'string' || !originBundleOrBarePath.trim()) {
    throw createTransportError('ERR_INVALID_ORIGIN', 'originBundleOrBarePath 必须是非空字符串');
  }
  if (typeof repoDir !== 'string' || !repoDir.trim()) {
    throw createTransportError('ERR_INVALID_REPO', 'repoDir 必须是非空字符串');
  }
  const resolvedOrigin = path.resolve(originBundleOrBarePath);
  if (!fs.existsSync(resolvedOrigin)) {
    throw createTransportError('ERR_ORIGIN_NOT_FOUND', `基准源不存在: ${resolvedOrigin}`);
  }
  const resolvedRepo = path.resolve(repoDir);
  if (fs.existsSync(resolvedRepo)) {
    throw createTransportError('ERR_REPO_ALREADY_EXISTS', `目标仓库目录已存在: ${resolvedRepo}`);
  }

  fs.mkdirSync(path.dirname(resolvedRepo), { recursive: true });
  runGitChecked(
    null,
    ['clone', '--no-hardlinks', '--quiet', ...(branchName ? ['--branch', branchName] : []), resolvedOrigin, resolvedRepo],
    gitEnv,
    'ERR_GIT_CLONE_FAILED',
    'clone 基准源',
  );

  for (const [key, value] of LOCAL_CLONE_GIT_CONFIG) {
    runGitChecked(
      resolvedRepo,
      ['config', '--local', key, value],
      gitEnv,
      'ERR_GIT_CONFIG_FAILED',
      `设置本地配置 ${key}`,
    );
  }

  const baselineCommit = runGitChecked(
    resolvedRepo,
    ['rev-parse', '--verify', 'HEAD'],
    gitEnv,
    'ERR_REV_PARSE_FAILED',
    '读取基准 HEAD',
  ).trim().toLowerCase();

  const branch = runGitChecked(
    resolvedRepo,
    ['branch', '--show-current'],
    gitEnv,
    'ERR_REV_PARSE_FAILED',
    '读取当前分支',
  ).trim();

  return {
    repoDir: resolvedRepo,
    baselineCommit,
    branch: branch || null,
  };
}

export function createAttemptWorktree({
  repoDir,
  worktreeDir,
  branchName,
  baseCommit,
  gitEnv = process.env,
} = {}) {
  if (typeof repoDir !== 'string' || !repoDir.trim()) {
    throw createTransportError('ERR_INVALID_REPO', 'repoDir 必须是非空字符串');
  }
  if (typeof worktreeDir !== 'string' || !worktreeDir.trim()) {
    throw createTransportError('ERR_INVALID_WORKTREE', 'worktreeDir 必须是非空字符串');
  }
  if (typeof branchName !== 'string' || !branchName.trim()) {
    throw createTransportError('ERR_INVALID_BRANCH', 'branchName 必须是非空字符串');
  }
  const trimmedBranch = branchName.trim();
  if (isProtectedBranch(trimmedBranch)) {
    throw createTransportError(
      'ERR_PROTECTED_BRANCH',
      `禁止直接向受保护分支创建写入工作树: ${trimmedBranch}`,
    );
  }
  if (!isValidCommitSha(baseCommit)) {
    throw createTransportError(
      'ERR_INVALID_BASE_COMMIT',
      `baseCommit 必须是 40 位十六进制提交哈希: ${String(baseCommit)}`,
    );
  }

  const resolvedRepo = path.resolve(repoDir);
  const resolvedWorktree = path.resolve(worktreeDir);
  const normalizedBase = baseCommit.toLowerCase();

  // 启动前严格校验 baseCommit 存在，绝不回退本地 HEAD
  const checkRes = runGitCommand(
    resolvedRepo,
    ['cat-file', '-e', `${normalizedBase}^{commit}`],
    gitEnv,
  );
  if (checkRes.status !== 0) {
    throw createTransportError(
      'ERR_BASE_COMMIT_MISSING',
      `仓库中缺少指定的 baseCommit: ${normalizedBase}（拒绝回退本地 HEAD）`,
      { repoDir: resolvedRepo, baseCommit: normalizedBase },
    );
  }

  // 检查目标分支名是否已存在
  const refCheck = runGitCommand(
    resolvedRepo,
    ['show-ref', '--verify', '--quiet', `refs/heads/${trimmedBranch}`],
    gitEnv,
  );
  if (refCheck.status === 0) {
    throw createTransportError(
      'ERR_BRANCH_EXISTS',
      `目标分支已存在: ${trimmedBranch}（请为新尝试使用唯一分支名）`,
    );
  }

  fs.mkdirSync(path.dirname(resolvedWorktree), { recursive: true });
  runGitChecked(
    resolvedRepo,
    ['worktree', 'add', '--quiet', '-b', trimmedBranch, resolvedWorktree, normalizedBase],
    gitEnv,
    'ERR_WORKTREE_CREATE_FAILED',
    '创建尝试 worktree',
  );

  for (const [key, value] of LOCAL_CLONE_GIT_CONFIG) {
    runGitChecked(
      resolvedWorktree,
      ['config', '--local', key, value],
      gitEnv,
      'ERR_GIT_CONFIG_FAILED',
      `设置工作树配置 ${key}`,
    );
  }

  const verifiedHead = runGitChecked(
    resolvedWorktree,
    ['rev-parse', '--verify', 'HEAD'],
    gitEnv,
    'ERR_COMMIT_MISMATCH',
    '校验工作树 HEAD',
  ).trim().toLowerCase();

  if (verifiedHead !== normalizedBase) {
    throw createTransportError(
      'ERR_COMMIT_MISMATCH',
      `新工作树 HEAD 与 baseCommit 不一致: expected=${normalizedBase}, actual=${verifiedHead}`,
    );
  }

  return {
    worktreeDir: resolvedWorktree,
    branchName: trimmedBranch,
    baseCommit: normalizedBase,
  };
}

export function removeAttemptWorktree({
  repoDir,
  worktreeDir,
  gitEnv = process.env,
  force = true,
} = {}) {
  if (typeof repoDir !== 'string' || !repoDir.trim()) {
    throw createTransportError('ERR_INVALID_REPO', 'repoDir 必须是非空字符串');
  }
  if (typeof worktreeDir !== 'string' || !worktreeDir.trim()) {
    throw createTransportError('ERR_INVALID_WORKTREE', 'worktreeDir 必须是非空字符串');
  }
  const resolvedRepo = path.resolve(repoDir);
  const resolvedWorktree = path.resolve(worktreeDir);
  if (!fs.existsSync(resolvedRepo)) {
    return { removed: false, worktreeDir: resolvedWorktree, reason: 'repo_missing' };
  }

  const args = ['worktree', 'remove'];
  if (force) args.push('--force');
  args.push(resolvedWorktree);

  const res = runGitCommand(resolvedRepo, args, gitEnv);
  runGitCommand(resolvedRepo, ['worktree', 'prune'], gitEnv);

  if (res.status !== 0) {
    if (!fs.existsSync(resolvedWorktree)) {
      return { removed: true, worktreeDir: resolvedWorktree, pruned: true };
    }
    throw createTransportError(
      'ERR_WORKTREE_REMOVE_FAILED',
      `解除 worktree 失败 (${resolvedWorktree}): ${res.stderr.trim() || res.stdout.trim()}`,
    );
  }
  return { removed: true, worktreeDir: resolvedWorktree };
}

export { isProtectedBranch };
