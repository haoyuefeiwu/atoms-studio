// 沙箱运行桥接器：
// 1. 为生成的应用注入 window.AtomsDB（由服务端 SQLite app_kv 持久化支撑，并带 localStorage 缓存降级）；
// 2. 注入 window.onerror / unhandledrejection 监听器，实时向宿主工作室上报运行时报错以支持「一键 AI 修复」。

export function buildSandboxBridgeScript(appSlug: string): string {
  const safeSlug = JSON.stringify(appSlug);
  return `<script>
(function() {
  var SLUG = ${safeSlug};
  var LS_PREFIX = "atoms_app_" + SLUG + "_";

  function notifyHostError(message, detail) {
    try {
      if (window.parent && window.parent !== window) {
        window.parent.postMessage({
          type: "ATOMS_PREVIEW_ERROR",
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

  // 服务端持久化 + 本地降级同步桥
  window.AtomsDB = {
    async get(key, fallback) {
      try {
        var res = await fetch("/api/apps/" + encodeURIComponent(SLUG) + "/kv?key=" + encodeURIComponent(key), {
          cache: "no-store"
        });
        if (res.ok) {
          var data = await res.json();
          if (data && data.found && data.value !== undefined) {
            try { localStorage.setItem(LS_PREFIX + key, data.value); } catch (_) {}
            try { return JSON.parse(data.value); } catch (_) { return data.value; }
          }
        }
      } catch (_) {}
      try {
        var cached = localStorage.getItem(LS_PREFIX + key);
        if (cached !== null) {
          try { return JSON.parse(cached); } catch (_) { return cached; }
        }
      } catch (_) {}
      return fallback;
    },
    async set(key, value) {
      var serialized = typeof value === "string" ? value : JSON.stringify(value);
      try { localStorage.setItem(LS_PREFIX + key, serialized); } catch (_) {}
      try {
        await fetch("/api/apps/" + encodeURIComponent(SLUG) + "/kv", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ key: key, value: serialized })
        });
      } catch (_) {}
      return true;
    },
    async remove(key) {
      try { localStorage.removeItem(LS_PREFIX + key); } catch (_) {}
      try {
        await fetch("/api/apps/" + encodeURIComponent(SLUG) + "/kv?key=" + encodeURIComponent(key), {
          method: "DELETE"
        });
      } catch (_) {}
      return true;
    }
  };

  // 隔离后端沙箱调用桥（每个生成应用均可在 Node 24 OS 权限沙箱子进程中运行自己的 backend.mjs）
  window.AtomsBackend = {
    async invoke(action, payload) {
      var res = await fetch("/api/apps/" + encodeURIComponent(SLUG) + "/sandbox/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: action || "health", payload: payload || {} })
      });
      var data = await res.json();
      if (!res.ok) {
        throw new Error(data && data.error ? data.error : "Sandbox invoke failed");
      }
      return data;
    }
  };
})();
</script>`;
}

export function injectSandboxBridge(html: string, appSlug: string): string {
  const bridge = buildSandboxBridgeScript(appSlug);
  if (/<head[\s>]/i.test(html)) {
    return html.replace(/<head([^>]*)>/i, `<head$1>\n${bridge}`);
  }
  return `${bridge}\n${html}`;
}
