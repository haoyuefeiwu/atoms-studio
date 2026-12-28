# Atoms Studio — 多智能体 AI 原生应用构建平台（含后端 OS 进程级隔离沙箱）

> 受 [Atoms.dev](https://atoms.dev)（MetaGPT / DeepWisdom）启发打造的可运行全栈原型：用户输入一句话想法，由 **Emma (PM) → Bob (Architect) → Alex (Full-Stack Engineer) → Iris (QA & Sandbox Verifier)** 4 位 AI Agent 实时协同生成**多文件前后端工程（`index.html` + `backend.mjs` + `manifest.json`）**，并在**后端 OS 进程级权限隔离沙箱**中真实执行与攻防校验，同时支持**跨设备服务端持久化**与一键独立分享。

## 架构总览

```mermaid
flowchart LR
    U["用户输入需求 / 多轮迭代"] --> API["POST /api/projects/:id/generate (SSE)"]
    API --> Gate{"IP 滑动限流 +<br/>日预算 Micro-USD 熔断"}
    Gate --> PM["1. Emma (PM)<br/>输出结构化 JSON PRD"]
    PM --> Arch["2. Bob (Architect)<br/>组件拆分 + AtomsDB / 后端沙箱契约"]
    Arch --> Eng["3. Alex (Full-Stack Engineer)<br/>流式生成 index.html + 隔离后端 backend.mjs"]
    Eng --> QA{"4. Iris (QA & Sandbox)<br/>vm.Script 校验 + 真实 OS 沙箱实跑"}
    QA -- 未通过 --> Fix["Alex 自动触发 1 轮定向修复"]
    Fix --> QA
    QA -- 通过 --> Disk["独立版本工作区<br/>/app/data/sandboxes/:slug/vN/"]
    Disk --> Sandbox["后端隔离沙箱子进程<br/>Node 24 --permission FS Jail<br/>禁写/禁子进程/禁外联/零宿主密钥/64MB/3s"]
    Disk --> DB[("Node 24 SQLite WAL<br/>projects / versions / traces / app_kv")]
    DB --> Preview["实时沙箱预览 & 独立分享页 /p/:slug"]
    Preview -- "window.AtomsBackend" --> SandboxRun["POST /api/apps/:slug/sandbox/run"]
    Preview -- "window.AtomsDB" --> KV["PUT/GET /api/apps/:slug/kv"]
```

## 核心亮点与安全隔离架构

1. **真实后端 OS 进程级隔离沙箱（`src/lib/backend-sandbox.ts`）**：
   - 每个生成的应用版本自动落盘为独立多文件工程（`index.html`、`backend.mjs`、`manifest.json`）；
   - 每次后端调用派生**短生命周期独立 OS 子进程**运行 `backend.mjs`，通过 Node 24 原生安全模型施加 6 重硬隔离：
     - `--permission --allow-fs-read=<当前版本工作区>`（越权读取 `/etc/passwd`、宿主机 `atoms.db`、`.env` 直接触发 `ERR_ACCESS_DENIED`）；
     - **禁止一切文件写入**（不授予 `--allow-fs-write`）；
     - **禁止派生子进程/Shell/Worker**（调用 `child_process.execSync` 直接触发 `ERR_ACCESS_DENIED`）；
     - **彻底剥离宿主机环境变量**（沙箱内仅保留 3 个无害标识键，`GEMINI_API_KEY` 严格 `undefined`）；
     - **禁用沙箱内 SSRF / 外网 `fetch`**（触发 `ERR_SANDBOX_NET_DENIED`）；
     - **资源硬配额**：`--max-old-space-size=64`（64MB 内存上限）+ `3000ms` 硬超时 `SIGKILL` + `256KB` 输出上限。
   - 工作台内嵌专属 **「后端沙箱」** 面板及在线探针接口 `GET /api/apps/:slug/sandbox/probe`，可一键实时验证生成后端在独立 PID 进程中执行，并实时运行 5 项安全逃逸攻防自测。
2. **双层真实跨设备服务端持久化（Node 24 原生 `node:sqlite` WAL）**：
   - 平台层持久化：项目库、多轮对话、版本快照（`v1 → v2 → v3`）、Agent Trace 与沙箱攻防报告全部存盘；
   - 应用层跨设备持久化：生成应用通过 `window.AtomsDB` 读写 `/api/apps/:slug/kv`（服务端 SQLite `app_kv` 表），**在无痕窗口或另一台设备打开 `/p/:slug` 均实时同步同一份持久化数据**。
3. **真实 Multi-Agent SSE 协同流 + 确定性自愈闭环**：
   - 4 角色实时进度、耗时、Token 与定点整数 Micro-USD 成本遥测；
   - 前端 `vm.Script` 静态校验 + 预览沙箱运行时错误自动捕获（`ATOMS_PREVIEW_ERROR`）与一键 AI 自愈修复；
   - 支持版本历史回滚、行级代码 Diff 对比、桌面/手机视口切换、独立分享 `/p/:slug`、单文件导出及 BYOK Key。

## 核心接口一览

| 接口 | 说明 |
|---|---|
| `GET /api/health` | 健康检查、默认模型与日预算熔断状态 |
| `GET / POST /api/projects` | 查询持久化项目列表 / 新建项目 |
| `GET / PATCH / DELETE /api/projects/:id` | 获取项目详情、多版本回滚、删除项目 |
| `POST /api/projects/:id/generate` | 启动 4-Agent SSE 流式构建或增量迭代（生成前后端多文件 + 沙箱验收） |
| `POST /api/apps/:slug/sandbox/run` | 在隔离的 Node 24 OS 权限沙箱子进程中真实执行 `backend.mjs` 并返回 PID/遥测 |
| `GET /api/apps/:slug/sandbox/probe` | 实时运行后端沙箱功能探针 + 5 项安全逃逸拦截攻防自测 |
| `GET / PUT / DELETE /api/apps/:slug/kv` | 生成应用的跨设备服务端 SQLite KV 持久化接口 |
| `GET /p/:slug` | 一键发布的独立可访问应用页面（支持 `?v=版本号`） |

## 本地启动与验证

```bash
npm install
cp .env.example .env.local # 填入 GEMINI_API_KEY
npm test                   # 含 SQLite、OS 权限沙箱 5 项逃逸拦截、QA 门禁与限流单测
npm run typecheck
npm run build
npm run dev
```

## License

MIT
