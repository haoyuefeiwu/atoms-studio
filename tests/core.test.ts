import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildDefaultBackendModule,
  checkSandboxExecutorHealth,
  executeInBackendSandbox,
  runSandboxVerification,
} from "../src/lib/backend-sandbox.ts";
import {
  checkRateLimit,
  computeSafeMaxOutputTokens,
  estimateCostMicroUsd,
  extractTrustedClientIp,
  reserveServerDailyBudget,
} from "../src/lib/costgate.ts";
import { isVersionReleaseApproved } from "../src/lib/release-gate.ts";
import {
  addMessage,
  AppStorageError,
  commitSandboxStateChanges,
  createProject,
  deleteAppKV,
  finalizeGenerationLease,
  getAppKVKey,
  getProjectDetail,
  isGenerationLeaseActive,
  listAppKVWithRev,
  MAX_KV_VALUE_BYTES,
  resetDbForTests,
  saveVersion,
  setAppKV,
  tryReserveGeneration,
  updateProjectMeta,
} from "../src/lib/db.ts";
import { extractHtmlFromModelOutput, runQAHarness } from "../src/lib/qa-harness.ts";
import { htmlNeedsVue3, injectSandboxBridge } from "../src/lib/sandbox-bridge.ts";

test("SQLite 持久化：严格 KV 配额、乐观锁并发防覆盖、租约接管不复用版本号与类型往返一致", () => {
  resetDbForTests(":memory:");
  const p = createProject("构建一个个人预算记账应用", "预算管家");
  assert.ok(p.id.startsWith("prj_"));
  assert.equal(p.activeVersion, 0);

  // 原子抢占生成锁防并发覆写
  const lock1 = tryReserveGeneration(p.id, 10);
  assert.equal(lock1.acquired, true);
  if (!lock1.acquired) throw new Error("expected lock1");
  assert.equal(lock1.versionNum, 1);

  const lock2 = tryReserveGeneration(p.id, 10_000);
  assert.equal(lock2.acquired, false);

  // 即使租约过期后被新任务接管，也绝不复用旧版本号 v1，且旧租约无法再覆写项目状态
  const lock3 = tryReserveGeneration(p.id, -1); // 先让现有租约自然失效需等待，下面直接用 0ms TTL 验证
  if (!lock3.acquired) {
    // 强制推进：先释放再测 0ms TTL 立即过期接管
    finalizeGenerationLease(p.id, lock1.leaseId, { status: "idle" });
  }
  const staleOwner = tryReserveGeneration(p.id, -1000);
  assert.equal(staleOwner.acquired, true);
  if (!staleOwner.acquired) throw new Error("expected staleOwner");
  const takeOver = tryReserveGeneration(p.id, 60_000);
  assert.equal(takeOver.acquired, true);
  if (!takeOver.acquired) throw new Error("expected takeOver");
  assert.ok(takeOver.versionNum > staleOwner.versionNum, "接管后版本号必须单调递增不得复用");
  assert.equal(isGenerationLeaseActive(p.id, staleOwner.leaseId), false);
  assert.equal(finalizeGenerationLease(p.id, staleOwner.leaseId, { status: "error" }), null);
  assert.ok(finalizeGenerationLease(p.id, takeOver.leaseId, { status: "idle" }));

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
  const rev1 = setAppKV(p.id, "budget", JSON.stringify({ __atoms_v: 1, data: { limit: 5000 } }));
  assert.equal(rev1, 1);

  const single = getAppKVKey(p.id, "budget");
  assert.equal(single.found, true);
  assert.equal(JSON.parse(single.value!).data.limit, 5000);

  // 超限大值拒绝静默截断，必须抛 413 AppStorageError
  assert.throws(
    () => setAppKV(p.id, "oversized", "x".repeat(MAX_KV_VALUE_BYTES + 10)),
    (err: unknown) => err instanceof AppStorageError && err.status === 413
  );

  // 乐观锁 kv_rev 校验 + 字符串 "123" 往返类型严格保持 string
  const snap = listAppKVWithRev(p.id);
  setAppKV(p.id, "concurrent_key", '"updated"');
  const staleCommit = commitSandboxStateChanges(p.id, snap.rev, { _sandbox_logs: [{ note: "stale" }] });
  assert.equal(staleCommit.committed, false);

  const freshSnap = listAppKVWithRev(p.id);
  const okCommit = commitSandboxStateChanges(p.id, freshSnap.rev, { numericString: "123" });
  assert.equal(okCommit.committed, true);
  const storedNumericStr = getAppKVKey(p.id, "numericString");
  assert.equal(storedNumericStr.found, true);
  assert.equal(JSON.parse(storedNumericStr.value!).data, "123");
  assert.equal(typeof JSON.parse(storedNumericStr.value!).data, "string");

  deleteAppKV(p.id, "budget");
  assert.equal(getAppKVKey(p.id, "budget").found, false);

  // SQLite 预扣式日预算熔断测试：并发 3 笔 $0.08 预扣在 $0.24 限额下各自独立封顶 $0.08，绝不共享剩余空间超支
  const prevLimit = process.env.DAILY_BUDGET_USD;
  process.env.DAILY_BUDGET_USD = "0.24"; // 240,000 micro-USD
  try {
    const r1 = reserveServerDailyBudget(80_000);
    const r2 = reserveServerDailyBudget(80_000);
    const r3 = reserveServerDailyBudget(80_000);
    const r4 = reserveServerDailyBudget(80_000);
    assert.equal(r1.allowed, true);
    assert.equal(r2.allowed, true);
    assert.equal(r3.allowed, true);
    assert.equal(r4.allowed, false);
    if (r1.allowed && r2.allowed && r3.allowed) {
      assert.equal(r1.reservation.maxRunSpendMicroUsd, 80_000);
      assert.equal(r2.reservation.maxRunSpendMicroUsd, 80_000);
      assert.equal(r3.reservation.maxRunSpendMicroUsd, 80_000);
      assert.equal(
        r1.reservation.maxRunSpendMicroUsd +
          r2.reservation.maxRunSpendMicroUsd +
          r3.reservation.maxRunSpendMicroUsd,
        240_000
      );
      r1.reservation.settle(10_000);
      r2.reservation.release();
      r3.reservation.release();
    }
    assert.equal(computeSafeMaxOutputTokens("gemini-helium", 4000, 0), 0);
    assert.ok(computeSafeMaxOutputTokens("gemini-helium", 4000, 250_000, 24576) >= 24576);
  } finally {
    if (prevLimit === undefined) delete process.env.DAILY_BUDGET_USD;
    else process.env.DAILY_BUDGET_USD = prevLimit;
  }

  // 统一发布门禁拒绝历史旧版 5 项 QA 或 6 项沙箱报告
  assert.equal(isVersionReleaseApproved(v1), false);

  const detail = getProjectDetail(p.id);
  assert.ok(detail);
  assert.equal(detail.versions.length, 1);
  assert.equal(detail.messages.length, 1);
});

test("后端隔离沙箱：真实执行并 9/9 拦截逃逸攻击（含 WebSocket、文件写入、node:net 与 getBuiltinModule）", async () => {
  const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "atoms-sandbox-test-"));
  const prevDataDir = process.env.DATA_DIR;
  const prevSecret = process.env.GEMINI_API_KEY;
  process.env.DATA_DIR = tmpDataDir;
  process.env.GEMINI_API_KEY = "test-dummy-gemini-secret-value";

  try {
    const htmlCode =
      "<!doctype html><html><body><button onclick='x()'>Go</button><input /><script>window.AtomsDB.get('a',[]);window.AtomsDB.set('a',1);window.AtomsBackend.invoke('summary');</script></body></html>";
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

    // 9 项逃逸探针 + health/summary/echo_validate 二次读回业务契约全部通过（contractVersion=2）
    const report = await runSandboxVerification({
      slug: "test-sandbox-app",
      versionNum: 1,
      appName: "TestApp",
      htmlCode,
      backendCode,
    });
    assert.equal(report.passed, true);
    assert.equal(report.contractVersion, 2);
    assert.equal(report.functionalProbe.passed, true);
    assert.equal(report.securityProbes.length, 9);
    for (const probe of report.securityProbes) {
      assert.equal(probe.blocked, true, `Expected ${probe.id} to be blocked, got: ${probe.evidence}`);
    }

    // WebSocket 外连逃逸拦截
    const wsBackend = `export async function handle() { new WebSocket("wss://1.1.1.1/"); return { result: "leaked" }; }`;
    const wsBlocked = await executeInBackendSandbox({
      slug: "malicious-ws",
      versionNum: 1,
      appName: "MaliciousWS",
      htmlCode,
      backendCode: wsBackend,
      action: "health",
    });
    assert.equal(wsBlocked.ok, false);
    assert.ok(wsBlocked.error?.includes("ERR_SANDBOX_NET_DENIED"));

    // node:net 模块拦截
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

    // process.getBuiltinModule 绕过拦截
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

    // /etc/passwd 读取拦截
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

    // 生产环境缺少 SANDBOX_EXECUTOR_URL 必须 fail-closed 拒绝静默降级
    const mutableEnv = process.env as Record<string, string | undefined>;
    const prevNodeEnv = mutableEnv.NODE_ENV;
    const prevUrl = mutableEnv.SANDBOX_EXECUTOR_URL;
    mutableEnv.NODE_ENV = "production";
    delete mutableEnv.SANDBOX_EXECUTOR_URL;
    try {
      const health = await checkSandboxExecutorHealth();
      assert.equal(health.ok, false);
      assert.equal(health.mode, "misconfigured-missing-sidecar");
    } finally {
      if (prevNodeEnv === undefined) delete mutableEnv.NODE_ENV;
      else mutableEnv.NODE_ENV = prevNodeEnv;
      if (prevUrl !== undefined) mutableEnv.SANDBOX_EXECUTOR_URL = prevUrl;
    }
  } finally {
    if (prevDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = prevDataDir;
    if (prevSecret === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevSecret;
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
  }
});

test("QA 确定性门禁：要求 AtomsDB.get + set 完整闭环与 AtomsBackend 联动", () => {
  const goodHtml = `\`\`\`html
<!DOCTYPE html>
<html>
<head><style>body{background:#111;color:#fff}</style></head>
<body>
  <input id="item" /><button id="add">Add</button>
  <script>
    const btn = document.getElementById("add");
    btn.addEventListener("click", async () => {
      const cur = await window.AtomsDB.get("k", []);
      await window.AtomsDB.set("k", cur.concat(1));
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

  // 只写不读必须被门禁拦截
  const writeOnlyHtml = `<!DOCTYPE html><html><body><button onclick="x()">Hi</button><input /><script>function x(){ window.AtomsDB.set('a',1); window.AtomsBackend.invoke('summary'); }</script></body></html>`;
  assert.equal(runQAHarness(writeOnlyHtml).passed, false);

  const brokenHtml = `<!DOCTYPE html><html><body><button onclick="x()">Hi</button><script>function broken( { </script></body></html>`;
  const failReport = runQAHarness(brokenHtml);
  assert.equal(failReport.passed, false);
  assert.ok(failReport.errors.some((e) => e.includes("syntax error")));

  const unsafeHtml = `<!DOCTYPE html><html><body><button onclick="window.top.location='http://evil'"></button><input /><script>window.AtomsDB.get('a',1);window.AtomsDB.set('a',1);window.AtomsBackend.invoke('summary');</script></body></html>`;
  const unsafeReport = runQAHarness(unsafeHtml);
  assert.equal(unsafeReport.passed, false);
  assert.ok(unsafeReport.errors.some((e) => e.includes("Unsafe")));

  // 截断脚本（缺少 </script> 和 </html>）必须被硬门禁拦截
  const truncatedHtml = `<!DOCTYPE html><html><body><button onclick="x()">Go</button><input /><script>function move(dir){ if (state.`;
  assert.equal(runQAHarness(truncatedHtml).passed, false);

  // 原生 Vue 3 指令（@click / v-model）应用必须通过 QA 门禁，且桥接器自动剥离外部 CDN 并注入本地 Vue 3 运行时
  const vueHtml = `<!DOCTYPE html><html><head><script src="https://unpkg.com/vue@3/dist/vue.global.prod.js"></script></head><body><div id="app"><input v-model="text" /><button @click="add">新增</button></div><script>const { createApp, ref, onMounted } = window.Vue; createApp({ setup(){ const text = ref(''); const add = async () => { await window.AtomsDB.set('todos', [text.value]); }; onMounted(async () => { await window.AtomsDB.get('todos', []); await window.AtomsBackend.invoke('summary'); }); return { text, add }; } }).mount('#app');</script></body></html>`;
  const vueReport = runQAHarness(vueHtml);
  assert.equal(vueReport.passed, true);
  assert.equal(vueReport.score, 100);
  assert.equal(htmlNeedsVue3(vueHtml), true);
  const vueBridged = injectSandboxBridge(vueHtml, "vue-demo", 1, "vue-token");
  assert.equal(vueBridged.includes("unpkg.com/vue"), false);
  assert.ok(vueBridged.includes("createApp"));
});

test("非同源文档级 MessageChannel 桥接与可信代理边界 IP 限流", () => {
  const bridged = injectSandboxBridge(
    "<!doctype html><html><head></head><body></body></html>",
    "demo-slug",
    3,
    "nonce-token-xyz"
  );
  assert.ok(bridged.includes('var RPC_TOKEN = "nonce-token-xyz";'));
  assert.ok(bridged.includes("var VERSION = 3;"));
  assert.ok(bridged.includes("new MessageChannel()"));
  assert.ok(bridged.includes("ATOMS_RPC_HANDSHAKE"));
  assert.ok(bridged.includes("window.AtomsDB"));
  assert.ok(bridged.includes("window.AtomsBackend"));

  const spoofedHeaders = new Headers({
    "x-forwarded-for": "1.2.3.4, 198.51.100.7",
    "x-real-ip": "198.51.100.7",
    "cf-connecting-ip": "203.0.113.9",
  });

  const prevTrust = process.env.TRUST_PROXY_HEADERS;
  try {
    // 默认 fail-safe 模式不盲信任何客户端可伪造代理头
    delete process.env.TRUST_PROXY_HEADERS;
    assert.equal(extractTrustedClientIp(spoofedHeaders), "direct-untrusted");

    process.env.TRUST_PROXY_HEADERS = "cloudflare";
    assert.equal(extractTrustedClientIp(spoofedHeaders), "203.0.113.9");
    // cloudflare 模式缺失 CF-Connecting-IP 时绝不回退到 X-Real-IP
    assert.equal(
      extractTrustedClientIp(new Headers({ "x-real-ip": "198.51.100.7" })),
      "direct-untrusted"
    );

    process.env.TRUST_PROXY_HEADERS = "caddy";
    assert.equal(extractTrustedClientIp(spoofedHeaders), "198.51.100.7");
  } finally {
    if (prevTrust === undefined) delete process.env.TRUST_PROXY_HEADERS;
    else process.env.TRUST_PROXY_HEADERS = prevTrust;
  }

  const cost = estimateCostMicroUsd("gemini-helium", 10_000, 20_000);
  assert.ok(cost > 0);

  const rl1 = checkRateLimit("unit-test-ip", 2);
  const rl2 = checkRateLimit("unit-test-ip", 2);
  const rl3 = checkRateLimit("unit-test-ip", 2);
  assert.equal(rl1.allowed, true);
  assert.equal(rl2.allowed, true);
  assert.equal(rl3.allowed, false);
});
