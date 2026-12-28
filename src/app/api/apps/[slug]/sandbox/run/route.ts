import { NextRequest, NextResponse } from "next/server";
import {
  buildDefaultBackendModule,
  executeInBackendSandbox,
  SandboxBusyError,
  SandboxHttpError,
} from "@/lib/backend-sandbox";
import {
  AppStorageError,
  commitSandboxStateChanges,
  getProjectBySlug,
  getVersion,
  listAppKVWithRev,
} from "@/lib/db";
import { isVersionReleaseApproved } from "@/lib/release-gate";

export const dynamic = "force-dynamic";

const MAX_REQUEST_BYTES = 128 * 1024;

async function readBoundedText(req: NextRequest, maxBytes: number): Promise<string> {
  const contentLen = Number(req.headers.get("content-length") || 0);
  if (contentLen > maxBytes) {
    throw new AppStorageError("请求体超过 128 KB 上限", 413);
  }
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new AppStorageError("请求体超过 128 KB 上限", 413);
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return new TextDecoder().decode(merged);
}

function parseKVState(raw: Record<string, string>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    try {
      const parsed = JSON.parse(v) as unknown;
      if (
        parsed &&
        typeof parsed === "object" &&
        !Array.isArray(parsed) &&
        (parsed as Record<string, unknown>).__atoms_v === 1 &&
        "data" in parsed
      ) {
        out[k] = (parsed as Record<string, unknown>).data;
      } else {
        out[k] = parsed;
      }
    } catch {
      out[k] = v;
    }
  }
  return out;
}

// 在隔离无网后端沙箱（Sidecar / Node 24 临时只读监牢）中执行已通过门禁版本的 backend.mjs
export async function POST(
  req: NextRequest,
  context: { params: Promise<{ slug: string }> }
) {
  const { slug } = await context.params;
  const project = getProjectBySlug(slug);
  if (!project) {
    return NextResponse.json({ error: "应用不存在" }, { status: 404 });
  }

  let rawBody = "";
  try {
    rawBody = await readBoundedText(req, MAX_REQUEST_BYTES);
  } catch (err) {
    if (err instanceof AppStorageError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    return NextResponse.json({ error: "读取请求体失败" }, { status: 400 });
  }

  let body: { action?: unknown; payload?: unknown; version?: unknown } = {};
  if (rawBody.trim()) {
    try {
      const parsed = JSON.parse(rawBody) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return NextResponse.json({ error: "请求体必须是 JSON 对象" }, { status: 400 });
      }
      body = parsed as typeof body;
    } catch {
      return NextResponse.json({ error: "请求体不是有效 JSON" }, { status: 400 });
    }
  }

  let targetVer: number;
  if (body.version !== undefined && body.version !== null) {
    const parsedVer = Number(body.version);
    if (!Number.isInteger(parsedVer) || parsedVer <= 0) {
      return NextResponse.json({ error: "版本号参数无效" }, { status: 400 });
    }
    targetVer = parsedVer;
  } else {
    if (project.activeVersion <= 0) {
      return NextResponse.json({ error: "应用尚未发布可用版本" }, { status: 404 });
    }
    targetVer = project.activeVersion;
  }

  const version = getVersion(project.id, targetVer);
  if (!version) {
    return NextResponse.json({ error: `版本 v${targetVer} 不存在` }, { status: 404 });
  }

  // 发布门禁强校验：统一检查 6/6 QA + 9/9 后端沙箱探针与契约，禁止执行未达标或旧版未经复验的版本
  if (!isVersionReleaseApproved(version)) {
    return NextResponse.json(
      { ok: false, error: `版本 v${targetVer} 未通过最新版发布门禁校验，禁止执行其后端逻辑` },
      { status: 403 }
    );
  }

  const action =
    typeof body.action === "string" && body.action.trim()
      ? body.action.trim().slice(0, 64)
      : "health";
  const payload =
    body.payload && typeof body.payload === "object" && !Array.isArray(body.payload)
      ? (body.payload as Record<string, unknown>)
      : {};

  const backendCode = version.backendCode?.trim() || buildDefaultBackendModule(project.title);
  const { rev: snapshotRev, items: rawKv } = listAppKVWithRev(project.id);
  const currentState = parseKVState(rawKv);

  try {
    const execRes = await executeInBackendSandbox({
      slug: project.slug,
      versionNum: version.versionNum,
      appName: project.title,
      htmlCode: version.htmlCode,
      backendCode,
      action,
      payload,
      state: currentState,
    });

    if (execRes.ok && execRes.nextState && Object.keys(execRes.nextState).length > 0) {
      const commit = commitSandboxStateChanges(project.id, snapshotRev, execRes.nextState);
      if (!commit.committed) {
        return NextResponse.json(
          {
            ok: false,
            error: "检测到并发状态变更冲突（kv_rev mismatch），请重试本次沙箱写入",
            telemetry: execRes.telemetry,
          },
          { status: 409 }
        );
      }
    }

    return NextResponse.json(
      {
        ok: execRes.ok,
        slug: project.slug,
        version: version.versionNum,
        action,
        result: execRes.result ?? null,
        error: execRes.error,
        telemetry: execRes.telemetry,
      },
      { status: execRes.ok ? 200 : 500 }
    );
  } catch (err) {
    if (err instanceof SandboxBusyError) {
      return NextResponse.json({ ok: false, error: err.message }, { status: 429 });
    }
    if (err instanceof SandboxHttpError) {
      return NextResponse.json({ ok: false, error: err.message }, { status: err.status });
    }
    if (err instanceof AppStorageError) {
      return NextResponse.json({ ok: false, error: err.message }, { status: err.status });
    }
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : "沙箱执行失败" },
      { status: 500 }
    );
  }
}
