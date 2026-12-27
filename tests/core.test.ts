import assert from "node:assert/strict";
import test from "node:test";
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

test("沙箱桥接注入与 Micro-USD 成本限流守门", () => {
  const bridged = injectSandboxBridge("<!doctype html><html><head></head><body></body></html>", "demo-slug");
  assert.ok(bridged.includes("window.AtomsDB"));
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
