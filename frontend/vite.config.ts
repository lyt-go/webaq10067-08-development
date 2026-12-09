import { fileURLToPath, URL } from 'node:url'
import { defineConfig } from 'vite'
import type { Connect, Plugin } from 'vite'
import vue from '@vitejs/plugin-vue'

// 复现辅助：按页面 URL 上的 ?stall=毫秒 卡住图册剖面分片的响应，
// 便于在禁用缓存的浏览器里复现"分片请求在途时暂停采集"的场景。
// 只拦图册剖面分片（profile*.js），并对其禁缓存，保证每次查阅都是真实传输。
function atlasStallPlugin(): Plugin {
  const handler: Connect.NextHandleFunction = (req, res, next) => {
    const url = req.url ?? ''
    const path = url.split('?')[0]
    if (!/^\/(profile\d*(-[\w-]+)?\.js|assets\/profile\d*-[\w-]+\.js)$/.test(path)) {
      next()
      return
    }
    res.setHeader('Cache-Control', 'no-store')
    const referer = String(req.headers.referer ?? '')
    const stallMatch = /[?&]stall=(\d+)/.exec(url) ?? /[?&]stall=(\d+)/.exec(referer)
    const ms = stallMatch ? Math.min(Number(stallMatch[1]) || 0, 30000) : 0
    if (ms > 0) setTimeout(next, ms)
    else next()
  }
  return {
    name: 'atlas-stall',
    configureServer(server) {
      server.middlewares.use(handler)
    },
    configurePreviewServer(server) {
      server.middlewares.use(handler)
    },
  }
}

// 各页面从本地数据服务读取记录，入口位于 src/api/local-service.ts。
export default defineConfig({
  plugins: [vue(), atlasStallPlugin()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
    // 关掉自动打开页面：起服务时只打印地址，不拉起浏览器
    open: false,
    strictPort: false,
  },
  build: {
    outDir: 'dist',
    rollupOptions: { input: { app: 'index.html', desk: 'desk.html', desk2: 'desk2.html' } },
    sourcemap: false,
  },
})
