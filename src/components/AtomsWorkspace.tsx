"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowUp,
  Bot,
  Check,
  CheckCircle2,
  Code2,
  Copy,
  Download,
  ExternalLink,
  FolderKanban,
  GitCompare,
  History,
  Layers,
  Loader2,
  Monitor,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Settings,
  Share2,
  ShieldCheck,
  Smartphone,
  Sparkles,
  Terminal,
  Trash2,
  Wrench,
  X,
} from "lucide-react";
import { DiffViewer } from "./DiffViewer";
import { injectSandboxBridge } from "@/lib/sandbox-bridge";
import {
  STARTER_TEMPLATES,
  type AgentRole,
  type AgentTrace,
  type PRD,
  type Project,
  type ProjectDetail,
  type ProjectVersion,
  type QAReport,
  type SandboxExecutionTelemetry,
  type SandboxReport,
  type SSEEvent,
} from "@/lib/types";

type RightTab = "preview" | "code" | "sandbox" | "plan";

interface LiveAgentStep {
  role: AgentRole;
  name: string;
  status: "pending" | "running" | "done" | "error";
  label: string;
  durationMs?: number;
  inputTokens?: number;
  outputTokens?: number;
  costMicroUsd?: number;
}

interface SandboxRunOutput {
  ok: boolean;
  result: unknown;
  error?: string;
  telemetry: SandboxExecutionTelemetry;
}

const INITIAL_AGENTS: LiveAgentStep[] = [
  { role: "pm", name: "Emma · 产品经理", status: "pending", label: "等待需求输入" },
  { role: "architect", name: "Bob · 架构师", status: "pending", label: "等待 PRD" },
  { role: "engineer", name: "Alex · 全栈工程师", status: "pending", label: "等待技术方案" },
  { role: "qa", name: "Iris · QA 门禁官", status: "pending", label: "等待代码与沙箱校验" },
];

const QUICK_REFINEMENTS = [
  "新增一条示例数据并优化配色对比度与视觉层次",
  "增加一键调用隔离后端导出 CSV/JSON 数据功能，并添加清空重置按钮",
  "进一步优化手机端小屏排版和交互按钮手感",
];

function formatCost(microUsd: number): string {
  const usd = microUsd / 1_000_000;
  if (microUsd > 0 && usd < 0.0001) return "<$0.0001";
  return `$${usd.toFixed(4)}`;
}

// 零 dangerouslySetInnerHTML 的轻量安全 Markdown 渲染器（用于架构说明，杜绝裸露 ### / **）
function renderInlineMarkdown(text: string): React.ReactNode[] {
  const tokens = text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g);
  return tokens.map((tok, i) => {
    if (tok.startsWith("**") && tok.endsWith("**") && tok.length > 4) {
      return (
        <strong key={i} className="font-semibold text-slate-100">
          {tok.slice(2, -2)}
        </strong>
      );
    }
    if (tok.startsWith("`") && tok.endsWith("`") && tok.length > 2) {
      return (
        <code
          key={i}
          className="rounded bg-slate-800 px-1 py-0.5 font-mono text-[11px] text-cyan-300"
        >
          {tok.slice(1, -1)}
        </code>
      );
    }
    return <React.Fragment key={i}>{tok}</React.Fragment>;
  });
}

function SafeMarkdown({ content }: { content: string }) {
  const lines = content.split("\n");
  return (
    <div className="space-y-1.5 text-xs leading-relaxed text-slate-300">
      {lines.map((rawLine, idx) => {
        const line = rawLine.trimEnd();
        if (!line.trim()) return <div key={idx} className="h-1" />;
        const hMatch = line.match(/^#{1,4}\s+(.*)$/);
        if (hMatch) {
          return (
            <div key={idx} className="pt-1 text-xs font-semibold text-slate-100">
              {renderInlineMarkdown(hMatch[1])}
            </div>
          );
        }
        const ulMatch = line.match(/^[-*]\s+(.*)$/);
        if (ulMatch) {
          return (
            <div key={idx} className="flex items-start gap-2 pl-1">
              <span className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-cyan-400" />
              <span>{renderInlineMarkdown(ulMatch[1])}</span>
            </div>
          );
        }
        const olMatch = line.match(/^(\d+\.)\s+(.*)$/);
        if (olMatch) {
          return (
            <div key={idx} className="flex items-start gap-2 pl-1">
              <span className="font-mono text-[11px] text-indigo-300">{olMatch[1]}</span>
              <span>{renderInlineMarkdown(olMatch[2])}</span>
            </div>
          );
        }
        return <p key={idx}>{renderInlineMarkdown(line)}</p>;
      })}
    </div>
  );
}

export function AtomsWorkspace({ initialProjects }: { initialProjects: Project[] }) {
  const [projects, setProjects] = useState<Project[]>(initialProjects);
  const [detail, setDetail] = useState<ProjectDetail | null>(null);
  const [selectedVersionNum, setSelectedVersionNum] = useState<number>(0);

  // 提示词与模型配置（BYOK Key 严格仅存 React 内存，绝不落盘 sessionStorage/localStorage）
  const [launchpadPrompt, setLaunchpadPrompt] = useState("");
  const [followUpPrompt, setFollowUpPrompt] = useState("");
  const [model, setModel] = useState<string>("gemini-helium");
  const [byokKey, setByokKey] = useState<string>("");
  const [showSettings, setShowSettings] = useState(false);
  const [showHistoryDrawer, setShowHistoryDrawer] = useState(false);

  // 生成流式状态与 runId 防串台守卫
  const [isGenerating, setIsGenerating] = useState(false);
  const [liveAgents, setLiveAgents] = useState<LiveAgentStep[]>(INITIAL_AGENTS);
  const [streamingCode, setStreamingCode] = useState("");
  const [streamChars, setStreamChars] = useState(0);
  const [runError, setRunError] = useState<string | null>(null);
  const activeRunIdRef = useRef<number>(0);
  const sseAbortRef = useRef<AbortController | null>(null);
  const projectFetchSeqRef = useRef<number>(0);
  const activeRpcPortRef = useRef<MessagePort | null>(null);

  // 右侧工作台状态
  const [rightTab, setRightTab] = useState<RightTab>("preview");
  const [viewport, setViewport] = useState<"desktop" | "mobile">("desktop");
  const [reloadNonce, setReloadNonce] = useState(0);
  const [showDiff, setShowDiff] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [previewErrors, setPreviewErrors] = useState<Array<{ message: string; detail: string }>>(
    []
  );
  const [toast, setToast] = useState<string | null>(null);

  // 后端隔离沙箱实测面板状态（严格按 projectId:versionNum 隔离索引，防止切换版本串台）
  const [sandboxRunning, setSandboxRunning] = useState(false);
  const [sandboxAction, setSandboxAction] = useState<
    "health" | "echo_validate" | "export_summary_csv"
  >("health");
  const [sandboxRunByKey, setSandboxRunByKey] = useState<Record<string, SandboxRunOutput>>({});
  const [sandboxReportByKey, setSandboxReportByKey] = useState<Record<string, SandboxReport>>({});
  const [selectedFile, setSelectedFile] = useState<"backend.mjs" | "manifest.json" | "index.html">(
    "backend.mjs"
  );

  const chatEndRef = useRef<HTMLDivElement | null>(null);
  const previewIframeRef = useRef<HTMLIFrameElement | null>(null);

  const currentVersion: ProjectVersion | null = useMemo(() => {
    if (!detail || detail.versions.length === 0) return null;
    return (
      detail.versions.find((v) => v.versionNum === selectedVersionNum) || detail.versions[0] || null
    );
  }, [detail, selectedVersionNum]);

  const versionScopeKey = useMemo(() => {
    if (!detail || !currentVersion) return "";
    return `${detail.project.id}:${currentVersion.versionNum}`;
  }, [detail, currentVersion]);

  // 构造工作台非同源隔离 srcDoc 与一次性文档级 rpcToken（切回预览 tab 时重新签发，防止重建 iframe 后握手被拒）
  const { previewSrcDoc, previewRpcToken } = useMemo(() => {
    if (!detail || !currentVersion || rightTab !== "preview") {
      return { previewSrcDoc: "", previewRpcToken: "" };
    }
    const token =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `rpc_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    return {
      previewRpcToken: token,
      previewSrcDoc: injectSandboxBridge(
        currentVersion.htmlCode,
        detail.project.slug,
        currentVersion.versionNum,
        token
      ),
    };
  }, [detail, currentVersion, reloadNonce, rightTab]);

  const currentProjectIdRef = useRef<string | null>(null);
  useEffect(() => {
    currentProjectIdRef.current = detail?.project.id ?? null;
  }, [detail?.project.id]);

  // 主动清理早期版本可能残留在浏览器 sessionStorage 中的旧 BYOK Key
  useEffect(() => {
    try {
      sessionStorage.removeItem("atoms_byok_gemini_key");
    } catch {
      // 忽略无痕模式限制
    }
  }, []);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => setToast((cur) => (cur === msg ? null : cur)), 2800);
  }, []);

  // 非同源隔离 iframe 文档专属 MessageChannel 双向通信代理：
  // 1. 仅接受一次匹配 ev.source + slug + version + rpcToken 的握手并消费 token，建立私有 MessagePort；
  // 2. 所有 RPC 与错误上报只走私有 MessagePort，切换版本、重载或卸载时立即关闭旧端口，彻底杜绝跨文档响应串发。
  useEffect(() => {
    let handshakeConsumed = false;
    const expectedToken = previewRpcToken;
    const slug = detail?.project.slug;
    const verNum = currentVersion?.versionNum;

    if (activeRpcPortRef.current) {
      try {
        activeRpcPortRef.current.close();
      } catch {
        // 忽略重复关闭
      }
      activeRpcPortRef.current = null;
    }

    if (!expectedToken || !slug || !verNum || rightTab !== "preview") return;

    const onHandshake = (ev: MessageEvent) => {
      if (handshakeConsumed) return;
      const iframeWin = previewIframeRef.current?.contentWindow;
      if (!iframeWin || ev.source !== iframeWin) return;

      const data = ev.data;
      if (
        !data ||
        typeof data !== "object" ||
        data.type !== "ATOMS_RPC_HANDSHAKE" ||
        data.token !== expectedToken ||
        data.slug !== slug ||
        Number(data.version) !== verNum
      ) {
        return;
      }

      const port = ev.ports && ev.ports[0];
      if (!port) return;
      handshakeConsumed = true;
      activeRpcPortRef.current = port;

      port.onmessage = async (pe: MessageEvent) => {
        if (activeRpcPortRef.current !== port) return;
        const msg = pe.data;
        if (!msg || typeof msg !== "object") return;

        if (msg.type === "ATOMS_PREVIEW_ERROR") {
          setPreviewErrors((prev) => {
            const next = {
              message: String(msg.message || "Runtime Error"),
              detail: String(msg.detail || ""),
            };
            if (prev.some((e) => e.message === next.message)) return prev;
            return [...prev.slice(-4), next];
          });
          return;
        }

        if (msg.type === "ATOMS_RPC_REQUEST" && typeof msg.id === "string") {
          const reply = (ok: boolean, payload?: unknown, error?: string) => {
            if (activeRpcPortRef.current !== port) return;
            try {
              port.postMessage({ type: "ATOMS_RPC_RESPONSE", id: msg.id, ok, payload, error });
            } catch {
              // 忽略已断开端口
            }
          };

          try {
            const slugEncoded = encodeURIComponent(slug);
            const args = (msg.args && typeof msg.args === "object" ? msg.args : {}) as Record<
              string,
              unknown
            >;

            if (msg.method === "kv_get") {
              const key = String(args.key || "").trim();
              const r = await fetch(
                `/api/apps/${slugEncoded}/kv?key=${encodeURIComponent(key)}`,
                { cache: "no-store" }
              );
              const json = await r.json();
              if (!r.ok) return reply(false, undefined, json.error || `HTTP ${r.status}`);
              return reply(true, json);
            }

            if (msg.method === "kv_set") {
              const r = await fetch(`/api/apps/${slugEncoded}/kv`, {
                method: "PUT",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ key: args.key, value: args.value }),
              });
              const json = await r.json();
              if (!r.ok) return reply(false, undefined, json.error || `HTTP ${r.status}`);
              return reply(true, json);
            }

            if (msg.method === "kv_remove") {
              const key = String(args.key || "").trim();
              const r = await fetch(
                `/api/apps/${slugEncoded}/kv?key=${encodeURIComponent(key)}`,
                { method: "DELETE" }
              );
              const json = await r.json();
              if (!r.ok) return reply(false, undefined, json.error || `HTTP ${r.status}`);
              return reply(true, json);
            }

            if (msg.method === "sandbox_run") {
              const r = await fetch(`/api/apps/${slugEncoded}/sandbox/run`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  action: typeof args.action === "string" ? args.action : "health",
                  payload: args.payload && typeof args.payload === "object" ? args.payload : {},
                  version: verNum,
                }),
              });
              const json = await r.json();
              if (!r.ok) return reply(false, undefined, json.error || `HTTP ${r.status}`);
              return reply(true, json);
            }

            reply(false, undefined, "Unsupported sandbox RPC method");
          } catch (err) {
            reply(false, undefined, err instanceof Error ? err.message : "RPC proxy error");
          }
        }
      };

      port.start();
    };

    window.addEventListener("message", onHandshake);
    return () => {
      window.removeEventListener("message", onHandshake);
      if (activeRpcPortRef.current) {
        try {
          activeRpcPortRef.current.close();
        } catch {
          // 忽略关闭异常
        }
        activeRpcPortRef.current = null;
      }
    };
  }, [previewRpcToken, detail?.project.slug, currentVersion?.versionNum, rightTab]);

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [detail?.messages.length, isGenerating, liveAgents]);

  const refreshProjects = useCallback(async () => {
    const res = await fetch("/api/projects", { cache: "no-store" });
    if (res.ok) {
      const data = (await res.json()) as { projects: Project[] };
      setProjects(data.projects);
    }
  }, []);

  const loadProject = useCallback(
    async (projectId: string, opts?: { preserveRunError?: boolean; keepActiveStream?: boolean }) => {
      if (!opts?.keepActiveStream) {
        activeRunIdRef.current++;
        sseAbortRef.current?.abort();
        sseAbortRef.current = null;
        setIsGenerating(false);
      }
      const fetchSeq = ++projectFetchSeqRef.current;
      const res = await fetch(`/api/projects/${projectId}`, { cache: "no-store" });
      if (!res.ok || projectFetchSeqRef.current !== fetchSeq) return;
      const data = (await res.json()) as ProjectDetail;
      if (projectFetchSeqRef.current !== fetchSeq) return;
      setDetail(data);
      setSelectedVersionNum(data.project.activeVersion || data.versions[0]?.versionNum || 0);
      setPreviewErrors([]);
      setShowDiff(false);
      if (!opts?.preserveRunError) {
        setRunError(null);
      }
      setShowHistoryDrawer(false);
    },
    []
  );

  const previousVersion: ProjectVersion | null = useMemo(() => {
    if (!detail || !currentVersion) return null;
    return detail.versions.find((v) => v.versionNum === currentVersion.versionNum - 1) || null;
  }, [detail, currentVersion]);

  const currentVersionTraces: AgentTrace[] = useMemo(() => {
    if (!detail || !currentVersion) return [];
    return detail.traces.filter((t) => t.versionNum === currentVersion.versionNum);
  }, [detail, currentVersion]);

  // 触发多智能体 SSE 编排流（含 AbortController 立即中止 + runId 防串台 + 非正常 EOF 明确提示）
  const runGeneration = useCallback(
    async (projectId: string, promptText: string, baseVersion?: number) => {
      const runId = ++activeRunIdRef.current;
      sseAbortRef.current?.abort();
      const abortController = new AbortController();
      sseAbortRef.current = abortController;
      setIsGenerating(true);
      setRunError(null);
      setStreamingCode("");
      setStreamChars(0);
      setPreviewErrors([]);
      setLiveAgents(INITIAL_AGENTS);

      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (byokKey.trim()) {
        headers["x-gemini-api-key"] = byokKey.trim();
      }

      try {
        const res = await fetch(`/api/projects/${projectId}/generate`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: promptText, model, baseVersion }),
          signal: abortController.signal,
        });

        if (activeRunIdRef.current !== runId) return;

        if (!res.ok) {
          let errMsg = `请求失败 (HTTP ${res.status})`;
          try {
            const errJson = (await res.json()) as { error?: string };
            if (errJson.error) errMsg = errJson.error;
          } catch {
            // 忽略 JSON 解析异常
          }
          setRunError(errMsg);
          setIsGenerating(false);
          return;
        }

        const reader = res.body?.getReader();
        if (!reader) {
          setRunError("浏览器不支持流式响应");
          setIsGenerating(false);
          return;
        }

        const decoder = new TextDecoder();
        let buffer = "";
        let sawTerminalEvent = false;

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (activeRunIdRef.current !== runId) {
            await reader.cancel().catch(() => {});
            return;
          }
          buffer += decoder.decode(value, { stream: true });

          let sepIdx: number;
          while ((sepIdx = buffer.indexOf("\n\n")) !== -1) {
            const rawEvent = buffer.slice(0, sepIdx).trim();
            buffer = buffer.slice(sepIdx + 2);
            if (!rawEvent.startsWith("data:")) continue;

            const jsonStr = rawEvent.replace(/^data:\s*/, "");
            let evt: SSEEvent;
            try {
              evt = JSON.parse(jsonStr) as SSEEvent;
            } catch {
              continue;
            }

            if (evt.type === "agent_start") {
              setLiveAgents((prev) =>
                prev.map((a) =>
                  a.role === evt.role ? { ...a, status: "running", label: evt.label } : a
                )
              );
              if (evt.role === "engineer") {
                setRightTab("code");
              }
            } else if (evt.type === "code_delta") {
              setStreamingCode((prev) => prev + evt.chunk);
              setStreamChars(evt.totalChars);
            } else if (evt.type === "agent_done") {
              setLiveAgents((prev) =>
                prev.map((a) =>
                  a.role === evt.role
                    ? {
                        ...a,
                        status:
                          evt.role === "qa" &&
                          ((evt.qaReport && !evt.qaReport.passed) ||
                            (evt.sandboxReport && !evt.sandboxReport.passed))
                            ? "error"
                            : "done",
                        label: evt.summary,
                        durationMs: evt.durationMs,
                        inputTokens: evt.inputTokens,
                        outputTokens: evt.outputTokens,
                        costMicroUsd: evt.costMicroUsd,
                      }
                    : a
                )
              );
            } else if (evt.type === "run_complete") {
              sawTerminalEvent = true;
              if (activeRunIdRef.current !== runId) return;
              await loadProject(projectId, { keepActiveStream: true });
              await refreshProjects();
              if (activeRunIdRef.current !== runId) return;
              setSelectedVersionNum(evt.version.versionNum);
              setRightTab("preview");
              setReloadNonce((n) => n + 1);
              showToast(`v${evt.version.versionNum} 已通过发布门禁并持久化上线`);
            } else if (evt.type === "run_error") {
              sawTerminalEvent = true;
              if (activeRunIdRef.current !== runId) return;
              setRunError(evt.message);
              await loadProject(projectId, { preserveRunError: true, keepActiveStream: true });
              await refreshProjects();
            }
          }
        }

        if (!sawTerminalEvent && activeRunIdRef.current === runId) {
          setRunError("流式连接在完成前意外中断，请刷新项目查看服务端最新状态。");
          await loadProject(projectId, { preserveRunError: true, keepActiveStream: true });
        }
      } catch (err) {
        if (activeRunIdRef.current === runId && !abortController.signal.aborted) {
          setRunError(err instanceof Error ? err.message : "网络连接异常");
        }
      } finally {
        if (sseAbortRef.current === abortController) {
          sseAbortRef.current = null;
        }
        if (activeRunIdRef.current === runId) {
          setIsGenerating(false);
        }
      }
    },
    [byokKey, model, loadProject, refreshProjects, showToast]
  );

  const handleStartNewProject = async (promptOverride?: string) => {
    const prompt = (promptOverride ?? launchpadPrompt).trim();
    if (!prompt || isGenerating) return;

    setRunError(null);
    const res = await fetch("/api/projects", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt }),
    });
    if (!res.ok) {
      const err = (await res.json().catch(() => ({}))) as { error?: string };
      setRunError(err.error || "创建项目失败");
      return;
    }
    const { project } = (await res.json()) as { project: Project };
    setDetail({
      project,
      messages: [
        {
          id: 0,
          projectId: project.id,
          role: "user",
          agentName: "",
          content: prompt,
          createdAt: new Date().toISOString(),
        },
      ],
      versions: [],
      traces: [],
    });
    setLaunchpadPrompt("");
    await refreshProjects();
    await runGeneration(project.id, prompt);
  };

  const handleFollowUp = async (promptOverride?: string) => {
    if (!detail || isGenerating) return;
    const prompt = (promptOverride ?? followUpPrompt).trim();
    if (!prompt) return;

    setFollowUpPrompt("");
    setDetail((prev) =>
      prev
        ? {
            ...prev,
            messages: [
              ...prev.messages,
              {
                id: Date.now(),
                projectId: prev.project.id,
                role: "user",
                agentName: "",
                content: prompt,
                createdAt: new Date().toISOString(),
              },
            ],
          }
        : prev
    );
    await runGeneration(detail.project.id, prompt, currentVersion?.versionNum);
  };

  const handleAutoFixPreviewErrors = async () => {
    if (!detail || previewErrors.length === 0 || isGenerating) return;
    const errText = previewErrors.map((e) => `${e.message} (${e.detail})`).join("; ");
    const fixPrompt = `实时预览沙箱捕获到以下运行时报错，请定位原因并彻底修复，同时保持原有交互功能、window.AtomsDB 持久化与 window.AtomsBackend 联动不丢失：${errText}`;
    await handleFollowUp(fixPrompt);
  };

  const handleRollbackVersion = async (verNum: number) => {
    if (!detail) return;
    const res = await fetch(`/api/projects/${detail.project.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ activeVersion: verNum }),
    });
    if (res.ok) {
      await loadProject(detail.project.id);
      await refreshProjects();
      setSelectedVersionNum(verNum);
      setReloadNonce((n) => n + 1);
      showToast(`已将线上分享版本切换为 v${verNum}`);
    } else {
      const err = (await res.json().catch(() => ({}))) as { error?: string };
      showToast(err.error || "切换版本失败");
    }
  };

  const handleDeleteProject = async (projectId: string, e: React.MouseEvent) => {
    e.stopPropagation();
    // 若正在删除当前活动项目，立即中止其 SSE 流，绝不等到 DELETE 响应回来后误杀用户新切换的项目
    if (currentProjectIdRef.current === projectId) {
      activeRunIdRef.current++;
      sseAbortRef.current?.abort();
      sseAbortRef.current = null;
      projectFetchSeqRef.current++;
      setIsGenerating(false);
    }
    const res = await fetch(`/api/projects/${projectId}`, { method: "DELETE" });
    if (res.ok) {
      if (currentProjectIdRef.current === projectId) {
        setDetail(null);
      }
      await refreshProjects();
      showToast("已删除项目");
    }
  };

  const handleCopy = async (text: string, key: string, msg: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      showToast(msg);
      setTimeout(() => setCopiedKey((k) => (k === key ? null : k)), 2000);
    } catch {
      showToast("复制失败，请手动复制");
    }
  };

  const handleDownloadHtml = () => {
    if (!currentVersion || !detail) return;
    const blob = new Blob([currentVersion.htmlCode], { type: "text/html;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${detail.project.slug}-v${currentVersion.versionNum}.html`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleRunSandboxAction = async (
    actionOverride?: "health" | "echo_validate" | "export_summary_csv"
  ) => {
    if (!detail || !currentVersion || sandboxRunning) return;
    const action = actionOverride || sandboxAction;
    const scopeKey = `${detail.project.id}:${currentVersion.versionNum}`;
    setSandboxRunning(true);
    try {
      const res = await fetch(`/api/apps/${encodeURIComponent(detail.project.slug)}/sandbox/run`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action,
          version: currentVersion.versionNum,
          payload:
            action === "echo_validate"
              ? { note: `在线沙箱实时验证 @ ${new Date().toLocaleTimeString("zh-CN")}` }
              : {},
        }),
      });
      const data = (await res.json()) as SandboxRunOutput;
      setSandboxRunByKey((prev) => ({ ...prev, [scopeKey]: data }));
      showToast(
        data.ok
          ? `无网后端沙箱执行成功（PID ${data.telemetry?.pid ?? "-"} · ${data.telemetry?.durationMs ?? 0}ms）`
          : `沙箱返回异常：${data.error || "执行失败"}`
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : "沙箱请求失败");
    } finally {
      setSandboxRunning(false);
    }
  };

  const handleRunSandboxProbe = async () => {
    if (!detail || !currentVersion || sandboxRunning) return;
    const scopeKey = `${detail.project.id}:${currentVersion.versionNum}`;
    setSandboxRunning(true);
    try {
      const res = await fetch(
        `/api/apps/${encodeURIComponent(detail.project.slug)}/sandbox/probe?v=${currentVersion.versionNum}`,
        { method: "POST", cache: "no-store" }
      );
      const data = (await res.json()) as {
        report?: SandboxReport;
        error?: string;
      };
      if (res.ok && data.report) {
        setSandboxReportByKey((prev) => ({ ...prev, [scopeKey]: data.report! }));
        const blocked = data.report.securityProbes.filter((p) => p.blocked).length;
        showToast(
          `9 项安全攻防探针完成：功能${data.report.functionalProbe.passed ? "通过" : "失败"} · ${blocked}/${data.report.securityProbes.length} 项逃逸已拦截`
        );
      } else {
        showToast(data.error || "安全探针执行失败");
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : "安全探针请求失败");
    } finally {
      setSandboxRunning(false);
    }
  };

  const shareUrl = useMemo(() => {
    if (!detail || typeof window === "undefined") return "";
    return `${window.location.origin}/p/${detail.project.slug}`;
  }, [detail]);

  const currentSandboxRunOutput = versionScopeKey ? sandboxRunByKey[versionScopeKey] || null : null;
  const currentSandboxReport =
    (versionScopeKey ? sandboxReportByKey[versionScopeKey] : null) ||
    currentVersion?.sandboxReport ||
    null;

  return (
    <div className="flex h-screen flex-col overflow-hidden bg-[#070b14] text-slate-100">
      {/* 顶部全局导航栏 */}
      <header className="flex h-14 shrink-0 items-center justify-between border-b border-slate-800/80 bg-[#0b1020]/90 px-4 backdrop-blur">
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={() => {
              if (!isGenerating) {
                setDetail(null);
                setRunError(null);
              }
            }}
            className="flex items-center gap-2 rounded-lg px-2 py-1 text-left transition hover:bg-slate-800/70"
          >
            <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-gradient-to-br from-indigo-500 via-violet-500 to-cyan-400 shadow-sm shadow-indigo-500/30">
              <Sparkles className="h-4 w-4 text-white" />
            </div>
            <span className="text-sm font-semibold tracking-tight text-white">Atoms Studio</span>
            <span className="hidden rounded border border-indigo-500/30 bg-indigo-500/10 px-1.5 py-0.5 text-[10px] font-medium text-indigo-300 sm:inline-block">
              Multi-Agent + Isolated Sandbox
            </span>
          </button>

          <button
            type="button"
            onClick={() => setShowHistoryDrawer((v) => !v)}
            className="flex items-center gap-1.5 rounded-lg border border-slate-800 bg-slate-900/70 px-2.5 py-1.5 text-xs text-slate-300 transition hover:border-slate-700 hover:text-white"
          >
            <FolderKanban className="h-3.5 w-3.5 text-indigo-400" />
            <span>项目库 ({projects.length})</span>
          </button>

          {detail && (
            <button
              type="button"
              disabled={isGenerating}
              onClick={() => {
                setDetail(null);
                setRunError(null);
              }}
              className="hidden items-center gap-1 rounded-lg border border-slate-800 bg-slate-900/70 px-2.5 py-1.5 text-xs text-slate-300 transition hover:border-slate-700 hover:text-white disabled:opacity-40 sm:flex"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>新建想法</span>
            </button>
          )}
        </div>

        {/* 中间项目名与版本选择器 */}
        {detail && (
          <div className="hidden items-center gap-2 md:flex">
            <span className="max-w-[220px] truncate text-sm font-medium text-slate-200">
              {detail.project.title}
            </span>
            {detail.versions.length > 0 && (
              <div className="flex items-center gap-1.5">
                <select
                  aria-label="选择应用版本"
                  value={selectedVersionNum}
                  onChange={(e) => {
                    setSelectedVersionNum(Number(e.target.value));
                    setPreviewErrors([]);
                    setReloadNonce((n) => n + 1);
                  }}
                  className="rounded-md border border-slate-700/80 bg-slate-900 px-2 py-1 text-xs font-mono text-indigo-300 focus:border-indigo-500 focus:outline-none"
                >
                  {detail.versions.map((v) => (
                    <option key={v.versionNum} value={v.versionNum}>
                      v{v.versionNum}
                      {v.versionNum === detail.project.activeVersion
                        ? " (线上)"
                        : v.qaReport && !v.qaReport.passed
                        ? " (门禁拦截)"
                        : ""}
                    </option>
                  ))}
                </select>

                {selectedVersionNum > 0 &&
                  selectedVersionNum !== detail.project.activeVersion &&
                  (!currentVersion?.qaReport || currentVersion.qaReport.passed) &&
                  (!currentVersion?.sandboxReport || currentVersion.sandboxReport.passed) && (
                    <button
                      type="button"
                      onClick={() => handleRollbackVersion(selectedVersionNum)}
                      className="flex items-center gap-1 rounded-md border border-amber-500/40 bg-amber-500/10 px-2 py-1 text-xs text-amber-300 transition hover:bg-amber-500/20"
                    >
                      <RotateCcw className="h-3 w-3" />
                      <span>设为线上版本</span>
                    </button>
                  )}
              </div>
            )}
          </div>
        )}

        {/* 右侧分享与模型设置 */}
        <div className="flex items-center gap-2">
          {detail && detail.project.activeVersion > 0 && (
            <>
              <button
                type="button"
                onClick={() =>
                  handleCopy(shareUrl, "share", "独立试玩链接已复制！发给任何人打开数据都会持久同步")
                }
                className="flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white shadow-sm shadow-indigo-600/30 transition hover:bg-indigo-500"
              >
                {copiedKey === "share" ? (
                  <Check className="h-3.5 w-3.5" />
                ) : (
                  <Share2 className="h-3.5 w-3.5" />
                )}
                <span>分享链接</span>
              </button>
              <a
                href={`/p/${detail.project.slug}?v=${selectedVersionNum || detail.project.activeVersion}`}
                target="_blank"
                rel="noreferrer"
                className="hidden items-center gap-1 rounded-lg border border-slate-700/80 bg-slate-900 px-2.5 py-1.5 text-xs text-slate-300 transition hover:border-slate-600 hover:text-white sm:flex"
              >
                <ExternalLink className="h-3.5 w-3.5" />
                <span>独立打开</span>
              </a>
            </>
          )}

          <button
            type="button"
            onClick={() => setShowSettings(true)}
            className="flex items-center gap-1.5 rounded-lg border border-slate-800 bg-slate-900/80 px-2.5 py-1.5 text-xs text-slate-300 transition hover:border-slate-700 hover:text-white"
            title="模型与 API Key 设置"
          >
            <Settings className="h-3.5 w-3.5 text-slate-400" />
            <span className="hidden font-mono sm:inline">{model}</span>
          </button>
        </div>
      </header>

      {/* 历史项目抽屉 */}
      {showHistoryDrawer && (
        <div
          className="fixed inset-0 z-40 flex bg-black/50 backdrop-blur-xs"
          onClick={() => setShowHistoryDrawer(false)}
        >
          <div
            className="flex h-full w-80 flex-col border-r border-slate-800 bg-[#0c1222] shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-slate-800 px-4 py-3">
              <div className="flex items-center gap-2 text-sm font-semibold text-white">
                <History className="h-4 w-4 text-indigo-400" />
                <span>持久化项目库（SQLite）</span>
              </div>
              <button
                type="button"
                onClick={() => setShowHistoryDrawer(false)}
                className="rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="flex-1 space-y-2 overflow-y-auto p-3">
              {projects.length === 0 ? (
                <div className="rounded-lg border border-dashed border-slate-800 p-6 text-center text-xs text-slate-500">
                  暂无历史项目，输入你的第一个产品想法开始构建吧。
                </div>
              ) : (
                projects.map((p) => (
                  <div
                    key={p.id}
                    onClick={() => loadProject(p.id)}
                    className={`group flex cursor-pointer items-start justify-between rounded-xl border p-3 transition ${
                      detail?.project.id === p.id
                        ? "border-indigo-500/60 bg-indigo-500/10"
                        : "border-slate-800/80 bg-slate-900/50 hover:border-slate-700 hover:bg-slate-900"
                    }`}
                  >
                    <div className="min-w-0 flex-1 pr-2">
                      <div className="truncate text-xs font-medium text-slate-100">{p.title}</div>
                      <div className="mt-1 flex items-center gap-2 text-[11px] text-slate-400">
                        <span className="rounded bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] text-indigo-300">
                          v{p.activeVersion}
                        </span>
                        <span>
                          {new Date(p.updatedAt).toLocaleString("zh-CN", { hour12: false })}
                        </span>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={(e) => handleDeleteProject(p.id, e)}
                      className="rounded p-1 text-slate-500 opacity-0 transition hover:bg-rose-500/20 hover:text-rose-400 group-hover:opacity-100"
                      title="删除项目"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}

      {/* 主体：未选项目显示 Launchpad，已选项目显示双栏工作台 */}
      {!detail ? (
        <main className="flex flex-1 flex-col items-center justify-center overflow-y-auto px-4 py-10">
          <div className="w-full max-w-3xl space-y-8">
            <div className="space-y-3 text-center">
              <div className="inline-flex items-center gap-2 rounded-full border border-indigo-500/30 bg-indigo-500/10 px-3 py-1 text-xs text-indigo-300">
                <Bot className="h-3.5 w-3.5" />
                <span>Emma (PM) · Bob (Architect) · Alex (Full-Stack) · Iris (QA + Sandbox)</span>
              </div>
              <h1 className="bg-gradient-to-r from-white via-slate-100 to-indigo-300 bg-clip-text text-3xl font-bold tracking-tight text-transparent sm:text-5xl">
                把一个想法，变成可上线的应用
              </h1>
              <p className="mx-auto max-w-xl text-sm text-slate-400 sm:text-base">
                无需注册，输入需求即可观察 4 位 AI Agent 实时协同生成前后端多文件工程，经无外网后端隔离容器与 6 项逃逸攻防校验后上线，并自动接入{" "}
                <code className="rounded bg-slate-800 px-1.5 py-0.5 text-xs text-cyan-300">
                  AtomsDB
                </code>{" "}
                跨设备持久化与独立分享链接。
              </p>
            </div>

            {/* 中心需求输入框 */}
            <div className="rounded-2xl border border-slate-700/80 bg-[#0d1426] p-3 shadow-2xl shadow-indigo-950/30 focus-within:border-indigo-500/70">
              <textarea
                rows={4}
                value={launchpadPrompt}
                onChange={(e) => setLaunchpadPrompt(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                    e.preventDefault();
                    handleStartNewProject();
                  }
                }}
                placeholder="例如：帮我做一个带月度预算预警、分类环形图和 CSV 导出的个人财务记账工具..."
                className="w-full resize-none bg-transparent px-2 py-1.5 text-sm leading-relaxed text-slate-100 placeholder-slate-500 focus:outline-none"
              />
              <div className="mt-2 flex items-center justify-between border-t border-slate-800/80 pt-2.5">
                <div className="flex items-center gap-2 text-xs text-slate-500">
                  <span className="rounded bg-slate-900 px-2 py-1 font-mono text-[11px] text-slate-400">
                    {model}
                  </span>
                  <span className="hidden sm:inline">⌘ + Enter 立即生成</span>
                </div>
                <button
                  type="button"
                  disabled={!launchpadPrompt.trim() || isGenerating}
                  onClick={() => handleStartNewProject()}
                  className="flex items-center gap-1.5 rounded-xl bg-gradient-to-r from-indigo-600 to-violet-600 px-4 py-2 text-xs font-semibold text-white shadow-lg shadow-indigo-600/25 transition hover:from-indigo-500 hover:to-violet-500 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  {isGenerating ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Sparkles className="h-3.5 w-3.5" />
                  )}
                  <span>启动多智能体构建</span>
                </button>
              </div>
            </div>

            {runError && (
              <div className="flex items-center gap-2 rounded-xl border border-rose-500/40 bg-rose-500/10 px-4 py-3 text-xs text-rose-300">
                <AlertTriangle className="h-4 w-4 shrink-0" />
                <span>{runError}</span>
              </div>
            )}

            {/* 一键精选模板 */}
            <div className="space-y-3">
              <div className="flex items-center justify-between text-xs text-slate-400">
                <span className="font-medium text-slate-300">一键试玩精选模板（免写 Prompt）</span>
                <span>生成后均可多轮对话继续迭代</span>
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                {STARTER_TEMPLATES.map((tpl) => (
                  <button
                    key={tpl.id}
                    type="button"
                    onClick={() => handleStartNewProject(tpl.prompt)}
                    className="group rounded-xl border border-slate-800/90 bg-slate-900/50 p-4 text-left transition hover:border-indigo-500/50 hover:bg-slate-900"
                  >
                    <div className="flex items-center justify-between">
                      <span className="rounded-md bg-indigo-500/15 px-2 py-0.5 text-[11px] font-medium text-indigo-300">
                        {tpl.badge}
                      </span>
                      <ArrowUp className="h-3.5 w-3.5 rotate-45 text-slate-600 transition group-hover:text-indigo-400" />
                    </div>
                    <div className="mt-2 text-sm font-semibold text-slate-100">{tpl.title}</div>
                    <p className="mt-1 text-xs leading-relaxed text-slate-400">{tpl.description}</p>
                  </button>
                ))}
              </div>
            </div>

            {/* 最近生成的持久化项目快捷入口 */}
            {projects.length > 0 && (
              <div className="space-y-2.5 pt-2">
                <div className="text-xs font-medium text-slate-400">
                  最近构建的应用（刷新/跨设备持久保存）
                </div>
                <div className="flex flex-wrap gap-2">
                  {projects.slice(0, 6).map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => loadProject(p.id)}
                      className="flex items-center gap-2 rounded-lg border border-slate-800 bg-slate-900/70 px-3 py-1.5 text-xs text-slate-300 transition hover:border-indigo-500/40 hover:text-white"
                    >
                      <Layers className="h-3.5 w-3.5 text-indigo-400" />
                      <span className="max-w-[160px] truncate">{p.title}</span>
                      <span className="font-mono text-[10px] text-slate-500">
                        v{p.activeVersion}
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        </main>
      ) : (
        <main className="flex min-h-0 flex-1 flex-col lg:flex-row">
          {/* 左侧：多智能体协作时间线 + 多轮对话迭代 */}
          <section className="flex h-[46vh] w-full flex-col border-b border-slate-800/80 bg-[#0a0f1d] lg:h-full lg:w-[390px] lg:shrink-0 lg:border-r lg:border-b-0 xl:w-[430px]">
            {/* 实时 Multi-Agent 编排进度卡片 */}
            <div className="border-b border-slate-800/80 bg-[#0d1426]/80 p-3">
              <div className="mb-2 flex items-center justify-between text-xs">
                <span className="font-semibold text-slate-200">
                  {isGenerating ? "多智能体协同构建中..." : "多智能体流水线状态"}
                </span>
                {isGenerating ? (
                  <span className="flex items-center gap-1 font-mono text-[11px] text-indigo-300">
                    <Loader2 className="h-3 w-3 animate-spin" />
                    {streamChars > 0 ? `${streamChars.toLocaleString()} chars` : "编排中"}
                  </span>
                ) : currentVersion ? (
                  <span className="font-mono text-[11px] text-emerald-400">
                    v{currentVersion.versionNum} · {(currentVersion.durationMs / 1000).toFixed(1)}s ·{" "}
                    {formatCost(currentVersion.costMicroUsd)}
                  </span>
                ) : null}
              </div>

              <div className="space-y-1.5">
                {(isGenerating
                  ? liveAgents
                  : currentVersionTraces.length > 0
                  ? currentVersionTraces.map((t) => ({
                      role: t.agentRole,
                      name: t.agentName,
                      status: (t.status === "error" ? "error" : "done") as LiveAgentStep["status"],
                      label: t.summary,
                      durationMs: t.durationMs,
                      costMicroUsd: t.costMicroUsd,
                    }))
                  : INITIAL_AGENTS
                ).map((step) => (
                  <div
                    key={step.role}
                    className={`flex items-start gap-2 rounded-lg border px-2.5 py-1.5 text-xs transition ${
                      step.status === "running"
                        ? "border-indigo-500/60 bg-indigo-500/10"
                        : step.status === "done"
                        ? "border-slate-800/80 bg-slate-900/60"
                        : step.status === "error"
                        ? "border-rose-500/40 bg-rose-500/10"
                        : "border-slate-800/50 bg-slate-900/20 opacity-60"
                    }`}
                  >
                    <div className="mt-0.5 shrink-0">
                      {step.status === "running" ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin text-indigo-400" />
                      ) : step.status === "done" ? (
                        <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" />
                      ) : step.status === "error" ? (
                        <AlertTriangle className="h-3.5 w-3.5 text-rose-400" />
                      ) : (
                        <div className="h-3.5 w-3.5 rounded-full border border-slate-600" />
                      )}
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-medium text-slate-200">{step.name}</span>
                        {typeof step.durationMs === "number" && (
                          <span className="font-mono text-[10px] text-slate-400">
                            {(step.durationMs / 1000).toFixed(1)}s
                          </span>
                        )}
                      </div>
                      <p className="truncate text-[11px] text-slate-400" title={step.label}>
                        {step.label}
                      </p>
                    </div>
                  </div>
                ))}
              </div>
            </div>

            {/* 对话消息记录 */}
            <div className="flex-1 space-y-3 overflow-y-auto p-3">
              {detail.messages.map((m) => (
                <div
                  key={m.id}
                  className={`rounded-xl px-3 py-2.5 text-xs leading-relaxed ${
                    m.role === "user"
                      ? "ml-6 border border-indigo-500/30 bg-indigo-600/20 text-indigo-100"
                      : m.role === "system"
                      ? "border border-rose-500/30 bg-rose-500/10 text-rose-200"
                      : "mr-4 border border-slate-800 bg-slate-900/80 text-slate-200"
                  }`}
                >
                  <div className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                    {m.role === "user" ? "你的需求" : m.agentName || "Atoms Team"}
                  </div>
                  <div className="whitespace-pre-wrap">{m.content}</div>
                </div>
              ))}

              {runError && (
                <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 p-3 text-xs text-rose-300">
                  <div className="font-semibold">执行遇到异常 / 门禁拦截</div>
                  <div className="mt-1">{runError}</div>
                </div>
              )}

              {/* 沙箱运行时错误自动捕获 + 一键 AI 修复条 */}
              {previewErrors.length > 0 && !isGenerating && (
                <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-200">
                  <div className="flex items-center justify-between gap-2">
                    <span className="flex items-center gap-1.5 font-semibold">
                      <AlertTriangle className="h-3.5 w-3.5 text-amber-400" />
                      预览沙箱捕获到 {previewErrors.length} 条运行时错误
                    </span>
                    <button
                      type="button"
                      onClick={handleAutoFixPreviewErrors}
                      className="flex items-center gap-1 rounded-md bg-amber-500 px-2 py-1 text-[11px] font-semibold text-slate-950 transition hover:bg-amber-400"
                    >
                      <Wrench className="h-3 w-3" />
                      <span>一键 AI 自愈修复</span>
                    </button>
                  </div>
                  <div className="mt-1.5 font-mono text-[11px] text-amber-300/90">
                    {previewErrors[0].message}
                  </div>
                </div>
              )}

              <div ref={chatEndRef} />
            </div>

            {/* 底部多轮迭代输入区 */}
            <div className="border-t border-slate-800/80 bg-[#0c1222] p-3">
              {!isGenerating && detail.versions.length > 0 && (
                <div className="mb-2 flex gap-1.5 overflow-x-auto pb-1">
                  {QUICK_REFINEMENTS.map((chip) => (
                    <button
                      key={chip}
                      type="button"
                      onClick={() => handleFollowUp(chip)}
                      className="shrink-0 rounded-full border border-slate-800 bg-slate-900/90 px-2.5 py-1 text-[11px] text-slate-400 transition hover:border-indigo-500/50 hover:text-indigo-200"
                    >
                      + {chip.slice(0, 14)}…
                    </button>
                  ))}
                </div>
              )}
              <div className="flex items-end gap-2 rounded-xl border border-slate-700/80 bg-slate-950/70 p-2 focus-within:border-indigo-500">
                <textarea
                  rows={2}
                  disabled={isGenerating}
                  value={followUpPrompt}
                  onChange={(e) => setFollowUpPrompt(e.target.value)}
                  onKeyDown={(e) => {
                    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                      e.preventDefault();
                      handleFollowUp();
                    }
                  }}
                  placeholder="继续迭代修改（例如：增加导出 CSV 按钮、改成深色风格...）"
                  className="flex-1 resize-none bg-transparent px-1 text-xs leading-relaxed text-slate-100 placeholder-slate-500 focus:outline-none disabled:opacity-50"
                />
                <button
                  type="button"
                  disabled={!followUpPrompt.trim() || isGenerating}
                  onClick={() => handleFollowUp()}
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-indigo-600 text-white transition hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-40"
                  title="发送迭代需求 (⌘+Enter)"
                >
                  {isGenerating ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <ArrowUp className="h-4 w-4" />
                  )}
                </button>
              </div>
            </div>
          </section>

          {/* 右侧：非同源隔离预览 / 源码与 Diff / 后端隔离沙箱 / 方案与 QA 遥测 */}
          <section className="flex min-h-0 flex-1 flex-col bg-[#060911]">
            {/* 工作台标签栏 */}
            <div className="flex h-11 shrink-0 items-center justify-between border-b border-slate-800/80 bg-[#0b1020] px-3">
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => setRightTab("preview")}
                  className={`flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition ${
                    rightTab === "preview"
                      ? "bg-indigo-500/20 text-indigo-300"
                      : "text-slate-400 hover:bg-slate-800/70 hover:text-slate-200"
                  }`}
                >
                  <Monitor className="h-3.5 w-3.5" />
                  <span>实时预览</span>
                </button>
                <button
                  type="button"
                  onClick={() => setRightTab("code")}
                  className={`flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition ${
                    rightTab === "code"
                      ? "bg-indigo-500/20 text-indigo-300"
                      : "text-slate-400 hover:bg-slate-800/70 hover:text-slate-200"
                  }`}
                >
                  <Code2 className="h-3.5 w-3.5" />
                  <span>源码</span>
                </button>
                <button
                  type="button"
                  onClick={() => setRightTab("sandbox")}
                  className={`flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition ${
                    rightTab === "sandbox"
                      ? "bg-indigo-500/20 text-indigo-300"
                      : "text-slate-400 hover:bg-slate-800/70 hover:text-slate-200"
                  }`}
                >
                  <Terminal className="h-3.5 w-3.5" />
                  <span>后端沙箱</span>
                  <span className="rounded bg-emerald-500/20 px-1.5 py-0.5 font-mono text-[10px] text-emerald-300">
                    无网容器
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => setRightTab("plan")}
                  className={`flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition ${
                    rightTab === "plan"
                      ? "bg-indigo-500/20 text-indigo-300"
                      : "text-slate-400 hover:bg-slate-800/70 hover:text-slate-200"
                  }`}
                >
                  <ShieldCheck className="h-3.5 w-3.5" />
                  <span>方案 & QA 遥测</span>
                  {currentVersion?.qaReport && (
                    <span
                      className={`rounded px-1.5 py-0.5 font-mono text-[10px] ${
                        currentVersion.qaReport.passed
                          ? "bg-emerald-500/20 text-emerald-300"
                          : "bg-amber-500/20 text-amber-300"
                      }`}
                    >
                      {currentVersion.qaReport.score}
                    </span>
                  )}
                </button>
              </div>

              {/* 工具栏动作 */}
              <div className="flex items-center gap-1.5">
                {rightTab === "preview" && currentVersion && (
                  <>
                    <div className="flex rounded-lg border border-slate-800 bg-slate-900 p-0.5">
                      <button
                        type="button"
                        onClick={() => setViewport("desktop")}
                        className={`rounded-md p-1 transition ${
                          viewport === "desktop"
                            ? "bg-slate-700 text-white"
                            : "text-slate-400 hover:text-white"
                        }`}
                        title="桌面视口"
                      >
                        <Monitor className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => setViewport("mobile")}
                        className={`rounded-md p-1 transition ${
                          viewport === "mobile"
                            ? "bg-slate-700 text-white"
                            : "text-slate-400 hover:text-white"
                        }`}
                        title="手机视口 (390px)"
                      >
                        <Smartphone className="h-3.5 w-3.5" />
                      </button>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        setPreviewErrors([]);
                        setReloadNonce((n) => n + 1);
                      }}
                      className="rounded-lg border border-slate-800 bg-slate-900 p-1.5 text-slate-400 transition hover:text-white"
                      title="重新加载非同源沙箱预览"
                    >
                      <RefreshCw className="h-3.5 w-3.5" />
                    </button>
                  </>
                )}

                {rightTab === "code" && currentVersion && (
                  <>
                    {previousVersion && (
                      <button
                        type="button"
                        onClick={() => setShowDiff((v) => !v)}
                        className={`flex items-center gap-1 rounded-lg border px-2.5 py-1 text-xs transition ${
                          showDiff
                            ? "border-indigo-500/60 bg-indigo-500/20 text-indigo-200"
                            : "border-slate-800 bg-slate-900 text-slate-300 hover:text-white"
                        }`}
                      >
                        <GitCompare className="h-3.5 w-3.5" />
                        <span>
                          {showDiff
                            ? "退出对比"
                            : `对比 v${previousVersion.versionNum}→v${currentVersion.versionNum}`}
                        </span>
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() =>
                        handleCopy(currentVersion.htmlCode, "code", "完整 HTML 源码已复制")
                      }
                      className="flex items-center gap-1 rounded-lg border border-slate-800 bg-slate-900 px-2.5 py-1 text-xs text-slate-300 transition hover:text-white"
                    >
                      {copiedKey === "code" ? (
                        <Check className="h-3.5 w-3.5 text-emerald-400" />
                      ) : (
                        <Copy className="h-3.5 w-3.5" />
                      )}
                      <span>复制</span>
                    </button>
                    <button
                      type="button"
                      onClick={handleDownloadHtml}
                      className="flex items-center gap-1 rounded-lg border border-slate-800 bg-slate-900 px-2.5 py-1 text-xs text-slate-300 transition hover:text-white"
                    >
                      <Download className="h-3.5 w-3.5" />
                      <span>导出 HTML</span>
                    </button>
                  </>
                )}
              </div>
            </div>

            {/* 工作台主视图区 */}
            <div className="relative min-h-0 flex-1 overflow-hidden">
              {rightTab === "preview" && (
                <div className="flex h-full w-full items-center justify-center bg-[#060911] p-2">
                  {currentVersion ? (
                    <div
                      className={`h-full overflow-hidden rounded-xl border border-slate-800 bg-white shadow-2xl transition-all ${
                        viewport === "mobile" ? "w-[390px] max-w-full" : "w-full"
                      }`}
                    >
                      {/* 关键安全修复：移除 allow-same-origin，预览页运行在完全独立的 opaque null 源，仅通过受限 postMessage RPC 访问自身应用 KV 与后端沙箱 */}
                      <iframe
                        ref={previewIframeRef}
                        key={`${versionScopeKey}:${reloadNonce}:${previewRpcToken}`}
                        srcDoc={previewSrcDoc}
                        title={detail.project.title}
                        sandbox="allow-scripts allow-forms allow-modals allow-downloads"
                        className="h-full w-full border-0"
                      />
                    </div>
                  ) : (
                    <div className="flex flex-col items-center gap-3 text-center text-slate-400">
                      <Loader2 className="h-8 w-8 animate-spin text-indigo-400" />
                      <div className="text-sm font-medium text-slate-200">
                        AI Agent 团队正在实时构建你的应用...
                      </div>
                      <p className="max-w-sm text-xs text-slate-500">
                        可在上方切换至「源码」标签实时观看 Alex 流式编写代码。
                      </p>
                    </div>
                  )}
                </div>
              )}

              {rightTab === "code" && (
                <div className="h-full overflow-hidden">
                  {showDiff && previousVersion && currentVersion ? (
                    <DiffViewer
                      oldLabel={`v${previousVersion.versionNum}`}
                      newLabel={`v${currentVersion.versionNum}`}
                      oldCode={previousVersion.htmlCode}
                      newCode={currentVersion.htmlCode}
                    />
                  ) : (
                    <pre className="h-full overflow-auto bg-[#080c17] p-4 font-mono text-xs leading-5 text-slate-200">
                      <code>
                        {isGenerating && streamingCode
                          ? streamingCode
                          : currentVersion?.htmlCode || "// 等待 Alex 开始编写代码..."}
                      </code>
                    </pre>
                  )}
                </div>
              )}

              {rightTab === "sandbox" && currentVersion && detail && (
                <div className="h-full space-y-4 overflow-y-auto p-5">
                  {/* 顶部实时执行与安全攻防工具栏 */}
                  <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/5 p-4">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div>
                        <div className="flex items-center gap-2 text-xs font-semibold text-emerald-300">
                          <Terminal className="h-4 w-4" />
                          <span>独立无网 Docker Sidecar + Node 24 权限监牢后端沙箱</span>
                        </div>
                        <p className="mt-1 text-[11px] text-slate-400">
                          每次执行在独立断网容器（<code className="text-cyan-300">internal: true</code> / <code className="text-cyan-300">read_only</code> / 无 SQLite 卷 / 无宿主密钥 / 256MB·0.5CPU·64PIDs cgroup 限额）内为 <code className="text-cyan-300">backend.mjs</code> 派生一次性 <code className="text-cyan-300">--permission</code> 子进程 + 模块阻断钩子，执行完即销毁临时目录。
                        </p>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <select
                          aria-label="选择后端沙箱函数动作"
                          value={sandboxAction}
                          onChange={(e) =>
                            setSandboxAction(
                              e.target.value as "health" | "echo_validate" | "export_summary_csv"
                            )
                          }
                          className="rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 font-mono text-xs text-slate-200"
                        >
                          <option value="health">action: health</option>
                          <option value="echo_validate">action: echo_validate (写持久化)</option>
                          <option value="export_summary_csv">action: export_summary_csv</option>
                        </select>
                        <button
                          type="button"
                          disabled={sandboxRunning}
                          onClick={() => handleRunSandboxAction()}
                          className="flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-emerald-500 disabled:opacity-40"
                        >
                          {sandboxRunning ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <Play className="h-3.5 w-3.5" />
                          )}
                          <span>执行隔离后端函数</span>
                        </button>
                        <button
                          type="button"
                          disabled={sandboxRunning}
                          onClick={handleRunSandboxProbe}
                          className="flex items-center gap-1.5 rounded-lg border border-indigo-500/50 bg-indigo-500/15 px-3 py-1.5 text-xs font-medium text-indigo-200 transition hover:bg-indigo-500/25 disabled:opacity-40"
                        >
                          <ShieldCheck className="h-3.5 w-3.5" />
                          <span>9 项安全逃逸攻防自测</span>
                        </button>
                      </div>
                    </div>
                  </div>

                  {/* 实时函数执行结果回显 */}
                  {currentSandboxRunOutput && (
                    <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
                      <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs">
                        <span className="font-semibold text-cyan-300">
                          v{currentVersion.versionNum} 隔离进程实跑遥测
                        </span>
                        <div className="flex flex-wrap gap-2 font-mono text-[11px]">
                          <span className="rounded bg-slate-800 px-2 py-0.5 text-emerald-300">
                            PID: {currentSandboxRunOutput.telemetry?.pid ?? "-"}
                          </span>
                          <span className="rounded bg-slate-800 px-2 py-0.5 text-slate-300">
                            耗时: {currentSandboxRunOutput.telemetry?.durationMs ?? 0}ms
                          </span>
                          <span className="rounded bg-slate-800 px-2 py-0.5 text-indigo-300">
                            ENV 键数: {currentSandboxRunOutput.telemetry?.envKeysCount ?? 3}（零宿主密钥）
                          </span>
                          <span className="rounded bg-slate-800 px-2 py-0.5 text-amber-300">
                            模式: {currentSandboxRunOutput.telemetry?.isolationMode}
                          </span>
                        </div>
                      </div>
                      <pre className="max-h-56 overflow-auto rounded-lg bg-[#070b14] p-3 font-mono text-[11px] text-slate-200">
                        {JSON.stringify(
                          currentSandboxRunOutput.ok
                            ? currentSandboxRunOutput.result
                            : { error: currentSandboxRunOutput.error },
                          null,
                          2
                        )}
                      </pre>
                    </div>
                  )}

                  {/* 安全逃逸拦截与功能探针报告 */}
                  {currentSandboxReport ? (
                    (() => {
                      const rep = currentSandboxReport;
                      const blockedCount = rep.securityProbes.filter((p) => p.blocked).length;
                      return (
                        <div className="space-y-3 rounded-xl border border-slate-800 bg-slate-900/60 p-4">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <h3 className="text-xs font-semibold uppercase tracking-wider text-emerald-300">
                              后端沙箱实跑与安全逃逸攻防报告（{blockedCount}/{rep.securityProbes.length} 项逃逸已拦截）
                            </h3>
                            <span className="font-mono text-[11px] text-slate-400">
                              {rep.isolationMode} · PID {rep.functionalProbe.pid} · {rep.functionalProbe.durationMs}ms
                            </span>
                          </div>
                          <div className="grid gap-2 sm:grid-cols-2">
                            {rep.securityProbes.map((p) => (
                              <div
                                key={p.id}
                                className="flex items-start gap-2 rounded-lg border border-slate-800 bg-slate-950/60 px-3 py-2 text-xs"
                              >
                                {p.blocked ? (
                                  <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-400" />
                                ) : (
                                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" />
                                )}
                                <div className="min-w-0">
                                  <div className="font-medium text-slate-200">{p.label}</div>
                                  <div
                                    className="truncate font-mono text-[11px] text-slate-400"
                                    title={p.evidence}
                                  >
                                    {p.evidence}
                                  </div>
                                </div>
                              </div>
                            ))}
                          </div>
                        </div>
                      );
                    })()
                  ) : (
                    <div className="flex items-center justify-between rounded-xl border border-dashed border-slate-800 bg-slate-900/40 p-4 text-xs text-slate-400">
                      <span>该版本尚未记录实时攻防探针报告，点击右侧按钮立即在隔离容器中实测（使用合成状态，不读取用户数据）。</span>
                      <button
                        type="button"
                        disabled={sandboxRunning}
                        onClick={handleRunSandboxProbe}
                        className="shrink-0 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-500 disabled:opacity-40"
                      >
                        立即运行 9 项探针
                      </button>
                    </div>
                  )}

                  {/* 多文件工程目录浏览器 */}
                  <div className="overflow-hidden rounded-xl border border-slate-800 bg-slate-900/60">
                    <div className="flex items-center justify-between border-b border-slate-800 bg-slate-900 px-3 py-2">
                      <div className="flex items-center gap-1.5 text-xs">
                        {(["backend.mjs", "manifest.json", "index.html"] as const).map((fname) => (
                          <button
                            key={fname}
                            type="button"
                            onClick={() => setSelectedFile(fname)}
                            className={`rounded-md px-2.5 py-1 font-mono text-[11px] transition ${
                              selectedFile === fname
                                ? "bg-indigo-500/25 text-indigo-200"
                                : "text-slate-400 hover:bg-slate-800 hover:text-slate-200"
                            }`}
                          >
                            {fname}
                          </button>
                        ))}
                      </div>
                      <span className="font-mono text-[10px] text-slate-500">
                        /sandboxes/{detail.project.slug}/v{currentVersion.versionNum}/
                      </span>
                    </div>
                    <pre className="max-h-72 overflow-auto bg-[#070b14] p-4 font-mono text-[11px] leading-5 text-slate-200">
                      <code>
                        {selectedFile === "backend.mjs"
                          ? currentVersion.backendCode ||
                            "// 该存量版本使用平台内置标准隔离后端模块（点击上方「执行隔离后端函数」可直接实测）"
                          : selectedFile === "manifest.json"
                          ? JSON.stringify(
                              {
                                slug: detail.project.slug,
                                version: currentVersion.versionNum,
                                entrypoint: { frontend: "index.html", backend: "backend.mjs" },
                                sandbox: {
                                  isolationMode:
                                    currentSandboxReport?.isolationMode ||
                                    "docker-internal-net-sidecar+node24-permission-jail",
                                  v8OldSpaceLimitMB: 64,
                                  containerCgroupMemoryMB: 256,
                                  timeoutMs: 3000,
                                  fsWriteBlocked: true,
                                  childProcessBlocked: true,
                                  networkIsolated: true,
                                  hostEnvStripped: true,
                                },
                              },
                              null,
                              2
                            )
                          : currentVersion.htmlCode}
                      </code>
                    </pre>
                  </div>
                </div>
              )}

              {rightTab === "plan" && (
                <div className="h-full space-y-5 overflow-y-auto p-5">
                  {currentVersion?.prd ? (
                    <PrdCard prd={currentVersion.prd} />
                  ) : (
                    <div className="rounded-xl border border-slate-800 bg-slate-900/40 p-4 text-xs text-slate-400">
                      暂无 PRD 数据（正在生成或尚未完成第一版）。
                    </div>
                  )}

                  {currentVersion?.architectureMd && (
                    <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-4">
                      <h3 className="mb-2 text-xs font-semibold uppercase tracking-wider text-cyan-300">
                        Bob · 系统架构与 AtomsDB / AtomsBackend 契约设计
                      </h3>
                      <SafeMarkdown content={currentVersion.architectureMd} />
                    </div>
                  )}

                  {currentVersion?.qaReport && <QaCard report={currentVersion.qaReport} />}

                  {currentVersionTraces.length > 0 && (
                    <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-4">
                      <h3 className="mb-3 text-xs font-semibold uppercase tracking-wider text-indigo-300">
                        Agent 执行轨迹与 Micro-USD 成本遥测（v{currentVersion?.versionNum}）
                      </h3>
                      <div className="overflow-x-auto">
                        <table className="w-full text-left text-xs">
                          <thead className="border-b border-slate-800 text-[11px] text-slate-400">
                            <tr>
                              <th className="py-1.5 pr-3">Agent</th>
                              <th className="py-1.5 pr-3">耗时</th>
                              <th className="py-1.5 pr-3">Input / Output Tokens</th>
                              <th className="py-1.5">成本 (USD)</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-800/60 font-mono text-[11px]">
                            {currentVersionTraces.map((t) => (
                              <tr key={t.id}>
                                <td className="py-2 pr-3 font-sans text-slate-200">{t.agentName}</td>
                                <td className="py-2 pr-3 text-slate-300">
                                  {(t.durationMs / 1000).toFixed(2)}s
                                </td>
                                <td className="py-2 pr-3 text-slate-400">
                                  {t.inputTokens.toLocaleString()} / {t.outputTokens.toLocaleString()}
                                </td>
                                <td className="py-2 text-emerald-300">
                                  {formatCost(t.costMicroUsd)}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          </section>
        </main>
      )}

      {/* 设置弹窗：切换 Gemini 模型 & 可选 BYOK Key */}
      {showSettings && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-xs"
          onClick={() => setShowSettings(false)}
        >
          <div
            className="w-full max-w-md rounded-2xl border border-slate-800 bg-[#0d1426] p-5 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold text-white">模型与 API 守门设置</h2>
              <button
                type="button"
                onClick={() => setShowSettings(false)}
                className="rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="mt-4 space-y-4 text-xs">
              <div>
                <label className="mb-1.5 block font-medium text-slate-300">
                  Gemini 驱动模型（Interactions API）
                </label>
                <select
                  value={model}
                  onChange={(e) => setModel(e.target.value)}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
                >
                  <option value="gemini-helium">gemini-helium（推荐：快且高性价比）</option>
                  <option value="gemini-4-neon">gemini-4-neon（前沿强推理）</option>
                  <option value="gemini-3.5-flash-lite">gemini-3.5-flash-lite（极速轻量）</option>
                </select>
              </div>
              <div>
                <label className="mb-1.5 block font-medium text-slate-300">
                  自定义 Gemini API Key（可选 BYOK，留空则使用服务端免费试用额度）
                </label>
                <input
                  type="password"
                  value={byokKey}
                  onChange={(e) => setByokKey(e.target.value)}
                  placeholder="AIza...（仅存于当前标签页内存，不写本地存储/数据库）"
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-slate-100 placeholder-slate-600 focus:border-indigo-500 focus:outline-none"
                />
                <p className="mt-1.5 text-[11px] text-slate-500">
                  服务端内置 Key 已启用可信 IP 限流与 SQLite 预扣日预算熔断保护；自有 Key 仅驻留当前页面内存，刷新即清空。
                </p>
              </div>
              <div className="flex justify-end pt-2">
                <button
                  type="button"
                  onClick={() => {
                    setShowSettings(false);
                    showToast(`已切换模型为 ${model}`);
                  }}
                  className="rounded-lg bg-indigo-600 px-4 py-2 font-medium text-white hover:bg-indigo-500"
                >
                  保存设置
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 全局 Toast 提示 */}
      {toast && (
        <div className="fixed bottom-5 right-5 z-50 flex items-center gap-2 rounded-xl border border-indigo-500/40 bg-[#0f172a] px-4 py-2.5 text-xs font-medium text-indigo-100 shadow-xl">
          <CheckCircle2 className="h-4 w-4 text-emerald-400" />
          <span>{toast}</span>
        </div>
      )}
    </div>
  );
}

function PrdCard({ prd }: { prd: PRD }) {
  return (
    <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-4">
      <div className="flex items-start justify-between gap-2">
        <div>
          <h3 className="text-xs font-semibold uppercase tracking-wider text-indigo-300">
            Emma · 产品规格说明（PRD）
          </h3>
          <div className="mt-1 text-base font-bold text-white">{prd.appName}</div>
          <p className="text-xs text-slate-400">{prd.tagline}</p>
        </div>
        <span className="rounded-md border border-slate-700 bg-slate-800/80 px-2 py-1 text-[11px] text-slate-300">
          {prd.targetUsers}
        </span>
      </div>
      <div className="mt-3 grid gap-3 sm:grid-cols-2">
        <div>
          <div className="mb-1 text-[11px] font-medium text-slate-400">核心交互功能</div>
          <ul className="list-disc space-y-1 pl-4 text-xs text-slate-200">
            {prd.coreFeatures.map((f, i) => (
              <li key={i}>{f}</li>
            ))}
          </ul>
        </div>
        <div className="space-y-2">
          <div>
            <div className="mb-1 text-[11px] font-medium text-slate-400">视觉风格</div>
            <div className="text-xs text-slate-300">{prd.uiStyle}</div>
          </div>
          <div>
            <div className="mb-1 text-[11px] font-medium text-slate-400">持久化键名（AtomsDB）</div>
            <div className="flex flex-wrap gap-1.5">
              {prd.persistenceKeys.map((k, i) => (
                <code
                  key={i}
                  className="rounded bg-slate-800 px-1.5 py-0.5 font-mono text-[11px] text-cyan-300"
                >
                  {k}
                </code>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

function QaCard({ report }: { report: QAReport }) {
  return (
    <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-4">
      <div className="mb-3 flex items-center justify-between">
        <h3 className="text-xs font-semibold uppercase tracking-wider text-emerald-300">
          Iris · 确定性 QA 硬发布门禁报告（vm.Script + AtomsDB/Backend 联动）
        </h3>
        <span
          className={`rounded-full px-2.5 py-0.5 font-mono text-xs font-semibold ${
            report.passed
              ? "bg-emerald-500/20 text-emerald-300"
              : "bg-rose-500/20 text-rose-300"
          }`}
        >
          {report.score} / 100{report.repaired ? " · 已自动修复" : ""}
        </span>
      </div>
      <div className="space-y-2">
        {report.checks.map((c) => (
          <div
            key={c.id}
            className="flex items-start gap-2.5 rounded-lg border border-slate-800/80 bg-slate-950/50 px-3 py-2 text-xs"
          >
            {c.passed ? (
              <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-400" />
            ) : (
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" />
            )}
            <div>
              <div className="font-medium text-slate-200">{c.label}</div>
              <div className="text-[11px] text-slate-400">{c.detail}</div>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
