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
import { checkRateLimit, estimateCostMicroUsd } from "../src/lib/costgate.ts";
import {
  addMessage,
  createProject,
  deleteAppKV,
  getProjectDetail,
  listAppKV,
  resetDbForTests,
  saveVersion,
  setAppKV,
  updateProjectMeta,
} from "../src/lib/db.ts";
import { extractHtmlFromModelOutput, runQAHarness } from "../src/lib/qa-harness.ts";
import { injectSandboxBridge } from "../src/lib/sandbox-bridge.ts";

test("SQLite 持久化：项目、多版本回滚与 AtomsDB KV 读写完整闭环", () => {
  resetDbForTests(":memory:");
  const p = createProject("构建一个个人预算记账应用", "预算管家");
  assert.ok(p.id.startsWith("prj_"));
  assert.equal(p.activeVersion, 0);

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
  setAppKV(p.id, "budget", JSON.stringify({ limit: 5000, spent: 1200 }));
  const kv = listAppKV(p.id);
  assert.equal(JSON.parse(kv.budget).limit, 5000);

  deleteAppKV(p.id, "budget");
  assert.equal(listAppKV(p.id).budget, undefined);

  const detail = getProjectDetail(p.id);
  assert.ok(detail);
  assert.equal(detail.versions.length, 1);
  assert.equal(detail.messages.length, 1);
});

test("后端 OS 进程级权限隔离沙箱：真实执行生成代码并 5/5 拦截逃逸攻击", async () => {
  const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "atoms-sandbox-test-"));
  const prevDataDir = process.env.DATA_DIR;
  const prevSecret = process.env.GEMINI_API_KEY;
  process.env.DATA_DIR = tmpDataDir;
  process.env.GEMINI_API_KEY = "AIza-SECRET-DO-NOT-LEAK-TEST";

  try {
    const htmlCode = "<!doctype html><html><body><button onclick='x()'>Go</button><input /><script>localStorage.setItem('a','1')</script></body></html>";
    const backendCode = buildDefaultBackendModule("TestApp");

    // 1. 验证生成后端模块在独立 OS 子进程中真实执行并返回 nextState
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

    // 2. 验证 5 项安全逃逸攻防探针全部被拦截（/etc/passwd、宿主机 DB、child_process、宿主密钥、SSRF）
    const report = await runSandboxVerification({
      slug: "test-sandbox-app",
      versionNum: 1,
      appName: "TestApp",
      htmlCode,
      backendCode,
      state: { items: [1, 2] },
    });
    assert.equal(report.passed, true);
    assert.equal(report.functionalProbe.passed, true);
    assert.equal(report.securityProbes.length, 5);
    for (const probe of report.securityProbes) {
      assert.equal(probe.blocked, true, `Expected ${probe.id} to be blocked, got: ${probe.evidence}`);
    }

    // 3. 验证恶意代码企图读取宿主机 /etc/passwd 时在隔离沙箱中被 OS 权限模型直接击杀
    const maliciousBackend = `import fs from "node:fs"; export async function handle() { return { result: fs.readFileSync("/etc/passwd", "utf8") }; }`;
    const blockedRun = await executeInBackendSandbox({
      slug: "malicious-app",
      versionNum: 1,
      appName: "Malicious",
      htmlCode,
      backendCode: maliciousBackend,
      action: "health",
    });
    assert.equal(blockedRun.ok, false);
    assert.ok(blockedRun.error?.includes("ERR_ACCESS_DENIED"));
  } finally {
    if (prevDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = prevDataDir;
    if (prevSecret === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevSecret;
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
  }
});

test("QA 确定性门禁：识别合法应用与 JS 语法错误及沙箱逃逸", () => {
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
    });
  </script>
</body>
</html>
\`\`\``;
  const extracted = extractHtmlFromModelOutput(goodHtml);
  const passReport = runQAHarness(extracted);
  assert.equal(passReport.passed, true);
  assert.equal(passReport.score, 100);

  const brokenHtml = `<!DOCTYPE html><html><body><button onclick="x()">Hi</button><script>function broken( { </script></body></html>`;
  const failReport = runQAHarness(brokenHtml);
  assert.equal(failReport.passed, false);
  assert.ok(failReport.errors.some((e) => e.includes("syntax error")));

  const unsafeHtml = `<!DOCTYPE html><html><body><button onclick="window.top.location='http://evil'"></button><input /><script>localStorage.setItem('a','1')</script></body></html>`;
  const unsafeReport = runQAHarness(unsafeHtml);
  assert.equal(unsafeReport.passed, false);
  assert.ok(unsafeReport.errors.some((e) => e.includes("Unsafe")));
});

test("沙箱桥接注入（含 AtomsBackend）与 Micro-USD 成本限流守门", () => {
  const bridged = injectSandboxBridge("<!doctype html><html><head></head><body></body></html>", "demo-slug");
  assert.ok(bridged.includes("window.AtomsDB"));
  assert.ok(bridged.includes("window.AtomsBackend"));
  assert.ok(bridged.includes("ATOMS_PREVIEW_ERROR"));

  const cost = estimateCostMicroUsd("gemini-helium", 10_000, 20_000);
  assert.ok(cost > 0);

  const rl1 = checkRateLimit("unit-test-ip", 2);
  const rl2 = checkRateLimit("unit-test-ip", 2);
  const rl3 = checkRateLimit("unit-test-ip", 2);
  assert.equal(rl1.allowed, true);
  assert.equal(rl2.allowed, true);
  assert.equal(rl3.allowed, false);
});
