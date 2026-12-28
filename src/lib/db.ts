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

// 严格 KV 配额常量（拒绝静默截断，超限显式抛出 400/413 错误）
export const MAX_KV_KEY_BYTES = 128;
export const MAX_KV_VALUE_BYTES = 64 * 1024;
export const MAX_KV_KEYS_PER_PROJECT = 50;
export const MAX_KV_TOTAL_BYTES_PER_PROJECT = 512 * 1024;

export class AppStorageError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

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
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("PRAGMA foreign_keys = ON;");
  initSchema(db);
  dbInstance = db;
  return db;
}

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
      kv_rev INTEGER NOT NULL DEFAULT 0,
      next_version_num INTEGER NOT NULL DEFAULT 1,
      gen_lease_id TEXT NOT NULL DEFAULT '',
      gen_lease_expires_at INTEGER NOT NULL DEFAULT 0,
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

    CREATE TABLE IF NOT EXISTS daily_budget (
      day_key TEXT PRIMARY KEY,
      spent_micro_usd INTEGER NOT NULL DEFAULT 0,
      reserved_micro_usd INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_messages_project ON messages(project_id, id);
    CREATE INDEX IF NOT EXISTS idx_versions_project ON versions(project_id, version_num);
    CREATE INDEX IF NOT EXISTS idx_traces_project ON agent_traces(project_id, version_num, id);
  `);

  // 幂等增量迁移，兼容存量生产 SQLite
  const vCols = new Set(
    (db.prepare(`PRAGMA table_info(versions)`).all() as Array<{ name: string }>).map((c) => c.name)
  );
  if (!vCols.has("backend_code")) {
    db.exec(`ALTER TABLE versions ADD COLUMN backend_code TEXT NOT NULL DEFAULT '';`);
  }
  if (!vCols.has("sandbox_report_json")) {
    db.exec(`ALTER TABLE versions ADD COLUMN sandbox_report_json TEXT;`);
  }
  const pCols = new Set(
    (db.prepare(`PRAGMA table_info(projects)`).all() as Array<{ name: string }>).map((c) => c.name)
  );
  if (!pCols.has("kv_rev")) {
    db.exec(`ALTER TABLE projects ADD COLUMN kv_rev INTEGER NOT NULL DEFAULT 0;`);
  }
  if (!pCols.has("next_version_num")) {
    db.exec(`ALTER TABLE projects ADD COLUMN next_version_num INTEGER NOT NULL DEFAULT 1;`);
  }
  if (!pCols.has("gen_lease_id")) {
    db.exec(`ALTER TABLE projects ADD COLUMN gen_lease_id TEXT NOT NULL DEFAULT '';`);
  }
  if (!pCols.has("gen_lease_expires_at")) {
    db.exec(`ALTER TABLE projects ADD COLUMN gen_lease_expires_at INTEGER NOT NULL DEFAULT 0;`);
  }
}

export function checkDbHealth(): boolean {
  try {
    const db = getDb();
    db.prepare(`SELECT 1 AS ok`).get();
    return true;
  } catch {
    return false;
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
    `INSERT INTO projects (id, slug, title, prompt, status, active_version, kv_rev, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'idle', 0, 0, ?, ?)`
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

// 原子抢占带独立租约 ID 的项目生成锁，并单调递增分配版本号（即使租约超时接管也绝不复用旧版本号，彻底隔离僵尸旧任务写操作）
export function tryReserveGeneration(
  projectId: string,
  leaseTtlMs = 180_000
):
  | { acquired: true; versionNum: number; leaseId: string; project: Project }
  | { acquired: false; reason: string } {
  const db = getDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const row = db
      .prepare(`SELECT * FROM projects WHERE id = ?`)
      .get(projectId) as Record<string, unknown> | undefined;
    if (!row) {
      db.exec("ROLLBACK");
      return { acquired: false, reason: "项目不存在" };
    }
    const status = String(row.status);
    const nowMs = Date.now();
    const leaseExpiresAt = Number(row.gen_lease_expires_at || 0);
    if (status === "generating" && leaseExpiresAt > nowMs) {
      db.exec("ROLLBACK");
      return { acquired: false, reason: "该项目正在构建中，请等待当前任务完成后再提交新迭代" };
    }

    const vRow = db
      .prepare(`SELECT COALESCE(MAX(version_num), 0) AS max_v FROM versions WHERE project_id = ?`)
      .get(projectId) as Record<string, unknown>;
    const maxSavedV = Number(vRow?.max_v || 0);
    const storedNextV = Number(row.next_version_num || 1);
    const versionNum = Math.max(storedNextV, maxSavedV + 1);
    const leaseId = crypto.randomUUID();

    db.prepare(
      `UPDATE projects
       SET status = 'generating',
           next_version_num = ?,
           gen_lease_id = ?,
           gen_lease_expires_at = ?,
           updated_at = ?
       WHERE id = ?`
    ).run(versionNum + 1, leaseId, nowMs + leaseTtlMs, nowISO(), projectId);
    db.exec("COMMIT");

    return {
      acquired: true,
      versionNum,
      leaseId,
      project: getProjectById(projectId)!,
    };
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // 忽略回滚异常
    }
    throw err;
  }
}

export function isGenerationLeaseActive(projectId: string, leaseId: string): boolean {
  const db = getDb();
  const row = db
    .prepare(`SELECT gen_lease_id FROM projects WHERE id = ?`)
    .get(projectId) as { gen_lease_id?: string } | undefined;
  return Boolean(row && row.gen_lease_id === leaseId);
}

// 仅当租约 ID 仍匹配时才更新项目发布状态并释放租约（彻底阻断超时僵尸任务覆写新任务状态）
export function finalizeGenerationLease(
  projectId: string,
  leaseId: string,
  patch: Partial<Pick<Project, "title" | "status" | "activeVersion">>
): Project | null {
  const db = getDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const row = db
      .prepare(`SELECT * FROM projects WHERE id = ?`)
      .get(projectId) as Record<string, unknown> | undefined;
    if (!row || String(row.gen_lease_id || "") !== leaseId) {
      db.exec("ROLLBACK");
      return null;
    }
    const title = patch.title ?? String(row.title);
    const status = patch.status ?? String(row.status);
    const activeVersion = patch.activeVersion ?? Number(row.active_version || 0);
    db.prepare(
      `UPDATE projects
       SET title = ?, status = ?, active_version = ?, gen_lease_id = '', gen_lease_expires_at = 0, updated_at = ?
       WHERE id = ? AND gen_lease_id = ?`
    ).run(title, status, activeVersion, nowISO(), projectId, leaseId);
    db.exec("COMMIT");
    return getProjectById(projectId);
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // 忽略回滚异常
    }
    throw err;
  }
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

// ---------- 生成应用的跨设备服务端持久化 KV 存储（严格配额校验 + 事务原子性与乐观锁） ----------

function validateKVEntry(key: string, value: string): void {
  const trimmedKey = key.trim();
  if (!trimmedKey) {
    throw new AppStorageError("KV key 不能为空", 400);
  }
  if (Buffer.byteLength(trimmedKey, "utf8") > MAX_KV_KEY_BYTES) {
    throw new AppStorageError(`KV key 长度不能超过 ${MAX_KV_KEY_BYTES} 字节`, 400);
  }
  if (Buffer.byteLength(value, "utf8") > MAX_KV_VALUE_BYTES) {
    throw new AppStorageError(`单个 KV 值不能超过 ${MAX_KV_VALUE_BYTES} 字节`, 413);
  }
}

export function getAppKVKey(projectId: string, key: string): { found: boolean; value?: string } {
  const db = getDb();
  const row = db
    .prepare(`SELECT value FROM app_kv WHERE project_id = ? AND key = ?`)
    .get(projectId, key) as Record<string, unknown> | undefined;
  if (!row) return { found: false };
  return { found: true, value: String(row.value) };
}

export function listAppKVWithRev(projectId: string): { rev: number; items: Record<string, string> } {
  const db = getDb();
  const pRow = db
    .prepare(`SELECT kv_rev FROM projects WHERE id = ?`)
    .get(projectId) as Record<string, unknown> | undefined;
  const rows = db
    .prepare(`SELECT key, value FROM app_kv WHERE project_id = ?`)
    .all(projectId) as Record<string, unknown>[];
  const items: Record<string, string> = {};
  for (const r of rows) {
    items[String(r.key)] = String(r.value);
  }
  return { rev: Number(pRow?.kv_rev || 0), items };
}

export function listAppKV(projectId: string): Record<string, string> {
  return listAppKVWithRev(projectId).items;
}

export function setAppKV(projectId: string, key: string, value: string): number {
  validateKVEntry(key, value);
  const db = getDb();
  const ts = nowISO();

  db.exec("BEGIN IMMEDIATE");
  try {
    const existingRows = db
      .prepare(`SELECT key, value FROM app_kv WHERE project_id = ?`)
      .all(projectId) as Array<{ key: string; value: string }>;

    let exists = false;
    let totalBytes = 0;
    for (const r of existingRows) {
      if (r.key === key) {
        exists = true;
      } else {
        totalBytes += Buffer.byteLength(r.key, "utf8") + Buffer.byteLength(r.value, "utf8");
      }
    }

    const nextKeyCount = exists ? existingRows.length : existingRows.length + 1;
    const nextTotalBytes =
      totalBytes + Buffer.byteLength(key, "utf8") + Buffer.byteLength(value, "utf8");

    if (nextKeyCount > MAX_KV_KEYS_PER_PROJECT) {
      throw new AppStorageError(`单个应用最多持久化 ${MAX_KV_KEYS_PER_PROJECT} 个 key`, 413);
    }
    if (nextTotalBytes > MAX_KV_TOTAL_BYTES_PER_PROJECT) {
      throw new AppStorageError(
        `单个应用总存储配额已达上限 (${Math.round(MAX_KV_TOTAL_BYTES_PER_PROJECT / 1024)} KB)`,
        413
      );
    }

    db.prepare(
      `INSERT INTO app_kv (project_id, key, value, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(project_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
    ).run(projectId, key, value, ts);

    db.prepare(`UPDATE projects SET kv_rev = kv_rev + 1, updated_at = ? WHERE id = ?`).run(
      ts,
      projectId
    );
    const revRow = db
      .prepare(`SELECT kv_rev FROM projects WHERE id = ?`)
      .get(projectId) as Record<string, unknown>;
    db.exec("COMMIT");
    return Number(revRow?.kv_rev || 1);
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // 忽略回滚异常
    }
    throw err;
  }
}

// 隔离后端执行后原子提交增量 nextState，使用乐观锁 kv_rev 防止并发 KV 更新被静默覆盖
export function commitSandboxStateChanges(
  projectId: string,
  expectedRev: number,
  changes: Record<string, unknown>
): { committed: boolean; rev: number } {
  const entries = Object.entries(changes);
  if (entries.length === 0) return { committed: true, rev: expectedRev };

  const serializedEntries: Array<[string, string]> = [];
  for (const [k, v] of entries) {
    // 统一使用 typed wrapper { __atoms_v: 1, data }，确保字符串 "123" 与数字 123 往返类型严格一致
    const serialized = JSON.stringify({ __atoms_v: 1, data: v ?? null });
    validateKVEntry(k, serialized);
    serializedEntries.push([k, serialized]);
  }

  const db = getDb();
  const ts = nowISO();
  db.exec("BEGIN IMMEDIATE");
  try {
    const pRow = db
      .prepare(`SELECT kv_rev FROM projects WHERE id = ?`)
      .get(projectId) as Record<string, unknown> | undefined;
    const currentRev = Number(pRow?.kv_rev || 0);
    if (currentRev !== expectedRev) {
      db.exec("ROLLBACK");
      return { committed: false, rev: currentRev };
    }

    const existingRows = db
      .prepare(`SELECT key, value FROM app_kv WHERE project_id = ?`)
      .all(projectId) as Array<{ key: string; value: string }>;
    const map = new Map(existingRows.map((r) => [r.key, r.value]));
    for (const [k, v] of serializedEntries) {
      map.set(k, v);
    }
    if (map.size > MAX_KV_KEYS_PER_PROJECT) {
      throw new AppStorageError(`单个应用最多持久化 ${MAX_KV_KEYS_PER_PROJECT} 个 key`, 413);
    }
    let totalBytes = 0;
    for (const [k, v] of map.entries()) {
      totalBytes += Buffer.byteLength(k, "utf8") + Buffer.byteLength(v, "utf8");
    }
    if (totalBytes > MAX_KV_TOTAL_BYTES_PER_PROJECT) {
      throw new AppStorageError("应用总持久化配额已达上限", 413);
    }

    const stmt = db.prepare(
      `INSERT INTO app_kv (project_id, key, value, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(project_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
    );
    for (const [k, v] of serializedEntries) {
      stmt.run(projectId, k, v, ts);
    }
    db.prepare(`UPDATE projects SET kv_rev = kv_rev + 1, updated_at = ? WHERE id = ?`).run(
      ts,
      projectId
    );
    db.exec("COMMIT");
    return { committed: true, rev: currentRev + 1 };
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // 忽略回滚异常
    }
    throw err;
  }
}

export function deleteAppKV(projectId: string, key: string): void {
  const db = getDb();
  const ts = nowISO();
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare(`DELETE FROM app_kv WHERE project_id = ? AND key = ?`).run(projectId, key);
    db.prepare(`UPDATE projects SET kv_rev = kv_rev + 1, updated_at = ? WHERE id = ?`).run(
      ts,
      projectId
    );
    db.exec("COMMIT");
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // 忽略回滚异常
    }
    throw err;
  }
}

// ---------- SQLite 持久化日预算预扣/结算账本（防止并发请求绕过免费额度熔断） ----------

export function reserveDailyBudgetInDb(
  dayKey: string,
  amountMicroUsd: number,
  limitMicroUsd: number
): { allowed: boolean; spentMicroUsd: number; reservedMicroUsd: number } {
  const db = getDb();
  const ts = nowISO();
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare(
      `INSERT OR IGNORE INTO daily_budget (day_key, spent_micro_usd, reserved_micro_usd, updated_at)
       VALUES (?, 0, 0, ?)`
    ).run(dayKey, ts);
    const row = db
      .prepare(`SELECT spent_micro_usd, reserved_micro_usd FROM daily_budget WHERE day_key = ?`)
      .get(dayKey) as { spent_micro_usd: number; reserved_micro_usd: number };

    const spent = Number(row.spent_micro_usd || 0);
    const reserved = Number(row.reserved_micro_usd || 0);
    if (spent + reserved + amountMicroUsd > limitMicroUsd) {
      db.exec("ROLLBACK");
      return { allowed: false, spentMicroUsd: spent, reservedMicroUsd: reserved };
    }

    db.prepare(
      `UPDATE daily_budget SET reserved_micro_usd = reserved_micro_usd + ?, updated_at = ? WHERE day_key = ?`
    ).run(amountMicroUsd, ts, dayKey);
    db.exec("COMMIT");
    return { allowed: true, spentMicroUsd: spent, reservedMicroUsd: reserved + amountMicroUsd };
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // 忽略回滚异常
    }
    throw err;
  }
}

export function settleDailyBudgetInDb(
  dayKey: string,
  reservedAmountMicroUsd: number,
  actualSpentMicroUsd: number
): void {
  const db = getDb();
  const ts = nowISO();
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare(
      `INSERT OR IGNORE INTO daily_budget (day_key, spent_micro_usd, reserved_micro_usd, updated_at)
       VALUES (?, 0, 0, ?)`
    ).run(dayKey, ts);
    db.prepare(
      `UPDATE daily_budget
       SET reserved_micro_usd = MAX(0, reserved_micro_usd - ?),
           spent_micro_usd = spent_micro_usd + ?,
           updated_at = ?
       WHERE day_key = ?`
    ).run(Math.max(0, reservedAmountMicroUsd), Math.max(0, actualSpentMicroUsd), ts, dayKey);
    db.exec("COMMIT");
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // 忽略回滚异常
    }
    throw err;
  }
}
