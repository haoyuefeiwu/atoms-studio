import { NextRequest, NextResponse } from "next/server";
import { buildDefaultBackendModule, executeInBackendSandbox } from "@/lib/backend-sandbox";
import { getProjectBySlug, getVersion, listAppKV, setAppKV } from "@/lib/db";

export const dynamic = "force-dynamic";

function parseKVState(raw: Record<string, string>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    try {
      out[k] = JSON.parse(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

// 在隔离的 Node 24 OS 权限沙箱子进程中真实执行生成应用的 backend.mjs
export async function POST(
  req: NextRequest,
  context: { params: Promise<{ slug: string }> }
) {
  const { slug } = await context.params;
  const project = getProjectBySlug(slug);
  if (!project || project.activeVersion <= 0) {
    return NextResponse.json({ error: "应用不存在或尚未生成完成" }, { status: 404 });
  }

  let body: { action?: string; payload?: Record<string, unknown>; version?: number } = {};
  try {
    body = (await req.json()) as typeof body;
  } catch {
    body = {};
  }

  const targetVer =
    typeof body.version === "number" && body.version > 0 ? body.version : project.activeVersion;
  const version = getVersion(project.id, targetVer) || getVersion(project.id, project.activeVersion);
  if (!version) {
    return NextResponse.json({ error: "目标版本不存在" }, { status: 404 });
  }

  const backendCode = version.backendCode?.trim() || buildDefaultBackendModule(project.title);
  const currentState = parseKVState(listAppKV(project.id));

  const execRes = await executeInBackendSandbox({
    slug: project.slug,
    versionNum: version.versionNum,
    appName: project.title,
    htmlCode: version.htmlCode,
    backendCode,
    action: (body.action || "health").trim().slice(0, 64),
    payload: body.payload && typeof body.payload === "object" ? body.payload : {},
    state: currentState,
  });

  // 如果隔离后端模块返回了 nextState，则安全同步落盘到服务端 SQLite app_kv
  if (execRes.ok && execRes.nextState) {
    for (const [k, v] of Object.entries(execRes.nextState)) {
      const serialized = typeof v === "string" ? v : JSON.stringify(v ?? null);
      setAppKV(project.id, k, serialized);
    }
  }

  return NextResponse.json(
    {
      ok: execRes.ok,
      slug: project.slug,
      version: version.versionNum,
      action: body.action || "health",
      result: execRes.result ?? null,
      error: execRes.error,
      telemetry: execRes.telemetry,
    },
    { status: execRes.ok ? 200 : 500 }
  );
}
