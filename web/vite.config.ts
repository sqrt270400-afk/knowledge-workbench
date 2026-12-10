import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  server: {
    host: '0.0.0.0',   // 允许局域网/外部 IP 访问
    port: 5173,
    allowedHosts: true, // 允许所有域名/Host 头访问
    proxy: {
      "/api": {
        target: process.env.ZHIXU_API_URL || "http://127.0.0.1:8000",
        changeOrigin: true,
      },
    },
  },
});