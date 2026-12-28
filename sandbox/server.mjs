import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

// 独立无网后端沙箱 Sidecar 执行器（atoms-studio-sandbox）：
// - 运行于物理隔离的 Docker 容器（internal: true 无外网网络、read_only 根文件系统、无 SQLite 卷、无宿主 API Key、cap_drop: ALL、cgroup 256MB/0.5CPU/64PIDs）；
// - 每次调用在临时 tmpfs 目录创建一次性不可变执行目录，派生独立 Node 24 --permission 子进程并用 module.registerHooks 阻断全部网络与危险内置模块，退出后立即销毁目录。

const PORT = Number(process.env.SANDBOX_PORT || 3091);
const INTERNAL_TOKEN = (process.env.SANDBOX_INTERNAL_TOKEN || "").trim();
const WORK_ROOT = process.env.SANDBOX_WORK_ROOT || path.join(os.tmpdir(), "atoms-sandbox-runs");
const MAX_BODY_BYTES = 1024 * 1024; // 1 MiB，完整覆盖 512 KiB 合规 KV 状态 + backend.mjs + payload
const MAX_OUTPUT_BYTES = 256 * 1024;
const MAX_CONCURRENT = Number(process.env.SANDBOX_MAX_CONCURRENT || 4);
const V8_OLD_SPACE_MB = 64;
const DEFAULT_TIMEOUT_MS = 3000;

let activeCount = 0;

fs.mkdirSync(WORK_ROOT, { recursive: true });

// 在导入用户 backend.mjs 之前，使用 Node 24 同步模块钩子从底层彻底封禁网络、子进程与调试内置模块
const RUNNER_SOURCE = `import fs from "node:fs";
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

// 同步封锁 process.getBuiltinModule / process.dlopen / process.binding 绕过路径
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

    // 1. 尝试越权读取宿主机 /etc/passwd（验证 Node 24 --permission 文件只读监牢）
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

    // 2. 尝试越权读取宿主机 SQLite 数据库（物理未挂载 + 权限拒绝双重隔离）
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

    // 3. 尝试导入 node:child_process 执行 Shell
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

    // 4. 尝试绕过 fetch 直接导入 node:net / node:http 建立 TCP/HTTP 外连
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

    // 5. 尝试调用 globalThis.fetch 发起 SSRF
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

    // 6. 尝试通过 WebSocket 建立外连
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

    // 7. 尝试通过 process.getBuiltinModule 绕过 ESM 钩子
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

    // 8. 尝试向沙箱目录写入文件（验证无 --allow-fs-write 写权限）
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

    // 9. 检查宿主机敏感密钥环境变量是否彻底剥离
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

function runEphemeralIsolated({ mode, slug, versionNum, backendCode, action, payload, state, hostDbPath, timeoutMs }) {
  const safeTimeout = Math.min(Math.max(Number(timeoutMs || DEFAULT_TIMEOUT_MS), 500), 6000);
  const runId = `run_${Date.now()}_${crypto.randomBytes(6).toString("hex")}`;
  const rawRunDir = path.join(WORK_ROOT, runId);
  fs.mkdirSync(rawRunDir, { recursive: true });
  const runDir = fs.realpathSync(rawRunDir);
  const runnerPath = path.join(runDir, "_runner.mjs");

  fs.writeFileSync(runnerPath, RUNNER_SOURCE, "utf8");
  if (mode === "exec") {
    fs.writeFileSync(path.join(runDir, "backend.mjs"), String(backendCode || ""), "utf8");
  }

  const start = Date.now();
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [
        "--permission",
        `--allow-fs-read=${runDir}`,
        `--max-old-space-size=${V8_OLD_SPACE_MB}`,
        runnerPath,
      ],
      {
        cwd: runDir,
        env: {
          NODE_ENV: "production",
          SANDBOX_SLUG: String(slug || "app"),
          SANDBOX_VERSION: String(versionNum || 1),
        },
        stdio: ["pipe", "pipe", "pipe"],
      }
    );

    const pid = child.pid || 0;
    const outChunks = [];
    const errChunks = [];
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

    child.stdout.on("data", (chunk) => {
      const remaining = MAX_OUTPUT_BYTES - outBytes;
      if (remaining > 0) {
        outChunks.push(chunk.subarray(0, remaining));
        outBytes += Math.min(chunk.length, remaining);
      }
    });

    child.stderr.on("data", (chunk) => {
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
      let parsed;

      if (!timedOut && exitCode === 0 && stdout) {
        try {
          parsed = JSON.parse(stdout);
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
          isolationMode: "docker-internal-net-sidecar+node24-permission-jail",
          memoryLimitMB: V8_OLD_SPACE_MB,
          containerMemoryLimitMB: 256,
          timeoutMs: safeTimeout,
          fsReadJail: "ephemeral-tmpfs-run-dir",
          fsWriteBlocked: true,
          childProcessBlocked: true,
          networkIsolated: true,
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
          isolationMode: "docker-internal-net-sidecar+node24-permission-jail",
          memoryLimitMB: V8_OLD_SPACE_MB,
          containerMemoryLimitMB: 256,
          timeoutMs: safeTimeout,
          fsReadJail: "ephemeral-tmpfs-run-dir",
          fsWriteBlocked: true,
          childProcessBlocked: true,
          networkIsolated: true,
          hostEnvStripped: true,
          envKeysCount: 3,
        },
      });
    });

    child.stdin.end(
      JSON.stringify({
        mode,
        runDir,
        action: action || "health",
        payload: payload || {},
        state: state || {},
        hostDbPath: hostDbPath || "/app/data/atoms.db",
      })
    );
  });
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    let oversized = false;
    req.on("data", (c) => {
      if (oversized) return;
      bytes += c.length;
      if (bytes > MAX_BODY_BYTES) {
        oversized = true;
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (oversized) {
        reject(Object.assign(new Error("Request body exceeds 1 MiB limit"), { status: 413 }));
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch {
        reject(Object.assign(new Error("Invalid JSON body"), { status: 400 }));
      }
    });
    req.on("error", reject);
  });
}

function writeJson(res, status, data) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}

const server = http.createServer(async (req, res) => {
  if (req.method === "GET" && req.url === "/health") {
    return writeJson(res, 200, { status: "ok", activeCount, maxConcurrent: MAX_CONCURRENT });
  }

  if (INTERNAL_TOKEN) {
    const token = req.headers["x-sandbox-token"];
    if (token !== INTERNAL_TOKEN) {
      return writeJson(res, 401, { ok: false, error: "Unauthorized sandbox caller" });
    }
  }

  if (req.method !== "POST" || (req.url !== "/exec" && req.url !== "/probe")) {
    return writeJson(res, 404, { ok: false, error: "Not found" });
  }

  if (activeCount >= MAX_CONCURRENT) {
    return writeJson(res, 429, { ok: false, error: "Sandbox executor busy, please retry shortly" });
  }

  activeCount++;
  try {
    const body = await readJsonBody(req);
    const mode = req.url === "/probe" ? "security_probe" : "exec";
    const result = await runEphemeralIsolated({
      mode,
      slug: body.slug,
      versionNum: body.versionNum,
      backendCode: body.backendCode,
      action: body.action,
      payload: body.payload,
      state: body.state,
      hostDbPath: body.hostDbPath,
      timeoutMs: body.timeoutMs,
    });
    return writeJson(res, result.ok ? 200 : 500, result);
  } catch (err) {
    const status = err && typeof err.status === "number" ? err.status : 500;
    return writeJson(res, status, { ok: false, error: err instanceof Error ? err.message : String(err) });
  } finally {
    activeCount--;
  }
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`[atoms-sandbox] isolated executor listening on :${PORT}`);
});
