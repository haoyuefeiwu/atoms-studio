// 沙箱运行桥接器（支持非同源透明代理 + 版本精确绑定 + 严格服务端一致性）：
// 1. 当页面在工作台非同源隔离 iframe（无 allow-same-origin）中运行时，AtomsDB & AtomsBackend 通过 postMessage RPC 经由宿主代理，生成脚本完全无法触碰宿主 DOM 或会话内存；
// 2. 当页面在独立分享路由 /p/:slug?v=N 打开时，直接请求服务端 API，且精确绑定 versionNum（绝不静默调用错误版本）；
// 3. 严格区分「服务端明确无该 key」与「离线」，写入失败显式报错而非静默吞异常。

export function buildSandboxBridgeScript(
  appSlug: string,
  versionNum: number,
  mode: "embedded" | "standalone"
): string {
  const safeSlug = JSON.stringify(appSlug);
  const safeVer = Number(versionNum || 1);
  const isEmbedded = mode === "embedded";

  return `<script>
(function() {
  var SLUG = ${safeSlug};
  var VERSION = ${safeVer};
  var EMBEDDED = ${isEmbedded ? "true" : "false"};
  var pendingRpc = {};
  var rpcSeq = 0;

  function notifyHostError(message, detail) {
    try {
      if (window.parent && window.parent !== window) {
        window.parent.postMessage({
          type: "ATOMS_PREVIEW_ERROR",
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

  if (EMBEDDED) {
    window.addEventListener("message", function(ev) {
      var data = ev.data;
      if (!data || data.type !== "ATOMS_RPC_RESPONSE" || !data.id) return;
      var entry = pendingRpc[data.id];
      if (!entry) return;
      delete pendingRpc[data.id];
      if (data.ok) entry.resolve(data.payload);
      else entry.reject(new Error(data.error || "Sandbox bridge RPC failed"));
    });
  }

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
      if (EMBEDDED) {
        var res = await callHostRpc("kv_get", { key: key });
        return res && res.found ? decodeTypedValue(res.value) : fallback;
      }
      var r = await fetch("/api/apps/" + encodeURIComponent(SLUG) + "/kv?key=" + encodeURIComponent(key), {
        cache: "no-store"
      });
      if (!r.ok) throw new Error("AtomsDB.get failed: HTTP " + r.status);
      var data = await r.json();
      if (data && data.found) return decodeTypedValue(data.value);
      return fallback;
    },
    async set(key, value) {
      var serialized = encodeTypedValue(value);
      if (EMBEDDED) {
        await callHostRpc("kv_set", { key: key, value: serialized });
        return true;
      }
      var r = await fetch("/api/apps/" + encodeURIComponent(SLUG) + "/kv", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key: key, value: serialized })
      });
      if (!r.ok) {
        var errBody = await r.json().catch(function() { return {}; });
        throw new Error(errBody.error || ("AtomsDB.set failed: HTTP " + r.status));
      }
      return true;
    },
    async remove(key) {
      if (EMBEDDED) {
        await callHostRpc("kv_remove", { key: key });
        return true;
      }
      var r = await fetch("/api/apps/" + encodeURIComponent(SLUG) + "/kv?key=" + encodeURIComponent(key), {
        method: "DELETE"
      });
      if (!r.ok) throw new Error("AtomsDB.remove failed: HTTP " + r.status);
      return true;
    }
  };

  window.AtomsBackend = {
    async invoke(action, payload) {
      if (EMBEDDED) {
        return await callHostRpc("sandbox_run", {
          action: action || "health",
          payload: payload || {},
          version: VERSION
        });
      }
      var r = await fetch("/api/apps/" + encodeURIComponent(SLUG) + "/sandbox/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: action || "health",
          payload: payload || {},
          version: VERSION
        })
      });
      var data = await r.json();
      if (!r.ok) throw new Error(data && data.error ? data.error : "Sandbox invoke failed");
      return data;
    }
  };
})();
</script>`;
}

export function injectSandboxBridge(
  html: string,
  appSlug: string,
  versionNum = 1,
  mode: "embedded" | "standalone" = "standalone"
): string {
  const bridge = buildSandboxBridgeScript(appSlug, versionNum, mode);
  if (/<head[\s>]/i.test(html)) {
    return html.replace(/<head([^>]*)>/i, `<head$1>\n${bridge}`);
  }
  return `${bridge}\n${html}`;
}
