#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { startCoordinator } from './lib/coordinator.mjs';

function parseArgs(argv) {
  let configPath = null;
  let jsonMode = false;
  let allowNonLoopback = false;
  let portOverride = null;
  let hostOverride = null;
  let enableSimulatedHumanOverride = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--config') {
      configPath = argv[++i] ?? null;
    } else if (arg.startsWith('--config=')) {
      configPath = arg.slice('--config='.length);
    } else if (arg === '--json') {
      jsonMode = true;
    } else if (arg === '--allow-non-loopback') {
      allowNonLoopback = true;
    } else if (arg === '--enable-simulated-human') {
      enableSimulatedHumanOverride = true;
    } else if (arg === '--port') {
      portOverride = Number.parseInt(argv[++i] ?? '', 10);
    } else if (arg.startsWith('--port=')) {
      portOverride = Number.parseInt(arg.slice('--port='.length), 10);
    } else if (arg === '--host') {
      hostOverride = argv[++i] ?? null;
    } else if (arg.startsWith('--host=')) {
      hostOverride = arg.slice('--host='.length);
    } else if (arg === '--help' || arg === '-h') {
      process.stdout.write(
        '用法: node ./coordinator-cli.mjs --config <path> [--port <n>] [--host <addr>] [--allow-non-loopback] [--enable-simulated-human] [--json]\n',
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
    jsonMode,
    allowNonLoopback,
    portOverride,
    hostOverride,
    enableSimulatedHumanOverride,
  };
}

function resolveConfiguredPath(baseDir, value) {
  if (!value) return undefined;
  return path.isAbsolute(value) ? value : path.resolve(baseDir, value);
}

function resolveTokens(rawTokens = []) {
  if (!Array.isArray(rawTokens)) {
    throw new TypeError('config.tokens 必须是数组');
  }
  const resolved = [];
  for (const item of rawTokens) {
    if (!item || typeof item !== 'object') {
      throw new TypeError('token 配置项必须是对象');
    }
    let tokenValue = null;
    if (typeof item.tokenEnv === 'string' && item.tokenEnv.trim()) {
      const envName = item.tokenEnv.trim();
      const fromEnv = process.env[envName];
      if (!fromEnv || !fromEnv.trim()) {
        throw new Error(`环境变量 ${envName} 未设置或为空（actorId=${item.actorId ?? 'unknown'}）`);
      }
      tokenValue = fromEnv.trim();
    } else if (typeof item.token === 'string' && item.token.trim()) {
      tokenValue = item.token.trim();
    } else {
      throw new Error(`token 配置项必须提供 tokenEnv 或 token（actorId=${item.actorId ?? 'unknown'}）`);
    }
    resolved.push({
      token: tokenValue,
      tokenId: item.tokenId,
      actorId: item.actorId,
      actorType: item.actorType,
      workerId: item.workerId,
      projectId: item.projectId,
      allowedActions: item.allowedActions,
      allowedNodes: item.allowedNodes,
      revoked: item.revoked,
    });
  }
  return resolved;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const rawText = fs.readFileSync(args.configPath, 'utf8');
  const config = JSON.parse(rawText);
  const configDir = path.dirname(args.configPath);

  const host = args.hostOverride ?? config.host ?? '127.0.0.1';
  const port = Number.isInteger(args.portOverride)
    ? args.portOverride
    : Number.isInteger(config.port)
      ? config.port
      : 0;
  const allowNonLoopback = Boolean(args.allowNonLoopback || config.allowNonLoopback);
  const enableSimulatedHuman =
    args.enableSimulatedHumanOverride !== null
      ? args.enableSimulatedHumanOverride
      : Boolean(config.enableSimulatedHuman);

  const stateFile = resolveConfiguredPath(configDir, config.stateFile);
  const bundleDir = resolveConfiguredPath(configDir, config.bundleDir);
  const tokens = resolveTokens(config.tokens ?? []);
  const nodes = Array.isArray(config.nodes) ? config.nodes : [];

  let coordinator;
  let shuttingDown = false;
  async function shutdown(signalName, { alreadyClosed = false } = {}) {
    if (shuttingDown) return;
    shuttingDown = true;
    const metrics = coordinator.getMetrics();
    if (!alreadyClosed) {
      await coordinator.close();
    }
    const stoppedInfo = {
      ok: true,
      event: 'coordinator.stopped',
      signal: signalName,
      pid: process.pid,
      instanceId: coordinator.instanceId,
      uptimeMs: metrics.uptimeMs,
      dispatchCount: metrics.dispatchCount,
      reconciledOnRestart: metrics.reconciledOnRestart,
      idleModelCalls: null,
      counts: metrics.counts,
    };
    if (args.jsonMode) {
      process.stdout.write(`${JSON.stringify(stoppedInfo)}\n`);
    } else {
      process.stdout.write(`[coordinator] stopped signal=${signalName}\n`);
    }
    process.exit(0);
  }

  coordinator = await startCoordinator({
    stateFile,
    bundleDir,
    host,
    port,
    allowNonLoopback,
    nodes,
    tokens,
    enableSimulatedHuman,
    maxBundleBytes: config.maxBundleBytes,
    onShutdownRequested: ({ reason }) => {
      shutdown(reason ?? 'admin_shutdown', { alreadyClosed: true }).catch(() => process.exit(0));
    },
  });

  const readyInfo = {
    ok: true,
    event: 'coordinator.ready',
    url: coordinator.url,
    host: coordinator.host,
    port: coordinator.port,
    pid: process.pid,
    instanceId: coordinator.instanceId,
    stateFile: stateFile ?? null,
    bundleDir: bundleDir ?? null,
    enableSimulatedHuman,
    tokenCount: tokens.length,
    nodeCount: nodes.length,
    idleModelCalls: null,
  };

  if (args.jsonMode) {
    process.stdout.write(`${JSON.stringify(readyInfo)}\n`);
  } else {
    process.stdout.write(
      `[coordinator] ready url=${coordinator.url} pid=${process.pid} instanceId=${coordinator.instanceId} simulatedHuman=${enableSimulatedHuman}\n`,
    );
  }

  process.on('SIGINT', () => {
    shutdown('SIGINT').catch((err) => {
      process.stderr.write(`[coordinator] shutdown error: ${err.message}\n`);
      process.exit(1);
    });
  });
  process.on('SIGTERM', () => {
    shutdown('SIGTERM').catch((err) => {
      process.stderr.write(`[coordinator] shutdown error: ${err.message}\n`);
      process.exit(1);
    });
  });
}

main().catch((err) => {
  process.stderr.write(`${JSON.stringify({ ok: false, error: { code: err.code ?? 'ERR_COORDINATOR_START', message: err.message } })}\n`);
  process.exit(1);
});
