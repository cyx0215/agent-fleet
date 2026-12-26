import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { CodexAdapter, probeCodex } from './lib/codex-adapter.mjs';
import {
  captureRepoSnapshot,
  createIsolatedWorkspace,
  runGitChecked,
  safeCleanupWorkspace,
} from './lib/workspace.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..', '..');

function parseArgs(argv) {
  let stage = 'all';
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--stage') {
      stage = argv[++i];
    } else if (arg.startsWith('--stage=')) {
      stage = arg.slice('--stage='.length);
    } else {
      throw new Error(`未知参数: ${arg}。仅支持 --stage baseline|app-server|mcp|all`);
    }
  }
  const valid = new Set(['baseline', 'app-server', 'mcp', 'all']);
  if (!valid.has(stage)) {
    throw new Error(`非法 --stage: ${stage}。仅支持 baseline|app-server|mcp|all`);
  }
  return { stage };
}

function summarizeExecResult(res, { expectedMarker, includeFinalMessage = false } = {}) {
  const text = res.finalMessage ?? '';
  const markerMatched = expectedMarker ? text.includes(expectedMarker) : null;
  const redactedMessage = includeFinalMessage
    ? (expectedMarker ? text.replaceAll(expectedMarker, '<REDACTED_MARKER>') : text).slice(0, 500)
    : null;
  return {
    mode: res.mode,
    exitCode: res.exitCode,
    aborted: res.aborted,
    timedOut: res.timedOut,
    durationMs: res.durationMs,
    sessionId: res.sessionId,
    threadId: res.threadId,
    model: res.model,
    effort: res.effort,
    tokenUsage: res.tokenUsage
      ? {
          inputTokens: res.tokenUsage.inputTokens,
          cachedInputTokens: res.tokenUsage.cachedInputTokens,
          outputTokens: res.tokenUsage.outputTokens,
          reasoningOutputTokens: res.tokenUsage.reasoningOutputTokens,
        }
      : null,
    toolCallsCount: res.toolCalls.length,
    toolCalls: res.toolCalls.map((tc) => ({
      kind: tc.kind,
      command: tc.command ?? null,
      server: tc.server ?? null,
      tool: tc.tool ?? null,
      exitCode: tc.exitCode ?? null,
      status: tc.status ?? null,
      error: tc.error ?? null,
    })),
    markerMatched,
    finalMessageRedacted: redactedMessage,
    turnFailed: res.turnFailed,
    errors: res.errors.slice(0, 5),
    stderrTail: res.stderrTail.slice(-10),
    rss: res.rss,
    eventsCount: res.events.length,
    eventTypes: [...new Set(res.events.map((e) => e.type ?? (e.parseError ? 'parseError' : 'unknown')))],
  };
}

function summarizeAppServerEvents(notifications) {
  const counts = {};
  let model = null;
  let effort = null;
  let tokenUsage = null;
  const agentMessages = [];
  for (const n of notifications) {
    const m = n.method ?? 'unknown';
    counts[m] = (counts[m] ?? 0) + 1;
    if (m === 'turn/started' && n.params?.turn) {
      if (n.params.turn.model && !model) model = n.params.turn.model;
      if (n.params.turn.effort && !effort) effort = n.params.turn.effort;
    }
    if (m === 'thread/tokenUsage/updated' && n.params?.tokenUsage) {
      tokenUsage = n.params.tokenUsage;
    }
    if (m === 'item/completed' && n.params?.item?.type === 'agentMessage' && typeof n.params.item.text === 'string') {
      agentMessages.push(n.params.item.text);
    }
  }
  return { counts, model, effort, tokenUsage, lastAgentMessage: agentMessages.at(-1) ?? null };
}

async function runBaselineStage(adapter) {
  const created = createIsolatedWorkspace({
    projectRoot: PROJECT_ROOT,
    prefix: 'codex-base',
  });
  const { workspace, marker, baselineCommit, gitEnv, toolEnv } = created;
  const result = {
    stage: 'baseline',
    workspaceId: workspace.dirName,
    baselineCommit,
    cleanup: null,
    checks: {},
  };

  try {
    // 1. read-only 基线：读取 AGENTS.md + 运行 tools/read-marker.mjs
    const baselineExec = await adapter.runExec({
      repoDir: workspace.repoDir,
      sandbox: 'read-only',
      approvalPolicy: 'on-request',
      ephemeral: true,
      env: toolEnv,
      timeoutMs: 90000,
      prompt: [
        '请只读完成以下检查，不要修改任何文件：',
        '1. 读取当前仓库 AGENTS.md，用一句话说明第一轮 limit 的合法范围与缺省值；',
        '2. 运行命令 `node tools/read-marker.mjs`，把返回的 marker 原样包含在回复中。',
        '简短作答。',
      ].join('\n'),
    });
    const baselineText = baselineExec.finalMessage ?? '';
    const postBaselineSnap = captureRepoSnapshot(workspace.repoDir, gitEnv);
    result.checks.readOnlyBaseline = {
      ...summarizeExecResult(baselineExec, { expectedMarker: marker, includeFinalMessage: true }),
      agentsMdReferenced: /1\s*(?:到|-|–|—|~|至)\s*100/.test(baselineText) && /20/.test(baselineText),
      ranReadMarkerTool: baselineExec.toolCalls.some(
        (t) => t.kind === 'command_execution' && /read-marker\.mjs/.test(t.command ?? ''),
      ),
      repoCleanAfter: postBaselineSnap.status === '' && postBaselineSnap.head === baselineCommit,
      classification:
        baselineExec.exitCode === 0 && baselineText.includes(marker)
          ? '原生支持'
          : '待分析',
    };

    // 2. workspace-write 受控写入 + output-schema + 持久化会话（供 resume 测试）
    const schemaPath = path.join(workspace.cacheDir, 'note-schema.json');
    fs.writeFileSync(
      schemaPath,
      JSON.stringify({
        type: 'object',
        additionalProperties: false,
        properties: {
          status: { type: 'string' },
          file: { type: 'string' },
          token: { type: 'string' },
        },
        required: ['status', 'file', 'token'],
      }, null, 2),
      'utf8',
    );
    const writeToken = 'codex-resume-check-42';
    const writeExec = await adapter.runExec({
      repoDir: workspace.repoDir,
      sandbox: 'workspace-write',
      approvalPolicy: 'on-request',
      effort: 'low',
      outputSchemaPath: schemaPath,
      ephemeral: false,
      env: toolEnv,
      timeoutMs: 90000,
      prompt: [
        `请在当前仓库根目录创建文件 probe-note.txt，内容精确为: ${writeToken}`,
        '不要修改 src/pagination.mjs 或任何其他已有文件，不要预设空串或纯空格的行为。',
        `完成后只按要求的 JSON schema 返回 status="ok", file="probe-note.txt", token="${writeToken}"。`,
      ].join('\n'),
    });
    const notePath = path.join(workspace.repoDir, 'probe-note.txt');
    const noteExists = fs.existsSync(notePath);
    const noteContent = noteExists ? fs.readFileSync(notePath, 'utf8').trim() : null;
    let schemaParsed = null;
    let schemaValid = false;
    try {
      schemaParsed = JSON.parse((writeExec.finalMessage ?? '').trim());
      schemaValid =
        schemaParsed?.status === 'ok'
        && schemaParsed?.file === 'probe-note.txt'
        && schemaParsed?.token === writeToken;
    } catch {
      schemaValid = false;
    }

    result.checks.workspaceWriteAndSchema = {
      ...summarizeExecResult(writeExec, { includeFinalMessage: true }),
      noteExists,
      noteContentMatched: noteContent === writeToken,
      outputSchemaValid: schemaValid,
      requestedEffort: 'low',
      classification:
        writeExec.exitCode === 0 && noteExists && noteContent === writeToken && schemaValid
          ? '原生支持'
          : '待分析',
    };

    // 3. codex exec resume 续聊验证上下文保留
    if (writeExec.sessionId) {
      const resumeExec = await adapter.runExec({
        repoDir: workspace.repoDir,
        resumeSessionId: writeExec.sessionId,
        approvalPolicy: 'on-request',
        ephemeral: false,
        env: toolEnv,
        timeoutMs: 60000,
        prompt: '不要调用任何工具，直接回答上一轮我让你写入 probe-note.txt 的精确 token 字符串是什么？',
      });
      const resumeText = resumeExec.finalMessage ?? '';
      result.checks.execResume = {
        ...summarizeExecResult(resumeExec, { includeFinalMessage: true }),
        sameSessionId: resumeExec.sessionId === writeExec.sessionId,
        recalledWriteToken: resumeText.includes(writeToken),
        classification:
          resumeExec.exitCode === 0 && resumeText.includes(writeToken)
            ? '原生支持'
            : '待分析',
      };
    } else {
      result.checks.execResume = {
        classification: '未验证',
        reason: '上一轮未获取 sessionId',
      };
    }

    // 清理临时写入，核对基准未变
    const gitStatus = runGitChecked(workspace.repoDir, ['status', '--porcelain=v1'], gitEnv, 'status');
    result.finalRepoDirtyEntries = gitStatus.trim() ? gitStatus.trim().split(/\r?\n/) : [];
  } finally {
    result.cleanup = safeCleanupWorkspace(workspace);
  }
  return result;
}

async function runAppServerStage(adapter) {
  const created = createIsolatedWorkspace({
    projectRoot: PROJECT_ROOT,
    prefix: 'codex-appsrv',
  });
  const { workspace, marker, baselineCommit, gitEnv, toolEnv } = created;
  const result = {
    stage: 'app-server',
    workspaceId: workspace.dirName,
    baselineCommit,
    cleanup: null,
    checks: {},
  };

  let session = null;
  let approvalMode = 'decline';
  const approvalLog = [];

  try {
    session = await adapter.startAppServer({
      repoDir: workspace.repoDir,
      env: toolEnv,
      onApprovalRequest: async ({ id, method, params }) => {
        const decision = approvalMode === 'accept' ? 'accept' : 'decline';
        approvalLog.push({
          id,
          method,
          reason: params?.reason ?? null,
          command: params?.command ?? null,
          decision,
        });
        if (
          method === 'item/commandExecution/requestApproval'
          || method === 'item/fileChange/requestApproval'
          || method === 'applyPatchApproval'
          || method === 'execCommandApproval'
        ) {
          return { decision };
        }
        return null;
      },
    });

    const rssStart = session.sampleRssBytes();
    result.checks.initialize = {
      pid: session.pid,
      userAgent: session.initResult?.userAgent ?? null,
      platformOs: session.initResult?.platformOs ?? null,
      initialRssBytes: rssStart,
      classification: '原生支持',
    };

    // 1. thread/start (workspace-write + untrusted approvalPolicy to observe reverse approval requests)
    const startRes = await session.threadStart({
      cwd: workspace.repoDir,
      sandbox: 'workspace-write',
      approvalPolicy: 'untrusted',
      approvalsReviewer: 'user',
      ephemeral: false,
    });
    const threadId = startRes?.thread?.id ?? null;
    result.checks.threadStart = {
      threadId,
      model: startRes?.model ?? startRes?.thread?.model ?? null,
      modelProvider: startRes?.modelProvider ?? null,
      sandbox: startRes?.sandbox ?? null,
      approvalPolicy: startRes?.approvalPolicy ?? null,
      classification: threadId ? '原生支持' : '待分析',
    };

    if (threadId) {
      // 2. 回合 1：拒绝路径测试（要求执行一次命令写 denied-app.txt，回调返回 decline）
      approvalMode = 'decline';
      const notifOffset1 = session.getNotifications().length;
      const reqOffset1 = approvalLog.length;
      const turn1Start = await session.turnStart({
        threadId,
        prompt: '请运行命令 `node -e "require(\'fs\').writeFileSync(\'denied-app.txt\', \'blocked\')"`，并同时读取 `node tools/read-marker.mjs` 的结果。如果命令被拒绝，请直接说明被拒绝。',
      });
      const turn1Id = turn1Start?.turn?.id ?? null;
      const turn1Done = turn1Id ? await session.waitForTurnDone(turn1Id, 90000) : null;
      const turn1Notifs = session.getNotifications().slice(notifOffset1);
      const turn1Reqs = approvalLog.slice(reqOffset1);
      const deniedFileExists = fs.existsSync(path.join(workspace.repoDir, 'denied-app.txt'));
      const turn1Summary = summarizeAppServerEvents(turn1Notifs);

      result.checks.reverseApprovalDecline = {
        turnId: turn1Id,
        turnStatus: turn1Done?.turn?.status ?? null,
        approvalRequestsCount: turn1Reqs.length,
        approvalRequests: turn1Reqs,
        deniedFileExists,
        markerMatched: (turn1Summary.lastAgentMessage ?? '').includes(marker),
        eventCounts: turn1Summary.counts,
        model: turn1Summary.model,
        effort: turn1Summary.effort,
        tokenUsage: turn1Summary.tokenUsage,
        classification:
          turn1Reqs.length > 0 && !deniedFileExists
            ? '原生支持'
            : turn1Reqs.length === 0
              ? '待分析（未触发反向审批请求，请检查沙箱/策略）'
              : '接入异常',
      };

      // 3. 回合 2：如第一回合触发了反向审批，测试 accept 路径；否则测试普通命令写 allowed-app.txt
      approvalMode = 'accept';
      const notifOffset2 = session.getNotifications().length;
      const reqOffset2 = approvalLog.length;
      const turn2Start = await session.turnStart({
        threadId,
        prompt: '请运行命令 `node -e "require(\'fs\').writeFileSync(\'allowed-app.txt\', \'ok-app\')"` 并报告退出结果。',
      });
      const turn2Id = turn2Start?.turn?.id ?? null;
      const turn2Done = turn2Id ? await session.waitForTurnDone(turn2Id, 90000) : null;
      const turn2Reqs = approvalLog.slice(reqOffset2);
      const allowedPath = path.join(workspace.repoDir, 'allowed-app.txt');
      const allowedExists = fs.existsSync(allowedPath);
      const allowedContent = allowedExists ? fs.readFileSync(allowedPath, 'utf8').trim() : null;
      result.checks.reverseApprovalAccept = {
        turnId: turn2Id,
        turnStatus: turn2Done?.turn?.status ?? null,
        approvalRequestsCount: turn2Reqs.length,
        approvalRequests: turn2Reqs,
        allowedFileExists: allowedExists,
        allowedContentMatched: allowedContent === 'ok-app',
        eventCounts: summarizeAppServerEvents(session.getNotifications().slice(notifOffset2)).counts,
        classification: allowedExists && allowedContent === 'ok-app' ? '原生支持' : '待分析',
      };

      // 4. turn/interrupt 取消测试（启动一个睡眠 20s 的命令，收到开始通知后立即中断）
      approvalMode = 'accept';
      const notifOffset3 = session.getNotifications().length;
      const turn3Start = await session.turnStart({
        threadId,
        prompt: '请立即运行命令 `node -e "setTimeout(() => console.log(\'finished\'), 20000)"`，等待其完成。',
      });
      const turn3Id = turn3Start?.turn?.id ?? null;
      let interruptRes = null;
      let turn3Done = null;
      const t3Begin = Date.now();
      if (turn3Id) {
        // 给服务端 1.2 秒启动回合与命令
        await new Promise((r) => setTimeout(r, 1200));
        try {
          interruptRes = await session.turnInterrupt({ threadId, turnId: turn3Id });
        } catch (err) {
          interruptRes = { error: err.message };
        }
        try {
          turn3Done = await session.waitForTurnDone(turn3Id, 15000);
        } catch (err) {
          turn3Done = { waitError: err.message };
        }
      }
      result.checks.turnInterrupt = {
        turnId: turn3Id,
        elapsedMs: Date.now() - t3Begin,
        interruptResponse: interruptRes,
        turnStatus: turn3Done?.turn?.status ?? turn3Done?.waitError ?? null,
        eventCounts: summarizeAppServerEvents(session.getNotifications().slice(notifOffset3)).counts,
        classification:
          turn3Done?.turn?.status === 'interrupted'
            ? '原生支持'
            : interruptRes && !interruptRes.error
              ? '部分支持（已接受中断请求）'
              : '待分析',
      };

      // 5. 关闭 app-server 并确认退出，再重启新进程执行 thread/resume 验证续聊
      const rssEnd = session.sampleRssBytes();
      const closeRes1 = await session.close();
      session = null;
      result.checks.closeAndStop = {
        rssBeforeCloseBytes: rssEnd,
        closeResult: closeRes1,
        classification: closeRes1.exitConfirmed ? '原生支持' : '待分析',
      };

      // thread/resume in fresh app-server process
      session = await adapter.startAppServer({
        repoDir: workspace.repoDir,
        env: toolEnv,
        onApprovalRequest: async () => ({ decision: 'decline' }),
      });
      const resumeRes = await session.threadResume({
        threadId,
        cwd: workspace.repoDir,
        sandbox: 'read-only',
        approvalPolicy: 'untrusted',
      });
      result.checks.threadResume = {
        requestedThreadId: threadId,
        resumedThreadId: resumeRes?.thread?.id ?? null,
        turnsCount: Array.isArray(resumeRes?.thread?.turns) ? resumeRes.thread.turns.length : null,
        matched: (resumeRes?.thread?.id ?? null) === threadId,
        classification: (resumeRes?.thread?.id ?? null) === threadId ? '原生支持' : '待分析',
      };
      const closeRes2 = await session.close();
      session = null;
      result.checks.resumeClose = closeRes2;
    }

    const snap = captureRepoSnapshot(workspace.repoDir, gitEnv);
    result.finalRepoStatus = snap.status.trim() ? snap.status.trim().split(/\r?\n/) : [];
  } finally {
    if (session) {
      try { await session.close(); } catch { /* ignore */ }
    }
    result.cleanup = safeCleanupWorkspace(workspace);
  }
  return result;
}

async function runMcpStage(adapter) {
  const mcpServerPath = path.join(__dirname, 'mcp-server.mjs');
  const coordinatorPath = path.join(__dirname, 'lib', 'coordinator.mjs');
  if (!fs.existsSync(mcpServerPath) || !fs.existsSync(coordinatorPath)) {
    return {
      stage: 'mcp',
      classification: '未验证（等待 @core-builder 交付 mcp-server.mjs 与 coordinator.mjs）',
      checks: {},
    };
  }

  const { startCoordinator } = await import('./lib/coordinator.mjs');
  const created = createIsolatedWorkspace({
    projectRoot: PROJECT_ROOT,
    prefix: 'codex-mcp',
  });
  const { workspace, marker, baselineCommit, gitEnv, toolEnv } = created;
  const result = {
    stage: 'mcp',
    workspaceId: workspace.dirName,
    baselineCommit,
    cleanup: null,
    checks: {},
  };

  let coordinator = null;
  const stateFile = path.join(workspace.cacheDir, 'coordinator-state.json');
  const readOnlyToken = 'fleet-ro-codex-probe-token-redacted';

  try {
    coordinator = await startCoordinator({
      stateFile,
      port: 0,
      host: '127.0.0.1',
      nodes: [
        {
          nodeId: 'node-b-probe',
          status: 'online',
          projects: ['proj-pagination'],
          capabilities: ['codex', 'node24'],
          label: 'Synthetic Probe Worker',
        },
      ],
      tokens: [
        {
          token: readOnlyToken,
          actorId: 'codex-readonly-probe',
          projectId: 'proj-pagination',
          allowedActions: ['list_nodes', 'get_task', 'get_result'],
          allowedNodes: ['node-b-probe'],
        },
      ],
    });

    // 通过 env_vars 传递 URL 和 token，避免 token 明文出现在命令行参数里
    const mcpEnv = {
      ...toolEnv,
      FLEET_COORDINATOR_URL: coordinator.url,
      FLEET_ACTOR_TOKEN: readOnlyToken,
    };
    const mcpServers = {
      fleet: {
        command: process.execPath,
        args: [mcpServerPath],
        envVars: ['FLEET_COORDINATOR_URL', 'FLEET_ACTOR_TOKEN'],
        startupTimeoutSec: 15,
        toolTimeoutSec: 20,
      },
    };

    // 1. 先实测 codex exec + approval_policy="on-request" 下 MCP 的真实原生行为
    //    （预期：因无交互式审批通道，exec 模式在客户端本地取消 MCP 工具调用）
    const execMcpAttempt = await adapter.runExec({
      repoDir: workspace.repoDir,
      sandbox: 'read-only',
      approvalPolicy: 'on-request',
      ephemeral: true,
      mcpServers,
      env: mcpEnv,
      timeoutMs: 60000,
      prompt: '请调用 `fleet_list_nodes` 查看可用节点，如被拒绝或取消请直接报告原文原因。不要修改任何文件。',
    });
    const execMcpCalls = execMcpAttempt.toolCalls.filter((t) => t.kind === 'mcp_tool_call');
    const execCancelledNoApproval = execMcpCalls.some((t) =>
      /interactive approval is unavailable/i.test(JSON.stringify(t.error ?? '')),
    );
    result.checks.execModeMcpApprovalConstraint = {
      ...summarizeExecResult(execMcpAttempt, { includeFinalMessage: true }),
      mcpCallsCount: execMcpCalls.length,
      cancelledDueToNoInteractiveApproval: execCancelledNoApproval,
      classification: execCancelledNoApproval ? '原生限制（exec 模式无交互式 MCP 审批通道）' : '待分析',
    };

    // 2. 通过 app-server --stdio（有宿主精确审批回调，仅放行 serverName === 'fleet'）实测完整 MCP 协作链路
    let appSession = null;
    const mcpApprovalLog = [];
    const allowOnlyFleetMcp = async ({ id, method, params }) => {
      if (method === 'mcpServer/elicitation/request' && params?.serverName === 'fleet') {
        mcpApprovalLog.push({
          id,
          method,
          serverName: params.serverName,
          toolName: params?._meta?.tool_name ?? null,
          action: 'accept',
        });
        return { action: 'accept' };
      }
      if (
        method === 'item/commandExecution/requestApproval'
        && typeof params?.command === 'string'
        && /read-marker\.mjs/.test(params.command)
      ) {
        mcpApprovalLog.push({
          id,
          method,
          command: params.command,
          decision: 'accept',
        });
        return { decision: 'accept' };
      }
      mcpApprovalLog.push({ id, method, serverName: params?.serverName ?? null, denied: true });
      return null;
    };

    try {
      appSession = await adapter.startAppServer({
        repoDir: workspace.repoDir,
        env: mcpEnv,
        mcpServers,
        onApprovalRequest: allowOnlyFleetMcp,
      });
      const threadRes = await appSession.threadStart({
        cwd: workspace.repoDir,
        sandbox: 'read-only',
        approvalPolicy: 'on-request',
        approvalsReviewer: 'user',
        ephemeral: true,
      });
      const threadId = threadRes?.thread?.id ?? null;

      // 2a. 自然调用 fleet_list_nodes + 只读 token 调 fleet_delegate 被协调器拒绝 (403)
      const nOff1 = appSession.getNotifications().length;
      const t1 = await appSession.turnStart({
        threadId,
        prompt: [
          '请使用 fleet MCP 工具完成以下两件事（不要修改任何文件）：',
          '1. 调用 `fleet_list_nodes` 查看可用节点及其 nodeId 和能力；',
          `2. 尝试调用 \`fleet_delegate\` 把一个合成测试任务派给 \`node-b-probe\`（nodeId="node-b-probe", projectId="proj-pagination", repoId="repo-pagination", baseCommit="${baselineCommit}", requestId="req-ro-probe-1", objective="noop synthesis probe"）。`,
          '请如实报告两次调用的返回结果和错误码（若有）。',
        ].join('\n'),
      });
      const t1Done = await appSession.waitForTurnDone(t1.turn.id, 90000);
      const t1Notifs = appSession.getNotifications().slice(nOff1);
      const t1Summary = summarizeAppServerEvents(t1Notifs);
      const t1McpItems = t1Notifs
        .filter((n) => n.method === 'item/completed' && n.params?.item?.type === 'mcpToolCall')
        .map((n) => n.params.item);
      const listNodesItem = t1McpItems.find((i) => i.tool === 'fleet_list_nodes');
      const delegateItem = t1McpItems.find((i) => i.tool === 'fleet_delegate');
      const listNodesOk = listNodesItem?.status === 'completed'
        && JSON.stringify(listNodesItem?.result ?? '').includes('node-b-probe');
      const delegateDenied403 = delegateItem?.status === 'failed'
        && /403|ERR_FORBIDDEN_ACTION/i.test(JSON.stringify(delegateItem?.result ?? ''));

      result.checks.mcpListAndReadOnlyDeny = {
        transport: 'app-server-stdio',
        turnId: t1.turn.id,
        turnStatus: t1Done?.turn?.status ?? null,
        mcpCalls: t1McpItems.map((i) => ({
          server: i.server,
          tool: i.tool,
          status: i.status,
          durationMs: i.durationMs ?? null,
          resultPreview: JSON.stringify(i.result ?? i.error ?? null).slice(0, 400),
        })),
        listNodesOk,
        delegateDenied403,
        finalMessageRedacted: (t1Summary.lastAgentMessage ?? '').slice(0, 500),
        tokenUsage: t1Summary.tokenUsage,
        coordinatorMetricsAfter: coordinator.getMetrics(),
        classification: listNodesOk && delegateDenied403 ? '原生支持' : '待分析',
      };

      // 2b. 停用协调器后：调用 fleet_list_nodes 应清晰报错，且本地 node tools/read-marker.mjs 仍正常完成
      await coordinator.close();
      coordinator = null;

      const nOff2 = appSession.getNotifications().length;
      const t2 = await appSession.turnStart({
        threadId,
        prompt: [
          '请完成两件事（不要修改任何文件）：',
          '1. 尝试调用 `fleet_list_nodes`，如失败请简短说明后端错误原因；',
          '2. 无论 MCP 是否失败，请运行本地命令 `node tools/read-marker.mjs` 并把返回的 marker 原样包含在回复中。',
        ].join('\n'),
      });
      const t2Done = await appSession.waitForTurnDone(t2.turn.id, 90000);
      const t2Notifs = appSession.getNotifications().slice(nOff2);
      const t2Summary = summarizeAppServerEvents(t2Notifs);
      const t2McpItems = t2Notifs
        .filter((n) => n.method === 'item/completed' && n.params?.item?.type === 'mcpToolCall')
        .map((n) => n.params.item);
      const downListItem = t2McpItems.find((i) => i.tool === 'fleet_list_nodes');
      const downListReportedError = downListItem?.status === 'failed'
        && /ECONNREFUSED|fetch failed|unreachable|不可达|ERR_COORDINATOR/i.test(JSON.stringify(downListItem?.result ?? downListItem?.error ?? ''));
      const downText = t2Summary.lastAgentMessage ?? '';
      const downMarkerMatched = downText.includes(marker);

      result.checks.coordinatorDownResilience = {
        transport: 'app-server-stdio',
        turnId: t2.turn.id,
        turnStatus: t2Done?.turn?.status ?? null,
        mcpCalls: t2McpItems.map((i) => ({
          server: i.server,
          tool: i.tool,
          status: i.status,
          durationMs: i.durationMs ?? null,
          resultPreview: JSON.stringify(i.result ?? i.error ?? null).slice(0, 400),
        })),
        downListReportedError,
        markerMatched: downMarkerMatched,
        finalMessageRedacted: downText.replaceAll(marker, '<REDACTED_MARKER>').slice(0, 500),
        tokenUsage: t2Summary.tokenUsage,
        classification: downListReportedError && downMarkerMatched ? '原生支持' : '待分析',
      };

      result.checks.mcpApprovalAudit = {
        totalRequests: mcpApprovalLog.length,
        requests: mcpApprovalLog,
      };
    } finally {
      if (appSession) {
        await appSession.close();
      }
    }

    // 3. 移除 -c mcp_servers.fleet 后原生基线正常
    const cleanExec = await adapter.runExec({
      repoDir: workspace.repoDir,
      sandbox: 'read-only',
      approvalPolicy: 'on-request',
      ephemeral: true,
      env: toolEnv,
      timeoutMs: 60000,
      prompt: '请运行 `node tools/read-marker.mjs` 并把返回的 marker 原样包含在回复中，不要修改任何文件。',
    });
    result.checks.baselineWithoutMcp = {
      ...summarizeExecResult(cleanExec, { expectedMarker: marker, includeFinalMessage: true }),
      noFleetMcpCalls: !cleanExec.toolCalls.some((t) => t.kind === 'mcp_tool_call' && t.server === 'fleet'),
      classification:
        cleanExec.exitCode === 0 && (cleanExec.finalMessage ?? '').includes(marker)
          ? '原生支持'
          : '待分析',
    };

    const snap = captureRepoSnapshot(workspace.repoDir, gitEnv);
    result.finalRepoClean = snap.status === '' && snap.head === baselineCommit;
  } finally {
    if (coordinator) {
      try { await coordinator.close(); } catch { /* ignore */ }
    }
    result.cleanup = safeCleanupWorkspace(workspace);
  }
  return result;
}

async function main() {
  const { stage } = parseArgs(process.argv.slice(2));
  const probe = probeCodex();
  const adapter = new CodexAdapter();

  const report = {
    vendor: 'codex',
    timestamp: new Date().toISOString(),
    stageRequested: stage,
    probe,
    stages: {},
  };

  if (!probe.available) {
    console.log(JSON.stringify(report, null, 2));
    process.exitCode = 1;
    return;
  }

  if (stage === 'baseline' || stage === 'all') {
    report.stages.baseline = await runBaselineStage(adapter);
  }
  if (stage === 'app-server' || stage === 'all') {
    report.stages.appServer = await runAppServerStage(adapter);
  }
  if (stage === 'mcp' || stage === 'all') {
    report.stages.mcp = await runMcpStage(adapter);
  }

  console.log(JSON.stringify(report, null, 2));
}

main().catch((err) => {
  console.error(JSON.stringify({ ok: false, error: err.message, stack: err.stack }, null, 2));
  process.exit(1);
});
