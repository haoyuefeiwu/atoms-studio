import { NextRequest, NextResponse } from "next/server";
import { createProject, listProjects } from "@/lib/db";

export const dynamic = "force-dynamic";

export async function GET() {
  const projects = listProjects(40);
  return NextResponse.json({ projects });
}

export async function POST(req: NextRequest) {
  try {
    const body = (await req.json()) as { prompt?: string; title?: string };
    const prompt = (body.prompt || "").trim();
    if (!prompt || prompt.length < 2) {
      return NextResponse.json({ error: "请输入产品需求描述（至少 2 个字符）" }, { status: 400 });
    }
    if (prompt.length > 4000) {
      return NextResponse.json({ error: "单次需求描述不能超过 4000 字符" }, { status: 400 });
    }
    const project = createProject(prompt, body.title?.trim());
    return NextResponse.json({ project }, { status: 201 });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "创建项目失败" },
      { status: 400 }
    );
  }
}
