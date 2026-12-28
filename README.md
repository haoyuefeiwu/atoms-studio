# Atoms Studio — 多智能体 AI 原生应用构建平台（双容器无网后端沙箱 + 非同源隔离预览）

> 受 [Atoms.dev](https://atoms.dev)（MetaGPT / DeepWisdom）启发打造的可运行全栈原型：用户输入一句话想法，由 **Emma (PM) → Bob (Architect) → Alex (Full-Stack Engineer) → Iris (QA & Sandbox Gate)** 4 位 AI Agent 实时协同生成**多文件前后端工程（`index.html` + `backend.mjs` + `manifest.json`）**，在**物理独立的无外网 Docker Sidecar 后端沙箱容器**中真实执行并完成 6 项安全逃逸攻防校验后才允许发布上线，同时支持**跨设备服务端持久化**与一键独立分享。

## 架构总览

```mermaid
flowchart LR
    U["用户输入需求 / 多轮迭代"] --> API["POST /api/projects/:id/generate (SSE)"]
    API --> Gate{"可信 IP 滑动限流 +<br/>SQLite 预扣日预算熔断 +<br/>原子版本锁"}
    Gate --> PM["1. Emma (PM)<br/>输出结构化 JSON PRD"]
    PM --> Arch["2. Bob (Architect)<br/>组件拆分 + AtomsDB / AtomsBackend 契约"]
    Arch --> Eng["3. Alex (Full-Stack)<br/>流式生成 index.html + backend.mjs"]
    Eng --> QA{"4. Iris (硬发布门禁)<br/>vm.Script + AtomsDB/Backend 校验<br/>+ 6/6 无网后端沙箱逃逸拦截"}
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
   - **进程与模块层纵深防御**：每次调用创建一次性随机目录并在退出后立即销毁（杜绝目录竞态），派生短生命周期 `node --permission --allow-fs-read=<ephemeralRunDir> --max-old-space-size=64` 子进程，并注入 `module.registerHooks` + 封锁 `process.getBuiltinModule / dlopen / binding` 与 `globalThis.fetch`，全面拦截 `node:net / http / https / dns / dgram / tls / child_process / worker_threads / inspector / vm`；
   - **6 项安全逃逸攻防自测（合成状态，零用户数据泄露）**：通过 `POST /api/apps/:slug/sandbox/probe` 实测并要求全部精准命中明确拒绝码（`fs_etc_passwd`、`fs_host_db`、`child_process`、`net_raw_socket`、`net_ssrf`、`env_secrets`）。
2. **前端非同源隔离预览与独立分享防护（`src/lib/sandbox-bridge.ts` + `src/components/AtomsWorkspace.tsx` + `src/app/p/[slug]/route.ts`）**：
   - 工作台预览 `<iframe>` **移除 `allow-same-origin`**，使生成页面运行于完全独立的 opaque `null` 源，无法读取宿主 DOM、Cookie 或用户 BYOK Key（BYOK Key 亦仅驻留 React 内存，绝不写入 `sessionStorage`/`localStorage`）；
   - 通过严格校验 `ev.source` + `slug` + `version` 的白名单 `postMessage` RPC 透明代理 `window.AtomsDB` 与 `window.AtomsBackend`；
   - 独立分享路由 `/p/:slug` 严格绑定 `?v=N`（版本不存在返回 `404`），响应附加 `X-Frame-Options: DENY` 与严格 CSP（`frame-ancestors 'none'`, `connect-src 'self'`）。
3. **双层真实跨设备持久化 + 严格配额与并发控制（`src/lib/db.ts` + `src/lib/costgate.ts`）**：
   - 单个应用强制配额（单 key ≤ 128B、单值 ≤ 64KB、最多 50 keys、总容量 ≤ 512KB、请求体 ≤ 128KB），超限直接返回 `413` 绝不静默截断；
   - 后端沙箱 `nextState` 落盘采用 `kv_rev` 乐观锁事务校验，并发冲突返回 `409`；
   - 生成流水线采用原子 `tryReserveGeneration` 防并发双写，并在调用 LLM 前于 SQLite `daily_budget` 预扣预算，结束（含中途异常）时按实际 Token 用量精准结算。
4. **硬发布门禁（`src/lib/qa-harness.ts` + `src/lib/orchestrator.ts`）**：
   - 仅当静态语法、交互控件、`window.AtomsDB` 持久化、`window.AtomsBackend` 联动、安全检查以及 6/6 隔离后端沙箱探针全部通过时，才提升 `activeVersion` 为线上版本；失败版本保留用于排障但不覆盖线上可用版本。

## 核心接口一览

| 接口 | 说明 |
|---|---|
| `GET /api/health` | 精简存活探针（检测 SQLite 与无网后端沙箱 Sidecar 可达性，不泄露内部预算或密钥状态） |
| `GET / POST /api/projects` | 查询持久化项目列表 / 新建项目 |
| `GET / PATCH / DELETE /api/projects/:id` | 获取项目详情、合规版本回滚、删除项目 |
| `POST /api/projects/:id/generate` | 启动 4-Agent SSE 流式构建或增量迭代（原子版本锁 + 预扣日预算 + 硬发布门禁） |
| `POST /api/apps/:slug/sandbox/run` | 在无网后端沙箱 Sidecar 中执行指定版本 `backend.mjs`（支持 `kv_rev` 乐观锁落盘） |
| `GET / POST /api/apps/:slug/sandbox/probe` | `GET` 只读查询已保存探针报告；`POST` 使用合成状态实跑 6 项安全逃逸攻防自测 |
| `GET / PUT / DELETE /api/apps/:slug/kv` | 生成应用的跨设备服务端 SQLite KV 持久化接口（严格配额校验） |
| `GET /p/:slug` | 独立可分享应用页面（精确绑定 `?v=版本号`，Strict CSP + `X-Frame-Options: DENY`） |

## 本地启动与生产部署

```bash
# 本地开发与全量验证
npm install
cp .env.example .env.local # 填入 GEMINI_API_KEY
npm test                   # SQLite配额/乐观锁/预算熔断 + 6项沙箱逃逸拦截 + QA门禁单测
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
