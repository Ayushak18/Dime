import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: process.env.DIME_STANDALONE === "1" ? "standalone" : undefined,
  outputFileTracingRoot: process.cwd(),
  reactCompiler: true,
};

export default nextConfig;
