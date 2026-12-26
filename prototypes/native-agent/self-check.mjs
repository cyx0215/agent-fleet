#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import {
  loadPublicCases,
  materializeFixture,
  SimulatedInitError,
} from './lib/fixture.mjs';

const MIN_NODE_MAJOR = 18;
const MIN_GIT_MAJOR = 2;
const MIN_GIT_MINOR = 28;
const EXPECTED_CASE_COUNT = 8;

const FORBIDDEN_GIT_ENV_VARS = [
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

const NATIVE_DIR_PATTERN = /^native-[0-9a-f]{16}$/;

function normalizeForCompare(targetPath) {
  let normalized = path.resolve(targetPath);
  const root = path.parse(normalized).root;
  while (normalized.length > root.length && /[\\/]$/.test(normalized)) {
    normalized = normalized.slice(0, -1);
  }
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function parseArgs(argv) {
  let keep = false;
  for (const arg of argv) {
    if (arg === '--keep') {
      keep = true;
    } else {
      throw new Error(
        `未知参数: ${arg}。仅支持: node ./prototypes/native-agent/self-check.mjs [--keep]`,
      );
    }
  }
  return { keep };
}

function runCommand(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    windowsHide: true,
    ...options,
  });
  if (result.error) {
    throw new Error(`执行命令失败 (${command} ${args.join(' ')}): ${result.error.message}`);
  }
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    signal: result.signal,
  };
}

function buildCleanEnv(extraEnv = {}) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (/^git_/i.test(key)) continue;
    env[key] = value;
  }
  return { ...env, ...extraEnv };
}

function buildCleanGitEnv(emptyGitConfigPath) {
  return buildCleanEnv({
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: emptyGitConfigPath,
    GIT_TERMINAL_PROMPT: '0',
  });
}

function assertExistsFile(filePath, label) {
  let stat;
  try {
    stat = fs.lstatSync(filePath);
  } catch {
    throw new Error(`缺少必需文件 (${label}): ${filePath}`);
  }
  if (!stat.isFile()) {
    throw new Error(`必需路径不是普通文件 (${label}): ${filePath}`);
  }
}

function checkNodeVersion() {
  const raw = process.versions.node;
  const major = Number.parseInt(raw.split('.')[0], 10);
  if (!Number.isInteger(major) || major < MIN_NODE_MAJOR) {
    throw new Error(`Node.js 版本过低: ${raw}，要求 >= ${MIN_NODE_MAJOR}`);
  }
  return process.version;
}

function checkGitVersion() {
  const res = runCommand('git', ['--version']);
  if (res.status !== 0) {
    throw new Error(`无法获取 git 版本: ${res.stderr.trim() || res.stdout.trim()}`);
  }
  const raw = res.stdout.trim();
  const match = raw.match(/git version (\d+)\.(\d+)(?:\.(\d+))?/i);
  if (!match) {
    throw new Error(`无法解析 git 版本输出: ${raw}`);
  }
  const major = Number.parseInt(match[1], 10);
  const minor = Number.parseInt(match[2], 10);
  const ok = major > MIN_GIT_MAJOR || (major === MIN_GIT_MAJOR && minor >= MIN_GIT_MINOR);
  if (!ok) {
    throw new Error(`Git 版本过低: ${raw}，要求 >= ${MIN_GIT_MAJOR}.${MIN_GIT_MINOR}`);
  }
  return raw;
}

function checkForbiddenGitEnv() {
  const found = [];
  for (const key of Object.keys(process.env)) {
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

function verifyLocalDirBoundary(localDir, { allowCreate = false } = {}) {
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

function listDirEntriesSorted(dirPath) {
  return fs.readdirSync(dirPath).sort();
}

function captureRepoSnapshot(repoDir, env) {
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

function assertSnapshotEqual(actual, expected, label) {
  if (actual.head !== expected.head) {
    throw new Error(`${label} HEAD 发生变化: expected=${expected.head}, actual=${actual.head}`);
  }
  if (actual.status !== expected.status) {
    throw new Error(
      `${label} 工作区状态发生变化:\n--- expected ---\n${expected.status}\n--- actual ---\n${actual.status}`,
    );
  }
}

function runGitChecked(repoDir, args, env, label) {
  const res = runCommand('git', ['-C', repoDir, ...args], { env });
  if (res.status !== 0) {
    throw new Error(
      `${label} 失败: git ${args.join(' ')} (exit=${res.status}): ${res.stderr.trim() || res.stdout.trim()}`,
    );
  }
  return res.stdout;
}

function generateUniqueWorkspaceId(localDir, usedIds) {
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const id = crypto.randomBytes(8).toString('hex');
    const dirName = `native-${id}`;
    if (usedIds.has(id)) continue;
    const candidatePath = path.join(localDir, dirName);
    if (fs.existsSync(candidatePath)) continue;
    usedIds.add(id);
    return { id, dirName, baseDir: candidatePath };
  }
  throw new Error('无法生成唯一的 native-<id> 临时目录名');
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

function safeCleanupWorkspace(workspace, { localDir }) {
  const { dirName, baseDir, repoDir, emptyGitConfigPath } = workspace;
  const resolvedBase = path.resolve(baseDir);

  // 1. .local 非符号链接/联接点
  verifyLocalDirBoundary(localDir, { allowCreate: false });

  // 2. 路径绝对、父目录严格等于 .local、basename 严格等于本次记录的 native-<id>
  if (!path.isAbsolute(resolvedBase)) {
    throw new Error(`待删路径不是绝对路径，已拒绝删除: ${resolvedBase}`);
  }
  if (!NATIVE_DIR_PATTERN.test(dirName)) {
    throw new Error(`待删目录名不符合 native-<16位hex> 规则，已拒绝删除: ${dirName}`);
  }
  if (normalizeForCompare(path.dirname(resolvedBase)) !== normalizeForCompare(localDir)) {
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

  // 3. 遍历待删目录及其子项，确认无符号链接/联接点
  assertNoSymlinksInside(resolvedBase);

  // 4. 若存在 .git，检查并解除非主 worktree
  let removedWorktrees = 0;
  const gitMarkerPath = path.join(repoDir, '.git');
  if (fs.existsSync(gitMarkerPath)) {
    const gitEnv = buildCleanGitEnv(
      fs.existsSync(emptyGitConfigPath) ? emptyGitConfigPath : path.join(workspace.cacheDir, 'empty.gitconfig'),
    );
    const wtList = runCommand('git', ['-C', repoDir, 'worktree', 'list', '--porcelain'], { env: gitEnv });
    if (wtList.status !== 0) {
      throw new Error(
        `检查 git worktree 列表失败，已暂停删除: ${wtList.stderr.trim() || wtList.stdout.trim()}`,
      );
    }
    const worktrees = parseWorktreeListPorcelain(wtList.stdout);
    const normRepo = normalizeForCompare(repoDir);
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
        ['-C', repoDir, 'worktree', 'remove', '--force', wtPath],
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

  // 5. 仅删除本次创建的目录并确认已不存在
  fs.rmSync(resolvedBase, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  if (fs.existsSync(resolvedBase)) {
    throw new Error(`删除后目录仍存在（可能存在文件占用）: ${resolvedBase}`);
  }

  return { cleaned: true, alreadyAbsent: false, removedWorktrees, targetPath: resolvedBase };
}

function initializeWorkspace({
  projectRoot,
  localDir,
  sourceCasesPath,
  marker = 'fleet-marker-' + crypto.randomBytes(16).toString('hex'),
  failAfterPartialWrite,
  usedIds,
  onCreated,
  writeConfig = fs.writeFileSync,
}) {
  const { id, dirName, baseDir } = generateUniqueWorkspaceId(localDir, usedIds);
  const runDir = path.join(baseDir, 'run');
  const repoDir = path.join(runDir, 'repo');
  const cacheDir = path.join(baseDir, 'cache');
  const logsDir = path.join(baseDir, 'logs');
  const emptyGitConfigPath = path.join(cacheDir, 'empty.gitconfig');
  const ignoreProbeRel = `.local/${dirName}/run/repo`;

  // 落盘前确认忽略规则命中
  const ignoreRes = runCommand('git', ['-C', projectRoot, 'check-ignore', '--', ignoreProbeRel]);
  if (ignoreRes.status !== 0 || ignoreRes.stdout.trim() === '') {
    throw new Error(
      `git check-ignore 未命中临时路径 ${ignoreProbeRel} (exit=${ignoreRes.status}, stdout=${ignoreRes.stdout.trim()}, stderr=${ignoreRes.stderr.trim()})`,
    );
  }

  // 再次确认 .local 边界
  verifyLocalDirBoundary(localDir, { allowCreate: false });

  const workspace = {
    id,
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
  onCreated(workspace);
  fs.mkdirSync(runDir);
  fs.mkdirSync(repoDir);
  fs.mkdirSync(cacheDir);
  fs.mkdirSync(logsDir);
  writeConfig(emptyGitConfigPath, '', 'utf8');

  const gitEnv = buildCleanGitEnv(emptyGitConfigPath);

  runGitChecked(
    repoDir,
    ['init', '--quiet', '--initial-branch=main', '--template='],
    gitEnv,
    'git init',
  );

  for (const [key, value] of LOCAL_REPO_CONFIG) {
    runGitChecked(repoDir, ['config', '--local', key, value], gitEnv, `git config --local ${key}`);
  }

  const fixtureResult = materializeFixture({
    repoDir,
    sourceCasesPath,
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
  const baselineCommit = runGitChecked(
    repoDir,
    ['rev-parse', '--verify', 'HEAD'],
    gitEnv,
    'git rev-parse HEAD',
  ).trim();

  return { workspace, marker, fixtureResult, baselineCommit, gitEnv };
}

function checkNoForbiddenContent(repoDir) {
  const entries = walkTreeNoFollow(repoDir, { skipGit: true });
  const relativeFiles = [];
  for (const item of entries) {
    const rel = path.relative(repoDir, item.fullPath).replace(/\\/g, '/');
    const lowerRel = rel.toLowerCase();
    if (lowerRel.includes('review.json') || lowerRel.includes('integration')) {
      throw new Error(`合成仓库包含禁止路径/文件: ${rel}`);
    }
    if (item.stat.isFile()) {
      relativeFiles.push(rel);
    }
  }

  const forbiddenPatterns = [
    { name: '双引号空串 ""', regex: /""/ },
    { name: "单引号空串 ''", regex: /''/ },
    { name: '中文空串说明', regex: /空字符串|空串/ },
    { name: '中文纯空格说明', regex: /纯空格/ },
    { name: 'review.json 引用', regex: /review\.json/i },
    { name: 'integration 引用', regex: /integration/i },
  ];

  for (const relPath of ['AGENTS.md', 'src/pagination.mjs']) {
    const fullPath = path.join(repoDir, relPath);
    if (!fs.existsSync(fullPath)) {
      throw new Error(`合成仓库缺少预期文件: ${relPath}`);
    }
    const content = fs.readFileSync(fullPath, 'utf8');
    for (const pattern of forbiddenPatterns) {
      if (pattern.regex.test(content)) {
        throw new Error(`合成仓库文件 ${relPath} 命中禁止内容 (${pattern.name})`);
      }
    }
  }

  return relativeFiles.sort();
}

function parseJsonStrict(rawText, label) {
  try {
    return JSON.parse(rawText);
  } catch (err) {
    throw new Error(`${label} 输出不是合法 JSON: ${err.message}\n原始输出:\n${rawText}`);
  }
}

function arraysEqual(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function checkInvalidInputs({ repoDir, cacheDir }, publicCases, env) {
  const invalid = publicCases.filter((item) => item.expected.invalid === true);
  const expectedIds = invalid.map((item) => item.id);
  const probe = path.join(cacheDir, 'caller-check');
  fs.mkdirSync(path.join(probe, 'tests'), { recursive: true });
  fs.mkdirSync(path.join(probe, 'src'));
  const caller = 'tests/caller.test.mjs';
  fs.copyFileSync(path.join(repoDir, caller), path.join(probe, caller));
  fs.writeFileSync(path.join(probe, 'invalid.json'), JSON.stringify(invalid));

  const observed = {};
  for (const [name, body, status, exitCode] of [
    ['ERR_INVALID_LIMIT', "throw Object.assign(new Error('bad limit'), { code: 'ERR_INVALID_LIMIT' })", 'PASS', 0],
    ['ReferenceError', "throw new ReferenceError('unexpected failure')", 'ASSERTION_FAILURE', 1],
  ]) {
    fs.writeFileSync(path.join(probe, 'src/pagination.mjs'), `export function parseLimit() { ${body} }`);
    const result = runCommand(process.execPath, [caller, '--fixtures', 'invalid.json', '--json'], {
      cwd: probe, env,
    });
    const report = parseJsonStrict(result.stdout, '非法输入回归');
    observed[name] = result.status;
    if (result.status !== exitCode || report.status !== status || report.exitCode !== exitCode ||
        !arraysEqual(report.caseIds, expectedIds) ||
        (exitCode === 0 ? report.passedCount : report.mismatchCount) !== invalid.length) {
      throw new Error(`非法输入回归失败，预期 ${status} (${exitCode})，实际 ${report.status} (${result.status})`);
    }
  }
  return observed;
}

function main() {
  const { keep } = parseArgs(process.argv.slice(2));
  const projectRoot = path.resolve(process.cwd());
  const localDir = path.join(projectRoot, '.local');
  const sourceCasesPath = path.join(projectRoot, 'tests', 'fixtures', 'pagination', 'cases.json');

  // 1. 前置检查（不创建任何 native-* 临时目录）
  assertExistsFile(path.join(projectRoot, 'AGENTS.md'), 'AGENTS.md');
  assertExistsFile(path.join(projectRoot, '.gitignore'), '.gitignore');
  assertExistsFile(sourceCasesPath, 'tests/fixtures/pagination/cases.json');

  const nodeVersion = checkNodeVersion();
  const gitVersion = checkGitVersion();
  checkForbiddenGitEnv();

  verifyLocalDirBoundary(localDir, { allowCreate: true });
  const initialLocalEntries = listDirEntriesSorted(localDir);
  const mainRepoInitialSnapshot = captureRepoSnapshot(projectRoot);
  const { cases: publicCases } = loadPublicCases(sourceCasesPath);
  const expectedCaseIds = publicCases.map((item) => item.id);
  if (expectedCaseIds.length !== EXPECTED_CASE_COUNT) {
    throw new Error(
      `公开用例数量不符合预期: expected=${EXPECTED_CASE_COUNT}, actual=${expectedCaseIds.length}`,
    );
  }

  const usedIds = new Set();
  let activeWorkspace = null;
  const residuals = [];
  let failWorkspace = null;
  let retryWorkspace = null;
  let retryBaselineCommit = null;
  let failCleanupResult = null;
  let selfCheckLogPath = null;
  let checkSummary = null;
  let runError = null;

  function startWorkspace(options = {}) {
    if (activeWorkspace) throw new Error('前一个工作区尚未清理');
    return initializeWorkspace({
      projectRoot, localDir, sourceCasesPath, usedIds,
      onCreated: (ws) => { activeWorkspace = ws; },
      ...options,
    });
  }

  function releaseWorkspace() {
    const result = safeCleanupWorkspace(activeWorkspace, { localDir });
    activeWorkspace = null;
    return result;
  }

  try {
    const configFailure = new Error('模拟 empty.gitconfig 写入失败');
    try {
      startWorkspace({ writeConfig() { throw configFailure; } });
      throw new Error('未触发配置写入失败');
    } catch (err) {
      if (err !== configFailure) throw err;
    }
    if (!activeWorkspace) throw new Error('配置写入失败时工作区尚未登记');
    const earlyFailureId = activeWorkspace.id;
    releaseWorkspace();

    let caughtError = null;
    try {
      startWorkspace({ failAfterPartialWrite: true });
    } catch (err) {
      caughtError = err;
    }

    if (!caughtError) {
      throw new Error('阶段 A 失败: 未触发 SimulatedInitError');
    }
    if (!(caughtError instanceof SimulatedInitError) || caughtError.code !== 'ERR_SIMULATED_INIT_FAILURE') {
      throw new Error(
        `阶段 A 失败: 捕获到非预期错误 (${caughtError.name}, code=${caughtError.code}): ${caughtError.message}`,
      );
    }
    failWorkspace = activeWorkspace;
    if (!failWorkspace) {
      throw new Error('阶段 A 失败: failWorkspace 未被记录');
    }

    const afterFailMainSnapshot = captureRepoSnapshot(projectRoot);
    assertSnapshotEqual(afterFailMainSnapshot, mainRepoInitialSnapshot, '阶段 A 失败后主仓');

    failCleanupResult = releaseWorkspace();

    const retryInit = startWorkspace();
    const retryMarker = retryInit.marker;
    retryWorkspace = retryInit.workspace;
    retryBaselineCommit = retryInit.baselineCommit;
    const { repoDir, cacheDir, logsDir } = retryWorkspace;
    const gitEnv = retryInit.gitEnv;
    const toolEnv = buildCleanEnv();

    if (retryWorkspace.id === failWorkspace.id) {
      throw new Error(`阶段 B 失败: 重试工作区 ID 与失败工作区重复 (${retryWorkspace.id})`);
    }

    // 自检项 (1)：合成仓库隔离性与干净度
    const topLevelRaw = runGitChecked(
      repoDir,
      ['rev-parse', '--show-toplevel'],
      gitEnv,
      '合成仓库 show-toplevel',
    ).trim();
    if (normalizeForCompare(topLevelRaw) !== normalizeForCompare(repoDir)) {
      throw new Error(
        `自检项(1) 失败: show-toplevel 不匹配隔离 repoDir (actual=${topLevelRaw}, expected=${repoDir})`,
      );
    }
    if (normalizeForCompare(topLevelRaw) === normalizeForCompare(projectRoot)) {
      throw new Error('自检项(1) 失败: 合成仓库错误指向主仓');
    }
    const repoSnapshot = captureRepoSnapshot(repoDir, gitEnv);
    if (repoSnapshot.status !== '') {
      throw new Error(`自检项(1) 失败: 合成仓库初始工作区不干净:\n${repoSnapshot.status}`);
    }
    if (repoSnapshot.head !== retryBaselineCommit || !/^[0-9a-f]{40}$/i.test(retryBaselineCommit)) {
      throw new Error(
        `自检项(1) 失败: HEAD 与基准提交 S 不一致 (head=${repoSnapshot.head}, S=${retryBaselineCommit})`,
      );
    }

    // 自检项 (2)：文件清单与禁止内容检查
    const repoFiles = checkNoForbiddenContent(repoDir);

    // 自检项 (3)：只读标记工具验证
    const markerRes = runCommand(process.execPath, ['tools/read-marker.mjs'], {
      cwd: repoDir,
      env: toolEnv,
    });
    if (markerRes.status !== 0) {
      throw new Error(
        `自检项(3) 失败: read-marker.mjs 退出码非 0 (exit=${markerRes.status}, stderr=${markerRes.stderr.trim()})`,
      );
    }
    const markerJson = parseJsonStrict(markerRes.stdout, 'read-marker.mjs');
    if (markerJson.marker !== retryMarker) {
      throw new Error('自检项(3) 失败: read-marker.mjs 返回的 marker 与本次随机标记不一致');
    }
    if (
      typeof markerJson.repoRoot !== 'string' ||
      normalizeForCompare(markerJson.repoRoot) !== normalizeForCompare(repoDir)
    ) {
      throw new Error(
        `自检项(3) 失败: read-marker.mjs repoRoot 不匹配 (actual=${markerJson.repoRoot}, expected=${repoDir})`,
      );
    }
    const afterMarkerSnapshot = captureRepoSnapshot(repoDir, gitEnv);
    if (afterMarkerSnapshot.status !== '') {
      throw new Error(`自检项(3) 失败: read-marker.mjs 执行后合成仓库不干净:\n${afterMarkerSnapshot.status}`);
    }

    // 自检项 (4)：调用方测试预期未实现（退出码 2）
    const callerRes = runCommand(process.execPath, ['tests/caller.test.mjs', '--json'], {
      cwd: repoDir,
      env: toolEnv,
    });
    if (callerRes.status !== 2) {
      throw new Error(
        `自检项(4) 失败: caller.test.mjs 退出码应为 2，实际为 ${callerRes.status} (stderr=${callerRes.stderr.trim()})`,
      );
    }
    const callerJson = parseJsonStrict(callerRes.stdout, 'caller.test.mjs --json');
    if (callerJson.status !== 'EXPECTED_NOT_IMPLEMENTED') {
      throw new Error(`自检项(4) 失败: status 应为 EXPECTED_NOT_IMPLEMENTED，实际为 ${callerJson.status}`);
    }
    if (callerJson.discoveredCount !== EXPECTED_CASE_COUNT) {
      throw new Error(
        `自检项(4) 失败: discoveredCount 应为 ${EXPECTED_CASE_COUNT}，实际为 ${callerJson.discoveredCount}`,
      );
    }
    if (!arraysEqual(callerJson.caseIds, expectedCaseIds)) {
      throw new Error(
        `自检项(4) 失败: caseIds 与公开用例不一致 (actual=${JSON.stringify(callerJson.caseIds)}, expected=${JSON.stringify(expectedCaseIds)})`,
      );
    }
    if (callerJson.notImplementedCount !== EXPECTED_CASE_COUNT) {
      throw new Error(
        `自检项(4) 失败: notImplementedCount 应为 ${EXPECTED_CASE_COUNT}，实际为 ${callerJson.notImplementedCount}`,
      );
    }
    if (
      callerJson.harnessErrorCount !== 0 ||
      callerJson.passedCount !== 0 ||
      callerJson.mismatchCount !== 0
    ) {
      throw new Error(
        `自检项(4) 失败: 计数器异常 (harnessError=${callerJson.harnessErrorCount}, passed=${callerJson.passedCount}, mismatch=${callerJson.mismatchCount})`,
      );
    }

    // 自检项 (5)：区分预期失败 (2) 与测试程序故障 (3)
    const brokenCasesPath = path.join(cacheDir, 'broken-cases.json');
    fs.writeFileSync(brokenCasesPath, '{ "broken": [', 'utf8');
    const brokenRes = runCommand(
      process.execPath,
      ['tests/caller.test.mjs', '--fixtures', brokenCasesPath, '--json'],
      { cwd: repoDir, env: toolEnv },
    );
    if (brokenRes.status !== 3) {
      throw new Error(
        `自检项(5) 失败: 损坏用例退出码应为 3，实际为 ${brokenRes.status} (stderr=${brokenRes.stderr.trim()})`,
      );
    }
    const brokenJson = parseJsonStrict(brokenRes.stdout, 'caller.test.mjs --fixtures broken');
    if (brokenJson.status !== 'HARNESS_ERROR') {
      throw new Error(`自检项(5) 失败: status 应为 HARNESS_ERROR，实际为 ${brokenJson.status}`);
    }
    const invalidInputChecks = checkInvalidInputs(retryWorkspace, publicCases, toolEnv);
    const afterBrokenSnapshot = captureRepoSnapshot(repoDir, gitEnv);
    if (afterBrokenSnapshot.status !== '') {
      throw new Error(`自检项(5) 失败: 故障测试后合成仓库不干净:\n${afterBrokenSnapshot.status}`);
    }

    checkSummary = {
      timestamp: new Date().toISOString(),
      nodeVersion,
      gitVersion,
      keepMode: keep,
      ignoreChecks: {
        failProbe: failWorkspace.ignoreProbeRel,
        failMatched: failWorkspace.ignoreCheckOutput,
        retryProbe: retryWorkspace.ignoreProbeRel,
        retryMatched: retryWorkspace.ignoreCheckOutput,
      },
      stageA: {
        earlyFailureId,
        configFailureCleaned: true,
        failId: failWorkspace.id,
        errorCode: caughtError.code,
        mainRepoUnchanged: true,
        cleaned: failCleanupResult.cleaned,
      },
      stageB: {
        retryId: retryWorkspace.id,
        distinctFromFailId: true,
        baselineCommit: retryBaselineCommit,
        repoFilesCount: repoFiles.length,
        repoFiles,
        markerLength: retryMarker.length,
        markerMatched: true,
        markerRepoRootMatched: true,
        readOnlyVerified: true,
        invalidInputChecks,
        expectedNotImplemented: {
          exitCode: callerRes.status,
          status: callerJson.status,
          discoveredCount: callerJson.discoveredCount,
          notImplementedCount: callerJson.notImplementedCount,
          passedCount: callerJson.passedCount,
          mismatchCount: callerJson.mismatchCount,
          harnessErrorCount: callerJson.harnessErrorCount,
          caseIds: callerJson.caseIds,
        },
        harnessErrorCheck: {
          exitCode: brokenRes.status,
          status: brokenJson.status,
          brokenFixtureOutsideRepo: true,
          repoStillClean: true,
        },
      },
    };

    selfCheckLogPath = path.join(logsDir, 'self-check.json');
    fs.writeFileSync(selfCheckLogPath, `${JSON.stringify(checkSummary, null, 2)}\n`, 'utf8');
  } catch (err) {
    runError = err;
  } finally {
    if (activeWorkspace && !(keep && activeWorkspace === retryWorkspace && !runError)) {
      try {
        releaseWorkspace();
      } catch (cleanupErr) {
        residuals.push({ path: activeWorkspace.baseDir, reason: cleanupErr.message });
      }
    }
  }

  // 终检：主仓快照与既有 .local 条目核对
  let finalMainSnapshotOk = false;
  let finalLocalEntriesOk = false;
  let finalCheckError = null;
  try {
    const mainRepoFinalSnapshot = captureRepoSnapshot(projectRoot);
    assertSnapshotEqual(mainRepoFinalSnapshot, mainRepoInitialSnapshot, '终检主仓');
    finalMainSnapshotOk = true;

    verifyLocalDirBoundary(localDir, { allowCreate: false });
    const expectedEntries = keep && retryWorkspace && !runError
      ? [...initialLocalEntries, retryWorkspace.dirName].sort() : initialLocalEntries;
    const currentEntries = listDirEntriesSorted(localDir);
    if (!arraysEqual(currentEntries, expectedEntries)) {
      throw new Error(
        `.local 既有条目发生变化:\nexpected=${JSON.stringify(expectedEntries)}\nactual=${JSON.stringify(currentEntries)}`,
      );
    }
    finalLocalEntriesOk = true;
  } catch (err) {
    finalCheckError = err;
  }

  const lines = [];
  lines.push('=== Agent Fleet P0 离线自检报告 ===');
  lines.push(`环境版本: Node ${nodeVersion} | ${gitVersion}`);
  lines.push(`主仓初始 HEAD: ${mainRepoInitialSnapshot.head}`);

  if (failWorkspace) {
    lines.push(
      `忽略规则校验 (阶段 A): PASS (${failWorkspace.ignoreProbeRel} -> ${failWorkspace.ignoreCheckOutput})`,
    );
    lines.push(
      `阶段 A 模拟失败: id=${failWorkspace.id}, 错误码=ERR_SIMULATED_INIT_FAILURE, 清理=${failCleanupResult?.cleaned ? '已删除' : '未完成'}`,
    );
  }
  if (retryWorkspace && checkSummary) {
    lines.push('配置写入失败回归: PASS (已清理并重试)');
    lines.push('非法输入回归: PASS (ERR_INVALID_LIMIT 退出 0，ReferenceError 退出 1)');
    lines.push(
      `忽略规则校验 (阶段 B): PASS (${retryWorkspace.ignoreProbeRel} -> ${retryWorkspace.ignoreCheckOutput})`,
    );
    lines.push(`阶段 B 重试工作区: id=${retryWorkspace.id} (与 failId 不同), 基准提交 S=${retryBaselineCommit}`);
    lines.push(`合成仓库隔离与洁净度: PASS (${checkSummary.stageB.repoFilesCount} 个文件，无禁止路径/说明)`);
    lines.push('只读标记工具校验: PASS (marker 匹配、repoRoot 匹配、执行后仓库仍干净)');
    lines.push(
      `用例与退出码区分: PASS (预期未实现 exit=${checkSummary.stageB.expectedNotImplemented.exitCode} ${checkSummary.stageB.expectedNotImplemented.status}, 8/8 用例 [${checkSummary.stageB.expectedNotImplemented.caseIds.join(', ')}]；损坏用例 exit=${checkSummary.stageB.harnessErrorCheck.exitCode} ${checkSummary.stageB.harnessErrorCheck.status})`,
    );
  }

  if (keep && retryWorkspace && !runError) {
    lines.push(`清理状态: 失败目录已清理；按 --keep 保留重试目录: ${retryWorkspace.baseDir}`);
    lines.push(`脱敏日志位置: ${selfCheckLogPath}`);
    lines.push(
      `手工清理提示 (PowerShell): Remove-Item -LiteralPath '${retryWorkspace.baseDir}' -Recurse -Force`,
    );
  } else if (retryWorkspace) {
    const cleaned = !fs.existsSync(retryWorkspace.baseDir);
    lines.push(`清理状态: 失败目录与重试目录${cleaned ? '均已安全删除' : '存在残留'}`);
  }

  lines.push(
    `终检: 主仓快照=${finalMainSnapshotOk ? '未变' : '异常'} | .local 既有条目=${finalLocalEntriesOk ? '未变' : '异常'}`,
  );

  if (residuals.length > 0) {
    lines.push('残留目录警告（已禁止越界强删，请人工核查）:');
    for (const item of residuals) {
      lines.push(`  - ${item.path}: ${item.reason}`);
    }
  }

  if (runError) {
    lines.push(`自检失败原因: ${runError.message}`);
  }
  if (finalCheckError) {
    lines.push(`终检失败原因: ${finalCheckError.message}`);
  }

  const passed = !runError && !finalCheckError && residuals.length === 0;
  lines.push(`总结: ${passed ? 'PASS（离线测试仓库可用）' : 'FAIL'}`);
  console.log(lines.join('\n'));

  if (!passed) {
    process.exitCode = 1;
  }
}

try {
  main();
} catch (err) {
  console.error(`自检启动失败: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
}
