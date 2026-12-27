import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // 生成 standalone 独立运行包，便于本地构建极简 linux/amd64 Docker 镜像
  output: "standalone",
  // 允许在服务端直接使用 Node 24 内置 node:sqlite 模块
  serverExternalPackages: ["node:sqlite"],
};

export default nextConfig;
