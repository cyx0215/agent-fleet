#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const MANIFEST_NAME = 'manifest.json';
const PACKAGE_NAME = 'agent-fleet-native-proto';

/**
 * 第三单独立运行所需的最小脱敏文件白名单（相对于 prototypes/native-agent/）。
 * 严禁加入 .git/、.local/、docs/research/、tests/integration/、review.json、*.log、.env 或真实凭据。
 */
export const BUNDLE_FILES = Object.freeze([
  'coordinator-cli.mjs',
  'worker-cli.mjs',
  'fleet-cli.mjs',
  'mcp-server.mjs',
  'preflight.mjs',
  'pack-bundle.mjs',
  'init-fixture-origin.mjs',
  'fixtures/cases.json',
  'lib/protocol.mjs',
  'lib/coordinator.mjs',
  'lib/git-transport.mjs',
  'lib/worker-core.mjs',
  'lib/workspace.mjs',
  'lib/fixture.mjs',
  'lib/adapters.mjs',
  'lib/codex-adapter.mjs',
  'lib/claude-adapter.mjs',
  'lib/opencode-adapter.mjs',
  'configs/coordinator.example.json',
  'configs/worker-b.example.json',
  'configs/initiator-a.example.json',
  'configs/operator-sim.example.json',
]);

const BUNDLE_FILE_SET = new Set(BUNDLE_FILES);

const FORBIDDEN_PATH_PATTERNS = [
  /(^|\/)\.git(\/|$)/i,
  /(^|\/)\.local(\/|$)/i,
  /(^|\/)docs\/research(\/|$)/i,
  /(^|\/)tests\/integration(\/|$)/i,
  /(^|\/)review\.json$/i,
  /\.log$/i,
  /(^|\/)\.env($|\.)/i,
  /\.(pem|key|pfx|p12)$/i,
];

const SECRET_CONTENT_PATTERNS = [
  { name: 'OpenAI/Anthropic 风格密钥', re: /\bsk-(?:proj|ant|live|test)-[A-Za-z0-9_-]{16,}\b/ },
  { name: 'GitHub PAT', re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/ },
  { name: 'AWS Access Key', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: '私钥头', re: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/ },
];

function computeSha256(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function normalizeRelPath(relPath) {
  const normalized = String(relPath).replace(/\\/g, '/').replace(/^\.\//, '');
  if (!normalized || path.isAbsolute(normalized) || /^[a-zA-Z]:/.test(normalized)) {
    throw new Error(`非法相对路径: ${relPath}`);
  }
  const segs = normalized.split('/');
  if (segs.some((s) => s === '..' || s === '.' || s === '')) {
    throw new Error(`路径包含非法段: ${relPath}`);
  }
  for (const pat of FORBIDDEN_PATH_PATTERNS) {
    if (pat.test(normalized)) {
      throw new Error(`禁止打包的敏感/排除路径: ${normalized}`);
    }
  }
  return normalized;
}

function assertNotSymlink(filePath, label) {
  const stat = fs.lstatSync(filePath);
  if (stat.isSymbolicLink()) {
    throw new Error(`${label} 不能是符号链接/联接点: ${filePath}`);
  }
  return stat;
}

function scanForSecrets(relPath, contentBuffer) {
  const text = contentBuffer.toString('utf8');
  for (const rule of SECRET_CONTENT_PATTERNS) {
    if (rule.re.test(text)) {
      throw new Error(`检测到疑似真实凭据 (${rule.name}): ${relPath}`);
    }
  }
  if (relPath.startsWith('configs/') && relPath.endsWith('.json')) {
    const parsed = JSON.parse(text);
    checkNoPlaintextToken(parsed, relPath, '$');
  }
}

function checkNoPlaintextToken(node, relPath, pointer) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    node.forEach((item, idx) => checkNoPlaintextToken(item, relPath, `${pointer}[${idx}]`));
    return;
  }
  for (const [k, v] of Object.entries(node)) {
    const nextPtr = `${pointer}.${k}`;
    if (k === 'token' && typeof v === 'string' && v.trim() !== '') {
      throw new Error(`示例配置严禁包含明文 token (${nextPtr} in ${relPath})，请改用 tokenEnv`);
    }
    if (k === 'apiKey' && typeof v === 'string' && v.trim() !== '') {
      throw new Error(`示例配置严禁包含明文 apiKey (${nextPtr} in ${relPath})`);
    }
    checkNoPlaintextToken(v, relPath, nextPtr);
  }
}

function isArchivePath(targetPath) {
  return /\.(tar\.gz|tgz)$/i.test(targetPath);
}

function runTar(args) {
  const res = spawnSync('tar', args, {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 60000,
  });
  if (res.error) {
    throw new Error(`调用系统 tar 失败: ${res.error.message}`);
  }
  if (res.status !== 0) {
    throw new Error(`tar 退出码 ${res.status}: ${(res.stderr || res.stdout || '').trim()}`);
  }
  return res.stdout;
}

function verifyExtractedDirectory(dirPath, { requireWhitelist = true } = {}) {
  const resolved = path.resolve(dirPath);
  const manifestPath = path.join(resolved, MANIFEST_NAME);
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`缺少清单文件: ${manifestPath}`);
  }
  assertNotSymlink(manifestPath, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (manifest.schemaVersion !== 1 || !Array.isArray(manifest.files)) {
    throw new Error(`manifest.json 格式非法: ${manifestPath}`);
  }

  const expectedSet = new Set();
  const checked = [];
  for (const entry of manifest.files) {
    const rel = normalizeRelPath(entry.path);
    if (requireWhitelist && !BUNDLE_FILE_SET.has(rel)) {
      throw new Error(`manifest 包含非白名单文件: ${rel}`);
    }
    if (expectedSet.has(rel)) {
      throw new Error(`manifest 包含重复文件条目: ${rel}`);
    }
    expectedSet.add(rel);

    const abs = path.resolve(resolved, ...rel.split('/'));
    const normRoot = path.resolve(resolved) + path.sep;
    if (!abs.startsWith(normRoot)) {
      throw new Error(`文件路径越界: ${rel}`);
    }
    if (!fs.existsSync(abs)) {
      throw new Error(`缺少清单声明的文件: ${rel}`);
    }
    const stat = assertNotSymlink(abs, rel);
    if (!stat.isFile()) {
      throw new Error(`清单条目不是普通文件: ${rel}`);
    }
    if (stat.size !== entry.sizeBytes) {
      throw new Error(`文件字节数不匹配 (${rel}): 预期 ${entry.sizeBytes}，实际 ${stat.size}`);
    }
    const actualSha = computeSha256(abs);
    if (actualSha !== entry.sha256) {
      throw new Error(`文件 SHA-256 不匹配 (${rel}): 预期 ${entry.sha256}，实际 ${actualSha}`);
    }
    checked.push({ path: rel, sizeBytes: stat.size, sha256: actualSha });
  }

  // 检查目录中是否混入未登记的额外文件（排除 manifest.json）
  const extraFiles = [];
  function walk(cur) {
    for (const dirent of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, dirent.name);
      const stat = assertNotSymlink(full, full);
      if (stat.isDirectory()) {
        walk(full);
      } else {
        const rel = path.relative(resolved, full).replace(/\\/g, '/');
        if (rel === MANIFEST_NAME) continue;
        if (!expectedSet.has(rel)) {
          extraFiles.push(rel);
        }
      }
    }
  }
  walk(resolved);
  if (extraFiles.length > 0) {
    throw new Error(`发现未在 manifest 中登记的额外文件: ${extraFiles.join(', ')}`);
  }

  return {
    ok: true,
    dir: resolved,
    manifestPackage: manifest.package,
    fileCount: checked.length,
    totalBytes: checked.reduce((acc, f) => acc + f.sizeBytes, 0),
    files: checked,
  };
}

function packToDir(sourceDir, stagingDir) {
  fs.mkdirSync(stagingDir, { recursive: true });
  const files = [];
  let totalBytes = 0;

  for (const rawRel of BUNDLE_FILES) {
    const rel = normalizeRelPath(rawRel);
    const srcAbs = path.resolve(sourceDir, ...rel.split('/'));
    if (!fs.existsSync(srcAbs)) {
      throw new Error(`白名单源文件不存在: ${srcAbs}`);
    }
    const stat = assertNotSymlink(srcAbs, rel);
    if (!stat.isFile()) {
      throw new Error(`白名单源不是普通文件: ${rel}`);
    }
    const buf = fs.readFileSync(srcAbs);
    scanForSecrets(rel, buf);

    const destAbs = path.resolve(stagingDir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(destAbs), { recursive: true });
    fs.writeFileSync(destAbs, buf);

    const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    files.push({
      path: rel,
      sizeBytes: buf.length,
      sha256,
    });
    totalBytes += buf.length;
  }

  const manifest = {
    schemaVersion: 1,
    package: PACKAGE_NAME,
    generatedAt: new Date().toISOString(),
    nodeVersion: process.version,
    fileCount: files.length,
    totalBytes,
    files,
  };
  const manifestPath = path.join(stagingDir, MANIFEST_NAME);
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return manifest;
}

function packBundle({ sourceDir = SCRIPT_DIR, outPath }) {
  const resolvedSource = path.resolve(sourceDir);
  const resolvedOut = path.resolve(outPath);

  if (isArchivePath(resolvedOut)) {
    const tmpStage = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-pack-'));
    try {
      const manifest = packToDir(resolvedSource, tmpStage);
      verifyExtractedDirectory(tmpStage, { requireWhitelist: true });
      fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
      const items = [MANIFEST_NAME, ...manifest.files.map((f) => f.path)];
      // 校验归档列表顺序确定性
      runTar(['-czf', resolvedOut, '-C', tmpStage, ...items]);
      const archiveStat = fs.statSync(resolvedOut);
      const archiveSha256 = computeSha256(resolvedOut);
      return {
        ok: true,
        mode: 'archive',
        outPath: resolvedOut,
        archiveSizeBytes: archiveStat.size,
        archiveSha256,
        fileCount: manifest.fileCount,
        totalBytes: manifest.totalBytes,
        manifest,
      };
    } finally {
      fs.rmSync(tmpStage, { recursive: true, force: true });
    }
  }

  // 目录模式
  if (fs.existsSync(resolvedOut) && fs.readdirSync(resolvedOut).length > 0) {
    throw new Error(`输出目录已存在且非空，已拒绝覆盖: ${resolvedOut}`);
  }
  const manifest = packToDir(resolvedSource, resolvedOut);
  verifyExtractedDirectory(resolvedOut, { requireWhitelist: true });
  return {
    ok: true,
    mode: 'directory',
    outPath: resolvedOut,
    fileCount: manifest.fileCount,
    totalBytes: manifest.totalBytes,
    manifest,
  };
}

function unpackBundle({ fromPath, destDir, verify = true }) {
  const resolvedFrom = path.resolve(fromPath);
  const resolvedDest = path.resolve(destDir);
  if (!fs.existsSync(resolvedFrom)) {
    throw new Error(`源包或目录不存在: ${resolvedFrom}`);
  }
  if (fs.existsSync(resolvedDest) && fs.readdirSync(resolvedDest).length > 0) {
    throw new Error(`解包目标目录已存在且非空，已拒绝覆盖: ${resolvedDest}`);
  }
  fs.mkdirSync(resolvedDest, { recursive: true });

  const stat = assertNotSymlink(resolvedFrom, '源包');
  if (stat.isDirectory()) {
    const manifestPath = path.join(resolvedFrom, MANIFEST_NAME);
    if (!fs.existsSync(manifestPath)) {
      throw new Error(`源目录缺少 manifest.json: ${manifestPath}`);
    }
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (!Array.isArray(manifest.files)) {
      throw new Error('源目录 manifest.json 缺少 files 数组');
    }
    for (const entry of manifest.files) {
      const rel = normalizeRelPath(entry.path);
      if (!BUNDLE_FILE_SET.has(rel)) {
        throw new Error(`源目录 manifest 包含非白名单文件: ${rel}`);
      }
      const srcFile = path.resolve(resolvedFrom, ...rel.split('/'));
      const dstFile = path.resolve(resolvedDest, ...rel.split('/'));
      assertNotSymlink(srcFile, rel);
      fs.mkdirSync(path.dirname(dstFile), { recursive: true });
      fs.copyFileSync(srcFile, dstFile);
    }
    fs.copyFileSync(manifestPath, path.join(resolvedDest, MANIFEST_NAME));
  } else if (isArchivePath(resolvedFrom)) {
    // 先检查 tar 条目列表防路径穿越/符号链接/非白名单
    const listing = runTar(['-tzf', resolvedFrom]);
    const entries = listing
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    for (const rawEntry of entries) {
      if (rawEntry.endsWith('/')) continue;
      const rel = normalizeRelPath(rawEntry);
      if (rel !== MANIFEST_NAME && !BUNDLE_FILE_SET.has(rel)) {
        throw new Error(`归档内包含非白名单文件，已拒绝解包: ${rel}`);
      }
    }
    runTar(['-xzf', resolvedFrom, '-C', resolvedDest]);
  } else {
    throw new Error(`不支持的源包格式（仅支持目录或 .tar.gz/.tgz）: ${resolvedFrom}`);
  }

  let verification = null;
  if (verify) {
    verification = verifyExtractedDirectory(resolvedDest, { requireWhitelist: true });
  }
  return {
    ok: true,
    fromPath: resolvedFrom,
    destDir: resolvedDest,
    verified: verify,
    fileCount: verification?.fileCount ?? null,
    totalBytes: verification?.totalBytes ?? null,
  };
}

function parseArgs(argv) {
  const opts = {
    list: false,
    out: null,
    sourceDir: SCRIPT_DIR,
    unpack: null,
    from: null,
    verifyDir: null,
    verify: false,
    json: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) {
        throw new Error(`参数 ${arg} 缺少值`);
      }
      i += 1;
      return argv[i];
    };
    switch (arg) {
      case '--list':
        opts.list = true;
        break;
      case '--out':
        opts.out = next();
        break;
      case '--source-dir':
        opts.sourceDir = next();
        break;
      case '--unpack':
        opts.unpack = next();
        break;
      case '--from':
      case '--archive':
      case '--in':
        opts.from = next();
        break;
      case '--verify-dir':
        opts.verifyDir = next();
        break;
      case '--verify':
        opts.verify = true;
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

function printHelp() {
  const text = `用法:
  node ./pack-bundle.mjs --list [--json]
  node ./pack-bundle.mjs --out <archive.tar.gz | bundleDir> [--source-dir <dir>] [--json]
  node ./pack-bundle.mjs --unpack <destDir> --from <archive.tar.gz | bundleDir> [--verify] [--json]
  node ./pack-bundle.mjs --verify-dir <extractedDir> [--json]

说明:
  仅打包运行第三单所需的最小脱敏白名单文件（剥离 prototypes/native-agent/ 前缀），
  生成含每个文件字节数与 SHA-256 的 manifest.json。严禁包含 .git/.local/docs/research/review.json/*.log/.env 或明文凭据。
`;
  process.stdout.write(text);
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

  if (opts.help || (!opts.list && !opts.out && !opts.unpack && !opts.verifyDir)) {
    printHelp();
    if (!opts.help) process.exitCode = 1;
    return;
  }

  try {
    let result;
    if (opts.list) {
      result = {
        ok: true,
        package: PACKAGE_NAME,
        sourceDir: path.resolve(opts.sourceDir),
        fileCount: BUNDLE_FILES.length,
        files: [...BUNDLE_FILES],
      };
      if (opts.json) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        for (const f of BUNDLE_FILES) {
          process.stdout.write(`${f}\n`);
        }
      }
      return;
    }

    if (opts.verifyDir) {
      result = verifyExtractedDirectory(opts.verifyDir, { requireWhitelist: true });
    } else if (opts.unpack) {
      if (!opts.from) {
        throw new Error('--unpack 需要配合 --from <archive.tar.gz | bundleDir> 使用');
      }
      result = unpackBundle({
        fromPath: opts.from,
        destDir: opts.unpack,
        verify: opts.verify,
      });
    } else if (opts.out) {
      result = packBundle({
        sourceDir: opts.sourceDir,
        outPath: opts.out,
      });
    }

    if (opts.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      process.stdout.write(
        `成功: ${JSON.stringify({
          ok: result.ok,
          mode: result.mode ?? (opts.unpack ? 'unpack' : 'verify'),
          outPath: result.outPath ?? result.destDir ?? result.dir,
          fileCount: result.fileCount,
          totalBytes: result.totalBytes,
          archiveSha256: result.archiveSha256 ?? undefined,
          verified: result.verified ?? (opts.verifyDir ? true : undefined),
        })}\n`,
      );
    }
  } catch (err) {
    if (opts.json) {
      process.stdout.write(
        `${JSON.stringify({ ok: false, error: { code: 'ERR_BUNDLE_OP_FAILED', message: err.message } }, null, 2)}\n`,
      );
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
