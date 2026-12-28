import { NextRequest, NextResponse } from "next/server";
import {
  buildDefaultBackendModule,
  executeInBackendSandbox,
  SandboxBusyError,
} from "@/lib/backend-sandbox";
import {
  AppStorageError,
  commitSandboxStateChanges,
  getProjectBySlug,
  getVersion,
  listAppKVWithRev,
} from "@/lib/db";

export const dynamic = "force-dynamic";

const MAX_REQUEST_BYTES = 128 * 1024;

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

// 在隔离无网后端沙箱（Sidecar / Node 24 临时只读监牢）中执行指定版本的 backend.mjs
export async function POST(
  req: NextRequest,
  context: { params: Promise<{ slug: string }> }
) {
  const { slug } = await context.params;
  const project = getProjectBySlug(slug);
  if (!project) {
    return NextResponse.json({ error: "应用不存在" }, { status: 404 });
  }

  const contentLen = Number(req.headers.get("content-length") || 0);
  if (contentLen > MAX_REQUEST_BYTES) {
    return NextResponse.json({ error: "请求体超过 128 KB 上限" }, { status: 413 });
  }

  const rawBody = await req.text();
  if (Buffer.byteLength(rawBody, "utf8") > MAX_REQUEST_BYTES) {
    return NextResponse.json({ error: "请求体超过 128 KB 上限" }, { status: 413 });
  }

  let body: { action?: unknown; payload?: unknown; version?: unknown } = {};
  if (rawBody.trim()) {
    try {
      body = JSON.parse(rawBody) as typeof body;
    } catch {
      return NextResponse.json({ error: "请求体不是有效 JSON" }, { status: 400 });
    }
  }

  // 严格版本绑定：显式传入 version 时绝不静默回退到其他版本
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

    // 若后端沙箱返回了 nextState，则按乐观锁 kv_rev 原子校验提交，杜绝并发丢失更新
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
    if (err instanceof AppStorageError) {
      return NextResponse.json({ ok: false, error: err.message }, { status: err.status });
    }
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : "沙箱执行失败" },
      { status: 500 }
    );
  }
}
