import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import path from "path";
import wasm from 'vite-plugin-wasm';
import { nucleationDtsPlugin } from './nucleation-dts-plugin';

export default defineConfig(({ mode }) => {
  // Load all env vars (no prefix filter) so infra settings can be plain or VITE_-prefixed.
  const env = loadEnv(mode, process.cwd(), '');

  const port = Number(env.VITE_PORT ?? 5176);

  // HMR + /api proxy default to local standalone dev. The Docker/coupled (schemati)
  // setup overrides these via env: HMR_HOST=flow.schemati.test, HMR_PROTOCOL=wss,
  // API_PROXY_TARGET=http://schemati-app:80.
  const hmrHost = env.VITE_HMR_HOST ?? 'localhost';
  const hmrProtocol = env.VITE_HMR_PROTOCOL ?? 'ws';
  const apiProxyTarget = env.VITE_API_PROXY_TARGET ?? 'http://localhost:3001';

  return {
    plugins: [react(), tailwindcss(), wasm(), nucleationDtsPlugin()],
    build: {
      target: 'esnext',
    },
    worker: {
      format: 'es',
      // The web-worker bundle imports nucleation too, so it needs the same
      // interception of nucleation's node-only diplomat.config.mjs — worker
      // rollup passes don't inherit the top-level plugins array.
      plugins: () => [nucleationDtsPlugin()],
    },
    server: {
      allowedHosts: ['tools.schemati.test', 'flow.schemati.test'],
      port,
      host: '0.0.0.0',
      headers: {
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'credentialless',
      },
      hmr: {
        host: hmrHost,
        clientPort: port,
        protocol: hmrProtocol,
      },
      proxy: {
        '/api': {
          target: apiProxyTarget,
          changeOrigin: true,
        },
        // Player-head avatars are Laravel routes on the same origin (see Caddyfile).
        '/avatar': {
          target: apiProxyTarget,
          changeOrigin: true,
        },
      },
    },
    resolve: {
      alias: [
        { find: /^@flow\/core$/, replacement: path.resolve(__dirname, "../packages/core/src/index.ts") },
        { find: /^@flow\/core\/worker$/, replacement: path.resolve(__dirname, "../packages/core/src/worker/index.ts") },
        { find: "@", replacement: path.resolve(__dirname, "./src") },
        // nucleation's `diplomat.config.mjs` computes its wasm path with
        // node:url/node:path, which doesn't bundle for the browser (and
        // wouldn't be a fetchable URL if it did) — see the shim file for why.
        // Skip under Vitest (Node runtime), where nucleation's own Node config
        // reads `nucleation.wasm` directly from disk.
        ...(mode !== 'test' && !process.env.VITEST
          ? [
              {
                find: /^\.\/diplomat\.config\.mjs$/,
                replacement: path.resolve(__dirname, "./nucleation-diplomat-config.browser.mjs"),
              },
            ]
          : []),
      ],
    },
    optimizeDeps: {
      exclude: ['nucleation'],
    },
  };
});
