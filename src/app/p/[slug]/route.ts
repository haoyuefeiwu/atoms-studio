import { NextRequest } from "next/server";
import { getProjectBySlug, getVersion } from "@/lib/db";
import { injectSandboxBridge } from "@/lib/sandbox-bridge";

export const dynamic = "force-dynamic";

// 一键发布的独立可分享应用页面：/p/[slug]（支持 ?v=版本号 预览历史快照）
export async function GET(
  req: NextRequest,
  context: { params: Promise<{ slug: string }> }
) {
  const { slug } = await context.params;
  const project = getProjectBySlug(slug);
  if (!project || project.activeVersion <= 0) {
    return new Response(
      `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>应用未就绪 - Atoms Studio</title></head><body style="font-family:system-ui;background:#0b1120;color:#e2e8f0;display:grid;place-items:center;min-height:100vh;margin:0"><div style="text-align:center"><h2>应用不存在或尚未生成完成</h2><a href="/" style="color:#60a5fa">返回 Atoms Studio 工作台</a></div></body></html>`,
      { status: 404, headers: { "Content-Type": "text/html; charset=utf-8" } }
    );
  }

  const vParam = Number(req.nextUrl.searchParams.get("v") || 0);
  const targetVer = vParam > 0 ? vParam : project.activeVersion;
  const version = getVersion(project.id, targetVer) || getVersion(project.id, project.activeVersion);

  if (!version) {
    return new Response("Version not found", { status: 404 });
  }

  const finalHtml = injectSandboxBridge(version.htmlCode, project.slug);
  return new Response(finalHtml, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      // 独立分享页安全头
      "X-Content-Type-Options": "nosniff",
    },
  });
}
