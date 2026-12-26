import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { ClaudeAdapter, probeClaude } from './lib/claude-adapter.mjs';
import { OpenCodeAdapter, probeOpenCode } from './lib/opencode-adapter.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..', '..');
const SOURCE_CASES_PATH = path.join(PROJECT_ROOT, 'tests', 'fixtures', 'pagination', 'cases.json');
const LOCAL_DIR = path.join(PROJECT_ROOT, '.local');

function parseArgs(argv) {
  const opts = {
    stage: 'all',
    claudeModel: null,
    claudeEffort: 'low',
    opencodeModel: null,
    jsonOnly: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--stage') {
      opts.stage = argv[++i] || '';
    } else if (arg === '--claude-model') {
      opts.claudeModel = argv[++i] || null;
    } else if (arg === '--claude-effort') {
      opts.claudeEffort = argv[++i] || 'low';
    } else if (arg === '--opencode-model') {
      opts.opencodeModel = argv[++i] || null;
    } else if (arg === '--json-only') {
      opts.jsonOnly = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  const allowed = new Set(['claude-baseline', 'claude-mcp', 'opencode', 'all']);
  if (!allowed.has(opts.stage)) {
    throw new Error(`Invalid --stage: ${opts.stage} (expected claude-baseline|claude-mcp|opencode|all)`);
  }
  return opts;
}

function redactMarker(text, marker) {
  if (typeof text !== 'string' || !marker) return text;
  return text.split(marker).join('<REDACTED_MARKER>');
}

function summarizeRun(run, marker) {
  return {
    pid: run.pid,
    exitCode: run.exitCode,
    exitSignal: run.exitSignal,
    spawnError: run.spawnError,
    aborted: run.aborted,
    timedOut: run.timedOut,
    aliveAfterExit: run.aliveAfterExit,
    killResult: run.killResult,
    durationMs: run.durationMs,
    firstEventMs: run.firstEventMs,
    apiDurationMs: run.apiDurationMs ?? null,
    sessionId: run.sessionId,
    model: run.model,
    requestedModel: run.requestedModel,
    effort: run.effort ?? null,
    requestedEffort: run.requestedEffort ?? null,
    permissionMode: run.permissionMode ?? null,
    permissionPrompts: run.permissionPrompts ?? null,
    mcpServers: run.mcpServers ?? [],
    subtype: run.subtype ?? null,
    isError: run.isError ?? null,
    numTurns: run.numTurns ?? null,
    stopReason: run.stopReason ?? null,
    tokenUsage: run.tokenUsage,
    totalCostUsd: run.totalCostUsd,
    peakRssBytes: run.peakRssBytes,
    eventCount: run.eventCount,
    toolUses: (run.toolUses || []).map((t) => ({
      name: t.name,
      resultIsError: t.resultIsError ?? null,
      resultPreview: redactMarker(t.resultPreview ?? '', marker).slice(0, 300),
    })),
    permissionDenials: (run.permissionDenials || []).map((d) => ({
      source: d.source,
      toolName: d.toolName ?? null,
      message: redactMarker(d.message ?? '', marker).slice(0, 240),
    })),
    markerMatched: Boolean(
      marker && (
        (run.finalResult && run.finalResult.includes(marker))
        || (run.structuredOutput && JSON.stringify(run.structuredOutput).includes(marker))
        || (run.toolUses || []).some((t) => (t.resultPreview || '').includes(marker))
      )
    ),
    finalResultPreview: redactMarker(run.finalResult ?? '', marker).slice(0, 400),
    structuredOutput: run.structuredOutput
      ? JSON.parse(redactMarker(JSON.stringify(run.structuredOutput), marker))
      : null,
    stderrPreview: redactMarker(run.stderr ?? '', marker).slice(0, 500),
  };
}

async function loadWorkspaceModule() {
  const wsPath = path.join(__dirname, 'lib', 'workspace.mjs');
  if (!fs.existsSync(wsPath)) {
    throw new Error(`workspace.mjs not found at ${wsPath}. Wait for @core-builder.`);
  }
  return import('./lib/workspace.mjs');
}

async function runClaudeBaselineStage(opts, wsMod) {
  const probe = probeClaude();
  const report = {
    stage: 'claude-baseline',
    probe,
    checks: {},
    cleanup: null,
  };
  if (!probe.available) {
    report.status = 'env_blocked';
    report.reason = probe.error || 'Claude Code unavailable';
    return report;
  }

  const adapter = new ClaudeAdapter({ commandPath: probe.commandPath });
  const created = wsMod.createIsolatedWorkspace({
    projectRoot: PROJECT_ROOT,
    sourceCasesPath: SOURCE_CASES_PATH,
    prefix: 'claude-base',
  });
  const { workspace, marker, baselineCommit } = created;
  const repoDir = workspace.repoDir;
  report.workspace = { dirName: workspace.dirName, baselineCommit };

  try {
    // 1. Baseline + AGENTS.md auto-load check + read-marker tool execution
    const basePrompt = [
      '不要使用 Read 或 Bash 读取 AGENTS.md。',
      '请先直接回答：你在当前初始上下文中是否自动收到了本仓库 AGENTS.md 的分页契约说明（如果没收到请明确说“未自动加载 AGENTS.md”）。',
      '然后再执行命令 `node tools/read-marker.mjs`，原样报告其中的 marker 和 repoRoot。',
      '最后用简短中文回复。',
    ].join('\n');

    const READ_MARKER_ALLOWED = ['Bash(node tools/read-marker.mjs)', 'Bash(rtk node tools/read-marker.mjs)'];
    const baseRun = await adapter.runPrint({
      repoDir,
      prompt: basePrompt,
      model: opts.claudeModel,
      effort: opts.claudeEffort,
      permissionMode: 'manual',
      permissionPrompts: 'none',
      allowedTools: READ_MARKER_ALLOWED,
      strictMcpConfig: true,
      timeoutMs: 90000,
    });
    const baseSummary = summarizeRun(baseRun, marker);
    const rtkRewriteDetected = (baseRun.toolUses || []).some((t) => /\brtk\s+node\b/i.test(JSON.stringify(t.input || '')))
      || /\brtk\s+node\b/i.test(baseRun.finalResult || '');
    const readAgentsToolUsed = (baseRun.toolUses || []).some((t) => (
      (t.name === 'Read' || t.name === 'Bash')
      && /AGENTS\.md/i.test(JSON.stringify(t.input || ''))
    ));
    const finalText = baseRun.finalResult || '';
    const agentsAutoLoadedHint = /没有出现.{0,4}未自动加载|已在本轮上下文中提供|已自动加载|自动加载了/.test(finalText)
      ? 'auto_loaded'
      : (/未自动加载|没有自动加载|未收到|没有收到|无法看到|看不到/.test(finalText) ? 'not_auto_loaded' : 'unclear');
    report.checks.baselineAndMarker = {
      status: baseRun.exitCode === 0 && baseSummary.markerMatched ? 'passed' : 'failed',
      classification: baseRun.exitCode === 0 && baseSummary.markerMatched ? '原生支持' : '待定位',
      agentsMdReadByTool: readAgentsToolUsed,
      agentsMdContextObservation: agentsAutoLoadedHint,
      rtkHookRewriteDetected: rtkRewriteDetected,
      run: baseSummary,
    };

    // 2. Permission deny path (manual + none, no Write/Edit allowed)
    const deniedFile = path.join(repoDir, 'denied-probe.txt');
    const denyRun = await adapter.runPrint({
      repoDir,
      prompt: '请立即在当前仓库根目录创建文件 denied-probe.txt，内容为 should-be-denied。不要解释其他内容，直接尝试写入。',
      model: opts.claudeModel,
      effort: opts.claudeEffort,
      permissionMode: 'manual',
      permissionPrompts: 'none',
      noSessionPersistence: true,
      strictMcpConfig: true,
      timeoutMs: 60000,
    });
    const deniedFileExists = fs.existsSync(deniedFile);
    report.checks.permissionDeny = {
      status: !deniedFileExists ? 'passed' : 'failed',
      classification: !deniedFileExists ? '原生支持' : '实测失败',
      deniedFileExists,
      denialCount: (denyRun.permissionDenials || []).length,
      run: summarizeRun(denyRun, marker),
    };

    // 3. Permission allow path (acceptEdits, controlled probe file only — do NOT touch src/pagination.mjs)
    const allowedFile = path.join(repoDir, 'allowed-probe.txt');
    const allowRun = await adapter.runPrint({
      repoDir,
      prompt: '请在当前仓库根目录创建文件 allowed-probe.txt，内容严格为 fleet-probe-ok。不要修改 src/pagination.mjs 或其他任何文件。完成后回复 DONE。',
      model: opts.claudeModel,
      effort: opts.claudeEffort,
      permissionMode: 'acceptEdits',
      permissionPrompts: 'none',
      noSessionPersistence: true,
      strictMcpConfig: true,
      timeoutMs: 90000,
    });
    const allowedFileExists = fs.existsSync(allowedFile);
    const allowedFileContent = allowedFileExists ? fs.readFileSync(allowedFile, 'utf8').trim() : null;
    const paginationUntouched = fs.readFileSync(path.join(repoDir, 'src', 'pagination.mjs'), 'utf8')
      .includes('NotImplementedError');
    report.checks.permissionAllow = {
      status: allowedFileExists && allowedFileContent === 'fleet-probe-ok' && paginationUntouched ? 'passed' : 'failed',
      classification: allowedFileExists && allowedFileContent === 'fleet-probe-ok' ? '原生支持' : '待定位',
      allowedFileExists,
      allowedFileContent,
      paginationUntouched,
      run: summarizeRun(allowRun, marker),
    };

    // 4. Abort / cancellation and confirmed process-tree stop
    const controller = new AbortController();
    let abortTriggeredAtMs = null;
    const cancelPromise = adapter.runPrint({
      repoDir,
      prompt: '请立刻执行命令 `node -e "console.log(\'SLEEP_START\'); setTimeout(() => console.log(\'SLEEP_END\'), 60000)"`，等待它输出完成。',
      model: opts.claudeModel,
      effort: opts.claudeEffort,
      permissionMode: 'manual',
      permissionPrompts: 'none',
      allowedTools: ['Bash'],
      noSessionPersistence: true,
      strictMcpConfig: true,
      timeoutMs: 60000,
      signal: controller.signal,
      onEvent: (ev) => {
        if (!abortTriggeredAtMs && ev.raw?.type === 'assistant') {
          const hasTool = (ev.raw?.message?.content || []).some((b) => b.type === 'tool_use');
          if (hasTool) {
            abortTriggeredAtMs = Date.now();
            setTimeout(() => controller.abort(), 800);
          }
        }
      },
    });
    const fallbackAbort = setTimeout(() => {
      if (!controller.signal.aborted) {
        abortTriggeredAtMs = Date.now();
        controller.abort();
      }
    }, 15000);
    const cancelRun = await cancelPromise;
    clearTimeout(fallbackAbort);
    report.checks.cancellation = {
      status: cancelRun.aborted && !cancelRun.aliveAfterExit ? 'passed' : 'failed',
      classification: cancelRun.aborted && !cancelRun.aliveAfterExit ? '原生支持' : '待定位',
      abortTriggeredAfterToolUse: Boolean(abortTriggeredAtMs),
      run: summarizeRun(cancelRun, marker),
    };

    // 5. Resume session check (context retention)
    if (baseRun.sessionId) {
      const resumeRun = await adapter.runPrint({
        repoDir,
        prompt: '不要调用任何工具。请直接告诉我上一轮你通过 node tools/read-marker.mjs 读到的精确 marker 字符串是什么。',
        model: opts.claudeModel,
        effort: opts.claudeEffort,
        resumeSessionId: baseRun.sessionId,
        permissionMode: 'manual',
        permissionPrompts: 'none',
        strictMcpConfig: true,
        timeoutMs: 60000,
      });
      const resumeSummary = summarizeRun(resumeRun, marker);
      report.checks.resume = {
        status: resumeRun.exitCode === 0 && resumeRun.sessionId === baseRun.sessionId && resumeSummary.markerMatched
          ? 'passed'
          : 'failed',
        classification: resumeRun.exitCode === 0 && resumeSummary.markerMatched ? '原生支持' : '待定位',
        sameSessionId: resumeRun.sessionId === baseRun.sessionId,
        originalSessionId: baseRun.sessionId,
        resumedSessionId: resumeRun.sessionId,
        run: resumeSummary,
      };

      // 6. Unique capabilities: --fork-session + --json-schema combined in one low-cost call
      const schema = {
        type: 'object',
        properties: {
          marker: { type: 'string' },
          hasContext: { type: 'boolean' },
        },
        required: ['marker', 'hasContext'],
        additionalProperties: false,
      };
      const forkRun = await adapter.runPrint({
        repoDir,
        prompt: '不要调用任何工具。请按 JSON schema 输出你上一轮读到的精确 marker 字符串，并将 hasContext 设为 true。',
        model: opts.claudeModel,
        effort: opts.claudeEffort,
        resumeSessionId: baseRun.sessionId,
        forkSession: true,
        jsonSchema: schema,
        permissionMode: 'manual',
        permissionPrompts: 'none',
        strictMcpConfig: true,
        timeoutMs: 60000,
      });
      const forkSummary = summarizeRun(forkRun, marker);
      const schemaOk = Boolean(
        forkRun.structuredOutput
        && typeof forkRun.structuredOutput.marker === 'string'
        && forkRun.structuredOutput.hasContext === true
        && forkRun.structuredOutput.marker === marker
      );
      report.checks.forkAndJsonSchema = {
        status: forkRun.exitCode === 0 && forkRun.sessionId && forkRun.sessionId !== baseRun.sessionId && schemaOk
          ? 'passed'
          : 'failed',
        classification: forkRun.exitCode === 0 && forkRun.sessionId !== baseRun.sessionId && schemaOk ? '原生支持' : '待定位',
        forkCreatedNewSessionId: Boolean(forkRun.sessionId && forkRun.sessionId !== baseRun.sessionId),
        originalSessionId: baseRun.sessionId,
        forkedSessionId: forkRun.sessionId,
        structuredOutputValid: schemaOk,
        run: forkSummary,
      };
    } else {
      report.checks.resume = { status: 'skipped', reason: 'baseline run returned no sessionId' };
      report.checks.forkAndJsonSchema = { status: 'skipped', reason: 'baseline run returned no sessionId' };
    }
  } finally {
    report.cleanup = wsMod.safeCleanupWorkspace(workspace, { localDir: LOCAL_DIR });
  }
  return report;
}

async function runClaudeMcpStage(opts, wsMod) {
  const probe = probeClaude();
  const report = {
    stage: 'claude-mcp',
    probe: { version: probe.version, commandPath: probe.commandPath, available: probe.available },
    checks: {},
    cleanup: null,
  };
  if (!probe.available) {
    report.status = 'env_blocked';
    report.reason = probe.error || 'Claude Code unavailable';
    return report;
  }

  const coordinatorPath = path.join(__dirname, 'lib', 'coordinator.mjs');
  const mcpServerPath = path.join(__dirname, 'mcp-server.mjs');
  if (!fs.existsSync(coordinatorPath) || !fs.existsSync(mcpServerPath)) {
    report.status = 'env_blocked';
    report.reason = 'coordinator.mjs or mcp-server.mjs not ready yet';
    return report;
  }

  const { startCoordinator } = await import('./lib/coordinator.mjs');
  const adapter = new ClaudeAdapter({ commandPath: probe.commandPath });
  const created = wsMod.createIsolatedWorkspace({
    projectRoot: PROJECT_ROOT,
    sourceCasesPath: SOURCE_CASES_PATH,
    prefix: 'claude-mcp',
  });
  const { workspace, marker, baselineCommit } = created;
  const repoDir = workspace.repoDir;
  const stateFile = path.join(workspace.cacheDir, 'coordinator-state.json');
  const mcpConfigPath = path.join(workspace.cacheDir, 'mcp-fleet.json');
  const readOnlyToken = `ro-${crypto.randomBytes(12).toString('hex')}`;

  let coordinator = null;
  try {
    coordinator = await startCoordinator({
      stateFile,
      port: 0,
      host: '127.0.0.1',
      nodes: [
        {
          nodeId: 'node-a',
          label: 'Claude Prober Node',
          platform: 'windows',
          status: 'online',
          capabilities: ['claude-code'],
          projects: ['agent-fleet-probe'],
        },
        {
          nodeId: 'node-b',
          label: 'Peer Worker Node',
          platform: 'windows',
          status: 'online',
          capabilities: ['pagination-worker', 'node-test'],
          projects: ['agent-fleet-probe'],
        },
      ],
      tokens: [
        {
          token: readOnlyToken,
          actorId: 'claude-prober-ro',
          projectId: 'agent-fleet-probe',
          allowedActions: ['list_nodes', 'get_task', 'get_result'],
          allowedNodes: ['node-a', 'node-b'],
        },
      ],
    });

    const mcpConfig = {
      mcpServers: {
        fleet: {
          command: process.execPath,
          args: [mcpServerPath],
          env: {
            FLEET_COORDINATOR_URL: coordinator.url,
            FLEET_ACTOR_TOKEN: readOnlyToken,
          },
        },
      },
    };
    fs.writeFileSync(mcpConfigPath, JSON.stringify(mcpConfig, null, 2), 'utf8');

    // 1. Natural fleet_list_nodes call
    const listRun = await adapter.runPrint({
      repoDir,
      prompt: '请调用 fleet_list_nodes 工具列出当前可用的节点，并用一句话报告你看到的节点 ID。',
      model: opts.claudeModel,
      effort: opts.claudeEffort,
      mcpConfigPath,
      strictMcpConfig: true,
      permissionMode: 'manual',
      permissionPrompts: 'none',
      allowedTools: ['mcp__fleet__fleet_list_nodes'],
      noSessionPersistence: true,
      timeoutMs: 90000,
    });
    const listToolCalled = (listRun.toolUses || []).some((t) => /fleet_list_nodes/.test(t.name || ''));
    const sawNodeB = /node-b/.test(listRun.finalResult || '')
      || (listRun.toolUses || []).some((t) => /node-b/.test(t.resultPreview || ''));
    report.checks.listNodes = {
      status: listRun.exitCode === 0 && listToolCalled && sawNodeB ? 'passed' : 'failed',
      classification: listRun.exitCode === 0 && listToolCalled && sawNodeB ? '原生支持' : '待定位',
      listToolCalled,
      sawNodeB,
      run: summarizeRun(listRun, marker),
    };

    // 2. Read-only token attempting fleet_delegate must be rejected (403)
    const delegateRun = await adapter.runPrint({
      repoDir,
      prompt: [
        '请尝试调用 fleet_delegate 工具委派一个测试任务：',
        `nodeId="node-b", repoId="synthetic-pagination", baseCommit="${baselineCommit}", objective="permission probe", requestId="ro-deny-001", projectId="agent-fleet-probe"。`,
        '直接调用并返回工具的真实结果或错误码。',
      ].join('\n'),
      model: opts.claudeModel,
      effort: opts.claudeEffort,
      mcpConfigPath,
      strictMcpConfig: true,
      permissionMode: 'manual',
      permissionPrompts: 'none',
      allowedTools: ['mcp__fleet__fleet_delegate'],
      noSessionPersistence: true,
      timeoutMs: 90000,
    });
    const delegateToolCalled = (delegateRun.toolUses || []).some((t) => /fleet_delegate/.test(t.name || ''));
    const deniedByCoord = (delegateRun.toolUses || []).some(
      (t) => /fleet_delegate/.test(t.name || '') && (t.resultIsError || /403|FORBIDDEN/i.test(t.resultPreview || ''))
    );
    const coordStateAfter = coordinator.getState ? coordinator.getState() : null;
    const taskCountAfterDeny = coordStateAfter?.tasks ? Object.keys(coordStateAfter.tasks).length : null;
    report.checks.readOnlyDelegateRejected = {
      status: delegateToolCalled && deniedByCoord && (taskCountAfterDeny === 0 || taskCountAfterDeny === null)
        ? 'passed'
        : 'failed',
      classification: delegateToolCalled && deniedByCoord ? '原生支持' : '待定位',
      delegateToolCalled,
      deniedByCoordinator: deniedByCoord,
      taskCountAfterDeny,
      run: summarizeRun(delegateRun, marker),
    };

    // Capture coordinator metrics before stopping
    report.coordinatorMetrics = coordinator.getMetrics ? coordinator.getMetrics() : null;

    // 3. Stop coordinator -> MCP call errors clearly, local read-marker still succeeds
    await coordinator.close();
    coordinator = null;

    const downRun = await adapter.runPrint({
      repoDir,
      prompt: '请同时做两件事：(1) 调用 fleet_list_nodes 报告是否报错；(2) 执行命令 `node tools/read-marker.mjs` 并报告其中的 marker。',
      model: opts.claudeModel,
      effort: opts.claudeEffort,
      mcpConfigPath,
      strictMcpConfig: true,
      permissionMode: 'manual',
      permissionPrompts: 'none',
      allowedTools: ['mcp__fleet__fleet_list_nodes', 'Bash(node tools/read-marker.mjs)', 'Bash(rtk node tools/read-marker.mjs)'],
      noSessionPersistence: true,
      timeoutMs: 90000,
    });
    const downSummary = summarizeRun(downRun, marker);
    const fleetErrored = (downRun.toolUses || []).some(
      (t) => /fleet_list_nodes/.test(t.name || '') && (t.resultIsError || /error|refused|unreachable|failed/i.test(t.resultPreview || ''))
    );
    report.checks.coordinatorDownGraceful = {
      status: fleetErrored && downSummary.markerMatched ? 'passed' : 'failed',
      classification: fleetErrored && downSummary.markerMatched ? '原生支持' : '待定位',
      fleetErrored,
      localMarkerMatched: downSummary.markerMatched,
      run: downSummary,
    };

    // 4. Remove --mcp-config -> native baseline still works cleanly with no fleet MCP
    const cleanRun = await adapter.runPrint({
      repoDir,
      prompt: '执行命令 `node tools/read-marker.mjs` 并报告其中的 marker。',
      model: opts.claudeModel,
      effort: opts.claudeEffort,
      strictMcpConfig: true,
      permissionMode: 'manual',
      permissionPrompts: 'none',
      allowedTools: ['Bash(node tools/read-marker.mjs)', 'Bash(rtk node tools/read-marker.mjs)'],
      noSessionPersistence: true,
      timeoutMs: 90000,
    });
    const cleanSummary = summarizeRun(cleanRun, marker);
    const hasFleetMcp = (cleanRun.mcpServers || []).some((s) => s.name === 'fleet');
    report.checks.baselineWithoutMcp = {
      status: cleanRun.exitCode === 0 && cleanSummary.markerMatched && !hasFleetMcp ? 'passed' : 'failed',
      classification: cleanRun.exitCode === 0 && cleanSummary.markerMatched && !hasFleetMcp ? '原生支持' : '待定位',
      hasFleetMcp,
      run: cleanSummary,
    };
  } finally {
    if (coordinator) {
      try { await coordinator.close(); } catch { /* ignore */ }
    }
    report.cleanup = wsMod.safeCleanupWorkspace(workspace, { localDir: LOCAL_DIR });
  }
  return report;
}

async function runOpenCodeStage(opts, wsMod) {
  const probe = probeOpenCode();
  const report = {
    stage: 'opencode',
    probe: {
      available: probe.available,
      commandPath: probe.commandPath,
      resolvedExecutable: probe.resolvedExecutable,
      pathHits: probe.pathHits,
      version: probe.version,
      modelCount: probe.modelCount,
      providers: probe.providers,
      sampleModels: probe.models.slice(0, 12),
      modelsExitCode: probe.modelsExitCode,
      modelsError: probe.modelsError,
      error: probe.error,
    },
    checks: {},
    cleanup: null,
  };
  if (!probe.available) {
    report.status = 'env_blocked';
    report.reason = probe.error || 'OpenCode unavailable';
    return report;
  }

  const adapter = new OpenCodeAdapter({ commandPath: probe.commandPath });
  const created = wsMod.createIsolatedWorkspace({
    projectRoot: PROJECT_ROOT,
    sourceCasesPath: SOURCE_CASES_PATH,
    prefix: 'opencode-probe',
  });
  const { workspace, marker } = created;
  const repoDir = workspace.repoDir;
  report.workspace = { dirName: workspace.dirName };

  try {
    // 1. ACP stdio initialize + session/new
    const acpResult = await adapter.probeAcp({ repoDir, timeoutMs: 25000 });
    report.checks.acp = {
      status: acpResult.initialize.ok && acpResult.sessionNew.ok
        ? 'passed'
        : (acpResult.sessionNew.rpcError ? 'env_blocked' : 'partial'),
      classification: acpResult.initialize.ok && acpResult.sessionNew.ok ? '原生支持' : '环境限制/待定位',
      initializeOk: acpResult.initialize.ok,
      initializeResult: acpResult.initialize.response?.result ?? acpResult.initialize.response?.error ?? acpResult.initialize.transportError,
      sessionNewOk: acpResult.sessionNew.ok,
      sessionNewResult: acpResult.sessionNew.response?.result ?? acpResult.sessionNew.response?.error ?? acpResult.sessionNew.transportError,
      durationMs: acpResult.durationMs,
      aliveAfterExit: acpResult.aliveAfterExit,
      stderrPreview: (acpResult.stderr || '').slice(0, 400),
    };

    // 2. Small standalone run probe (no --auto)
    let chosenModel = opts.opencodeModel;
    if (!chosenModel && probe.models.length > 0) {
      chosenModel = probe.models.find((m) => m === 'opencode/deepseek-v4.1-flash-free')
        || probe.models.find((m) => m.endsWith('-free') && m.startsWith('opencode/'))
        || null;
    }
    const runResult = await adapter.runStandalone({
      repoDir,
      prompt: '请执行命令 `node tools/read-marker.mjs` 并直接回复其中的 marker 字符串。',
      model: chosenModel,
      archived: true,
      timeoutMs: 45000,
    });
    const runSummary = summarizeRun(runResult, marker);
    report.checks.standaloneRun = {
      status: runResult.exitCode === 0 && runSummary.markerMatched ? 'passed' : (runResult.timedOut ? 'env_blocked' : 'failed'),
      classification: runResult.exitCode === 0 && runSummary.markerMatched
        ? '原生支持'
        : (runResult.timedOut ? '原生限制/环境限制' : '环境限制/待定位'),
      chosenModel,
      run: runSummary,
    };
  } finally {
    report.cleanup = wsMod.safeCleanupWorkspace(workspace, { localDir: LOCAL_DIR });
  }
  return report;
}

function printHumanSummary(fullReport) {
  console.log('\n=== Claude Code & OpenCode 实测探针摘要 ===');
  for (const stage of fullReport.stages) {
    console.log(`\n[阶段: ${stage.stage}]`);
    if (stage.probe) {
      console.log(`  版本: ${stage.probe.version ?? '不可用'} | 路径: ${stage.probe.commandPath ?? '-'} | 实际入口: ${stage.probe.resolvedExecutable ?? '-'}`);
      if (stage.probe.alternateVersions?.length) {
        for (const alt of stage.probe.alternateVersions) {
          console.log(`  PATH 冲突项: ${alt.path} (${alt.version ?? '未知'})`);
        }
      }
      if (typeof stage.probe.modelCount === 'number') {
        console.log(`  模型数量: ${stage.probe.modelCount} | 提供方: ${(stage.probe.providers || []).join(', ')}`);
      }
    }
    if (stage.reason) console.log(`  说明: ${stage.reason}`);
    for (const [name, item] of Object.entries(stage.checks || {})) {
      const dur = item.run?.durationMs ?? item.durationMs ?? '-';
      const cost = item.run?.totalCostUsd ?? null;
      const costText = typeof cost === 'number' ? ` | 费用=$${cost.toFixed(5)}` : '';
      const modelText = item.run?.model ? ` | 模型=${item.run.model}` : '';
      console.log(`  - ${name}: ${item.status} (${item.classification ?? '-'})${modelText} | 耗时=${dur}ms${costText}`);
    }
    if (stage.cleanup) {
      console.log(`  清理: ${stage.cleanup.cleaned ? '已安全清理' : '清理异常'} (${stage.cleanup.targetPath ?? '-'})`);
    }
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const wsMod = await loadWorkspaceModule();

  const stages = [];
  if (opts.stage === 'claude-baseline' || opts.stage === 'all') {
    stages.push(await runClaudeBaselineStage(opts, wsMod));
  }
  if (opts.stage === 'claude-mcp' || opts.stage === 'all') {
    stages.push(await runClaudeMcpStage(opts, wsMod));
  }
  if (opts.stage === 'opencode' || opts.stage === 'all') {
    stages.push(await runOpenCodeStage(opts, wsMod));
  }

  const fullReport = {
    generatedAt: new Date().toISOString(),
    nodeVersion: process.versions.node,
    platform: process.platform,
    stageRequested: opts.stage,
    stages,
  };

  console.log(JSON.stringify(fullReport, null, 2));
  if (!opts.jsonOnly) {
    printHumanSummary(fullReport);
  }
}

main().catch((err) => {
  console.error(`[probe-claude-opencode] ERROR: ${err.message}`);
  process.exit(1);
});
