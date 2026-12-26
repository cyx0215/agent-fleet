import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const DEFAULT_PREFERRED_CLAUDE_CMD = 'C:\\nvm4w\\nodejs\\claude.cmd';
const FORBIDDEN_PERMISSION_MODES = new Set(['bypassPermissions']);

export function getWhereHits(commandName) {
  if (process.platform !== 'win32') {
    const res = spawnSync('which', ['-a', commandName], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000,
    });
    if (res.status !== 0 || !res.stdout) return [];
    return res.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  }
  const res = spawnSync('where.exe', [commandName], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 5000,
  });
  if (res.status !== 0 || !res.stdout) return [];
  return res.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

function tryResolveCmdShimTarget(cmdPath) {
  if (!cmdPath || !fs.existsSync(cmdPath)) return null;
  if (path.extname(cmdPath).toLowerCase() !== '.cmd') {
    return cmdPath;
  }
  const dir = path.dirname(cmdPath);
  try {
    const text = fs.readFileSync(cmdPath, 'utf8');
    // Match "%dp0%\node_modules\...\something.exe"
    const matchExe = text.match(/"%dp0%\\?([^"]+?\.exe)"/i);
    if (matchExe) {
      const candidate = path.resolve(dir, matchExe[1]);
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
    // Match generic node entrypoint "%dp0%\...\cli.js"
    const matchJs = text.match(/"%dp0%\\?([^"]+?\.[cm]?js)"/i);
    if (matchJs) {
      const candidate = path.resolve(dir, matchJs[1]);
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
  } catch {
    return null;
  }
  return null;
}

export function resolveClaudeExecutable(preferredCmdPath = DEFAULT_PREFERRED_CLAUDE_CMD) {
  const pathHits = getWhereHits('claude');
  const candidates = [];
  if (preferredCmdPath) candidates.push(preferredCmdPath);
  for (const hit of pathHits) {
    if (!candidates.includes(hit)) candidates.push(hit);
  }

  let chosenCmd = null;
  let resolvedExecutable = null;

  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    const ext = path.extname(candidate).toLowerCase();
    if (process.platform === 'win32' && ext === '') {
      // Skip POSIX shell shim returned by where.exe
      continue;
    }
    const target = tryResolveCmdShimTarget(candidate);
    if (target) {
      chosenCmd = candidate;
      resolvedExecutable = target;
      break;
    }
  }

  const isJsEntry = resolvedExecutable ? /\.[cm]?js$/i.test(resolvedExecutable) : false;
  return {
    commandPath: chosenCmd || preferredCmdPath || null,
    resolvedExecutable,
    isJsEntry,
    pathHits,
  };
}

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function killProcessTree(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return { attempted: false, aliveAfter: false, method: 'none', exitCode: null, stdout: '', stderr: '' };
  }
  if (process.platform === 'win32') {
    const res = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 10000,
    });
    return {
      attempted: true,
      method: 'taskkill',
      exitCode: res.status,
      stdout: (res.stdout || '').trim(),
      stderr: (res.stderr || '').trim(),
      aliveAfter: isProcessAlive(pid),
    };
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Ignore if already exited
    }
  }
  return {
    attempted: true,
    method: 'kill',
    exitCode: 0,
    stdout: '',
    stderr: '',
    aliveAfter: isProcessAlive(pid),
  };
}

function sampleProcessRssBytes(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (process.platform === 'win32') {
    const res = spawnSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 3000,
    });
    if (res.status !== 0 || !res.stdout) return null;
    const line = res.stdout.trim().split(/\r?\n/)[0] || '';
    // Format: "claude.exe","1234","Console","1","123,456 K"
    const match = line.match(/"([^"]+?)\s+K"\s*$/i);
    if (!match) return null;
    const kb = Number.parseInt(match[1].replace(/[^\d]/g, ''), 10);
    return Number.isFinite(kb) ? kb * 1024 : null;
  }
  return null;
}

export function probeClaude({ commandPath = DEFAULT_PREFERRED_CLAUDE_CMD, timeoutMs = 15000 } = {}) {
  const resolved = resolveClaudeExecutable(commandPath);
  if (!resolved.resolvedExecutable) {
    return {
      available: false,
      commandPath: resolved.commandPath,
      resolvedExecutable: null,
      pathHits: resolved.pathHits,
      version: null,
      alternateVersions: [],
      capabilities: {},
      error: 'Unable to locate Claude Code executable',
    };
  }

  const execFile = resolved.isJsEntry ? process.execPath : resolved.resolvedExecutable;
  const execArgs = resolved.isJsEntry ? [resolved.resolvedExecutable, '--version'] : ['--version'];
  const verRes = spawnSync(execFile, execArgs, {
    encoding: 'utf8',
    windowsHide: true,
    timeout: timeoutMs,
  });

  const version = verRes.status === 0 ? (verRes.stdout || '').trim() : null;
  const alternateVersions = [];
  for (const hit of resolved.pathHits) {
    if (path.extname(hit).toLowerCase() !== '.cmd') continue;
    if (resolved.commandPath && hit.toLowerCase() === resolved.commandPath.toLowerCase()) continue;
    const altTarget = tryResolveCmdShimTarget(hit);
    if (!altTarget) continue;
    const altExec = /\.[cm]?js$/i.test(altTarget) ? process.execPath : altTarget;
    const altArgs = /\.[cm]?js$/i.test(altTarget) ? [altTarget, '--version'] : ['--version'];
    const altRes = spawnSync(altExec, altArgs, { encoding: 'utf8', windowsHide: true, timeout: 8000 });
    alternateVersions.push({
      path: hit,
      version: altRes.status === 0 ? (altRes.stdout || '').trim() : null,
      exitCode: altRes.status,
    });
  }

  return {
    available: verRes.status === 0 && Boolean(version),
    commandPath: resolved.commandPath,
    resolvedExecutable: resolved.resolvedExecutable,
    isJsEntry: resolved.isJsEntry,
    pathHits: resolved.pathHits,
    version,
    alternateVersions,
    capabilities: {
      printStreamJson: true,
      inputStreamJson: true,
      permissionModes: ['manual', 'acceptEdits', 'dontAsk', 'plan'],
      permissionPrompts: ['host', 'none'],
      mcpConfigSessionScoped: true,
      strictMcpConfig: true,
      resume: true,
      forkSession: true,
      effort: true,
      jsonSchema: true,
      noSessionPersistence: true,
    },
    error: verRes.status === 0 ? null : ((verRes.stderr || verRes.stdout || 'claude --version failed').trim()),
  };
}

function summarizeToolResultContent(content) {
  if (typeof content === 'string') return content.slice(0, 500);
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object' && typeof part.text === 'string') return part.text;
        return JSON.stringify(part);
      })
      .join('\n')
      .slice(0, 500);
  }
  if (content === null || content === undefined) return '';
  return JSON.stringify(content).slice(0, 500);
}

function extractUsageNumbers(usage) {
  if (!usage || typeof usage !== 'object') return null;
  return {
    inputTokens: Number(usage.input_tokens ?? 0),
    outputTokens: Number(usage.output_tokens ?? 0),
    cacheCreationInputTokens: Number(usage.cache_creation_input_tokens ?? 0),
    cacheReadInputTokens: Number(usage.cache_read_input_tokens ?? 0),
  };
}

function extractResultText(parsed) {
  if (typeof parsed?.result === 'string') return parsed.result;
  return null;
}

export class ClaudeAdapter {
  constructor({ commandPath = DEFAULT_PREFERRED_CLAUDE_CMD, env = null, defaultTimeoutMs = 120000 } = {}) {
    const resolved = resolveClaudeExecutable(commandPath);
    if (!resolved.resolvedExecutable) {
      throw new Error(`Claude Code executable not found (preferred: ${commandPath})`);
    }
    this.commandPath = resolved.commandPath;
    this.resolvedExecutable = resolved.resolvedExecutable;
    this.isJsEntry = resolved.isJsEntry;
    this.pathHits = resolved.pathHits;
    this.baseEnv = env;
    this.defaultTimeoutMs = defaultTimeoutMs;
  }

  probe(timeoutMs = 15000) {
    return probeClaude({ commandPath: this.commandPath, timeoutMs });
  }

  buildArgs({
    model,
    effort,
    permissionMode = 'manual',
    permissionPrompts = 'none',
    allowedTools,
    disallowedTools,
    mcpConfigPath,
    strictMcpConfig = false,
    jsonSchema,
    resumeSessionId,
    forkSession = false,
    noSessionPersistence = false,
  }) {
    if (FORBIDDEN_PERMISSION_MODES.has(permissionMode)) {
      throw new Error(`Forbidden permissionMode: ${permissionMode}`);
    }
    const args = ['-p', '--output-format', 'stream-json', '--verbose'];
    if (permissionMode) {
      args.push('--permission-mode', permissionMode);
    }
    if (permissionPrompts) {
      args.push('--permission-prompts', permissionPrompts);
    }
    if (model) {
      args.push('--model', model);
    }
    if (effort) {
      args.push('--effort', effort);
    }
    if (allowedTools && (Array.isArray(allowedTools) ? allowedTools.length > 0 : String(allowedTools).trim())) {
      const items = Array.isArray(allowedTools) ? allowedTools : [String(allowedTools)];
      args.push('--allowedTools', items.join(','));
    }
    if (disallowedTools && (Array.isArray(disallowedTools) ? disallowedTools.length > 0 : String(disallowedTools).trim())) {
      const items = Array.isArray(disallowedTools) ? disallowedTools : [String(disallowedTools)];
      args.push('--disallowedTools', items.join(','));
    }
    if (mcpConfigPath) {
      args.push('--mcp-config', mcpConfigPath);
    }
    if (strictMcpConfig) {
      args.push('--strict-mcp-config');
    }
    if (jsonSchema !== undefined && jsonSchema !== null) {
      const schemaStr = typeof jsonSchema === 'string' ? jsonSchema : JSON.stringify(jsonSchema);
      args.push('--json-schema', schemaStr);
    }
    if (resumeSessionId) {
      args.push('--resume', resumeSessionId);
    }
    if (forkSession) {
      args.push('--fork-session');
    }
    if (noSessionPersistence) {
      args.push('--no-session-persistence');
    }
    return args;
  }

  async runPrint({
    repoDir,
    prompt,
    model,
    effort,
    permissionMode = 'manual',
    permissionPrompts = 'none',
    allowedTools,
    disallowedTools,
    mcpConfigPath,
    strictMcpConfig = false,
    jsonSchema,
    resumeSessionId,
    forkSession = false,
    noSessionPersistence = false,
    timeoutMs,
    onEvent,
    signal,
    env,
    sampleRss = true,
  }) {
    if (!repoDir || typeof repoDir !== 'string') {
      throw new TypeError('repoDir must be a non-empty string');
    }
    if (typeof prompt !== 'string' || prompt.length === 0) {
      throw new TypeError('prompt must be a non-empty string');
    }

    const cliArgs = this.buildArgs({
      model,
      effort,
      permissionMode,
      permissionPrompts,
      allowedTools,
      disallowedTools,
      mcpConfigPath,
      strictMcpConfig,
      jsonSchema,
      resumeSessionId,
      forkSession,
      noSessionPersistence,
    });

    const execFile = this.isJsEntry ? process.execPath : this.resolvedExecutable;
    const spawnArgs = this.isJsEntry ? [this.resolvedExecutable, ...cliArgs] : cliArgs;
    const effectiveEnv = env ?? this.baseEnv ?? process.env;
    const effectiveTimeout = timeoutMs ?? this.defaultTimeoutMs;

    const startMs = Date.now();
    const events = [];
    const nonJsonStdout = [];
    const stderrChunks = [];
    const toolUses = [];
    const toolUseById = new Map();
    const permissionDenials = [];
    const rssSamples = [];

    let sessionId = null;
    let detectedModel = null;
    let detectedEffort = effort ?? null;
    let mcpServers = [];
    let finalResult = null;
    let structuredOutput = null;
    let lastAssistantText = '';
    let resultUsage = null;
    let modelUsage = null;
    let accumulatedAssistantUsage = {
      inputTokens: 0,
      outputTokens: 0,
      cacheCreationInputTokens: 0,
      cacheReadInputTokens: 0,
    };
    let sawAssistantUsage = false;
    let totalCostUsd = null;
    let subtype = null;
    let isError = false;
    let numTurns = null;
    let apiDurationMs = null;
    let stopReason = null;
    let aborted = false;
    let timedOut = false;
    let killResult = null;
    let firstEventMs = null;

    const child = spawn(execFile, spawnArgs, {
      cwd: repoDir,
      env: effectiveEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      shell: false,
    });

    const pid = child.pid ?? null;

    const captureRss = () => {
      if (!sampleRss || !pid || child.exitCode !== null) return;
      const bytes = sampleProcessRssBytes(pid);
      if (bytes !== null) rssSamples.push(bytes);
    };

    const rssTimer = sampleRss && pid ? setInterval(captureRss, 2000) : null;
    if (rssTimer && typeof rssTimer.unref === 'function') rssTimer.unref();

    const triggerStop = (reason) => {
      if (reason === 'abort') aborted = true;
      if (reason === 'timeout') timedOut = true;
      if (!killResult && pid) {
        killResult = killProcessTree(pid);
      }
    };

    const onAbort = () => triggerStop('abort');
    if (signal) {
      if (signal.aborted) {
        triggerStop('abort');
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    const timeoutTimer = effectiveTimeout > 0
      ? setTimeout(() => triggerStop('timeout'), effectiveTimeout)
      : null;
    if (timeoutTimer && typeof timeoutTimer.unref === 'function') timeoutTimer.unref();

    let stdoutBuffer = '';
    const handleLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let parsed = null;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        nonJsonStdout.push(trimmed.slice(0, 500));
        return;
      }

      if (firstEventMs === null) firstEventMs = Date.now() - startMs;
      events.push(parsed);

      if (typeof parsed.session_id === 'string' && parsed.session_id) {
        sessionId = parsed.session_id;
      }

      if (parsed.type === 'system' && parsed.subtype === 'init') {
        if (typeof parsed.model === 'string') detectedModel = parsed.model;
        if (typeof parsed.effort === 'string') detectedEffort = parsed.effort;
        if (Array.isArray(parsed.mcp_servers)) {
          mcpServers = parsed.mcp_servers.map((srv) => ({
            name: srv?.name ?? null,
            status: srv?.status ?? null,
          }));
        }
        captureRss();
      }

      if (parsed.type === 'assistant' && parsed.message) {
        const msg = parsed.message;
        if (typeof msg.model === 'string') detectedModel = msg.model;
        if (msg.usage) {
          const u = extractUsageNumbers(msg.usage);
          if (u) {
            sawAssistantUsage = true;
            accumulatedAssistantUsage.inputTokens += u.inputTokens;
            accumulatedAssistantUsage.outputTokens += u.outputTokens;
            accumulatedAssistantUsage.cacheCreationInputTokens += u.cacheCreationInputTokens;
            accumulatedAssistantUsage.cacheReadInputTokens += u.cacheReadInputTokens;
          }
        }
        if (Array.isArray(msg.content)) {
          const texts = [];
          for (const block of msg.content) {
            if (!block || typeof block !== 'object') continue;
            if (block.type === 'text' && typeof block.text === 'string') {
              texts.push(block.text);
            } else if (block.type === 'tool_use') {
              const entry = {
                id: block.id ?? null,
                name: block.name ?? null,
                input: block.input ?? null,
                resultIsError: null,
                resultPreview: null,
              };
              toolUses.push(entry);
              if (entry.id) toolUseById.set(entry.id, entry);
            }
          }
          if (texts.length > 0) {
            lastAssistantText = texts.join('\n');
          }
        }
      }

      if (parsed.type === 'user' && parsed.message && Array.isArray(parsed.message.content)) {
        for (const block of parsed.message.content) {
          if (block && block.type === 'tool_result') {
            const target = block.tool_use_id ? toolUseById.get(block.tool_use_id) : null;
            const preview = summarizeToolResultContent(block.content);
            if (target) {
              target.resultIsError = Boolean(block.is_error);
              target.resultPreview = preview;
            }
            if (block.is_error && /permission|denied|approv|not allowed/i.test(preview)) {
              permissionDenials.push({
                source: 'tool_result',
                toolUseId: block.tool_use_id ?? null,
                toolName: target?.name ?? null,
                message: preview,
              });
            }
          }
        }
      }

      if (parsed.type === 'result') {
        subtype = parsed.subtype ?? null;
        isError = Boolean(parsed.is_error);
        finalResult = extractResultText(parsed);
        if (parsed.structured_output !== undefined) {
          structuredOutput = parsed.structured_output;
        }
        if (parsed.usage) resultUsage = extractUsageNumbers(parsed.usage);
        if (parsed.modelUsage && typeof parsed.modelUsage === 'object') {
          modelUsage = parsed.modelUsage;
          if (!detectedModel) {
            const keys = Object.keys(parsed.modelUsage);
            if (keys.length > 0) detectedModel = keys[0];
          }
        }
        if (typeof parsed.total_cost_usd === 'number') {
          totalCostUsd = parsed.total_cost_usd;
        }
        if (typeof parsed.num_turns === 'number') numTurns = parsed.num_turns;
        if (typeof parsed.duration_api_ms === 'number') apiDurationMs = parsed.duration_api_ms;
        if (typeof parsed.stop_reason === 'string') stopReason = parsed.stop_reason;
        if (Array.isArray(parsed.permission_denials)) {
          for (const d of parsed.permission_denials) {
            permissionDenials.push({
              source: 'result.permission_denials',
              toolName: d?.tool_name ?? null,
              toolUseId: d?.tool_use_id ?? null,
              raw: d,
            });
          }
        }
      }

      if (typeof onEvent === 'function') {
        try {
          onEvent({ type: parsed.type, subtype: parsed.subtype ?? null, raw: parsed, pid });
        } catch {
          // Do not break stream reading on observer errors
        }
      }
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdoutBuffer += chunk;
      const lines = stdoutBuffer.split(/\r?\n/);
      stdoutBuffer = lines.pop() ?? '';
      for (const line of lines) handleLine(line);
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderrChunks.push(chunk);
    });

    // Send prompt over stdin to avoid Windows shell/cmd escaping and variadic flag pitfalls
    child.stdin.on('error', () => {
      // Child may exit early before reading stdin
    });
    if (!signal?.aborted) {
      child.stdin.end(prompt, 'utf8');
    } else {
      child.stdin.end();
    }

    const closeInfo = await new Promise((resolve) => {
      child.once('error', (err) => {
        resolve({ exitCode: null, signal: null, spawnError: err.message });
      });
      child.once('close', (code, exitSignal) => {
        resolve({ exitCode: code, signal: exitSignal, spawnError: null });
      });
    });

    if (stdoutBuffer.trim()) handleLine(stdoutBuffer);
    if (timeoutTimer) clearTimeout(timeoutTimer);
    if (rssTimer) clearInterval(rssTimer);
    if (signal) signal.removeEventListener('abort', onAbort);

    const durationMs = Date.now() - startMs;
    const tokenUsage = resultUsage
      ? { ...resultUsage, modelUsage }
      : (sawAssistantUsage ? { ...accumulatedAssistantUsage, modelUsage } : null);
    const peakRssBytes = rssSamples.length > 0 ? Math.max(...rssSamples) : null;
    const aliveAfterExit = pid ? isProcessAlive(pid) : false;

    return {
      vendor: 'claude-code',
      pid,
      exitCode: closeInfo.exitCode,
      exitSignal: closeInfo.signal,
      spawnError: closeInfo.spawnError,
      aborted,
      timedOut,
      killResult,
      aliveAfterExit,
      durationMs,
      firstEventMs,
      apiDurationMs,
      sessionId,
      model: detectedModel,
      requestedModel: model ?? null,
      effort: detectedEffort,
      requestedEffort: effort ?? null,
      permissionMode,
      permissionPrompts,
      mcpServers,
      subtype,
      isError,
      numTurns,
      stopReason,
      finalResult: finalResult ?? (lastAssistantText || null),
      structuredOutput,
      tokenUsage,
      totalCostUsd,
      toolUses,
      permissionDenials,
      sampledRssBytes: rssSamples,
      peakRssBytes,
      eventCount: events.length,
      nonJsonStdout,
      stderr: stderrChunks.join('').trim().slice(0, 4000),
      rawEvents: events,
    };
  }
}
