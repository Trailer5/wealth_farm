import path from "node:path";
import type { NextConfig } from "next";

const config: NextConfig = {
  output: "export",
  turbopack: { root: path.resolve(process.cwd(), "../../..") },
  poweredByHeader: false,
  devIndicators: false,
};

export default config;