// 沙箱运行桥接器（全链路非同源 opaque-origin + 一次性文档级 rpcToken 绑定）：
// 无论在工作台预览还是独立分享页 /p/:slug，生成的 HTML 均运行于无 allow-same-origin 的隔离 iframe 内，
// 仅通过携带随机 rpcToken 且校验 ev.source === window.parent 的受限 postMessage RPC 代理访问当前应用的 KV 与隔离后端。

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

  function notifyHostError(message, detail) {
    try {
      if (window.parent && window.parent !== window) {
        window.parent.postMessage({
          type: "ATOMS_PREVIEW_ERROR",
          token: RPC_TOKEN,
          slug: SLUG,
          version: VERSION,
          message: String(message || "Runtime error"),
          detail: String(detail || "")
        }, "*");
      }
    } catch (_) {}
  }

  window.addEventListener("error", function(ev) {
    notifyHostError(ev.message || "Uncaught Error", (ev.filename || "") + ":" + (ev.lineno || ""));
  });

  window.addEventListener("unhandledrejection", function(ev) {
    var reason = ev && ev.reason ? (ev.reason.message || String(ev.reason)) : "Unhandled Promise Rejection";
    notifyHostError(reason, "Promise");
  });

  // 严格校验回复来自父窗口且携带匹配的文档级 rpcToken
  window.addEventListener("message", function(ev) {
    if (ev.source !== window.parent) return;
    var data = ev.data;
    if (!data || data.type !== "ATOMS_RPC_RESPONSE" || data.token !== RPC_TOKEN || !data.id) return;
    var entry = pendingRpc[data.id];
    if (!entry) return;
    delete pendingRpc[data.id];
    if (data.ok) entry.resolve(data.payload);
    else entry.reject(new Error(data.error || "Sandbox bridge RPC failed"));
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
      window.parent.postMessage({
        type: "ATOMS_RPC_REQUEST",
        token: RPC_TOKEN,
        id: id,
        slug: SLUG,
        version: VERSION,
        method: method,
        args: args
      }, "*");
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
  const bridge = buildSandboxBridgeScript(appSlug, versionNum, rpcToken);
  if (/<head[\s>]/i.test(html)) {
    return html.replace(/<head([^>]*)>/i, `<head$1>\n${bridge}`);
  }
  return `${bridge}\n${html}`;
}
