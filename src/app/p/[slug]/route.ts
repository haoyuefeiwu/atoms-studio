import { NextRequest } from "next/server";
import { getProjectBySlug, getVersion } from "@/lib/db";
import { injectSandboxBridge } from "@/lib/sandbox-bridge";

export const dynamic = "force-dynamic";

const NOT_FOUND_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>应用未就绪 - Atoms Studio</title></head><body style="font-family:system-ui;background:#0b1120;color:#e2e8f0;display:grid;place-items:center;min-height:100vh;margin:0"><div style="text-align:center"><h2>目标应用或指定版本不存在</h2><a href="/" style="color:#60a5fa">返回 Atoms Studio 工作台</a></div></body></html>`;

// 独立可分享应用路由：/p/[slug]（严格绑定 ?v=N 版本号；禁止被同源 iframe 嵌套，防止跨上下文越权）
export async function GET(
  req: NextRequest,
  context: { params: Promise<{ slug: string }> }
) {
  const { slug } = await context.params;
  const project = getProjectBySlug(slug);
  if (!project) {
    return new Response(NOT_FOUND_HTML, {
      status: 404,
      headers: { "Content-Type": "text/html; charset=utf-8" },
    });
  }

  const vRaw = req.nextUrl.searchParams.get("v");
  let targetVer: number;
  if (vRaw !== null && vRaw.trim() !== "") {
    const parsed = Number(vRaw);
    if (!Number.isInteger(parsed) || parsed <= 0) {
      return new Response(NOT_FOUND_HTML, {
        status: 400,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }
    targetVer = parsed;
  } else {
    if (project.activeVersion <= 0) {
      return new Response(NOT_FOUND_HTML, {
        status: 404,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }
    targetVer = project.activeVersion;
  }

  const version = getVersion(project.id, targetVer);
  if (!version) {
    return new Response(NOT_FOUND_HTML, {
      status: 404,
      headers: { "Content-Type": "text/html; charset=utf-8" },
    });
  }

  const finalHtml = injectSandboxBridge(
    version.htmlCode,
    project.slug,
    version.versionNum,
    "standalone"
  );

  return new Response(finalHtml, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer",
      "Content-Security-Policy":
        "default-src 'self' data: blob:; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'",
    },
  });
}
