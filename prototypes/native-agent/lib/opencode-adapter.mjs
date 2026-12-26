import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { getWhereHits, isProcessAlive, killProcessTree } from './claude-adapter.mjs';

const DEFAULT_PREFERRED_OPENCODE_CMD = 'C:\\nvm4w\\nodejs\\opencode.cmd';

function tryResolveCmdShimTarget(cmdPath) {
  if (!cmdPath || !fs.existsSync(cmdPath)) return null;
  if (path.extname(cmdPath).toLowerCase() !== '.cmd') {
    return cmdPath;
  }
  const dir = path.dirname(cmdPath);
  try {
    const text = fs.readFileSync(cmdPath, 'utf8');
    const matchExe = text.match(/"%dp0%\\?([^"]+?\.exe)"/i);
    if (matchExe) {
      const candidate = path.resolve(dir, matchExe[1]);
      if (fs.existsSync(candidate)) return candidate;
    }
    const matchJs = text.match(/"%dp0%\\?([^"]+?\.[cm]?js)"/i);
    if (matchJs) {
      const candidate = path.resolve(dir, matchJs[1]);
      if (fs.existsSync(candidate)) return candidate;
    }
  } catch {
    return null;
  }
  return null;
}

export function resolveOpenCodeExecutable(preferredCmdPath = null) {
  const preferredPath = preferredCmdPath ?? (process.platform === 'win32' ? DEFAULT_PREFERRED_OPENCODE_CMD : null);
  const pathHits = getWhereHits('opencode');
  const candidates = [];
  if (preferredPath) candidates.push(preferredPath);
  for (const hit of pathHits) {
    if (!candidates.includes(hit)) candidates.push(hit);
  }

  let chosenCmd = null;
  let resolvedExecutable = null;
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    if (process.platform === 'win32' && path.extname(candidate).toLowerCase() === '') continue;
    const target = tryResolveCmdShimTarget(candidate);
    if (target) {
      chosenCmd = candidate;
      resolvedExecutable = target;
      break;
    }
  }

  const isJsEntry = resolvedExecutable ? /\.[cm]?js$/i.test(resolvedExecutable) : false;
  return {
    commandPath: chosenCmd || preferredPath || null,
    resolvedExecutable,
    isJsEntry,
    pathHits,
  };
}

function sampleProcessRssBytes(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || process.platform !== 'win32') return null;
  const res = spawnSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 3000,
  });
  if (res.status !== 0 || !res.stdout) return null;
  const line = res.stdout.trim().split(/\r?\n/)[0] || '';
  const match = line.match(/"([^"]+?)\s+K"\s*$/i);
  if (!match) return null;
  const kb = Number.parseInt(match[1].replace(/[^\d]/g, ''), 10);
  return Number.isFinite(kb) ? kb * 1024 : null;
}

export function probeOpenCode({ commandPath = DEFAULT_PREFERRED_OPENCODE_CMD, timeoutMs = 20000 } = {}) {
  const resolved = resolveOpenCodeExecutable(commandPath);
  if (!resolved.resolvedExecutable) {
    return {
      available: false,
      commandPath: resolved.commandPath,
      resolvedExecutable: null,
      pathHits: resolved.pathHits,
      version: null,
      models: [],
      modelCount: 0,
      providers: [],
      capabilities: {},
      error: 'Unable to locate OpenCode executable',
    };
  }

  const execFile = resolved.isJsEntry ? process.execPath : resolved.resolvedExecutable;
  const prefixArgs = resolved.isJsEntry ? [resolved.resolvedExecutable] : [];

  const verRes = spawnSync(execFile, [...prefixArgs, '--version'], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: timeoutMs,
  });
  const version = verRes.status === 0 ? (verRes.stdout || '').trim() : null;

  const modelsRes = spawnSync(execFile, [...prefixArgs, 'models'], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: timeoutMs,
  });
  const models = modelsRes.status === 0 && modelsRes.stdout
    ? modelsRes.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
    : [];
  const providers = [...new Set(models.map((m) => (m.includes('/') ? m.split('/')[0] : 'default')))].sort();

  return {
    available: verRes.status === 0 && Boolean(version),
    commandPath: resolved.commandPath,
    resolvedExecutable: resolved.resolvedExecutable,
    isJsEntry: resolved.isJsEntry,
    pathHits: resolved.pathHits,
    version,
    models,
    modelCount: models.length,
    providers,
    modelsExitCode: modelsRes.status,
    modelsError: modelsRes.status === 0 ? null : ((modelsRes.stderr || modelsRes.stdout || '').trim().slice(0, 1000)),
    capabilities: {
      runStandaloneJson: true,
      acpStdio: true,
      serve: true,
      models: modelsRes.status === 0,
      sessionResume: true,
      sessionFork: true,
      worktreeFlag: true,
    },
    error: verRes.status === 0 ? null : ((verRes.stderr || verRes.stdout || 'opencode --version failed').trim()),
  };
}

const managedFile = 'src/pagination.mjs';

// 使用节点已有 OpenCode 登录。只传进程启动和网络所需的环境变量，隔离 Fleet 身份及用户插件。
function managedEnv(source, cacheDir, model, repoDir) {
  const env = Object.fromEntries(Object.entries(source).filter(([key]) =>
    /^(systemroot|windir|comspec|pathext|path|home|userprofile|appdata|localappdata|programfiles|http_proxy|https_proxy|no_proxy|all_proxy|lang|xdg_data_home|node_extra_ca_certs)$/i.test(key)));
  if (!fs.existsSync(cacheDir) || !fs.lstatSync(cacheDir).isDirectory() || fs.lstatSync(cacheDir).isSymbolicLink()) {
    throw acpFailure('ERR_SCOPE_VIOLATION', 'OpenCode 缓存目录不存在或不是普通目录');
  }
  const root = fs.mkdtempSync(path.join(cacheDir, 'opencode-'));
  return Object.assign(env, {
    TEMP: root, TMP: root, TMPDIR: root,
    XDG_CONFIG_HOME: path.join(root, 'config'),
    XDG_CACHE_HOME: path.join(root, 'cache'),
    XDG_STATE_HOME: path.join(root, 'state'),
    OPENCODE_DISABLE_PROJECT_CONFIG: '1', OPENCODE_DISABLE_CLAUDE_CODE: '1',
    OPENCODE_DISABLE_AUTOUPDATE: '1',
    OPENCODE_CONFIG_CONTENT: JSON.stringify({
      model, lsp: false, formatter: false, share: 'disabled',
      permission: {
        '*': 'deny',
        read: { '*': 'deny', [managedFile]: 'allow' },
        edit: { '*': 'deny', [managedFile]: 'allow' },
      },
    }),
  });
}

function acpFailure(code, message) {
  return Object.assign(new Error(message), { code });
}

function checkManagedFile(repoDir) {
  const root = fs.realpathSync(repoDir);
  const cursor = path.parse(root).root;
  let current = cursor;
  for (const segment of root.slice(cursor.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    if (fs.lstatSync(current).isSymbolicLink()) throw acpFailure('ERR_SCOPE_VIOLATION', 'OpenCode 工作树路径包含链接');
  }
  const file = path.join(root, managedFile);
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || fs.realpathSync(file) !== file) {
    throw acpFailure('ERR_SCOPE_VIOLATION', 'OpenCode 目标必须为工作树内独立普通文件');
  }
  return file;
}

export class OpenCodeAdapter {
  constructor({ commandPath = null, env = null, defaultTimeoutMs = 60000 } = {}) {
    const resolved = resolveOpenCodeExecutable(commandPath);
    if (!resolved.resolvedExecutable) {
      throw new Error(`OpenCode executable not found (preferred: ${commandPath})`);
    }
    this.commandPath = resolved.commandPath;
    this.resolvedExecutable = resolved.resolvedExecutable;
    this.isJsEntry = resolved.isJsEntry;
    this.pathHits = resolved.pathHits;
    this.baseEnv = env;
    this.defaultTimeoutMs = defaultTimeoutMs;
  }

  probe(timeoutMs = 20000) {
    return probeOpenCode({ commandPath: this.commandPath, timeoutMs });
  }

  async runManaged({ repoDir, prompt, model, effort, cacheDir, signal, onSpawn, onConfirmed }) {
    checkManagedFile(repoDir);
    const env = managedEnv(this.baseEnv ?? process.env, cacheDir, model, repoDir);
    const root = path.resolve(env.TEMP);
    const parent = path.resolve(cacheDir);
    const prefix = parent + path.sep + 'opencode-';
    if (!root.startsWith(prefix)) throw acpFailure('ERR_SCOPE_VIOLATION', 'OpenCode 临时配置路径越界');
    let result;
    try {
      result = await this.#acp({ repoDir, env, timeoutMs: this.defaultTimeoutMs,
        job: { prompt, model, effort, signal, onSpawn, onConfirmed } });
      return result;
    } finally {
      // 只删除本次随机命名的配置目录。进程未确认退出时留存以避免破坏仍在运行的 OpenCode。
      if (result?.exitVerified && fs.existsSync(root)) {
        if (fs.lstatSync(root).isSymbolicLink() || fs.realpathSync(root) !== root) {
          throw acpFailure('ERR_SCOPE_VIOLATION', 'OpenCode 临时配置目录发生链接变化');
        }
        fs.rmSync(root, { recursive: true, force: false, maxRetries: 3, retryDelay: 100 });
      }
    }
  }

  async probeAcp(options = {}) {
    return this.#acp(options);
  }

  async #acp({ repoDir, timeoutMs = 20000, env, job } = {}) {
    if (!repoDir || typeof repoDir !== 'string') {
      throw new TypeError('repoDir must be a non-empty string');
    }
    const execFile = this.isJsEntry ? process.execPath : this.resolvedExecutable;
    const args = this.isJsEntry ? [this.resolvedExecutable, 'acp'] : ['acp'];
    const effectiveEnv = env ?? this.baseEnv ?? process.env;
    const startMs = Date.now();

    const child = spawn(execFile, args, {
      cwd: repoDir,
      env: effectiveEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      shell: false,
    });
    const pid = child.pid ?? null;

    const stderrChunks = [];
    const notifications = [];
    const nonJsonStdout = [];
    const pending = new Map();
    let stdoutBuffer = '';
    let killResult = null;
    let closeInfo = null;

    const settleAll = (err) => {
      for (const [, entry] of pending) {
        clearTimeout(entry.timer);
        entry.reject(err);
      }
      pending.clear();
    };

    const usage = {};
    let sessionId = null;
    let failure = null;
    let outputTail = '';
    let confirmed = false;
    let nativeEditCalls = 0;
    const toolEvents = [];
    const permissionDecisions = [];
    const toolFailures = [];
    let detectedEffort = null;
    let timedOut = false;
    const stop = (err) => {
      failure ??= err;
      settleAll(failure);
      if (!killResult && pid && isProcessAlive(pid)) killResult = killProcessTree(pid);
    };
    const abort = () => stop(acpFailure('ERR_CANCELLED', 'OpenCode 已取消'));
    const allowedFile = job ? checkManagedFile(repoDir) : null;
    const checkOptions = (options) => {
      const value = id => options?.find(c => c.id === id)?.currentValue;
      if (value('model') !== job.model || (job.effort && value('effort') !== job.effort)) {
        throw acpFailure('ERR_MODEL_UNCONFIRMED', 'OpenCode 未确认指定模型或推理档位');
      }
      detectedEffort = value('effort') ?? null;
    };
    const handleMessage = (msg) => {
      if (failure) return;
      if (job && confirmed && msg.method === 'session/update' && msg.params?.sessionId === sessionId) {
        const u = msg.params.update;
        if (['tool_call', 'tool_call_update'].includes(u?.sessionUpdate) && ['edit', 'write', 'execute'].includes(u.kind)) {
          const target = u.rawInput?.filePath ?? u.rawInput?.path ?? u.rawInput?.file_path ?? u.input?.filePath ?? u.input?.path;
          if ((u.kind === 'edit' || u.kind === 'write') && target && path.resolve(repoDir, target) !== allowedFile) {
            stop(acpFailure('ERR_OPENCODE_PERMISSION', 'OpenCode 请求编辑目标文件以外的路径'));
            return;
          }
          if (u.kind === 'execute' && (!target || path.resolve(repoDir, target) !== allowedFile)) {
            stop(acpFailure('ERR_OPENCODE_PERMISSION', 'OpenCode 请求了未授权的终端操作'));
            return;
          }
        }
      }
      if (msg.method && msg.id != null) {
        const p = msg.params;
        if (job && msg.method === 'session/request_permission' && p?.sessionId === sessionId) {
          const tool = p.toolCall;
          const namedPath = tool?.rawInput?.filePath ?? tool?.rawInput?.path ?? tool?.rawInput?.file_path;
          const locations = tool?.locations ?? [];
          const exactWrite = tool?.name === 'edit' && typeof namedPath === 'string' &&
            path.resolve(repoDir, namedPath) === allowedFile && locations.length === 1 &&
            typeof locations[0]?.path === 'string' && path.resolve(repoDir, locations[0].path) === allowedFile;
          const exactRead = tool?.name === 'read' && typeof namedPath === 'string' && path.resolve(repoDir, namedPath) === allowedFile;
          const permitted = confirmed && (exactWrite || exactRead);
          if (permissionDecisions.length < 8) permissionDecisions.push({ tool: tool?.name ?? null, permitted });
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id,
            result: { outcome: permitted ? { outcome: 'selected', optionId: 'once' } : { outcome: 'selected', optionId: 'reject' } } }) + '\n');
          if (!permitted) stop(acpFailure('ERR_OPENCODE_PERMISSION', 'OpenCode 权限请求超出单文件范围'));
          return;
        }
        if (!confirmed || !['fs/read_text_file', 'fs/write_text_file'].includes(msg.method) ||
            typeof p.path !== 'string' || path.resolve(repoDir, p.path) !== allowedFile) {
          stop(acpFailure('ERR_OPENCODE_PERMISSION', 'OpenCode 请求了未授权的操作或路径'));
          return;
        }
        try {
          const file = checkManagedFile(repoDir);
          const result = {};
          if (msg.method === 'fs/read_text_file') {
            const text = fs.readFileSync(file, 'utf8');
            const start = Math.max(0, (p.line ?? 1) - 1);
            result.content = text.split('\n').slice(start, p.limit == null ? undefined : start + p.limit).join('\n');
          } else {
            if (typeof p.content !== 'string' || Buffer.byteLength(p.content) > 65536) throw new Error('invalid edit');
            fs.writeFileSync(file, p.content, 'utf8');
          }
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\n');
        } catch {
          stop(acpFailure('ERR_SCOPE_VIOLATION', 'OpenCode 文件操作失败'));
        }
        return;
      }
      if (!msg.method && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(entry.timer);
        entry.resolve(msg);
      } else if (job && msg.method === 'session/update' && msg.params?.sessionId === sessionId) {
        const update = msg.params.update;
        if (confirmed && update?.sessionUpdate === 'config_option_update') {
          try { checkOptions(update.configOptions); } catch (err) { stop(err); }
        }
        if (['tool_call', 'tool_call_update'].includes(update?.sessionUpdate) && ['edit', 'write', 'execute'].includes(update.kind)) {
          if (toolEvents.length < 12) toolEvents.push({ update: update.sessionUpdate, status: update.status, title: update.title, path: update.locations?.[0]?.path });
          const toolPath = update.locations?.[0]?.path;
          if (update.kind === 'edit' && ['in_progress', 'completed', 'success', 'succeeded'].includes(update.status)) nativeEditCalls++;
          if (update.kind !== 'edit' || (toolPath && path.resolve(toolPath) !== allowedFile)) {
            stop(acpFailure('ERR_OPENCODE_PERMISSION', 'OpenCode 请求了单文件编辑以外的工具或路径'));
          }
          if (update.status === 'failed' && toolFailures.length < 4) toolFailures.push(String(update.rawOutput?.error ?? update.content?.[0]?.content?.text ?? 'OpenCode 工具调用失败').slice(0, 300));
        }
      } else if (!job && notifications.length < 20) {
        notifications.push(msg);
      }
    };

    const parseChunk = () => {
      while (stdoutBuffer.length > 0) {
        // Support Content-Length framing if emitted
        const headerMatch = stdoutBuffer.match(/^Content-Length:\s*(\d+)\r?\n\r?\n/i);
        if (headerMatch) {
          const contentLen = Number.parseInt(headerMatch[1], 10);
          const headerLen = headerMatch[0].length;
          if (stdoutBuffer.length < headerLen + contentLen) return;
          const body = stdoutBuffer.slice(headerLen, headerLen + contentLen);
          stdoutBuffer = stdoutBuffer.slice(headerLen + contentLen);
          try {
            handleMessage(JSON.parse(body));
          } catch {
            nonJsonStdout.push(body.slice(0, 400));
          }
          continue;
        }
        const nlIdx = stdoutBuffer.indexOf('\n');
        if (nlIdx === -1) return;
        const line = stdoutBuffer.slice(0, nlIdx).trim();
        stdoutBuffer = stdoutBuffer.slice(nlIdx + 1);
        if (!line) continue;
        try {
          handleMessage(JSON.parse(line));
        } catch {
          nonJsonStdout.push(line.slice(0, 400));
        }
      }
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdoutBuffer += chunk;
      parseChunk();
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { if (!job) stderrChunks.push(chunk); else outputTail = (outputTail + chunk).slice(-3000); });
    child.stdin.on('error', () => {});

    const closePromise = new Promise((resolve) => {
      child.once('error', (err) => {
        closeInfo = { exitCode: null, signal: null, spawnError: err.message };
        settleAll(new Error(`ACP process error: ${err.message}`));
        resolve(closeInfo);
      });
      child.once('close', (code, exitSignal) => {
        closeInfo = { exitCode: code, signal: exitSignal, spawnError: null };
        settleAll(new Error(`ACP process exited early (code=${code}, signal=${exitSignal})`));
        resolve(closeInfo);
      });
    });

    const sendRpc = (id, method, params, reqTimeoutMs) => new Promise((resolve, reject) => {
      if (failure || closeInfo) return reject(failure ?? new Error('ACP 已退出'));
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`ACP ${method} timed out after ${reqTimeoutMs}ms`));
      }, reqTimeoutMs);
      pending.set(id, { resolve, reject, timer });
      const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params });
      try {
        child.stdin.write(`${payload}\n`, 'utf8');
      } catch (err) {
        clearTimeout(timer);
        pending.delete(id);
        reject(err);
      }
    });

    let initResponse = null;
    let initError = null;
    let sessionNewResponse = null;
    let sessionNewError = null;
    const perReqTimeout = Math.max(5000, Math.floor(timeoutMs / 2));

    const deadline = setTimeout(() => {
      timedOut = true;
      stop(acpFailure('ERR_EXECUTOR_TIMEOUT', 'OpenCode 超时'));
    }, timeoutMs);
    try {
      if (job && pid) job.onSpawn?.(pid);
      job?.signal?.addEventListener('abort', abort, { once: true });
      if (job?.signal?.aborted) abort();
      try {
        initResponse = await sendRpc(1, 'initialize', {
          protocolVersion: 1,
          clientCapabilities: {
            fs: { readTextFile: !!job, writeTextFile: !!job }, terminal: false,
          },
          clientInfo: { name: job ? 'agent-fleet-worker' : 'agent-fleet-probe', version: '0.1.0' },
        }, perReqTimeout);
      } catch (err) { initError = err.message; }
      if (initResponse?.result?.protocolVersion === 1) {
        try {
          sessionNewResponse = await sendRpc(2, 'session/new', { cwd: repoDir, mcpServers: [] }, perReqTimeout);
        } catch (err) { sessionNewError = err.message; }
      }
      const session = sessionNewResponse?.result;
      sessionId = session?.sessionId;
      if (job) {
        if (!sessionId || !session.configOptions?.some(c => c.id === 'model' && c.currentValue === job.model)) {
          throw acpFailure('ERR_MODEL_UNCONFIRMED', 'OpenCode 未确认会话与指定模型');
        }
        const options = job.effort ? (await sendRpc(3, 'session/set_config_option', {
          sessionId, configId: 'effort', value: job.effort,
        }, perReqTimeout)).result?.configOptions : session.configOptions;
        checkOptions(options);
        if (failure) throw failure;
        job.onConfirmed?.({ pid, sessionId, model: job.model, effort: detectedEffort });
        confirmed = true;
        const response = await sendRpc(4, 'session/prompt', {
          sessionId, prompt: [{ type: 'text', text: job.prompt }],
        }, timeoutMs);
        confirmed = false;
        for (const key of ['inputTokens', 'outputTokens', 'thoughtTokens', 'cachedReadTokens', 'cachedWriteTokens', 'totalTokens']) {
          const value = response.result?.usage?.[key];
          if (Number.isSafeInteger(value) && value >= 0) usage[key] = value;
        }
        if (response.result?.stopReason !== 'end_turn' || response.error) {
          throw acpFailure('ERR_OPENCODE_PROMPT', 'OpenCode 未正常结束当前回合');
        }
      }
    } catch (err) {
      failure ??= err;
    } finally {
      confirmed = false;
      if (sessionId && initResponse?.result?.agentCapabilities?.sessionCapabilities?.close && !failure) {
        await sendRpc(5, 'session/close', { sessionId }, 1500).catch(() => {});
      }
      clearTimeout(deadline);
      job?.signal?.removeEventListener('abort', abort);
      child.stdin.end();
      if (!killResult && pid && isProcessAlive(pid)) killResult = killProcessTree(pid);
      await Promise.race([closePromise, new Promise(resolve => setTimeout(resolve, 3000).unref())]);
    }
    if (job) {
      const aborted = !!job.signal?.aborted;
      return {
        pid, sessionId, model: sessionId && !failure ? job.model : null, effort: detectedEffort,
        exitCode: aborted ? 130 : failure ? 1 : 0, aborted, timedOut,
        exitVerified: !!closeInfo && (!pid || !isProcessAlive(pid)),
        resourceUsage: { wallClockMs: Date.now() - startMs, nativeEditCalls, toolEvents, permissionDecisions, usage },
        outputTail, toolFailures,
        error: failure ? {
          code: failure.code ?? 'ERR_OPENCODE_EXECUTOR',
          message: 'OpenCode ACP 调用失败，详见隔离会话中的脱敏日志',
        } : null,
      };
    }

    return {
      vendor: 'opencode-acp',
      pid,
      durationMs: Date.now() - startMs,
      initialize: {
        response: initResponse,
        transportError: initError,
        ok: Boolean(initResponse && !initResponse.error),
      },
      sessionNew: {
        response: sessionNewResponse,
        transportError: sessionNewError,
        ok: Boolean(sessionNewResponse && !sessionNewResponse.error),
        rpcError: sessionNewResponse?.error ?? null,
      },
      notifications: notifications.slice(0, 20),
      nonJsonStdout: nonJsonStdout.slice(0, 20),
      stderr: stderrChunks.join('').trim().slice(0, 3000),
      killResult,
      closeInfo,
      aliveAfterExit: pid ? isProcessAlive(pid) : false,
    };
  }

  async runStandalone({
    repoDir,
    prompt,
    model,
    archived = true,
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

    // Never pass --auto to bypass permissions
    const cliArgs = ['run', '--standalone', '--format', 'json'];
    if (model) {
      cliArgs.push('--model', model);
    }
    if (archived) {
      cliArgs.push('--archived');
    }
    cliArgs.push('--', prompt);

    const execFile = this.isJsEntry ? process.execPath : this.resolvedExecutable;
    const spawnArgs = this.isJsEntry ? [this.resolvedExecutable, ...cliArgs] : cliArgs;
    const effectiveEnv = env ?? this.baseEnv ?? process.env;
    const effectiveTimeout = timeoutMs ?? this.defaultTimeoutMs;

    const startMs = Date.now();
    const events = [];
    const nonJsonStdout = [];
    const stderrChunks = [];
    const toolUses = [];
    const textParts = [];
    const rssSamples = [];
    let sessionId = null;
    let detectedModel = model ?? null;
    let tokenUsage = null;
    let totalCostUsd = null;
    let aborted = false;
    let timedOut = false;
    let killResult = null;
    let firstEventMs = null;

    const child = spawn(execFile, spawnArgs, {
      cwd: repoDir,
      env: effectiveEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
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
      if (signal.aborted) triggerStop('abort');
      else signal.addEventListener('abort', onAbort, { once: true });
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

      if (typeof parsed.sessionID === 'string') sessionId = parsed.sessionID;
      if (typeof parsed.sessionId === 'string') sessionId = parsed.sessionId;
      if (typeof parsed.model === 'string') detectedModel = parsed.model;
      if (parsed.part?.modelID && typeof parsed.part.modelID === 'string') {
        detectedModel = parsed.part.providerID
          ? `${parsed.part.providerID}/${parsed.part.modelID}`
          : parsed.part.modelID;
      }
      if (parsed.type === 'text' && typeof parsed.part?.text === 'string') {
        textParts.push(parsed.part.text);
      } else if (typeof parsed.text === 'string') {
        textParts.push(parsed.text);
      }
      if (parsed.type === 'tool_use' || parsed.part?.type === 'tool') {
        toolUses.push({
          name: parsed.part?.tool ?? parsed.tool ?? null,
          status: parsed.part?.state?.status ?? null,
          input: parsed.part?.state?.input ?? null,
        });
      }
      if (parsed.part?.tokens) {
        tokenUsage = parsed.part.tokens;
      } else if (parsed.tokens) {
        tokenUsage = parsed.tokens;
      }
      if (typeof parsed.part?.cost === 'number') {
        totalCostUsd = (totalCostUsd ?? 0) + parsed.part.cost;
      }
      captureRss();

      if (typeof onEvent === 'function') {
        try {
          onEvent({ type: parsed.type ?? null, raw: parsed, pid });
        } catch {
          // Ignore observer errors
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
    child.stderr.on('data', (chunk) => stderrChunks.push(chunk));

    const closeInfo = await new Promise((resolve) => {
      child.once('error', (err) => resolve({ exitCode: null, signal: null, spawnError: err.message }));
      child.once('close', (code, exitSignal) => resolve({ exitCode: code, signal: exitSignal, spawnError: null }));
    });

    if (stdoutBuffer.trim()) handleLine(stdoutBuffer);
    if (timeoutTimer) clearTimeout(timeoutTimer);
    if (rssTimer) clearInterval(rssTimer);
    if (signal) signal.removeEventListener('abort', onAbort);

    const peakRssBytes = rssSamples.length > 0 ? Math.max(...rssSamples) : null;
    return {
      vendor: 'opencode',
      pid,
      exitCode: closeInfo.exitCode,
      exitSignal: closeInfo.signal,
      spawnError: closeInfo.spawnError,
      aborted,
      timedOut,
      killResult,
      aliveAfterExit: pid ? isProcessAlive(pid) : false,
      durationMs: Date.now() - startMs,
      firstEventMs,
      sessionId,
      requestedModel: model ?? null,
      model: detectedModel,
      finalResult: textParts.join('').trim() || null,
      tokenUsage,
      totalCostUsd,
      toolUses,
      sampledRssBytes: rssSamples,
      peakRssBytes,
      eventCount: events.length,
      nonJsonStdout: nonJsonStdout.slice(0, 20),
      stderr: stderrChunks.join('').trim().slice(0, 4000),
      rawEvents: events,
    };
  }
}
