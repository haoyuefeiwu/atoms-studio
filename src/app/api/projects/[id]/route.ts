import { NextRequest, NextResponse } from "next/server";
import { deleteProject, getProjectById, getProjectDetail, getVersion, updateProjectMeta } from "@/lib/db";
import { isVersionQaApproved, isVersionSandboxApproved } from "@/lib/release-gate";

const PROTECTED_DEMO_SLUGS = new Set(["saas-mr-7afff725", "canvas-60fps-cfe840f5"]);

export const dynamic = "force-dynamic";

export async function GET(
  _req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  const detail = getProjectDetail(id);
  if (!detail) {
    return NextResponse.json({ error: "项目不存在" }, { status: 404 });
  }
  return NextResponse.json(detail);
}

export async function PATCH(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  try {
    const body = (await req.json()) as { activeVersion?: number; title?: string };
    if (body.activeVersion !== undefined) {
      if (
        typeof body.activeVersion !== "number" ||
        !Number.isInteger(body.activeVersion) ||
        body.activeVersion <= 0
      ) {
        return NextResponse.json({ error: "activeVersion 必须是正整数" }, { status: 400 });
      }
      const target = getVersion(id, body.activeVersion);
      if (!target) {
        return NextResponse.json({ error: `版本 v${body.activeVersion} 不存在` }, { status: 404 });
      }
      if (!isVersionQaApproved(target)) {
        return NextResponse.json(
          { error: `版本 v${body.activeVersion} 未通过最新版 6 项 QA 门禁，禁止设为线上发布版本` },
          { status: 400 }
        );
      }
      if (!isVersionSandboxApproved(target)) {
        return NextResponse.json(
          { error: `版本 v${body.activeVersion} 未通过最新版 9 项后端沙箱校验，禁止设为线上发布版本` },
          { status: 400 }
        );
      }
    }
    const updated = updateProjectMeta(id, {
      activeVersion: body.activeVersion,
      title: body.title?.trim() || undefined,
    });
    if (!updated) {
      return NextResponse.json({ error: "项目不存在" }, { status: 404 });
    }
    return NextResponse.json({ project: updated });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "更新失败" },
      { status: 400 }
    );
  }
}

export async function DELETE(
  _req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  const existing = getProjectById(id);
  if (!existing) {
    return NextResponse.json({ error: "项目不存在" }, { status: 404 });
  }
  if (PROTECTED_DEMO_SLUGS.has(existing.slug)) {
    return NextResponse.json(
      { error: "预置公共示范项目受只读删除保护，请新建项目体验完整增删流程" },
      { status: 403 }
    );
  }
  const ok = deleteProject(id);
  if (!ok) {
    return NextResponse.json({ error: "项目不存在" }, { status: 404 });
  }
  return NextResponse.json({ deleted: true });
}
