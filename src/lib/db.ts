import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  AgentRole,
  AgentTrace,
  PRD,
  Project,
  ProjectDetail,
  ProjectMessage,
  ProjectVersion,
  QAReport,
  SandboxReport,
} from "./types";

// 单例 SQLite 连接（基于 Node 24 原生 node:sqlite，零 C++ 原生编译依赖）
let dbInstance: DatabaseSync | null = null;

function resolveDbPath(): string {
  const dataDir = process.env.DATA_DIR || path.join(process.cwd(), "data");
  if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true });
  }
  return path.join(dataDir, "atoms.db");
}

export function getDb(): DatabaseSync {
  if (dbInstance) return dbInstance;
  const dbPath = resolveDbPath();
  const db = new DatabaseSync(dbPath);
  // 开启 WAL 模式提升并发读写性能，防止多请求锁库
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  initSchema(db);
  dbInstance = db;
  return db;
}

// 供自动化测试注入独立内存/临时数据库
export function resetDbForTests(customDbPath?: string): DatabaseSync {
  if (dbInstance) {
    try {
      dbInstance.close();
    } catch {
      // 忽略关闭异常
    }
    dbInstance = null;
  }
  const db = new DatabaseSync(customDbPath || ":memory:");
  db.exec("PRAGMA foreign_keys = ON;");
  initSchema(db);
  dbInstance = db;
  return db;
}

function initSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      slug TEXT UNIQUE NOT NULL,
      title TEXT NOT NULL,
      prompt TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'idle',
      active_version INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id TEXT NOT NULL,
      role TEXT NOT NULL,
      agent_name TEXT NOT NULL DEFAULT '',
      content TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS versions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id TEXT NOT NULL,
      version_num INTEGER NOT NULL,
      summary TEXT NOT NULL,
      prd_json TEXT,
      architecture_md TEXT NOT NULL DEFAULT '',
      html_code TEXT NOT NULL,
      backend_code TEXT NOT NULL DEFAULT '',
      qa_report_json TEXT,
      sandbox_report_json TEXT,
      model TEXT NOT NULL,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cost_micro_usd INTEGER NOT NULL DEFAULT 0,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      UNIQUE(project_id, version_num),
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS agent_traces (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id TEXT NOT NULL,
      version_num INTEGER NOT NULL,
      agent_role TEXT NOT NULL,
      agent_name TEXT NOT NULL,
      status TEXT NOT NULL,
      summary TEXT NOT NULL,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cost_micro_usd INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS app_kv (
      project_id TEXT NOT NULL,
      key TEXT NOT NULL,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (project_id, key),
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_messages_project ON messages(project_id, id);
    CREATE INDEX IF NOT EXISTS idx_versions_project ON versions(project_id, version_num);
    CREATE INDEX IF NOT EXISTS idx_traces_project ON agent_traces(project_id, version_num, id);
  `);

  // 兼容存量 SQLite 数据库的幂等增量迁移（零停机新增多文件后端代码与沙箱验收报告列）
  const cols = db.prepare(`PRAGMA table_info(versions)`).all() as Array<{ name: string }>;
  const colNames = new Set(cols.map((c) => c.name));
  if (!colNames.has("backend_code")) {
    db.exec(`ALTER TABLE versions ADD COLUMN backend_code TEXT NOT NULL DEFAULT '';`);
  }
  if (!colNames.has("sandbox_report_json")) {
    db.exec(`ALTER TABLE versions ADD COLUMN sandbox_report_json TEXT;`);
  }
}

function nowISO(): string {
  return new Date().toISOString();
}

function generateSlug(title: string): string {
  const ascii = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24);
  const suffix = crypto.randomBytes(4).toString("hex");
  return ascii ? `${ascii}-${suffix}` : `app-${suffix}`;
}

function mapProject(row: Record<string, unknown>): Project {
  return {
    id: String(row.id),
    slug: String(row.slug),
    title: String(row.title),
    prompt: String(row.prompt),
    status: String(row.status) as Project["status"],
    activeVersion: Number(row.active_version || 0),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapMessage(row: Record<string, unknown>): ProjectMessage {
  return {
    id: Number(row.id),
    projectId: String(row.project_id),
    role: String(row.role) as ProjectMessage["role"],
    agentName: String(row.agent_name || ""),
    content: String(row.content),
    createdAt: String(row.created_at),
  };
}

function safeJsonParse<T>(raw: unknown): T | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function mapVersion(row: Record<string, unknown>): ProjectVersion {
  return {
    id: Number(row.id),
    projectId: String(row.project_id),
    versionNum: Number(row.version_num),
    summary: String(row.summary),
    prd: safeJsonParse<PRD>(row.prd_json),
    architectureMd: String(row.architecture_md || ""),
    htmlCode: String(row.html_code),
    backendCode: String(row.backend_code || ""),
    qaReport: safeJsonParse<QAReport>(row.qa_report_json),
    sandboxReport: safeJsonParse<SandboxReport>(row.sandbox_report_json),
    model: String(row.model),
    inputTokens: Number(row.input_tokens || 0),
    outputTokens: Number(row.output_tokens || 0),
    costMicroUsd: Number(row.cost_micro_usd || 0),
    durationMs: Number(row.duration_ms || 0),
    createdAt: String(row.created_at),
  };
}

function mapTrace(row: Record<string, unknown>): AgentTrace {
  return {
    id: Number(row.id),
    projectId: String(row.project_id),
    versionNum: Number(row.version_num),
    agentRole: String(row.agent_role) as AgentRole,
    agentName: String(row.agent_name),
    status: String(row.status) as AgentTrace["status"],
    summary: String(row.summary),
    durationMs: Number(row.duration_ms || 0),
    inputTokens: Number(row.input_tokens || 0),
    outputTokens: Number(row.output_tokens || 0),
    costMicroUsd: Number(row.cost_micro_usd || 0),
    createdAt: String(row.created_at),
  };
}

export function createProject(prompt: string, title?: string): Project {
  const db = getDb();
  const id = `prj_${crypto.randomBytes(6).toString("hex")}`;
  const cleanTitle = (title || prompt).trim().slice(0, 48) || "未命名 AI 应用";
  const slug = generateSlug(cleanTitle);
  const ts = nowISO();

  db.prepare(
    `INSERT INTO projects (id, slug, title, prompt, status, active_version, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'idle', 0, ?, ?)`
  ).run(id, slug, cleanTitle, prompt.trim(), ts, ts);

  return getProjectById(id)!;
}

export function listProjects(limit = 30): Project[] {
  const db = getDb();
  const rows = db
    .prepare(`SELECT * FROM projects ORDER BY updated_at DESC LIMIT ?`)
    .all(limit) as Record<string, unknown>[];
  return rows.map(mapProject);
}

export function getProjectById(id: string): Project | null {
  const db = getDb();
  const row = db
    .prepare(`SELECT * FROM projects WHERE id = ?`)
    .get(id) as Record<string, unknown> | undefined;
  return row ? mapProject(row) : null;
}

export function getProjectBySlug(slug: string): Project | null {
  const db = getDb();
  const row = db
    .prepare(`SELECT * FROM projects WHERE slug = ?`)
    .get(slug) as Record<string, unknown> | undefined;
  return row ? mapProject(row) : null;
}

export function updateProjectMeta(
  id: string,
  patch: Partial<Pick<Project, "title" | "status" | "activeVersion">>
): Project | null {
  const db = getDb();
  const existing = getProjectById(id);
  if (!existing) return null;

  const title = patch.title ?? existing.title;
  const status = patch.status ?? existing.status;
  const activeVersion = patch.activeVersion ?? existing.activeVersion;
  const ts = nowISO();

  db.prepare(
    `UPDATE projects SET title = ?, status = ?, active_version = ?, updated_at = ? WHERE id = ?`
  ).run(title, status, activeVersion, ts, id);

  return getProjectById(id);
}

export function deleteProject(id: string): boolean {
  const db = getDb();
  const res = db.prepare(`DELETE FROM projects WHERE id = ?`).run(id);
  return Number(res.changes) > 0;
}

export function addMessage(
  projectId: string,
  role: ProjectMessage["role"],
  content: string,
  agentName = ""
): ProjectMessage {
  const db = getDb();
  const ts = nowISO();
  const res = db
    .prepare(
      `INSERT INTO messages (project_id, role, agent_name, content, created_at)
       VALUES (?, ?, ?, ?, ?)`
    )
    .run(projectId, role, agentName, content, ts);
  return {
    id: Number(res.lastInsertRowid),
    projectId,
    role,
    agentName,
    content,
    createdAt: ts,
  };
}

export function saveVersion(input: {
  projectId: string;
  versionNum: number;
  summary: string;
  prd: PRD | null;
  architectureMd: string;
  htmlCode: string;
  backendCode?: string;
  qaReport: QAReport | null;
  sandboxReport?: SandboxReport | null;
  model: string;
  inputTokens: number;
  outputTokens: number;
  costMicroUsd: number;
  durationMs: number;
}): ProjectVersion {
  const db = getDb();
  const ts = nowISO();
  db.prepare(
    `INSERT INTO versions (
       project_id, version_num, summary, prd_json, architecture_md, html_code, backend_code,
       qa_report_json, sandbox_report_json, model, input_tokens, output_tokens, cost_micro_usd, duration_ms, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    input.projectId,
    input.versionNum,
    input.summary,
    input.prd ? JSON.stringify(input.prd) : null,
    input.architectureMd,
    input.htmlCode,
    input.backendCode || "",
    input.qaReport ? JSON.stringify(input.qaReport) : null,
    input.sandboxReport ? JSON.stringify(input.sandboxReport) : null,
    input.model,
    input.inputTokens,
    input.outputTokens,
    input.costMicroUsd,
    input.durationMs,
    ts
  );

  const row = db
    .prepare(`SELECT * FROM versions WHERE project_id = ? AND version_num = ?`)
    .get(input.projectId, input.versionNum) as Record<string, unknown>;
  return mapVersion(row);
}

export function updateVersionSandbox(
  projectId: string,
  versionNum: number,
  backendCode: string,
  sandboxReport: SandboxReport
): void {
  const db = getDb();
  db.prepare(
    `UPDATE versions SET backend_code = ?, sandbox_report_json = ? WHERE project_id = ? AND version_num = ?`
  ).run(backendCode, JSON.stringify(sandboxReport), projectId, versionNum);
}

export function saveAgentTrace(input: {
  projectId: string;
  versionNum: number;
  agentRole: AgentRole;
  agentName: string;
  status: AgentTrace["status"];
  summary: string;
  durationMs: number;
  inputTokens: number;
  outputTokens: number;
  costMicroUsd: number;
}): AgentTrace {
  const db = getDb();
  const ts = nowISO();
  const res = db
    .prepare(
      `INSERT INTO agent_traces (
         project_id, version_num, agent_role, agent_name, status, summary,
         duration_ms, input_tokens, output_tokens, cost_micro_usd, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      input.projectId,
      input.versionNum,
      input.agentRole,
      input.agentName,
      input.status,
      input.summary,
      input.durationMs,
      input.inputTokens,
      input.outputTokens,
      input.costMicroUsd,
      ts
    );

  return {
    id: Number(res.lastInsertRowid),
    ...input,
    createdAt: ts,
  };
}

export function getNextVersionNum(projectId: string): number {
  const db = getDb();
  const row = db
    .prepare(`SELECT COALESCE(MAX(version_num), 0) AS max_v FROM versions WHERE project_id = ?`)
    .get(projectId) as Record<string, unknown>;
  return Number(row?.max_v || 0) + 1;
}

export function getVersion(projectId: string, versionNum: number): ProjectVersion | null {
  const db = getDb();
  const row = db
    .prepare(`SELECT * FROM versions WHERE project_id = ? AND version_num = ?`)
    .get(projectId, versionNum) as Record<string, unknown> | undefined;
  return row ? mapVersion(row) : null;
}

export function getProjectDetail(id: string): ProjectDetail | null {
  const project = getProjectById(id);
  if (!project) return null;

  const db = getDb();
  const messages = (
    db
      .prepare(`SELECT * FROM messages WHERE project_id = ? ORDER BY id ASC`)
      .all(id) as Record<string, unknown>[]
  ).map(mapMessage);

  const versions = (
    db
      .prepare(`SELECT * FROM versions WHERE project_id = ? ORDER BY version_num DESC`)
      .all(id) as Record<string, unknown>[]
  ).map(mapVersion);

  const traces = (
    db
      .prepare(`SELECT * FROM agent_traces WHERE project_id = ? ORDER BY version_num DESC, id ASC`)
      .all(id) as Record<string, unknown>[]
  ).map(mapTrace);

  return { project, messages, versions, traces };
}

// ---------- 生成应用的跨设备服务端持久化 KV 存储（window.AtomsDB 后端支撑） ----------

export function listAppKV(projectId: string): Record<string, string> {
  const db = getDb();
  const rows = db
    .prepare(`SELECT key, value FROM app_kv WHERE project_id = ?`)
    .all(projectId) as Record<string, unknown>[];
  const out: Record<string, string> = {};
  for (const r of rows) {
    out[String(r.key)] = String(r.value);
  }
  return out;
}

export function setAppKV(projectId: string, key: string, value: string): void {
  const db = getDb();
  const ts = nowISO();
  db.prepare(
    `INSERT INTO app_kv (project_id, key, value, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(project_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
  ).run(projectId, key.slice(0, 128), value.slice(0, 200_000), ts);
}

export function deleteAppKV(projectId: string, key: string): void {
  const db = getDb();
  db.prepare(`DELETE FROM app_kv WHERE project_id = ? AND key = ?`).run(projectId, key);
}
