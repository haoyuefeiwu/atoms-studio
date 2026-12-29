import vm from "node:vm";
import type { QACheckItem, QAReport } from "./types";

// Iris（QA Agent）确定性静态与语法门禁：
// 零成本、毫秒级校验生成的 HTML 应用，发现 JS 语法错误、未接 AtomsDB / AtomsBackend 或越权调用时拦截发布并触发 Alex 自动修复。

export function extractHtmlFromModelOutput(raw: string): string {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:html)?\s*\n([\s\S]*?)```/i);
  if (fenced && fenced[1]) {
    return fenced[1].trim();
  }
  const docStart = trimmed.search(/<!doctype\s+html|<html[\s>]/i);
  if (docStart >= 0) {
    const docEnd = trimmed.lastIndexOf("</html>");
    if (docEnd > docStart) {
      return trimmed.slice(docStart, docEnd + "</html>".length).trim();
    }
    return trimmed.slice(docStart).trim();
  }
  return trimmed;
}

export function runQAHarness(html: string, repaired = false): QAReport {
  const checks: QACheckItem[] = [];
  const errors: string[] = [];

  // 1. 完整 HTML 文档结构检查（同时校验 <script> 成对闭合，防止流式截断）
  const openScriptCount = (html.match(/<script\b/gi) || []).length;
  const closeScriptCount = (html.match(/<\/script>/gi) || []).length;
  const hasDocStructure =
    /<html[\s>]/i.test(html) &&
    /<body[\s>]/i.test(html) &&
    /<\/html>\s*$/i.test(html) &&
    openScriptCount > 0 &&
    openScriptCount === closeScriptCount;
  checks.push({
    id: "html_structure",
    label: "完整 HTML5 文档结构",
    passed: hasDocStructure,
    detail: hasDocStructure
      ? "检测到完整的 <html>/<body>/<script> 闭合结构"
      : "缺少 <html>、<body>、</script> 或结束标签 </html>（可能存在输出截断）",
  });
  if (!hasDocStructure) {
    errors.push("HTML document is incomplete, has unclosed <script>, or is missing closing </html> tag.");
  }

  // 2. 真实交互元素检查（按钮 / 输入框 / 画布 / 表单事件，兼容原生事件与 Vue 3 响应式指令）
  const interactiveMatches =
    html.match(/<(button|input|select|textarea|form|canvas)\b/gi) || [];
  const hasInteractiveLogic =
    interactiveMatches.length >= 2 &&
    /(addEventListener|onclick=|onsubmit=|onchange=|oninput=|@click|@submit|@change|@input|@keydown|@keyup|v-on:|v-model)/i.test(
      html
    );
  checks.push({
    id: "interactive_controls",
    label: "真实交互组件与事件绑定",
    passed: hasInteractiveLogic,
    detail: hasInteractiveLogic
      ? `检测到 ${interactiveMatches.length} 个交互控件与事件处理逻辑`
      : "交互控件或事件监听不足，疑似静态展示页面",
  });
  if (!hasInteractiveLogic) {
    errors.push("App lacks interactive controls or event listeners.");
  }

  // 3. 跨设备服务端持久化接线检查（必须同时包含 window.AtomsDB.get 与 set 读写闭环）
  const hasAtomsDbGet = /\bAtomsDB\s*\.\s*get\s*\(/.test(html);
  const hasAtomsDbSet = /\bAtomsDB\s*\.\s*set\s*\(/.test(html);
  const hasAtomsDb = hasAtomsDbGet && hasAtomsDbSet;
  checks.push({
    id: "persistence_hook",
    label: "跨设备持久化读写闭环（window.AtomsDB.get + set）",
    passed: hasAtomsDb,
    detail: hasAtomsDb
      ? "已接入 window.AtomsDB.get/set 完整服务端持久化读写闭环"
      : "未同时检测到 window.AtomsDB.get() 与 window.AtomsDB.set() 读写调用",
  });
  if (!hasAtomsDb) {
    errors.push("App must both read and write persisted state via window.AtomsDB.get(...) and window.AtomsDB.set(...).");
  }

  // 4. 前后端隔离沙箱联动检查（确认前端真实调用 window.AtomsBackend.invoke(...)）
  const hasAtomsBackend = /\bAtomsBackend\s*\.\s*invoke\s*\(/.test(html);
  checks.push({
    id: "backend_sandbox_hook",
    label: "隔离后端沙箱联动（window.AtomsBackend）",
    passed: hasAtomsBackend,
    detail: hasAtomsBackend
      ? "前端已真实对接 window.AtomsBackend.invoke 隔离后端服务"
      : "未检测到 window.AtomsBackend.invoke 调用，前后端未打通",
  });
  if (!hasAtomsBackend) {
    errors.push("App must invoke window.AtomsBackend.invoke(...) to connect the isolated backend sandbox.");
  }

  // 5. 使用 Node vm.Script 确定性校验所有内联 <script> 的 JavaScript 语法
  const scriptRegex = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;
  const scriptErrors: string[] = [];
  let scriptCount = 0;
  let match: RegExpExecArray | null;
  while ((match = scriptRegex.exec(html)) !== null) {
    const code = match[1]?.trim();
    if (!code) continue;
    scriptCount++;
    try {
      new vm.Script(code, { filename: `inline-script-${scriptCount}.js` });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      scriptErrors.push(`Script #${scriptCount}: ${msg}`);
    }
  }
  const jsValid = scriptCount > 0 && scriptErrors.length === 0;
  checks.push({
    id: "js_syntax",
    label: "JavaScript 语法零错误校验（vm.Script）",
    passed: jsValid,
    detail: jsValid
      ? `已通过 ${scriptCount} 段内联脚本语法编译校验`
      : scriptCount === 0
      ? "未找到可执行的内联 <script> 逻辑"
      : `脚本语法错误：${scriptErrors.join("; ")}`,
  });
  if (!jsValid) {
    errors.push(
      scriptCount === 0
        ? "No inline <script> logic found."
        : `JavaScript syntax error: ${scriptErrors.join("; ")}`
    );
  }

  // 6. 沙箱安全边界检查（禁止逃逸父窗口导航或读取敏感 Cookie）
  const unsafeEscape = /(window\.top\.location|parent\.location|document\.cookie)/i.test(html);
  checks.push({
    id: "sandbox_safety",
    label: "前端沙箱安全隔离检查",
    passed: !unsafeEscape,
    detail: unsafeEscape
      ? "检测到潜在的父窗口跳转或 Cookie 读取风险"
      : "未发现越权访问宿主窗口或敏感 Cookie 的危险调用",
  });
  if (!unsafeEscape) {
    // ok
  } else {
    errors.push("Unsafe parent window or cookie access detected.");
  }

  const passedCount = checks.filter((c) => c.passed).length;
  const score = Math.round((passedCount / checks.length) * 100);
  const criticalPassed =
    hasDocStructure && hasInteractiveLogic && hasAtomsDb && hasAtomsBackend && jsValid && !unsafeEscape;

  return {
    passed: criticalPassed && errors.length === 0,
    score,
    checks,
    errors,
    repaired,
  };
}
