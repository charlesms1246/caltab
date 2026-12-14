import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  /* config options here */
  experimental: {
    agentFeedback: true,
  },
  cacheComponents: true,
  partialPrefetching: true,
  redirects: async () => [{ source: "/deck", destination: "/pitch", permanent: false }],
  headers: async () => [
    // pictures hardly ever change, and every page asks for them
    ...["/logos/:file*", "/media/:file*", "/caltab-icon.svg", "/caltab-icon.png"].map((source) => ({ source, headers: [{ key: "cache-control", value: "public, max-age=604800, stale-while-revalidate=86400" }] })),
  ],
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
