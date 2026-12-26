#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { normalizeExecutorVendor } from './lib/protocol.mjs';
import { resolveOpenCodeWorkerConfig } from './lib/worker-core.mjs';

const VALID_ROLES = new Set(['coordinator', 'worker', 'initiator', 'operator']);
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const ALLOWED_NON_LOOPBACK_MODES = new Set([
  'ssh_tunnel',
  'tailscale',
  'wireguard',
  'private_lan_confirmed',
  'tls',
]);
const COMMIT_SHA_RE = /^[0-9a-f]{40}$/i;
const CONFLICT_CLAUDE_PATH = 'd:\\develop\\nodejs\\claude.cmd';

function parseArgs(argv) {
  const opts = {
    role: null,
    config: null,
    url: null,
    tokenEnv: null,
    baseCommit: null,
    repoId: null,
    skipHealth: false,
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
      case '--role':
        opts.role = next();
        break;
      case '--config':
        opts.config = next();
        break;
      case '--url':
        opts.url = next();
        break;
      case '--token-env':
        opts.tokenEnv = next();
        break;
      case '--base-commit':
        opts.baseCommit = next();
        break;
      case '--repo-id':
        opts.repoId = next();
        break;
      case '--skip-health':
        opts.skipHealth = true;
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
  process.stdout.write(`用法:
  node ./preflight.mjs --role coordinator|worker|initiator|operator [--config <path>] [options] [--json]

选项:
  --role <role>         必填：coordinator | worker | initiator | operator
  --config <path>       角色配置文件路径（JSON）
  --url <url>           覆盖协调器地址
  --token-env <NAME>    覆盖凭据环境变量名（绝不打印值）
  --repo-id <id>        指定校验的逻辑项目 ID
  --base-commit <sha>   指定校验的 40 位基准提交哈希
  --skip-health         跳过协调器 /health 连通性探测
  --json                输出严格机器可读 JSON
`);
}

function parseSemver(text) {
  const m = String(text).match(/(\d+)\.(\d+)(?:\.(\d+))?/);
  if (!m) return null;
  return {
    major: Number.parseInt(m[1], 10),
    minor: Number.parseInt(m[2], 10),
    patch: m[3] ? Number.parseInt(m[3], 10) : 0,
    raw: m[0],
  };
}

function compareSemver(a, b) {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  return a.patch - b.patch;
}

function runProbeCmd(cmd, args, timeoutMs = 8000) {
  const res = spawnSync(cmd, args, {
    encoding: 'utf8',
    windowsHide: true,
    timeout: timeoutMs,
  });
  return {
    error: res.error ?? null,
    status: res.status,
    stdout: (res.stdout ?? '').trim(),
    stderr: (res.stderr ?? '').trim(),
  };
}

function whereHits(toolName) {
  if (process.platform === 'win32') {
    const res = runProbeCmd('where.exe', [toolName], 5000);
    if (res.error || res.status !== 0 || !res.stdout) return [];
    return res.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  }
  const res = runProbeCmd('which', ['-a', toolName], 5000);
  if (res.error || res.status !== 0 || !res.stdout) return [];
  return res.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
}

function probeToolVersion(commandPath) {
  const ext = path.extname(commandPath).toLowerCase();
  let res;
  if (process.platform === 'win32' && (ext === '.cmd' || ext === '.bat')) {
    res = spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${commandPath}" --version`], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 8000,
      windowsVerbatimArguments: true,
    });
    res = {
      error: res.error ?? null,
      status: res.status,
      stdout: (res.stdout ?? '').trim(),
      stderr: (res.stderr ?? '').trim(),
    };
  } else if (process.platform === 'win32' && ext === '.ps1') {
    res = runProbeCmd('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', commandPath, '--version'], 8000);
  } else {
    res = runProbeCmd(commandPath, ['--version'], 8000);
  }
  const combined = [res.stdout, res.stderr].filter(Boolean).join('\n').trim();
  return {
    ok: !res.error && res.status === 0,
    versionText: combined.split(/\r?\n/)[0] || null,
    error: res.error?.message ?? (res.status !== 0 ? combined || `exit=${res.status}` : null),
  };
}

function detectRtkHookRisk() {
  const home = os.homedir();
  const candidates = [
    path.join(home, '.claude', 'settings.json'),
    path.join(home, '.claude', 'settings.local.json'),
  ];
  const findings = [];
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    try {
      const text = fs.readFileSync(file, 'utf8');
      if (/\brtk\b/i.test(text)) {
        findings.push(file);
      }
    } catch {
      // 忽略无法读取的配置
    }
  }
  return findings;
}

function normalizeCmp(p) {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function checkDirectorySafeAndWritable(targetPath, label) {
  if (!targetPath) {
    return { status: 'skip', blocking: false, detail: `未配置 ${label}` };
  }
  const resolved = path.resolve(targetPath);
  // 向上查找最近存在的路径检查符号链接/联接点
  let cursor = resolved;
  const missingTail = [];
  while (!fs.existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    missingTail.unshift(path.basename(cursor));
    cursor = parent;
  }

  let lstat;
  try {
    lstat = fs.lstatSync(cursor);
  } catch (err) {
    return {
      status: 'fail',
      blocking: true,
      detail: `无法检查路径 ${cursor}: ${err.message}`,
      data: { path: resolved },
    };
  }
  if (lstat.isSymbolicLink()) {
    return {
      status: 'fail',
      blocking: true,
      detail: `路径存在符号链接或联接点，已阻断: ${cursor}`,
      data: { path: resolved, inspected: cursor },
    };
  }
  try {
    const real = fs.realpathSync.native(cursor);
    if (normalizeCmp(real) !== normalizeCmp(cursor)) {
      return {
        status: 'fail',
        blocking: true,
        detail: `路径真实解析与字面路径不一致（疑似联接点/重定向）: ${cursor} -> ${real}`,
        data: { path: resolved, inspected: cursor, real },
      };
    }
  } catch (err) {
    return {
      status: 'fail',
      blocking: true,
      detail: `无法解析真实路径 ${cursor}: ${err.message}`,
      data: { path: resolved },
    };
  }

  if (!lstat.isDirectory()) {
    return {
      status: 'fail',
      blocking: true,
      detail: `父路径不是目录: ${cursor}`,
      data: { path: resolved, inspected: cursor },
    };
  }

  // 在最近已存在的目录创建并立即删除写权限探针文件
  const probeFile = path.join(cursor, `.fleet-preflight-${process.pid}-${crypto.randomBytes(4).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(probeFile, 'ok', { flag: 'wx' });
    fs.unlinkSync(probeFile);
  } catch (err) {
    try {
      if (fs.existsSync(probeFile)) fs.unlinkSync(probeFile);
    } catch {
      // ignore cleanup error
    }
    return {
      status: 'fail',
      blocking: true,
      detail: `目录不可写 (${cursor}): ${err.message}`,
      data: { path: resolved, inspected: cursor },
    };
  }

  return {
    status: 'pass',
    blocking: false,
    detail: missingTail.length === 0
      ? `目录安全且可写: ${resolved}`
      : `目标尚未创建，最近父目录安全且可写: ${cursor}（待创建: ${missingTail.join('/')}）`,
    data: { path: resolved, inspected: cursor, exists: missingTail.length === 0 },
  };
}

function isLoopbackHost(hostname) {
  const h = String(hostname || '').trim().toLowerCase();
  return LOOPBACK_HOSTS.has(h) || h === '127.0.0.1' || h.startsWith('127.');
}

function findPlaintextSecrets(obj, pointer = '$', hits = []) {
  if (!obj || typeof obj !== 'object') return hits;
  if (Array.isArray(obj)) {
    obj.forEach((v, i) => findPlaintextSecrets(v, `${pointer}[${i}]`, hits));
    return hits;
  }
  for (const [k, v] of Object.entries(obj)) {
    const ptr = `${pointer}.${k}`;
    if ((k === 'token' || k === 'apiKey') && typeof v === 'string' && v.trim() !== '') {
      hits.push(ptr);
    }
    findPlaintextSecrets(v, ptr, hits);
  }
  return hits;
}

async function checkHealth(baseUrl) {
  const target = `${baseUrl.replace(/\/+$/, '')}/health`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(target, { signal: controller.signal, headers: { Accept: 'application/json' } });
    const text = await res.text();
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
    if (!res.ok || !parsed?.ok) {
      return {
        status: 'fail',
        blocking: true,
        detail: `协调器 /health 返回异常: HTTP ${res.status}`,
        data: { url: target, httpStatus: res.status },
      };
    }
    return {
      status: 'pass',
      blocking: false,
      detail: `协调器健康检查通过: ${target}`,
      data: { url: target, status: parsed.status ?? 'ready', reconciledOnRestart: parsed.reconciledOnRestart ?? null },
    };
  } catch (err) {
    const aborted = err?.name === 'AbortError' || err?.code === 'ABORT_ERR';
    return {
      status: 'fail',
      blocking: true,
      detail: aborted ? `协调器 /health 超时 (5000ms): ${target}` : `协调器不可达 (${target}): ${err.message}`,
      data: { url: target },
    };
  } finally {
    clearTimeout(timer);
  }
}

function checkBaseCommitInRepo(repoPath, baseCommit) {
  const resolved = path.resolve(repoPath);
  if (!fs.existsSync(resolved)) {
    return { ok: false, detail: `仓库/基准源路径不存在: ${resolved}` };
  }
  const stat = fs.statSync(resolved);
  if (stat.isFile()) {
    // 可能是 Git bundle
    const res = runProbeCmd('git', ['bundle', 'list-heads', resolved], 8000);
    if (res.error || res.status !== 0) {
      return { ok: false, detail: `无法读取 Git bundle (${resolved}): ${res.stderr || res.error?.message}` };
    }
    if (baseCommit) {
      const found = res.stdout.toLowerCase().includes(baseCommit.toLowerCase());
      return found
        ? { ok: true, detail: `bundle 包含目标提交 ${baseCommit}` }
        : { ok: false, detail: `bundle 未列出目标提交 ${baseCommit}` };
    }
    return { ok: true, detail: `Git bundle 可读: ${resolved}` };
  }

  const checkGit = runProbeCmd('git', ['-C', resolved, 'rev-parse', '--is-bare-repository'], 5000);
  if (checkGit.error || checkGit.status !== 0) {
    return { ok: false, detail: `不是有效 Git 仓库: ${resolved}` };
  }
  if (baseCommit) {
    const cat = runProbeCmd('git', ['-C', resolved, 'cat-file', '-e', `${baseCommit}^{commit}`], 5000);
    if (cat.error || cat.status !== 0) {
      return { ok: false, detail: `仓库中找不到基准提交 ${baseCommit}: ${resolved}` };
    }
    return { ok: true, detail: `基准提交 ${baseCommit} 在仓库中存在` };
  }
  return { ok: true, detail: `有效 Git 仓库 (bare=${checkGit.stdout.trim()}): ${resolved}` };
}

async function runPreflight(opts) {
  const checks = [];
  const push = (id, name, outcome) => {
    checks.push({ id, name, ...outcome });
  };

  // 1. Node.js >= 18
  const nodeVer = parseSemver(process.versions.node);
  if (nodeVer && nodeVer.major >= 18) {
    push('node_version', 'Node.js 版本 (>= 18)', {
      status: 'pass',
      blocking: false,
      detail: `Node.js ${process.version}`,
      data: { version: process.version },
    });
  } else {
    push('node_version', 'Node.js 版本 (>= 18)', {
      status: 'fail',
      blocking: true,
      detail: `需要 Node.js >= 18，当前 ${process.version}`,
      data: { version: process.version },
    });
  }

  // 2. Git >= 2.28
  const gitRes = runProbeCmd('git', ['--version'], 5000);
  const gitVer = gitRes.status === 0 ? parseSemver(gitRes.stdout) : null;
  if (gitVer && compareSemver(gitVer, { major: 2, minor: 28, patch: 0 }) >= 0) {
    push('git_version', 'Git 版本 (>= 2.28)', {
      status: 'pass',
      blocking: false,
      detail: gitRes.stdout,
      data: { version: gitVer.raw },
    });
  } else {
    push('git_version', 'Git 版本 (>= 2.28)', {
      status: 'fail',
      blocking: true,
      detail: `需要 Git >= 2.28，当前: ${gitRes.error?.message || gitRes.stdout || gitRes.stderr || '未找到'}`,
    });
  }

  // 3. 配置文件读取与明文凭据警告
  let config = {};
  let configDir = process.cwd();
  if (opts.config) {
    const resolvedCfg = path.resolve(opts.config);
    configDir = path.dirname(resolvedCfg);
    if (!fs.existsSync(resolvedCfg)) {
      push('config_file', '配置文件读取', {
        status: 'fail',
        blocking: true,
        detail: `配置文件不存在: ${resolvedCfg}`,
      });
    } else {
      try {
        config = JSON.parse(fs.readFileSync(resolvedCfg, 'utf8'));
        const plaintextHits = findPlaintextSecrets(config);
        if (plaintextHits.length > 0) {
          push('config_file', '配置文件读取', {
            status: 'warn',
            blocking: false,
            detail: `配置已加载，但检测到明文字段 ${plaintextHits.join(', ')}；建议改用 tokenEnv 引用环境变量`,
            data: { path: resolvedCfg, plaintextFields: plaintextHits },
          });
        } else {
          push('config_file', '配置文件读取', {
            status: 'pass',
            blocking: false,
            detail: `配置已加载且未发现明文凭据字段: ${resolvedCfg}`,
            data: { path: resolvedCfg },
          });
        }
      } catch (err) {
        push('config_file', '配置文件读取', {
          status: 'fail',
          blocking: true,
          detail: `配置文件 JSON 解析失败: ${err.message}`,
        });
      }
    }
  } else {
    push('config_file', '配置文件读取', {
      status: 'skip',
      blocking: false,
      detail: '未提供 --config，仅使用命令行与环境变量进行检查',
    });
  }

  // 4. 角色工具探测（worker / initiator）
  if (opts.role === 'worker' || opts.role === 'initiator') {
    const configuredExecutor = config.executor ?? config.defaultExecutor ?? null;
    const executor = normalizeExecutorVendor(configuredExecutor) ?? configuredExecutor;
    const toolNames = ['claude', 'codex', 'opencode'];
    const toolReport = {};
    const warnings = [];
    const missingRequired = [];

    for (const tool of toolNames) {
      if (tool === 'opencode' && opts.role === 'worker' && executor === tool) {
        try {
          const resolved = resolveOpenCodeWorkerConfig(config, configDir);
          const { resolvedExecutable, isJsEntry } = resolved;
          const version = isJsEntry
            ? runProbeCmd(process.execPath, [resolvedExecutable, '--version'])
            : runProbeCmd(resolvedExecutable, ['--version']);
          const versionText = (version.stdout || version.stderr).split(/\r?\n/)[0];
          const available = version.status === 0 && Boolean(parseSemver(versionText));
          toolReport[tool] = {
            configuredPath: config.opencodeCommandPath ?? null,
            chosenPath: resolvedExecutable,
            pathHits: resolved.pathHits,
            available,
            version: available ? versionText : null,
            model: config.model,
            effort: config.effort ?? null,
          };
          if (!available) missingRequired.push(tool);
        } catch (err) {
          toolReport[tool] = { available: false, code: err.code, error: err.message };
          missingRequired.push(tool);
        }
        continue;
      }
      const hits = whereHits(tool);
      const configuredPath = config.tools?.[tool]?.commandPath ?? config[`${tool}Path`] ?? null;
      const chosen = configuredPath || hits.find((h) => !(process.platform === 'win32' && path.extname(h) === '')) || hits[0] || null;
      let ver = null;
      if (chosen && fs.existsSync(chosen)) {
        ver = probeToolVersion(chosen);
      }
      toolReport[tool] = {
        configuredPath,
        chosenPath: chosen,
        pathHits: hits,
        version: ver?.versionText ?? null,
        available: Boolean(chosen && fs.existsSync(chosen) && ver?.ok),
      };

      if (tool === 'claude') {
        const conflictHit = hits.find((h) => h.toLowerCase() === CONFLICT_CLAUDE_PATH);
        if (conflictHit || fs.existsSync(CONFLICT_CLAUDE_PATH)) {
          warnings.push(
            `检测到潜在旧版 Claude 路径冲突 ${CONFLICT_CLAUDE_PATH}（历史实测为 1.0.98）；建议显式配置 C:\\nvm4w\\nodejs\\claude.cmd`,
          );
        }
      }

      if (executor === tool && !toolReport[tool].available) {
        missingRequired.push(tool);
      }
    }

    const rtkHits = detectRtkHookRisk();
    if (rtkHits.length > 0) {
      warnings.push(`检测到 ~/.claude 配置含 rtk hook 关键词（${rtkHits.join(', ')}），可能重写 Agent 执行的命令行，请在真机联调中留意`);
    }

    if (missingRequired.length > 0) {
      push('role_tools', '原生 Agent CLI 探测', {
        status: 'fail',
        blocking: true,
        detail: toolReport[executor]?.error ?? `配置要求执行器 ${missingRequired.join(', ')} 但未探测到可用版本`,
        data: { executor, tools: toolReport, warnings },
      });
    } else if (warnings.length > 0) {
      push('role_tools', '原生 Agent CLI 探测', {
        status: 'warn',
        blocking: false,
        detail: warnings.join('；'),
        data: { executor, tools: toolReport, warnings },
      });
    } else {
      push('role_tools', '原生 Agent CLI 探测', {
        status: 'pass',
        blocking: false,
        detail: executor === 'mock'
          ? '当前配置为 mock 执行器，已完成本机 CLI 只读探测'
          : '原生 CLI 探测完成',
        data: { executor, tools: toolReport },
      });
    }
  } else {
    push('role_tools', '原生 Agent CLI 探测', {
      status: 'skip',
      blocking: false,
      detail: `角色 ${opts.role} 无需探测原生编码 CLI`,
    });
  }

  // 5. 安全通道策略
  const rawUrl = opts.url ?? config.coordinatorUrl ?? config.url ?? null;
  if (opts.role === 'coordinator') {
    const bindHost = config.host ?? '127.0.0.1';
    const allowNonLoopback = config.allowNonLoopback === true;
    const transportMode = config.transportSecurity ?? null;
    if (isLoopbackHost(bindHost)) {
      push('transport_security', '网络与传输安全策略', {
        status: 'pass',
        blocking: false,
        detail: `协调器仅监听回环地址: ${bindHost}`,
        data: { host: bindHost, loopback: true },
      });
    } else if (allowNonLoopback && transportMode && ALLOWED_NON_LOOPBACK_MODES.has(transportMode)) {
      push('transport_security', '网络与传输安全策略', {
        status: 'warn',
        blocking: false,
        detail: `协调器已显式确认非回环监听 (${bindHost}, mode=${transportMode})；请确保仅限私网/SSH 隧道/TLS`,
        data: { host: bindHost, loopback: false, transportMode },
      });
    } else {
      push('transport_security', '网络与传输安全策略', {
        status: 'fail',
        blocking: true,
        detail: `拒绝明文非回环监听 (${bindHost})：需显式设置 allowNonLoopback=true 且 transportSecurity 属于 ${[...ALLOWED_NON_LOOPBACK_MODES].join('|')}`,
        data: { host: bindHost, loopback: false, allowNonLoopback, transportMode },
      });
    }
  } else if (rawUrl) {
    let parsedUrl;
    try {
      parsedUrl = new URL(rawUrl);
    } catch {
      parsedUrl = null;
    }
    if (!parsedUrl) {
      push('transport_security', '网络与传输安全策略', {
        status: 'fail',
        blocking: true,
        detail: `无效协调器 URL: ${rawUrl}`,
      });
    } else {
      const loopback = isLoopbackHost(parsedUrl.hostname);
      const isHttps = parsedUrl.protocol === 'https:';
      const transportMode = config.transportSecurity ?? null;
      if (loopback || isHttps) {
        push('transport_security', '网络与传输安全策略', {
          status: 'pass',
          blocking: false,
          detail: loopback ? `目标为本机回环地址 (${parsedUrl.origin})` : `目标使用 HTTPS (${parsedUrl.origin})`,
          data: { origin: parsedUrl.origin, loopback, protocol: parsedUrl.protocol },
        });
      } else if (transportMode && ALLOWED_NON_LOOPBACK_MODES.has(transportMode)) {
        push('transport_security', '网络与传输安全策略', {
          status: 'warn',
          blocking: false,
          detail: `非回环 HTTP 地址 (${parsedUrl.origin}) 已显式声明安全通道: ${transportMode}`,
          data: { origin: parsedUrl.origin, loopback: false, transportMode },
        });
      } else {
        push('transport_security', '网络与传输安全策略', {
          status: 'fail',
          blocking: true,
          detail: `拒绝明文外网/非回环 HTTP 连接 (${parsedUrl.origin})：请改用 HTTPS、SSH 隧道至回环地址，或显式配置 transportSecurity (${[...ALLOWED_NON_LOOPBACK_MODES].join('|')})`,
          data: { origin: parsedUrl.origin, loopback: false, protocol: parsedUrl.protocol },
        });
      }
    }
  } else {
    push('transport_security', '网络与传输安全策略', {
      status: 'warn',
      blocking: false,
      detail: '未配置协调器 URL',
    });
  }

  // 6. 凭据环境变量引用检查（绝不打印值！）
  const envRefs = [];
  if (opts.tokenEnv) {
    envRefs.push({ label: '--token-env', envName: opts.tokenEnv, required: true });
  } else if (opts.role === 'coordinator') {
    const tokens = Array.isArray(config.tokens) ? config.tokens : [];
    for (const t of tokens) {
      if (t?.tokenEnv) {
        envRefs.push({ label: `tokens[${t.actorId ?? 'unknown'}]`, envName: t.tokenEnv, required: true });
      }
    }
  } else if (config.tokenEnv) {
    envRefs.push({ label: 'config.tokenEnv', envName: config.tokenEnv, required: true });
  }

  if (envRefs.length === 0) {
    push('credentials_env', '凭据环境变量引用', {
      status: opts.config ? 'warn' : 'skip',
      blocking: false,
      detail: opts.config ? '配置未声明 tokenEnv；若使用本地动态测试配置请注意不要提交明文 token' : '未提供 tokenEnv',
    });
  } else {
    const missing = [];
    const weak = [];
    const present = [];
    for (const ref of envRefs) {
      const val = process.env[ref.envName];
      if (typeof val !== 'string' || val.trim() === '') {
        missing.push(`${ref.label}:${ref.envName}`);
      } else {
        present.push(ref.envName);
        if (val.trim().length < 16) {
          weak.push(`${ref.envName}(len<16)`);
        }
      }
    }
    if (missing.length > 0) {
      push('credentials_env', '凭据环境变量引用', {
        status: 'fail',
        blocking: true,
        detail: `缺少必需的凭据环境变量: ${missing.join(', ')}（未打印任何凭据值）`,
        data: { missing, presentCount: present.length },
      });
    } else if (weak.length > 0) {
      push('credentials_env', '凭据环境变量引用', {
        status: 'warn',
        blocking: false,
        detail: `所有凭据环境变量已设置，但部分长度较短建议加强: ${weak.join(', ')}`,
        data: { presentCount: present.length, weak },
      });
    } else {
      push('credentials_env', '凭据环境变量引用', {
        status: 'pass',
        blocking: false,
        detail: `全部 ${present.length} 个 tokenEnv 环境变量已设置（值已脱敏）`,
        data: { envNames: present },
      });
    }
  }

  // 7. 协调器连通性 /health
  if (opts.role !== 'coordinator' && rawUrl && !opts.skipHealth) {
    push('coordinator_health', '协调器 /health 连通性', await checkHealth(rawUrl));
  } else {
    push('coordinator_health', '协调器 /health 连通性', {
      status: 'skip',
      blocking: false,
      detail: opts.role === 'coordinator' ? 'coordinator 角色自身为服务端' : '已跳过 /health 检查',
    });
  }

  // 8. 项目映射路径与基准提交
  const baseCommit = opts.baseCommit ?? null;
  if (baseCommit && !COMMIT_SHA_RE.test(baseCommit)) {
    push('project_mappings', '项目映射与基准提交', {
      status: 'fail',
      blocking: true,
      detail: `--base-commit 必须是 40 位十六进制 SHA: ${baseCommit}`,
    });
  } else if (opts.role === 'worker' && config.projectMappings && typeof config.projectMappings === 'object') {
    const entries = Object.entries(config.projectMappings);
    const filtered = opts.repoId ? entries.filter(([id]) => id === opts.repoId) : entries;
    if (opts.repoId && filtered.length === 0) {
      push('project_mappings', '项目映射与基准提交', {
        status: 'fail',
        blocking: true,
        detail: `projectMappings 中未找到 repoId: ${opts.repoId}`,
      });
    } else if (filtered.length === 0) {
      push('project_mappings', '项目映射与基准提交', {
        status: 'warn',
        blocking: false,
        detail: 'projectMappings 为空',
      });
    } else {
      const mappingDetails = [];
      let anyFail = false;
      for (const [repoId, rawTarget] of filtered) {
        const target = typeof rawTarget === 'string'
          ? path.resolve(configDir, rawTarget)
          : (rawTarget?.path || rawTarget?.repoPath || rawTarget?.originPath
              ? path.resolve(configDir, rawTarget.path || rawTarget.repoPath || rawTarget.originPath)
              : null);
        if (!target) {
          mappingDetails.push({ repoId, ok: false, detail: '映射缺少路径' });
          anyFail = true;
          continue;
        }
        const chk = checkBaseCommitInRepo(target, baseCommit);
        mappingDetails.push({ repoId, path: target, ...chk });
        if (!chk.ok) anyFail = true;
      }
      push('project_mappings', '项目映射与基准提交', {
        status: anyFail ? 'fail' : 'pass',
        blocking: anyFail,
        detail: mappingDetails.map((m) => `${m.repoId}: ${m.detail}`).join('；'),
        data: { mappings: mappingDetails },
      });
    }
  } else if (opts.role === 'initiator' && config.repoDir) {
    const target = path.resolve(configDir, config.repoDir);
    const chk = checkBaseCommitInRepo(target, baseCommit);
    push('project_mappings', '项目映射与基准提交', {
      status: chk.ok ? 'pass' : 'fail',
      blocking: !chk.ok,
      detail: chk.detail,
      data: { repoDir: target },
    });
  } else {
    push('project_mappings', '项目映射与基准提交', {
      status: 'skip',
      blocking: false,
      detail: '未配置需要校验的项目映射路径',
    });
  }

  // 9. 运行目录写权限与非符号链接/联接点
  const dirChecks = [];
  if (config.runDir) dirChecks.push({ label: 'runDir', p: path.resolve(configDir, config.runDir) });
  if (config.stateFile) dirChecks.push({ label: 'stateFile 父目录', p: path.dirname(path.resolve(configDir, config.stateFile)) });
  if (config.bundleDir) dirChecks.push({ label: 'bundleDir', p: path.resolve(configDir, config.bundleDir) });
  if (config.repoDir && opts.role === 'initiator') dirChecks.push({ label: 'repoDir 父目录', p: path.dirname(path.resolve(configDir, config.repoDir)) });

  if (dirChecks.length === 0) {
    push('run_dir_writable', '运行目录写权限与安全边界', {
      status: 'skip',
      blocking: false,
      detail: '配置未指定运行目录或状态文件路径',
    });
  } else {
    let dirFailed = false;
    const outcomes = [];
    for (const d of dirChecks) {
      const out = checkDirectorySafeAndWritable(d.p, d.label);
      outcomes.push({ label: d.label, ...out });
      if (out.status === 'fail') dirFailed = true;
    }
    push('run_dir_writable', '运行目录写权限与安全边界', {
      status: dirFailed ? 'fail' : 'pass',
      blocking: dirFailed,
      detail: outcomes.map((o) => `${o.label}: ${o.detail}`).join('；'),
      data: { dirs: outcomes },
    });
  }

  const summary = { pass: 0, warn: 0, fail: 0, skip: 0 };
  for (const c of checks) {
    summary[c.status] = (summary[c.status] ?? 0) + 1;
  }
  const ok = !checks.some((c) => c.blocking && c.status === 'fail');

  return {
    ok,
    role: opts.role,
    checkedAt: new Date().toISOString(),
    summary,
    checks,
  };
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`错误: ${err.message}\n`);
    process.exitCode = 1;
    return;
  }

  if (opts.help || !opts.role) {
    printHelp();
    if (!opts.help) process.exitCode = 1;
    return;
  }
  if (!VALID_ROLES.has(opts.role)) {
    process.stderr.write(`错误: 非法 --role "${opts.role}"，可选: ${[...VALID_ROLES].join(', ')}\n`);
    process.exitCode = 1;
    return;
  }

  const report = await runPreflight(opts);
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(`[preflight] role=${report.role} ok=${report.ok} (pass=${report.summary.pass}, warn=${report.summary.warn}, fail=${report.summary.fail}, skip=${report.summary.skip})\n`);
    for (const c of report.checks) {
      process.stdout.write(`  - [${c.status.toUpperCase()}] ${c.name}: ${c.detail}\n`);
    }
  }

  if (!report.ok) {
    process.exitCode = 1;
  }
}

const isEntry =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntry) {
  main();
}
