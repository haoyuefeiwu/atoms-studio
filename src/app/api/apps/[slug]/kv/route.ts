import { NextRequest, NextResponse } from "next/server";
import {
  AppStorageError,
  deleteAppKV,
  getAppKVKey,
  getProjectBySlug,
  listAppKV,
  setAppKV,
} from "@/lib/db";

export const dynamic = "force-dynamic";

const MAX_REQUEST_BYTES = 128 * 1024;

// 流式按字节上限读取请求体，避免无 Content-Length 的分块大包撑爆内存
async function readBoundedText(req: NextRequest, maxBytes: number): Promise<string> {
  const contentLen = Number(req.headers.get("content-length") || 0);
  if (contentLen > maxBytes) {
    throw new AppStorageError("请求体超过 128 KB 上限", 413);
  }
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new AppStorageError("请求体超过 128 KB 上限", 413);
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return new TextDecoder().decode(merged);
}

async function readBoundedJson(req: NextRequest): Promise<Record<string, unknown>> {
  const raw = await readBoundedText(req, MAX_REQUEST_BYTES);
  try {
    const parsed = JSON.parse(raw || "{}") as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new AppStorageError("请求体必须是 JSON 对象", 400);
    }
    return parsed as Record<string, unknown>;
  } catch (err) {
    if (err instanceof AppStorageError) throw err;
    throw new AppStorageError("请求体不是有效 JSON", 400);
  }
}

// 生成的 Web 应用专属跨设备服务端持久化接口（由 window.AtomsDB 自动调用）
export async function GET(
  req: NextRequest,
  context: { params: Promise<{ slug: string }> }
) {
  const { slug } = await context.params;
  const project = getProjectBySlug(slug);
  if (!project) {
    return NextResponse.json({ error: "应用不存在" }, { status: 404 });
  }

  const key = req.nextUrl.searchParams.get("key");
  if (key !== null) {
    const trimmed = key.trim();
    if (!trimmed) {
      return NextResponse.json({ error: "缺少有效 key" }, { status: 400 });
    }
    const single = getAppKVKey(project.id, trimmed);
    return NextResponse.json({
      found: single.found,
      key: trimmed,
      value: single.found ? single.value : undefined,
    });
  }

  return NextResponse.json({ items: listAppKV(project.id) });
}

export async function PUT(
  req: NextRequest,
  context: { params: Promise<{ slug: string }> }
) {
  const { slug } = await context.params;
  const project = getProjectBySlug(slug);
  if (!project) {
    return NextResponse.json({ error: "应用不存在" }, { status: 404 });
  }

  try {
    const body = (await readBoundedJson(req)) as { key?: unknown; value?: unknown };
    const key = typeof body.key === "string" ? body.key.trim() : "";
    if (!key) {
      return NextResponse.json({ error: "缺少 key" }, { status: 400 });
    }
    const serialized =
      typeof body.value === "string" ? body.value : JSON.stringify(body.value ?? null);
    const rev = setAppKV(project.id, key, serialized);
    return NextResponse.json({ ok: true, key, rev });
  } catch (err) {
    if (err instanceof AppStorageError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "写入失败" },
      { status: 400 }
    );
  }
}

export async function DELETE(
  req: NextRequest,
  context: { params: Promise<{ slug: string }> }
) {
  const { slug } = await context.params;
  const project = getProjectBySlug(slug);
  if (!project) {
    return NextResponse.json({ error: "应用不存在" }, { status: 404 });
  }
  const key = (req.nextUrl.searchParams.get("key") || "").trim();
  if (!key) {
    return NextResponse.json({ error: "缺少 key" }, { status: 400 });
  }
  deleteAppKV(project.id, key);
  return NextResponse.json({ ok: true, deleted: key });
}
