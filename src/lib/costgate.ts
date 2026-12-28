import { reserveDailyBudgetInDb, settleDailyBudgetInDb } from "./db.ts";

// 定点整数 Micro-USD 成本计量 + 滑动窗口 IP 限流 + SQLite 持久化预扣式日预算熔断
// 约定：1 USD = 1,000,000 micro-USD，避免浮点数累计精度漂移与并发超支

export const MICRO_USD_PER_USD = 1_000_000;
export const DEFAULT_RUN_RESERVATION_MICRO_USD = 80_000; // 单次生成预扣 $0.08，结束后按真实用量精准多退少补

interface ModelRate {
  inputMicroPer1M: number;
  outputMicroPer1M: number;
}

const MODEL_RATES: Record<string, ModelRate> = {
  "gemini-helium": { inputMicroPer1M: 300_000, outputMicroPer1M: 1_200_000 },
  "gemini-4-neon": { inputMicroPer1M: 1_250_000, outputMicroPer1M: 5_000_000 },
  "gemini-3.5-flash-lite": { inputMicroPer1M: 100_000, outputMicroPer1M: 400_000 },
};

export function estimateCostMicroUsd(
  model: string,
  inputTokens: number,
  outputTokens: number
): number {
  const rate = MODEL_RATES[model] || MODEL_RATES["gemini-helium"];
  const inCost = Math.ceil((Math.max(0, inputTokens) * rate.inputMicroPer1M) / 1_000_000);
  const outCost = Math.ceil((Math.max(0, outputTokens) * rate.outputMicroPer1M) / 1_000_000);
  return inCost + outCost;
}

export function formatMicroUsd(microUsd: number): string {
  const usd = microUsd / MICRO_USD_PER_USD;
  if (usd < 0.0001 && microUsd > 0) return "<$0.0001";
  return `$${usd.toFixed(4)}`;
}

// 优先信任 Cloudflare / Caddy 入口代理写入的来源 IP，避免伪造首个 x-forwarded-for 绕过限流
export function extractTrustedClientIp(headers: Headers): string {
  const cfIp = headers.get("cf-connecting-ip")?.trim();
  if (cfIp) return cfIp;
  const realIp = headers.get("x-real-ip")?.trim();
  if (realIp) return realIp;
  const xff = headers.get("x-forwarded-for");
  if (xff) {
    const parts = xff
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (parts.length > 0) return parts[parts.length - 1];
  }
  return "local";
}

const ipWindowMap = new Map<string, number[]>();
const WINDOW_MS = 60 * 60 * 1000;

export function checkRateLimit(
  clientKey: string,
  maxPerHour = Number(process.env.RATE_LIMIT_PER_HOUR || 25)
): { allowed: boolean; remaining: number; retryAfterSec: number } {
  const now = Date.now();
  const cutoff = now - WINDOW_MS;
  const timestamps = (ipWindowMap.get(clientKey) || []).filter((ts) => ts > cutoff);

  if (timestamps.length >= maxPerHour) {
    const oldest = timestamps[0] || now;
    const retryAfterSec = Math.max(1, Math.ceil((oldest + WINDOW_MS - now) / 1000));
    ipWindowMap.set(clientKey, timestamps);
    return { allowed: false, remaining: 0, retryAfterSec };
  }

  timestamps.push(now);
  ipWindowMap.set(clientKey, timestamps);
  return { allowed: true, remaining: Math.max(0, maxPerHour - timestamps.length), retryAfterSec: 0 };
}

export interface BudgetReservation {
  dayKey: string;
  reservedMicroUsd: number;
  settle: (actualSpentMicroUsd: number) => void;
  release: () => void;
}

// 启动前在 SQLite 中原子预留预算，确保并发请求或中途报错都不会超支漏记
export function reserveServerDailyBudget(
  estimatedMicroUsd = DEFAULT_RUN_RESERVATION_MICRO_USD
): { allowed: true; reservation: BudgetReservation } | { allowed: false } {
  const dayKey = new Date().toISOString().slice(0, 10);
  const limitUsd = Number(process.env.DAILY_BUDGET_USD || 5);
  const limitMicroUsd = Math.round(limitUsd * MICRO_USD_PER_USD);

  const res = reserveDailyBudgetInDb(dayKey, estimatedMicroUsd, limitMicroUsd);
  if (!res.allowed) {
    return { allowed: false };
  }

  let closed = false;
  return {
    allowed: true,
    reservation: {
      dayKey,
      reservedMicroUsd: estimatedMicroUsd,
      settle(actualSpentMicroUsd: number) {
        if (closed) return;
        closed = true;
        settleDailyBudgetInDb(dayKey, estimatedMicroUsd, actualSpentMicroUsd);
      },
      release() {
        if (closed) return;
        closed = true;
        settleDailyBudgetInDb(dayKey, estimatedMicroUsd, 0);
      },
    },
  };
}
