import vm from "node:vm";
import type { QACheckItem, QAReport } from "./types";

// Iris（QA Agent）确定性静态与语法门禁：
// 零成本、毫秒级校验生成的 HTML 应用，发现 JS 语法错误或关键结构缺失时触发 Alex 自动修复。

export function extractHtmlFromModelOutput(raw: string): string {
  const trimmed = raw.trim();
  // 优先提取 ```html ... ``` 代码块
  const fenced = trimmed.match(/```(?:html)?\s*\n([\s\S]*?)```/i);
  if (fenced && fenced[1]) {
    return fenced[1].trim();
  }
  // 次优提取从 <!DOCTYPE html> 或 <html 开始到 </html> 结束的完整文档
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

  // 1. 完整 HTML 文档结构检查
  const hasDocStructure =
    /<html[\s>]/i.test(html) && /<body[\s>]/i.test(html) && /<\/html>\s*$/i.test(html);
  checks.push({
    id: "html_structure",
    label: "完整 HTML5 文档结构",
    passed: hasDocStructure,
    detail: hasDocStructure
      ? "检测到完整的 <html>/<body> 闭合结构"
      : "缺少 <html>、<body> 或结束标签 </html>（可能存在截断）",
  });
  if (!hasDocStructure) {
    errors.push("HTML document is incomplete or missing closing </html> tag.");
  }

  // 2. 真实交互元素检查（按钮 / 输入框 / 画布 / 表单事件）
  const interactiveMatches =
    html.match(/<(button|input|select|textarea|form|canvas)\b/gi) || [];
  const hasInteractiveLogic =
    interactiveMatches.length >= 2 &&
    /(addEventListener|onclick=|onsubmit=|onchange=|oninput=)/i.test(html);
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

  // 3. 数据持久化接线检查（window.AtomsDB 或 localStorage）
  const hasPersistence = /(AtomsDB|localStorage)/i.test(html);
  checks.push({
    id: "persistence_hook",
    label: "数据持久化接线（AtomsDB / localStorage）",
    passed: hasPersistence,
    detail: hasPersistence
      ? "已接入状态持久化存储，刷新页面可保留用户数据"
      : "未检测到 AtomsDB 或 localStorage 持久化调用",
  });
  if (!hasPersistence) {
    errors.push("App does not persist user data via window.AtomsDB or localStorage.");
  }

  // 4. 使用 Node vm.Script 确定性校验所有内联 <script> 的 JavaScript 语法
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

  // 5. 沙箱安全边界检查（禁止逃逸父窗口导航或破坏宿主页面）
  const unsafeEscape = /(window\.top\.location|parent\.location|document\.cookie)/i.test(html);
  checks.push({
    id: "sandbox_safety",
    label: "沙箱安全隔离检查",
    passed: !unsafeEscape,
    detail: unsafeEscape
      ? "检测到潜在的父窗口跳转或 Cookie 读取风险"
      : "未发现越权访问宿主窗口或敏感 Cookie 的危险调用",
  });
  if (unsafeEscape) {
    errors.push("Unsafe parent window or cookie access detected.");
  }

  const passedCount = checks.filter((c) => c.passed).length;
  const score = Math.round((passedCount / checks.length) * 100);
  // 核心硬条件：结构完整 + JS 语法无误 + 沙箱安全
  const criticalPassed = hasDocStructure && jsValid && !unsafeEscape;

  return {
    passed: criticalPassed && errors.length === 0,
    score,
    checks,
    errors,
    repaired,
  };
}
