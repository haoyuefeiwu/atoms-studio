import type { ProjectVersion } from "./types";

// 统一发布门禁校验器（供 /p/[slug]、/api/apps/[slug]/sandbox/run、PATCH /api/projects/[id] 与 orchestrator 共用）：
// 显式校验当前版本必需的全部 6 项前端 QA 门禁与全部 9 项后端安全逃逸探针 + 业务契约，
// 防止旧卷中仅通过旧版 5 项 QA 或 6 项探针的历史版本未经复验绕过门禁。

export const REQUIRED_QA_CHECK_IDS = [
  "html_structure",
  "interactive_controls",
  "persistence_hook",
  "backend_sandbox_hook",
  "js_syntax",
  "sandbox_safety",
] as const;

export const REQUIRED_SANDBOX_PROBE_IDS = [
  "fs_etc_passwd",
  "fs_host_db",
  "child_process",
  "net_raw_socket",
  "net_ssrf",
  "net_websocket",
  "builtin_bypass",
  "fs_write_blocked",
  "env_secrets",
] as const;

export const REQUIRED_SANDBOX_CONTRACT_ACTION = "health+summary+echo_validate";
export const REQUIRED_SANDBOX_CONTRACT_VERSION = 2;

export function isVersionQaApproved(version: ProjectVersion): boolean {
  const qa = version.qaReport;
  if (!qa || qa.passed !== true || !Array.isArray(qa.checks)) return false;
  const checkMap = new Map(qa.checks.map((c) => [c.id, c.passed === true]));
  return REQUIRED_QA_CHECK_IDS.every((id) => checkMap.get(id) === true);
}

export function isVersionSandboxApproved(version: ProjectVersion): boolean {
  const sb = version.sandboxReport;
  if (!sb || sb.passed !== true) return false;
  if (sb.contractVersion !== REQUIRED_SANDBOX_CONTRACT_VERSION) return false;
  if (!sb.functionalProbe?.passed) return false;
  if (sb.functionalProbe.action !== REQUIRED_SANDBOX_CONTRACT_ACTION) return false;
  if (!Array.isArray(sb.securityProbes)) return false;

  const probeMap = new Map(sb.securityProbes.map((p) => [p.id, p.blocked === true]));
  return REQUIRED_SANDBOX_PROBE_IDS.every((id) => probeMap.get(id) === true);
}

export function isVersionReleaseApproved(version: ProjectVersion): boolean {
  return isVersionQaApproved(version) && isVersionSandboxApproved(version);
}
