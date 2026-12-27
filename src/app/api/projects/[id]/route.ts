import { NextRequest, NextResponse } from "next/server";
import { deleteProject, getProjectDetail, getVersion, updateProjectMeta } from "@/lib/db";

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
    if (typeof body.activeVersion === "number") {
      const target = getVersion(id, body.activeVersion);
      if (!target) {
        return NextResponse.json({ error: `版本 v${body.activeVersion} 不存在` }, { status: 404 });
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
  const ok = deleteProject(id);
  if (!ok) {
    return NextResponse.json({ error: "项目不存在" }, { status: 404 });
  }
  return NextResponse.json({ deleted: true });
}
