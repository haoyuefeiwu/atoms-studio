import { reserveDailyBudgetInDb, settleDailyBudgetInDb } from "./db.ts";

// 定点整数 Micro-USD 成本计量 + 可信边界 IP 限流 + SQLite 持久化预扣式日预算熔断
// 约定：1 USD = 1,000,000 micro-USD，避免浮点数累计精度漂移与并发超支

export const MICRO_USD_PER_USD = 1_000_000;
export const DEFAULT_RUN_RESERVATION_MICRO_USD = 80_000; // 单次生成预扣 $0.08，阶段间强制不超过剩余日额度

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

// 严格按部署声明的可信代理模式（TRUST_PROXY_HEADERS=cloudflare|caddy|none）提取来源 IP，拒绝信任未清洗的客户端请求头
export function extractTrustedClientIp(headers: Headers): string {
  const trustMode = (process.env.TRUST_PROXY_HEADERS || "cloudflare").trim().toLowerCase();
  if (trustMode === "cloudflare") {
    const cfIp = headers.get("cf-connecting-ip")?.trim();
    if (cfIp) return cfIp;
    const realIp = headers.get("x-real-ip")?.trim();
    if (realIp) return realIp;
  } else if (trustMode === "caddy") {
    const realIp = headers.get("x-real-ip")?.trim();
    if (realIp) return realIp;
  }
  return "direct-untrusted";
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
  maxRunSpendMicroUsd: number;
  settle: (actualSpentMicroUsd: number) => void;
  release: () => void;
}

// 启动前在 SQLite 中原子预留预算，并计算单次运行硬上限（<= 剩余日限额），在多阶段调用间实时守门防超支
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

  // 本次流水线最大允许累计花费不超过剩余日预算（含本次预扣额）
  const maxRunSpendMicroUsd = Math.max(
    estimatedMicroUsd,
    limitMicroUsd - res.spentMicroUsd - (res.reservedMicroUsd - estimatedMicroUsd)
  );

  let closed = false;
  return {
    allowed: true,
    reservation: {
      dayKey,
      reservedMicroUsd: estimatedMicroUsd,
      maxRunSpendMicroUsd,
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
