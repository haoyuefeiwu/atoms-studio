import {
  archiveImmutableVersionFiles,
  buildDefaultBackendModule,
  runSandboxVerification,
} from "./backend-sandbox";
import {
  type BudgetReservation,
  computeSafeMaxOutputTokens,
  estimateCostMicroUsd,
} from "./costgate";
import {
  addMessage,
  finalizeGenerationLease,
  getProjectById,
  getVersion,
  isGenerationLeaseActive,
  saveAgentTrace,
  saveVersion,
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
// Emma (PM) -> Bob (Architect) -> Alex (Full-Stack Engineer, 流式出码 + 隔离后端模块) -> Iris (QA 门禁 + 真实无网后端沙箱 6/6 逃逸自测 + 硬发布门禁)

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
          : ["核心交互界面", "实时状态更新", "跨设备数据持久化与隔离后端联动"],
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
      coreFeatures: ["核心业务交互", "实时视图反馈", "跨设备持久化与隔离后端服务"],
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
  versionNum: number;
  leaseId: string;
  previousStatus: Project["status"];
  baseVersionNum?: number;
  userPrompt: string;
  apiKey: string;
  isByok: boolean;
  requestedModel?: string;
  budgetReservation?: BudgetReservation;
  emit: (evt: SSEEvent) => void;
}): Promise<{ project: Project; version: ProjectVersion; traces: AgentTrace[] }> {
  const project = getProjectById(params.projectId);
  if (!project) {
    throw new Error("Project not found");
  }

  const model = sanitizeModel(params.requestedModel);
  const versionNum = params.versionNum;
  const targetBaseVer = params.baseVersionNum || project.activeVersion;
  const previousVersion = targetBaseVer > 0 ? getVersion(project.id, targetBaseVer) : null;
  const isIteration = Boolean(previousVersion);

  const pipelineStart = Date.now();
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCostMicroUsd = 0;
  const savedTraces: AgentTrace[] = [];

  const assertStillOwnerAndWithinBudget = (stageLabel: string) => {
    if (!isGenerationLeaseActive(project.id, params.leaseId)) {
      throw new Error(`生成租约已失效或被新任务接管，已中止旧任务（阶段：${stageLabel}）`);
    }
    if (
      !params.isByok &&
      params.budgetReservation &&
      totalCostMicroUsd >= params.budgetReservation.maxRunSpendMicroUsd
    ) {
      throw new Error(
        `已触发单日公共预算硬上限（阶段：${stageLabel}），请填入自有 Gemini API Key 继续使用`
      );
    }
  };

  const getCallMaxOutputTokens = (
    stageLabel: string,
    inputChars: number,
    stageHardCap: number
  ): number | undefined => {
    assertStillOwnerAndWithinBudget(stageLabel);
    if (params.isByok || !params.budgetReservation) return stageHardCap;
    const remaining = params.budgetReservation.maxRunSpendMicroUsd - totalCostMicroUsd;
    const allowedOut = computeSafeMaxOutputTokens(model, inputChars, remaining, stageHardCap);
    if (allowedOut < 128) {
      throw new Error(
        `剩余独占公共预算不足以完成阶段「${stageLabel}」，请填入自有 Gemini API Key 继续使用`
      );
    }
    return allowedOut;
  };

  try {
    addMessage(project.id, "user", params.userPrompt);
    params.emit({ type: "run_start", projectId: project.id, versionNum, model });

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

    const pmSystem = `你是 Atoms Studio 的高级产品经理 Emma。请将用户输入精准拆解为可交互 Web 应用的 MVP PRD。
严格返回 JSON，包含以下键：
{
  "appName": "简短应用名称（中英文皆可，不超过18字）",
  "tagline": "一句话价值主张",
  "targetUsers": "目标用户",
  "coreFeatures": ["3到5条清晰可交互的功能点"],
  "dataEntities": ["核心数据实体名"],
  "uiStyle": "视觉风格与配色方向",
  "persistenceKeys": ["用于 AtomsDB 服务端持久化的键名数组"]
}`;
    const pmMaxOut = getCallMaxOutputTokens("PM", pmSystem.length + pmPrompt.length, 2048);
    const pmRes = await callGeminiText({
      apiKey: params.apiKey,
      model,
      temperature: 0.3,
      maxOutputTokens: pmMaxOut,
      systemInstruction: pmSystem,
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
    // Stage 2: Bob (System Architect) — 架构、前后端沙箱契约与持久化设计
    // =========================================================================
    assertStillOwnerAndWithinBudget("Architect");
    params.emit({
      type: "agent_start",
      role: "architect",
      name: "Bob · 架构师",
      label: "设计组件拆分、AtomsDB 持久化与隔离后端契约...",
    });

    const archStart = Date.now();
    const archSystem = `你是 Atoms Studio 的系统架构师 Bob。请基于 PRD 输出一份极简、可直接指导全栈工程师编码的技术设计方案（Markdown，控制在 260 字以内），包含：
1. 页面布局与核心组件模块；
2. 状态结构与跨设备持久化方案（严格使用 window.AtomsDB.get/set）；
3. 前端如何调用隔离后端服务 window.AtomsBackend.invoke("summary" / "echo_validate" / "export_summary_csv") 展示服务端实时状态与导出能力。`;
    const archInput = `PRD：\n${JSON.stringify(prd, null, 2)}\n\n原始用户需求：${params.userPrompt}`;
    const archMaxOut = getCallMaxOutputTokens("Architect", archSystem.length + archInput.length, 2048);
    const archRes = await callGeminiText({
      apiKey: params.apiKey,
      model,
      temperature: 0.25,
      maxOutputTokens: archMaxOut,
      systemInstruction: archSystem,
      input: archInput,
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

    const archSummary = `已完成组件、AtomsDB 持久化与隔离后端契约设计（${architectureMd.length} 字）`;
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
    // Stage 3: Alex (Full-Stack Engineer) — 流式生成前端 + 隔离后端模块
    // =========================================================================
    assertStillOwnerAndWithinBudget("Engineer");
    params.emit({
      type: "agent_start",
      role: "engineer",
      name: "Alex · 全栈工程师",
      label: isIteration ? "基于指定版本流式迭代升级全栈应用代码..." : "流式编写可运行的前后端协同应用...",
    });

    const engStart = Date.now();
    const engineerSystem = `你是 Atoms Studio 的顶级全栈与 UI 工程师 Alex。
你的任务是生成一个**单文件前端（零外部 CDN 依赖、开箱即用、一线商业审美）**并真实对接平台注入的隔离后端服务与服务端持久化 API。

严格工程铁律：
1. 直接输出完整的 <!DOCTYPE html> ... </html> 文档（不要任何解释性前后缀文字），**务必完整输出到 </script></body></html> 闭合，严禁截断**。
2. 所有样式写在 <style> 内且保持紧凑精炼（建议 60–110 行 CSS，绝不堆砌冗长动画或冗余样式），**严禁引入任何外部 CDN CSS/JS（不要 unpkg/jsdelivr/cdn）**，确保中国大陆无梯子环境 100% 秒开零白屏。
3. **内置 Vue 3 原生支持**：
   - 若用户需求提到 **Vue 3 / Vue**，平台已在运行时自动预注入全局 \`window.Vue\`（提供 \`createApp, ref, reactive, computed, watch, onMounted, onUnmounted, nextTick\`）。
   - 请直接用普通 \`<script>\`（不要 \`type="module"\`，不要 \`import\` 语句）编写：\`const { createApp, ref, reactive, computed, onMounted, onUnmounted } = window.Vue;\`，并使用 \`createApp({ setup() { ... } }).mount('#app')\`，在 \`#app\` 上加 \`v-cloak\` 并在 CSS 中写 \`[v-cloak]{display:none}\`。
   - 若用户未指定 Vue，则使用标准 ES6+ 原生 JS，所有按钮/表单/筛选/增删改查/Canvas 100% 真实可用。
4. **必须接入跨设备持久化 window.AtomsDB**：
   - 初始化时调用 \`await window.AtomsDB.get(key, defaultData)\`；每次数据变更时**先立即更新界面响应式状态，再异步 \`await window.AtomsDB.set(key, plainData)\`**（用 try/catch 避免存储异常阻断 UI 操作）。
   - 增量迭代升级时，**必须 100% 沿用上一版本相同的 \`AtomsDB\` key 名与数据结构**，保留已有记录与所有原有操作（如新增、勾选、删除），绝不破坏原有表单提交与按钮绑定。
5. **交互与小游戏特别铁律**：
   - 棋盘/数字合并类游戏在页面初始化时必须立即生成初始方块（如 4×4 初始 2 个数字）并清晰渲染；监听 \`window.addEventListener("keydown", ...)\` 时对方向键调用 \`e.preventDefault()\`；点击「重新开始」必须同步重置棋盘、分数与状态并立即生成新初始方块（棋盘绝不可为空）。
   - 任务清单/表单类应用点击「新增」按钮或按回车提交后，必须立即把新条目加入列表、清空输入框并持久化。
6. **必须真实联动隔离后端沙箱 window.AtomsBackend**：在页面顶栏或工具区放置一个轻量状态徽章或「沙箱汇总」按钮，启动或点击时调用 \`await window.AtomsBackend.invoke("summary", { source: "ui" })\` 展示隔离后端 PID 与汇总信息。
7. 语言与用户需求保持一致，兼顾桌面与手机视口；严禁访问 window.top.location / parent.location / document.cookie；总体代码控制在 240–420 行，结构紧凑清晰。`;

    const engineerInput = isIteration
      ? `用户新增迭代要求：${params.userPrompt}

更新后的 PRD：
${JSON.stringify(prd, null, 2)}

架构设计：
${architectureMd}

当前基准版本（v${previousVersion!.versionNum}）完整代码：
\`\`\`html
${previousVersion!.htmlCode}
\`\`\`

请在完整保留原有可用能力（尤其是原有交互操作、按钮/表单提交、相同的 window.AtomsDB key 与数据格式）以及 window.AtomsBackend 隔离后端联动的基础上，实现用户的最新修改要求，直接输出完整闭合的 <!DOCTYPE html> ... </html>：`
      : `用户需求：${params.userPrompt}

PRD 规格：
${JSON.stringify(prd, null, 2)}

架构设计：
${architectureMd}

请直接输出完整、精致、可立即交互试玩的 <!DOCTYPE html> ... </html>（确保逻辑完整无截断）：`;

    const engMaxOut = getCallMaxOutputTokens(
      "Engineer",
      engineerSystem.length + engineerInput.length,
      24576
    );
    const engRes = await streamGeminiText({
      apiKey: params.apiKey,
      model,
      temperature: 0.3,
      thinkingLevel: "minimal",
      maxOutputTokens: engMaxOut,
      systemInstruction: engineerSystem,
      input: engineerInput,
      onDelta: (chunk, totalChars) => {
        params.emit({ type: "code_delta", chunk, totalChars });
      },
      onPartialUsage: (partial) => {
        const partialCost = estimateCostMicroUsd(model, partial.inputTokens, partial.outputTokens);
        totalInputTokens += partial.inputTokens;
        totalOutputTokens += partial.outputTokens;
        totalCostMicroUsd += partialCost;
      },
    });

    let htmlCode = extractHtmlFromModelOutput(engRes.text);
    let engMs = Date.now() - engStart;
    let engIn = engRes.usage.inputTokens;
    let engOut = engRes.usage.outputTokens;
    let engCost = estimateCostMicroUsd(model, engIn, engOut);
    // 立即累计已消耗成本，确保任何后续阶段报错都不会漏记已发生的 Token 支出
    totalInputTokens += engIn;
    totalOutputTokens += engOut;
    totalCostMicroUsd += engCost;

    // 同步生成该应用专属的隔离后端服务模块 backend.mjs（运行于独立无网 Docker Sidecar + Node 24 权限监牢）
    let backendCode = buildDefaultBackendModule(prd.appName);
    const beSystem = `你是全栈后端工程师 Alex。请为该应用生成一个极简、纯标准 ES Module 的 Node 24 后端处理模块 backend.mjs（将运行在独立无网 Docker Sidecar + Node 24 --permission 隔离沙箱中，无外网、无文件写入、无子进程权限）。
硬性契约：
1. 必须且只需导出 \`export async function handle({ action = "health", payload = {}, state = {} })\`；
2. 必须支持 action: "health" / "summary"（返回应用名、运行时 PID、统计指标与时间戳）、"echo_validate"（校验 payload 并将日志追加至 nextState._sandbox_logs）、"export_summary_csv"（基于 state 生成真实 CSV 文本）；
3. 严禁 import 任何外部包、网络或危险内置模块，代码控制在 70 行以内，直接输出纯 JS 代码。`;
    const beInput = `应用名：${prd.appName}\n核心功能：${prd.coreFeatures.join("；")}\n持久化键：${prd.persistenceKeys.join(", ")}`;
    const beMaxOut = getCallMaxOutputTokens("BackendModule", beSystem.length + beInput.length, 3072);
    try {
      const beRes = await callGeminiText({
        apiKey: params.apiKey,
        model,
        temperature: 0.2,
        thinkingLevel: "minimal",
        maxOutputTokens: beMaxOut,
        systemInstruction: beSystem,
        input: beInput,
      });
      const extractedBe = extractJsFromModelOutput(beRes.text);
      if (extractedBe.includes("export async function handle")) {
        backendCode = extractedBe;
      }
      const beCost = estimateCostMicroUsd(model, beRes.usage.inputTokens, beRes.usage.outputTokens);
      engIn += beRes.usage.inputTokens;
      engOut += beRes.usage.outputTokens;
      engCost += beCost;
      totalInputTokens += beRes.usage.inputTokens;
      totalOutputTokens += beRes.usage.outputTokens;
      totalCostMicroUsd += beCost;
    } catch {
      // 安全降级为内置标准隔离后端模块
    }

    // =========================================================================
    // Stage 4: Iris (QA 硬发布门禁 + 真实无网后端沙箱 9 项安全逃逸攻防自测)
    // =========================================================================
    params.emit({
      type: "agent_start",
      role: "qa",
      name: "Iris · QA 门禁官",
      label: "执行前端语法/持久化/后端联动校验 + 启动独立无网后端沙箱 9 项安全逃逸拦截验证...",
    });

    const qaStart = Date.now();
    let qaReport: QAReport = runQAHarness(htmlCode, false);
    let repaired = false;

    if (!qaReport.passed) {
      const fixSystem =
        "你是资深全栈修复专家 Alex。下面是一份未通过 QA 硬门禁（可能存在截断、语法错误或缺少核心接线）的 HTML5 应用，请根据原始需求与报错清单重写或修复为一份精炼完整（CSS 简洁、JS 逻辑 100% 完整闭合）的 <!DOCTYPE html> ... </html>。要求：若需求提到 Vue 3 则直接使用平台预注入的 window.Vue（严禁外部 CDN 与 type='module'）；必须包含完整交互逻辑、window.AtomsDB.get 与 set 读写、window.AtomsBackend.invoke，零 JS 语法错误与零安全越权。直接输出完整 HTML 文档。";
      const fixInput = `原始用户需求：${params.userPrompt}\n\nPRD：\n${JSON.stringify(prd, null, 2)}\n\nQA 门禁报错清单：\n- ${qaReport.errors.join("\n- ")}\n\n待修复源码：\n${htmlCode}`;
      const fixMaxOut = getCallMaxOutputTokens("QARepair", fixSystem.length + fixInput.length, 24576);
      const fixRes = await callGeminiText({
        apiKey: params.apiKey,
        model,
        temperature: 0.2,
        thinkingLevel: "minimal",
        maxOutputTokens: fixMaxOut,
        systemInstruction: fixSystem,
        input: fixInput,
      });

      const fixedHtml = extractHtmlFromModelOutput(fixRes.text);
      const recheck = runQAHarness(fixedHtml, true);
      const fixCost = estimateCostMicroUsd(model, fixRes.usage.inputTokens, fixRes.usage.outputTokens);
      engIn += fixRes.usage.inputTokens;
      engOut += fixRes.usage.outputTokens;
      engCost += fixCost;
      totalInputTokens += fixRes.usage.inputTokens;
      totalOutputTokens += fixRes.usage.outputTokens;
      totalCostMicroUsd += fixCost;
      engMs = Date.now() - engStart;

      if (recheck.score >= qaReport.score) {
        htmlCode = fixedHtml;
        qaReport = recheck;
        repaired = true;
      }
    }

    assertStillOwnerAndWithinBudget("SandboxVerify");

    // 先在隔离沙箱完成验收（未通过业务契约时先回退至平台内置标准模块再重测），确认最终代码后再归档，确保磁盘镜像与线上执行代码严格一致
    let sandboxReport: SandboxReport = await runSandboxVerification({
      slug: project.slug,
      versionNum,
      appName: prd.appName,
      htmlCode,
      backendCode,
      skipArchive: true,
    });
    if (!sandboxReport.functionalProbe.passed) {
      backendCode = buildDefaultBackendModule(prd.appName);
      sandboxReport = await runSandboxVerification({
        slug: project.slug,
        versionNum,
        appName: prd.appName,
        htmlCode,
        backendCode,
        skipArchive: true,
      });
    }
    archiveImmutableVersionFiles({
      slug: project.slug,
      versionNum,
      appName: prd.appName,
      htmlCode,
      backendCode,
    });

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
    const releaseApproved = qaReport.passed && sandboxReport.passed;
    const qaSummary = releaseApproved
      ? `发布门禁通过：前端 QA ${qaReport.score} 分 + 隔离后端沙箱实跑通过（PID ${sandboxReport.functionalProbe.pid}，${blockedCount}/${sandboxReport.securityProbes.length} 项逃逸拦截）`
      : `发布门禁拦截：前端 QA ${qaReport.score} 分（${qaReport.passed ? "通过" : "未过"}） / 后端沙箱 ${sandboxReport.passed ? "通过" : "未过"}`;

    savedTraces.push(
      saveAgentTrace({
        projectId: project.id,
        versionNum,
        agentRole: "qa",
        agentName: "Iris · QA 门禁官",
        status: releaseApproved ? "done" : "error",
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

    const totalDurationMs = Date.now() - pipelineStart;
    const summaryText = releaseApproved
      ? isIteration
        ? `v${versionNum} 迭代发布：${params.userPrompt.slice(0, 60)}`
        : `v${versionNum} 初始发布：${prd.appName} — ${prd.tagline}`
      : `v${versionNum} 门禁拦截（未升为线上版本）：${qaReport.errors.slice(0, 2).join("; ") || "沙箱校验未通过"}`;

    if (!isGenerationLeaseActive(project.id, params.leaseId)) {
      throw new Error("生成租约已失效，已放弃发布覆盖以防止旧任务污染状态");
    }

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

    if (!releaseApproved) {
      // 硬发布门禁：拒绝覆盖线上 activeVersion，仅在租约仍匹配时释放锁并保留上一个已验证可用版本
      const safeActiveVer = project.activeVersion;
      const fallbackStatus = safeActiveVer > 0 ? "ready" : "error";
      finalizeGenerationLease(project.id, params.leaseId, {
        status: fallbackStatus,
        activeVersion: safeActiveVer,
      });

      const gateReason = `v${versionNum} 未通过发布门禁（前端 QA ${qaReport.score}/100，后端沙箱 ${
        sandboxReport.passed ? "通过" : "未通过"
      }），已保留线上版本 ${safeActiveVer > 0 ? `v${safeActiveVer}` : "未发布"}。具体原因：${
        qaReport.errors.join("；") || sandboxReport.functionalProbe.error || "安全探针未全部拦截"
      }`;
      addMessage(project.id, "system", gateReason, "Iris · QA 门禁官");
      params.emit({ type: "run_error", message: gateReason });
      throw new Error(gateReason);
    }

    const updatedProject = finalizeGenerationLease(project.id, params.leaseId, {
      title: prd.appName || project.title,
      status: "ready",
      activeVersion: versionNum,
    });
    if (!updatedProject) {
      throw new Error("生成租约在发布瞬间已失效，已安全中止覆盖");
    }

    addMessage(
      project.id,
      "assistant",
      `已通过硬发布门禁并上线 v${versionNum}《${prd.appName}》（耗时 ${(totalDurationMs / 1000).toFixed(
        1
      )}s，前端 QA ${qaReport.score}/100，隔离后端沙箱实跑 PID ${
        sandboxReport.functionalProbe.pid
      } 且 ${blockedCount}/${sandboxReport.securityProbes.length} 项安全逃逸已拦截）。可直接在右侧非同源隔离预览试玩、切到「后端沙箱」实测独立无网容器，或点击右上角「分享链接」跨设备同步访问。`,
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
    // 仅当本任务仍持有有效租约时才恢复状态，彻底防止超时僵尸任务覆写新任务
    if (isGenerationLeaseActive(project.id, params.leaseId)) {
      const latest = getProjectById(project.id);
      const safeStatus =
        latest && latest.activeVersion > 0
          ? "ready"
          : params.previousStatus === "idle"
          ? "error"
          : params.previousStatus;
      finalizeGenerationLease(project.id, params.leaseId, { status: safeStatus });
      addMessage(project.id, "system", `生成中断：${message}`, "System");
      params.emit({ type: "run_error", message });
    }
    throw err;
  } finally {
    // 无论成功或中途异常，始终精准结算已发生的真实 Token 消耗（多退少补）
    if (!params.isByok) {
      params.budgetReservation?.settle(totalCostMicroUsd);
    }
  }
}
