import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  assertValidTransition,
  ATTEMPT_PHASES,
  buildIdempotencyKey,
  computeParamsDigest,
  createEvent,
  DELEGATE_ACTIONS,
  FORBIDDEN_AGENT_ACTIONS,
  FORBIDDEN_DECISION_FIELDS,
  FORBIDDEN_DELEGATE_FIELDS,
  isActiveWriterState,
  isForbiddenAgentAction,
  isSafeRelativeRepoId,
  isValidActorType,
  isValidAttemptPhase,
  isValidBundleKind,
  isValidCommitSha,
  isValidOfflinePolicy,
  isValidSha256,
  isValidTaskState,
  isValidTransition,
  RECONCILE_ON_RESTART_STATES,
  TERMINAL_STATES,
  validateDecisionPolicy,
  WORKER_ACTIONS,
} from './protocol.mjs';

const MAX_BODY_BYTES = 1024 * 1024;
const DEFAULT_MAX_BUNDLE_BYTES = 10 * 1024 * 1024;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const WORKER_ACTION_SET = new Set(WORKER_ACTIONS);
const ALLOWED_DECISION_MODES = new Set(['ai_simulator', 'script_replay']);

function createHttpError(statusCode, code, message, details = undefined) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  if (details !== undefined) {
    err.details = details;
  }
  return err;
}

function sendJson(res, statusCode, payload) {
  const text = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text, 'utf8'),
    'Cache-Control': 'no-store',
  });
  res.end(text);
}

function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(createHttpError(413, 'ERR_PAYLOAD_TOO_LARGE', '请求体超出限制'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      const raw = Buffer.concat(chunks).toString('utf8');
      if (raw.trim() === '') {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(createHttpError(400, 'ERR_INVALID_JSON', '请求体必须是 JSON 对象'));
          return;
        }
        resolve(parsed);
      } catch (err) {
        reject(createHttpError(400, 'ERR_INVALID_JSON', `JSON 解析失败: ${err.message}`));
      }
    });
    req.on('error', (err) => {
      reject(createHttpError(400, 'ERR_BODY_READ_FAILED', err.message));
    });
  });
}

function atomicWriteJson(filePath, data) {
  const resolved = path.resolve(filePath);
  const dir = path.dirname(resolved);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${resolved}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  const payload = `${JSON.stringify(data, null, 2)}\n`;
  fs.writeFileSync(tmpPath, payload, 'utf8');
  fs.renameSync(tmpPath, resolved);
}

function atomicWriteBuffer(filePath, buffer) {
  const resolved = path.resolve(filePath);
  const dir = path.dirname(resolved);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${resolved}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, buffer);
  fs.renameSync(tmpPath, resolved);
}

function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function createEmptyState() {
  return {
    version: 2,
    nextSeq: 1,
    nodes: {},
    tasks: {},
    attempts: {},
    messages: {},
    humanDecisions: {},
    bundles: {},
    idempotency: {},
    revokedActorIds: [],
    revokedTokenIds: [],
    revokedTokenHashes: [],
    events: [],
    reconciledCount: 0,
  };
}

function loadState(stateFile) {
  if (!stateFile) return createEmptyState();
  const resolved = path.resolve(stateFile);
  if (!fs.existsSync(resolved)) {
    return createEmptyState();
  }
  const raw = fs.readFileSync(resolved, 'utf8');
  const parsed = JSON.parse(raw);
  const base = createEmptyState();
  return {
    ...base,
    ...parsed,
    nodes: parsed.nodes && typeof parsed.nodes === 'object' ? parsed.nodes : {},
    tasks: parsed.tasks && typeof parsed.tasks === 'object' ? parsed.tasks : {},
    attempts: parsed.attempts && typeof parsed.attempts === 'object' ? parsed.attempts : {},
    messages: parsed.messages && typeof parsed.messages === 'object' ? parsed.messages : {},
    humanDecisions:
      parsed.humanDecisions && typeof parsed.humanDecisions === 'object' ? parsed.humanDecisions : {},
    bundles: parsed.bundles && typeof parsed.bundles === 'object' ? parsed.bundles : {},
    idempotency:
      parsed.idempotency && typeof parsed.idempotency === 'object' ? parsed.idempotency : {},
    revokedActorIds: Array.isArray(parsed.revokedActorIds) ? parsed.revokedActorIds : [],
    revokedTokenIds: Array.isArray(parsed.revokedTokenIds) ? parsed.revokedTokenIds : [],
    revokedTokenHashes: Array.isArray(parsed.revokedTokenHashes) ? parsed.revokedTokenHashes : [],
    events: Array.isArray(parsed.events) ? parsed.events : [],
    nextSeq: Number.isInteger(parsed.nextSeq) && parsed.nextSeq >= 1 ? parsed.nextSeq : 1,
    reconciledCount:
      Number.isInteger(parsed.reconciledCount) && parsed.reconciledCount >= 0
        ? parsed.reconciledCount
        : 0,
  };
}

function normalizeTokenRecord(record) {
  if (!record || typeof record !== 'object') {
    throw new TypeError('token 配置必须是对象');
  }
  const { token, actorId, projectId, allowedActions, allowedNodes, actorType, tokenId, workerId, revoked } = record;
  if (typeof token !== 'string' || token.trim() === '') {
    throw new TypeError('token 必须是非空字符串');
  }
  if (typeof actorId !== 'string' || actorId.trim() === '') {
    throw new TypeError('token.actorId 必须是非空字符串');
  }
  if (typeof projectId !== 'string' || projectId.trim() === '') {
    throw new TypeError('token.projectId 必须是非空字符串');
  }
  const actions = Array.isArray(allowedActions) ? [...allowedActions] : [];
  for (const act of actions) {
    if (isForbiddenAgentAction(act)) {
      throw new Error(`禁止向 Agent token 授予特权动作: ${act}`);
    }
  }
  let resolvedActorType = actorType;
  if (resolvedActorType === undefined || resolvedActorType === null || resolvedActorType === '') {
    const hasOnlyWorkerOrBundle =
      actions.length > 0 && actions.every((act) => WORKER_ACTION_SET.has(act));
    resolvedActorType = hasOnlyWorkerOrBundle ? 'worker' : 'agent';
  }
  if (!isValidActorType(resolvedActorType)) {
    throw new TypeError(`非法的 token.actorType: ${String(resolvedActorType)}`);
  }
  const nodes = allowedNodes === undefined ? ['*'] : [...allowedNodes];
  const tokenHash = crypto.createHash('sha256').update(token, 'utf8').digest('hex');
  return {
    token,
    tokenHash,
    tokenId: typeof tokenId === 'string' && tokenId.trim() ? tokenId.trim() : `tok-${tokenHash.slice(0, 12)}`,
    actorId,
    actorType: resolvedActorType,
    workerId: typeof workerId === 'string' && workerId.trim() ? workerId.trim() : null,
    projectId,
    allowedActions: actions,
    allowedNodes: nodes,
    revoked: Boolean(revoked),
  };
}

function tokenEquals(a, b) {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function isNodeAllowed(tokenRecord, nodeId) {
  if (!Array.isArray(tokenRecord.allowedNodes)) return false;
  if (tokenRecord.allowedNodes.includes('*')) return true;
  return tokenRecord.allowedNodes.includes(nodeId);
}

function buildPublicNodeView(node) {
  return {
    nodeId: node.nodeId,
    label: node.label ?? node.nodeId,
    platform: node.platform ?? 'unknown',
    status: node.status ?? 'online',
    workerId: node.workerId ?? null,
    version: node.version ?? null,
    lastHeartbeatAt: node.lastHeartbeatAt ?? null,
    capabilities: Array.isArray(node.capabilities) ? node.capabilities : [],
    projects: Array.isArray(node.projects) ? node.projects : [],
    updatedAt: node.updatedAt,
  };
}

export async function startCoordinator({
  stateFile,
  port = 0,
  host = '127.0.0.1',
  allowNonLoopback = false,
  nodes = [],
  tokens = [],
  simulateDecisions = false,
  enableSimulatedHuman = false,
  bundleDir,
  maxBundleBytes = DEFAULT_MAX_BUNDLE_BYTES,
  onShutdownRequested = null,
} = {}) {
  if (!LOOPBACK_HOSTS.has(host)) {
    if (!allowNonLoopback) {
      throw new Error(`协调器实验服务默认仅允许绑定本机回环地址，拒绝绑定: ${host}（如需私网/SSH 隧道绑定请显式传入 allowNonLoopback: true）`);
    }
    process.stderr.write(
      `[WARNING] 协调器已绑定非回环地址 ${host}：请确保使用 SSH 隧道/TLS 私网传输并配置高强度随机 token，严禁明文暴露到公网。\n`,
    );
  }

  const instanceId = crypto.randomBytes(8).toString('hex');
  const effectiveEnableSimulatedHuman = Boolean(enableSimulatedHuman || simulateDecisions);
  const resolvedBundleDir = bundleDir
    ? path.resolve(bundleDir)
    : stateFile
      ? path.join(path.dirname(path.resolve(stateFile)), 'bundles')
      : null;
  if (resolvedBundleDir) {
    fs.mkdirSync(resolvedBundleDir, { recursive: true });
  }
  const memoryBundles = new Map();

  const startedAt = Date.now();
  const state = loadState(stateFile);
  const tokenStore = [];
  const dispatchDurationsMs = [];
  let reconciledOnRestart = 0;

  function persist() {
    if (stateFile) {
      atomicWriteJson(stateFile, state);
    }
  }

  function appendEvent({ taskId = null, attemptId = null, vendor = 'coordinator', type, payload = {}, raw = null }) {
    const seq = state.nextSeq;
    state.nextSeq += 1;
    const evt = createEvent({ seq, taskId, attemptId, vendor, type, payload, raw });
    state.events.push(evt);
    return evt;
  }

  function registerNode(node) {
    if (!node || typeof node !== 'object' || typeof node.nodeId !== 'string' || node.nodeId.trim() === '') {
      throw new TypeError('node.nodeId 必须是非空字符串');
    }
    const existing = state.nodes[node.nodeId] ?? {};
    const record = {
      ...existing,
      ...node,
      status: node.status ?? existing.status ?? 'online',
      capabilities: Array.isArray(node.capabilities)
        ? [...node.capabilities]
        : Array.isArray(existing.capabilities)
          ? [...existing.capabilities]
          : [],
      projects: Array.isArray(node.projects)
        ? [...node.projects]
        : Array.isArray(existing.projects)
          ? [...existing.projects]
          : [],
      updatedAt: new Date().toISOString(),
    };
    state.nodes[node.nodeId] = record;
    persist();
    return buildPublicNodeView(record);
  }

  function registerToken(record) {
    const normalized = normalizeTokenRecord(record);
    const idx = tokenStore.findIndex((item) => tokenEquals(item.token, normalized.token));
    if (idx >= 0) {
      tokenStore[idx] = normalized;
    } else {
      tokenStore.push(normalized);
    }
    return {
      tokenId: normalized.tokenId,
      actorId: normalized.actorId,
      actorType: normalized.actorType,
      workerId: normalized.workerId,
      projectId: normalized.projectId,
      allowedActions: [...normalized.allowedActions],
      allowedNodes: [...normalized.allowedNodes],
    };
  }

  function isTokenRevoked(record) {
    if (record.revoked) return true;
    if (state.revokedTokenIds.includes(record.tokenId)) return true;
    if (state.revokedTokenHashes.includes(record.tokenHash)) return true;
    if (state.revokedActorIds.includes(record.actorId)) return true;
    return false;
  }

  function authenticate(req) {
    const header = req.headers.authorization;
    if (typeof header !== 'string' || !header.startsWith('Bearer ')) {
      throw createHttpError(401, 'ERR_UNAUTHORIZED', '缺少或非法的 Authorization Bearer 凭据');
    }
    const candidate = header.slice('Bearer '.length).trim();
    if (!candidate) {
      throw createHttpError(401, 'ERR_UNAUTHORIZED', 'Bearer 凭据为空');
    }
    for (const record of tokenStore) {
      if (tokenEquals(record.token, candidate)) {
        if (isTokenRevoked(record)) {
          throw createHttpError(403, 'ERR_TOKEN_REVOKED', `凭据已被撤销: ${record.actorId}`);
        }
        return record;
      }
    }
    throw createHttpError(401, 'ERR_UNAUTHORIZED', '无效的访问凭据');
  }

  function authorizeAction(tokenRecord, action) {
    if (isForbiddenAgentAction(action)) {
      throw createHttpError(
        403,
        'ERR_AGENT_APPROVAL_FORBIDDEN',
        `Agent 永不可执行特权动作: ${action}`,
        { action, forbiddenActions: FORBIDDEN_AGENT_ACTIONS },
      );
    }
    if (!tokenRecord.allowedActions.includes(action)) {
      throw createHttpError(
        403,
        'ERR_FORBIDDEN_ACTION',
        `当前身份 (${tokenRecord.actorId}) 无权执行动作: ${action}`,
        { actorId: tokenRecord.actorId, action, allowedActions: tokenRecord.allowedActions },
      );
    }
  }

  function authorizeWorkerAction(tokenRecord, action) {
    if (tokenRecord.actorType === 'agent' || tokenRecord.actorType === 'ai_simulator') {
      throw createHttpError(
        403,
        'ERR_FORBIDDEN_ACTOR',
        `普通 Agent 或模拟人工身份不可调用 Worker 执行接口: ${tokenRecord.actorId}`,
        { actorId: tokenRecord.actorId, actorType: tokenRecord.actorType, action },
      );
    }
    authorizeAction(tokenRecord, action);
  }

  function bumpVersion(task, attempt = null) {
    const next = (Number.isInteger(task.version) ? task.version : 1) + 1;
    task.version = next;
    if (attempt) {
      attempt.version = next;
    }
    return next;
  }

  function readBundleBytes(bundleRecord) {
    if (resolvedBundleDir && bundleRecord.fileName) {
      const fullPath = path.join(resolvedBundleDir, bundleRecord.fileName);
      if (!fs.existsSync(fullPath)) {
        throw createHttpError(404, 'ERR_BUNDLE_NOT_FOUND', `bundle 文件不存在: ${bundleRecord.bundleId}`);
      }
      return fs.readFileSync(fullPath);
    }
    const mem = memoryBundles.get(bundleRecord.bundleId);
    if (!mem) {
      throw createHttpError(404, 'ERR_BUNDLE_NOT_FOUND', `bundle 内容不存在: ${bundleRecord.bundleId}`);
    }
    return mem;
  }

  function checkIdempotency({ actorId, projectId, action, requestId, params }) {
    if (requestId === undefined || requestId === null || requestId === '') {
      return { key: null, digest: null, replay: null };
    }
    if (typeof requestId !== 'string' || !requestId.trim()) {
      throw createHttpError(400, 'ERR_INVALID_REQUEST_ID', 'requestId 必须是非空字符串');
    }
    const key = buildIdempotencyKey({ actorId, projectId, action, requestId });
    const digest = computeParamsDigest(params);
    const existing = state.idempotency[key];
    if (existing) {
      if (existing.digest !== digest) {
        throw createHttpError(
          409,
          'ERR_IDEMPOTENCY_CONFLICT',
          `幂等键冲突: requestId=${requestId} 参数摘要不一致`,
          { requestId, action },
        );
      }
      return {
        key,
        digest,
        replay: {
          statusCode: existing.statusCode,
          body: {
            ...existing.body,
            idempotentReplay: true,
          },
        },
      };
    }
    return { key, digest, replay: null };
  }

  function saveIdempotency(key, digest, statusCode, body) {
    if (!key) return;
    state.idempotency[key] = {
      digest,
      statusCode,
      body,
      savedAt: new Date().toISOString(),
    };
  }

  function getTaskOrThrow(taskId) {
    const task = state.tasks[taskId];
    if (!task) {
      throw createHttpError(404, 'ERR_TASK_NOT_FOUND', `任务不存在: ${taskId}`);
    }
    return task;
  }

  function requireAttempt(task, attemptId) {
    if (!attemptId || task.activeAttemptId !== attemptId) {
      throw createHttpError(409, 'ERR_STALE_ATTEMPT', '回报必须属于当前执行尝试');
    }
  }

  function assertAttemptWorkerOwnership(tokenRecord, attempt, body, { requireLease = true } = {}) {
    if (!attempt) return;
    if (tokenRecord.workerId && attempt.claimedByWorkerId && tokenRecord.workerId !== attempt.claimedByWorkerId) {
      throw createHttpError(
        403,
        'ERR_WORKER_MISMATCH',
        `认证 Worker (${tokenRecord.workerId}) 与当前尝试执行者 (${attempt.claimedByWorkerId}) 不一致`,
      );
    }
    if (attempt.claimedByActorId && attempt.claimedByActorId !== tokenRecord.actorId) {
      throw createHttpError(
        403,
        'ERR_WORKER_MISMATCH',
        `认证身份 (${tokenRecord.actorId}) 与当前尝试领取者 (${attempt.claimedByActorId}) 不一致`,
      );
    }
    if (attempt.claimedByWorkerId) {
      if (typeof body.workerId !== 'string' || !body.workerId.trim() || body.workerId.trim() !== attempt.claimedByWorkerId) {
        throw createHttpError(409, 'ERR_WORKER_MISMATCH', 'workerId 缺失或与当前尝试领取者不一致');
      }
      if (attempt.leaseToken) {
        if (requireLease) {
          if (typeof body.leaseToken !== 'string' || body.leaseToken !== attempt.leaseToken) {
            throw createHttpError(409, 'ERR_INVALID_LEASE', 'leaseToken 缺失或不匹配');
          }
        } else if (body.leaseToken !== undefined && body.leaseToken !== null && body.leaseToken !== attempt.leaseToken) {
          throw createHttpError(409, 'ERR_INVALID_LEASE', 'leaseToken 不匹配');
        }
      }
    }
  }

  function updateTaskExecution(taskId, patch = {}) {
    const task = getTaskOrThrow(taskId);
    requireAttempt(task, patch.attemptId);
    if (TERMINAL_STATES.includes(task.state)) {
      throw createHttpError(409, 'ERR_TASK_TERMINAL', '已结束的尝试不能再次写入');
    }
    if (task.cancelPending && patch.state !== 'needs_reconciliation' &&
        !(patch.state === 'cancelled' && patch.stopConfirmed === true)) {
      throw createHttpError(409, 'ERR_CANCEL_PENDING', '取消尚未确认，暂停执行回报并等待核对');
    }
    if (['running', 'completed'].includes(patch.state) && Object.values(state.humanDecisions)
      .some(d => d.attemptId === patch.attemptId && d.status === 'pending_human')) {
      throw createHttpError(409, 'ERR_DECISION_PENDING', '决定未登记，不能继续执行');
    }
    const now = new Date().toISOString();
    const attempt = task.activeAttemptId ? state.attempts[task.activeAttemptId] : null;

    if (patch.state !== undefined) {
      if (!isValidTaskState(patch.state)) {
        throw createHttpError(400, 'ERR_INVALID_STATE', `非法任务状态: ${String(patch.state)}`);
      }
      if (patch.state !== task.state) {
        assertValidTransition(task.state, patch.state);
        task.state = patch.state;
        if (attempt) {
          attempt.state = patch.state;
        }
      }
    }

    if (patch.phase !== undefined) {
      if (!isValidAttemptPhase(patch.phase)) {
        throw createHttpError(400, 'ERR_INVALID_PHASE', `非法尝试阶段: ${String(patch.phase)}`);
      }
      task.phase = patch.phase;
      if (attempt) attempt.phase = patch.phase;
    } else if (patch.state === 'completed') {
      task.phase = 'delivered';
      if (attempt) attempt.phase = 'delivered';
    } else if (patch.state === 'failed') {
      task.phase = 'failed';
      if (attempt) attempt.phase = 'failed';
    } else if (patch.state === 'cancelled') {
      task.phase = 'cancelled';
      if (attempt) attempt.phase = 'cancelled';
    } else if (patch.state === 'needs_reconciliation') {
      task.phase = 'needs_reconciliation';
      if (attempt) attempt.phase = 'needs_reconciliation';
    }

    if (patch.cancelPending !== undefined) {
      task.cancelPending = Boolean(patch.cancelPending);
      if (attempt) {
        attempt.cancelPending = Boolean(patch.cancelPending);
      }
    }
    if (patch.cancelReason !== undefined) {
      task.cancelReason = patch.cancelReason;
      if (attempt) {
        attempt.cancelReason = patch.cancelReason;
      }
    }
    if (patch.cancelRequestedAt !== undefined) {
      task.cancelRequestedAt = patch.cancelRequestedAt;
      if (attempt) {
        attempt.cancelRequestedAt = patch.cancelRequestedAt;
      }
    }
    if (patch.stopConfirmed !== undefined) {
      task.stopConfirmed = Boolean(patch.stopConfirmed);
      if (attempt) {
        attempt.stopConfirmed = Boolean(patch.stopConfirmed);
      }
    }
    if (patch.pid !== undefined) {
      task.pid = patch.pid;
      if (attempt) attempt.pid = patch.pid;
    }
    if (patch.error !== undefined) {
      task.error = patch.error;
      if (attempt) attempt.error = patch.error;
    }

    const resultPatch = {};
    for (const field of ['commitSha', 'testSummary', 'artifacts', 'exitCode', 'resourceUsage', 'summary', 'timedOut', 'bundleId', 'artifactDigest', 'markerMatched']) {
      if (patch[field] !== undefined) {
        resultPatch[field] = patch[field];
      }
    }
    if (Object.keys(resultPatch).length > 0) {
      task.result = {
        ...(task.result ?? {}),
        ...resultPatch,
        recordedAt: now,
      };
      if (attempt) {
        attempt.result = {
          ...(attempt.result ?? {}),
          ...resultPatch,
          recordedAt: now,
        };
      }
    }

    bumpVersion(task, attempt);
    task.updatedAt = now;
    if (attempt) {
      attempt.updatedAt = now;
    }

    const evt = appendEvent({
      taskId: task.taskId,
      attemptId: task.activeAttemptId ?? null,
      vendor: patch.vendor ?? task.vendor ?? 'coordinator',
      type: patch.eventType ?? 'task.execution_updated',
      payload: {
        state: task.state,
        stopConfirmed: task.stopConfirmed,
        cancelPending: task.cancelPending,
        ...resultPatch,
        ...(patch.error !== undefined ? { error: patch.error } : {}),
        ...(patch.eventPayload ?? {}),
      },
      raw: patch.raw ?? null,
    });

    persist();
    return { task: structuredClone(task), event: evt };
  }

  function resolveMockDecision(decisionId, attemptId, optionIndex) {
    const decision = state.humanDecisions[decisionId];
    if (!simulateDecisions || decision?.status !== 'pending_human' ||
        !Number.isInteger(optionIndex) || !Object.hasOwn(decision.options, optionIndex)) {
      throw createHttpError(409, 'ERR_INVALID_MOCK_DECISION', '无效的模拟决定');
    }
    const task = getTaskOrThrow(decision.taskId);
    requireAttempt(task, attemptId);
    if (task.state !== 'waiting_human' || decision.attemptId !== attemptId) {
      throw createHttpError(409, 'ERR_STALE_DECISION', '决定已失效');
    }
    decision.status = 'resolved_mock';
    decision.resolution = { optionIndex, simulatedHumanDecision: true };
    task.state = state.attempts[attemptId].state = 'running';
    task.updatedAt = state.attempts[attemptId].updatedAt = new Date().toISOString();
    appendEvent({ taskId: task.taskId, attemptId, type: 'human_decision.simulated',
      payload: { decisionId, ...decision.resolution } });
    persist();
  }

  function cancelTask(taskId, { attemptId, stopConfirmed = false, reason = 'requested_cancel', actorId = 'system' } = {}) {
    const task = getTaskOrThrow(taskId);
    requireAttempt(task, attemptId);
    if (task.state === 'cancelled') {
      return { task: structuredClone(task), alreadyCancelled: true };
    }
    if (stopConfirmed === true) {
      const updated = updateTaskExecution(taskId, {
        attemptId,
        state: 'cancelled',
        stopConfirmed: true,
        cancelPending: false,
        eventType: 'task.cancelled_confirmed',
        eventPayload: { actorId, reason, stopConfirmed: true },
      });
      return { ...updated, alreadyCancelled: false };
    }
    // 未确认子进程停止时禁止直接标为 cancelled，转入 needs_reconciliation 防止双写
    const updated = updateTaskExecution(taskId, {
      attemptId,
      state: 'needs_reconciliation',
      stopConfirmed: false,
      cancelPending: true,
      cancelReason: reason,
      cancelRequestedAt: new Date().toISOString(),
      eventType: 'task.cancel_unconfirmed',
      eventPayload: { actorId, reason, stopConfirmed: false },
    });
    return { ...updated, alreadyCancelled: false };
  }

  function getEventsSince(taskId = null, sinceSeq = 0) {
    const cursor = Number.isInteger(sinceSeq) && sinceSeq >= 0 ? sinceSeq : 0;
    return state.events.filter((evt) => {
      if (evt.seq <= cursor) return false;
      if (taskId && evt.taskId !== taskId) return false;
      return true;
    });
  }

  // 重启恢复对账：运行中或未确认停止的任务显式转为 needs_reconciliation，不盲重派
  let didRestartReconcile = false;
  for (const task of Object.values(state.tasks)) {
    const needsReconcile =
      RECONCILE_ON_RESTART_STATES.includes(task.state) ||
      (task.cancelPending === true && task.stopConfirmed !== true && task.state !== 'cancelled');
    if (needsReconcile) {
      const previousState = task.state;
      task.state = 'needs_reconciliation';
      task.phase = 'needs_reconciliation';
      task.updatedAt = new Date().toISOString();
      const attempt = task.activeAttemptId ? state.attempts[task.activeAttemptId] : null;
      if (attempt) {
        attempt.state = 'needs_reconciliation';
        attempt.phase = 'needs_reconciliation';
        attempt.updatedAt = task.updatedAt;
      }
      bumpVersion(task, attempt);
      appendEvent({
        taskId: task.taskId,
        attemptId: task.activeAttemptId ?? null,
        vendor: 'coordinator',
        type: 'coordinator.reconcile_on_restart',
        payload: {
          previousState,
          newState: 'needs_reconciliation',
          reason: 'coordinator_restarted_without_stop_confirmation',
        },
      });
      reconciledOnRestart += 1;
      state.reconciledCount += 1;
      didRestartReconcile = true;
    }
  }
  if (didRestartReconcile || (stateFile && !fs.existsSync(path.resolve(stateFile)))) {
    persist();
  }

  for (const node of nodes) {
    registerNode(node);
  }
  for (const token of tokens) {
    registerToken(token);
  }

  function recordDispatchDuration(ms) {
    dispatchDurationsMs.push(ms);
    if (dispatchDurationsMs.length > 1000) {
      dispatchDurationsMs.shift();
    }
  }

  function getMetrics() {
    const count = dispatchDurationsMs.length;
    const sum = dispatchDurationsMs.reduce((acc, v) => acc + v, 0);
    const max = count > 0 ? Math.max(...dispatchDurationsMs) : 0;
    return {
      uptimeMs: Date.now() - startedAt,
      memoryUsage: process.memoryUsage(),
      dispatchCount: count,
      avgDispatchMs: count > 0 ? Number((sum / count).toFixed(3)) : 0,
      maxDispatchMs: Number(max.toFixed(3)),
      idleModelCalls: null,
      reconciledOnRestart,
      totalReconciled: state.reconciledCount,
      counts: {
        nodes: Object.keys(state.nodes).length,
        tasks: Object.keys(state.tasks).length,
        attempts: Object.keys(state.attempts).length,
        messages: Object.keys(state.messages).length,
        humanDecisions: Object.keys(state.humanDecisions).length,
        bundles: Object.keys(state.bundles).length,
        events: state.events.length,
      },
      simulatedHumanEnabled: effectiveEnableSimulatedHuman,
    };
  }

  function getState() {
    return structuredClone(state);
  }

  async function handleRequest(req, res) {
    const t0 = performance.now();
    const urlObj = new URL(req.url ?? '/', `http://${host}`);
    const pathname = urlObj.pathname;
    const method = (req.method ?? 'GET').toUpperCase();

    try {
      // 健康检查
      if (method === 'GET' && pathname === '/health') {
        sendJson(res, 200, {
          ok: true,
          status: 'ready',
          host,
          port: actualPort,
          pid: process.pid,
          instanceId,
          stateFile: stateFile ? path.resolve(stateFile) : null,
          idleModelCalls: null,
          reconciledOnRestart,
          simulatedHumanEnabled: effectiveEnableSimulatedHuman,
          uptimeMs: Date.now() - startedAt,
        });
        return;
      }

      // 显式特权禁止动作路由（无论 token 是否存在均优先校验认证，再无条件拒绝）
      const actionMatch = pathname.match(/^\/v1\/actions\/([^/]+)$/);
      if (method === 'POST' && actionMatch) {
        const actionName = decodeURIComponent(actionMatch[1]);
        authenticate(req);
        if (isForbiddenAgentAction(actionName)) {
          throw createHttpError(
            403,
            'ERR_AGENT_APPROVAL_FORBIDDEN',
            `Agent 永不可执行特权动作: ${actionName}`,
            { action: actionName, forbiddenActions: FORBIDDEN_AGENT_ACTIONS },
          );
        }
        throw createHttpError(404, 'ERR_UNKNOWN_ACTION', `未知动作: ${actionName}`);
      }

      if (
        method === 'POST' &&
        (pathname === '/v1/approve_delivery' ||
          pathname === '/v1/approve_merge' ||
          pathname === '/v1/run_arbitrary_command')
      ) {
        const actionName = pathname.slice('/v1/'.length);
        authenticate(req);
        throw createHttpError(
          403,
          'ERR_AGENT_APPROVAL_FORBIDDEN',
          `Agent 永不可执行特权动作: ${actionName}`,
          { action: actionName, forbiddenActions: FORBIDDEN_AGENT_ACTIONS },
        );
      }

      const tokenRecord = authenticate(req);

      // GET /v1/nodes
      if (method === 'GET' && pathname === '/v1/nodes') {
        authorizeAction(tokenRecord, 'list_nodes');
        const visibleNodes = Object.values(state.nodes)
          .filter((node) => isNodeAllowed(tokenRecord, node.nodeId))
          .filter(
            (node) =>
              node.projects.length === 0 || node.projects.includes(tokenRecord.projectId),
          )
          .map(buildPublicNodeView);
        sendJson(res, 200, {
          projectId: tokenRecord.projectId,
          actorId: tokenRecord.actorId,
          nodes: visibleNodes,
        });
        return;
      }

      // POST /v1/delegate
      if (method === 'POST' && pathname === '/v1/delegate') {
        authorizeAction(tokenRecord, 'delegate');
        const body = await readJsonBody(req);

        // 若请求体夹带禁止动作
        if (body.action && isForbiddenAgentAction(body.action)) {
          throw createHttpError(
            403,
            'ERR_AGENT_APPROVAL_FORBIDDEN',
            `Agent 永不可执行特权动作: ${body.action}`,
          );
        }

        // 拒绝任意命令或绝对路径越权字段
        for (const field of FORBIDDEN_DELEGATE_FIELDS) {
          if (body[field] !== undefined && body[field] !== null && body[field] !== '') {
            throw createHttpError(
              400,
              'ERR_ARBITRARY_PATH_FORBIDDEN',
              `派工请求禁止传递任意命令或本地路径字段: ${field}`,
              { field },
            );
          }
        }

        const projectId = body.projectId ?? tokenRecord.projectId;
        if (projectId !== tokenRecord.projectId) {
          throw createHttpError(
            403,
            'ERR_PROJECT_MISMATCH',
            `projectId 不匹配: 凭据限定 ${tokenRecord.projectId}，请求为 ${projectId}`,
          );
        }

        const {
          requestId,
          taskId: requestedTaskId,
          nodeId,
          repoId,
          baseCommit,
          objective,
          prompt,
          contractVersion = 'v1',
          branch,
          vendor = null,
          model = null,
          offlinePolicy = 'reject',
          rootTaskId: requestedRootTaskId = null,
          parentTaskId = null,
          testBundleId = null,
          testCommit = null,
          decisionId = null,
          expectedFiles = null,
          timeoutMs = null,
          maxAttempts = null,
          allowedModels = null,
          mockFault = null,
        } = body;

        const normalizedVendor =
          vendor === undefined || vendor === null || String(vendor).trim() === ''
            ? null
            : String(vendor).trim();

        if (!isValidOfflinePolicy(offlinePolicy)) {
          throw createHttpError(
            400,
            'ERR_INVALID_OFFLINE_POLICY',
            `offlinePolicy 必须是 reject 或 queue，收到: ${String(offlinePolicy)}`,
          );
        }

        if (parentTaskId !== null && parentTaskId !== undefined && parentTaskId !== '') {
          const parentTask = state.tasks[parentTaskId];
          if (parentTask && parentTask.projectId !== projectId) {
            throw createHttpError(403, 'ERR_PROJECT_MISMATCH', `parentTaskId 不属于项目 ${projectId}`);
          }
        }

        if (testCommit !== null && testCommit !== undefined && testCommit !== '' && !isValidCommitSha(testCommit)) {
          throw createHttpError(400, 'ERR_INVALID_TEST_COMMIT', `testCommit 必须是 40 位十六进制提交哈希: ${String(testCommit)}`);
        }

        let linkedTestBundle = null;
        if (testBundleId !== null && testBundleId !== undefined && testBundleId !== '') {
          const testBundle = state.bundles[testBundleId];
          if (!testBundle) {
            throw createHttpError(404, 'ERR_BUNDLE_NOT_FOUND', `testBundleId 不存在: ${testBundleId}`);
          }
          if (testBundle.projectId !== projectId) {
            throw createHttpError(403, 'ERR_PROJECT_MISMATCH', `testBundleId 不属于项目 ${projectId}`);
          }
          if (testBundle.kind !== 'test') {
            throw createHttpError(400, 'ERR_INVALID_TEST_BUNDLE', `testBundleId (${testBundleId}) 的 kind 必须是 test，实际为 ${testBundle.kind}`);
          }
          if (testCommit && testBundle.commitSha.toLowerCase() !== testCommit.toLowerCase()) {
            throw createHttpError(
              409,
              'ERR_TEST_COMMIT_MISMATCH',
              `testCommit (${testCommit}) 与 testBundle (${testBundle.commitSha}) 不一致`,
            );
          }
          if (testBundle.baseCommit && isValidCommitSha(baseCommit) && testBundle.baseCommit.toLowerCase() !== baseCommit.toLowerCase()) {
            throw createHttpError(
              409,
              'ERR_BASE_COMMIT_MISMATCH',
              `testBundle 基准提交 (${testBundle.baseCommit}) 与任务 baseCommit (${baseCommit}) 不一致`,
            );
          }
          linkedTestBundle = testBundle;
        }

        if (decisionId !== null && decisionId !== undefined && decisionId !== '') {
          const decRec = state.humanDecisions[decisionId];
          if (!decRec) {
            throw createHttpError(404, 'ERR_DECISION_NOT_FOUND', `decisionId 不存在: ${decisionId}`);
          }
          if (decRec.projectId !== projectId) {
            throw createHttpError(403, 'ERR_PROJECT_MISMATCH', `decisionId 不属于项目 ${projectId}`);
          }
          if (!['resolved_simulated', 'resolved', 'resolved_mock'].includes(decRec.status)) {
            throw createHttpError(409, 'ERR_DECISION_NOT_RESOLVED', `decisionId ${decisionId} 尚未决定 (${decRec.status})`);
          }
        }

        const taskObjective = objective ?? prompt;
        const normalizedParams = {
          taskId: requestedTaskId ?? null,
          projectId,
          nodeId,
          repoId,
          baseCommit,
          objective: taskObjective,
          contractVersion,
          branch: branch ?? null,
          vendor: normalizedVendor,
          model,
          ...(offlinePolicy !== 'reject' ? { offlinePolicy } : {}),
          ...(requestedRootTaskId ? { rootTaskId: requestedRootTaskId } : {}),
          ...(parentTaskId ? { parentTaskId } : {}),
          ...(testBundleId ? { testBundleId } : {}),
          ...(testCommit ? { testCommit: testCommit.toLowerCase() } : {}),
          ...(decisionId ? { decisionId } : {}),
          ...(expectedFiles ? { expectedFiles } : {}),
          ...(timeoutMs !== null ? { timeoutMs } : {}),
          ...(maxAttempts !== null ? { maxAttempts } : {}),
          ...(allowedModels ? { allowedModels } : {}),
          ...(mockFault ? { mockFault } : {}),
        };

        if (typeof nodeId !== 'string' || nodeId.trim() === '') {
          throw createHttpError(400, 'ERR_INVALID_NODE', 'nodeId 必须是非空字符串');
        }
        const node = state.nodes[nodeId];
        if (!node) {
          throw createHttpError(404, 'ERR_NODE_NOT_FOUND', `目标节点不存在: ${nodeId}`);
        }
        if (!isNodeAllowed(tokenRecord, nodeId)) {
          throw createHttpError(403, 'ERR_NODE_FORBIDDEN', `当前凭据无权向节点派工: ${nodeId}`);
        }
        if (node.status !== 'online' && offlinePolicy !== 'queue') {
          throw createHttpError(409, 'ERR_NODE_OFFLINE', `目标节点当前不在线: ${nodeId} (${node.status})`);
        }
        if (node.projects.length > 0 && !node.projects.includes(projectId)) {
          throw createHttpError(403, 'ERR_NODE_PROJECT_MISMATCH', `节点 ${nodeId} 未开放项目 ${projectId}`);
        }

        if (!isSafeRelativeRepoId(repoId)) {
          throw createHttpError(
            400,
            'ERR_INVALID_REPO_ID',
            `repoId 必须是非空逻辑项目标识，禁止绝对路径或目录穿越: ${String(repoId)}`,
          );
        }

        if (!isValidCommitSha(baseCommit)) {
          throw createHttpError(
            400,
            'ERR_INVALID_BASE_COMMIT',
            `baseCommit 必须是 40 位十六进制提交哈希: ${String(baseCommit)}`,
          );
        }

        if (typeof taskObjective !== 'string' || taskObjective.trim() === '') {
          throw createHttpError(400, 'ERR_INVALID_OBJECTIVE', 'objective 或 prompt 必须是非空字符串');
        }

        if (!requestId) throw createHttpError(400, 'ERR_INVALID_REQUEST_ID', '派工必须提供 requestId');
        const idem = checkIdempotency({
          actorId: tokenRecord.actorId, projectId, action: 'delegate', requestId, params: normalizedParams,
        });
        if (idem.replay) {
          sendJson(res, idem.replay.statusCode, idem.replay.body);
          return;
        }

        const taskId =
          typeof requestedTaskId === 'string' && requestedTaskId.trim() !== ''
            ? requestedTaskId.trim()
            : `task-${crypto.randomBytes(6).toString('hex')}`;

        const existingTask = state.tasks[taskId];
        if (existingTask) {
          if (existingTask.projectId !== projectId) {
            throw createHttpError(403, 'ERR_PROJECT_MISMATCH', `任务 ${taskId} 不属于项目 ${projectId}`);
          }
          if (isActiveWriterState(existingTask.state) || existingTask.state === 'queued') {
            throw createHttpError(
              409,
              'ERR_ACTIVE_WRITER_EXISTS',
              `任务 ${taskId} 已存在活跃写入尝试或待对账/排队状态 (${existingTask.state})，禁止启动第二个写入者`,
              { taskId, state: existingTask.state, activeAttemptId: existingTask.activeAttemptId },
            );
          }
        }

        const now = new Date().toISOString();
        const attemptNumber = existingTask ? existingTask.attemptCount + 1 : 1;
        const attemptId = `${taskId}-a${attemptNumber}`;
        const initialTaskState = node.status === 'online' ? 'starting' : 'queued';
        const resolvedRootTaskId = requestedRootTaskId
          ? String(requestedRootTaskId).trim()
          : existingTask?.rootTaskId ??
            (parentTaskId && state.tasks[parentTaskId]?.rootTaskId
              ? state.tasks[parentTaskId].rootTaskId
              : taskId);
        const taskVersion = existingTask ? (existingTask.version ?? 1) + 1 : 1;
        const bundleRefs = testBundleId ? [testBundleId] : [];
        const operationId = `op-${crypto.randomBytes(8).toString('hex')}`;

        const resolvedTestCommit = testCommit
          ? testCommit.toLowerCase()
          : (linkedTestBundle?.commitSha ?? null);

        const taskRecord = {
          taskId,
          rootTaskId: resolvedRootTaskId,
          parentTaskId: parentTaskId || existingTask?.parentTaskId || null,
          projectId,
          nodeId,
          repoId,
          baseCommit: baseCommit.toLowerCase(),
          branch: branch ?? `codex/${taskId}`,
          objective: taskObjective,
          contractVersion,
          offlinePolicy,
          vendor: normalizedVendor,
          model,
          requestedBy: tokenRecord.actorId,
          requestId: requestId ?? null,
          state: initialTaskState,
          phase: 'accepted',
          version: taskVersion,
          operationId,
          workerId: null,
          claimedByWorkerId: null,
          claimedByActorId: null,
          claimedAt: null,
          leaseToken: null,
          testBundleId: testBundleId || null,
          testCommit: resolvedTestCommit,
          decisionId: decisionId || null,
          bundleRefs,
          expectedFiles: Array.isArray(expectedFiles) ? [...expectedFiles] : null,
          timeoutMs: Number.isInteger(timeoutMs) && timeoutMs > 0 ? timeoutMs : null,
          maxAttempts: Number.isInteger(maxAttempts) && maxAttempts > 0 ? maxAttempts : null,
          allowedModels: Array.isArray(allowedModels) ? [...allowedModels] : null,
          mockFault: typeof mockFault === 'string' && mockFault.trim() ? mockFault.trim() : null,
          activeAttemptId: attemptId,
          attemptCount: attemptNumber,
          cancelPending: false,
          cancelReason: null,
          cancelRequestedAt: null,
          stopConfirmed: false,
          pid: null,
          error: null,
          result: null,
          createdAt: existingTask?.createdAt ?? now,
          updatedAt: now,
        };
        const attemptRecord = {
          attemptId,
          taskId,
          rootTaskId: resolvedRootTaskId,
          parentTaskId: taskRecord.parentTaskId,
          number: attemptNumber,
          nodeId,
          repoId,
          baseCommit: baseCommit.toLowerCase(),
          branch: taskRecord.branch,
          contractVersion,
          vendor: normalizedVendor,
          model,
          state: initialTaskState,
          phase: 'accepted',
          version: taskVersion,
          operationId,
          workerId: null,
          claimedByWorkerId: null,
          claimedByActorId: null,
          claimedAt: null,
          leaseToken: null,
          testBundleId: taskRecord.testBundleId,
          testCommit: resolvedTestCommit,
          decisionId: taskRecord.decisionId,
          bundleRefs: [...bundleRefs],
          cancelPending: false,
          cancelReason: null,
          cancelRequestedAt: null,
          stopConfirmed: false,
          pid: null,
          sessionId: null,
          error: null,
          result: null,
          delivery: null,
          createdAt: now,
          updatedAt: now,
        };

        state.tasks[taskId] = taskRecord;
        state.attempts[attemptId] = attemptRecord;
        appendEvent({
          taskId,
          attemptId,
          vendor: normalizedVendor ?? 'coordinator',
          type: initialTaskState === 'queued' ? 'task.queued' : 'task.delegated',
          payload: {
            projectId,
            nodeId,
            repoId,
            baseCommit: taskRecord.baseCommit,
            requestedBy: tokenRecord.actorId,
            state: initialTaskState,
            phase: 'accepted',
            offlinePolicy,
            rootTaskId: resolvedRootTaskId,
            parentTaskId: taskRecord.parentTaskId,
            version: taskVersion,
          },
        });

        const responseBody = {
          task: structuredClone(taskRecord),
          attempt: structuredClone(attemptRecord),
          idempotentReplay: false,
        };
        saveIdempotency(idem.key, idem.digest, 201, responseBody);
        persist();
        sendJson(res, 201, responseBody);
        return;
      }

      // GET /v1/tasks/:taskId
      const taskMatch = pathname.match(/^\/v1\/tasks\/([^/]+)$/);
      if (method === 'GET' && taskMatch) {
        authorizeAction(tokenRecord, 'get_task');
        const taskId = decodeURIComponent(taskMatch[1]);
        const task = getTaskOrThrow(taskId);
        if (task.projectId !== tokenRecord.projectId) {
          throw createHttpError(403, 'ERR_PROJECT_MISMATCH', `无权访问其他项目任务: ${taskId}`);
        }
        const decisions = Object.values(state.humanDecisions).filter((d) => d.taskId === taskId);
        const messages = Object.values(state.messages).map((m) => m.record).filter((m) => m.taskId === taskId);
        const attempts = Object.values(state.attempts).filter((a) => a.taskId === taskId);
        sendJson(res, 200, {
          task: structuredClone(task),
          attempts,
          messages,
          humanDecisions: decisions,
        });
        return;
      }

      // GET /v1/tasks/:taskId/result
      const resultMatch = pathname.match(/^\/v1\/tasks\/([^/]+)\/result$/);
      if (method === 'GET' && resultMatch) {
        authorizeAction(tokenRecord, 'get_result');
        const taskId = decodeURIComponent(resultMatch[1]);
        const task = getTaskOrThrow(taskId);
        if (task.projectId !== tokenRecord.projectId) {
          throw createHttpError(403, 'ERR_PROJECT_MISMATCH', `无权访问其他项目结果: ${taskId}`);
        }
        sendJson(res, 200, {
          taskId: task.taskId,
          state: task.state,
          activeAttemptId: task.activeAttemptId,
          stopConfirmed: task.stopConfirmed,
          error: task.error,
          result: task.result,
          allowedActionsForAgent: [...DELEGATE_ACTIONS],
          approvalStatus: 'human_required',
        });
        return;
      }

      // GET /v1/tasks/:taskId/events?since=<seq>
      const eventsMatch = pathname.match(/^\/v1\/tasks\/([^/]+)\/events$/);
      if (method === 'GET' && eventsMatch) {
        authorizeAction(tokenRecord, 'get_task');
        const taskId = decodeURIComponent(eventsMatch[1]);
        const task = getTaskOrThrow(taskId);
        if (task.projectId !== tokenRecord.projectId) {
          throw createHttpError(403, 'ERR_PROJECT_MISMATCH', `无权访问其他项目事件: ${taskId}`);
        }
        const rawSince = urlObj.searchParams.get('since') ?? '0';
        const sinceSeq = Number.parseInt(rawSince, 10);
        if (!Number.isInteger(sinceSeq) || sinceSeq < 0) {
          throw createHttpError(400, 'ERR_INVALID_CURSOR', 'since 必须是非负整数');
        }
        const events = getEventsSince(taskId, sinceSeq);
        const nextCursor = events.length > 0 ? events[events.length - 1].seq : sinceSeq;
        sendJson(res, 200, { taskId, since: sinceSeq, nextCursor, events });
        return;
      }

      // POST /v1/tasks/:taskId/cancel
      const cancelMatch = pathname.match(/^\/v1\/tasks\/([^/]+)\/cancel$/);
      if (method === 'POST' && cancelMatch) {
        authorizeAction(tokenRecord, 'delegate');
        const taskId = decodeURIComponent(cancelMatch[1]);
        const task = getTaskOrThrow(taskId);
        if (task.projectId !== tokenRecord.projectId) {
          throw createHttpError(403, 'ERR_PROJECT_MISMATCH', `无权取消其他项目任务: ${taskId}`);
        }
        const body = await readJsonBody(req);
        if (body.stopConfirmed === true) {
          throw createHttpError(403, 'ERR_WORKER_CONFIRMATION_REQUIRED', '停止确认由执行器回报');
        }
        const normalizedParams = {
          taskId,
          attemptId: body.attemptId,
          reason: body.reason ?? 'requested_cancel',
        };
        const idem = checkIdempotency({
          actorId: tokenRecord.actorId,
          projectId: tokenRecord.projectId,
          action: 'cancel',
          requestId: body.requestId,
          params: normalizedParams,
        });
        if (idem.replay) {
          sendJson(res, idem.replay.statusCode, idem.replay.body);
          return;
        }
        const resCancel = cancelTask(taskId, {
          attemptId: body.attemptId,
          reason: body.reason ?? 'requested_cancel',
          actorId: tokenRecord.actorId,
        });
        const responseBody = {
          task: resCancel.task,
          alreadyCancelled: resCancel.alreadyCancelled,
          idempotentReplay: false,
        };
        saveIdempotency(idem.key, idem.digest, 200, responseBody);
        persist();
        sendJson(res, 200, responseBody);
        return;
      }

      // POST /v1/messages
      if (method === 'POST' && pathname === '/v1/messages') {
        authorizeAction(tokenRecord, 'send_message');
        const body = await readJsonBody(req);
        const {
          requestId,
          messageId,
          taskId,
          to,
          replyTo = null,
          contractVersion = 'v1',
          commitRef = null,
          content,
          kind = 'note',
        } = body;

        if (typeof messageId !== 'string' || messageId.trim() === '') {
          throw createHttpError(400, 'ERR_INVALID_MESSAGE_ID', 'messageId 必须是非空字符串');
        }
        if (typeof taskId !== 'string' || taskId.trim() === '') {
          throw createHttpError(400, 'ERR_INVALID_TASK_ID', 'taskId 必须是非空字符串');
        }
        const task = getTaskOrThrow(taskId);
        if (task.projectId !== tokenRecord.projectId) {
          throw createHttpError(403, 'ERR_PROJECT_MISMATCH', `无权向其他项目任务发送消息: ${taskId}`);
        }
        if (typeof to !== 'string' || to.trim() === '') {
          throw createHttpError(400, 'ERR_INVALID_RECIPIENT', 'to 必须是非空字符串');
        }
        if (typeof content !== 'string' || content.trim() === '') {
          throw createHttpError(400, 'ERR_INVALID_CONTENT', 'content 必须是非空字符串');
        }
        if (commitRef !== null && commitRef !== undefined && !isValidCommitSha(commitRef)) {
          throw createHttpError(400, 'ERR_INVALID_COMMIT_REF', 'commitRef 必须是 40 位十六进制 SHA 或 null');
        }

        const msgPayload = {
          messageId,
          taskId,
          from: tokenRecord.actorId,
          to,
          replyTo,
          contractVersion,
          commitRef: commitRef ? commitRef.toLowerCase() : null,
          kind,
          content,
        };
        const digest = computeParamsDigest(msgPayload);

        const idem = checkIdempotency({
          actorId: tokenRecord.actorId,
          projectId: tokenRecord.projectId,
          action: 'send_message',
          requestId,
          params: msgPayload,
        });
        if (idem.replay) {
          sendJson(res, idem.replay.statusCode, idem.replay.body);
          return;
        }

        const existingMsg = state.messages[messageId];
        if (existingMsg) {
          if (existingMsg.digest !== digest) {
            throw createHttpError(
              409,
              'ERR_MESSAGE_ID_CONFLICT',
              `messageId 冲突: ${messageId} 对应内容不一致`,
            );
          }
          const replayBody = {
            message: structuredClone(existingMsg.record),
            duplicate: true,
            idempotentReplay: false,
          };
          saveIdempotency(idem.key, idem.digest, 200, replayBody);
          persist();
          sendJson(res, 200, replayBody);
          return;
        }

        const record = {
          ...msgPayload,
          createdAt: new Date().toISOString(),
        };
        state.messages[messageId] = { digest, record };
        appendEvent({
          taskId,
          attemptId: task.activeAttemptId ?? null,
          vendor: 'coordinator',
          type: 'message.recorded',
          payload: record,
        });
        const responseBody = {
          message: structuredClone(record),
          duplicate: false,
          idempotentReplay: false,
        };
        saveIdempotency(idem.key, idem.digest, 201, responseBody);
        persist();
        sendJson(res, 201, responseBody);
        return;
      }

      // GET /v1/human-decisions
      if (method === 'GET' && pathname === '/v1/human-decisions') {
        if (
          !tokenRecord.allowedActions.includes('list_decisions') &&
          !tokenRecord.allowedActions.includes('get_task')
        ) {
          throw createHttpError(
            403,
            'ERR_FORBIDDEN_ACTION',
            `当前身份 (${tokenRecord.actorId}) 无权查询决定列表`,
          );
        }
        const taskIdFilter = urlObj.searchParams.get('taskId');
        const statusFilter = urlObj.searchParams.get('status');
        const decisions = Object.values(state.humanDecisions)
          .filter((d) => d.projectId === tokenRecord.projectId)
          .filter((d) => (!taskIdFilter ? true : d.taskId === taskIdFilter))
          .filter((d) => (!statusFilter ? true : d.status === statusFilter));
        sendJson(res, 200, {
          projectId: tokenRecord.projectId,
          simulatedHumanEnabled: effectiveEnableSimulatedHuman,
          decisions,
        });
        return;
      }

      // POST /v1/human-decisions/:decisionId/resolve
      const resolveDecisionMatch = pathname.match(/^\/v1\/human-decisions\/([^/]+)\/resolve$/);
      if (method === 'POST' && resolveDecisionMatch) {
        const decisionId = decodeURIComponent(resolveDecisionMatch[1]);
        if (!effectiveEnableSimulatedHuman) {
          throw createHttpError(
            403,
            'ERR_SIMULATED_HUMAN_DISABLED',
            '协调器默认关闭模拟人工决定接口，需显式开启 enableSimulatedHuman',
          );
        }
        if (tokenRecord.actorType !== 'ai_simulator') {
          throw createHttpError(
            403,
            'ERR_FORBIDDEN_ACTOR',
            `仅服务端配置的 ai_simulator 身份可调用模拟决定接口，当前为: ${tokenRecord.actorType}`,
            { actorId: tokenRecord.actorId, actorType: tokenRecord.actorType },
          );
        }
        authorizeAction(tokenRecord, 'resolve_simulated_decision');

        const body = await readJsonBody(req);
        // 严禁扩大权限：拒绝审批交付/合并/授权/工具放行字段
        for (const field of FORBIDDEN_DECISION_FIELDS) {
          if (body[field] !== undefined) {
            throw createHttpError(
              403,
              'ERR_AGENT_APPROVAL_FORBIDDEN',
              `模拟决定严禁扩大权限，禁止字段: ${field}`,
              { field },
            );
          }
        }
        if (body.action && isForbiddenAgentAction(body.action)) {
          throw createHttpError(
            403,
            'ERR_AGENT_APPROVAL_FORBIDDEN',
            `模拟决定严禁执行特权动作: ${body.action}`,
          );
        }

        // 忽略客户端自报的 actorType / simulatedHumanDecision，严格以服务端 tokenRecord 为准
        const {
          requestId,
          taskId,
          attemptId,
          implCommit,
          expectedVersion,
          policy,
          rationale,
          mode = 'ai_simulator',
        } = body;

        validateDecisionPolicy(policy);
        if (typeof rationale !== 'string' || !rationale.trim()) {
          throw createHttpError(400, 'ERR_INVALID_RATIONALE', 'rationale 必须是非空字符串');
        }
        if (typeof requestId !== 'string' || !requestId.trim()) {
          throw createHttpError(400, 'ERR_INVALID_REQUEST_ID', 'requestId 必须是非空字符串');
        }
        if (!Number.isInteger(expectedVersion) || expectedVersion < 1) {
          throw createHttpError(400, 'ERR_INVALID_EXPECTED_VERSION', 'expectedVersion 必须是正整数');
        }
        if (typeof taskId !== 'string' || !taskId.trim()) {
          throw createHttpError(400, 'ERR_INVALID_TASK_ID', 'taskId 必须是非空字符串');
        }
        if (typeof attemptId !== 'string' || !attemptId.trim()) {
          throw createHttpError(400, 'ERR_INVALID_ATTEMPT_ID', 'attemptId 必须是非空字符串');
        }
        if (!isValidCommitSha(implCommit)) {
          throw createHttpError(400, 'ERR_INVALID_COMMIT_SHA', 'implCommit 必须是 40 位十六进制提交哈希');
        }
        if (!ALLOWED_DECISION_MODES.has(mode)) {
          throw createHttpError(400, 'ERR_INVALID_DECISION_MODE', `非法的决定模式: ${String(mode)}`);
        }

        const normalizedCommit = implCommit.toLowerCase();
        const normalizedParams = {
          decisionId,
          taskId,
          attemptId,
          implCommit: normalizedCommit,
          expectedVersion,
          policy,
          rationale: rationale.trim(),
          mode,
        };
        const idem = checkIdempotency({
          actorId: tokenRecord.actorId,
          projectId: tokenRecord.projectId,
          action: 'resolve_decision',
          requestId,
          params: normalizedParams,
        });
        if (idem.replay) {
          sendJson(res, idem.replay.statusCode, idem.replay.body);
          return;
        }

        const decision = state.humanDecisions[decisionId];
        if (!decision) {
          throw createHttpError(404, 'ERR_DECISION_NOT_FOUND', `决定不存在: ${decisionId}`);
        }
        if (decision.projectId !== tokenRecord.projectId) {
          throw createHttpError(403, 'ERR_PROJECT_MISMATCH', `无权操作其他项目决定: ${decisionId}`);
        }
        if (decision.status !== 'pending_human') {
          throw createHttpError(
            409,
            'ERR_DECISION_ALREADY_RESOLVED',
            `决定 ${decisionId} 已处理 (${decision.status})，拒绝重复或冲突决定`,
            { decisionId, currentStatus: decision.status },
          );
        }

        const task = getTaskOrThrow(taskId);
        if (decision.taskId !== taskId) {
          throw createHttpError(409, 'ERR_DECISION_MISMATCH', `决定 ${decisionId} 不属于任务 ${taskId}`);
        }
        if (decision.attemptId !== attemptId || task.activeAttemptId !== attemptId) {
          throw createHttpError(409, 'ERR_STALE_ATTEMPT', `决定关联尝试已过期: ${attemptId}`);
        }
        if (task.state !== 'waiting_human') {
          throw createHttpError(409, 'ERR_INVALID_STATE', `任务当前状态不支持写入决定: ${task.state}`);
        }
        const currentVersion = Number.isInteger(task.version) ? task.version : 1;
        if (currentVersion !== expectedVersion) {
          throw createHttpError(
            409,
            'ERR_VERSION_CONFLICT',
            `任务版本不匹配: expected=${expectedVersion}, actual=${currentVersion}`,
            { expectedVersion, actualVersion: currentVersion },
          );
        }
        const boundCommit = decision.implCommit ?? task.result?.commitSha ?? null;
        if (boundCommit && boundCommit.toLowerCase() !== normalizedCommit) {
          throw createHttpError(
            409,
            'ERR_COMMIT_MISMATCH',
            `决定绑定提交与当前受测提交不匹配: expected=${boundCommit}, provided=${normalizedCommit}`,
          );
        }

        const now = new Date().toISOString();
        decision.status = 'resolved_simulated';
        decision.resolvedAt = now;
        decision.resolution = {
          policy,
          rationale: rationale.trim(),
          mode,
          implCommit: normalizedCommit,
          simulatedHumanDecision: true,
          actorType: 'ai_simulator',
          actorId: tokenRecord.actorId,
          requestId,
          decidedAt: now,
        };

        const attempt = state.attempts[attemptId];
        task.state = 'completed';
        task.phase = 'delivered';
        task.stopConfirmed = true;
        task.decisionId = decisionId;
        task.resolvedPolicy = policy;
        task.updatedAt = now;
        if (attempt) {
          attempt.state = 'completed';
          attempt.phase = 'delivered';
          attempt.stopConfirmed = true;
          attempt.updatedAt = now;
        }
        bumpVersion(task, attempt);

        appendEvent({
          taskId,
          attemptId,
          vendor: 'coordinator',
          type: 'human_decision.resolved_simulated',
          payload: {
            decisionId,
            policy,
            mode,
            implCommit: normalizedCommit,
            simulatedHumanDecision: true,
            actorType: 'ai_simulator',
            actorId: tokenRecord.actorId,
            version: task.version,
          },
        });

        const responseBody = {
          decision: structuredClone(decision),
          task: structuredClone(task),
          simulatedHumanDecision: true,
          idempotentReplay: false,
        };
        saveIdempotency(idem.key, idem.digest, 200, responseBody);
        persist();
        sendJson(res, 200, responseBody);
        return;
      }

      // POST /v1/human-decisions
      if (method === 'POST' && pathname === '/v1/human-decisions') {
        authorizeAction(tokenRecord, 'request_human_decision');
        const body = await readJsonBody(req);
        const {
          requestId,
          decisionId: requestedId,
          taskId,
          attemptId: requestedAttemptId,
          reason,
          summary,
          observations = null,
          implCommit = null,
          options,
        } = body;

        const effectiveReason = reason ?? summary;
        if (typeof taskId !== 'string' || taskId.trim() === '') {
          throw createHttpError(400, 'ERR_INVALID_TASK_ID', 'taskId 必须是非空字符串');
        }
        const task = getTaskOrThrow(taskId);
        if (task.projectId !== tokenRecord.projectId) {
          throw createHttpError(403, 'ERR_PROJECT_MISMATCH', `无权操作其他项目任务: ${taskId}`);
        }
        if (requestedAttemptId && requestedAttemptId !== task.activeAttemptId) {
          throw createHttpError(409, 'ERR_STALE_ATTEMPT', `请求决定对应的尝试已过期: ${requestedAttemptId}`);
        }
        if (typeof effectiveReason !== 'string' || effectiveReason.trim() === '') {
          throw createHttpError(400, 'ERR_INVALID_REASON', 'reason 或 summary 必须是非空字符串');
        }
        if (!Array.isArray(options) || options.length < 2) {
          throw createHttpError(400, 'ERR_INVALID_OPTIONS', 'options 必须是至少包含 2 项候选的数组');
        }
        if (implCommit !== null && implCommit !== undefined && !isValidCommitSha(implCommit)) {
          throw createHttpError(400, 'ERR_INVALID_COMMIT_SHA', 'implCommit 必须是 40 位十六进制提交哈希');
        }

        const normalizedParams = {
          decisionId: requestedId ?? null,
          taskId,
          reason: effectiveReason,
          options,
          ...(observations !== null ? { observations } : {}),
          ...(implCommit ? { implCommit: implCommit.toLowerCase() } : {}),
        };
        const idem = checkIdempotency({
          actorId: tokenRecord.actorId,
          projectId: tokenRecord.projectId,
          action: 'request_human_decision',
          requestId,
          params: normalizedParams,
        });
        if (idem.replay) {
          sendJson(res, idem.replay.statusCode, idem.replay.body);
          return;
        }

        const decisionId =
          typeof requestedId === 'string' && requestedId.trim() !== ''
            ? requestedId.trim()
            : `dec-${crypto.randomBytes(6).toString('hex')}`;
        if (!isValidTransition(task.state, 'waiting_human') || state.humanDecisions[decisionId]) {
          throw createHttpError(409, 'ERR_DECISION_CONFLICT', '任务不接受新决定或决定编号已使用');
        }
        const now = new Date().toISOString();
        const decision = {
          decisionId,
          attemptId: task.activeAttemptId,
          taskId,
          projectId: tokenRecord.projectId,
          requestedBy: tokenRecord.actorId,
          reason: effectiveReason,
          summary: typeof summary === 'string' && summary.trim() ? summary.trim() : effectiveReason,
          observations,
          implCommit: implCommit ? implCommit.toLowerCase() : task.result?.commitSha ?? null,
          options,
          status: 'pending_human',
          resolution: null,
          createdAt: now,
        };
        state.humanDecisions[decisionId] = decision;

        task.state = 'waiting_human';
        const attempt = state.attempts[task.activeAttemptId];
        attempt.state = 'waiting_human';
        bumpVersion(task, attempt);
        attempt.updatedAt = now;
        task.updatedAt = now;

        appendEvent({
          taskId,
          attemptId: task.activeAttemptId ?? null,
          vendor: 'coordinator',
          type: 'human_decision.requested',
          payload: structuredClone(decision),
        });

        const responseBody = {
          decision: structuredClone(decision),
          task: structuredClone(task),
          autoResolved: false,
          idempotentReplay: false,
        };
        saveIdempotency(idem.key, idem.digest, 201, responseBody);
        persist();
        sendJson(res, 201, responseBody);
        return;
      }

      // POST /v1/worker/heartbeat
      if (method === 'POST' && pathname === '/v1/worker/heartbeat') {
        authorizeWorkerAction(tokenRecord, 'worker_heartbeat');
        const body = await readJsonBody(req);
        const { nodeId, workerId, capabilities, projects, platform, label, version, status = 'online' } = body;
        if (typeof nodeId !== 'string' || !nodeId.trim()) {
          throw createHttpError(400, 'ERR_INVALID_NODE', 'nodeId 必须是非空字符串');
        }
        if (typeof workerId !== 'string' || !workerId.trim()) {
          throw createHttpError(400, 'ERR_INVALID_WORKER_ID', 'workerId 必须是非空字符串');
        }
        const trimmedWorkerId = workerId.trim();
        if (tokenRecord.workerId && tokenRecord.workerId !== trimmedWorkerId) {
          throw createHttpError(403, 'ERR_WORKER_MISMATCH', `workerId (${trimmedWorkerId}) 与凭据绑定 (${tokenRecord.workerId}) 不一致`);
        }
        if (!isNodeAllowed(tokenRecord, nodeId)) {
          throw createHttpError(403, 'ERR_NODE_FORBIDDEN', `当前凭据无权操作节点: ${nodeId}`);
        }
        const now = new Date().toISOString();
        const existing = state.nodes[nodeId] ?? { nodeId };
        const updated = {
          ...existing,
          nodeId,
          label: label ?? existing.label ?? nodeId,
          platform: platform ?? existing.platform ?? 'unknown',
          status,
          workerId: trimmedWorkerId,
          version: version ?? existing.version ?? null,
          lastHeartbeatAt: now,
          capabilities: Array.isArray(capabilities)
            ? [...capabilities]
            : Array.isArray(existing.capabilities)
              ? [...existing.capabilities]
              : [],
          projects: Array.isArray(projects)
            ? [...projects]
            : Array.isArray(existing.projects) && existing.projects.length > 0
              ? [...existing.projects]
              : [tokenRecord.projectId],
          updatedAt: now,
        };
        state.nodes[nodeId] = updated;
        persist();

        const stopCommands = Object.values(state.tasks)
          .filter((t) => t.projectId === tokenRecord.projectId)
          .filter((t) => !TERMINAL_STATES.includes(t.state))
          .filter((t) => t.cancelPending === true && t.stopConfirmed !== true)
          .filter((t) => t.claimedByWorkerId === trimmedWorkerId || (!t.claimedByWorkerId && t.nodeId === nodeId))
          .map((t) => ({
            taskId: t.taskId,
            attemptId: t.activeAttemptId,
            operationId: t.operationId ?? null,
            reason: t.cancelReason ?? 'requested_cancel',
            requestedAt: t.cancelRequestedAt ?? t.updatedAt,
          }));

        sendJson(res, 200, {
          ok: true,
          node: buildPublicNodeView(updated),
          stopCommands,
          serverTime: now,
        });
        return;
      }

      // GET /v1/worker/attempts/:attemptId/control
      const workerControlMatch = pathname.match(/^\/v1\/worker\/attempts\/([^/]+)\/control$/);
      if (method === 'GET' && workerControlMatch) {
        if (tokenRecord.actorType === 'agent' || tokenRecord.actorType === 'ai_simulator') {
          throw createHttpError(403, 'ERR_FORBIDDEN_ACTOR', '仅 Worker 可查询尝试控制状态');
        }
        if (
          !tokenRecord.allowedActions.includes('worker_heartbeat') &&
          !tokenRecord.allowedActions.includes('worker_progress') &&
          !tokenRecord.allowedActions.includes('worker_reconcile')
        ) {
          throw createHttpError(403, 'ERR_FORBIDDEN_ACTION', '当前凭据无权查询控制状态');
        }
        const attemptId = decodeURIComponent(workerControlMatch[1]);
        const attempt = state.attempts[attemptId];
        if (!attempt) {
          throw createHttpError(404, 'ERR_ATTEMPT_NOT_FOUND', `尝试不存在: ${attemptId}`);
        }
        const task = getTaskOrThrow(attempt.taskId);
        if (task.projectId !== tokenRecord.projectId) {
          throw createHttpError(403, 'ERR_PROJECT_MISMATCH', `无权查询其他项目尝试: ${attemptId}`);
        }
        if (tokenRecord.workerId && attempt.claimedByWorkerId && tokenRecord.workerId !== attempt.claimedByWorkerId) {
          throw createHttpError(403, 'ERR_WORKER_MISMATCH', '当前凭据与尝试领取者不一致');
        }
        const isCurrent = task.activeAttemptId === attemptId;
        const shouldStop = Boolean(
          (!isCurrent) ||
          (task.cancelPending === true && task.stopConfirmed !== true && !TERMINAL_STATES.includes(task.state)) ||
          (task.state === 'cancelled') ||
          (attempt.cancelPending === true && attempt.stopConfirmed !== true),
        );
        sendJson(res, 200, {
          ok: true,
          taskId: task.taskId,
          attemptId,
          isCurrentAttempt: isCurrent,
          state: task.state,
          phase: task.phase,
          cancelPending: Boolean(task.cancelPending || attempt.cancelPending),
          stopConfirmed: Boolean(task.stopConfirmed),
          cancelReason: task.cancelReason ?? attempt.cancelReason ?? null,
          shouldStop,
        });
        return;
      }

      // POST /v1/worker/claim
      if (method === 'POST' && pathname === '/v1/worker/claim') {
        authorizeWorkerAction(tokenRecord, 'worker_claim');
        const body = await readJsonBody(req);
        const { workerId, nodeId, projectId: reqProjectId, taskId: reqTaskId, attemptId: reqAttemptId } = body;
        if (typeof workerId !== 'string' || !workerId.trim()) {
          throw createHttpError(400, 'ERR_INVALID_WORKER_ID', 'workerId 必须是非空字符串');
        }
        if (typeof nodeId !== 'string' || !nodeId.trim()) {
          throw createHttpError(400, 'ERR_INVALID_NODE', 'nodeId 必须是非空字符串');
        }
        if (reqProjectId && reqProjectId !== tokenRecord.projectId) {
          throw createHttpError(403, 'ERR_PROJECT_MISMATCH', `projectId 不匹配: ${reqProjectId}`);
        }
        if (!isNodeAllowed(tokenRecord, nodeId)) {
          throw createHttpError(403, 'ERR_NODE_FORBIDDEN', `当前凭据无权领取节点任务: ${nodeId}`);
        }

        const trimmedWorkerId = workerId.trim();
        if (tokenRecord.workerId && tokenRecord.workerId !== trimmedWorkerId) {
          throw createHttpError(403, 'ERR_WORKER_MISMATCH', `workerId (${trimmedWorkerId}) 与凭据绑定 (${tokenRecord.workerId}) 不一致`);
        }
        let targetTask = null;
        let targetAttempt = null;

        if (reqAttemptId) {
          const att = state.attempts[reqAttemptId];
          if (!att) {
            throw createHttpError(404, 'ERR_ATTEMPT_NOT_FOUND', `尝试不存在: ${reqAttemptId}`);
          }
          const t = getTaskOrThrow(att.taskId);
          if (t.projectId !== tokenRecord.projectId) {
            throw createHttpError(403, 'ERR_PROJECT_MISMATCH', `无权领取其他项目尝试: ${reqAttemptId}`);
          }
          if (t.nodeId !== nodeId) {
            throw createHttpError(403, 'ERR_NODE_MISMATCH', `尝试 ${reqAttemptId} 不属于节点 ${nodeId}`);
          }
          if (t.requestedBy && state.revokedActorIds.includes(t.requestedBy)) {
            throw createHttpError(403, 'ERR_AUTHORIZATION_REVOKED', `任务发起方授权已撤销，禁止启动: ${t.requestedBy}`);
          }
          if (t.activeAttemptId !== reqAttemptId) {
            throw createHttpError(409, 'ERR_STALE_ATTEMPT', `尝试已过期: ${reqAttemptId}`);
          }
          if (att.claimedByWorkerId) {
            if (att.claimedByWorkerId === trimmedWorkerId) {
              sendJson(res, 200, {
                claimed: true,
                idempotentReplay: true,
                task: structuredClone(t),
                attempt: structuredClone(att),
                leaseToken: att.leaseToken,
              });
              return;
            }
            throw createHttpError(
              409,
              'ERR_ATTEMPT_ALREADY_CLAIMED',
              `尝试 ${reqAttemptId} 已被其他 Worker (${att.claimedByWorkerId}) 领取`,
              { attemptId: reqAttemptId, claimedByWorkerId: att.claimedByWorkerId },
            );
          }
          if (!['queued', 'starting'].includes(t.state) || t.cancelPending) {
            throw createHttpError(
              409,
              'ERR_ATTEMPT_NOT_CLAIMABLE',
              `尝试 ${reqAttemptId} 当前不可领取 (state=${t.state}, cancelPending=${t.cancelPending})`,
            );
          }
          targetTask = t;
          targetAttempt = att;
        } else {
          // 查找本节点可领取的任务
          const candidates = Object.values(state.tasks)
            .filter((t) => t.projectId === tokenRecord.projectId)
            .filter((t) => t.nodeId === nodeId)
            .filter((t) => (!reqTaskId ? true : t.taskId === reqTaskId))
            .filter((t) => !(t.requestedBy && state.revokedActorIds.includes(t.requestedBy)))
            .filter((t) => !t.cancelPending)
            .filter((t) => t.state === 'queued' || t.state === 'starting')
            .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));

          for (const candidate of candidates) {
            const att = candidate.activeAttemptId ? state.attempts[candidate.activeAttemptId] : null;
            if (att && !att.claimedByWorkerId) {
              targetTask = candidate;
              targetAttempt = att;
              break;
            }
          }
        }

        if (!targetTask || !targetAttempt) {
          sendJson(res, 200, { claimed: false, task: null, attempt: null, leaseToken: null });
          return;
        }

        const now = new Date().toISOString();
        const leaseToken = crypto.randomBytes(16).toString('hex');
        const operationId = targetAttempt.operationId ?? `op-${crypto.randomBytes(8).toString('hex')}`;

        if (targetTask.state === 'queued') {
          assertValidTransition('queued', 'starting');
          targetTask.state = 'starting';
          targetAttempt.state = 'starting';
        }
        targetAttempt.claimedByWorkerId = trimmedWorkerId;
        targetAttempt.claimedByActorId = tokenRecord.actorId;
        targetAttempt.workerId = trimmedWorkerId;
        targetAttempt.claimedAt = now;
        targetAttempt.leaseToken = leaseToken;
        targetAttempt.operationId = operationId;
        targetAttempt.phase = 'received_by_node';
        targetAttempt.updatedAt = now;

        targetTask.claimedByWorkerId = trimmedWorkerId;
        targetTask.claimedByActorId = tokenRecord.actorId;
        targetTask.workerId = trimmedWorkerId;
        targetTask.claimedAt = now;
        targetTask.leaseToken = leaseToken;
        targetTask.operationId = operationId;
        targetTask.phase = 'received_by_node';
        targetTask.updatedAt = now;
        bumpVersion(targetTask, targetAttempt);

        appendEvent({
          taskId: targetTask.taskId,
          attemptId: targetAttempt.attemptId,
          vendor: targetTask.vendor ?? 'worker',
          type: 'worker.attempt_claimed',
          payload: {
            workerId: trimmedWorkerId,
            nodeId,
            operationId,
            phase: 'received_by_node',
            state: targetTask.state,
            version: targetTask.version,
          },
        });
        persist();

        sendJson(res, 200, {
          claimed: true,
          idempotentReplay: false,
          task: structuredClone(targetTask),
          attempt: structuredClone(targetAttempt),
          leaseToken,
        });
        return;
      }

      // POST /v1/worker/attempts/:attemptId/progress
      const workerProgressMatch = pathname.match(/^\/v1\/worker\/attempts\/([^/]+)\/progress$/);
      if (method === 'POST' && workerProgressMatch) {
        authorizeWorkerAction(tokenRecord, 'worker_progress');
        const body = await readJsonBody(req);
        const attemptId = decodeURIComponent(workerProgressMatch[1]);
        const attempt = state.attempts[attemptId];
        if (!attempt) {
          throw createHttpError(404, 'ERR_ATTEMPT_NOT_FOUND', `尝试不存在: ${attemptId}`);
        }
        const task = getTaskOrThrow(attempt.taskId);
        if (task.projectId !== tokenRecord.projectId) {
          throw createHttpError(403, 'ERR_PROJECT_MISMATCH', `无权更新其他项目尝试: ${attemptId}`);
        }
        requireAttempt(task, attemptId);
        if (TERMINAL_STATES.includes(task.state)) {
          throw createHttpError(409, 'ERR_TASK_TERMINAL', '已结束的尝试不能更新进度');
        }
        if (task.cancelPending) {
          throw createHttpError(409, 'ERR_CANCEL_PENDING', '取消尚未确认，拒绝进度写入');
        }

        assertAttemptWorkerOwnership(tokenRecord, attempt, body, { requireLease: true });
        if (TERMINAL_STATES.includes(body.state) || body.phase === 'delivered') {
          throw createHttpError(409, 'ERR_INVALID_PROGRESS', '进度不能替代交付、失败或停止确认');
        }
        const now = new Date().toISOString();
        if (body.phase !== undefined) {
          if (!isValidAttemptPhase(body.phase)) {
            throw createHttpError(400, 'ERR_INVALID_PHASE', `非法尝试阶段: ${String(body.phase)}`);
          }
          attempt.phase = body.phase;
          task.phase = body.phase;
          if (task.state === 'starting' && (body.phase === 'session_attached' || body.phase === 'executing')) {
            task.state = 'running';
            attempt.state = 'running';
          }
        }
        if (body.state !== undefined && body.state !== task.state) {
          assertValidTransition(task.state, body.state);
          task.state = body.state;
          attempt.state = body.state;
        }
        for (const field of ['operationId', 'sessionId', 'pid', 'vendor', 'model', 'effort']) {
          if (body[field] !== undefined) {
            attempt[field] = body[field];
            task[field] = body[field];
          }
        }
        bumpVersion(task, attempt);
        attempt.updatedAt = now;
        task.updatedAt = now;

        appendEvent({
          taskId: task.taskId,
          attemptId,
          vendor: attempt.vendor ?? 'worker',
          type: body.eventType ?? 'worker.progress',
          payload: {
            phase: attempt.phase,
            state: task.state,
            operationId: attempt.operationId ?? null,
            sessionId: attempt.sessionId ?? null,
            pid: attempt.pid ?? null,
            model: attempt.model ?? null,
            effort: attempt.effort ?? null,
            version: task.version,
            ...(body.eventPayload && typeof body.eventPayload === 'object' ? body.eventPayload : {}),
          },
        });
        persist();
        sendJson(res, 200, { task: structuredClone(task), attempt: structuredClone(attempt) });
        return;
      }

      // POST /v1/worker/attempts/:attemptId/deliver
      const workerDeliverMatch = pathname.match(/^\/v1\/worker\/attempts\/([^/]+)\/deliver$/);
      if (method === 'POST' && workerDeliverMatch) {
        authorizeWorkerAction(tokenRecord, 'worker_deliver');
        const attemptId = decodeURIComponent(workerDeliverMatch[1]);
        const body = await readJsonBody(req);
        const deliveryKey = body.deliveryId ?? body.requestId ?? null;
        const attempt = state.attempts[attemptId];
        if (!attempt) {
          throw createHttpError(404, 'ERR_ATTEMPT_NOT_FOUND', `尝试不存在: ${attemptId}`);
        }
        const task = getTaskOrThrow(attempt.taskId);
        if (task.projectId !== tokenRecord.projectId) {
          throw createHttpError(403, 'ERR_PROJECT_MISMATCH', `无权交付其他项目尝试: ${attemptId}`);
        }

        const idemParams = {
          attemptId,
          contractVersion: body.contractVersion,
          baseCommit: body.baseCommit,
          testBundleId: body.testBundleId ?? null,
          testCommit: body.testCommit ?? null,
          postTestClean: body.postTestClean,
          commitSha: typeof body.commitSha === 'string' ? body.commitSha.toLowerCase() : null,
          bundleId: body.bundleId ?? null,
          artifactDigest: typeof body.artifactDigest === 'string' ? body.artifactDigest.toLowerCase() : null,
          testSummary: body.testSummary ?? null,
          markerMatched: body.markerMatched ?? null,
          exitCode: body.exitCode ?? 0,
        };
        const idem = checkIdempotency({
          actorId: tokenRecord.actorId,
          projectId: tokenRecord.projectId,
          action: `worker_deliver:${attemptId}`,
          requestId: deliveryKey,
          params: idemParams,
        });
        if (idem.replay) {
          sendJson(res, idem.replay.statusCode, idem.replay.body);
          return;
        }

        requireAttempt(task, attemptId);
        if (task.cancelPending) {
          throw createHttpError(409, 'ERR_CANCEL_PENDING', '取消尚未确认，拒绝交付');
        }
        if (TERMINAL_STATES.includes(task.state)) {
          throw createHttpError(409, 'ERR_TASK_TERMINAL', `任务已处于终态 (${task.state})，拒绝覆盖交付`);
        }
        assertAttemptWorkerOwnership(tokenRecord, attempt, body, { requireLease: true });

        if (!isValidCommitSha(body.commitSha)) {
          throw createHttpError(400, 'ERR_INVALID_COMMIT_SHA', 'commitSha 必须是 40 位十六进制提交哈希');
        }
        const normalizedCommit = body.commitSha.toLowerCase();

        if (body.contractVersion !== undefined && body.contractVersion !== null && body.contractVersion !== task.contractVersion) {
          throw createHttpError(
            409,
            'ERR_CONTRACT_VERSION_MISMATCH',
            `交付约定版本 (${String(body.contractVersion)}) 与任务约定版本 (${task.contractVersion}) 不一致`,
          );
        }
        if (body.baseCommit !== undefined && body.baseCommit !== null && String(body.baseCommit).toLowerCase() !== task.baseCommit.toLowerCase()) {
          throw createHttpError(
            409,
            'ERR_BASE_COMMIT_MISMATCH',
            `交付基准提交 (${String(body.baseCommit)}) 与任务基准提交 (${task.baseCommit}) 不一致`,
          );
        }
        if (task.testBundleId) {
          if (body.testBundleId !== undefined && body.testBundleId !== task.testBundleId) {
            throw createHttpError(
              409,
              'ERR_TEST_BUNDLE_MISMATCH',
              `交付 testBundleId (${String(body.testBundleId)}) 与任务要求 (${task.testBundleId}) 不一致`,
            );
          }
          const expectedTestCommit = task.testCommit ?? state.bundles[task.testBundleId]?.commitSha ?? null;
          if (
            expectedTestCommit &&
            body.testCommit !== undefined &&
            body.testCommit !== null &&
            String(body.testCommit).toLowerCase() !== expectedTestCommit.toLowerCase()
          ) {
            throw createHttpError(
              409,
              'ERR_TEST_COMMIT_MISMATCH',
              `交付测试提交 (${String(body.testCommit)}) 与任务要求 (${expectedTestCommit}) 不一致`,
            );
          }
        } else if (body.testBundleId) {
          throw createHttpError(409, 'ERR_TEST_BUNDLE_MISMATCH', '任务未约定 testBundleId，交付不得附带非预期 testBundleId');
        }

        if (body.markerMatched === false) {
          throw createHttpError(409, 'ERR_MARKER_CHECK_FAILED', 'marker 校验失败，阻断成功交付');
        }
        if (body.postTestClean === false || body.postTestMutationDetected === true) {
          throw createHttpError(409, 'ERR_POST_TEST_MUTATION', '测试后工作区出现额外改动，阻断成功交付');
        }
        if (body.exitCode !== undefined && body.exitCode !== 0) {
          throw createHttpError(409, 'ERR_DELIVERY_TESTS_FAILED', `交付退出码非零 (${String(body.exitCode)})，阻断成功交付`);
        }
        if (body.testSummary !== undefined && body.testSummary !== null) {
          const ts = body.testSummary;
          const validSummary =
            typeof ts === 'object' &&
            ts.status === 'PASS' &&
            Number.isInteger(ts.discoveredCount) &&
            ts.discoveredCount > 0 &&
            ts.passedCount === ts.discoveredCount &&
            (ts.mismatchCount ?? 0) === 0 &&
            (ts.notImplementedCount ?? 0) === 0 &&
            (ts.harnessErrorCount ?? 0) === 0;
          if (!validSummary) {
            throw createHttpError(409, 'ERR_DELIVERY_TESTS_FAILED', '测试摘要未全部通过或格式非法，阻断成功交付');
          }
          if (task.contractVersion === 'v2' && ts.discoveredCount < 10) {
            throw createHttpError(
              409,
              'ERR_DELIVERY_TESTS_FAILED',
              `v2 约定交付至少需要 10 条用例通过，实际仅 ${ts.discoveredCount} 条`,
            );
          }
        }

        if (typeof body.bundleId !== 'string' || !body.bundleId.trim()) {
          throw createHttpError(400, 'ERR_BUNDLE_REQUIRED', '交付必须绑定已上传的受控 impl bundleId');
        }

        const bnd = state.bundles[body.bundleId];
        if (!bnd) {
          throw createHttpError(404, 'ERR_BUNDLE_NOT_FOUND', `交付引用 bundle 不存在: ${body.bundleId}`);
        }
        if (bnd.projectId !== tokenRecord.projectId) {
          throw createHttpError(403, 'ERR_PROJECT_MISMATCH', `bundle 不属于本项目: ${body.bundleId}`);
        }
        if (bnd.kind !== 'impl') {
          throw createHttpError(409, 'ERR_BUNDLE_KIND_MISMATCH', `交付 bundle 必须是 impl 类型，实际为: ${bnd.kind}`);
        }
        if (bnd.taskId !== task.taskId) {
          throw createHttpError(409, 'ERR_BUNDLE_MISMATCH', `bundle 所属任务 (${bnd.taskId}) 与当前任务 (${task.taskId}) 不一致`);
        }
        if (bnd.attemptId && bnd.attemptId !== attemptId) {
          throw createHttpError(409, 'ERR_BUNDLE_MISMATCH', `bundle 所属尝试 (${bnd.attemptId}) 与当前尝试 (${attemptId}) 不一致`);
        }
        if (bnd.uploadedBy && bnd.uploadedBy !== tokenRecord.actorId) {
          throw createHttpError(403, 'ERR_BUNDLE_OWNER_MISMATCH', `bundle 上传者 (${bnd.uploadedBy}) 与当前执行者 (${tokenRecord.actorId}) 不一致`);
        }
        if (bnd.baseCommit && bnd.baseCommit.toLowerCase() !== task.baseCommit.toLowerCase()) {
          throw createHttpError(
            409,
            'ERR_BASE_COMMIT_MISMATCH',
            `bundle 基准提交 (${bnd.baseCommit}) 与任务基准 (${task.baseCommit}) 不一致`,
          );
        }
        if (bnd.commitSha.toLowerCase() !== normalizedCommit) {
          throw createHttpError(
            409,
            'ERR_COMMIT_MISMATCH',
            `bundle 提交 (${bnd.commitSha}) 与交付 commitSha (${normalizedCommit}) 不一致`,
          );
        }
        if (body.artifactDigest && body.artifactDigest.toLowerCase() !== bnd.sha256.toLowerCase()) {
          throw createHttpError(
            409,
            'ERR_BUNDLE_SHA_MISMATCH',
            `artifactDigest 与服务端 bundle 摘要不匹配`,
          );
        }
        if (!deliveryKey || body.contractVersion !== task.contractVersion || !body.baseCommit ||
            (body.testBundleId ?? null) !== (task.testBundleId ?? null) ||
            (body.testCommit?.toLowerCase() ?? null) !== (task.testCommit ?? null) ||
            bnd.attemptId !== attemptId || !bnd.baseCommit || !body.artifactDigest ||
            body.markerMatched !== true || body.postTestClean !== true || body.exitCode !== 0 ||
            !body.testSummary || body.testSummary.discoveredCount < (task.contractVersion === 'v2' ? 10 : 8)) {
          throw createHttpError(409, 'ERR_INCOMPLETE_DELIVERY', '交付缺少版本、产物或完整的测试与工作区证据');
        }
        const bytes = readBundleBytes(bnd);
        if (sha256Hex(bytes) !== bnd.sha256.toLowerCase()) {
          throw createHttpError(500, 'ERR_BUNDLE_CORRUPTED', `服务端 bundle 校验失败: ${body.bundleId}`);
        }
        const verifiedBundle = bnd;

        const now = new Date().toISOString();
        assertValidTransition(task.state, 'completed');

        const deliveryRecord = {
          deliveryId: deliveryKey ?? `del-${crypto.randomBytes(6).toString('hex')}`,
          attemptId,
          taskId: task.taskId,
          workerId: attempt.claimedByWorkerId ?? body.workerId ?? null,
          contractVersion: task.contractVersion,
          baseCommit: task.baseCommit,
          testBundleId: task.testBundleId ?? null,
          testCommit: task.testCommit ?? (task.testBundleId ? (state.bundles[task.testBundleId]?.commitSha ?? null) : null),
          commitSha: normalizedCommit,
          bundleId: verifiedBundle.bundleId,
          artifactDigest: verifiedBundle.sha256,
          testSummary: body.testSummary ?? null,
          markerMatched: body.markerMatched ?? null,
          postTestClean: body.postTestClean ?? null,
          exitCode: body.exitCode ?? 0,
          resourceUsage: body.resourceUsage ?? null,
          summary: body.summary ?? null,
          vendor: body.vendor ?? attempt.vendor ?? task.vendor ?? null,
          model: body.model ?? attempt.model ?? task.model ?? null,
          effort: body.effort ?? attempt.effort ?? null,
          sessionId: body.sessionId ?? attempt.sessionId ?? null,
          recordedAt: now,
        };

        task.state = 'completed';
        task.phase = 'delivered';
        task.stopConfirmed = true;
        task.result = structuredClone(deliveryRecord);
        task.updatedAt = now;
        if (deliveryRecord.bundleId) {
          task.bundleRefs = Array.isArray(task.bundleRefs) ? task.bundleRefs : [];
          if (!task.bundleRefs.includes(deliveryRecord.bundleId)) {
            task.bundleRefs.push(deliveryRecord.bundleId);
          }
        }

        attempt.state = 'completed';
        attempt.phase = 'delivered';
        attempt.stopConfirmed = true;
        attempt.result = structuredClone(deliveryRecord);
        attempt.delivery = structuredClone(deliveryRecord);
        attempt.updatedAt = now;
        if (deliveryRecord.bundleId) {
          attempt.bundleRefs = Array.isArray(attempt.bundleRefs) ? attempt.bundleRefs : [];
          if (!attempt.bundleRefs.includes(deliveryRecord.bundleId)) {
            attempt.bundleRefs.push(deliveryRecord.bundleId);
          }
        }
        bumpVersion(task, attempt);

        appendEvent({
          taskId: task.taskId,
          attemptId,
          vendor: deliveryRecord.vendor ?? 'worker',
          type: 'worker.attempt_delivered',
          payload: structuredClone(deliveryRecord),
        });

        const responseBody = {
          task: structuredClone(task),
          attempt: structuredClone(attempt),
          delivery: structuredClone(deliveryRecord),
          idempotentReplay: false,
        };
        saveIdempotency(idem.key, idem.digest, 200, responseBody);
        persist();
        sendJson(res, 200, responseBody);
        return;
      }

      // POST /v1/worker/attempts/:attemptId/fail
      const workerFailMatch = pathname.match(/^\/v1\/worker\/attempts\/([^/]+)\/fail$/);
      if (method === 'POST' && workerFailMatch) {
        if (tokenRecord.actorType === 'agent' || tokenRecord.actorType === 'ai_simulator') {
          throw createHttpError(403, 'ERR_FORBIDDEN_ACTOR', '仅 Worker 可调用失败回报接口');
        }
        if (
          !tokenRecord.allowedActions.includes('worker_deliver') &&
          !tokenRecord.allowedActions.includes('worker_progress') &&
          !tokenRecord.allowedActions.includes('worker_reconcile')
        ) {
          throw createHttpError(403, 'ERR_FORBIDDEN_ACTION', '当前凭据无权回报失败');
        }
        const attemptId = decodeURIComponent(workerFailMatch[1]);
        const attempt = state.attempts[attemptId];
        if (!attempt) {
          throw createHttpError(404, 'ERR_ATTEMPT_NOT_FOUND', `尝试不存在: ${attemptId}`);
        }
        const task = getTaskOrThrow(attempt.taskId);
        if (task.projectId !== tokenRecord.projectId) {
          throw createHttpError(403, 'ERR_PROJECT_MISMATCH', `无权操作其他项目尝试: ${attemptId}`);
        }
        requireAttempt(task, attemptId);
        if (TERMINAL_STATES.includes(task.state)) {
          throw createHttpError(409, 'ERR_TASK_TERMINAL', '已结束的尝试不能标记失败');
        }

        const body = await readJsonBody(req);
        assertAttemptWorkerOwnership(tokenRecord, attempt, body, { requireLease: true });
        if (task.cancelPending && body.stopConfirmed !== true) {
          throw createHttpError(409, 'ERR_CANCEL_PENDING', '取消尚未确认，请先提交 stopConfirmed=true 对账');
        }
        const stopConfirmed = body.stopConfirmed !== false;
        const targetState = stopConfirmed ? 'failed' : 'needs_reconciliation';
        const targetPhase = stopConfirmed ? 'failed' : 'needs_reconciliation';
        const updated = updateTaskExecution(task.taskId, {
          attemptId,
          state: targetState,
          phase: targetPhase,
          stopConfirmed,
          error: body.error ?? { code: 'ERR_WORKER_FAILED', message: body.summary ?? 'worker reported failure' },
          exitCode: body.exitCode ?? 1,
          timedOut: Boolean(body.timedOut),
          resourceUsage: body.resourceUsage ?? null,
          summary: body.summary ?? null,
          vendor: attempt.vendor ?? 'worker',
          eventType: stopConfirmed ? 'worker.attempt_failed' : 'worker.attempt_unconfirmed_failure',
        });
        sendJson(res, 200, { task: updated.task, attempt: structuredClone(state.attempts[attemptId]) });
        return;
      }

      // POST /v1/worker/attempts/:attemptId/reconcile
      const workerReconcileMatch = pathname.match(/^\/v1\/worker\/attempts\/([^/]+)\/reconcile$/);
      if (method === 'POST' && workerReconcileMatch) {
        authorizeWorkerAction(tokenRecord, 'worker_reconcile');
        const attemptId = decodeURIComponent(workerReconcileMatch[1]);
        const attempt = state.attempts[attemptId];
        if (!attempt) {
          throw createHttpError(404, 'ERR_ATTEMPT_NOT_FOUND', `尝试不存在: ${attemptId}`);
        }
        const task = getTaskOrThrow(attempt.taskId);
        if (task.projectId !== tokenRecord.projectId) {
          throw createHttpError(403, 'ERR_PROJECT_MISMATCH', `无权对账其他项目尝试: ${attemptId}`);
        }
        requireAttempt(task, attemptId);

        const body = await readJsonBody(req);
        assertAttemptWorkerOwnership(tokenRecord, attempt, body, { requireLease: false });
        const {
          requestId: reconcileReqId = null,
          stopConfirmed,
          evidence,
          currentCommit = null,
          worktreeClean = null,
          processAlive = null,
          targetState = null,
          note = null,
        } = body;

        const idem = checkIdempotency({
          actorId: tokenRecord.actorId,
          projectId: tokenRecord.projectId,
          action: `worker_reconcile:${attemptId}`,
          requestId: reconcileReqId,
          params: {
            attemptId,
            stopConfirmed: Boolean(stopConfirmed),
            processAlive,
            targetState,
            currentCommit: currentCommit ? String(currentCommit).toLowerCase() : null,
            worktreeClean,
          },
        });
        if (idem.replay) {
          sendJson(res, idem.replay.statusCode, idem.replay.body);
          return;
        }

        if (TERMINAL_STATES.includes(task.state)) {
          throw createHttpError(409, 'ERR_TASK_TERMINAL', '终态任务不能被对账记录改写');
        }
        if (targetState === 'completed') {
          throw createHttpError(409, 'ERR_INCOMPLETE_DELIVERY', '对账不能替代带测试和产物证据的交付');
        }
        const hasEvidence =
          (typeof evidence === 'string' && evidence.trim().length > 0) ||
          (evidence && typeof evidence === 'object' && Object.keys(evidence).length > 0 && evidence.exitVerified !== false && evidence.processAlive !== true);
        const now = new Date().toISOString();

        // 证据不足、进程仍存活或未确认停止 -> 强制冻结在 needs_reconciliation
        if (stopConfirmed !== true || processAlive === true || !hasEvidence) {
          if (task.state !== 'needs_reconciliation' && !TERMINAL_STATES.includes(task.state)) {
            assertValidTransition(task.state, 'needs_reconciliation');
            task.state = 'needs_reconciliation';
            attempt.state = 'needs_reconciliation';
          }
          task.phase = 'needs_reconciliation';
          attempt.phase = 'needs_reconciliation';
          task.stopConfirmed = false;
          attempt.stopConfirmed = false;
          task.reconcileInfo = {
            stopConfirmed: false,
            processAlive,
            worktreeClean,
            currentCommit,
            evidence: evidence ?? null,
            note,
            recordedAt: now,
          };
          bumpVersion(task, attempt);
          task.updatedAt = now;
          attempt.updatedAt = now;
          appendEvent({
            taskId: task.taskId,
            attemptId,
            vendor: 'worker',
            type: 'worker.reconcile_frozen',
            payload: {
              stopConfirmed: false,
              processAlive,
              worktreeClean,
              currentCommit,
              note,
              version: task.version,
            },
          });
          const frozenBody = {
            task: structuredClone(task),
            attempt: structuredClone(attempt),
            frozen: true,
            reason: 'insufficient_stop_evidence',
            idempotentReplay: false,
          };
          saveIdempotency(idem.key, idem.digest, 200, frozenBody);
          persist();
          sendJson(res, 200, frozenBody);
          return;
        }

        // 已确认停止且有证据
        const desiredState =
          targetState ?? (task.cancelPending ? 'cancelled' : 'failed');
        if (!['cancelled', 'failed'].includes(desiredState)) {
          throw createHttpError(400, 'ERR_INVALID_STATE', `对账目标状态非法: ${String(desiredState)}`);
        }
        assertValidTransition(task.state, desiredState);
        task.state = desiredState;
        attempt.state = desiredState;
        task.phase = desiredState;
        attempt.phase = desiredState;
        task.stopConfirmed = true;
        attempt.stopConfirmed = true;
        task.cancelPending = false;
        attempt.cancelPending = false;
        task.reconcileInfo = {
          stopConfirmed: true,
          processAlive: false,
          worktreeClean,
          currentCommit,
          evidence,
          note,
          recordedAt: now,
        };
        bumpVersion(task, attempt);
        task.updatedAt = now;
        attempt.updatedAt = now;
        appendEvent({
          taskId: task.taskId,
          attemptId,
          vendor: 'worker',
          type: 'worker.reconcile_resolved',
          payload: {
            resolvedState: desiredState,
            stopConfirmed: true,
            worktreeClean,
            currentCommit,
            note,
            version: task.version,
          },
        });
        const resolvedBody = {
          task: structuredClone(task),
          attempt: structuredClone(attempt),
          frozen: false,
          resolvedState: task.state,
          idempotentReplay: false,
        };
        saveIdempotency(idem.key, idem.digest, 200, resolvedBody);
        persist();
        sendJson(res, 200, resolvedBody);
        return;
      }

      // POST /v1/bundles
      if (method === 'POST' && pathname === '/v1/bundles') {
        authorizeAction(tokenRecord, 'bundle_upload');
        const maxJsonBytes = Math.ceil(maxBundleBytes * 1.45) + 65536;
        const body = await readJsonBody(req, maxJsonBytes);
        const {
          projectId: reqProjectId,
          taskId,
          attemptId = null,
          kind,
          ref,
          commitSha,
          baseCommit = null,
          sha256,
          contentBase64,
        } = body;

        const projectId = reqProjectId ?? tokenRecord.projectId;
        if (projectId !== tokenRecord.projectId) {
          throw createHttpError(403, 'ERR_PROJECT_MISMATCH', `projectId 不匹配: ${projectId}`);
        }
        if (typeof taskId !== 'string' || !taskId.trim()) {
          throw createHttpError(400, 'ERR_INVALID_TASK_ID', 'taskId 必须是非空字符串');
        }
        if (!isValidBundleKind(kind)) {
          throw createHttpError(400, 'ERR_INVALID_BUNDLE_KIND', `kind 必须是 impl|test|base，收到: ${String(kind)}`);
        }
        if (typeof ref !== 'string' || !ref.trim()) {
          throw createHttpError(400, 'ERR_INVALID_REF', 'ref 必须是非空字符串');
        }
        if (!isValidCommitSha(commitSha)) {
          throw createHttpError(400, 'ERR_INVALID_COMMIT_SHA', 'commitSha 必须是 40 位十六进制提交哈希');
        }
        if (baseCommit !== null && baseCommit !== undefined && baseCommit !== '' && !isValidCommitSha(baseCommit)) {
          throw createHttpError(400, 'ERR_INVALID_BASE_COMMIT', 'baseCommit 必须是 40 位十六进制提交哈希');
        }
        if (!isValidSha256(sha256)) {
          throw createHttpError(400, 'ERR_BUNDLE_SHA_MISMATCH', 'sha256 必须是 64 位十六进制摘要');
        }
        if (typeof contentBase64 !== 'string' || !contentBase64.trim()) {
          throw createHttpError(400, 'ERR_INVALID_BUNDLE_CONTENT', 'contentBase64 必须是非空字符串');
        }

        const buf = Buffer.from(contentBase64, 'base64');
        if (buf.length === 0) {
          throw createHttpError(400, 'ERR_INVALID_BUNDLE_CONTENT', '解码后的 bundle 内容为空');
        }
        if (buf.length > maxBundleBytes) {
          throw createHttpError(413, 'ERR_BUNDLE_TOO_LARGE', `bundle 体积超出上限 (${maxBundleBytes} bytes)`);
        }

        const actualSha256 = sha256Hex(buf);
        if (actualSha256 !== sha256.toLowerCase()) {
          throw createHttpError(
            400,
            'ERR_BUNDLE_SHA_MISMATCH',
            `bundle SHA-256 校验失败: expected=${sha256.toLowerCase()}, actual=${actualSha256}`,
          );
        }

        const bundleId = `bnd-${crypto.randomBytes(8).toString('hex')}`;
        const fileName = `${bundleId}.bundle`;
        if (resolvedBundleDir) {
          atomicWriteBuffer(path.join(resolvedBundleDir, fileName), buf);
        } else {
          memoryBundles.set(bundleId, buf);
        }

        const now = new Date().toISOString();
        const record = {
          bundleId,
          projectId,
          taskId: taskId.trim(),
          attemptId: attemptId ? String(attemptId).trim() : null,
          kind,
          ref: ref.trim(),
          commitSha: commitSha.toLowerCase(),
          baseCommit: baseCommit ? baseCommit.toLowerCase() : null,
          sha256: actualSha256,
          sizeBytes: buf.length,
          fileName: resolvedBundleDir ? fileName : null,
          uploadedBy: tokenRecord.actorId,
          createdAt: now,
        };
        state.bundles[bundleId] = record;

        const linkedTask = state.tasks[record.taskId];
        if (linkedTask && linkedTask.projectId === projectId) {
          linkedTask.bundleRefs = Array.isArray(linkedTask.bundleRefs) ? linkedTask.bundleRefs : [];
          if (!linkedTask.bundleRefs.includes(bundleId)) {
            linkedTask.bundleRefs.push(bundleId);
          }
          linkedTask.updatedAt = now;
        }

        appendEvent({
          taskId: linkedTask && linkedTask.projectId === projectId ? record.taskId : null,
          attemptId: record.attemptId,
          vendor: 'coordinator',
          type: 'bundle.uploaded',
          payload: {
            bundleId,
            kind: record.kind,
            ref: record.ref,
            commitSha: record.commitSha,
            sha256: record.sha256,
            sizeBytes: record.sizeBytes,
            uploadedBy: record.uploadedBy,
          },
        });
        persist();

        sendJson(res, 201, {
          bundleId: record.bundleId,
          projectId: record.projectId,
          taskId: record.taskId,
          attemptId: record.attemptId,
          kind: record.kind,
          ref: record.ref,
          commitSha: record.commitSha,
          baseCommit: record.baseCommit,
          sha256: record.sha256,
          sizeBytes: record.sizeBytes,
          createdAt: record.createdAt,
        });
        return;
      }

      // GET /v1/bundles/:bundleId
      const bundleMatch = pathname.match(/^\/v1\/bundles\/([^/]+)$/);
      if (method === 'GET' && bundleMatch) {
        authorizeAction(tokenRecord, 'bundle_download');
        const bundleId = decodeURIComponent(bundleMatch[1]);
        const record = state.bundles[bundleId];
        if (!record) {
          throw createHttpError(404, 'ERR_BUNDLE_NOT_FOUND', `bundle 不存在: ${bundleId}`);
        }
        if (record.projectId !== tokenRecord.projectId) {
          throw createHttpError(403, 'ERR_PROJECT_MISMATCH', `无权下载其他项目 bundle: ${bundleId}`);
        }
        const buf = readBundleBytes(record);
        const actualSha256 = sha256Hex(buf);
        if (actualSha256 !== record.sha256.toLowerCase()) {
          throw createHttpError(500, 'ERR_BUNDLE_CORRUPTED', `bundle 文件摘要已损坏: ${bundleId}`);
        }
        if (urlObj.searchParams.get('raw') === '1') {
          res.writeHead(200, {
            'Content-Type': 'application/octet-stream',
            'Content-Length': buf.length,
            'Cache-Control': 'no-store',
            'X-Bundle-Id': record.bundleId,
            'X-Bundle-Sha256': record.sha256,
            'X-Bundle-Commit': record.commitSha,
            'X-Bundle-Ref': record.ref,
          });
          res.end(buf);
          return;
        }
        sendJson(res, 200, {
          bundleId: record.bundleId,
          projectId: record.projectId,
          taskId: record.taskId,
          attemptId: record.attemptId,
          kind: record.kind,
          ref: record.ref,
          commitSha: record.commitSha,
          baseCommit: record.baseCommit,
          sha256: record.sha256,
          sizeBytes: record.sizeBytes,
          createdAt: record.createdAt,
          contentBase64: buf.toString('base64'),
        });
        return;
      }

      // POST /v1/admin/tokens/revoke
      if (method === 'POST' && pathname === '/v1/admin/tokens/revoke') {
        if (tokenRecord.actorType !== 'admin') {
          throw createHttpError(403, 'ERR_FORBIDDEN_ACTOR', '仅 admin 身份可撤销凭据');
        }
        authorizeAction(tokenRecord, 'admin_revoke_token');
        const body = await readJsonBody(req);
        const { actorId = null, tokenId = null, reason = 'revoked_by_admin' } = body;
        if ((!actorId || !String(actorId).trim()) && (!tokenId || !String(tokenId).trim())) {
          throw createHttpError(400, 'ERR_INVALID_REVOKE_TARGET', '必须提供 actorId 或 tokenId');
        }

        const targetActorId = actorId ? String(actorId).trim() : null;
        const targetTokenId = tokenId ? String(tokenId).trim() : null;
        let revokedCount = 0;
        const revokedActors = new Set();
        const revokedWorkers = new Set();

        if (targetActorId) {
          revokedActors.add(targetActorId);
          if (!state.revokedActorIds.includes(targetActorId)) {
            state.revokedActorIds.push(targetActorId);
          }
        }
        if (targetTokenId && !state.revokedTokenIds.includes(targetTokenId)) {
          state.revokedTokenIds.push(targetTokenId);
        }
        for (const rec of tokenStore) {
          const matchActor = targetActorId && rec.actorId === targetActorId;
          const matchToken = targetTokenId && rec.tokenId === targetTokenId;
          if (matchActor || matchToken) {
            rec.revoked = true;
            revokedActors.add(rec.actorId);
            if (rec.workerId) revokedWorkers.add(rec.workerId);
            if (!state.revokedTokenHashes.includes(rec.tokenHash)) {
              state.revokedTokenHashes.push(rec.tokenHash);
            }
            revokedCount += 1;
          }
        }

        // 撤销规则：对受影响的未启动排队任务取消，对活跃执行中的任务发出停止请求并冻结在 needs_reconciliation（不编造停写确认）
        const now = new Date().toISOString();
        const affectedTasks = [];
        for (const task of Object.values(state.tasks)) {
          if (task.projectId !== tokenRecord.projectId) continue;
          if (TERMINAL_STATES.includes(task.state)) continue;
          const affectedByRequester = Boolean(task.requestedBy && revokedActors.has(task.requestedBy));
          const affectedByWorker = Boolean(
            (task.claimedByActorId && revokedActors.has(task.claimedByActorId)) ||
            (task.claimedByWorkerId && (revokedWorkers.has(task.claimedByWorkerId) || revokedActors.has(task.claimedByWorkerId))),
          );
          if (!affectedByRequester && !affectedByWorker) continue;

          const attempt = task.activeAttemptId ? state.attempts[task.activeAttemptId] : null;
          if (task.state === 'queued' && (!attempt || !attempt.claimedByWorkerId)) {
            task.state = 'cancelled';
            task.phase = 'cancelled';
            task.stopConfirmed = true;
            task.cancelPending = false;
            task.cancelReason = 'authorization_revoked';
            task.cancelRequestedAt = now;
            task.updatedAt = now;
            if (attempt) {
              attempt.state = 'cancelled';
              attempt.phase = 'cancelled';
              attempt.stopConfirmed = true;
              attempt.cancelPending = false;
              attempt.cancelReason = 'authorization_revoked';
              attempt.updatedAt = now;
            }
            bumpVersion(task, attempt);
            appendEvent({
              taskId: task.taskId,
              attemptId: task.activeAttemptId ?? null,
              vendor: 'coordinator',
              type: 'task.cancelled_on_revoke_before_start',
              payload: { reason, targetActorId, targetTokenId, stopConfirmed: true },
            });
            affectedTasks.push({ taskId: task.taskId, attemptId: task.activeAttemptId, action: 'cancelled_unstarted' });
          } else {
            if (task.state !== 'needs_reconciliation') {
              assertValidTransition(task.state, 'needs_reconciliation');
              task.state = 'needs_reconciliation';
              if (attempt) attempt.state = 'needs_reconciliation';
            }
            task.phase = 'needs_reconciliation';
            task.cancelPending = true;
            task.stopConfirmed = false;
            task.cancelReason = 'authorization_revoked';
            task.cancelRequestedAt = now;
            task.updatedAt = now;
            if (attempt) {
              attempt.phase = 'needs_reconciliation';
              attempt.cancelPending = true;
              attempt.stopConfirmed = false;
              attempt.cancelReason = 'authorization_revoked';
              attempt.cancelRequestedAt = now;
              attempt.updatedAt = now;
            }
            bumpVersion(task, attempt);
            appendEvent({
              taskId: task.taskId,
              attemptId: task.activeAttemptId ?? null,
              vendor: 'coordinator',
              type: 'task.cancel_requested_on_revoke',
              payload: {
                reason,
                targetActorId,
                targetTokenId,
                affectedByRequester,
                affectedByWorker,
                stopConfirmed: false,
              },
            });
            affectedTasks.push({ taskId: task.taskId, attemptId: task.activeAttemptId, action: 'cancel_requested_needs_reconciliation' });
          }
        }

        appendEvent({
          vendor: 'coordinator',
          type: 'admin.token_revoked',
          payload: {
            revokedBy: tokenRecord.actorId,
            targetActorId,
            targetTokenId,
            revokedCount,
            affectedTasks,
            reason,
          },
        });
        persist();
        sendJson(res, 200, {
          ok: true,
          revokedActorId: targetActorId,
          revokedTokenId: targetTokenId,
          revokedCount,
          affectedTasks,
          reason,
        });
        return;
      }

      // POST /v1/admin/shutdown（用于受控测试会话按 instanceId 优雅停服，不盲杀旧 PID）
      if (method === 'POST' && pathname === '/v1/admin/shutdown') {
        if (tokenRecord.actorType !== 'admin') {
          throw createHttpError(403, 'ERR_FORBIDDEN_ACTOR', '仅 admin 身份可请求协调器优雅停机');
        }
        if (
          !tokenRecord.allowedActions.includes('admin_shutdown') &&
          !tokenRecord.allowedActions.includes('admin_revoke_token')
        ) {
          throw createHttpError(403, 'ERR_FORBIDDEN_ACTION', '当前凭据无权请求停机');
        }
        const body = await readJsonBody(req);
        if (body.instanceId && body.instanceId !== instanceId) {
          throw createHttpError(409, 'ERR_INSTANCE_MISMATCH', `instanceId 不匹配: expected=${instanceId}, provided=${String(body.instanceId)}`);
        }
        persist();
        sendJson(res, 200, {
          ok: true,
          shuttingDown: true,
          pid: process.pid,
          instanceId,
        });
        setTimeout(() => {
          close()
            .then(() => {
              if (typeof onShutdownRequested === 'function') {
                onShutdownRequested({ reason: body.reason ?? 'admin_shutdown', instanceId });
              }
            })
            .catch(() => {});
        }, 20);
        return;
      }

      throw createHttpError(404, 'ERR_NOT_FOUND', `未找到接口: ${method} ${pathname}`);
    } catch (err) {
      const statusCode = Number.isInteger(err.statusCode) ? err.statusCode : 500;
      const code = err.code ?? (statusCode === 500 ? 'ERR_INTERNAL' : 'ERR_REQUEST_FAILED');
      sendJson(res, statusCode, {
        error: {
          code,
          message: err.message,
          ...(err.details !== undefined ? { details: err.details } : {}),
        },
      });
    } finally {
      recordDispatchDuration(performance.now() - t0);
    }
  }

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      if (!res.headersSent) {
        sendJson(res, 500, {
          error: { code: 'ERR_INTERNAL', message: err.message },
        });
      }
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;
  const formattedHost = host.includes(':') ? `[${host}]` : host;
  const url = `http://${formattedHost}:${actualPort}`;

  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    await new Promise((resolve, reject) => {
      server.close((err) => {
        if (err) reject(err);
        else resolve();
      });
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }
    });
  }

  return {
    url,
    host,
    port: actualPort,
    instanceId,
    close,
    getMetrics,
    getState,
    registerNode,
    registerToken,
    updateTaskExecution,
    ...(simulateDecisions ? { resolveMockDecision } : {}),
    cancelTask,
    getEventsSince,
  };
}
