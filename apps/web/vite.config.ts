import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import UnoCSS from "unocss/vite";

export default defineConfig({
  plugins: [react(), UnoCSS()],
  server: {
    proxy: Object.fromEntries(
      ["/health", "/v1", "/webhooks", "/openapi.json"].map((path) => [
        path,
        {
          target: process.env.GANYX_API_ORIGIN ?? "http://127.0.0.1:3090",
          changeOrigin: false,
        },
      ]),
    ),
  },
  build: { outDir: "../../dist/web", emptyOutDir: true },
});
