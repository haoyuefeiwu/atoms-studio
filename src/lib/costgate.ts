import { reserveDailyBudgetInDb, settleDailyBudgetInDb } from "./db.ts";

// 定点整数 Micro-USD 成本计量 + 严格边界 IP 限流 + SQLite 原子隔离预扣式日预算熔断
// 约定：1 USD = 1,000,000 micro-USD，并发任务之间严格独立核算预扣额度，绝不共享未预留剩余额度导致并发超支。

export const MICRO_USD_PER_USD = 1_000_000;
export const DEFAULT_RUN_RESERVATION_MICRO_USD = 250_000; // 单次生成默认独占预扣 $0.25（足够完整 4 智能体 + 自愈修复不断流），实际结算按真实 Token 多退少补

interface ModelRate {
  inputMicroPer1M: number;
  outputMicroPer1M: number;
}

const MODEL_RATES: Record<string, ModelRate> = {
  "gemini-helium": { inputMicroPer1M: 500_000, outputMicroPer1M: 3_000_000 },
  "gemini-4-neon": { inputMicroPer1M: 2_500_000, outputMicroPer1M: 15_000_000 },
  "gemini-3.5-flash-lite": { inputMicroPer1M: 150_000, outputMicroPer1M: 600_000 },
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

// 根据剩余独占预算与输入文本长度，反推单次模型调用允许的最大 max_output_tokens（防止单次调用打穿日预算上限）
export function computeSafeMaxOutputTokens(
  model: string,
  inputChars: number,
  remainingMicroUsd: number,
  hardCap = 32768
): number {
  const rate = MODEL_RATES[model] || MODEL_RATES["gemini-helium"];
  const estInputTokens = Math.max(1, Math.ceil(inputChars / 3.5));
  const estInputCost = Math.ceil((estInputTokens * rate.inputMicroPer1M) / 1_000_000);
  const availForOutput = remainingMicroUsd - estInputCost;
  if (availForOutput <= 0) return 0;
  const maxByBudget = Math.floor((availForOutput * 1_000_000) / rate.outputMicroPer1M);
  return Math.max(0, Math.min(hardCap, maxByBudget));
}

export function formatMicroUsd(microUsd: number): string {
  const usd = microUsd / MICRO_USD_PER_USD;
  if (usd < 0.0001 && microUsd > 0) return "<$0.0001";
  return `$${usd.toFixed(4)}`;
}

// 严格按部署声明的可信代理模式（TRUST_PROXY_HEADERS=none|caddy|cloudflare）提取来源 IP：
// - 默认 fail-safe 为 "none"，绝不盲信客户端可伪造的代理头；
// - "cloudflare" 模式仅读取 Cloudflare 源站受保护链路写入的 cf-connecting-ip（不回退到其他头）；
// - "caddy" 模式仅读取 Caddy 覆写的 x-real-ip（参见 deploy/Caddyfile.example）。
export function extractTrustedClientIp(headers: Headers): string {
  const trustMode = (process.env.TRUST_PROXY_HEADERS || "none").trim().toLowerCase();
  if (trustMode === "cloudflare") {
    const cfIp = headers.get("cf-connecting-ip")?.trim();
    if (cfIp) return cfIp;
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
  // 严格等于本任务已原子独占预扣的额度，绝不与其他并发任务共享同一份剩余日限额
  maxRunSpendMicroUsd: number;
  settle: (actualSpentMicroUsd: number) => void;
  release: () => void;
}

// 启动前在 SQLite 中原子独占预留单次运行上限，任意数量并发请求的 maxRunSpendMicroUsd 之和严格 <= DAILY_BUDGET_USD
export function reserveServerDailyBudget(
  estimatedMicroUsd = DEFAULT_RUN_RESERVATION_MICRO_USD
): { allowed: true; reservation: BudgetReservation } | { allowed: false } {
  const dayKey = new Date().toISOString().slice(0, 10);
  const limitUsd = Number(process.env.DAILY_BUDGET_USD || 5);
  const limitMicroUsd = Math.round(limitUsd * MICRO_USD_PER_USD);
  const reserveAmount = Math.min(Math.max(1, estimatedMicroUsd), limitMicroUsd);

  const res = reserveDailyBudgetInDb(dayKey, reserveAmount, limitMicroUsd);
  if (!res.allowed) {
    return { allowed: false };
  }

  let closed = false;
  return {
    allowed: true,
    reservation: {
      dayKey,
      reservedMicroUsd: reserveAmount,
      maxRunSpendMicroUsd: reserveAmount,
      settle(actualSpentMicroUsd: number) {
        if (closed) return;
        closed = true;
        settleDailyBudgetInDb(dayKey, reserveAmount, actualSpentMicroUsd);
      },
      release() {
        if (closed) return;
        closed = true;
        settleDailyBudgetInDb(dayKey, reserveAmount, 0);
      },
    },
  };
}
