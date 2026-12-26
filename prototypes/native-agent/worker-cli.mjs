#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { WorkerClient } from './lib/worker-core.mjs';

function parseArgs(argv) {
  let configPath = null;
  let once = false;
  let jsonMode = false;
  let urlOverride = null;
  let pollIntervalOverride = null;
  let mockFaultOverride = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--config') {
      configPath = argv[++i] ?? null;
    } else if (arg.startsWith('--config=')) {
      configPath = arg.slice('--config='.length);
    } else if (arg === '--once') {
      once = true;
    } else if (arg === '--json') {
      jsonMode = true;
    } else if (arg === '--url') {
      urlOverride = argv[++i] ?? null;
    } else if (arg.startsWith('--url=')) {
      urlOverride = arg.slice('--url='.length);
    } else if (arg === '--poll-interval-ms') {
      pollIntervalOverride = Number.parseInt(argv[++i] ?? '', 10);
    } else if (arg.startsWith('--poll-interval-ms=')) {
      pollIntervalOverride = Number.parseInt(arg.slice('--poll-interval-ms='.length), 10);
    } else if (arg === '--mock-fault') {
      mockFaultOverride = argv[++i] ?? null;
    } else if (arg.startsWith('--mock-fault=')) {
      mockFaultOverride = arg.slice('--mock-fault='.length);
    } else if (arg === '--help' || arg === '-h') {
      process.stdout.write(
        '用法: node ./worker-cli.mjs --config <path> [--once] [--url <url>] [--poll-interval-ms <ms>] [--mock-fault <name>] [--json]\n',
      );
      process.exit(0);
    } else {
      throw new Error(`未知参数: ${arg}`);
    }
  }

  if (!configPath) {
    throw new Error('必须指定 --config <path>');
  }
  return {
    configPath: path.resolve(configPath),
    once,
    jsonMode,
    urlOverride,
    pollIntervalOverride,
    mockFaultOverride,
  };
}

function resolveConfiguredPath(baseDir, value) {
  if (!value) return undefined;
  return path.isAbsolute(value) ? value : path.resolve(baseDir, value);
}

function resolveToken(config) {
  if (typeof config.tokenEnv === 'string' && config.tokenEnv.trim()) {
    const envName = config.tokenEnv.trim();
    const val = process.env[envName];
    if (!val || !val.trim()) {
      throw new Error(`环境变量 ${envName} 未设置或为空`);
    }
    return val.trim();
  }
  if (typeof config.token === 'string' && config.token.trim()) {
    return config.token.trim();
  }
  throw new Error('config 必须提供 tokenEnv 或 token');
}

function resolveProjectMappings(baseDir, rawMappings = {}) {
  const out = {};
  for (const [repoId, val] of Object.entries(rawMappings)) {
    if (typeof val === 'string') {
      out[repoId] = resolveConfiguredPath(baseDir, val);
    } else if (val && typeof val === 'object') {
      const target = val.originPath ?? val.repoPath;
      out[repoId] = {
        ...val,
        originPath: target ? resolveConfiguredPath(baseDir, target) : undefined,
      };
    }
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const rawText = fs.readFileSync(args.configPath, 'utf8');
  const config = JSON.parse(rawText);
  const configDir = path.dirname(args.configPath);

  const token = resolveToken(config);
  const runDir = resolveConfiguredPath(configDir, config.runDir ?? './worker-run');
  const coordinatorUrl = args.urlOverride ?? config.coordinatorUrl;
  const pollIntervalMs = Number.isInteger(args.pollIntervalOverride)
    ? args.pollIntervalOverride
    : config.pollIntervalMs;

  const worker = new WorkerClient({
    workerId: config.workerId,
    nodeId: config.nodeId,
    projectId: config.projectId,
    coordinatorUrl,
    token,
    executor: config.executor ?? 'mock',
    runDir,
    projectMappings: resolveProjectMappings(configDir, config.projectMappings ?? {}),
    allowedModels: config.allowedModels,
    protectedBranches: config.protectedBranches,
    allowedBranchPrefixes: config.allowedBranchPrefixes,
    allowedPaths: config.allowedPaths,
    confirmNativeModelBeforeWrite: config.confirmNativeModelBeforeWrite,
    model: config.model,
    effort: config.effort,
    timeoutMs: config.timeoutMs,
    maxAttempts: config.maxAttempts,
    pollIntervalMs,
    httpTimeoutMs: config.httpTimeoutMs,
    capabilities: config.capabilities,
    version: config.version,
    mockFault: args.mockFaultOverride ?? config.mockFault ?? null,
    claudeCommandPath: config.claudeCommandPath,
    codexPath: config.codexPath,
    opencodeCommandPath: config.opencodeCommandPath,
    configDir,
    cleanupWorktreeOnSuccess: config.cleanupWorktreeOnSuccess,
    onLog: (evt) => {
      if (args.jsonMode) {
        if (evt.event !== 'worker.tick' || evt.claimed || evt.recovery?.recovered !== 'none' || !evt.ok) {
          process.stdout.write(`${JSON.stringify(evt)}\n`);
        }
      } else if (evt.event !== 'worker.tick' || evt.claimed || evt.recovery?.recovered !== 'none' || !evt.ok) {
        process.stdout.write(`[worker] ${JSON.stringify(evt)}\n`);
      }
    },
  });

  if (args.once) {
    const res = await worker.runOnce();
    if (args.jsonMode) {
      process.stdout.write(`${JSON.stringify(res)}\n`);
    } else {
      process.stdout.write(`[worker] once result=${JSON.stringify(res)}\n`);
    }
    process.exit(res.ok ? 0 : 1);
    return;
  }

  const readyInfo = {
    ok: true,
    event: 'worker.ready',
    workerId: worker.workerId,
    nodeId: worker.nodeId,
    projectId: worker.projectId,
    executor: worker.executor,
    pid: process.pid,
    runDir: worker.runDir,
    coordinatorUrl: worker.coordinatorUrl,
    pollIntervalMs: worker.pollIntervalMs,
  };
  if (args.jsonMode) {
    process.stdout.write(`${JSON.stringify(readyInfo)}\n`);
  } else {
    process.stdout.write(
      `[worker] ready id=${worker.workerId} node=${worker.nodeId} executor=${worker.executor} pid=${process.pid}\n`,
    );
  }

  let shuttingDown = false;
  async function shutdown(signalName) {
    if (shuttingDown) return;
    shuttingDown = true;
    worker.stop();
    await worker.sendHeartbeat('offline').catch(() => {});
    const stoppedInfo = {
      ok: true,
      event: 'worker.stopped',
      signal: signalName,
      workerId: worker.workerId,
      pid: process.pid,
    };
    if (args.jsonMode) {
      process.stdout.write(`${JSON.stringify(stoppedInfo)}\n`);
    } else {
      process.stdout.write(`[worker] stopped signal=${signalName}\n`);
    }
    process.exit(0);
  }

  process.on('SIGINT', () => { shutdown('SIGINT').catch(() => process.exit(1)); });
  process.on('SIGTERM', () => { shutdown('SIGTERM').catch(() => process.exit(1)); });

  await worker.runLoop();
}

main().catch((err) => {
  process.stderr.write(
    `${JSON.stringify({ ok: false, error: { code: err.code ?? 'ERR_WORKER_START', message: err.message } })}\n`,
  );
  process.exit(1);
});
