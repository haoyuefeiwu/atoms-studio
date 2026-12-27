# Atoms Studio — 多智能体 AI 原生应用构建平台

> 受 [Atoms.dev](https://atoms.dev)（MetaGPT / DeepWisdom）启发打造的可运行全栈原型：用户输入一句话想法，由 **Emma (PM) → Bob (Architect) → Alex (Engineer) → Iris (QA Harness)** 4 位 AI Agent 实时协同完成规划、架构、流式编码与确定性语法门禁校验，并生成**带服务端真实持久化与独立分享链接**的交互式 Web 应用。

## 架构总览

```mermaid
flowchart LR
    U["用户输入需求 / 多轮迭代"] --> API["POST /api/projects/:id/generate (SSE)"]
    API --> Gate{"IP 滑动限流 +<br/>日预算 Micro-USD 熔断"}
    Gate --> PM["1. Emma (PM)<br/>输出结构化 JSON PRD"]
    PM --> Arch["2. Bob (Architect)<br/>组件拆分 + AtomsDB 持久化契约"]
    Arch --> Eng["3. Alex (Engineer)<br/>Gemini Interactions API 流式出码"]
    Eng --> QA{"4. Iris (QA Harness)<br/>vm.Script 语法 + 安全沙箱门禁"}
    QA -- 未通过 --> Fix["Alex 自动触发 1 轮定向修复"]
    Fix --> QA
    QA -- 通过 --> DB[("Node 24 SQLite WAL<br/>projects / versions / traces / app_kv")]
    DB --> Preview["实时沙箱预览 & 独立分享页 /p/:slug"]
    Preview -- "window.AtomsDB" --> KV["PUT/GET /api/apps/:slug/kv"]
    Preview -- "ATOMS_PREVIEW_ERROR" --> AutoFix["一键 AI 运行时自愈修复"]
```

## 核心亮点与延展能力

1. **真实 Multi-Agent SSE 协同流**：可视化展示 4 位 Agent 实时状态、耗时、Token 与定点整数 **Micro-USD 成本遥测**（`$1 = 1,000,000 micro-USD`）。
2. **双层真实服务端持久化（Node 24 原生 `node:sqlite`，零 C++ 原生编译依赖）**：
   - **平台层持久化**：所有项目、多轮对话历史、多版本快照（`v1 → v2 → v3`）与 Agent 轨迹均持久化在 SQLite；
   - **生成应用层持久化（`window.AtomsDB`）**：宿主自动为每个生成应用注入轻量桥接脚本，应用内产生的真实用户数据直接写入服务端 `app_kv` 表（并兼容 `localStorage`），**分享 `/p/:slug` 给他人打开也能跨设备同步数据**。
3. **确定性 QA Harness 与运行时自愈闭环**：
   - **生成阶段**：Iris 使用 Node `vm.Script` 对提取的内联 `<script>` 执行确定性语法校验 + HTML 闭合与沙箱安全扫描，未通过则自动触发 1 轮修复；
   - **运行阶段**：预览沙箱自动捕获 `window.onerror` / `unhandledrejection` 并上报宿主，用户可点击 **「一键 AI 自愈修复」** 自动定位修复。
4. **完整产品化体验**：无需注册开箱即玩、4 套精选一键模板、桌面/手机双视口切换、**多版本历史回滚 + 行级代码 Diff 对比**、独立可分享上线链接 `/p/:slug`、单文件 HTML 导出、自带 Gemini Key（BYOK）与服务端免费试用限流熔断。

## 技术栈选型

- **前端 & 全栈框架**：Next.js 15 (App Router, Standalone) + React 19 + TypeScript + Tailwind CSS v4
- **大模型接入**：官方 `@google/genai` SDK（Interactions API，`gemini-helium` / `gemini-4-neon`）
- **数据持久化**：Node 24 内置 `node:sqlite` (`DatabaseSync` + WAL 模式)
- **部署形态**：多阶段 `linux/amd64` Docker 镜像 + 独立数据卷挂载

## 本地启动与测试

```bash
# 1. 安装依赖
npm install

# 2. 配置环境变量
cp .env.example .env.local
# 编辑 .env.local 填入 GEMINI_API_KEY

# 3. 运行单元测试、类型检查与生产构建
npm test
npm run typecheck
npm run build

# 4. 启动本地服务（http://localhost:3090）
npm run dev
```

## 核心接口一览

| 接口 | 说明 |
|---|---|
| `GET /api/health` | 健康检查、默认模型与日预算熔断状态 |
| `GET / POST /api/projects` | 查询持久化项目列表 / 新建项目 |
| `GET / PATCH / DELETE /api/projects/:id` | 获取完整项目详情、切换线上回滚版本、删除项目 |
| `POST /api/projects/:id/generate` | 启动 4-Agent SSE 流式构建或增量迭代 |
| `GET / PUT / DELETE /api/apps/:slug/kv` | 为生成的 Web 应用提供跨设备服务端 KV 持久化 |
| `GET /p/:slug` | 一键发布后的独立可访问应用页面（支持 `?v=版本号`） |

## License

MIT
