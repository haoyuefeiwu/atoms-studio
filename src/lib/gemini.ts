import { GoogleGenAI } from "@google/genai";

// Gemini Interactions API 统一封装（使用官方当前推荐 SDK @google/genai 与 gemini-helium / gemini-4-neon）

export const DEFAULT_GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-helium";
export const ALLOWED_MODELS = ["gemini-helium", "gemini-4-neon", "gemini-3.5-flash-lite"] as const;

export interface LLMUsage {
  inputTokens: number;
  outputTokens: number;
}

export interface LLMCallResult {
  text: string;
  usage: LLMUsage;
}

export function resolveApiKey(userSuppliedKey?: string): {
  apiKey: string;
  isByok: boolean;
} {
  const trimmedUser = (userSuppliedKey || "").trim();
  if (trimmedUser) {
    return { apiKey: trimmedUser, isByok: true };
  }
  const serverKey = (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || "").trim();
  return { apiKey: serverKey, isByok: false };
}

export function sanitizeModel(requested?: string): string {
  if (requested && (ALLOWED_MODELS as readonly string[]).includes(requested)) {
    return requested;
  }
  return DEFAULT_GEMINI_MODEL;
}

// 估算 Token（仅在流式事件未携带 usage 或中途异常中断时兜底计费）
function approxTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 3.5));
}

export async function callGeminiText(params: {
  apiKey: string;
  model: string;
  systemInstruction: string;
  input: string;
  temperature?: number;
  thinkingLevel?: "minimal" | "low" | "medium" | "high";
  maxOutputTokens?: number;
}): Promise<LLMCallResult> {
  const ai = new GoogleGenAI({ apiKey: params.apiKey });

  const interaction = await ai.interactions.create({
    model: params.model,
    system_instruction: params.systemInstruction,
    input: params.input,
    store: false,
    generation_config: {
      temperature: params.temperature ?? 0.4,
      thinking_level: params.thinkingLevel ?? "minimal",
      ...(params.maxOutputTokens ? { max_output_tokens: params.maxOutputTokens } : {}),
    },
  });

  const text = interaction.output_text || "";
  const usageObj = interaction.usage as
    | { total_input_tokens?: number; total_output_tokens?: number; total_thought_tokens?: number }
    | undefined;
  const inputTokens =
    usageObj?.total_input_tokens ?? approxTokens(params.systemInstruction + params.input);
  const billableOutput =
    usageObj?.total_output_tokens !== undefined
      ? usageObj.total_output_tokens + (usageObj.total_thought_tokens ?? 0)
      : approxTokens(text);

  return {
    text,
    usage: { inputTokens, outputTokens: billableOutput },
  };
}

export async function streamGeminiText(params: {
  apiKey: string;
  model: string;
  systemInstruction: string;
  input: string;
  temperature?: number;
  thinkingLevel?: "minimal" | "low" | "medium" | "high";
  maxOutputTokens?: number;
  onDelta: (chunk: string, totalChars: number) => void;
  onPartialUsage?: (usage: LLMUsage) => void;
}): Promise<LLMCallResult> {
  const ai = new GoogleGenAI({ apiKey: params.apiKey });

  const stream = await ai.interactions.create({
    model: params.model,
    system_instruction: params.systemInstruction,
    input: params.input,
    stream: true,
    store: false,
    generation_config: {
      temperature: params.temperature ?? 0.35,
      thinking_level: params.thinkingLevel ?? "minimal",
      ...(params.maxOutputTokens ? { max_output_tokens: params.maxOutputTokens } : {}),
    },
  });

  let fullText = "";
  let inputTokens = 0;
  let outputTokens = 0;

  try {
    for await (const event of stream) {
      if (event.event_type === "error") {
        const errObj = (event as { error?: { message?: string } }).error;
        throw new Error(errObj?.message || "Gemini 流式生成返回错误事件");
      }
      if (event.event_type === "step.delta" && event.delta?.type === "text" && event.delta.text) {
        fullText += event.delta.text;
        params.onDelta(event.delta.text, fullText.length);
      } else if (event.event_type === "interaction.completed" && event.interaction?.usage) {
        const usageObj = event.interaction.usage as {
          total_input_tokens?: number;
          total_output_tokens?: number;
          total_thought_tokens?: number;
        };
        inputTokens = usageObj.total_input_tokens ?? 0;
        outputTokens = (usageObj.total_output_tokens ?? 0) + (usageObj.total_thought_tokens ?? 0);
      }
    }
  } catch (err) {
    // 若流式中途失败，仍向编排器回调已发生的输入与部分输出估算用量，避免公共额度漏记
    const partialIn = inputTokens || approxTokens(params.systemInstruction + params.input);
    const partialOut = outputTokens || (fullText.length > 0 ? approxTokens(fullText) : 0);
    params.onPartialUsage?.({ inputTokens: partialIn, outputTokens: partialOut });
    throw err;
  }

  if (inputTokens === 0) {
    inputTokens = approxTokens(params.systemInstruction + params.input);
  }
  if (outputTokens === 0) {
    outputTokens = approxTokens(fullText);
  }

  return {
    text: fullText,
    usage: { inputTokens, outputTokens },
  };
}
