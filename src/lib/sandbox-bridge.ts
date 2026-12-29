import { VUE3_GLOBAL_PROD_SCRIPT } from "./vue3-runtime.ts";

// 沙箱运行桥接器（全链路非同源 opaque-origin + 一次性握手建立文档专属 MessageChannel + 按需零 CDN 内置 Vue 3 运行时）：
// 1. 脚本初始化时创建专属 MessageChannel，仅向 window.parent 发送一次携带随机 rpcToken 的握手并转移 port2；
// 2. 后续全部 RPC 请求与响应只走私有 MessagePort，不再通过 window.postMessage(..., "*") 广播；
// 3. 若 iframe 导航离开或重载，原文档所属 MessagePort 由浏览器自动断连，彻底杜绝异步响应串发至新文档；
// 4. 若应用使用 Vue 3（window.Vue / Vue.createApp），自动移除外部 CDN 标签并本地内联注入 Vue 3 生产运行时，零外网依赖。

export function htmlNeedsVue3(html: string): boolean {
  return /\bwindow\.Vue\b|\bVue\s*\.\s*createApp\b|\bcreateApp\s*\(|vue\.global|unpkg\.com\/vue|cdn\.jsdelivr\.net\/npm\/vue/i.test(
    html
  );
}

export function buildSandboxBridgeScript(
  appSlug: string,
  versionNum: number,
  rpcToken: string
): string {
  const safeSlug = JSON.stringify(appSlug);
  const safeVer = Number(versionNum || 1);
  const safeToken = JSON.stringify(rpcToken);

  return `<script>
(function() {
  var SLUG = ${safeSlug};
  var VERSION = ${safeVer};
  var RPC_TOKEN = ${safeToken};
  var pendingRpc = {};
  var rpcSeq = 0;

  var channel = new MessageChannel();
  var port = channel.port1;
  port.onmessage = function(ev) {
    var data = ev.data;
    if (!data || data.type !== "ATOMS_RPC_RESPONSE" || !data.id) return;
    var entry = pendingRpc[data.id];
    if (!entry) return;
    delete pendingRpc[data.id];
    if (data.ok) entry.resolve(data.payload);
    else entry.reject(new Error(data.error || "Sandbox bridge RPC failed"));
  };
  port.start();

  try {
    if (window.parent && window.parent !== window) {
      window.parent.postMessage({
        type: "ATOMS_RPC_HANDSHAKE",
        token: RPC_TOKEN,
        slug: SLUG,
        version: VERSION
      }, "*", [channel.port2]);
    }
  } catch (_) {}

  function notifyHostError(message, detail) {
    try {
      port.postMessage({
        type: "ATOMS_PREVIEW_ERROR",
        message: String(message || "Runtime error"),
        detail: String(detail || "")
      });
    } catch (_) {}
  }

  window.addEventListener("error", function(ev) {
    notifyHostError(ev.message || "Uncaught Error", (ev.filename || "") + ":" + (ev.lineno || ""));
  });

  window.addEventListener("unhandledrejection", function(ev) {
    var reason = ev && ev.reason ? (ev.reason.message || String(ev.reason)) : "Unhandled Promise Rejection";
    notifyHostError(reason, "Promise");
  });

  function callHostRpc(method, args) {
    return new Promise(function(resolve, reject) {
      var id = "rpc_" + (++rpcSeq) + "_" + Date.now();
      var timer = setTimeout(function() {
        delete pendingRpc[id];
        reject(new Error("Sandbox bridge RPC timeout"));
      }, 10000);
      pendingRpc[id] = {
        resolve: function(v) { clearTimeout(timer); resolve(v); },
        reject: function(e) { clearTimeout(timer); reject(e); }
      };
      port.postMessage({
        type: "ATOMS_RPC_REQUEST",
        id: id,
        method: method,
        args: args
      });
    });
  }

  function encodeTypedValue(value) {
    return JSON.stringify({ __atoms_v: 1, data: value });
  }

  function decodeTypedValue(raw) {
    if (typeof raw !== "string") return raw;
    try {
      var parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && parsed.__atoms_v === 1 && "data" in parsed) {
        return parsed.data;
      }
      return parsed;
    } catch (_) {
      return raw;
    }
  }

  window.AtomsDB = {
    async get(key, fallback) {
      var res = await callHostRpc("kv_get", { key: key });
      return res && res.found ? decodeTypedValue(res.value) : fallback;
    },
    async set(key, value) {
      var serialized = encodeTypedValue(value);
      await callHostRpc("kv_set", { key: key, value: serialized });
      return true;
    },
    async remove(key) {
      await callHostRpc("kv_remove", { key: key });
      return true;
    }
  };

  window.AtomsBackend = {
    async invoke(action, payload) {
      return await callHostRpc("sandbox_run", {
        action: action || "health",
        payload: payload || {},
        version: VERSION
      });
    }
  };
})();
</script>`;
}

export function injectSandboxBridge(
  html: string,
  appSlug: string,
  versionNum = 1,
  rpcToken = "atoms-rpc-default"
): string {
  const needsVue = htmlNeedsVue3(html);
  const cleanedHtml = needsVue
    ? html.replace(/<script\b[^>]*\bsrc=["'][^"']*vue[^"']*["'][^>]*>\s*<\/script>/gi, "")
    : html;
  const bridge = buildSandboxBridgeScript(appSlug, versionNum, rpcToken);
  const injected = needsVue
    ? `${bridge}\n<script>${VUE3_GLOBAL_PROD_SCRIPT}</script>`
    : bridge;

  if (/<head[\s>]/i.test(cleanedHtml)) {
    return cleanedHtml.replace(/<head([^>]*)>/i, `<head$1>\n${injected}`);
  }
  return `${injected}\n${cleanedHtml}`;
}
