import { NextResponse } from "next/server";
import { checkDailyBudget } from "@/lib/costgate";
import { listProjects } from "@/lib/db";
import { DEFAULT_GEMINI_MODEL, resolveApiKey } from "@/lib/gemini";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const projects = listProjects(5);
    const budget = checkDailyBudget();
    const { apiKey } = resolveApiKey();

    return NextResponse.json({
      status: "ok",
      model: DEFAULT_GEMINI_MODEL,
      serverKeyConfigured: Boolean(apiKey),
      projectCount: projects.length,
      dailyBudget: {
        allowed: budget.allowed,
        spentMicroUsd: budget.spentMicroUsd,
        limitMicroUsd: budget.limitMicroUsd,
      },
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    return NextResponse.json(
      { status: "error", error: err instanceof Error ? err.message : String(err) },
      { status: 500 }
    );
  }
}
