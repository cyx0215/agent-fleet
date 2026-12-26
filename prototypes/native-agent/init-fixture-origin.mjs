#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { materializeFixture } from './lib/fixture.mjs';
import {
  createGitBundle,
  initRepoFromOrigin,
  runGitCommand,
  verifyArtifactDigest,
} from './lib/git-transport.mjs';
import { isValidCommitSha } from './lib/protocol.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PUBLIC_CASES = path.join(SCRIPT_DIR, 'fixtures', 'cases.json');

const LOCAL_REPO_CONFIG = [
  ['user.name', 'Fleet Fixture'],
  ['user.email', 'fixture@invalid.example'],
  ['commit.gpgSign', 'false'],
  ['core.hooksPath', 'disabled-hooks'],
  ['gc.auto', '0'],
  ['core.autocrlf', 'false'],
];

const FORBIDDEN_PATTERNS = [
  { name: '双引号空串 ""', regex: /""/ },
  { name: "单引号空串 ''", regex: /''/ },
  { name: '中文空串说明', regex: /空字符串|空串/ },
  { name: '中文纯空格说明', regex: /纯空格/ },
  { name: 'review.json 引用', regex: /review\.json/i },
  { name: 'integration 引用', regex: /integration/i },
];

function parseArgs(argv) {
  const opts = {
    outOrigin: null,
    outBundle: null,
    cases: DEFAULT_PUBLIC_CASES,
    marker: null,
    cloneFrom: null,
    dest: null,
    expectedCommit: null,
    expectedSha256: null,
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`参数 ${arg} 缺少值`);
      i += 1;
      return argv[i];
    };
    switch (arg) {
      case '--out-origin':
        opts.outOrigin = next();
        break;
      case '--out-bundle':
        opts.outBundle = next();
        break;
      case '--cases':
        opts.cases = next();
        break;
      case '--marker':
        opts.marker = next();
        break;
      case '--clone-from':
        opts.cloneFrom = next();
        break;
      case '--dest':
        opts.dest = next();
        break;
      case '--expected-commit':
        opts.expectedCommit = next();
        break;
      case '--expected-sha256':
        opts.expectedSha256 = next();
        break;
      case '--json':
        opts.json = true;
        break;
      case '-h':
      case '--help':
        opts.help = true;
        break;
      default:
        throw new Error(`未知参数: ${arg}`);
    }
  }
  return opts;
}

function buildIsolatedGitEnv(emptyGitConfigPath) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (/^git_/i.test(k)) continue;
    env[k] = v;
  }
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_CONFIG_GLOBAL = emptyGitConfigPath;
  env.GIT_TERMINAL_PROMPT = '0';
  return env;
}

function runGitChecked(repoDir, args, gitEnv, label) {
  const res = runGitCommand(repoDir, args, gitEnv);
  if (res.status !== 0) {
    throw new Error(`${label} 失败 (git ${args.join(' ')}, exit=${res.status}): ${res.stderr.trim() || res.stdout.trim()}`);
  }
  return res.stdout;
}

function assertNoRound2Leak(repoDir) {
  const stack = [repoDir];
  const files = [];
  while (stack.length > 0) {
    const cur = stack.pop();
    for (const dirent of fs.readdirSync(cur, { withFileTypes: true })) {
      if (dirent.name === '.git' && path.resolve(cur) === path.resolve(repoDir)) continue;
      const full = path.join(cur, dirent.name);
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) {
        throw new Error(`合成仓内禁止符号链接: ${full}`);
      }
      const rel = path.relative(repoDir, full).replace(/\\/g, '/');
      if (/review\.json|integration/i.test(rel)) {
        throw new Error(`第一轮基准仓禁止包含第二轮材料: ${rel}`);
      }
      if (st.isDirectory()) stack.push(full);
      else files.push(rel);
    }
  }

  for (const rel of ['AGENTS.md', 'src/pagination.mjs']) {
    const full = path.join(repoDir, ...rel.split('/'));
    if (!fs.existsSync(full)) continue;
    const text = fs.readFileSync(full, 'utf8');
    for (const pat of FORBIDDEN_PATTERNS) {
      if (pat.regex.test(text)) {
        throw new Error(`第一轮基准文件 ${rel} 命中禁止预设内容 (${pat.name})`);
      }
    }
  }
  return files.sort();
}

export function createFixtureOrigin({
  outOrigin,
  outBundle = null,
  casesPath = DEFAULT_PUBLIC_CASES,
  marker = `fleet-marker-${crypto.randomBytes(16).toString('hex')}`,
} = {}) {
  if (!outOrigin || typeof outOrigin !== 'string') {
    throw new Error('必须提供 --out-origin <bareRepoDir>');
  }
  const resolvedOrigin = path.resolve(outOrigin);
  if (fs.existsSync(resolvedOrigin)) {
    throw new Error(`输出 bare 仓库路径已存在，已拒绝覆盖: ${resolvedOrigin}`);
  }
  const resolvedBundle = outBundle ? path.resolve(outBundle) : null;
  if (resolvedBundle && fs.existsSync(resolvedBundle)) {
    throw new Error(`输出 bundle 路径已存在，已拒绝覆盖: ${resolvedBundle}`);
  }
  const resolvedCases = path.resolve(casesPath);
  if (!fs.existsSync(resolvedCases)) {
    throw new Error(`第一轮公开用例文件不存在: ${resolvedCases}`);
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-init-origin-'));
  const workRepo = path.join(tmpRoot, 'seed-repo');
  const emptyCfg = path.join(tmpRoot, 'empty.gitconfig');
  fs.mkdirSync(workRepo, { recursive: true });
  fs.writeFileSync(emptyCfg, '', 'utf8');
  const gitEnv = buildIsolatedGitEnv(emptyCfg);

  try {
    runGitChecked(workRepo, ['init', '--quiet', '--initial-branch=main', '--template='], gitEnv, 'git init');
    for (const [k, v] of LOCAL_REPO_CONFIG) {
      runGitChecked(workRepo, ['config', '--local', k, v], gitEnv, `git config ${k}`);
    }

    const fixture = materializeFixture({
      repoDir: workRepo,
      sourceCasesPath: resolvedCases,
      marker,
      failAfterPartialWrite: false,
    });
    const repoFiles = assertNoRound2Leak(workRepo);

    runGitChecked(workRepo, ['add', '--all'], gitEnv, 'git add');
    runGitChecked(workRepo, ['commit', '--quiet', '-m', 'chore: baseline pagination fixture'], gitEnv, 'git commit');
    const baselineCommit = runGitChecked(workRepo, ['rev-parse', '--verify', 'HEAD'], gitEnv, 'rev-parse HEAD').trim().toLowerCase();

    fs.mkdirSync(path.dirname(resolvedOrigin), { recursive: true });
    runGitChecked(null, ['clone', '--bare', '--quiet', workRepo, resolvedOrigin], gitEnv, 'git clone --bare');

    let bundleInfo = null;
    if (resolvedBundle) {
      bundleInfo = createGitBundle({
        repoDir: workRepo,
        gitEnv,
        outputPath: resolvedBundle,
        ref: 'refs/heads/main',
      });
    }

    return {
      ok: true,
      mode: 'create',
      baselineCommit,
      originPath: resolvedOrigin,
      bundlePath: bundleInfo?.bundlePath ?? null,
      bundleSha256: bundleInfo?.sha256 ?? null,
      bundleSizeBytes: bundleInfo?.sizeBytes ?? null,
      publicCaseCount: fixture.expectedCount,
      caseIds: fixture.caseIds,
      files: repoFiles,
      leakedReviewMaterial: false,
    };
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

export function cloneFixtureOrigin({
  cloneFrom,
  dest,
  expectedCommit = null,
  expectedSha256 = null,
} = {}) {
  if (!cloneFrom || !dest) {
    throw new Error('--clone-from 与 --dest 均必填');
  }
  const resolvedSource = path.resolve(cloneFrom);
  const resolvedDest = path.resolve(dest);
  if (!fs.existsSync(resolvedSource)) {
    throw new Error(`基准源不存在: ${resolvedSource}`);
  }
  if (expectedCommit && !isValidCommitSha(expectedCommit)) {
    throw new Error(`--expected-commit 必须是 40 位 SHA: ${expectedCommit}`);
  }

  const stat = fs.lstatSync(resolvedSource);
  let verifiedSha256 = null;
  if (stat.isFile() && expectedSha256) {
    const digest = verifyArtifactDigest(resolvedSource, expectedSha256);
    verifiedSha256 = digest.sha256;
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-clone-origin-'));
  const emptyCfg = path.join(tmpRoot, 'empty.gitconfig');
  fs.writeFileSync(emptyCfg, '', 'utf8');
  const gitEnv = buildIsolatedGitEnv(emptyCfg);

  try {
    const cloned = initRepoFromOrigin({
      originBundleOrBarePath: resolvedSource,
      repoDir: resolvedDest,
      // 合成基准 bundle 只发布 refs/heads/main，不依赖接收端的默认分支。
      branchName: 'main',
      gitEnv,
    });
    if (expectedCommit && cloned.baselineCommit !== expectedCommit.toLowerCase()) {
      fs.rmSync(resolvedDest, { recursive: true, force: true });
      throw new Error(
        `克隆基准提交与预期不匹配: expected=${expectedCommit.toLowerCase()}, actual=${cloned.baselineCommit}`,
      );
    }
    const repoFiles = assertNoRound2Leak(resolvedDest);
    const statusOut = runGitChecked(resolvedDest, ['status', '--porcelain=v1'], gitEnv, 'git status').trim();
    if (statusOut !== '') {
      throw new Error(`克隆后的基准仓工作区不干净: ${statusOut}`);
    }
    return {
      ok: true,
      mode: 'clone',
      source: resolvedSource,
      repoDir: cloned.repoDir,
      baselineCommit: cloned.baselineCommit,
      branch: cloned.branch,
      verifiedSha256,
      files: repoFiles,
      leakedReviewMaterial: false,
    };
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

function printHelp() {
  process.stdout.write(`用法（自包含合成基准创建与独立克隆工具，零主仓相对路径依赖）:
  # 1. 创建第一轮合成基准 bare 源与可分发 base-s.bundle（仅含 8 条公开用例，不泄露第二轮材料）
  node ./init-fixture-origin.mjs --out-origin <bareDir> [--out-bundle <bundlePath>] [--cases <casesJson>] [--marker <str>] [--json]

  # 2. 从 base-s.bundle 或 bare 源校验并独立 clone 到本地仓库目录
  node ./init-fixture-origin.mjs --clone-from <bundleOrBare> --dest <repoDir> [--expected-commit <40hex>] [--expected-sha256 <64hex>] [--json]
`);
}

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`错误: ${err.message}\n`);
    process.exitCode = 1;
    return;
  }

  if (opts.help || (!opts.outOrigin && !opts.cloneFrom)) {
    printHelp();
    if (!opts.help) process.exitCode = 1;
    return;
  }

  try {
    const result = opts.cloneFrom
      ? cloneFixtureOrigin({
          cloneFrom: opts.cloneFrom,
          dest: opts.dest,
          expectedCommit: opts.expectedCommit,
          expectedSha256: opts.expectedSha256,
        })
      : createFixtureOrigin({
          outOrigin: opts.outOrigin,
          outBundle: opts.outBundle,
          casesPath: opts.cases,
          marker: opts.marker ?? undefined,
        });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } catch (err) {
    const payload = {
      ok: false,
      error: {
        code: err.code ?? 'ERR_INIT_FIXTURE_ORIGIN',
        message: err.message,
      },
    };
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    } else {
      process.stderr.write(`错误: ${err.message}\n`);
    }
    process.exitCode = 1;
  }
}

const isEntry =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntry) {
  main();
}
