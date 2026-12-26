import { CodexAdapter, probeCodex } from './codex-adapter.mjs';
import { ClaudeAdapter, probeClaude } from './claude-adapter.mjs';
import { OpenCodeAdapter, probeOpenCode } from './opencode-adapter.mjs';

export {
  CodexAdapter,
  ClaudeAdapter,
  OpenCodeAdapter,
  probeCodex,
  probeClaude,
  probeOpenCode,
};

/**
 * 统一只读探测本机 Codex、Claude Code、OpenCode 的可用性与能力摘要。
 * 薄门面封装：不引入插件框架，不修改任何全局配置。
 */
export function probeTools({
  codexPath,
  claudeCommandPath,
  opencodeCommandPath,
  includeOpenCode = true,
  timeoutMs = 20000,
} = {}) {
  const probedAt = new Date().toISOString();
  const codex = safeProbe(() => probeCodex(codexPath ? { codexPath } : {}));
  const claude = safeProbe(() => probeClaude({
    ...(claudeCommandPath ? { commandPath: claudeCommandPath } : {}),
    timeoutMs,
  }));
  const opencode = includeOpenCode
    ? safeProbe(() => probeOpenCode({
        ...(opencodeCommandPath ? { commandPath: opencodeCommandPath } : {}),
        timeoutMs,
      }))
    : { available: false, skipped: true };

  return {
    probedAt,
    platform: process.platform,
    arch: process.arch,
    nodeVersion: process.version,
    tools: {
      codex,
      claude,
      opencode,
    },
    summary: {
      availableVendors: [
        codex.available ? 'codex' : null,
        claude.available ? 'claude-code' : null,
        opencode.available ? 'opencode' : null,
      ].filter(Boolean),
    },
  };
}

function safeProbe(fn) {
  try {
    return fn();
  } catch (err) {
    return {
      available: false,
      error: err?.message ?? String(err),
    };
  }
}
