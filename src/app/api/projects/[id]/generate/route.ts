import { NextRequest, NextResponse } from "next/server";
import { checkDailyBudget, checkRateLimit } from "@/lib/costgate";
import { getProjectById } from "@/lib/db";
import { resolveApiKey } from "@/lib/gemini";
import { runMultiAgentPipeline } from "@/lib/orchestrator";
import type { SSEEvent } from "@/lib/types";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

function extractClientIp(req: NextRequest): string {
  const xff = req.headers.get("x-forwarded-for");
  if (xff) return xff.split(",")[0].trim();
  return req.headers.get("x-real-ip") || "local";
}

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  const project = getProjectById(id);
  if (!project) {
    return NextResponse.json({ error: "项目不存在" }, { status: 404 });
  }

  let body: { prompt?: string; model?: string };
  try {
    body = (await req.json()) as { prompt?: string; model?: string };
  } catch {
    return NextResponse.json({ error: "请求体不是有效 JSON" }, { status: 400 });
  }

  const prompt = (body.prompt || project.prompt || "").trim();
  if (!prompt || prompt.length < 2) {
    return NextResponse.json({ error: "需求内容不能为空" }, { status: 400 });
  }
  if (prompt.length > 4000) {
    return NextResponse.json({ error: "单次需求描述不能超过 4000 字符" }, { status: 400 });
  }

  const userKey = req.headers.get("x-gemini-api-key") || undefined;
  const { apiKey, isByok } = resolveApiKey(userKey);
  if (!apiKey) {
    return NextResponse.json(
      { error: "未配置 Gemini API Key，请在右上角设置中填入你的 GEMINI_API_KEY" },
      { status: 400 }
    );
  }

  // 使用服务端免费试用 Key 时，强制过 IP 限流与日预算熔断门禁
  if (!isByok) {
    const clientIp = extractClientIp(req);
    const rl = checkRateLimit(clientIp);
    if (!rl.allowed) {
      return NextResponse.json(
        {
          error: `当前 IP 试用频次已达上限，请 ${Math.ceil(
            rl.retryAfterSec / 60
          )} 分钟后再试，或在右上角填入你自己的 Gemini API Key 继续无限体验。`,
        },
        { status: 429 }
      );
    }

    const budget = checkDailyBudget();
    if (!budget.allowed) {
      return NextResponse.json(
        {
          error:
            "今日公共演示免费额度已触达日预算熔断线，请在右上角「设置」中填入你自己的 Gemini API Key（仅存本地会话）即可继续体验。",
        },
        { status: 402 }
      );
    }
  }

  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (evt: SSEEvent) => {
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(evt)}\n\n`));
        } catch {
          // 客户端提前断开连接时忽略写入异常
        }
      };

      try {
        await runMultiAgentPipeline({
          projectId: id,
          userPrompt: prompt,
          apiKey,
          isByok,
          requestedModel: body.model,
          emit: send,
        });
      } catch {
        // 错误已通过 run_error 事件推送给前端
      } finally {
        try {
          controller.close();
        } catch {
          // 忽略重复关闭
        }
      }
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
