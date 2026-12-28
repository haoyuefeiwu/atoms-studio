// 核心领域类型定义：多智能体编排、多文件应用工程、后端 OS 进程隔离沙箱与 SSE 事件

export type AgentRole = "pm" | "architect" | "engineer" | "qa";

export interface PRD {
  appName: string;
  tagline: string;
  targetUsers: string;
  coreFeatures: string[];
  dataEntities: string[];
  uiStyle: string;
  persistenceKeys: string[];
}

export interface QACheckItem {
  id: string;
  label: string;
  passed: boolean;
  detail: string;
}

export interface QAReport {
  passed: boolean;
  score: number;
  checks: QACheckItem[];
  errors: string[];
  repaired: boolean;
}

export interface SandboxSecurityProbeItem {
  id: string;
  label: string;
  blocked: boolean;
  evidence: string;
}

export interface SandboxExecutionTelemetry {
  pid: number;
  exitCode: number | null;
  durationMs: number;
  isolationMode: string;
  memoryLimitMB: number;
  timeoutMs: number;
  fsReadJail: string;
  fsWriteBlocked: boolean;
  childProcessBlocked: boolean;
  hostEnvStripped: boolean;
  envKeysCount: number;
}

export interface SandboxReport {
  contractVersion?: number;
  passed: boolean;
  isolationMode: string;
  workspaceFiles: string[];
  functionalProbe: {
    passed: boolean;
    action: string;
    pid: number;
    durationMs: number;
    sampleOutput: unknown;
    error?: string;
  };
  securityProbes: SandboxSecurityProbeItem[];
  verifiedAt: string;
}

export interface Project {
  id: string;
  slug: string;
  title: string;
  prompt: string;
  status: "idle" | "generating" | "ready" | "error";
  activeVersion: number;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectMessage {
  id: number;
  projectId: string;
  role: "user" | "assistant" | "system";
  agentName: string;
  content: string;
  createdAt: string;
}

export interface ProjectVersion {
  id: number;
  projectId: string;
  versionNum: number;
  summary: string;
  prd: PRD | null;
  architectureMd: string;
  htmlCode: string;
  backendCode: string;
  qaReport: QAReport | null;
  sandboxReport: SandboxReport | null;
  model: string;
  inputTokens: number;
  outputTokens: number;
  costMicroUsd: number;
  durationMs: number;
  createdAt: string;
}

export interface AgentTrace {
  id: number;
  projectId: string;
  versionNum: number;
  agentRole: AgentRole;
  agentName: string;
  status: "running" | "done" | "repaired" | "error";
  summary: string;
  durationMs: number;
  inputTokens: number;
  outputTokens: number;
  costMicroUsd: number;
  createdAt: string;
}

export interface ProjectDetail {
  project: Project;
  messages: ProjectMessage[];
  versions: ProjectVersion[];
  traces: AgentTrace[];
}

export type SSEEvent =
  | { type: "run_start"; projectId: string; versionNum: number; model: string }
  | { type: "agent_start"; role: AgentRole; name: string; label: string }
  | {
      type: "agent_done";
      role: AgentRole;
      name: string;
      summary: string;
      durationMs: number;
      inputTokens: number;
      outputTokens: number;
      costMicroUsd: number;
      prd?: PRD;
      architectureMd?: string;
      qaReport?: QAReport;
      sandboxReport?: SandboxReport;
    }
  | { type: "code_delta"; chunk: string; totalChars: number }
  | {
      type: "run_complete";
      project: Project;
      version: ProjectVersion;
      traces: AgentTrace[];
    }
  | { type: "run_error"; message: string };

export interface StarterTemplate {
  id: string;
  badge: string;
  title: string;
  description: string;
  prompt: string;
}

export const STARTER_TEMPLATES: StarterTemplate[] = [
  {
    id: "saas-metrics",
    badge: "SaaS 看板",
    title: "独立开发者 MRR 增长仪表盘",
    description: "含营收指标卡片、订阅客户管理、过滤检索与真实持久化数据",
    prompt:
      "帮我构建一个面向独立开发者的 SaaS 收入与留存分析仪表盘（暗色高级极客风）。包含：顶部 MRR / ARR / 付费客户数 / 流失率 4 张核心 KPI 卡片；可视化月度增长柱状/折线趋势图（纯 Canvas 或 SVG 实现，支持悬浮提示）；下方可交互的订阅客户列表（支持新增客户、切换方案 Starter/Pro/Enterprise、搜索过滤、删除客户以及导出 CSV），所有客户数据通过持久化存储保存，刷新页面后数据不丢失。",
  },
  {
    id: "agile-kanban",
    badge: "团队协作",
    title: "AI 研发团队敏捷看板",
    description: "支持任务创建、优先级标签、状态流转与拖拽/按钮切列",
    prompt:
      "设计一个现代感极强的团队敏捷任务看板（类似 Linear 风格）。包含「待规划 / 开发中 / 待评审 / 已上线」四列；支持新建任务卡片（标题、负责人、优先级 P0/P1/P2、标签）、编辑与删除、点击按钮或拖拽跨列流转、按优先级和关键词实时筛选，以及顶部实时统计各列进度条。所有任务变更自动持久化保存，刷新后保持最新状态。",
  },
  {
    id: "expense-tracker",
    badge: "财务工具",
    title: "个人财务与月度预算管家",
    description: "支持记一笔收支、分类占比环形图、超支预警与数据导出",
    prompt:
      "做一个清爽现代的个人收支与月度预算管理工具。支持设置月度总预算（超支 80% 橙色预警、100% 红色告警）、快速记一笔收入或支出（金额、分类、备注、日期）、按分类统计的 SVG 环形占比图、收支明细搜索与删除，以及一键导出 JSON/CSV 账单。所有账单与预算设置持久化保存，刷新不丢失。",
  },
  {
    id: "neon-arcade",
    badge: "互动游戏",
    title: "赛博霓虹打砖块（含排行榜）",
    description: "60fps Canvas 物理碰撞、道具掉落、音效开关与最高分持久化",
    prompt:
      "创建一个赛博霓虹风格的 Canvas 打砖块互动网页游戏。支持鼠标与键盘左右控制挡板、60fps 流畅物理反弹、多层彩色能量砖块、连击倍率和随机掉落道具（加宽挡板/多球）、Web Audio 合成音效开关、暂停/重开，以及持久化保存的历史最高分排行榜（支持输入昵称保存成绩）。",
  },
];
