import crypto from 'node:crypto';
import path from 'node:path';

export const TASK_STATES = Object.freeze([
  'queued',
  'starting',
  'running',
  'waiting_approval',
  'waiting_human',
  'completed',
  'failed',
  'cancelled',
  'needs_reconciliation',
]);

export const TERMINAL_STATES = Object.freeze([
  'completed',
  'failed',
  'cancelled',
]);

export const ACTIVE_WRITER_STATES = Object.freeze([
  'starting',
  'running',
  'waiting_approval',
  'waiting_human',
  'needs_reconciliation',
]);

export const RECONCILE_ON_RESTART_STATES = Object.freeze([
  'starting',
  'running',
  'waiting_approval',
]);

export const READ_ONLY_ACTIONS = Object.freeze([
  'list_nodes',
  'get_task',
  'get_result',
]);

export const DELEGATE_ACTIONS = Object.freeze([
  'list_nodes',
  'delegate',
  'get_task',
  'send_message',
  'get_result',
  'request_human_decision',
]);

export const FORBIDDEN_AGENT_ACTIONS = Object.freeze([
  'approve_delivery',
  'approve_merge',
  'run_arbitrary_command',
]);

export const ACTOR_TYPES = Object.freeze([
  'agent',
  'worker',
  'human',
  'ai_simulator',
  'admin',
]);

export const WORKER_ACTIONS = Object.freeze([
  'worker_heartbeat',
  'worker_claim',
  'worker_progress',
  'worker_deliver',
  'worker_reconcile',
  'bundle_upload',
  'bundle_download',
]);

export const OPERATOR_SIM_ACTIONS = Object.freeze([
  'list_nodes',
  'get_task',
  'get_result',
  'list_decisions',
  'resolve_simulated_decision',
  'bundle_download',
]);

export const ADMIN_ACTIONS = Object.freeze([
  'admin_revoke_token',
  'admin_shutdown',
  'list_nodes',
  'get_task',
  'get_result',
  'list_decisions',
]);

export const EXECUTOR_VENDORS = Object.freeze([
  'mock',
  'claude',
  'codex',
  'opencode',
]);

export const SUPPORTED_WORKER_EXECUTORS = Object.freeze([
  'mock',
  'claude',
  'codex',
  'opencode',
]);

export const EXECUTOR_ALIASES = Object.freeze({
  mock: 'mock',
  'mock-executor': 'mock',
  'mock-deterministic': 'mock',
  claude: 'claude',
  'claude-code': 'claude',
  claudecode: 'claude',
  'anthropic-claude': 'claude',
  codex: 'codex',
  'codex-cli': 'codex',
  'openai-codex': 'codex',
  opencode: 'opencode',
  'open-code': 'opencode',
});

export const PROTECTED_FIXTURE_FILES = Object.freeze([
  'tests/caller.test.mjs',
  'fixtures/cases.json',
  'tools/read-marker.mjs',
  '.fleet-marker.json',
]);

export const ATTEMPT_PHASES = Object.freeze([
  'accepted',
  'received_by_node',
  'session_attached',
  'executing',
  'delivered',
  'failed',
  'cancelled',
  'needs_reconciliation',
]);

export const DECISION_POLICIES = Object.freeze([
  'strict_reject',
  'empty_fallback_20',
  'trim_empty_fallback_20',
]);

export const OFFLINE_POLICIES = Object.freeze([
  'reject',
  'queue',
]);

export const BUNDLE_KINDS = Object.freeze([
  'impl',
  'test',
  'base',
]);

export const FORBIDDEN_DECISION_FIELDS = Object.freeze([
  'approveDelivery',
  'approveMerge',
  'grantPermission',
  'toolAllow',
]);

export const PROTECTED_BRANCHES = Object.freeze([
  'main',
  'master',
]);

export const SHA256_PATTERN = /^[0-9a-f]{64}$/i;

const ACTOR_TYPE_SET = new Set(ACTOR_TYPES);
const ATTEMPT_PHASE_SET = new Set(ATTEMPT_PHASES);
const DECISION_POLICY_SET = new Set(DECISION_POLICIES);
const OFFLINE_POLICY_SET = new Set(OFFLINE_POLICIES);
const BUNDLE_KIND_SET = new Set(BUNDLE_KINDS);
const PROTECTED_BRANCH_SET = new Set(PROTECTED_BRANCHES);
const TASK_STATE_SET = new Set(TASK_STATES);
const ACTIVE_WRITER_STATE_SET = new Set(ACTIVE_WRITER_STATES);
const FORBIDDEN_AGENT_ACTION_SET = new Set(FORBIDDEN_AGENT_ACTIONS);

export const ALLOWED_TRANSITIONS = Object.freeze({
  queued: Object.freeze(['starting', 'cancelled', 'failed', 'needs_reconciliation']),
  starting: Object.freeze([
    'running',
    'waiting_approval',
    'waiting_human',
    'completed',
    'failed',
    'cancelled',
    'needs_reconciliation',
  ]),
  running: Object.freeze([
    'waiting_approval',
    'waiting_human',
    'completed',
    'failed',
    'cancelled',
    'needs_reconciliation',
  ]),
  waiting_approval: Object.freeze([
    'running',
    'waiting_human',
    'failed',
    'cancelled',
    'needs_reconciliation',
  ]),
  waiting_human: Object.freeze([
    'running',
    'completed',
    'failed',
    'cancelled',
    'needs_reconciliation',
  ]),
  needs_reconciliation: Object.freeze(['running', 'completed', 'failed', 'cancelled']),
  completed: Object.freeze([]),
  failed: Object.freeze([]),
  cancelled: Object.freeze([]),
});

export const COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/i;

export const FORBIDDEN_DELEGATE_FIELDS = Object.freeze([
  'command',
  'cmd',
  'shell',
  'exec',
  'script',
  'repoPath',
  'absPath',
  'absolutePath',
  'workingDirectory',
  'cwd',
  'worktreePath',
]);

export function isValidTaskState(state) {
  return typeof state === 'string' && TASK_STATE_SET.has(state);
}

export function isActiveWriterState(state) {
  return typeof state === 'string' && ACTIVE_WRITER_STATE_SET.has(state);
}

export function isForbiddenAgentAction(action) {
  return typeof action === 'string' && FORBIDDEN_AGENT_ACTION_SET.has(action);
}

export function isValidActorType(actorType) {
  return typeof actorType === 'string' && ACTOR_TYPE_SET.has(actorType);
}

export function isValidAttemptPhase(phase) {
  return typeof phase === 'string' && ATTEMPT_PHASE_SET.has(phase);
}

export function isValidOfflinePolicy(policy) {
  return typeof policy === 'string' && OFFLINE_POLICY_SET.has(policy);
}

export function isValidBundleKind(kind) {
  return typeof kind === 'string' && BUNDLE_KIND_SET.has(kind);
}

export function isValidSha256(digest) {
  return typeof digest === 'string' && SHA256_PATTERN.test(digest);
}

export function validateDecisionPolicy(policy) {
  if (typeof policy !== 'string' || !DECISION_POLICY_SET.has(policy)) {
    const err = new Error(
      `非法的决定策略: ${String(policy)}（允许值: ${DECISION_POLICIES.join(', ')}）`,
    );
    err.code = 'ERR_INVALID_DECISION_POLICY';
    throw err;
  }
  return policy;
}

export function normalizeExecutorVendor(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  if (!trimmed) return null;
  return Object.prototype.hasOwnProperty.call(EXECUTOR_ALIASES, trimmed)
    ? EXECUTOR_ALIASES[trimmed]
    : null;
}

export function isProtectedBranch(branchName, extraProtected = []) {
  if (typeof branchName !== 'string') return false;
  const trimmed = branchName.trim();
  if (!trimmed) return false;
  const stripped = trimmed.replace(/^refs\/heads\//i, '').toLowerCase();
  if (PROTECTED_BRANCH_SET.has(stripped)) return true;
  if (Array.isArray(extraProtected) && extraProtected.length > 0) {
    for (const item of extraProtected) {
      if (typeof item !== 'string') continue;
      const norm = item.trim().replace(/^refs\/heads\//i, '').toLowerCase();
      if (norm && norm === stripped) return true;
    }
  }
  return false;
}

export function isSafeRelativeFilePath(filePath) {
  if (typeof filePath !== 'string') return false;
  const trimmed = filePath.trim();
  if (!trimmed) return false;
  if (path.isAbsolute(trimmed) || path.win32.isAbsolute(trimmed) || path.posix.isAbsolute(trimmed)) {
    return false;
  }
  if (/^[a-zA-Z]:/.test(trimmed) || trimmed.startsWith('\\\\') || trimmed.startsWith('//')) {
    return false;
  }
  if (/[\x00-\x1f]/.test(trimmed)) return false;
  const normalized = trimmed.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!normalized || normalized.endsWith('/')) return false;
  const segs = normalized.split('/');
  if (segs.some((seg) => seg === '' || seg === '.' || seg === '..' || seg.toLowerCase() === '.git')) {
    return false;
  }
  return true;
}

export function isValidTransition(from, to) {
  if (!isValidTaskState(from) || !isValidTaskState(to)) return false;
  const allowed = ALLOWED_TRANSITIONS[from];
  return Array.isArray(allowed) && allowed.includes(to);
}

export function assertValidTransition(from, to) {
  if (!isValidTaskState(from)) {
    const err = new Error(`非法源任务状态: ${String(from)}`);
    err.code = 'ERR_INVALID_STATE';
    throw err;
  }
  if (!isValidTaskState(to)) {
    const err = new Error(`非法目标任务状态: ${String(to)}`);
    err.code = 'ERR_INVALID_STATE';
    throw err;
  }
  if (!isValidTransition(from, to)) {
    const err = new Error(`不允许的状态迁移: ${from} -> ${to}`);
    err.code = 'ERR_INVALID_TRANSITION';
    throw err;
  }
}

export function isValidCommitSha(sha) {
  return typeof sha === 'string' && COMMIT_SHA_PATTERN.test(sha);
}

export function isSafeRelativeRepoId(repoId) {
  if (typeof repoId !== 'string') return false;
  const trimmed = repoId.trim();
  if (trimmed.length === 0) return false;
  if (path.isAbsolute(trimmed) || path.win32.isAbsolute(trimmed) || path.posix.isAbsolute(trimmed)) {
    return false;
  }
  if (/^[a-zA-Z]:/.test(trimmed) || trimmed.startsWith('\\\\') || trimmed.startsWith('//')) {
    return false;
  }
  const normalized = trimmed.replace(/\\/g, '/');
  if (normalized.split('/').some((seg) => seg === '..' || seg === '.')) {
    return false;
  }
  if (/[\x00-\x1f]/.test(trimmed)) return false;
  return true;
}

function normalizeForCanonical(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return String(value);
    return Object.is(value, -0) ? 0 : value;
  }
  if (typeof value === 'bigint') return value.toString();
  if (Array.isArray(value)) {
    return value.map((item) => normalizeForCanonical(item));
  }
  if (typeof value === 'object') {
    const out = {};
    const keys = Object.keys(value).sort();
    for (const key of keys) {
      const prop = value[key];
      if (prop === undefined || typeof prop === 'function' || typeof prop === 'symbol') {
        continue;
      }
      out[key] = normalizeForCanonical(prop);
    }
    return out;
  }
  return String(value);
}

export function canonicalJson(value) {
  return JSON.stringify(normalizeForCanonical(value));
}

export function computeParamsDigest(params) {
  const canonical = canonicalJson(params ?? null);
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

export function buildIdempotencyKey({ actorId, projectId, action, requestId }) {
  if (typeof actorId !== 'string' || actorId.trim() === '') {
    throw new TypeError('buildIdempotencyKey 需要非空 actorId');
  }
  if (typeof projectId !== 'string' || projectId.trim() === '') {
    throw new TypeError('buildIdempotencyKey 需要非空 projectId');
  }
  if (typeof action !== 'string' || action.trim() === '') {
    throw new TypeError('buildIdempotencyKey 需要非空 action');
  }
  if (typeof requestId !== 'string' || requestId.trim() === '') {
    throw new TypeError('buildIdempotencyKey 需要非空 requestId');
  }
  return JSON.stringify([actorId, projectId, action, requestId]);
}

export function createEvent({
  seq,
  taskId = null,
  attemptId = null,
  vendor = 'coordinator',
  type,
  payload = {},
  raw = null,
  ts = new Date().toISOString(),
}) {
  if (!Number.isInteger(seq) || seq < 1) {
    throw new TypeError('createEvent 需要正整数 seq');
  }
  if (typeof type !== 'string' || type.trim() === '') {
    throw new TypeError('createEvent 需要非空 type');
  }
  return {
    seq,
    ts,
    taskId,
    attemptId,
    vendor,
    type,
    payload,
    raw,
  };
}
