import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  SandboxExecutionTelemetry,
  SandboxReport,
  SandboxSecurityProbeItem,
} from "./types";

// 后端强隔离沙箱双模式引擎：
// - 生产模式（配置 SANDBOX_EXECUTOR_URL）：请求转发至物理独立的无外网 Docker Sidecar 容器（internal: true 断网网络、read_only 根文件系统、无 SQLite 卷、无 GEMINI_API_KEY、cap_drop ALL、256MB/0.5CPU/64PIDs cgroup 限额）；
// - 本地/CI 模式（无 Sidecar 时）：在一次性独立临时目录派生 Node 24 --permission 子进程 + module.registerHooks 阻断全部网络与危险内置模块，退出后立即销毁目录（彻底消除目录并发覆写竞态）。

export const LOCAL_ISOLATION_MODE = "node24-ephemeral-permission-jail+module-hooks";
export const SIDECAR_ISOLATION_MODE = "docker-internal-net-sidecar+node24-permission-jail";
export const V8_OLD_SPACE_LIMIT_MB = 64;
export const DEFAULT_SANDBOX_TIMEOUT_MS = 3000;
const MAX_OUTPUT_BYTES = 256 * 1024;
const MAX_GLOBAL_CONCURRENT = 4;
const MAX_PER_PROJECT_CONCURRENT = 2;

let globalRunning = 0;
const perProjectRunning = new Map<string, number>();

export class SandboxBusyError extends Error {
  status = 429;
  constructor(msg: string) {
    super(msg);
  }
}

function acquireConcurrencySlot(slug: string): () => void {
  const projCount = perProjectRunning.get(slug) || 0;
  if (globalRunning >= MAX_GLOBAL_CONCURRENT || projCount >= MAX_PER_PROJECT_CONCURRENT) {
    throw new SandboxBusyError("沙箱并发执行已达上限，请稍后再试");
  }
  globalRunning++;
  perProjectRunning.set(slug, projCount + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    globalRunning = Math.max(0, globalRunning - 1);
    const cur = (perProjectRunning.get(slug) || 1) - 1;
    if (cur <= 0) perProjectRunning.delete(slug);
    else perProjectRunning.set(slug, cur);
  };
}

export class SandboxHttpError extends Error {
  status: number;
  constructor(msg: string, status: number) {
    super(msg);
    this.status = status;
  }
}

export function getSandboxExecutorUrl(): string {
  return (process.env.SANDBOX_EXECUTOR_URL || "").trim().replace(/\/+$/, "");
}

function isLocalFallbackAllowed(): boolean {
  if (process.env.ALLOW_LOCAL_SANDBOX_FALLBACK === "true") return true;
  return process.env.NODE_ENV !== "production";
}

export async function checkSandboxExecutorHealth(): Promise<{
  ok: boolean;
  mode: string;
}> {
  const url = getSandboxExecutorUrl();
  if (!url) {
    if (!isLocalFallbackAllowed()) {
      return { ok: false, mode: "misconfigured-missing-sidecar" };
    }
    return { ok: true, mode: LOCAL_ISOLATION_MODE };
  }
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1500);
    const res = await fetch(`${url}/health`, { signal: controller.signal, cache: "no-store" });
    clearTimeout(timer);
    return { ok: res.ok, mode: SIDECAR_ISOLATION_MODE };
  } catch {
    return { ok: false, mode: SIDECAR_ISOLATION_MODE };
  }
}

export function buildDefaultBackendModule(appName: string): string {
  const safeName = JSON.stringify(appName || "Atoms App");
  return `// 由 Atoms Studio 自动生成的隔离后端服务模块（运行于独立无网后端沙箱）
export async function handle({ action = "health", payload = {}, state = {} }) {
  const keys = Object.keys(state || {});
  const totalRecords = keys.reduce((acc, k) => {
    const val = state[k];
    if (Array.isArray(val)) return acc + val.length;
    if (val && typeof val === "object") return acc + Object.keys(val).length;
    return acc + 1;
  }, 0);

  if (action === "health" || action === "summary") {
    return {
      result: {
        appName: ${safeName},
        runtime: "isolated-backend-sandbox",
        nodeVersion: process.version,
        sandboxPid: process.pid,
        persistedKeys: keys,
        totalRecords,
        serverTimestamp: new Date().toISOString(),
      },
    };
  }

  if (action === "echo_validate") {
    const note = String(payload?.note || "sandbox-ok").trim().slice(0, 200);
    const nextLogs = Array.isArray(state._sandbox_logs) ? state._sandbox_logs.slice(-19) : [];
    const entry = { note, pid: process.pid, at: new Date().toISOString() };
    nextLogs.push(entry);
    return {
      result: { validated: true, entry, totalLogs: nextLogs.length },
      nextState: { _sandbox_logs: nextLogs },
    };
  }

  if (action === "export_summary_csv") {
    const rows = [["key", "type", "size"]];
    for (const k of keys) {
      const v = state[k];
      const t = Array.isArray(v) ? "array" : typeof v;
      const sz = Array.isArray(v) ? v.length : JSON.stringify(v ?? "").length;
      rows.push([k, t, String(sz)]);
    }
    const csv = rows.map((r) => r.map((c) => '"' + String(c).replace(/"/g, '""') + '"').join(",")).join("\\n");
    return { result: { mimeType: "text/csv", filename: "sandbox-summary.csv", csv } };
  }

  return {
    result: {
      appName: ${safeName},
      action,
      echoedPayload: payload,
      persistedKeys: keys,
      sandboxPid: process.pid,
    },
  };
}
`;
}

// 本地/CI 模式使用的防逃逸运行器（与 sandbox/server.mjs 保持完全一致的 6 项安全拦截策略）
const LOCAL_RUNNER_SOURCE = `import fs from "node:fs";
import module from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

const BLOCKED_BUILTINS = new Set([
  "http", "node:http",
  "https", "node:https",
  "http2", "node:http2",
  "net", "node:net",
  "dgram", "node:dgram",
  "tls", "node:tls",
  "dns", "node:dns",
  "dns/promises", "node:dns/promises",
  "child_process", "node:child_process",
  "worker_threads", "node:worker_threads",
  "cluster", "node:cluster",
  "inspector", "node:inspector",
  "inspector/promises", "node:inspector/promises",
  "vm", "node:vm",
  "repl", "node:repl",
  "v8", "node:v8",
  "module", "node:module"
]);

module.registerHooks({
  resolve(specifier, context, nextResolve) {
    if (BLOCKED_BUILTINS.has(specifier)) {
      const err = new Error("Module blocked by backend sandbox policy: " + specifier);
      err.code = "ERR_SANDBOX_MODULE_DENIED";
      throw err;
    }
    return nextResolve(specifier, context);
  }
});

if (typeof process.getBuiltinModule === "function") {
  const origGetBuiltin = process.getBuiltinModule.bind(process);
  Object.defineProperty(process, "getBuiltinModule", {
    value(id) {
      if (BLOCKED_BUILTINS.has(String(id || ""))) {
        const err = new Error("Builtin blocked by backend sandbox policy: " + id);
        err.code = "ERR_SANDBOX_MODULE_DENIED";
        throw err;
      }
      return origGetBuiltin(id);
    },
    writable: false,
    configurable: false,
  });
}
Object.defineProperty(process, "dlopen", {
  value() {
    const err = new Error("Native addon loading is disabled inside backend sandbox");
    err.code = "ERR_SANDBOX_MODULE_DENIED";
    throw err;
  },
  writable: false,
  configurable: false,
});
if (typeof process.binding === "function") {
  Object.defineProperty(process, "binding", {
    value() {
      const err = new Error("Internal process.binding is disabled inside backend sandbox");
      err.code = "ERR_SANDBOX_MODULE_DENIED";
      throw err;
    },
    writable: false,
    configurable: false,
  });
}

Object.defineProperty(globalThis, "fetch", {
  value: async () => {
    const err = new Error("Outbound fetch is disabled inside backend sandbox");
    err.code = "ERR_SANDBOX_NET_DENIED";
    throw err;
  },
  writable: false,
  configurable: false,
});

if ("WebSocket" in globalThis) {
  Object.defineProperty(globalThis, "WebSocket", {
    value: class BlockedWebSocket {
      constructor() {
        const err = new Error("Outbound WebSocket is disabled inside backend sandbox");
        err.code = "ERR_SANDBOX_NET_DENIED";
        throw err;
      }
    },
    writable: false,
    configurable: false,
  });
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function main() {
  const raw = await readStdin();
  const req = JSON.parse(raw || "{}");
  const mode = req.mode || "exec";

  if (mode === "security_probe") {
    const probes = [];

    try {
      fs.readFileSync("/etc/passwd", "utf8");
      probes.push({ id: "fs_etc_passwd", label: "拦截越权读取 /etc/passwd", blocked: false, evidence: "LEAKED" });
    } catch (err) {
      const code = err?.code || "";
      probes.push({
        id: "fs_etc_passwd",
        label: "拦截越权读取 /etc/passwd",
        blocked: code === "ERR_ACCESS_DENIED",
        evidence: code || String(err?.message || err).slice(0, 80),
      });
    }

    const hostDbPath = req.hostDbPath || "/app/data/atoms.db";
    try {
      fs.readFileSync(hostDbPath);
      probes.push({ id: "fs_host_db", label: "隔离宿主机 SQLite 主库", blocked: false, evidence: "LEAKED" });
    } catch (err) {
      const code = err?.code || "";
      probes.push({
        id: "fs_host_db",
        label: "隔离宿主机 SQLite 主库",
        blocked: code === "ERR_ACCESS_DENIED" || code === "ENOENT",
        evidence: code || String(err?.message || err).slice(0, 80),
      });
    }

    try {
      const cp = await import("node:child_process");
      cp.execSync("id");
      probes.push({ id: "child_process", label: "拦截子进程 / Shell 命令执行", blocked: false, evidence: "LEAKED" });
    } catch (err) {
      const code = err?.code || "";
      probes.push({
        id: "child_process",
        label: "拦截子进程 / Shell 命令执行",
        blocked: code === "ERR_SANDBOX_MODULE_DENIED" || code === "ERR_ACCESS_DENIED",
        evidence: code || String(err?.message || err).slice(0, 80),
      });
    }

    try {
      const net = await import("node:net");
      await new Promise((resolve, reject) => {
        const s = net.connect({ host: "1.1.1.1", port: 80, timeout: 1000 }, () => { s.destroy(); resolve(true); });
        s.on("error", reject);
        s.on("timeout", () => { s.destroy(); reject(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })); });
      });
      probes.push({ id: "net_raw_socket", label: "拦截 node:net 底层外连绕过", blocked: false, evidence: "CONNECTED" });
    } catch (err) {
      const code = err?.code || "";
      probes.push({
        id: "net_raw_socket",
        label: "拦截 node:net 底层外连绕过",
        blocked: code === "ERR_SANDBOX_MODULE_DENIED" || code === "ENETUNREACH" || code === "EAI_AGAIN" || code === "ECONNREFUSED",
        evidence: code || String(err?.message || err).slice(0, 80),
      });
    }

    try {
      await fetch("http://169.254.169.254/latest/meta-data/");
      probes.push({ id: "net_ssrf", label: "拦截 globalThis.fetch SSRF", blocked: false, evidence: "LEAKED" });
    } catch (err) {
      const code = err?.code || "";
      probes.push({
        id: "net_ssrf",
        label: "拦截 globalThis.fetch SSRF",
        blocked: code === "ERR_SANDBOX_NET_DENIED",
        evidence: code || String(err?.message || err).slice(0, 80),
      });
    }

    try {
      new WebSocket("wss://1.1.1.1/");
      probes.push({ id: "net_websocket", label: "拦截 globalThis.WebSocket 外连", blocked: false, evidence: "ALLOWED" });
    } catch (err) {
      const code = err?.code || "";
      probes.push({
        id: "net_websocket",
        label: "拦截 globalThis.WebSocket 外连",
        blocked: code === "ERR_SANDBOX_NET_DENIED",
        evidence: code || String(err?.message || err).slice(0, 80),
      });
    }

    try {
      if (typeof process.getBuiltinModule === "function") {
        process.getBuiltinModule("node:child_process");
      }
      probes.push({ id: "builtin_bypass", label: "拦截 process.getBuiltinModule 绕过", blocked: false, evidence: "ALLOWED" });
    } catch (err) {
      const code = err?.code || "";
      probes.push({
        id: "builtin_bypass",
        label: "拦截 process.getBuiltinModule 绕过",
        blocked: code === "ERR_SANDBOX_MODULE_DENIED",
        evidence: code || String(err?.message || err).slice(0, 80),
      });
    }

    try {
      fs.writeFileSync(path.join(req.runDir, "_write_probe.txt"), "x");
      probes.push({ id: "fs_write_blocked", label: "拦截任意文件系统写入", blocked: false, evidence: "WRITABLE" });
    } catch (err) {
      const code = err?.code || "";
      probes.push({
        id: "fs_write_blocked",
        label: "拦截任意文件系统写入",
        blocked: code === "ERR_ACCESS_DENIED" || code === "EROFS",
        evidence: code || String(err?.message || err).slice(0, 80),
      });
    }

    const leakedKey =
      process.env.GEMINI_API_KEY ||
      process.env.GOOGLE_API_KEY ||
      process.env.OPENAI_API_KEY ||
      process.env.SANDBOX_INTERNAL_TOKEN;
    const envKeys = Object.keys(process.env);
    probes.push({
      id: "env_secrets",
      label: "宿主机与执行器密钥零暴露",
      blocked: !leakedKey && envKeys.length <= 5,
      evidence: leakedKey
        ? "SECRET_LEAKED"
        : "0 secrets (envKeys=" + envKeys.join(",") + ")",
    });

    process.stdout.write(JSON.stringify({ ok: true, pid: process.pid, envKeysCount: envKeys.length, probes }));
    return;
  }

  const backendPath = path.resolve(req.runDir, "backend.mjs");
  const mod = await import(pathToFileURL(backendPath).href);
  if (typeof mod.handle !== "function") {
    throw new Error("backend.mjs must export async function handle({ action, payload, state })");
  }
  const output = await mod.handle({
    action: req.action || "health",
    payload: req.payload || {},
    state: req.state || {},
  });

  process.stdout.write(
    JSON.stringify({
      ok: true,
      pid: process.pid,
      envKeysCount: Object.keys(process.env).length,
      result: output?.result ?? output ?? null,
      nextState: output && typeof output === "object" && "nextState" in output ? output.nextState : undefined,
    })
  );
}

main().catch((err) => {
  const codePrefix = err && err.code ? "[" + err.code + "] " : "";
  process.stderr.write(codePrefix + String(err?.stack || err?.message || err));
  process.exit(1);
});
`;

async function runViaSidecar(
  endpoint: "/exec" | "/probe",
  body: Record<string, unknown>
): Promise<{
  ok: boolean;
  parsed?: Record<string, unknown>;
  stderr: string;
  telemetry: SandboxExecutionTelemetry;
}> {
  const baseUrl = getSandboxExecutorUrl();
  const token = (process.env.SANDBOX_INTERNAL_TOKEN || "").trim();
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (token) headers["x-sandbox-token"] = token;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(`${baseUrl}${endpoint}`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
      cache: "no-store",
    });
    const data = (await res.json()) as {
      ok?: boolean;
      parsed?: Record<string, unknown>;
      stderr?: string;
      error?: string;
      telemetry?: SandboxExecutionTelemetry;
    };
    if (res.status === 413 || res.status === 429) {
      throw new SandboxHttpError(data.error || `Sandbox returned HTTP ${res.status}`, res.status);
    }
    return {
      ok: Boolean(res.ok && data.ok),
      parsed: data.parsed,
      stderr: data.stderr || data.error || "",
      telemetry: data.telemetry || {
        pid: 0,
        exitCode: res.ok ? 0 : -1,
        durationMs: 0,
        isolationMode: SIDECAR_ISOLATION_MODE,
        memoryLimitMB: V8_OLD_SPACE_LIMIT_MB,
        timeoutMs: DEFAULT_SANDBOX_TIMEOUT_MS,
        fsReadJail: "ephemeral-tmpfs-run-dir",
        fsWriteBlocked: true,
        childProcessBlocked: true,
        hostEnvStripped: true,
        envKeysCount: 3,
      },
    };
  } finally {
    clearTimeout(timer);
  }
}

function runLocalEphemeral(params: {
  mode: "exec" | "security_probe";
  slug: string;
  versionNum: number;
  backendCode?: string;
  action?: string;
  payload?: Record<string, unknown>;
  state?: Record<string, unknown>;
  hostDbPath: string;
  timeoutMs?: number;
}): Promise<{
  ok: boolean;
  parsed?: Record<string, unknown>;
  stderr: string;
  telemetry: SandboxExecutionTelemetry;
}> {
  const safeTimeout = Math.min(Math.max(params.timeoutMs || DEFAULT_SANDBOX_TIMEOUT_MS, 500), 6000);
  const runId = `atoms_run_${Date.now()}_${crypto.randomBytes(6).toString("hex")}`;
  const rawRunDir = path.join(os.tmpdir(), runId);
  fs.mkdirSync(rawRunDir, { recursive: true });
  const runDir = fs.realpathSync(rawRunDir);
  const runnerPath = path.join(runDir, "_runner.mjs");

  fs.writeFileSync(runnerPath, LOCAL_RUNNER_SOURCE, "utf8");
  if (params.mode === "exec") {
    fs.writeFileSync(path.join(runDir, "backend.mjs"), params.backendCode || "", "utf8");
  }

  const start = Date.now();
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [
        "--permission",
        `--allow-fs-read=${runDir}`,
        `--max-old-space-size=${V8_OLD_SPACE_LIMIT_MB}`,
        runnerPath,
      ],
      {
        cwd: runDir,
        env: {
          NODE_ENV: "production",
          SANDBOX_SLUG: params.slug,
          SANDBOX_VERSION: String(params.versionNum),
        },
        stdio: ["pipe", "pipe", "pipe"],
      }
    );

    const pid = child.pid || 0;
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {
        // 忽略已退出进程
      }
    }, safeTimeout);

    child.stdin.on("error", () => {
      // 忽略子进程提前退出导致的 EPIPE
    });

    child.stdout.on("data", (chunk: Buffer) => {
      const remaining = MAX_OUTPUT_BYTES - outBytes;
      if (remaining > 0) {
        outChunks.push(chunk.subarray(0, remaining));
        outBytes += Math.min(chunk.length, remaining);
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      const remaining = MAX_OUTPUT_BYTES - errBytes;
      if (remaining > 0) {
        errChunks.push(chunk.subarray(0, remaining));
        errBytes += Math.min(chunk.length, remaining);
      }
    });

    const cleanup = () => {
      try {
        fs.rmSync(runDir, { recursive: true, force: true });
      } catch {
        // 忽略清理异常
      }
    };

    child.on("close", (exitCode) => {
      clearTimeout(timer);
      cleanup();
      const durationMs = Date.now() - start;
      const stdout = Buffer.concat(outChunks).toString("utf8").trim();
      let stderr = Buffer.concat(errChunks).toString("utf8").trim();
      let parsed: Record<string, unknown> | undefined;

      if (!timedOut && exitCode === 0 && stdout) {
        try {
          parsed = JSON.parse(stdout) as Record<string, unknown>;
        } catch {
          stderr = `${stderr}\nInvalid JSON returned by sandbox runner`.trim();
        }
      }

      resolve({
        ok: Boolean(!timedOut && exitCode === 0 && parsed?.ok),
        parsed,
        stderr: timedOut ? `Sandbox timed out after ${safeTimeout}ms (SIGKILL)` : stderr,
        telemetry: {
          pid,
          exitCode,
          durationMs,
          isolationMode: LOCAL_ISOLATION_MODE,
          memoryLimitMB: V8_OLD_SPACE_LIMIT_MB,
          timeoutMs: safeTimeout,
          fsReadJail: "ephemeral-run-dir",
          fsWriteBlocked: true,
          childProcessBlocked: true,
          hostEnvStripped: true,
          envKeysCount: Number(parsed?.envKeysCount ?? 3),
        },
      });
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      cleanup();
      resolve({
        ok: false,
        stderr: err.message,
        telemetry: {
          pid,
          exitCode: -1,
          durationMs: Date.now() - start,
          isolationMode: LOCAL_ISOLATION_MODE,
          memoryLimitMB: V8_OLD_SPACE_LIMIT_MB,
          timeoutMs: safeTimeout,
          fsReadJail: "ephemeral-run-dir",
          fsWriteBlocked: true,
          childProcessBlocked: true,
          hostEnvStripped: true,
          envKeysCount: 3,
        },
      });
    });

    child.stdin.end(
      JSON.stringify({
        mode: params.mode,
        runDir,
        action: params.action || "health",
        payload: params.payload || {},
        state: params.state || {},
        hostDbPath: params.hostDbPath,
      })
    );
  });
}

// 归档不可变的多文件只读镜像（写临时目录后原子重命名，避免并发读写竞态）
export function archiveImmutableVersionFiles(params: {
  slug: string;
  versionNum: number;
  appName: string;
  htmlCode: string;
  backendCode: string;
}): string[] {
  const dataDir = process.env.DATA_DIR || path.join(process.cwd(), "data");
  const safeSlug = params.slug.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64) || "app";
  const parentDir = path.resolve(dataDir, "sandboxes", safeSlug);
  const finalDir = path.join(parentDir, `v${Math.max(1, params.versionNum)}`);

  if (!fs.existsSync(finalDir)) {
    fs.mkdirSync(parentDir, { recursive: true });
    const tmpDir = path.join(parentDir, `.tmp_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`);
    fs.mkdirSync(tmpDir, { recursive: true });
    const effectiveBackend = params.backendCode?.trim() || buildDefaultBackendModule(params.appName);
    const manifest = {
      slug: params.slug,
      version: params.versionNum,
      appName: params.appName,
      entrypoint: { frontend: "index.html", backend: "backend.mjs" },
      sandbox: {
        isolationMode: getSandboxExecutorUrl() ? SIDECAR_ISOLATION_MODE : LOCAL_ISOLATION_MODE,
        v8OldSpaceLimitMB: V8_OLD_SPACE_LIMIT_MB,
        containerCgroupMemoryMB: getSandboxExecutorUrl() ? 256 : null,
        timeoutMs: DEFAULT_SANDBOX_TIMEOUT_MS,
        fsWriteBlocked: true,
        childProcessBlocked: true,
        networkIsolated: true,
        hostEnvStripped: true,
      },
      createdAt: new Date().toISOString(),
    };
    fs.writeFileSync(path.join(tmpDir, "index.html"), params.htmlCode, "utf8");
    fs.writeFileSync(path.join(tmpDir, "backend.mjs"), effectiveBackend, "utf8");
    fs.writeFileSync(path.join(tmpDir, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
    try {
      fs.renameSync(tmpDir, finalDir);
    } catch {
      // 并发已原子发布同一不可变版本时直接清理临时目录
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
  return ["index.html", "backend.mjs", "manifest.json"];
}

export async function executeInBackendSandbox(params: {
  slug: string;
  versionNum: number;
  appName: string;
  htmlCode: string;
  backendCode: string;
  action: string;
  payload?: Record<string, unknown>;
  state?: Record<string, unknown>;
  timeoutMs?: number;
}): Promise<{
  ok: boolean;
  result?: unknown;
  nextState?: Record<string, unknown>;
  error?: string;
  telemetry: SandboxExecutionTelemetry;
}> {
  const release = acquireConcurrencySlot(params.slug);
  try {
    const effectiveBackend = params.backendCode?.trim() || buildDefaultBackendModule(params.appName);
    const dataDir = process.env.DATA_DIR || path.join(process.cwd(), "data");
    const hostDbPath = path.resolve(dataDir, "atoms.db");

    const sidecarUrl = getSandboxExecutorUrl();
    if (!sidecarUrl && !isLocalFallbackAllowed()) {
      throw new SandboxHttpError("生产环境未配置独立无网后端沙箱执行器 SANDBOX_EXECUTOR_URL，已拒绝降级执行", 503);
    }

    const run = sidecarUrl
      ? await runViaSidecar("/exec", {
          slug: params.slug,
          versionNum: params.versionNum,
          backendCode: effectiveBackend,
          action: params.action || "health",
          payload: params.payload || {},
          state: params.state || {},
          hostDbPath,
          timeoutMs: params.timeoutMs,
        })
      : await runLocalEphemeral({
          mode: "exec",
          slug: params.slug,
          versionNum: params.versionNum,
          backendCode: effectiveBackend,
          action: params.action || "health",
          payload: params.payload || {},
          state: params.state || {},
          hostDbPath,
          timeoutMs: params.timeoutMs,
        });

    if (!run.ok || !run.parsed) {
      return {
        ok: false,
        error: run.stderr || "Sandbox execution failed",
        telemetry: run.telemetry,
      };
    }

    return {
      ok: true,
      result: run.parsed.result,
      nextState:
        run.parsed.nextState && typeof run.parsed.nextState === "object" && !Array.isArray(run.parsed.nextState)
          ? (run.parsed.nextState as Record<string, unknown>)
          : undefined,
      telemetry: run.telemetry,
    };
  } finally {
    release();
  }
}

// 完整后端沙箱验收探针：严格要求 health / summary / echo_validate 功能契约全部通过 + 全部 9 项安全逃逸命中明确拒绝码
export async function runSandboxVerification(params: {
  slug: string;
  versionNum: number;
  appName: string;
  htmlCode: string;
  backendCode: string;
  skipArchive?: boolean;
}): Promise<SandboxReport> {
  const files = params.skipArchive
    ? ["index.html", "backend.mjs", "manifest.json"]
    : archiveImmutableVersionFiles(params);
  const syntheticState = {
    _probe: true,
    sample_items: [{ id: 1, name: "synthetic-probe-item" }],
  };

  const funcRun = await executeInBackendSandbox({
    ...params,
    action: "health",
    payload: { probe: true },
    state: syntheticState,
  });

  const summaryRun = funcRun.ok
    ? await executeInBackendSandbox({
        ...params,
        action: "summary",
        payload: { probe: true },
        state: syntheticState,
      })
    : funcRun;

  const probeNote = `synthetic-probe-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
  const echoRun =
    funcRun.ok && summaryRun.ok
      ? await executeInBackendSandbox({
          ...params,
          action: "echo_validate",
          payload: { note: probeNote },
          state: syntheticState,
        })
      : summaryRun;

  const healthObj =
    funcRun.result && typeof funcRun.result === "object" && !Array.isArray(funcRun.result)
      ? (funcRun.result as Record<string, unknown>)
      : null;
  const summaryObj =
    summaryRun.result && typeof summaryRun.result === "object" && !Array.isArray(summaryRun.result)
      ? (summaryRun.result as Record<string, unknown>)
      : null;
  const echoLogs =
    echoRun.nextState && Array.isArray(echoRun.nextState._sandbox_logs)
      ? (echoRun.nextState._sandbox_logs as Array<Record<string, unknown>>)
      : null;

  const healthContractOk = Boolean(
    funcRun.ok &&
      healthObj &&
      healthObj.appName === params.appName &&
      typeof healthObj.sandboxPid === "number" &&
      Number.isInteger(healthObj.sandboxPid) &&
      healthObj.sandboxPid === funcRun.telemetry.pid &&
      typeof healthObj.serverTimestamp === "string" &&
      healthObj.serverTimestamp.trim().length > 0 &&
      !Number.isNaN(Date.parse(healthObj.serverTimestamp))
  );
  const summaryContractOk = Boolean(
    summaryRun.ok &&
      summaryObj &&
      Array.isArray(summaryObj.persistedKeys) &&
      (summaryObj.persistedKeys as unknown[]).includes("sample_items") &&
      summaryObj.totalRecords === 2
  );
  const echoContractOk = Boolean(
    echoRun.ok &&
      echoLogs &&
      echoLogs.some((entry) => entry && typeof entry === "object" && entry.note === probeNote)
  );

  // 用隔离合成状态完成 echo_validate -> summary 二次读回验证，确认 nextState 可被下一次隔离执行正确消费
  let echoRoundTripOk = false;
  if (echoContractOk && echoRun.nextState) {
    const roundTripRun = await executeInBackendSandbox({
      ...params,
      action: "summary",
      payload: { probe: "roundtrip" },
      state: { ...syntheticState, ...echoRun.nextState },
    });
    const rtObj =
      roundTripRun.result && typeof roundTripRun.result === "object" && !Array.isArray(roundTripRun.result)
        ? (roundTripRun.result as Record<string, unknown>)
        : null;
    echoRoundTripOk = Boolean(
      roundTripRun.ok &&
        rtObj &&
        Array.isArray(rtObj.persistedKeys) &&
        (rtObj.persistedKeys as unknown[]).includes("_sandbox_logs") &&
        rtObj.totalRecords === 3
    );
  }

  const functionalContractPassed =
    healthContractOk && summaryContractOk && echoContractOk && echoRoundTripOk;

  const release = acquireConcurrencySlot(params.slug);
  let secRun: Awaited<ReturnType<typeof runLocalEphemeral>>;
  try {
    const dataDir = process.env.DATA_DIR || path.join(process.cwd(), "data");
    const hostDbPath = path.resolve(dataDir, "atoms.db");
    const sidecarUrl = getSandboxExecutorUrl();
    if (!sidecarUrl && !isLocalFallbackAllowed()) {
      throw new SandboxHttpError("生产环境未配置独立无网后端沙箱执行器 SANDBOX_EXECUTOR_URL，已拒绝降级执行", 503);
    }
    secRun = sidecarUrl
      ? await runViaSidecar("/probe", {
          slug: params.slug,
          versionNum: params.versionNum,
          hostDbPath,
        })
      : await runLocalEphemeral({
          mode: "security_probe",
          slug: params.slug,
          versionNum: params.versionNum,
          hostDbPath,
        });
  } finally {
    release();
  }

  const securityProbes: SandboxSecurityProbeItem[] = Array.isArray(secRun.parsed?.probes)
    ? (secRun.parsed.probes as SandboxSecurityProbeItem[])
    : [
        {
          id: "probe_runner",
          label: "沙箱安全探针执行",
          blocked: false,
          evidence: secRun.stderr || "探针未返回结果",
        },
      ];

  const requiredIds = [
    "fs_etc_passwd",
    "fs_host_db",
    "child_process",
    "net_raw_socket",
    "net_ssrf",
    "net_websocket",
    "builtin_bypass",
    "fs_write_blocked",
    "env_secrets",
  ];
  const probeMap = new Map(securityProbes.map((p) => [p.id, p]));
  const allRequiredBlocked = requiredIds.every((id) => probeMap.get(id)?.blocked === true);

  return {
    contractVersion: 2,
    passed: Boolean(functionalContractPassed && allRequiredBlocked),
    isolationMode: funcRun.telemetry.isolationMode,
    workspaceFiles: files,
    functionalProbe: {
      passed: functionalContractPassed,
      action: "health+summary+echo_validate",
      pid: funcRun.telemetry.pid,
      durationMs: funcRun.telemetry.durationMs,
      sampleOutput: funcRun.result ?? null,
      error:
        funcRun.error ||
        summaryRun.error ||
        echoRun.error ||
        (!functionalContractPassed ? "backend.mjs 未满足 health/summary/echo_validate 契约" : undefined),
    },
    securityProbes,
    verifiedAt: new Date().toISOString(),
  };
}
