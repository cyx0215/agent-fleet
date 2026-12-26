import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import readline from 'node:readline';

const DEFAULT_CODEX_CMD = 'C:\\nvm4w\\nodejs\\codex.cmd';
const FORBIDDEN_FLAGS = new Set([
  '--dangerously-bypass-approvals-and-sandbox',
  '--dangerously-bypass-hook-trust',
  '--yolo',
]);
const ALLOWED_SANDBOX_MODES = new Set(['read-only', 'workspace-write']);
const ALLOWED_APPROVAL_POLICIES = new Set(['untrusted', 'on-request', 'never']);

function tomlString(value) {
  return JSON.stringify(String(value));
}

function tomlInlineValue(value) {
  if (typeof value === 'string') return tomlString(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => tomlInlineValue(item)).join(', ')}]`;
  }
  if (value && typeof value === 'object') {
    const entries = Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => `${/^[A-Za-z0-9_-]+$/.test(k) ? k : tomlString(k)}=${tomlInlineValue(v)}`);
    return `{${entries.join(', ')}}`;
  }
  throw new TypeError(`不支持的 TOML 内联值类型: ${typeof value}`);
}

export function buildMcpConfigOverrides(mcpServers = {}) {
  const args = [];
  for (const [serverName, cfg] of Object.entries(mcpServers)) {
    if (!/^[A-Za-z0-9_-]+$/.test(serverName)) {
      throw new Error(`非法 MCP server 名称: ${serverName}`);
    }
    if (!cfg || typeof cfg !== 'object') {
      throw new Error(`MCP server 配置必须是对象: ${serverName}`);
    }
    const prefix = `mcp_servers.${serverName}`;
    if (cfg.command !== undefined) {
      args.push('-c', `${prefix}.command=${tomlString(cfg.command)}`);
    }
    if (Array.isArray(cfg.args)) {
      args.push('-c', `${prefix}.args=${tomlInlineValue(cfg.args)}`);
    }
    if (Array.isArray(cfg.envVars) && cfg.envVars.length > 0) {
      args.push('-c', `${prefix}.env_vars=${tomlInlineValue(cfg.envVars)}`);
    }
    if (cfg.env && typeof cfg.env === 'object' && Object.keys(cfg.env).length > 0) {
      args.push('-c', `${prefix}.env=${tomlInlineValue(cfg.env)}`);
    }
    if (cfg.cwd !== undefined) {
      args.push('-c', `${prefix}.cwd=${tomlString(cfg.cwd)}`);
    }
    if (cfg.startupTimeoutSec !== undefined) {
      args.push('-c', `${prefix}.startup_timeout_sec=${tomlInlineValue(cfg.startupTimeoutSec)}`);
    }
    if (cfg.toolTimeoutSec !== undefined) {
      args.push('-c', `${prefix}.tool_timeout_sec=${tomlInlineValue(cfg.toolTimeoutSec)}`);
    }
    if (cfg.enabled !== undefined) {
      args.push('-c', `${prefix}.enabled=${tomlInlineValue(Boolean(cfg.enabled))}`);
    }
    if (Array.isArray(cfg.enabledTools)) {
      args.push('-c', `${prefix}.enabled_tools=${tomlInlineValue(cfg.enabledTools)}`);
    }
  }
  return args;
}

function assertNoForbiddenFlags(args) {
  for (const arg of args) {
    const token = String(arg).split('=')[0];
    if (FORBIDDEN_FLAGS.has(token)) {
      throw new Error(`禁止使用绕过审批/沙箱参数: ${token}`);
    }
  }
}

function resolveCodexFromCmd(cmdPath) {
  if (!cmdPath || !fs.existsSync(cmdPath)) return null;
  const dir = path.dirname(cmdPath);
  const directJs = path.join(dir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  if (fs.existsSync(directJs)) {
    return {
      command: process.execPath,
      baseArgs: [directJs],
      entryPath: directJs,
      wrapperPath: cmdPath,
      mode: 'node-direct',
    };
  }
  try {
    const content = fs.readFileSync(cmdPath, 'utf8');
    const match = content.match(/"%dp0%\\([^"]+\.js)"/i);
    if (match) {
      const candidate = path.join(dir, match[1]);
      if (fs.existsSync(candidate)) {
        return {
          command: process.execPath,
          baseArgs: [candidate],
          entryPath: candidate,
          wrapperPath: cmdPath,
          mode: 'node-direct',
        };
      }
    }
  } catch {
    // 读取失败时回退
  }
  return {
    command: process.env.ComSpec || 'cmd.exe',
    baseArgs: ['/d', '/s', '/c', cmdPath],
    entryPath: cmdPath,
    wrapperPath: cmdPath,
    mode: 'cmd-wrapper',
  };
}

export function resolveCodexInvocation(explicitPath) {
  const candidates = [];
  if (explicitPath) candidates.push(explicitPath);
  if (process.platform === 'win32') {
    if (fs.existsSync(DEFAULT_CODEX_CMD)) {
      candidates.push(DEFAULT_CODEX_CMD);
    }
    const whereRes = spawnSync('where.exe', ['codex'], {
      encoding: 'utf8',
      windowsHide: true,
    });
    if (whereRes.status === 0 && whereRes.stdout.trim()) {
      for (const line of whereRes.stdout.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed) candidates.push(trimmed);
      }
    }
  } else {
    const whichRes = spawnSync('which', ['codex'], { encoding: 'utf8' });
    if (whichRes.status === 0 && whichRes.stdout.trim()) {
      candidates.push(whichRes.stdout.trim().split(/\r?\n/)[0]);
    }
  }

  for (const candidate of candidates) {
    if (!candidate) continue;
    const ext = path.extname(candidate).toLowerCase();
    if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
      if (fs.existsSync(candidate)) {
        return {
          command: process.execPath,
          baseArgs: [candidate],
          entryPath: candidate,
          wrapperPath: null,
          mode: 'node-direct',
        };
      }
    } else if (ext === '.cmd' || ext === '.bat') {
      const resolved = resolveCodexFromCmd(candidate);
      if (resolved) return resolved;
    } else if (fs.existsSync(candidate)) {
      return {
        command: candidate,
        baseArgs: [],
        entryPath: candidate,
        wrapperPath: null,
        mode: 'direct-binary',
      };
    }
  }

  return null;
}

export function killProcessTree(pid, child) {
  return new Promise((resolve) => {
    if (!pid) {
      resolve({ ok: true, method: 'none', exitConfirmed: true });
      return;
    }
    if (child && (child.exitCode !== null || child.signalCode !== null)) {
      resolve({ ok: true, method: 'already-exited', exitConfirmed: true });
      return;
    }
    if (process.platform === 'win32') {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      let out = '';
      let err = '';
      killer.stdout?.on('data', (d) => { out += d.toString(); });
      killer.stderr?.on('data', (d) => { err += d.toString(); });
      killer.on('close', (code) => {
        const waitExit = () => {
          if (!child || child.exitCode !== null || child.signalCode !== null) {
            resolve({
              ok: code === 0 || /not found/i.test(err),
              method: 'taskkill',
              taskkillExitCode: code,
              exitConfirmed: true,
              detail: (out || err).trim() || null,
            });
            return;
          }
          const timer = setTimeout(() => {
            resolve({
              ok: false,
              method: 'taskkill',
              taskkillExitCode: code,
              exitConfirmed: false,
              detail: 'taskkill finished but child close not observed within 3s',
            });
          }, 3000);
          child.once('close', () => {
            clearTimeout(timer);
            resolve({
              ok: true,
              method: 'taskkill',
              taskkillExitCode: code,
              exitConfirmed: true,
              detail: (out || err).trim() || null,
            });
          });
        };
        waitExit();
      });
      killer.on('error', (spawnErr) => {
        try { child?.kill('SIGKILL'); } catch { /* ignore */ }
        resolve({
          ok: false,
          method: 'taskkill-error',
          exitConfirmed: Boolean(child && child.exitCode !== null),
          detail: spawnErr.message,
        });
      });
      return;
    }

    try {
      process.kill(-pid, 'SIGTERM');
    } catch {
      try { child?.kill('SIGTERM'); } catch { /* ignore */ }
    }
    const timer = setTimeout(() => {
      try { process.kill(-pid, 'SIGKILL'); } catch { /* ignore */ }
      resolve({
        ok: true,
        method: 'posix-sigkill',
        exitConfirmed: Boolean(child && child.exitCode !== null),
      });
    }, 1500);
    if (child) {
      child.once('close', () => {
        clearTimeout(timer);
        resolve({ ok: true, method: 'posix-sigterm', exitConfirmed: true });
      });
    }
  });
}

function sampleProcessTreeRssBytes(rootPid) {
  if (!rootPid) return null;
  if (process.platform === 'win32') {
    // 轻量采样：仅读取 WorkingSet64（单个进程及其直接子进程，避免全表昂贵枚举）
    const psCmd = `
      $pids = @(${Number(rootPid)});
      $children = Get-CimInstance Win32_Process -Filter "ParentProcessId = ${Number(rootPid)}" -ErrorAction SilentlyContinue | Select-Object -ExpandProperty ProcessId;
      if ($children) { $pids += $children }
      $sum = 0;
      foreach ($p in $pids) {
        $proc = Get-Process -Id $p -ErrorAction SilentlyContinue;
        if ($proc) { $sum += $proc.WorkingSet64 }
      }
      Write-Output $sum
    `;
    const res = spawnSync('powershell.exe', ['-NoProfile', '-Command', psCmd], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 3000,
    });
    if (res.status === 0) {
      const value = Number(res.stdout.trim());
      if (Number.isFinite(value) && value > 0) return value;
    }
    return null;
  }
  const statusPath = `/proc/${rootPid}/status`;
  try {
    const content = fs.readFileSync(statusPath, 'utf8');
    const match = content.match(/^VmRSS:\s+(\d+)\s+kB/m);
    if (match) return Number(match[1]) * 1024;
  } catch {
    return null;
  }
  return null;
}

function extractExecEventSummary(event, acc) {
  if (!event || typeof event !== 'object') return;
  const type = event.type;
  if (type === 'thread.started' && event.thread_id) {
    acc.threadId = event.thread_id;
    acc.sessionId = event.thread_id;
  }
  if (event.session_id && !acc.sessionId) acc.sessionId = event.session_id;
  if (event.thread_id && !acc.threadId) acc.threadId = event.thread_id;
  if (event.model && !acc.model) acc.model = event.model;
  if (event.reasoning_effort && !acc.effort) acc.effort = event.reasoning_effort;
  if (event.effort && !acc.effort) acc.effort = event.effort;
  if (event.payload && typeof event.payload === 'object') {
    if (event.payload.model && !acc.model) acc.model = event.payload.model;
    if (event.payload.effort && !acc.effort) acc.effort = event.payload.effort;
    if (event.payload.reasoning_effort && !acc.effort) acc.effort = event.payload.reasoning_effort;
  }

  if (type === 'turn.completed' && event.usage && typeof event.usage === 'object') {
    acc.tokenUsage = {
      inputTokens: event.usage.input_tokens ?? null,
      cachedInputTokens: event.usage.cached_input_tokens ?? null,
      outputTokens: event.usage.output_tokens ?? null,
      reasoningOutputTokens: event.usage.reasoning_output_tokens ?? null,
      raw: event.usage,
    };
  }
  if (type === 'turn.failed') {
    acc.turnFailed = event.error ?? event.message ?? true;
  }
  if (type === 'error') {
    acc.errors.push(event.message ?? event.error ?? JSON.stringify(event));
  }

  const item = event.item;
  if (item && typeof item === 'object') {
    if (type === 'item.completed' || type === 'item.started' || type === 'item.updated') {
      if (item.type === 'agent_message' && type === 'item.completed' && typeof item.text === 'string') {
        acc.finalMessage = item.text;
      }
      if (item.type === 'command_execution' && type === 'item.completed') {
        acc.toolCalls.push({
          kind: 'command_execution',
          id: item.id ?? null,
          command: item.command ?? null,
          exitCode: item.exit_code ?? null,
          status: item.status ?? null,
          outputPreview: typeof item.aggregated_output === 'string'
            ? item.aggregated_output.slice(0, 600)
            : null,
        });
      }
      if (item.type === 'mcp_tool_call' && type === 'item.completed') {
        acc.toolCalls.push({
          kind: 'mcp_tool_call',
          id: item.id ?? null,
          server: item.server ?? null,
          tool: item.tool ?? null,
          status: item.status ?? null,
          error: item.error ?? null,
          resultPreview: item.result ? JSON.stringify(item.result).slice(0, 600) : null,
        });
      }
      if (item.type === 'file_change' && type === 'item.completed') {
        acc.toolCalls.push({
          kind: 'file_change',
          id: item.id ?? null,
          status: item.status ?? null,
          changes: Array.isArray(item.changes) ? item.changes : null,
        });
      }
    }
  }
}

export function probeCodex({ codexPath } = {}) {
  const invocation = resolveCodexInvocation(codexPath);
  if (!invocation) {
    return {
      vendor: 'codex',
      available: false,
      version: null,
      invocation: null,
      capabilities: {},
      error: '未找到可用的 codex CLI',
    };
  }

  const verRes = spawnSync(invocation.command, [...invocation.baseArgs, '--version'], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 8000,
  });
  const execHelp = spawnSync(invocation.command, [...invocation.baseArgs, 'exec', '--help'], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 8000,
  });
  const appHelp = spawnSync(invocation.command, [...invocation.baseArgs, 'app-server', '--help'], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 8000,
  });
  const loginRes = spawnSync(invocation.command, [...invocation.baseArgs, 'login', 'status'], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 8000,
  });

  const execText = `${execHelp.stdout ?? ''}\n${execHelp.stderr ?? ''}`;
  const appText = `${appHelp.stdout ?? ''}\n${appHelp.stderr ?? ''}`;
  const loginStatusText = `${loginRes.stdout ?? ''}\n${loginRes.stderr ?? ''}`.trim();

  return {
    vendor: 'codex',
    available: verRes.status === 0,
    version: (verRes.stdout || verRes.stderr || '').trim() || null,
    invocation: {
      mode: invocation.mode,
      entryPath: invocation.entryPath,
      wrapperPath: invocation.wrapperPath,
    },
    loginStatus: {
      exitCode: loginRes.status,
      loggedIn: loginRes.status === 0,
      summary: loginStatusText.slice(0, 200),
    },
    capabilities: {
      execJson: execText.includes('--json'),
      execResume: /\bresume\b/.test(execText),
      execFork: /\bfork\b/.test(execText),
      sandboxFlag: execText.includes('--sandbox'),
      outputSchema: execText.includes('--output-schema'),
      effortFlag: execText.includes('--effort'),
      configOverride: execText.includes('--config'),
      ephemeral: execText.includes('--ephemeral'),
      ignoreUserConfig: execText.includes('--ignore-user-config'),
      appServerStdio: appText.includes('--stdio'),
      appServerJsonSchema: appText.includes('generate-json-schema'),
    },
  };
}

export class CodexAdapter {
  constructor({ codexPath, defaultEnv } = {}) {
    this.codexPath = codexPath;
    this.defaultEnv = defaultEnv ?? process.env;
    this.invocation = resolveCodexInvocation(codexPath);
  }

  probe() {
    return probeCodex({ codexPath: this.codexPath });
  }

  _requireInvocation() {
    if (!this.invocation) {
      this.invocation = resolveCodexInvocation(this.codexPath);
    }
    if (!this.invocation) {
      throw new Error('未找到可用的 codex CLI');
    }
    return this.invocation;
  }

  async runExec({
    repoDir,
    prompt,
    sandbox = 'read-only',
    approvalPolicy = 'on-request',
    model,
    effort,
    outputSchemaPath,
    resumeSessionId,
    mcpServers,
    ephemeral = false,
    ignoreUserConfig = false,
    skipGitRepoCheck = false,
    env,
    timeoutMs = 120000,
    onEvent,
    signal,
    sampleRss = true,
  }) {
    if (!repoDir || typeof repoDir !== 'string') {
      throw new Error('runExec 需要指定 repoDir');
    }
    if (typeof prompt !== 'string' || prompt.length === 0) {
      throw new Error('runExec 需要非空 prompt');
    }
    if (!ALLOWED_SANDBOX_MODES.has(sandbox)) {
      throw new Error(`不允许的 sandbox 模式: ${sandbox}（仅允许 read-only / workspace-write）`);
    }
    if (approvalPolicy && !ALLOWED_APPROVAL_POLICIES.has(approvalPolicy)) {
      throw new Error(`不允许的 approvalPolicy: ${approvalPolicy}`);
    }

    const invocation = this._requireInvocation();
    const args = [...invocation.baseArgs, 'exec'];
    const isResume = Boolean(resumeSessionId);

    if (isResume) {
      args.push('resume');
    }

    args.push('--json');
    if (ephemeral) args.push('--ephemeral');
    if (ignoreUserConfig) args.push('--ignore-user-config');
    if (skipGitRepoCheck) args.push('--skip-git-repo-check');

    // codex exec resume 不接受 -C/-s（通过 cwd 与原会话延续）
    if (!isResume) {
      args.push('-C', repoDir, '-s', sandbox);
    }
    if (approvalPolicy) {
      args.push('-c', `approval_policy=${tomlString(approvalPolicy)}`);
    }
    if (model) {
      args.push('-m', model);
    }
    if (effort) {
      args.push('--effort', effort);
    }
    if (outputSchemaPath) {
      args.push('--output-schema', outputSchemaPath);
    }
    if (mcpServers && typeof mcpServers === 'object') {
      args.push(...buildMcpConfigOverrides(mcpServers));
    }

    if (isResume) {
      args.push(resumeSessionId, '-');
    } else {
      args.push('-');
    }

    assertNoForbiddenFlags(args);

    const startedAt = Date.now();
    const child = spawn(invocation.command, args, {
      cwd: repoDir,
      env: env ?? this.defaultEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const acc = {
      sessionId: resumeSessionId ?? null,
      threadId: resumeSessionId ?? null,
      model: model ?? null,
      effort: effort ?? null,
      tokenUsage: null,
      finalMessage: null,
      toolCalls: [],
      turnFailed: null,
      errors: [],
    };
    const events = [];
    const stderrLines = [];
    let aborted = false;
    let timedOut = false;
    let cancelResult = null;
    const rssSamples = [];
    let rssTimer = null;

    if (sampleRss) {
      rssTimer = setInterval(() => {
        if (child.exitCode !== null) return;
        const val = sampleProcessTreeRssBytes(child.pid);
        if (val !== null) rssSamples.push(val);
      }, 2500);
      rssTimer.unref?.();
    }

    const doCancel = async (reason) => {
      if (aborted || timedOut) return;
      if (reason === 'timeout') timedOut = true;
      else aborted = true;
      cancelResult = await killProcessTree(child.pid, child);
    };

    const onAbort = () => {
      doCancel('abort');
    };
    if (signal) {
      if (signal.aborted) {
        await doCancel('abort');
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    let timeoutHandle = null;
    if (timeoutMs > 0) {
      timeoutHandle = setTimeout(() => {
        doCancel('timeout');
      }, timeoutMs);
      timeoutHandle.unref?.();
    }

    const stdoutRl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    stdoutRl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let parsed = null;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        events.push({ parseError: true, rawLine: trimmed });
        return;
      }
      extractExecEventSummary(parsed, acc);
      const record = { type: parsed.type ?? 'unknown', raw: parsed };
      events.push(record);
      if (typeof onEvent === 'function') {
        try { onEvent(record); } catch { /* 回调异常不破坏解析 */ }
      }
    });

    const stderrRl = readline.createInterface({ input: child.stderr, crlfDelay: Infinity });
    stderrRl.on('line', (line) => {
      const trimmed = line.trim();
      if (trimmed) stderrLines.push(trimmed);
    });

    // 通过 stdin 传入 prompt，规避 Windows 命令行长度与引号转义问题
    if (!aborted && !timedOut) {
      child.stdin.write(prompt, 'utf8');
      child.stdin.end();
    } else {
      try { child.stdin.end(); } catch { /* ignore */ }
    }

    const exitInfo = await new Promise((resolve) => {
      child.once('error', (err) => {
        resolve({ exitCode: -1, signal: null, spawnError: err.message });
      });
      child.once('close', (code, sig) => {
        resolve({ exitCode: code, signal: sig, spawnError: null });
      });
    });

    if (timeoutHandle) clearTimeout(timeoutHandle);
    if (rssTimer) clearInterval(rssTimer);
    if (signal) signal.removeEventListener('abort', onAbort);
    stdoutRl.close();
    stderrRl.close();

    const durationMs = Date.now() - startedAt;
    const peakRssBytes = rssSamples.length > 0 ? Math.max(...rssSamples) : null;
    const avgRssBytes = rssSamples.length > 0
      ? Math.round(rssSamples.reduce((a, b) => a + b, 0) / rssSamples.length)
      : null;

    return {
      vendor: 'codex',
      mode: isResume ? 'exec-resume' : 'exec',
      pid: child.pid ?? null,
      exitCode: exitInfo.exitCode,
      exitSignal: exitInfo.signal,
      spawnError: exitInfo.spawnError,
      aborted,
      timedOut,
      cancelResult,
      durationMs,
      sessionId: acc.sessionId,
      threadId: acc.threadId,
      model: acc.model,
      effort: acc.effort,
      tokenUsage: acc.tokenUsage,
      finalMessage: acc.finalMessage,
      toolCalls: acc.toolCalls,
      turnFailed: acc.turnFailed,
      errors: acc.errors,
      stderrTail: stderrLines.slice(-20),
      rss: {
        samplesCount: rssSamples.length,
        peakBytes: peakRssBytes,
        avgBytes: avgRssBytes,
      },
      events,
    };
  }

  async startAppServer({
    repoDir,
    env,
    configOverrides = {},
    mcpServers,
    onApprovalRequest,
    onNotification,
    clientInfo = { name: 'agent-fleet-codex-adapter', version: '0.1.0' },
    defaultRequestTimeoutMs = 30000,
    initializeTimeoutMs = 15000,
  } = {}) {
    const invocation = this._requireInvocation();
    const args = [...invocation.baseArgs, 'app-server', '--stdio'];

    for (const [k, v] of Object.entries(configOverrides)) {
      args.push('-c', `${k}=${tomlInlineValue(v)}`);
    }
    if (mcpServers && typeof mcpServers === 'object') {
      args.push(...buildMcpConfigOverrides(mcpServers));
    }
    assertNoForbiddenFlags(args);

    const child = spawn(invocation.command, args, {
      cwd: repoDir || process.cwd(),
      env: env ?? this.defaultEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let nextId = 1;
    let closed = false;
    const pending = new Map();
    const notifications = [];
    const serverRequests = [];
    const stderrLines = [];

    const sendJson = (obj) => {
      if (closed || !child.stdin.writable) {
        throw new Error('app-server stdio 已关闭，无法发送消息');
      }
      child.stdin.write(`${JSON.stringify(obj)}\n`, 'utf8');
    };

    const request = (method, params, timeoutMs = defaultRequestTimeoutMs) => {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = timeoutMs > 0
          ? setTimeout(() => {
              pending.delete(id);
              reject(new Error(`app-server 请求超时 (${method}, ${timeoutMs}ms)`));
            }, timeoutMs)
          : null;
        timer?.unref?.();
        pending.set(id, {
          method,
          resolve: (val) => { if (timer) clearTimeout(timer); resolve(val); },
          reject: (err) => { if (timer) clearTimeout(timer); reject(err); },
        });
        try {
          sendJson({ id, method, ...(params !== undefined ? { params } : {}) });
        } catch (err) {
          if (timer) clearTimeout(timer);
          pending.delete(id);
          reject(err);
        }
      });
    };

    const notify = (method, params) => {
      sendJson({ method, ...(params !== undefined ? { params } : {}) });
    };

    const handleServerRequest = async (msg) => {
      const record = {
        id: msg.id,
        method: msg.method,
        params: msg.params ?? null,
        receivedAt: Date.now(),
        response: null,
      };
      serverRequests.push(record);

      let response = null;
      if (typeof onApprovalRequest === 'function') {
        try {
          response = await onApprovalRequest({
            id: msg.id,
            method: msg.method,
            params: msg.params ?? null,
          });
        } catch (err) {
          record.handlerError = err.message;
        }
      }

      // 绝不默认自动批准任何敏感审批请求
      if (!response) {
        if (
          msg.method === 'item/commandExecution/requestApproval'
          || msg.method === 'item/fileChange/requestApproval'
          || msg.method === 'applyPatchApproval'
          || msg.method === 'execCommandApproval'
        ) {
          response = { decision: 'decline' };
        } else if (msg.method === 'item/permissions/requestApproval') {
          response = { permissions: {}, scope: 'turn' };
        } else if (msg.method === 'mcpServer/elicitation/request') {
          response = { action: 'decline' };
        } else {
          sendJson({
            id: msg.id,
            error: {
              code: -32000,
              message: `No handler registered for server request ${msg.method}; denied safely by Fleet adapter`,
            },
          });
          record.response = { error: 'denied_no_handler' };
          return;
        }
      }

      record.response = response;
      try {
        sendJson({ id: msg.id, result: response });
      } catch {
        // 进程可能已退出
      }
    };

    const stdoutRl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    stdoutRl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        notifications.push({ parseError: true, rawLine: trimmed });
        return;
      }

      // 客户端发出的请求响应
      if (msg.id !== undefined && msg.method === undefined) {
        const entry = pending.get(msg.id);
        if (entry) {
          pending.delete(msg.id);
          if (msg.error) {
            const err = new Error(
              `app-server error (${entry.method}): ${msg.error.message ?? JSON.stringify(msg.error)}`,
            );
            err.rpcError = msg.error;
            entry.reject(err);
          } else {
            entry.resolve(msg.result);
          }
        }
        return;
      }

      // 服务端反向请求（需要 id 响应）
      if (msg.id !== undefined && msg.method !== undefined) {
        handleServerRequest(msg);
        return;
      }

      // 服务端通知
      if (msg.method !== undefined) {
        notifications.push(msg);
        if (typeof onNotification === 'function') {
          try { onNotification(msg); } catch { /* ignore */ }
        }
      }
    });

    const stderrRl = readline.createInterface({ input: child.stderr, crlfDelay: Infinity });
    stderrRl.on('line', (line) => {
      const trimmed = line.trim();
      if (trimmed) stderrLines.push(trimmed);
    });

    const exitPromise = new Promise((resolve) => {
      child.once('close', (code, sig) => {
        closed = true;
        for (const [, entry] of pending) {
          entry.reject(new Error(`app-server exited (code=${code}, signal=${sig})`));
        }
        pending.clear();
        resolve({ exitCode: code, signal: sig });
      });
    });

    const initResult = await request('initialize', { clientInfo }, initializeTimeoutMs);
    notify('initialized');

    const close = async () => {
      if (closed) {
        return { exitConfirmed: true, method: 'already-closed', ...(await exitPromise) };
      }
      closed = true;
      try { child.stdin.end(); } catch { /* ignore */ }
      const graceful = await Promise.race([
        exitPromise.then((res) => ({ ...res, method: 'stdin-end', exitConfirmed: true })),
        new Promise((resolve) => setTimeout(() => resolve(null), 2000)),
      ]);
      if (graceful) {
        stdoutRl.close();
        stderrRl.close();
        return graceful;
      }
      const killRes = await killProcessTree(child.pid, child);
      const exitRes = await exitPromise;
      stdoutRl.close();
      stderrRl.close();
      return { ...exitRes, method: killRes.method, exitConfirmed: killRes.exitConfirmed };
    };

    const waitForTurnDone = (turnId, timeoutMs = 90000) => new Promise((resolve, reject) => {
      const existing = notifications.find(
        (n) => n.method === 'turn/completed' && n.params?.turn?.id === turnId,
      );
      if (existing) {
        resolve(existing.params);
        return;
      }
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`等待 turn/completed 超时 (${turnId}, ${timeoutMs}ms)`));
      }, timeoutMs);
      timer.unref?.();

      const checkInterval = setInterval(() => {
        const hit = notifications.find(
          (n) => n.method === 'turn/completed' && n.params?.turn?.id === turnId,
        );
        if (hit) {
          cleanup();
          resolve(hit.params);
          return;
        }
        if (closed) {
          cleanup();
          reject(new Error(`app-server 在 turn ${turnId} 完成前退出`));
        }
      }, 100);
      checkInterval.unref?.();

      const cleanup = () => {
        clearTimeout(timer);
        clearInterval(checkInterval);
      };
    });

    return {
      pid: child.pid ?? null,
      initResult,
      request,
      notify,
      threadStart: (params = {}) => {
        const safeParams = {
          sandbox: params.sandbox ?? 'read-only',
          approvalPolicy: params.approvalPolicy ?? 'untrusted',
          approvalsReviewer: params.approvalsReviewer ?? 'user',
          ...(repoDir ? { cwd: repoDir } : {}),
          ...params,
        };
        if (!ALLOWED_SANDBOX_MODES.has(safeParams.sandbox)) {
          throw new Error(`不允许的 sandbox 模式: ${safeParams.sandbox}`);
        }
        return request('thread/start', safeParams);
      },
      threadResume: (params) => {
        if (!params?.threadId) throw new Error('threadResume 需要 threadId');
        const safeParams = {
          sandbox: params.sandbox ?? 'read-only',
          approvalPolicy: params.approvalPolicy ?? 'untrusted',
          approvalsReviewer: params.approvalsReviewer ?? 'user',
          ...(repoDir ? { cwd: repoDir } : {}),
          ...params,
        };
        return request('thread/resume', safeParams);
      },
      turnStart: (params) => {
        if (!params?.threadId) throw new Error('turnStart 需要 threadId');
        const input = Array.isArray(params.input)
          ? params.input
          : [{ type: 'text', text: String(params.prompt ?? '') }];
        const { prompt: _omit, ...rest } = params;
        return request('turn/start', { ...rest, input });
      },
      turnInterrupt: ({ threadId, turnId }) => {
        if (!threadId || !turnId) throw new Error('turnInterrupt 需要 threadId 与 turnId');
        return request('turn/interrupt', { threadId, turnId });
      },
      waitForTurnDone,
      sampleRssBytes: () => sampleProcessTreeRssBytes(child.pid),
      getNotifications: () => notifications,
      getServerRequests: () => serverRequests,
      getStderrTail: () => stderrLines.slice(-30),
      close,
    };
  }
}
