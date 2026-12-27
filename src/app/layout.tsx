import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Atoms Studio — 多智能体 AI 原生应用构建平台",
  description:
    "输入一句话产品想法，由 PM / 架构师 / 全栈工程师 / QA 门禁官 4 位 AI Agent 协同生成可交互、可持久化、一键分享的 Web 应用。",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="zh-CN" className="dark">
      <body className="min-h-screen bg-[#070b14] text-slate-100 antialiased selection:bg-indigo-500/30">
        {children}
      </body>
    </html>
  );
}
