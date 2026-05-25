import { defineConfig } from "vite";
import react from "@vitejs/plugin-react-swc";
import path from "node:path";

// Tauri expects the dev server on a fixed port so it can wire up custom
// protocol handlers and HMR over IPC.  Don't override `host` — let Tauri pass
// the correct value via the TAURI_DEV_HOST env var.
const host = process.env.TAURI_DEV_HOST;

export default defineConfig(async () => ({
  plugins: [react()],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  // Vite options tuned for Tauri development
  clearScreen: false,
  server: {
    port: 5173,
    strictPort: true,
    // Bind explicitly to IPv4 — Tauri's frontend-ready probe on Windows uses
    // 127.0.0.1, but Vite's default "localhost" can resolve to ::1 first,
    // causing an endless "Waiting for your frontend dev server" loop.
    host: host || "127.0.0.1",
    hmr: host
      ? { protocol: "ws", host, port: 5174 }
      : undefined,
    watch: {
      // tell Vite to ignore the src-tauri/ subfolder
      ignored: ["**/src-tauri/**"],
    },
  },
}));
