import { NextRequest, NextResponse } from "next/server";
import {
  type BudgetReservation,
  checkRateLimit,
  extractTrustedClientIp,
  reserveServerDailyBudget,
} from "@/lib/costgate";
import { finalizeGenerationLease, getProjectById, tryReserveGeneration } from "@/lib/db";
import { resolveApiKey } from "@/lib/gemini";
import { runMultiAgentPipeline } from "@/lib/orchestrator";
import type { SSEEvent } from "@/lib/types";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  const existingProject = getProjectById(id);
  if (!existingProject) {
    return NextResponse.json({ error: "项目不存在" }, { status: 404 });
  }

  let body: { prompt?: string; model?: string; baseVersion?: number };
  try {
    body = (await req.json()) as { prompt?: string; model?: string; baseVersion?: number };
  } catch {
    return NextResponse.json({ error: "请求体不是有效 JSON" }, { status: 400 });
  }

  const prompt = (body.prompt || existingProject.prompt || "").trim();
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

  // 使用服务端免费试用 Key 时，先过可信 IP 限流门禁
  if (!isByok) {
    const clientIp = extractTrustedClientIp(req.headers);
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
  }

  // 原子抢占项目生成锁与唯一递增版本号，阻止并发双写覆盖
  const prevStatus = existingProject.status === "generating" ? "ready" : existingProject.status;
  const reservation = tryReserveGeneration(id);
  if (!reservation.acquired) {
    return NextResponse.json({ error: reservation.reason }, { status: 409 });
  }

  // 在发起任何 LLM 调用前，原子预扣 SQLite 日预算（失败立即回滚生成锁）
  let budgetReservation: BudgetReservation | undefined;
  if (!isByok) {
    const budget = reserveServerDailyBudget();
    if (!budget.allowed) {
      finalizeGenerationLease(id, reservation.leaseId, { status: prevStatus });
      return NextResponse.json(
        {
          error:
            "今日公共演示免费额度已触达日预算熔断线，请在右上角「设置」中填入你自己的 Gemini API Key（仅存当前标签页内存）即可继续体验。",
        },
        { status: 402 }
      );
    }
    budgetReservation = budget.reservation;
  }

  const baseVersionNum =
    typeof body.baseVersion === "number" && Number.isInteger(body.baseVersion) && body.baseVersion > 0
      ? body.baseVersion
      : undefined;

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
          versionNum: reservation.versionNum,
          leaseId: reservation.leaseId,
          previousStatus: prevStatus,
          baseVersionNum,
          userPrompt: prompt,
          apiKey,
          isByok,
          requestedModel: body.model,
          budgetReservation,
          emit: send,
        });
      } catch {
        // 错误已通过 run_error 事件推送并在 orchestrator 中结算预算与状态
      } finally {
        budgetReservation?.release();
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
