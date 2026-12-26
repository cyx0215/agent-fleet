#!/usr/bin/env node
import process from 'node:process';

const DEFAULT_PROTOCOL_VERSION = '2024-11-05';
const SERVER_INFO = {
  name: 'agent-fleet-mcp',
  version: '0.1.0',
};
const HTTP_TIMEOUT_MS = Number.parseInt(process.env.FLEET_HTTP_TIMEOUT_MS ?? '5000', 10) || 5000;

const TOOLS = [
  {
    name: 'fleet_list_nodes',
    description: '列出当前身份与项目允许访问的 Agent Fleet 节点及能力摘要（只读）。',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'fleet_delegate',
    description: '向目标节点派发受控任务。仅接收逻辑 repoId 与 40 位基准提交 baseCommit，禁止传入任意本地绝对路径或任意命令。',
    inputSchema: {
      type: 'object',
      required: ['requestId', 'nodeId', 'repoId', 'baseCommit', 'objective'],
      properties: {
        requestId: { type: 'string', minLength: 1, description: '派工请求编号，重试时必须复用原编号' },
        taskId: { type: 'string', description: '可选任务编号；若已存在活跃写入尝试将被拒绝' },
        parentTaskId: { type: 'string', description: '可选父任务编号（修订子任务关联）' },
        rootTaskId: { type: 'string', description: '可选根任务编号' },
        projectId: { type: 'string', description: '可选项目编号（须与当前身份一致）' },
        nodeId: { type: 'string', description: '目标执行节点 ID' },
        repoId: { type: 'string', description: '逻辑仓库标识（禁止绝对路径或 ..）' },
        baseCommit: { type: 'string', description: '40 位十六进制基准提交哈希' },
        objective: { type: 'string', description: '任务目标说明' },
        offlinePolicy: {
          type: 'string',
          enum: ['reject', 'queue'],
          description: '目标节点离线策略：reject（默认拒绝）或 queue（入队等待上线领取）',
        },
        contractVersion: { type: 'string', description: '契约版本标识，默认 v1' },
        branch: { type: 'string', description: '目标工作分支名' },
        vendor: { type: 'string', description: '可选执行器类型' },
        model: { type: 'string', description: '可选模型标识' },
        testBundleId: { type: 'string', description: '可选第二轮测试契约 Git bundle ID' },
        decisionId: { type: 'string', description: '可选关联的已决事项 ID' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'fleet_get_task',
    description: '查询指定任务的状态、尝试记录、消息与待处理人工决定（只读）。',
    inputSchema: {
      type: 'object',
      required: ['taskId'],
      properties: {
        taskId: { type: 'string', description: '任务 ID' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'fleet_send_message',
    description: '向指定任务发送带 messageId 去重与契约版本的协作消息。',
    inputSchema: {
      type: 'object',
      required: ['messageId', 'taskId', 'to', 'content'],
      properties: {
        requestId: { type: 'string', description: '可选幂等请求编号' },
        messageId: { type: 'string', description: '全局唯一消息 ID，用于去重' },
        taskId: { type: 'string', description: '关联任务 ID' },
        to: { type: 'string', description: '目标接收方标识' },
        replyTo: { type: 'string', description: '可选回复目标消息 ID' },
        contractVersion: { type: 'string', description: '契约版本，默认 v1' },
        commitRef: { type: 'string', description: '可选 40 位十六进制提交引用' },
        kind: { type: 'string', description: '消息类别，默认 note' },
        content: { type: 'string', description: '消息正文' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'fleet_get_result',
    description: '查询指定任务的交付结果、测试摘要、退出码与人工审批状态（只读）。',
    inputSchema: {
      type: 'object',
      required: ['taskId'],
      properties: {
        taskId: { type: 'string', description: '任务 ID' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'fleet_request_human_decision',
    description: '记录阻塞原因与候选选项并请求人工决定；任务将进入 waiting_human，绝不代人自动决定。',
    inputSchema: {
      type: 'object',
      required: ['taskId', 'reason', 'options'],
      properties: {
        requestId: { type: 'string', description: '可选幂等请求编号' },
        decisionId: { type: 'string', description: '可选决定记录 ID' },
        taskId: { type: 'string', description: '关联任务 ID' },
        reason: { type: 'string', description: '阻塞原因说明' },
        options: {
          type: 'array',
          minItems: 2,
          items: { type: 'string' },
          description: '至少 2 个候选方案',
        },
      },
      additionalProperties: false,
    },
  },
];

let detectedFraming = 'jsonl';

function logDiag(message) {
  process.stderr.write(`[agent-fleet-mcp] ${message}\n`);
}

function sendFrame(payload, framing = detectedFraming) {
  const json = JSON.stringify(payload);
  if (framing === 'content-length') {
    const byteLen = Buffer.byteLength(json, 'utf8');
    process.stdout.write(`Content-Length: ${byteLen}\r\n\r\n${json}`);
  } else {
    process.stdout.write(`${json}\n`);
  }
}

function sendResult(id, result) {
  sendFrame({ jsonrpc: '2.0', id, result });
}

function sendRpcError(id, code, message, data = undefined) {
  sendFrame({
    jsonrpc: '2.0',
    id,
    error: {
      code,
      message,
      ...(data !== undefined ? { data } : {}),
    },
  });
}

function toolErrorResult(detail) {
  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: JSON.stringify(detail),
      },
    ],
  };
}

function toolOkResult(payload) {
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(payload),
      },
    ],
  };
}

async function callCoordinator(method, apiPath, body = undefined) {
  const baseUrl = (process.env.FLEET_COORDINATOR_URL ?? '').trim().replace(/\/+$/, '');
  const actorToken = (process.env.FLEET_ACTOR_TOKEN ?? '').trim();

  if (!baseUrl) {
    return {
      ok: false,
      error: {
        code: 'ERR_MISSING_COORDINATOR_URL',
        message: '未配置环境变量 FLEET_COORDINATOR_URL',
      },
    };
  }
  if (!actorToken) {
    return {
      ok: false,
      error: {
        code: 'ERR_MISSING_ACTOR_TOKEN',
        message: '未配置环境变量 FLEET_ACTOR_TOKEN',
      },
    };
  }

  const targetUrl = `${baseUrl}${apiPath}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), HTTP_TIMEOUT_MS);

  try {
    const response = await fetch(targetUrl, {
      method,
      headers: {
        Authorization: `Bearer ${actorToken}`,
        Accept: 'application/json',
        ...(body !== undefined ? { 'Content-Type': 'application/json; charset=utf-8' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });

    const rawText = await response.text();
    let parsed = null;
    try {
      parsed = rawText ? JSON.parse(rawText) : {};
    } catch {
      parsed = { rawText };
    }

    if (!response.ok) {
      return {
        ok: false,
        status: response.status,
        error: parsed?.error ?? {
          code: `ERR_HTTP_${response.status}`,
          message: `协调器返回 HTTP ${response.status}`,
          body: parsed,
        },
      };
    }

    return { ok: true, status: response.status, data: parsed };
  } catch (err) {
    const isAbort = err && (err.name === 'AbortError' || err.code === 'ABORT_ERR');
    return {
      ok: false,
      error: {
        code: isAbort ? 'ERR_COORDINATOR_TIMEOUT' : 'ERR_COORDINATOR_UNREACHABLE',
        message: isAbort
          ? `连接协调器超时 (${HTTP_TIMEOUT_MS}ms): ${baseUrl}`
          : `协调器不可达 (${baseUrl}): ${err.message}`,
      },
    };
  } finally {
    clearTimeout(timer);
  }
}

async function handleToolCall(name, args) {
  const safeArgs = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  let res;

  switch (name) {
    case 'fleet_list_nodes':
      res = await callCoordinator('GET', '/v1/nodes');
      break;
    case 'fleet_delegate':
      res = await callCoordinator('POST', '/v1/delegate', safeArgs);
      break;
    case 'fleet_get_task': {
      if (typeof safeArgs.taskId !== 'string' || safeArgs.taskId.trim() === '') {
        return toolErrorResult({
          code: 'ERR_INVALID_PARAMS',
          message: 'fleet_get_task 需要非空字符串 taskId',
        });
      }
      res = await callCoordinator('GET', `/v1/tasks/${encodeURIComponent(safeArgs.taskId)}`);
      break;
    }
    case 'fleet_send_message':
      res = await callCoordinator('POST', '/v1/messages', safeArgs);
      break;
    case 'fleet_get_result': {
      if (typeof safeArgs.taskId !== 'string' || safeArgs.taskId.trim() === '') {
        return toolErrorResult({
          code: 'ERR_INVALID_PARAMS',
          message: 'fleet_get_result 需要非空字符串 taskId',
        });
      }
      res = await callCoordinator('GET', `/v1/tasks/${encodeURIComponent(safeArgs.taskId)}/result`);
      break;
    }
    case 'fleet_request_human_decision':
      res = await callCoordinator('POST', '/v1/human-decisions', safeArgs);
      break;
    default:
      return toolErrorResult({
        code: 'ERR_UNKNOWN_TOOL',
        message: `未知 MCP 工具: ${String(name)}`,
      });
  }

  if (!res.ok) {
    return toolErrorResult({
      tool: name,
      ...(res.status !== undefined ? { status: res.status } : {}),
      error: res.error,
    });
  }
  return toolOkResult(res.data);
}

async function handleMessage(msg, framing) {
  detectedFraming = framing;
  if (!msg || typeof msg !== 'object') {
    return;
  }

  const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined;
  const { id, method, params } = msg;

  // 通知消息（无 id）
  if (!hasId) {
    if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
      return;
    }
    logDiag(`忽略未知通知: ${String(method)}`);
    return;
  }

  if (msg.jsonrpc !== '2.0' || typeof method !== 'string') {
    sendRpcError(id, -32600, 'Invalid Request');
    return;
  }

  try {
    switch (method) {
      case 'initialize': {
        const requestedVersion =
          params && typeof params.protocolVersion === 'string' && params.protocolVersion.trim() !== ''
            ? params.protocolVersion
            : DEFAULT_PROTOCOL_VERSION;
        sendResult(id, {
          protocolVersion: requestedVersion,
          capabilities: {
            tools: {},
          },
          serverInfo: SERVER_INFO,
        });
        return;
      }
      case 'ping': {
        sendResult(id, {});
        return;
      }
      case 'tools/list': {
        sendResult(id, { tools: TOOLS });
        return;
      }
      case 'tools/call': {
        if (!params || typeof params.name !== 'string') {
          sendRpcError(id, -32602, 'Invalid params: tools/call requires name');
          return;
        }
        const toolResult = await handleToolCall(params.name, params.arguments);
        sendResult(id, toolResult);
        return;
      }
      default: {
        sendRpcError(id, -32601, `Method not found: ${method}`);
        return;
      }
    }
  } catch (err) {
    logDiag(`处理方法 ${method} 异常: ${err.message}`);
    sendRpcError(id, -32603, err.message);
  }
}

let buffer = Buffer.alloc(0);
let chain = Promise.resolve();

function enqueueMessage(rawText, framing) {
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    logDiag(`JSON 解析失败: ${err.message}`);
    sendRpcError(null, -32700, `Parse error: ${err.message}`);
    return;
  }
  chain = chain
    .then(() => handleMessage(parsed, framing))
    .catch((err) => {
      logDiag(`消息处理链异常: ${err.message}`);
    });
}

function drainBuffer() {
  while (buffer.length > 0) {
    // 跳过前导空白行
    let preview = buffer.toString('utf8', 0, Math.min(buffer.length, 64));
    const trimmedLeading = preview.replace(/^\r?\n/, '');
    if (trimmedLeading.length < preview.length) {
      const drop = preview.length - trimmedLeading.length;
      buffer = buffer.subarray(drop);
      continue;
    }

    if (/^content-length\s*:/i.test(preview)) {
      const headerEndCrlf = buffer.indexOf('\r\n\r\n');
      const headerEndLf = buffer.indexOf('\n\n');
      let headerEnd = -1;
      let sepLen = 0;
      if (headerEndCrlf !== -1 && (headerEndLf === -1 || headerEndCrlf < headerEndLf)) {
        headerEnd = headerEndCrlf;
        sepLen = 4;
      } else if (headerEndLf !== -1) {
        headerEnd = headerEndLf;
        sepLen = 2;
      }
      if (headerEnd === -1) return;

      const headerText = buffer.subarray(0, headerEnd).toString('ascii');
      const match = headerText.match(/content-length\s*:\s*(\d+)/i);
      if (!match) {
        logDiag('缺少合法 Content-Length 头，丢弃该段');
        buffer = buffer.subarray(headerEnd + sepLen);
        continue;
      }
      const contentLength = Number.parseInt(match[1], 10);
      const totalNeeded = headerEnd + sepLen + contentLength;
      if (buffer.length < totalNeeded) return;

      const body = buffer.subarray(headerEnd + sepLen, totalNeeded).toString('utf8');
      buffer = buffer.subarray(totalNeeded);
      enqueueMessage(body, 'content-length');
      continue;
    }

    // 换行分隔 JSONL
    const newlineIdx = buffer.indexOf('\n');
    if (newlineIdx === -1) return;

    const line = buffer.subarray(0, newlineIdx).toString('utf8').replace(/\r$/, '').trim();
    buffer = buffer.subarray(newlineIdx + 1);
    if (!line) continue;
    enqueueMessage(line, 'jsonl');
  }
}

process.stdin.on('data', (chunk) => {
  const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
  buffer = Buffer.concat([buffer, buf]);
  drainBuffer();
});

process.stdin.on('end', () => {
  // 若最后一行无换行符也尝试处理
  const rest = buffer.toString('utf8').trim();
  if (rest && !/^content-length\s*:/i.test(rest)) {
    buffer = Buffer.alloc(0);
    enqueueMessage(rest, 'jsonl');
  }
  chain.finally(() => {
    process.exit(0);
  });
});

process.on('SIGTERM', () => {
  process.exit(0);
});

process.on('SIGINT', () => {
  process.exit(0);
});
