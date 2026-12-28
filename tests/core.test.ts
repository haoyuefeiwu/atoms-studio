import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildDefaultBackendModule,
  executeInBackendSandbox,
  runSandboxVerification,
} from "../src/lib/backend-sandbox.ts";
import {
  checkRateLimit,
  estimateCostMicroUsd,
  extractTrustedClientIp,
  reserveServerDailyBudget,
} from "../src/lib/costgate.ts";
import {
  addMessage,
  AppStorageError,
  commitSandboxStateChanges,
  createProject,
  deleteAppKV,
  getAppKVKey,
  getProjectDetail,
  listAppKVWithRev,
  MAX_KV_VALUE_BYTES,
  resetDbForTests,
  saveVersion,
  setAppKV,
  tryReserveGeneration,
  updateProjectMeta,
} from "../src/lib/db.ts";
import { extractHtmlFromModelOutput, runQAHarness } from "../src/lib/qa-harness.ts";
import { injectSandboxBridge } from "../src/lib/sandbox-bridge.ts";

test("SQLite 持久化：严格 KV 配额、乐观锁并发防覆盖、生成锁与预扣预算闭环", () => {
  resetDbForTests(":memory:");
  const p = createProject("构建一个个人预算记账应用", "预算管家");
  assert.ok(p.id.startsWith("prj_"));
  assert.equal(p.activeVersion, 0);

  // 原子抢占生成锁防并发覆写
  const lock1 = tryReserveGeneration(p.id);
  assert.equal(lock1.acquired, true);
  if (lock1.acquired) assert.equal(lock1.versionNum, 1);

  const lock2 = tryReserveGeneration(p.id);
  assert.equal(lock2.acquired, false);

  addMessage(p.id, "user", "构建一个个人预算记账应用");
  const v1 = saveVersion({
    projectId: p.id,
    versionNum: 1,
    summary: "初始版本",
    prd: null,
    architectureMd: "## Arch",
    htmlCode: "<!doctype html><html><body><h1>v1</h1></body></html>",
    backendCode: buildDefaultBackendModule("预算管家"),
    qaReport: null,
    model: "gemini-helium",
    inputTokens: 500,
    outputTokens: 1200,
    costMicroUsd: 1590,
    durationMs: 3200,
  });
  assert.equal(v1.versionNum, 1);

  updateProjectMeta(p.id, { activeVersion: 1, status: "ready" });
  const rev1 = setAppKV(p.id, "budget", JSON.stringify({ limit: 5000, spent: 1200 }));
  assert.equal(rev1, 1);

  const single = getAppKVKey(p.id, "budget");
  assert.equal(single.found, true);
  assert.equal(JSON.parse(single.value!).limit, 5000);

  // 超限大值拒绝静默截断，必须抛 413 AppStorageError
  assert.throws(
    () => setAppKV(p.id, "oversized", "x".repeat(MAX_KV_VALUE_BYTES + 10)),
    (err: unknown) => err instanceof AppStorageError && err.status === 413
  );

  // 乐观锁 kv_rev 校验：并发发生写冲突时拒绝覆盖
  const snap = listAppKVWithRev(p.id);
  setAppKV(p.id, "concurrent_key", '"updated"');
  const staleCommit = commitSandboxStateChanges(p.id, snap.rev, { _sandbox_logs: [{ note: "stale" }] });
  assert.equal(staleCommit.committed, false);

  const freshSnap = listAppKVWithRev(p.id);
  const okCommit = commitSandboxStateChanges(p.id, freshSnap.rev, { _sandbox_logs: [{ note: "fresh" }] });
  assert.equal(okCommit.committed, true);

  deleteAppKV(p.id, "budget");
  assert.equal(getAppKVKey(p.id, "budget").found, false);

  // SQLite 预扣式日预算熔断测试
  const prevLimit = process.env.DAILY_BUDGET_USD;
  process.env.DAILY_BUDGET_USD = "0.10"; // 100,000 micro-USD
  try {
    const b1 = reserveServerDailyBudget(80_000);
    assert.equal(b1.allowed, true);
    const b2 = reserveServerDailyBudget(80_000);
    assert.equal(b2.allowed, false); // 并发请求被硬拦截
    if (b1.allowed) {
      b1.reservation.settle(10_000); // 实际仅花 $0.01，释放剩余 $0.07
    }
    const b3 = reserveServerDailyBudget(80_000);
    assert.equal(b3.allowed, true);
    if (b3.allowed) b3.reservation.release();
  } finally {
    if (prevLimit === undefined) delete process.env.DAILY_BUDGET_USD;
    else process.env.DAILY_BUDGET_USD = prevLimit;
  }

  const detail = getProjectDetail(p.id);
  assert.ok(detail);
  assert.equal(detail.versions.length, 1);
  assert.equal(detail.messages.length, 1);
});

test("后端隔离沙箱：真实执行并 6/6 拦截逃逸攻击（含 node:net 与 process.getBuiltinModule 绕过）", async () => {
  const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "atoms-sandbox-test-"));
  const prevDataDir = process.env.DATA_DIR;
  const prevSecret = process.env.GEMINI_API_KEY;
  process.env.DATA_DIR = tmpDataDir;
  process.env.GEMINI_API_KEY = "test-dummy-gemini-secret-value";

  try {
    const htmlCode =
      "<!doctype html><html><body><button onclick='x()'>Go</button><input /><script>window.AtomsDB.set('a',1);window.AtomsBackend.invoke('summary');</script></body></html>";
    const backendCode = buildDefaultBackendModule("TestApp");

    const run = await executeInBackendSandbox({
      slug: "test-sandbox-app",
      versionNum: 1,
      appName: "TestApp",
      htmlCode,
      backendCode,
      action: "echo_validate",
      payload: { note: "hello-isolated" },
      state: { items: [1, 2, 3] },
    });
    assert.equal(run.ok, true);
    assert.ok(run.telemetry.pid > 0 && run.telemetry.pid !== process.pid);
    assert.equal(run.telemetry.hostEnvStripped, true);
    assert.ok(run.telemetry.envKeysCount <= 5);
    assert.ok(run.nextState && Array.isArray(run.nextState._sandbox_logs));

    // 6 项逃逸探针全部精准命中拒绝码
    const report = await runSandboxVerification({
      slug: "test-sandbox-app",
      versionNum: 1,
      appName: "TestApp",
      htmlCode,
      backendCode,
    });
    assert.equal(report.passed, true);
    assert.equal(report.functionalProbe.passed, true);
    assert.equal(report.securityProbes.length, 6);
    for (const probe of report.securityProbes) {
      assert.equal(probe.blocked, true, `Expected ${probe.id} to be blocked, got: ${probe.evidence}`);
    }

    // 恶意代码尝试直接 import("node:net") 绕过 fetch -> 必须被 module.registerHooks 阻断
    const netEscapeBackend = `import net from "node:net"; export async function handle() { return { result: typeof net.connect }; }`;
    const netBlocked = await executeInBackendSandbox({
      slug: "malicious-net-app",
      versionNum: 1,
      appName: "MaliciousNet",
      htmlCode,
      backendCode: netEscapeBackend,
      action: "health",
    });
    assert.equal(netBlocked.ok, false);
    assert.ok(netBlocked.error?.includes("ERR_SANDBOX_MODULE_DENIED"));

    // 恶意代码尝试通过 process.getBuiltinModule("node:child_process") 绕过 ESM 钩子 -> 必须被拦截
    const builtinBypassBackend = `export async function handle() { const cp = process.getBuiltinModule("node:child_process"); return { result: cp.execSync("id").toString() }; }`;
    const builtinBlocked = await executeInBackendSandbox({
      slug: "malicious-builtin-app",
      versionNum: 1,
      appName: "MaliciousBuiltin",
      htmlCode,
      backendCode: builtinBypassBackend,
      action: "health",
    });
    assert.equal(builtinBlocked.ok, false);
    assert.ok(builtinBlocked.error?.includes("ERR_SANDBOX_MODULE_DENIED"));

    // 恶意代码尝试读取 /etc/passwd -> 必须被 --permission 击杀
    const fsEscapeBackend = `import fs from "node:fs"; export async function handle() { return { result: fs.readFileSync("/etc/passwd", "utf8") }; }`;
    const fsBlocked = await executeInBackendSandbox({
      slug: "malicious-fs-app",
      versionNum: 1,
      appName: "MaliciousFS",
      htmlCode,
      backendCode: fsEscapeBackend,
      action: "health",
    });
    assert.equal(fsBlocked.ok, false);
    assert.ok(fsBlocked.error?.includes("ERR_ACCESS_DENIED"));
  } finally {
    if (prevDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = prevDataDir;
    if (prevSecret === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevSecret;
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
  }
});

test("QA 确定性门禁：要求 AtomsDB + AtomsBackend 联动并拦截语法错误与越权逃逸", () => {
  const goodHtml = `\`\`\`html
<!DOCTYPE html>
<html>
<head><style>body{background:#111;color:#fff}</style></head>
<body>
  <input id="item" /><button id="add">Add</button>
  <script>
    const btn = document.getElementById("add");
    btn.addEventListener("click", async () => {
      await window.AtomsDB.set("k", 1);
      await window.AtomsBackend.invoke("summary");
    });
  </script>
</body>
</html>
\`\`\``;
  const extracted = extractHtmlFromModelOutput(goodHtml);
  const passReport = runQAHarness(extracted);
  assert.equal(passReport.passed, true);
  assert.equal(passReport.score, 100);

  // 仅使用 localStorage 未接 AtomsDB 与 AtomsBackend 必须不通过门禁
  const localOnlyHtml = `<!DOCTYPE html><html><body><button onclick="x()">Hi</button><input /><script>function x(){ localStorage.setItem('a','1'); }</script></body></html>`;
  const localOnlyReport = runQAHarness(localOnlyHtml);
  assert.equal(localOnlyReport.passed, false);

  const brokenHtml = `<!DOCTYPE html><html><body><button onclick="x()">Hi</button><script>function broken( { </script></body></html>`;
  const failReport = runQAHarness(brokenHtml);
  assert.equal(failReport.passed, false);
  assert.ok(failReport.errors.some((e) => e.includes("syntax error")));

  const unsafeHtml = `<!DOCTYPE html><html><body><button onclick="window.top.location='http://evil'"></button><input /><script>window.AtomsDB.set('a',1);window.AtomsBackend.invoke('summary');</script></body></html>`;
  const unsafeReport = runQAHarness(unsafeHtml);
  assert.equal(unsafeReport.passed, false);
  assert.ok(unsafeReport.errors.some((e) => e.includes("Unsafe")));
});

test("双模式沙箱桥接（非同源 RPC + 独立精确版本绑定）与可信 IP 限流", () => {
  const embedded = injectSandboxBridge(
    "<!doctype html><html><head></head><body></body></html>",
    "demo-slug",
    3,
    "embedded"
  );
  assert.ok(embedded.includes("var EMBEDDED = true;"));
  assert.ok(embedded.includes("var VERSION = 3;"));
  assert.ok(embedded.includes("ATOMS_RPC_REQUEST"));

  const standalone = injectSandboxBridge(
    "<!doctype html><html><head></head><body></body></html>",
    "demo-slug",
    2,
    "standalone"
  );
  assert.ok(standalone.includes("var EMBEDDED = false;"));
  assert.ok(standalone.includes("var VERSION = 2;"));
  assert.ok(standalone.includes("window.AtomsDB"));
  assert.ok(standalone.includes("window.AtomsBackend"));

  const spoofedHeaders = new Headers({
    "x-forwarded-for": "1.2.3.4, 198.51.100.7",
    "cf-connecting-ip": "203.0.113.9",
  });
  assert.equal(extractTrustedClientIp(spoofedHeaders), "203.0.113.9");

  const cost = estimateCostMicroUsd("gemini-helium", 10_000, 20_000);
  assert.ok(cost > 0);

  const rl1 = checkRateLimit("unit-test-ip", 2);
  const rl2 = checkRateLimit("unit-test-ip", 2);
  const rl3 = checkRateLimit("unit-test-ip", 2);
  assert.equal(rl1.allowed, true);
  assert.equal(rl2.allowed, true);
  assert.equal(rl3.allowed, false);
});
