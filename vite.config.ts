// 【模块：构建配置】Vite + React 插件 + Cloudflare Vite 插件（本地 workerd 运行时）。
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { cloudflare } from "@cloudflare/vite-plugin";

export default defineConfig({
	plugins: [react(), cloudflare()],
	// 仅本地开发：允许用自定义 Host 复现线上域名访问（生产由 Cloudflare 边缘负责域名绑定）。
	server: { allowedHosts: true },
});
