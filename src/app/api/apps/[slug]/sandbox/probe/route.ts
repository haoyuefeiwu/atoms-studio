import { NextRequest, NextResponse } from "next/server";
import { buildDefaultBackendModule, runSandboxVerification } from "@/lib/backend-sandbox";
import { getProjectBySlug, getVersion, listAppKV, updateVersionSandbox } from "@/lib/db";

export const dynamic = "force-dynamic";

// 实时运行后端隔离沙箱功能探针 + 5 项安全逃逸攻防自测，返回真实隔离进程 PID 与拦截证据
export async function GET(
  req: NextRequest,
  context: { params: Promise<{ slug: string }> }
) {
  const { slug } = await context.params;
  const project = getProjectBySlug(slug);
  if (!project || project.activeVersion <= 0) {
    return NextResponse.json({ error: "应用不存在或尚未生成完成" }, { status: 404 });
  }

  const vParam = Number(req.nextUrl.searchParams.get("v") || 0);
  const targetVer = vParam > 0 ? vParam : project.activeVersion;
  const version = getVersion(project.id, targetVer) || getVersion(project.id, project.activeVersion);
  if (!version) {
    return NextResponse.json({ error: "目标版本不存在" }, { status: 404 });
  }

  const backendCode = version.backendCode?.trim() || buildDefaultBackendModule(project.title);
  const rawKv = listAppKV(project.id);
  const parsedState: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rawKv)) {
    try {
      parsedState[k] = JSON.parse(v);
    } catch {
      parsedState[k] = v;
    }
  }

  const report = await runSandboxVerification({
    slug: project.slug,
    versionNum: version.versionNum,
    appName: project.title,
    htmlCode: version.htmlCode,
    backendCode,
    state: parsedState,
  });

  // 持久化最新沙箱代码与探针报告，自动为存量版本补全沙箱验收数据
  updateVersionSandbox(project.id, version.versionNum, backendCode, report);

  return NextResponse.json({
    slug: project.slug,
    version: version.versionNum,
    backendCode,
    report,
  });
}
