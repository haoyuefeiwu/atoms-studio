# Atoms Studio — 多智能体 AI 原生应用构建平台（双容器无网后端沙箱 + 非同源隔离预览）

> 受 [Atoms.dev](https://atoms.dev)（MetaGPT / DeepWisdom）启发打造的可运行全栈原型（要求 **Node.js >= 24**）：用户输入一句话想法，由 **Emma (PM) → Bob (Architect) → Alex (Full-Stack Engineer) → Iris (QA & Sandbox Gate)** 4 位 AI Agent 实时协同生成**多文件前后端工程（`index.html` + `backend.mjs` + `manifest.json`）**，在**独立无外网 Docker Sidecar 后端沙箱容器**中真实执行并完成 9 项安全逃逸攻防校验后才允许发布上线，同时支持**跨设备服务端持久化**与一键独立分享。

## 架构总览

```mermaid
flowchart LR
    U["用户输入需求 / 多轮迭代"] --> API["POST /api/projects/:id/generate (SSE)"]
    API --> Gate{"可信 IP 滑动限流 +<br/>SQLite 预扣日预算熔断 +<br/>原子版本锁"}
    Gate --> PM["1. Emma (PM)<br/>输出结构化 JSON PRD"]
    PM --> Arch["2. Bob (Architect)<br/>组件拆分 + AtomsDB / AtomsBackend 契约"]
    Arch --> Eng["3. Alex (Full-Stack)<br/>流式生成 index.html + backend.mjs"]
    Eng --> QA{"4. Iris (硬发布门禁)<br/>vm.Script + AtomsDB/Backend 校验<br/>+ 9/9 无网后端沙箱逃逸拦截"}
    QA -- 未通过 --> Fix["Alex 定向修复 1 轮<br/>仍未过则阻断上线并保留旧版"]
    QA -- 全部通过 --> Sidecar["独立无网 Docker Sidecar (atoms-studio-sandbox)<br/>internal: true 断网 · read_only · 无 SQLite 卷<br/>无密钥 · cap_drop ALL · 256MB/0.5CPU/64PIDs<br/>Node 24 --permission + module.registerHooks"]
    QA -- 全部通过 --> DB[("Node 24 SQLite WAL<br/>projects / versions / traces / app_kv / daily_budget")]
    DB --> Preview["非同源隔离预览 (无 allow-same-origin, postMessage RPC)<br/>& 独立分享页 /p/:slug (Strict CSP + frame-ancestors none)"]
    Preview -- "window.AtomsBackend" --> SandboxRun["POST /api/apps/:slug/sandbox/run"]
    Preview -- "window.AtomsDB" --> KV["PUT/GET /api/apps/:slug/kv (严格配额 + kv_rev 乐观锁)"]
```

## 核心安全隔离与工程架构

1. **双容器物理隔离的无外网后端沙箱（`sandbox/server.mjs` + `Dockerfile.sandbox` + `compose.production.yml` + `src/lib/backend-sandbox.ts`）**：
   - **OS / 容器层物理断网与降权隔离**：独立 `atoms-studio-sandbox` Sidecar 容器仅接入 `internal: true` 私有 Docker 网络（**无外网路由，无法访问云元数据或外部主机**）、`read_only: true` 只读根文件系统 + `32MB tmpfs` 一次性临时目录、`cap_drop: ALL`、`no-new-privileges:true`、cgroup 硬限额（`256MB RAM` / `0.5 CPU` / `64 PIDs`）、**不挂载 SQLite 数据卷、不注入 `GEMINI_API_KEY`**；
   - **进程与模块层纵深防御**：每次调用创建一次性随机目录并在退出后立即销毁（杜绝目录竞态），派生短生命周期 `node --permission --allow-fs-read=<ephemeralRunDir> --max-old-space-size=64` 子进程，并注入 `module.registerHooks` + 封锁 `process.getBuiltinModule / dlopen / binding`、`globalThis.fetch` 与 `globalThis.WebSocket`，生产环境未配置 `SANDBOX_EXECUTOR_URL` 时默认 Fail-Closed 拒绝降级；
   - **9 项安全逃逸攻防自测（合成状态，零用户数据泄露）**：通过 `POST /api/apps/:slug/sandbox/probe` 实测并验证 `health`/`summary`/`echo_validate` 契约与全部 9 项安全拦截（`fs_etc_passwd`、`fs_host_db`、`child_process`、`net_raw_socket`、`net_ssrf`、`net_websocket`、`builtin_bypass`、`fs_write_blocked`、`env_secrets`）。
2. **全链路非同源隔离预览与独立分享外壳（`src/lib/sandbox-bridge.ts` + `src/components/AtomsWorkspace.tsx` + `src/app/p/[slug]/route.ts`）**：
   - 无论是工作台预览还是独立分享路由 `/p/:slug`，生成应用 HTML 均运行于**移除 `allow-same-origin` 的 `srcdoc` 隔离 `<iframe>`**（独立 opaque `null` 源），彻底杜绝生成代码在主站同源执行或触碰宿主 DOM/BYOK 密钥；
   - 通过一次性握手建立文档专属 `MessageChannel`（消费随机 `rpcToken`，所有 RPC 与错误上报只走私有 `MessagePort`，iframe 导航或替换文档时自动断连关闭旧通道）；
   - 独立分享页、`/sandbox/run` 与版本切换均采用统一发布门禁（`src/lib/release-gate.ts`），严格校验最新版 6/6 QA + 9/9 后端安全逃逸 + `health/summary/echo_validate` 业务契约；
   - 反代来源 IP 信任边界由 `.env.production` 中的 `TRUST_PROXY_HEADERS`（默认 `none`）显式控制，配套反代头清洗模板见 `deploy/Caddyfile.example`。
3. **双层真实跨设备持久化 + 严格配额与并发控制（`src/lib/db.ts` + `src/lib/costgate.ts`）**：
   - 单个应用强制配额（单 key ≤ 128B、单值 ≤ 64KB、最多 50 keys、总容量 ≤ 512KB、请求体 ≤ 128KB），超限直接返回 `413` 绝不静默截断；
   - 后端沙箱 `nextState` 落盘采用 `kv_rev` 乐观锁事务校验，并发冲突返回 `409`；
   - 生成流水线采用原子 `tryReserveGeneration` 防并发双写，并在调用 LLM 前于 SQLite `daily_budget` 预扣预算，结束（含中途异常）时按实际 Token 用量精准结算。
4. **硬发布门禁（`src/lib/qa-harness.ts` + `src/lib/orchestrator.ts`）**：
   - 仅当静态语法、交互控件、`window.AtomsDB` 持久化、`window.AtomsBackend` 联动、安全检查以及 9/9 隔离后端沙箱探针与 `contractVersion: 2` 业务契约全部通过时，才提升 `activeVersion` 为线上版本；失败版本保留用于排障但不覆盖线上可用版本。

## 核心接口一览

| 接口 | 说明 |
|---|---|
| `GET /api/health` | 精简存活探针（检测 SQLite 与无网后端沙箱 Sidecar 可达性，不泄露内部预算或密钥状态） |
| `GET / POST /api/projects` | 查询持久化项目列表 / 新建项目 |
| `GET / PATCH / DELETE /api/projects/:id` | 获取项目详情、合规版本回滚、删除项目 |
| `POST /api/projects/:id/generate` | 启动 4-Agent SSE 流式构建或增量迭代（原子版本锁 + 预扣日预算 + 硬发布门禁） |
| `POST /api/apps/:slug/sandbox/run` | 在无网后端沙箱 Sidecar 中执行指定版本 `backend.mjs`（支持 `kv_rev` 乐观锁落盘） |
| `GET / POST /api/apps/:slug/sandbox/probe` | `GET` 只读查询已保存探针报告；`POST` 使用合成状态实跑 9 项安全逃逸攻防自测与业务契约 |
| `GET / PUT / DELETE /api/apps/:slug/kv` | 生成应用的跨设备服务端 SQLite KV 持久化接口（严格配额校验） |
| `GET /p/:slug` | 独立可分享应用页面（精确绑定 `?v=版本号`，Strict CSP + `X-Frame-Options: DENY`） |

## 本地启动与生产部署

```bash
# 本地开发与全量验证（需 Node.js >= 24，支持内置 node:sqlite 与 --permission）
npm install
cp .env.example .env.local # 填入 GEMINI_API_KEY（DATA_DIR 默认 ./data，SANDBOX_EXECUTOR_URL 留空自动启用本地 Node 24 沙箱）
npm test                   # SQLite配额/乐观锁/预算熔断 + 9项沙箱逃逸拦截 + QA门禁单测
npm run typecheck
npm run build
npm run dev

# 生产双容器编排（主工作台 + 无外网沙箱 Sidecar）
# 在 .env 中配置强随机 SANDBOX_INTERNAL_TOKEN，.env.production 中配置 GEMINI_API_KEY
docker build -f Dockerfile.sandbox -t atoms-studio-sandbox:latest .
docker build -f Dockerfile -t atoms-studio:latest .
docker compose -f compose.production.yml up -d --no-build --wait
```

## License

MIT
