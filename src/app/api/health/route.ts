import { NextResponse } from "next/server";
import { checkSandboxExecutorHealth } from "@/lib/backend-sandbox";
import { checkDbHealth } from "@/lib/db";
import { DEFAULT_GEMINI_MODEL } from "@/lib/gemini";

export const dynamic = "force-dynamic";

// 精简健康探针：仅暴露最小存活信号（不泄露内部报错栈、密钥状态或全局预算消耗）
export async function GET() {
  const dbOk = checkDbHealth();
  const sandbox = await checkSandboxExecutorHealth();
  const ok = dbOk && sandbox.ok;

  return NextResponse.json(
    {
      status: ok ? "ok" : "degraded",
      db: dbOk ? "ok" : "error",
      sandbox: {
        status: sandbox.ok ? "ok" : "error",
        mode: sandbox.mode,
      },
      model: DEFAULT_GEMINI_MODEL,
      timestamp: new Date().toISOString(),
    },
    { status: ok ? 200 : 503 }
  );
}
