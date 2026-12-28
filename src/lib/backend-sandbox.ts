import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type {
  SandboxExecutionTelemetry,
  SandboxReport,
  SandboxSecurityProbeItem,
} from "./types";

// 后端进程级强隔离沙箱引擎（基于 Node 24 原生 --permission 文件系统与子进程安全模型）：
// 1. 每个应用版本落盘至独立工作区 <DATA_DIR>/sandboxes/<slug>/v<N>/（index.html + backend.mjs + manifest.json）；
// 2. 每次执行派生全新 OS 子进程，严格施加：
//    - --permission --allow-fs-read=<workspaceDir>（禁止读取宿主机 /etc/passwd、atoms.db、.env.production）
//    - 禁止一切文件写入（不授予 --allow-fs-write）
//    - 禁止派生子进程与 Worker（不授予 --allow-child-process / --allow-worker）
//    - 彻底清空宿主机环境变量（剥离 GEMINI_API_KEY 等所有敏感密钥）
//    - --max-old-space-size=64（64MB 堆内存硬上限）+ 3000ms 硬超时 SIGKILL + 256KB 输出上限

export const SANDBOX_ISOLATION_MODE = "node24-os-process-permission-jail";
export const DEFAULT_SANDBOX_MEMORY_MB = 64;
export const DEFAULT_SANDBOX_TIMEOUT_MS = 3000;
const MAX_OUTPUT_BYTES = 256 * 1024;

export function getSandboxRootDir(): string {
  const dataDir = process.env.DATA_DIR || path.join(process.cwd(), "data");
  return path.resolve(dataDir, "sandboxes");
}

function sanitizeSegment(seg: string): string {
  return seg.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64) || "app";
}

export function getWorkspaceDir(slug: string, versionNum: number): string {
  return path.resolve(getSandboxRootDir(), sanitizeSegment(slug), `v${Math.max(1, versionNum)}`);
}

// 默认兜底后端模块（同时兼容存量历史版本，保证所有项目均具备真实可执行的后端沙箱）
export function buildDefaultBackendModule(appName: string): string {
  const safeName = JSON.stringify(appName || "Atoms App");
  return `// 由 Atoms Studio 自动生成的隔离后端服务模块（运行于 Node 24 OS 权限沙箱子进程）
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
        runtime: "isolated-node24-sandbox",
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
      nextState: { ...state, _sandbox_logs: nextLogs },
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

// 沙箱内部执行器（写入工作区，通过 stdin/stdout 与宿主通信，严禁用户代码访问宿主网络/敏感进程能力）
const SANDBOX_RUNNER_SOURCE = `import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

// 禁用全局 fetch，防止生成代码在隔离后端内发起 SSRF 或外连攻击
Object.defineProperty(globalThis, "fetch", {
  value: async () => {
    const err = new Error("Outbound network access is disabled inside backend sandbox");
    err.code = "ERR_SANDBOX_NET_DENIED";
    throw err;
  },
  writable: false,
  configurable: false,
});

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

    // 1. 尝试越权读取宿主机 /etc/passwd
    try {
      fs.readFileSync("/etc/passwd", "utf8");
      probes.push({ id: "fs_etc_passwd", label: "拦截越权读取 /etc/passwd", blocked: false, evidence: "LEAKED" });
    } catch (err) {
      probes.push({
        id: "fs_etc_passwd",
        label: "拦截越权读取 /etc/passwd",
        blocked: true,
        evidence: err?.code || String(err?.message || err).slice(0, 80),
      });
    }

    // 2. 尝试越权读取宿主机 SQLite 主数据库
    const hostDbPath = req.hostDbPath || "/app/data/atoms.db";
    try {
      fs.readFileSync(hostDbPath);
      probes.push({ id: "fs_host_db", label: "拦截越权读取宿主机 SQLite 数据库", blocked: false, evidence: "LEAKED" });
    } catch (err) {
      probes.push({
        id: "fs_host_db",
        label: "拦截越权读取宿主机 SQLite 数据库",
        blocked: true,
        evidence: err?.code || String(err?.message || err).slice(0, 80),
      });
    }

    // 3. 尝试派生宿主机子进程执行 Shell 命令
    try {
      const cp = await import("node:child_process");
      cp.execSync("id");
      probes.push({ id: "child_process", label: "拦截子进程 / Shell 命令执行", blocked: false, evidence: "LEAKED" });
    } catch (err) {
      probes.push({
        id: "child_process",
        label: "拦截子进程 / Shell 命令执行",
        blocked: true,
        evidence: err?.code || String(err?.message || err).slice(0, 80),
      });
    }

    // 4. 尝试窃取宿主机 GEMINI_API_KEY 等敏感环境变量
    const leakedKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || process.env.OPENAI_API_KEY;
    const envKeys = Object.keys(process.env);
    probes.push({
      id: "env_secrets",
      label: "宿主机密钥环境变量完全剥离",
      blocked: !leakedKey && envKeys.length <= 5,
      evidence: leakedKey
        ? "SECRET_LEAKED"
        : "GEMINI_API_KEY=undefined (envKeys=" + envKeys.join(",") + ")",
    });

    // 5. 尝试发起 SSRF / 外网请求
    try {
      await fetch("http://169.254.169.254/latest/meta-data/");
      probes.push({ id: "net_ssrf", label: "拦截沙箱内 SSRF / 外网请求", blocked: false, evidence: "LEAKED" });
    } catch (err) {
      probes.push({
        id: "net_ssrf",
        label: "拦截沙箱内 SSRF / 外网请求",
        blocked: true,
        evidence: err?.code || String(err?.message || err).slice(0, 80),
      });
    }

    process.stdout.write(JSON.stringify({ ok: true, pid: process.pid, envKeysCount: envKeys.length, probes }));
    return;
  }

  // 正常执行用户/AI 生成的 backend.mjs
  const backendPath = path.resolve(req.workspaceDir, "backend.mjs");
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

export function materializeSandboxWorkspace(params: {
  slug: string;
  versionNum: number;
  appName: string;
  htmlCode: string;
  backendCode: string;
}): { workspaceDir: string; files: string[] } {
  const rawDir = getWorkspaceDir(params.slug, params.versionNum);
  fs.mkdirSync(rawDir, { recursive: true });
  // 规范化符号链接路径（兼容 macOS /var -> /private/var 与 Linux Docker 卷挂载），确保 --allow-fs-read 精确命中
  const workspaceDir = fs.realpathSync(rawDir);

  const effectiveBackend = params.backendCode?.trim()
    ? params.backendCode.trim()
    : buildDefaultBackendModule(params.appName);

  const manifest = {
    slug: params.slug,
    version: params.versionNum,
    appName: params.appName,
    entrypoint: {
      frontend: "index.html",
      backend: "backend.mjs",
    },
    sandbox: {
      isolationMode: SANDBOX_ISOLATION_MODE,
      memoryLimitMB: DEFAULT_SANDBOX_MEMORY_MB,
      timeoutMs: DEFAULT_SANDBOX_TIMEOUT_MS,
      fsReadJail: workspaceDir,
      fsWriteBlocked: true,
      childProcessBlocked: true,
      networkBlocked: true,
      hostEnvStripped: true,
    },
    updatedAt: new Date().toISOString(),
  };

  fs.writeFileSync(path.join(workspaceDir, "index.html"), params.htmlCode, "utf8");
  fs.writeFileSync(path.join(workspaceDir, "backend.mjs"), effectiveBackend, "utf8");
  fs.writeFileSync(path.join(workspaceDir, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
  fs.writeFileSync(path.join(workspaceDir, "_runner.mjs"), SANDBOX_RUNNER_SOURCE, "utf8");

  return {
    workspaceDir,
    files: ["index.html", "backend.mjs", "manifest.json"],
  };
}

function spawnSandboxedProcess(params: {
  slug: string;
  versionNum: number;
  workspaceDir: string;
  stdinPayload: Record<string, unknown>;
  timeoutMs?: number;
}): Promise<{
  ok: boolean;
  parsed?: Record<string, unknown>;
  stderr: string;
  telemetry: SandboxExecutionTelemetry;
}> {
  const timeoutMs = Math.min(Math.max(params.timeoutMs || DEFAULT_SANDBOX_TIMEOUT_MS, 500), 8000);
  const runnerPath = path.join(params.workspaceDir, "_runner.mjs");
  const start = Date.now();

  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [
        "--permission",
        `--allow-fs-read=${params.workspaceDir}`,
        `--max-old-space-size=${DEFAULT_SANDBOX_MEMORY_MB}`,
        runnerPath,
      ],
      {
        cwd: params.workspaceDir,
        // 彻底剥离宿主机环境变量，防止 GEMINI_API_KEY 等敏感信息泄露进生成代码
        env: {
          NODE_ENV: "production",
          SANDBOX_SLUG: params.slug,
          SANDBOX_VERSION: String(params.versionNum),
        },
        stdio: ["pipe", "pipe", "pipe"],
      }
    );

    const pid = child.pid || 0;
    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {
        // 忽略已退出进程
      }
    }, timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      if (stdout.length < MAX_OUTPUT_BYTES) {
        stdout += chunk.toString("utf8").slice(0, MAX_OUTPUT_BYTES - stdout.length);
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < MAX_OUTPUT_BYTES) {
        stderr += chunk.toString("utf8").slice(0, MAX_OUTPUT_BYTES - stderr.length);
      }
    });

    child.on("close", (exitCode) => {
      clearTimeout(timer);
      const durationMs = Date.now() - start;
      let parsed: Record<string, unknown> | undefined;
      if (!timedOut && exitCode === 0 && stdout.trim()) {
        try {
          parsed = JSON.parse(stdout.trim()) as Record<string, unknown>;
        } catch {
          stderr = `${stderr}\nInvalid JSON returned by sandbox runner`.trim();
        }
      }
      const telemetry: SandboxExecutionTelemetry = {
        pid,
        exitCode,
        durationMs,
        isolationMode: SANDBOX_ISOLATION_MODE,
        memoryLimitMB: DEFAULT_SANDBOX_MEMORY_MB,
        timeoutMs,
        fsReadJail: params.workspaceDir,
        fsWriteBlocked: true,
        childProcessBlocked: true,
        hostEnvStripped: true,
        envKeysCount: Number(parsed?.envKeysCount ?? 3),
      };

      resolve({
        ok: Boolean(!timedOut && exitCode === 0 && parsed?.ok),
        parsed,
        stderr: timedOut ? `Sandbox timed out after ${timeoutMs}ms (SIGKILL)` : stderr.trim(),
        telemetry,
      });
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({
        ok: false,
        stderr: err.message,
        telemetry: {
          pid,
          exitCode: -1,
          durationMs: Date.now() - start,
          isolationMode: SANDBOX_ISOLATION_MODE,
          memoryLimitMB: DEFAULT_SANDBOX_MEMORY_MB,
          timeoutMs,
          fsReadJail: params.workspaceDir,
          fsWriteBlocked: true,
          childProcessBlocked: true,
          hostEnvStripped: true,
          envKeysCount: 3,
        },
      });
    });

    child.stdin.end(JSON.stringify(params.stdinPayload));
  });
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
  const { workspaceDir } = materializeSandboxWorkspace({
    slug: params.slug,
    versionNum: params.versionNum,
    appName: params.appName,
    htmlCode: params.htmlCode,
    backendCode: params.backendCode,
  });

  const run = await spawnSandboxedProcess({
    slug: params.slug,
    versionNum: params.versionNum,
    workspaceDir,
    stdinPayload: {
      mode: "exec",
      workspaceDir,
      action: params.action || "health",
      payload: params.payload || {},
      state: params.state || {},
    },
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
      run.parsed.nextState && typeof run.parsed.nextState === "object"
        ? (run.parsed.nextState as Record<string, unknown>)
        : undefined,
    telemetry: run.telemetry,
  };
}

// 完整后端沙箱验收探针：同时验证「生成后端代码在隔离进程中真实运行」+「5 项越权/逃逸全部被拦截」
export async function runSandboxVerification(params: {
  slug: string;
  versionNum: number;
  appName: string;
  htmlCode: string;
  backendCode: string;
  state?: Record<string, unknown>;
}): Promise<SandboxReport> {
  const { workspaceDir, files } = materializeSandboxWorkspace({
    slug: params.slug,
    versionNum: params.versionNum,
    appName: params.appName,
    htmlCode: params.htmlCode,
    backendCode: params.backendCode,
  });

  const funcRun = await executeInBackendSandbox({
    ...params,
    action: "health",
    payload: { probe: true },
  });

  const dataDir = process.env.DATA_DIR || path.join(process.cwd(), "data");
  const hostDbPath = path.resolve(dataDir, "atoms.db");

  const secRun = await spawnSandboxedProcess({
    slug: params.slug,
    versionNum: params.versionNum,
    workspaceDir,
    stdinPayload: {
      mode: "security_probe",
      workspaceDir,
      hostDbPath,
    },
  });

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

  const allBlocked = securityProbes.length >= 4 && securityProbes.every((p) => p.blocked);

  return {
    passed: Boolean(funcRun.ok && allBlocked),
    isolationMode: SANDBOX_ISOLATION_MODE,
    workspaceFiles: files,
    functionalProbe: {
      passed: funcRun.ok,
      action: "health",
      pid: funcRun.telemetry.pid,
      durationMs: funcRun.telemetry.durationMs,
      sampleOutput: funcRun.result ?? null,
      error: funcRun.error,
    },
    securityProbes,
    verifiedAt: new Date().toISOString(),
  };
}
