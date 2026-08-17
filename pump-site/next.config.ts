import type { NextConfig } from "next";

const isProd = process.env.NODE_ENV === "production";
const basePath = isProd ? process.env.NEXT_PUBLIC_BASE_PATH || "" : "";

const nextConfig: NextConfig = {
  // Pin the root: the site this folder lives inside has its own lockfile
  // alongside this one, and Next will otherwise pick the wrong one.
  turbopack: { root: __dirname },
  output: "export",
  basePath,
  assetPrefix: basePath,
  // A static export has no image optimisation server.
  images: { unoptimized: true },
};

export default nextConfig;
