"use client";

import React, { useMemo } from "react";

interface DiffLine {
  type: "same" | "add" | "del";
  text: string;
}

// 轻量行级 Diff 计算（面向中小型单文件 HTML 版本对比，零外部依赖）
function computeLineDiff(oldText: string, newText: string): DiffLine[] {
  const a = oldText.split("\n");
  const b = newText.split("\n");
  const maxLines = 600;
  const aSlice = a.slice(0, maxLines);
  const bSlice = b.slice(0, maxLines);

  const m = aSlice.length;
  const n = bSlice.length;
  const dp: Uint16Array[] = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));

  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      if (aSlice[i] === bSlice[j]) {
        dp[i][j] = dp[i + 1][j + 1] + 1;
      } else {
        dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
      }
    }
  }

  const result: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (aSlice[i] === bSlice[j]) {
      result.push({ type: "same", text: aSlice[i] });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      result.push({ type: "del", text: aSlice[i] });
      i++;
    } else {
      result.push({ type: "add", text: bSlice[j] });
      j++;
    }
  }
  while (i < m) {
    result.push({ type: "del", text: aSlice[i++] });
  }
  while (j < n) {
    result.push({ type: "add", text: bSlice[j++] });
  }
  return result;
}

export function DiffViewer({
  oldLabel,
  newLabel,
  oldCode,
  newCode,
}: {
  oldLabel: string;
  newLabel: string;
  oldCode: string;
  newCode: string;
}) {
  const { lines, added, removed } = useMemo(() => {
    const diff = computeLineDiff(oldCode, newCode);
    let addCount = 0;
    let delCount = 0;
    for (const l of diff) {
      if (l.type === "add") addCount++;
      else if (l.type === "del") delCount++;
    }
    return { lines: diff, added: addCount, removed: delCount };
  }, [oldCode, newCode]);

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center justify-between border-b border-slate-800/80 bg-slate-900/70 px-4 py-2 text-xs text-slate-400">
        <span>
          对比：<strong className="text-slate-200">{oldLabel}</strong> →{" "}
          <strong className="text-slate-200">{newLabel}</strong>
        </span>
        <div className="flex items-center gap-3 font-mono">
          <span className="text-emerald-400">+{added}</span>
          <span className="text-rose-400">-{removed}</span>
        </div>
      </div>
      <div className="flex-1 overflow-auto bg-[#090d18] p-3 font-mono text-xs leading-5">
        {lines.map((line, idx) => (
          <div
            key={idx}
            className={
              line.type === "add"
                ? "whitespace-pre-wrap break-all bg-emerald-500/12 px-2 text-emerald-300"
                : line.type === "del"
                ? "whitespace-pre-wrap break-all bg-rose-500/12 px-2 text-rose-300"
                : "whitespace-pre-wrap break-all px-2 text-slate-400"
            }
          >
            <span className="mr-3 inline-block w-3 select-none opacity-60">
              {line.type === "add" ? "+" : line.type === "del" ? "-" : " "}
            </span>
            {line.text || " "}
          </div>
        ))}
      </div>
    </div>
  );
}
