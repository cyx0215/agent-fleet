import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { loadPublicCases, materializeFixture } from './fixture.mjs';

export { loadPublicCases, materializeFixture };

export const FORBIDDEN_GIT_ENV_VARS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_NAMESPACE',
];

const FORBIDDEN_GIT_ENV_SET = new Set(
  FORBIDDEN_GIT_ENV_VARS.map((name) => name.toUpperCase()),
);

const LOCAL_REPO_CONFIG = [
  ['user.name', 'Fleet Fixture'],
  ['user.email', 'fixture@invalid.example'],
  ['commit.gpgSign', 'false'],
  ['core.hooksPath', 'disabled-hooks'],
  ['gc.auto', '0'],
  ['core.autocrlf', 'false'],
];

const PREFIX_PATTERN = /^[a-z][a-z0-9-]*$/;
const WORKSPACE_DIR_PATTERN = /^[a-z][a-z0-9-]*-[0-9a-f]{16}$/;

const globalUsedIds = new Set();

export function normalizeForCompare(targetPath) {
  let normalized = path.resolve(targetPath);
  const root = path.parse(normalized).root;
  while (normalized.length > root.length && /[\\/]$/.test(normalized)) {
    normalized = normalized.slice(0, -1);
  }
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function escapeCmdArg(arg) {
  const str = String(arg);
  if (str.length === 0) return '""';
  // 先对反斜杠与双引号做 Windows CRT 规则转义，遇到空白或 cmd 元字符时用双引号包裹
  let escaped = str.replace(/(\\*)"/g, '$1$1\\"');
  if (/[\s"&|<>^()%!]/.test(escaped)) {
    escaped = escaped.replace(/(\\+)$/, '$1$1');
    return `"${escaped}"`;
  }
  return escaped;
}

function resolveWindowsInvocation(command, args) {
  const cmdStr = String(command);
  const ext = path.extname(cmdStr).toLowerCase();
  if (ext === '.ps1') {
    const shellExe = process.env.PWSH || 'pwsh';
    const check = spawnSync(shellExe, ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.Major'], {
      encoding: 'utf8',
      windowsHide: true,
    });
    const psExe = check.error ? 'powershell.exe' : shellExe;
    return {
      bin: psExe,
      finalArgs: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', cmdStr, ...args],
      verbatim: false,
    };
  }
  if (ext === '.cmd' || ext === '.bat') {
    const comspec = process.env.ComSpec || 'cmd.exe';
    const line = [cmdStr, ...args].map(escapeCmdArg).join(' ');
    return {
      bin: comspec,
      finalArgs: ['/d', '/s', '/c', `"${line}"`],
      verbatim: true,
    };
  }
  return { bin: cmdStr, finalArgs: args, verbatim: false };
}

export function runCommand(command, args = [], options = {}) {
  const normalizedArgs = args.map((item) => String(item));
  const useWindowsWrapper = process.platform === 'win32';
  const invocation = useWindowsWrapper
    ? resolveWindowsInvocation(command, normalizedArgs)
    : { bin: String(command), finalArgs: normalizedArgs, verbatim: false };

  const spawnOptions = {
    encoding: 'utf8',
    windowsHide: true,
    ...options,
  };
  if (invocation.verbatim && spawnOptions.windowsVerbatimArguments === undefined) {
    spawnOptions.windowsVerbatimArguments = true;
  }

  const result = spawnSync(invocation.bin, invocation.finalArgs, spawnOptions);
  if (result.error) {
    throw new Error(
      `执行命令失败 (${command} ${normalizedArgs.join(' ')}): ${result.error.message}`,
    );
  }
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    signal: result.signal,
  };
}

export function checkForbiddenGitEnv(env = process.env) {
  const found = [];
  for (const key of Object.keys(env)) {
    if (FORBIDDEN_GIT_ENV_SET.has(key.toUpperCase())) {
      found.push(key);
    }
  }
  if (found.length > 0) {
    throw new Error(
      `检测到禁止的 Git 环境变量覆盖，已中止且未创建临时目录: ${found.sort().join(', ')}`,
    );
  }
}

export function buildCleanEnv(extraEnv = {}) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (/^git_/i.test(key)) continue;
    env[key] = value;
  }
  return { ...env, ...extraEnv };
}

export function buildCleanGitEnv(emptyGitConfigPath) {
  return buildCleanEnv({
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: emptyGitConfigPath,
    GIT_TERMINAL_PROMPT: '0',
  });
}

export function verifyLocalDirBoundary(localDir, { allowCreate = false } = {}) {
  const resolved = path.resolve(localDir);
  let exists = true;
  let stat;
  try {
    stat = fs.lstatSync(resolved);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      exists = false;
    } else {
      throw new Error(`无法检查 .local 目录边界: ${err.message}`);
    }
  }

  if (!exists) {
    if (!allowCreate) {
      throw new Error(`.local 目录不存在: ${resolved}`);
    }
    fs.mkdirSync(resolved);
    stat = fs.lstatSync(resolved);
  }

  if (stat.isSymbolicLink()) {
    throw new Error(`.local 不能是符号链接或 NTFS 联接点: ${resolved}`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`.local 必须是普通目录: ${resolved}`);
  }

  const realNative = fs.realpathSync.native(resolved);
  if (normalizeForCompare(realNative) !== normalizeForCompare(resolved)) {
    throw new Error(
      `.local 真实路径与解析路径不一致，疑似符号链接/联接点/重定向: real=${realNative}, resolved=${resolved}`,
    );
  }
  return resolved;
}

export function captureRepoSnapshot(repoDir, env) {
  const statusRes = runCommand('git', ['-C', repoDir, 'status', '--porcelain=v1'], { env });
  if (statusRes.status !== 0) {
    throw new Error(
      `读取仓库状态失败 (${repoDir}): ${statusRes.stderr.trim() || statusRes.stdout.trim()}`,
    );
  }

  const headRes = runCommand('git', ['-C', repoDir, 'rev-parse', '--verify', '--quiet', 'HEAD'], {
    env,
  });
  let head;
  if (headRes.status === 0) {
    head = headRes.stdout.trim();
  } else if (headRes.status === 1 && headRes.stdout.trim() === '' && headRes.stderr.trim() === '') {
    head = 'UNBORN';
  } else {
    throw new Error(
      `读取仓库 HEAD 失败 (${repoDir}): exit=${headRes.status}, stderr=${headRes.stderr.trim()}`,
    );
  }

  return {
    status: statusRes.stdout,
    head,
  };
}

export function runGitChecked(repoDir, args, env, label = 'git') {
  const res = runCommand('git', ['-C', repoDir, ...args], { env });
  if (res.status !== 0) {
    throw new Error(
      `${label} 失败: git ${args.join(' ')} (exit=${res.status}): ${res.stderr.trim() || res.stdout.trim()}`,
    );
  }
  return res.stdout;
}

function generateUniqueWorkspaceId(localDir, prefix, usedIds) {
  if (!PREFIX_PATTERN.test(prefix)) {
    throw new Error(`工作区前缀不符合 /^[a-z][a-z0-9-]*$/ 规则: ${prefix}`);
  }
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const id = crypto.randomBytes(8).toString('hex');
    const dirName = `${prefix}-${id}`;
    if (usedIds.has(dirName) || globalUsedIds.has(dirName)) continue;
    const candidatePath = path.join(localDir, dirName);
    if (fs.existsSync(candidatePath)) continue;
    usedIds.add(dirName);
    globalUsedIds.add(dirName);
    return { id, dirName, baseDir: candidatePath };
  }
  throw new Error(`无法生成唯一的 ${prefix}-<id> 临时目录名`);
}

function walkTreeNoFollow(rootDir, { skipGit = false } = {}) {
  const entries = [];
  const stack = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop();
    const dirEntries = fs.readdirSync(current, { withFileTypes: true });
    for (const dirent of dirEntries) {
      if (skipGit && dirent.name === '.git' && path.resolve(current) === path.resolve(rootDir)) {
        continue;
      }
      const fullPath = path.join(current, dirent.name);
      const stat = fs.lstatSync(fullPath);
      entries.push({ fullPath, name: dirent.name, stat });
      if (stat.isDirectory() && !stat.isSymbolicLink()) {
        stack.push(fullPath);
      }
    }
  }
  return entries;
}

function assertNoSymlinksInside(targetDir) {
  const targetReal = normalizeForCompare(fs.realpathSync.native(targetDir));
  const entries = walkTreeNoFollow(targetDir, { skipGit: false });
  for (const item of entries) {
    if (item.stat.isSymbolicLink()) {
      throw new Error(`待删目录内存在符号链接/联接点，已拒绝删除: ${item.fullPath}`);
    }
    if (item.stat.isDirectory()) {
      const childReal = normalizeForCompare(fs.realpathSync.native(item.fullPath));
      const prefix = targetReal.endsWith(path.sep) ? targetReal : `${targetReal}${path.sep}`;
      if (childReal !== targetReal && !childReal.startsWith(prefix)) {
        throw new Error(`待删子目录解析路径越界，已拒绝删除: ${item.fullPath} -> ${childReal}`);
      }
    }
  }
}

function parseWorktreeListPorcelain(output) {
  const paths = [];
  for (const line of output.split(/\r?\n/)) {
    if (line.startsWith('worktree ')) {
      paths.push(line.slice('worktree '.length).trim());
    }
  }
  return paths;
}

export function createIsolatedWorkspace({
  projectRoot = process.cwd(),
  sourceCasesPath,
  prefix = 'native',
  marker = `fleet-marker-${crypto.randomBytes(16).toString('hex')}`,
  skipFixture = false,
  failAfterPartialWrite = false,
  usedIds = globalUsedIds,
  onCreated,
  writeConfig = fs.writeFileSync,
} = {}) {
  const resolvedProjectRoot = path.resolve(projectRoot);
  const localDir = path.join(resolvedProjectRoot, '.local');

  checkForbiddenGitEnv();
  verifyLocalDirBoundary(localDir, { allowCreate: true });

  const resolvedCasesPath = sourceCasesPath
    ? path.resolve(sourceCasesPath)
    : path.join(resolvedProjectRoot, 'tests', 'fixtures', 'pagination', 'cases.json');

  const { id, dirName, baseDir } = generateUniqueWorkspaceId(localDir, prefix, usedIds);
  const runDir = path.join(baseDir, 'run');
  const repoDir = path.join(runDir, 'repo');
  const cacheDir = path.join(baseDir, 'cache');
  const logsDir = path.join(baseDir, 'logs');
  const emptyGitConfigPath = path.join(cacheDir, 'empty.gitconfig');
  const ignoreProbeRel = `.local/${dirName}/run/repo`;

  // 落盘前确认 git check-ignore 命中临时路径
  const ignoreRes = runCommand('git', ['-C', resolvedProjectRoot, 'check-ignore', '--', ignoreProbeRel]);
  if (ignoreRes.status !== 0 || ignoreRes.stdout.trim() === '') {
    throw new Error(
      `git check-ignore 未命中临时路径 ${ignoreProbeRel} (exit=${ignoreRes.status}, stdout=${ignoreRes.stdout.trim()}, stderr=${ignoreRes.stderr.trim()})`,
    );
  }

  // 再次确认 .local 边界
  verifyLocalDirBoundary(localDir, { allowCreate: false });

  const workspace = {
    id,
    prefix,
    dirName,
    baseDir,
    runDir,
    repoDir,
    cacheDir,
    logsDir,
    emptyGitConfigPath,
    ignoreProbeRel,
    ignoreCheckOutput: ignoreRes.stdout.trim(),
  };

  fs.mkdirSync(baseDir);
  try {
    onCreated?.(workspace);
    return initializeRepository(workspace, { writeConfig, skipFixture, resolvedCasesPath, marker, failAfterPartialWrite });
  } catch (error) {
    try {
      safeCleanupWorkspace(workspace, { localDir });
    } catch (cleanup) {
      throw new AggregateError([error, cleanup],
        `初始化失败: ${error.message}，残留 ${baseDir}: ${cleanup.message}`);
    }
    throw error;
  }
}

function initializeRepository(workspace, { writeConfig, skipFixture, resolvedCasesPath, marker, failAfterPartialWrite }) {
  const { runDir, repoDir, cacheDir, logsDir, emptyGitConfigPath } = workspace;
  fs.mkdirSync(runDir);
  fs.mkdirSync(repoDir);
  fs.mkdirSync(cacheDir);
  fs.mkdirSync(logsDir);
  writeConfig(emptyGitConfigPath, '', 'utf8');

  const gitEnv = buildCleanGitEnv(emptyGitConfigPath);
  const toolEnv = buildCleanEnv();

  runGitChecked(
    repoDir,
    ['init', '--quiet', '--initial-branch=main', '--template='],
    gitEnv,
    'git init',
  );

  for (const [key, value] of LOCAL_REPO_CONFIG) {
    runGitChecked(repoDir, ['config', '--local', key, value], gitEnv, `git config --local ${key}`);
  }

  let fixtureResult = null;
  if (!skipFixture) {
    fixtureResult = materializeFixture({
      repoDir,
      sourceCasesPath: resolvedCasesPath,
      marker,
      failAfterPartialWrite,
    });
    runGitChecked(repoDir, ['add', '--all'], gitEnv, 'git add');
    runGitChecked(
      repoDir,
      ['commit', '--quiet', '-m', 'chore: baseline pagination fixture'],
      gitEnv,
      'git commit',
    );
  } else {
    runGitChecked(
      repoDir,
      ['commit', '--allow-empty', '--quiet', '-m', 'chore: baseline empty repo'],
      gitEnv,
      'git commit',
    );
  }

  const baselineCommit = runGitChecked(
    repoDir,
    ['rev-parse', '--verify', 'HEAD'],
    gitEnv,
    'git rev-parse HEAD',
  ).trim();

  return {
    workspace,
    marker,
    fixtureResult,
    baselineCommit,
    gitEnv,
    toolEnv,
  };
}

export function safeCleanupWorkspace(workspace, { localDir } = {}) {
  if (!workspace || typeof workspace !== 'object') {
    throw new TypeError('workspace 必须是对象');
  }
  const { dirName, baseDir, repoDir, emptyGitConfigPath, cacheDir } = workspace;
  const resolvedBase = path.resolve(baseDir);
  const resolvedLocalDir = path.resolve(localDir ?? path.dirname(resolvedBase));

  // 1. .local 非符号链接/联接点
  verifyLocalDirBoundary(resolvedLocalDir, { allowCreate: false });

  // 2. 路径绝对、父目录严格等于 .local、basename 符合规则且等于 workspace.dirName
  if (!path.isAbsolute(resolvedBase)) {
    throw new Error(`待删路径不是绝对路径，已拒绝删除: ${resolvedBase}`);
  }
  if (typeof dirName !== 'string' || !WORKSPACE_DIR_PATTERN.test(dirName)) {
    throw new Error(`待删目录名不符合 /^[a-z][a-z0-9-]*-[0-9a-f]{16}$/ 规则，已拒绝删除: ${dirName}`);
  }
  if (normalizeForCompare(path.dirname(resolvedBase)) !== normalizeForCompare(resolvedLocalDir)) {
    throw new Error(`待删路径父目录不是 .local，已拒绝删除: ${resolvedBase}`);
  }
  if (path.basename(resolvedBase) !== dirName) {
    throw new Error(`待删路径目录名与记录不一致，已拒绝删除: ${resolvedBase} !== ${dirName}`);
  }

  let baseStat;
  try {
    baseStat = fs.lstatSync(resolvedBase);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { cleaned: true, alreadyAbsent: true, removedWorktrees: 0, targetPath: resolvedBase };
    }
    throw new Error(`无法读取待删目录状态: ${resolvedBase} (${err.message})`);
  }

  if (baseStat.isSymbolicLink()) {
    throw new Error(`待删目录本身是符号链接/联接点，已拒绝删除: ${resolvedBase}`);
  }
  if (!baseStat.isDirectory()) {
    throw new Error(`待删路径不是目录，已拒绝删除: ${resolvedBase}`);
  }
  const baseReal = fs.realpathSync.native(resolvedBase);
  if (normalizeForCompare(baseReal) !== normalizeForCompare(resolvedBase)) {
    throw new Error(
      `待删目录真实路径与解析路径不一致，已拒绝删除: real=${baseReal}, resolved=${resolvedBase}`,
    );
  }

  // 3. 递归检查无符号链接/联接点
  assertNoSymlinksInside(resolvedBase);

  // 4. 若存在 .git，检查并仅解除目录内非主 git worktree
  let removedWorktrees = 0;
  const effectiveRepoDir = repoDir ? path.resolve(repoDir) : path.join(resolvedBase, 'run', 'repo');
  const gitMarkerPath = path.join(effectiveRepoDir, '.git');
  if (fs.existsSync(gitMarkerPath)) {
    const fallbackEmptyCfg = path.join(
      cacheDir ? path.resolve(cacheDir) : path.join(resolvedBase, 'cache'),
      'empty.gitconfig',
    );
    const gitEnv = buildCleanGitEnv(
      emptyGitConfigPath && fs.existsSync(emptyGitConfigPath) ? emptyGitConfigPath : fallbackEmptyCfg,
    );
    const wtList = runCommand('git', ['-C', effectiveRepoDir, 'worktree', 'list', '--porcelain'], {
      env: gitEnv,
    });
    if (wtList.status !== 0) {
      throw new Error(
        `检查 git worktree 列表失败，已暂停删除: ${wtList.stderr.trim() || wtList.stdout.trim()}`,
      );
    }
    const worktrees = parseWorktreeListPorcelain(wtList.stdout);
    const normRepo = normalizeForCompare(effectiveRepoDir);
    const normBase = normalizeForCompare(resolvedBase);
    const basePrefix = normBase.endsWith(path.sep) ? normBase : `${normBase}${path.sep}`;

    for (const wtPath of worktrees) {
      const normWt = normalizeForCompare(wtPath);
      if (normWt === normRepo) continue;
      if (!normWt.startsWith(basePrefix)) {
        throw new Error(`发现位于本次临时目录之外的登记 worktree，已拒绝删除: ${wtPath}`);
      }
      const removeRes = runCommand(
        'git',
        ['-C', effectiveRepoDir, 'worktree', 'remove', '--force', wtPath],
        { env: gitEnv },
      );
      if (removeRes.status !== 0) {
        throw new Error(
          `解除 worktree 失败 (${wtPath}): ${removeRes.stderr.trim() || removeRes.stdout.trim()}`,
        );
      }
      removedWorktrees += 1;
    }
  }

  // 5. 删除并确认已不存在
  fs.rmSync(resolvedBase, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  if (fs.existsSync(resolvedBase)) {
    throw new Error(`删除后目录仍存在（可能存在文件占用）: ${resolvedBase}`);
  }

  return { cleaned: true, alreadyAbsent: false, removedWorktrees, targetPath: resolvedBase };
}
