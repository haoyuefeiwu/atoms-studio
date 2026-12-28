import {
  buildDefaultBackendModule,
  materializeSandboxWorkspace,
  runSandboxVerification,
} from "./backend-sandbox";
import { estimateCostMicroUsd, recordDailySpend } from "./costgate";
import {
  addMessage,
  getNextVersionNum,
  getProjectById,
  getVersion,
  saveAgentTrace,
  saveVersion,
  updateProjectMeta,
} from "./db";
import { callGeminiText, sanitizeModel, streamGeminiText } from "./gemini";
import { extractHtmlFromModelOutput, runQAHarness } from "./qa-harness";
import type {
  AgentTrace,
  PRD,
  Project,
  ProjectVersion,
  QAReport,
  SandboxReport,
  SSEEvent,
} from "./types";

// 4 智能体协同编排器（还原 MetaGPT / Atoms.dev 核心团队协作链路）：
// Emma (PM) -> Bob (Architect) -> Alex (Full-Stack Engineer, 流式出码) -> Iris (QA Harness + 自动修复)

function parsePrdJson(raw: string, fallbackPrompt: string): PRD {
  const cleaned = raw
    .trim()
    .replace(/^```(?:json)?\s*\n?/i, "")
    .replace(/\n?```\s*$/i, "")
    .trim();
  try {
    const obj = JSON.parse(cleaned) as Partial<PRD>;
    return {
      appName: obj.appName || fallbackPrompt.slice(0, 24),
      tagline: obj.tagline || "由 Atoms Studio 多智能体协同构建",
      targetUsers: obj.targetUsers || "通用产品体验者",
      coreFeatures:
        Array.isArray(obj.coreFeatures) && obj.coreFeatures.length > 0
          ? obj.coreFeatures.map(String)
          : ["核心交互界面", "实时状态更新", "数据持久化存储"],
      dataEntities:
        Array.isArray(obj.dataEntities) && obj.dataEntities.length > 0
          ? obj.dataEntities.map(String)
          : ["items"],
      uiStyle: obj.uiStyle || "现代简洁 SaaS 仪表盘风格",
      persistenceKeys:
        Array.isArray(obj.persistenceKeys) && obj.persistenceKeys.length > 0
          ? obj.persistenceKeys.map(String)
          : ["app_state"],
    };
  } catch {
    return {
      appName: fallbackPrompt.slice(0, 24),
      tagline: "AI 多智能体生成的交互式 Web 应用",
      targetUsers: "产品使用者",
      coreFeatures: ["核心业务交互", "实时视图反馈", "跨刷新持久化数据"],
      dataEntities: ["records"],
      uiStyle: "现代极简暗/亮色平衡设计",
      persistenceKeys: ["app_state"],
    };
  }
}

function extractJsFromModelOutput(raw: string): string {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:mjs|js|javascript)?\s*\n([\s\S]*?)```/i);
  if (fenced && fenced[1]) {
    return fenced[1].trim();
  }
  return trimmed;
}

export async function runMultiAgentPipeline(params: {
  projectId: string;
  userPrompt: string;
  apiKey: string;
  isByok: boolean;
  requestedModel?: string;
  emit: (evt: SSEEvent) => void;
}): Promise<{ project: Project; version: ProjectVersion; traces: AgentTrace[] }> {
  const project = getProjectById(params.projectId);
  if (!project) {
    throw new Error("Project not found");
  }

  const model = sanitizeModel(params.requestedModel);
  const versionNum = getNextVersionNum(project.id);
  const previousVersion =
    project.activeVersion > 0 ? getVersion(project.id, project.activeVersion) : null;
  const isIteration = Boolean(previousVersion);

  const pipelineStart = Date.now();
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCostMicroUsd = 0;
  const savedTraces: AgentTrace[] = [];

  updateProjectMeta(project.id, { status: "generating" });
  addMessage(project.id, "user", params.userPrompt);
  params.emit({ type: "run_start", projectId: project.id, versionNum, model });

  try {
    // =========================================================================
    // Stage 1: Emma (Product Manager) — 需求分析与结构化 PRD
    // =========================================================================
    params.emit({
      type: "agent_start",
      role: "pm",
      name: "Emma · 产品经理",
      label: isIteration ? "分析增量迭代需求并更新 PRD..." : "拆解产品需求并输出结构化 PRD...",
    });

    const pmStart = Date.now();
    const pmPrompt = isIteration
      ? `现有应用名称：${previousVersion?.prd?.appName || project.title}
现有核心功能：${JSON.stringify(previousVersion?.prd?.coreFeatures || [])}
用户新增迭代指令：${params.userPrompt}

请结合现有产品与增量需求，输出更新后的严格 JSON 对象（不要任何多余文字或解释）：`
      : `用户产品想法：${params.userPrompt}

请拆解为紧凑可落地的 MVP 规格，输出严格 JSON 对象（不要任何多余文字或解释）：`;

    const pmRes = await callGeminiText({
      apiKey: params.apiKey,
      model,
      temperature: 0.3,
      systemInstruction: `你是 Atoms Studio 的高级产品经理 Emma。请将用户输入精准拆解为可交互 Web 应用的 MVP PRD。
严格返回 JSON，包含以下键：
{
  "appName": "简短应用名称（中英文皆可，不超过18字）",
  "tagline": "一句话价值主张",
  "targetUsers": "目标用户",
  "coreFeatures": ["3到5条清晰可交互的功能点"],
  "dataEntities": ["核心数据实体名"],
  "uiStyle": "视觉风格与配色方向",
  "persistenceKeys": ["用于 AtomsDB/localStorage 持久化的键名数组"]
}`,
      input: pmPrompt,
    });

    const prd = parsePrdJson(pmRes.text, params.userPrompt);
    const pmMs = Date.now() - pmStart;
    const pmCost = estimateCostMicroUsd(model, pmRes.usage.inputTokens, pmRes.usage.outputTokens);
    totalInputTokens += pmRes.usage.inputTokens;
    totalOutputTokens += pmRes.usage.outputTokens;
    totalCostMicroUsd += pmCost;

    const pmSummary = `已定义《${prd.appName}》：${prd.coreFeatures.slice(0, 3).join(" / ")}`;
    savedTraces.push(
      saveAgentTrace({
        projectId: project.id,
        versionNum,
        agentRole: "pm",
        agentName: "Emma · 产品经理",
        status: "done",
        summary: pmSummary,
        durationMs: pmMs,
        inputTokens: pmRes.usage.inputTokens,
        outputTokens: pmRes.usage.outputTokens,
        costMicroUsd: pmCost,
      })
    );
    params.emit({
      type: "agent_done",
      role: "pm",
      name: "Emma · 产品经理",
      summary: pmSummary,
      durationMs: pmMs,
      inputTokens: pmRes.usage.inputTokens,
      outputTokens: pmRes.usage.outputTokens,
      costMicroUsd: pmCost,
      prd,
    });

    // =========================================================================
    // Stage 2: Bob (System Architect) — 架构、状态流转与持久化契约设计
    // =========================================================================
    params.emit({
      type: "agent_start",
      role: "architect",
      name: "Bob · 架构师",
      label: "设计组件拆分、状态机与 AtomsDB 持久化契约...",
    });

    const archStart = Date.now();
    const archRes = await callGeminiText({
      apiKey: params.apiKey,
      model,
      temperature: 0.25,
      systemInstruction: `你是 Atoms Studio 的系统架构师 Bob。请基于 PRD 输出一份极简、可直接指导前端工程师编码的技术设计方案（Markdown，控制在 260 字以内），包含：
1. 页面布局与核心组件模块；
2. 状态结构与数据持久化方案（优先异步调用全局 window.AtomsDB.get/set，并兼容 localStorage）；
3. 关键交互与边界兜底（空状态、表单校验、响应式布局）。`,
      input: `PRD：\n${JSON.stringify(prd, null, 2)}\n\n原始用户需求：${params.userPrompt}`,
    });

    const architectureMd = archRes.text.trim();
    const archMs = Date.now() - archStart;
    const archCost = estimateCostMicroUsd(
      model,
      archRes.usage.inputTokens,
      archRes.usage.outputTokens
    );
    totalInputTokens += archRes.usage.inputTokens;
    totalOutputTokens += archRes.usage.outputTokens;
    totalCostMicroUsd += archCost;

    const archSummary = `已完成模块拆分与 AtomsDB 持久化契约设计（${architectureMd.length} 字）`;
    savedTraces.push(
      saveAgentTrace({
        projectId: project.id,
        versionNum,
        agentRole: "architect",
        agentName: "Bob · 架构师",
        status: "done",
        summary: archSummary,
        durationMs: archMs,
        inputTokens: archRes.usage.inputTokens,
        outputTokens: archRes.usage.outputTokens,
        costMicroUsd: archCost,
      })
    );
    params.emit({
      type: "agent_done",
      role: "architect",
      name: "Bob · 架构师",
      summary: archSummary,
      durationMs: archMs,
      inputTokens: archRes.usage.inputTokens,
      outputTokens: archRes.usage.outputTokens,
      costMicroUsd: archCost,
      architectureMd,
    });

    // =========================================================================
    // Stage 3: Alex (Full-Stack Engineer) — 流式生成自包含可运行应用
    // =========================================================================
    params.emit({
      type: "agent_start",
      role: "engineer",
      name: "Alex · 全栈工程师",
      label: isIteration ? "基于当前版本流式迭代升级应用代码..." : "流式编写可运行的自包含 Web 应用...",
    });

    const engStart = Date.now();
    const engineerSystem = `你是 Atoms Studio 的顶级全栈与 UI 工程师 Alex。
你的任务是生成一个**单文件、零外部构建依赖、开箱即用、审美达到一线商业产品水准**的完整 HTML5 应用。

严格工程铁律：
1. 直接输出完整的 <!DOCTYPE html> ... </html> 文档（不要任何解释性前后缀文字）。
2. 所有样式全部写在 <style> 标签内（现代 CSS 变量、Grid/Flexbox、柔和渐变、微动效、精致圆角与阴影，**禁止依赖外部 CDN CSS/JS**，确保中国大陆无梯子环境 100% 秒开零白屏！）。
3. 所有交互逻辑写在 <script> 内，必须使用标准原生 ES6+ JavaScript，确保零语法错误、无未定义变量、按钮/表单/筛选/增删改查/图表/Canvas 100% 真实可玩。
4. **必须接入数据持久化**：初始化时优先使用 \`window.AtomsDB ? await window.AtomsDB.get(key, defaultData) : JSON.parse(localStorage.getItem(key) || 'null') || defaultData\`，变更时同时调用 \`if (window.AtomsDB) { window.AtomsDB.set(key, state); } else { localStorage.setItem(key, JSON.stringify(state)); }\`。首次打开须预置 4–6 条逼真示范数据，让评审人一打开就能看到饱满效果并立即互动。
5. 语言与用户需求保持一致（中文需求全中文 UI，英文需求全英文 UI），同时兼容桌面端与移动端视口，内置优雅的 Toast 反馈提示。
6. 严禁访问 window.top.location / parent.location / document.cookie。
7. 保持代码极度精炼高内聚（总长度控制在 350–550 行以内、无冗余长注释），保证高速流式输出与极速渲染。`;

    const engineerInput = isIteration
      ? `用户新增迭代要求：${params.userPrompt}

更新后的 PRD：
${JSON.stringify(prd, null, 2)}

架构设计：
${architectureMd}

当前线上版本（v${previousVersion!.versionNum}）完整代码：
\`\`\`html
${previousVersion!.htmlCode}
\`\`\`

请在完整保留原有可用能力与数据结构的基础上，实现用户的最新修改要求，直接输出更新后的完整 <!DOCTYPE html> ... </html>：`
      : `用户需求：${params.userPrompt}

PRD 规格：
${JSON.stringify(prd, null, 2)}

架构设计：
${architectureMd}

请直接输出完整、精致、可立即交互试玩的 <!DOCTYPE html> ... </html>：`;

    const engRes = await streamGeminiText({
      apiKey: params.apiKey,
      model,
      temperature: 0.35,
      systemInstruction: engineerSystem,
      input: engineerInput,
      onDelta: (chunk, totalChars) => {
        params.emit({ type: "code_delta", chunk, totalChars });
      },
    });

    let htmlCode = extractHtmlFromModelOutput(engRes.text);
    let engMs = Date.now() - engStart;
    let engIn = engRes.usage.inputTokens;
    let engOut = engRes.usage.outputTokens;
    let engCost = estimateCostMicroUsd(model, engIn, engOut);

    // 同步由 Alex 生成该应用专属的隔离后端服务模块 backend.mjs（将在 Node 24 OS 权限沙箱子进程中真实执行）
    let backendCode = buildDefaultBackendModule(prd.appName);
    try {
      const beRes = await callGeminiText({
        apiKey: params.apiKey,
        model,
        temperature: 0.2,
        thinkingLevel: "minimal",
        systemInstruction: `你是全栈后端工程师 Alex。请为该应用生成一个极简、纯标准 ES Module 的 Node 24 后端处理模块 backend.mjs（将运行在 --permission 隔离沙箱子进程中，无网络、无文件写入、无子进程权限）。
硬性契约：
1. 必须且只需导出 \`export async function handle({ action = "health", payload = {}, state = {} })\`；
2. 必须支持 action: "health" / "summary"（返回应用名、运行时 PID、统计指标与时间戳）、"echo_validate"（校验 payload 并将日志追加至 nextState._sandbox_logs）、"export_summary_csv"（基于 state 生成真实 CSV 文本）；
3. 严禁 import 任何第三方 npm 包，严禁读写宿主文件或调用网络；代码控制在 70 行以内，直接输出纯 JS 代码。`,
        input: `应用名：${prd.appName}\n核心功能：${prd.coreFeatures.join("；")}\n持久化键：${prd.persistenceKeys.join(", ")}`,
      });
      const extractedBe = extractJsFromModelOutput(beRes.text);
      if (extractedBe.includes("export async function handle")) {
        backendCode = extractedBe;
      }
      engIn += beRes.usage.inputTokens;
      engOut += beRes.usage.outputTokens;
      engCost += estimateCostMicroUsd(model, beRes.usage.inputTokens, beRes.usage.outputTokens);
    } catch {
      // 若后端脚本生成偶发异常，安全降级为内置标准隔离后端模块
    }

    // =========================================================================
    // Stage 4: Iris (QA Harness + 真实后端 OS 沙箱执行与安全逃逸攻防自测)
    // =========================================================================
    params.emit({
      type: "agent_start",
      role: "qa",
      name: "Iris · QA 门禁官",
      label: "执行 HTML/JS 静态校验 + 启动 Node 24 隔离后端沙箱实测与 5 项安全逃逸拦截验证...",
    });

    const qaStart = Date.now();
    let qaReport: QAReport = runQAHarness(htmlCode, false);
    let repaired = false;

    if (!qaReport.passed) {
      // 自动触发 1 轮定向修复，体现确定性 Harness 闭环能力
      const fixRes = await callGeminiText({
        apiKey: params.apiKey,
        model,
        temperature: 0.2,
        systemInstruction:
          "你是资深全栈修复专家 Alex。下面是一份未通过 QA 静态门禁的 HTML5 应用，请精准修复列出的所有问题，直接输出完整可运行的 <!DOCTYPE html> ... </html>，不要任何多余说明。",
        input: `QA 门禁报错清单：\n- ${qaReport.errors.join("\n- ")}\n\n待修复源码：\n${htmlCode}`,
      });

      const fixedHtml = extractHtmlFromModelOutput(fixRes.text);
      const recheck = runQAHarness(fixedHtml, true);
      engIn += fixRes.usage.inputTokens;
      engOut += fixRes.usage.outputTokens;
      engCost += estimateCostMicroUsd(model, fixRes.usage.inputTokens, fixRes.usage.outputTokens);
      engMs = Date.now() - engStart;

      if (recheck.score >= qaReport.score) {
        htmlCode = fixedHtml;
        qaReport = recheck;
        repaired = true;
      }
    }

    // 将多文件工程落盘并在真实 Node 24 --permission 隔离沙箱子进程中运行功能 + 5 项安全逃逸探针
    materializeSandboxWorkspace({
      slug: project.slug,
      versionNum,
      appName: prd.appName,
      htmlCode,
      backendCode,
    });
    let sandboxReport: SandboxReport = await runSandboxVerification({
      slug: project.slug,
      versionNum,
      appName: prd.appName,
      htmlCode,
      backendCode,
    });
    if (!sandboxReport.functionalProbe.passed) {
      // 若 AI 生成的 backend.mjs 执行异常，自动自愈降级为已验证标准隔离后端并重测
      backendCode = buildDefaultBackendModule(prd.appName);
      sandboxReport = await runSandboxVerification({
        slug: project.slug,
        versionNum,
        appName: prd.appName,
        htmlCode,
        backendCode,
      });
    }

    totalInputTokens += engIn;
    totalOutputTokens += engOut;
    totalCostMicroUsd += engCost;

    const engSummary = `生成多文件工程（index.html ${htmlCode.length.toLocaleString()} 字符 + backend.mjs ${backendCode.length.toLocaleString()} 字符${
      repaired ? "，已自动自愈修复" : ""
    }）`;
    savedTraces.push(
      saveAgentTrace({
        projectId: project.id,
        versionNum,
        agentRole: "engineer",
        agentName: "Alex · 全栈工程师",
        status: repaired ? "repaired" : "done",
        summary: engSummary,
        durationMs: engMs,
        inputTokens: engIn,
        outputTokens: engOut,
        costMicroUsd: engCost,
      })
    );
    params.emit({
      type: "agent_done",
      role: "engineer",
      name: "Alex · 全栈工程师",
      summary: engSummary,
      durationMs: engMs,
      inputTokens: engIn,
      outputTokens: engOut,
      costMicroUsd: engCost,
    });

    const qaMs = Date.now() - qaStart;
    const blockedCount = sandboxReport.securityProbes.filter((p) => p.blocked).length;
    const qaAllGreen = qaReport.passed && sandboxReport.passed;
    const qaSummary = qaAllGreen
      ? `前端 QA ${qaReport.score} 分 + 后端 OS 沙箱实跑通过（PID ${sandboxReport.functionalProbe.pid}，${blockedCount}/${sandboxReport.securityProbes.length} 项逃逸拦截）`
      : `前端 QA ${qaReport.score} 分 / 后端沙箱 ${sandboxReport.passed ? "通过" : "异常"}`;

    savedTraces.push(
      saveAgentTrace({
        projectId: project.id,
        versionNum,
        agentRole: "qa",
        agentName: "Iris · QA 门禁官",
        status: qaAllGreen ? "done" : "error",
        summary: qaSummary,
        durationMs: qaMs,
        inputTokens: 0,
        outputTokens: 0,
        costMicroUsd: 0,
      })
    );
    params.emit({
      type: "agent_done",
      role: "qa",
      name: "Iris · QA 门禁官",
      summary: qaSummary,
      durationMs: qaMs,
      inputTokens: 0,
      outputTokens: 0,
      costMicroUsd: 0,
      qaReport,
      sandboxReport,
    });

    // 记录服务端每日消耗（仅当使用服务端内置 Key 时计入全局熔断）
    if (!params.isByok) {
      recordDailySpend(totalCostMicroUsd);
    }

    const totalDurationMs = Date.now() - pipelineStart;
    const summaryText = isIteration
      ? `v${versionNum} 迭代完成：${params.userPrompt.slice(0, 60)}`
      : `v${versionNum} 初始构建：${prd.appName} — ${prd.tagline}`;

    const version = saveVersion({
      projectId: project.id,
      versionNum,
      summary: summaryText,
      prd,
      architectureMd,
      htmlCode,
      backendCode,
      qaReport,
      sandboxReport,
      model,
      inputTokens: totalInputTokens,
      outputTokens: totalOutputTokens,
      costMicroUsd: totalCostMicroUsd,
      durationMs: totalDurationMs,
    });

    const updatedProject = updateProjectMeta(project.id, {
      title: prd.appName || project.title,
      status: "ready",
      activeVersion: versionNum,
    })!;

    addMessage(
      project.id,
      "assistant",
      `已完成 v${versionNum}《${prd.appName}》（耗时 ${(totalDurationMs / 1000).toFixed(
        1
      )}s，前端 QA ${qaReport.score}/100，后端隔离沙箱实跑 PID ${
        sandboxReport.functionalProbe.pid
      } 且 ${blockedCount}/${sandboxReport.securityProbes.length} 项安全逃逸已拦截）。可直接在右侧预览试玩、切到「后端沙箱」实测隔离进程，或点击右上角「分享链接」跨设备同步访问。`,
      "Atoms Team"
    );

    params.emit({
      type: "run_complete",
      project: updatedProject,
      version,
      traces: savedTraces,
    });

    return { project: updatedProject, version, traces: savedTraces };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    updateProjectMeta(project.id, { status: "error" });
    addMessage(project.id, "system", `生成中断：${message}`, "System");
    params.emit({ type: "run_error", message });
    throw err;
  }
}
