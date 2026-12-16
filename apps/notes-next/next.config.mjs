import process from "node:process"
import { PHASE_DEVELOPMENT_SERVER } from "next/constants.js"

/** @type {(phase: string) => import("next").NextConfig} */
const nextConfig = (phase) => ({
  devIndicators: false,
  allowedDevOrigins: [
    "127.0.0.1",
    "192.168.1.87",
    ...(process.env.TAILSCALE_DEV_HOST ? [process.env.TAILSCALE_DEV_HOST] : []),
  ],
  async headers() {
    return [
      {
        source: "/sw.js",
        headers: [
          {
            key: "Cache-Control",
            value: "no-store, no-cache, must-revalidate",
          },
          {
            key: "Service-Worker-Allowed",
            value: "/",
          },
        ],
      },
    ]
  },
  turbopack: {
    resolveAlias: {
      // Watch the editor and its stylesheet directly during development.
      ...(phase === PHASE_DEVELOPMENT_SERVER
        ? {
            "@atomic-editor/editor": "../../lib/atomic-editor/src/index.ts",
            "@atomic-editor/editor/styles.css":
              "../../lib/atomic-editor/src/styles/inline-preview.css",
          }
        : {}),
      fs: { browser: "./stubs/fs.cjs" },
    },
  },
})

export default nextConfig
