import crypto from "node:crypto";
import { NextRequest } from "next/server";
import { getProjectBySlug, getVersion } from "@/lib/db";
import { injectSandboxBridge } from "@/lib/sandbox-bridge";

export const dynamic = "force-dynamic";

const NOT_FOUND_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>应用未就绪 - Atoms Studio</title></head><body style="font-family:system-ui;background:#0b1120;color:#e2e8f0;display:grid;place-items:center;min-height:100vh;margin:0"><div style="text-align:center"><h2>目标应用或指定版本不存在，或尚未通过发布门禁</h2><a href="/" style="color:#60a5fa">返回 Atoms Studio 工作台</a></div></body></html>`;

function escapeHtmlAttr(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

// 独立可分享应用路由：/p/[slug]
// - 强制校验发布门禁（未通过 QA 或后端沙箱的版本拒绝公开渲染）；
// - 使用受信任最小外壳 + 无 allow-same-origin 的 opaque-origin srcdoc iframe 承载生成代码，
//   彻底避免生成脚本在工作台同源执行或越权访问平台其他接口。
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

  // 发布门禁强校验：被拦截或未完成验证的版本绝不公开渲染
  const isApproved = Boolean(version.qaReport?.passed && version.sandboxReport?.passed);
  if (!isApproved) {
    return new Response(NOT_FOUND_HTML, {
      status: 403,
      headers: { "Content-Type": "text/html; charset=utf-8" },
    });
  }

  const rpcToken = crypto.randomBytes(16).toString("hex");
  const innerHtml = injectSandboxBridge(
    version.htmlCode,
    project.slug,
    version.versionNum,
    rpcToken
  );

  const safeTitle = escapeHtmlAttr(project.title || project.slug);
  const safeSrcDoc = escapeHtmlAttr(innerHtml);
  const safeSlugJson = JSON.stringify(project.slug);
  const safeVerNum = Number(version.versionNum);
  const safeTokenJson = JSON.stringify(rpcToken);

  const shellHtml = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${safeTitle} · Atoms Studio</title>
<style>html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:#070b14}iframe{position:fixed;inset:0;width:100%;height:100%;border:0}</style>
</head>
<body>
<iframe id="atoms-app" title="${safeTitle}" sandbox="allow-scripts allow-forms allow-modals allow-downloads" srcdoc="${safeSrcDoc}"></iframe>
<script>
(function(){
  var SLUG=${safeSlugJson};
  var VERSION=${safeVerNum};
  var TOKEN=${safeTokenJson};
  var frame=document.getElementById("atoms-app");
  window.addEventListener("message",async function(ev){
    if(!frame||ev.source!==frame.contentWindow)return;
    var d=ev.data;
    if(!d||d.type!=="ATOMS_RPC_REQUEST"||d.token!==TOKEN||d.slug!==SLUG||Number(d.version)!==VERSION||typeof d.id!=="string")return;
    function reply(ok,payload,error){
      try{frame.contentWindow.postMessage({type:"ATOMS_RPC_RESPONSE",token:TOKEN,id:d.id,ok:ok,payload:payload,error:error},"*");}catch(_){}
    }
    try{
      var s=encodeURIComponent(SLUG);
      var a=(d.args&&typeof d.args==="object")?d.args:{};
      if(d.method==="kv_get"){
        var r=await fetch("/api/apps/"+s+"/kv?key="+encodeURIComponent(String(a.key||"").trim()),{cache:"no-store"});
        var j=await r.json();
        return r.ok?reply(true,j):reply(false,undefined,j.error||("HTTP "+r.status));
      }
      if(d.method==="kv_set"){
        var r=await fetch("/api/apps/"+s+"/kv",{method:"PUT",headers:{"Content-Type":"application/json"},body:JSON.stringify({key:a.key,value:a.value})});
        var j=await r.json();
        return r.ok?reply(true,j):reply(false,undefined,j.error||("HTTP "+r.status));
      }
      if(d.method==="kv_remove"){
        var r=await fetch("/api/apps/"+s+"/kv?key="+encodeURIComponent(String(a.key||"").trim()),{method:"DELETE"});
        var j=await r.json();
        return r.ok?reply(true,j):reply(false,undefined,j.error||("HTTP "+r.status));
      }
      if(d.method==="sandbox_run"){
        var r=await fetch("/api/apps/"+s+"/sandbox/run",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({action:typeof a.action==="string"?a.action:"health",payload:(a.payload&&typeof a.payload==="object")?a.payload:{},version:VERSION})});
        var j=await r.json();
        return r.ok?reply(true,j):reply(false,undefined,j.error||("HTTP "+r.status));
      }
      reply(false,undefined,"Unsupported RPC method");
    }catch(err){
      reply(false,undefined,err&&err.message?err.message:"RPC failed");
    }
  });
})();
</script>
</body>
</html>`;

  return new Response(shellHtml, {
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
