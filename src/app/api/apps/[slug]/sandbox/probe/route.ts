import { NextRequest, NextResponse } from "next/server";
import {
  buildDefaultBackendModule,
  runSandboxVerification,
  SandboxBusyError,
  SandboxHttpError,
} from "@/lib/backend-sandbox";
import { getProjectBySlug, getVersion, updateVersionSandbox } from "@/lib/db";
import { isVersionSandboxApproved } from "@/lib/release-gate";

export const dynamic = "force-dynamic";

function resolveTargetVersion(
  req: NextRequest,
  projectId: string,
  activeVersion: number
): { versionNum: number } | { error: string; status: number } {
  const vRaw = req.nextUrl.searchParams.get("v");
  if (vRaw !== null && vRaw.trim() !== "") {
    const parsed = Number(vRaw);
    if (!Number.isInteger(parsed) || parsed <= 0) {
      return { error: "版本号参数无效", status: 400 };
    }
    return { versionNum: parsed };
  }
  if (activeVersion <= 0) {
    return { error: "应用尚未发布可用版本", status: 404 };
  }
  return { versionNum: activeVersion };
}

// GET strictly read-only：仅返回最近一次已固化的安全探针报告，绝不在 GET 中派生进程、写库或暴露真实用户 KV
export async function GET(
  req: NextRequest,
  context: { params: Promise<{ slug: string }> }
) {
  const { slug } = await context.params;
  const project = getProjectBySlug(slug);
  if (!project) {
    return NextResponse.json({ error: "应用不存在" }, { status: 404 });
  }

  const resolved = resolveTargetVersion(req, project.id, project.activeVersion);
  if ("error" in resolved) {
    return NextResponse.json({ error: resolved.error }, { status: resolved.status });
  }

  const version = getVersion(project.id, resolved.versionNum);
  if (!version) {
    return NextResponse.json({ error: `版本 v${resolved.versionNum} 不存在` }, { status: 404 });
  }

  return NextResponse.json({
    slug: project.slug,
    version: version.versionNum,
    report: version.sandboxReport,
  });
}

// POST 触发实时隔离后端沙箱功能 + 6 项安全逃逸攻防自测（强制使用合成状态，绝不泄露真实用户 KV）
export async function POST(
  req: NextRequest,
  context: { params: Promise<{ slug: string }> }
) {
  const { slug } = await context.params;
  const project = getProjectBySlug(slug);
  if (!project) {
    return NextResponse.json({ error: "应用不存在" }, { status: 404 });
  }

  const resolved = resolveTargetVersion(req, project.id, project.activeVersion);
  if ("error" in resolved) {
    return NextResponse.json({ error: resolved.error }, { status: resolved.status });
  }

  const version = getVersion(project.id, resolved.versionNum);
  if (!version) {
    return NextResponse.json({ error: `版本 v${resolved.versionNum} 不存在` }, { status: 404 });
  }

  const versionAppName = version.prd?.appName || project.title;
  const backendCode = version.backendCode?.trim() || buildDefaultBackendModule(versionAppName);

  try {
    const report = await runSandboxVerification({
      slug: project.slug,
      versionNum: version.versionNum,
      appName: versionAppName,
      htmlCode: version.htmlCode,
      backendCode,
    });

    // 若该版本已通过 v2 发布门禁而本次临时复测异常，绝不覆盖原合格报告导致线上链接突然 403
    if (report.passed || !isVersionSandboxApproved(version)) {
      updateVersionSandbox(project.id, version.versionNum, backendCode, report);
    }

    return NextResponse.json({
      slug: project.slug,
      version: version.versionNum,
      report,
    });
  } catch (err) {
    if (err instanceof SandboxBusyError) {
      return NextResponse.json({ error: err.message }, { status: 429 });
    }
    if (err instanceof SandboxHttpError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "沙箱探针执行失败" },
      { status: 500 }
    );
  }
}
