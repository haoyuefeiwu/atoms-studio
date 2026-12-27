// 定点整数 Micro-USD 成本计量 + 滑动窗口 IP 限流 + 日预算硬熔断
// 约定：1 USD = 1,000,000 micro-USD，避免浮点数累计精度漂移

export const MICRO_USD_PER_USD = 1_000_000;

interface ModelRate {
  inputMicroPer1M: number;
  outputMicroPer1M: number;
}

const MODEL_RATES: Record<string, ModelRate> = {
  // 参考估算费率（以 micro-USD / 1M tokens 计量）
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

// 按 IP 维护 1 小时滑动窗口限流（防止公开 Demo 链接被恶意脚本刷爆）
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

// 全局单日成本硬熔断（仅约束服务端免费试用 Key，用户自带 BYOK Key 不受此限制）
let currentDayKey = new Date().toISOString().slice(0, 10);
let dailySpentMicroUsd = 0;

export function checkDailyBudget(): {
  allowed: boolean;
  spentMicroUsd: number;
  limitMicroUsd: number;
} {
  const today = new Date().toISOString().slice(0, 10);
  if (today !== currentDayKey) {
    currentDayKey = today;
    dailySpentMicroUsd = 0;
  }
  const limitUsd = Number(process.env.DAILY_BUDGET_USD || 5);
  const limitMicroUsd = Math.round(limitUsd * MICRO_USD_PER_USD);
  return {
    allowed: dailySpentMicroUsd < limitMicroUsd,
    spentMicroUsd: dailySpentMicroUsd,
    limitMicroUsd,
  };
}

export function recordDailySpend(costMicroUsd: number): void {
  const today = new Date().toISOString().slice(0, 10);
  if (today !== currentDayKey) {
    currentDayKey = today;
    dailySpentMicroUsd = 0;
  }
  dailySpentMicroUsd += Math.max(0, costMicroUsd);
}
