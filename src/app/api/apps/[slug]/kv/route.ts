import { NextRequest, NextResponse } from "next/server";
import { deleteAppKV, getProjectBySlug, listAppKV, setAppKV } from "@/lib/db";

export const dynamic = "force-dynamic";

// 生成的 Web 应用专属跨设备服务端持久化接口（由 window.AtomsDB 自动调用）

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ slug: string }> }
) {
  const { slug } = await context.params;
  const project = getProjectBySlug(slug);
  if (!project) {
    return NextResponse.json({ error: "应用不存在" }, { status: 404 });
  }

  const all = listAppKV(project.id);
  const key = req.nextUrl.searchParams.get("key");
  if (key) {
    const found = Object.prototype.hasOwnProperty.call(all, key);
    return NextResponse.json({ found, key, value: found ? all[key] : undefined });
  }
  return NextResponse.json({ items: all });
}

export async function PUT(
  req: NextRequest,
  context: { params: Promise<{ slug: string }> }
) {
  const { slug } = await context.params;
  const project = getProjectBySlug(slug);
  if (!project) {
    return NextResponse.json({ error: "应用不存在" }, { status: 404 });
  }

  try {
    const body = (await req.json()) as { key?: string; value?: unknown };
    const key = (body.key || "").trim();
    if (!key) {
      return NextResponse.json({ error: "缺少 key" }, { status: 400 });
    }
    const serialized =
      typeof body.value === "string" ? body.value : JSON.stringify(body.value ?? null);
    setAppKV(project.id, key, serialized);
    return NextResponse.json({ ok: true, key });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "写入失败" },
      { status: 400 }
    );
  }
}

export async function DELETE(
  req: NextRequest,
  context: { params: Promise<{ slug: string }> }
) {
  const { slug } = await context.params;
  const project = getProjectBySlug(slug);
  if (!project) {
    return NextResponse.json({ error: "应用不存在" }, { status: 404 });
  }
  const key = (req.nextUrl.searchParams.get("key") || "").trim();
  if (!key) {
    return NextResponse.json({ error: "缺少 key" }, { status: 400 });
  }
  deleteAppKV(project.id, key);
  return NextResponse.json({ ok: true, deleted: key });
}
