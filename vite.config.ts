import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
import { VitePWA } from 'vite-plugin-pwa'

// 地図のタイル（国土地理院）。一度見た範囲は、電波が弱い時にも表示する
const TILE_HOSTS = /^https:\/\/cyberjapandata\.gsi\.go\.jp\//

// 版番号はビルドした日時（日本時間）。版番号・クレジットの表示と、新しい版への切り替えは public/appver.js
const appVersion = new Date(Date.now() + 9 * 3600_000).toISOString().slice(0, 16).replace(/-/g, '.').replace('T', '.').replace(':', '')
const appver = {
  name: 'appver',
  transformIndexHtml: () => [
    { tag: 'script', attrs: { src: './appver.js', 'data-version': appVersion, defer: true }, injectTo: 'head' as const },
  ],
}

// https://vite.dev/config/
export default defineConfig({
  base: './',
  build: { chunkSizeWarningLimit: 1600 },
  plugins: [
    appver,
    react(),
    VitePWA({
      registerType: 'autoUpdate',
      includeManifestIcons: false,
      includeAssets: ['favicon.ico', 'favicon-16.png', 'favicon-32.png', 'apple-touch-icon.png'],
      manifest: {
        name: 'ホテル予報 Hotel Forecast',
        short_name: 'ホテル予報',
        description: '日本の主要都市のホテルの空室・料金高騰を、天気予報のように3か月先まで予報。大型イベントのカレンダー付き',
        lang: 'ja',
        id: './',
        display: 'standalone',
        orientation: 'portrait',
        categories: ['travel', 'business'],
        start_url: './',
        scope: './',
        background_color: '#0e4f7a',
        theme_color: '#0e4f7a',
        icons: [
          { src: 'icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: 'icon-512.png', sizes: '512x512', type: 'image/png' },
          { src: 'icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      },
      workbox: {
        // 地図の描画の部品（maplibre-gl-worker の .mjs）も先に保存する（オフラインや Android アプリで地図を出すため）
        globPatterns: ['**/*.{js,mjs,css,html,ico,png,svg,webmanifest}'],
        // ホーム画面に登録する時にだけ端末が読む大きなアイコン（約 590KB）は、先に保存しない
        globIgnores: ['**/icon-512.png', '**/icon-maskable-512.png', '**/icon.svg'],
        maximumFileSizeToCacheInBytes: 3 * 1024 * 1024,
        // help.html・privacy.html はアプリ（SPA）ではない単独のページ。指定しないと、オフライン対応の仕組みがアプリの画面を返してしまう
        navigateFallbackDenylist: [/\/(help|privacy)\.html(\?.*)?$/, /\/\.well-known\//],
        runtimeCaching: [
          {
            urlPattern: TILE_HOSTS,
            handler: 'CacheFirst',
            options: {
              cacheName: 'map-tiles',
              expiration: { maxEntries: 3000, maxAgeSeconds: 30 * 24 * 60 * 60, purgeOnQuotaError: true },
              cacheableResponse: { statuses: [0, 200] },
            },
          },
          {
            // 日本の排他的経済水域の範囲（めったに変わらない）
            urlPattern: /\/data\/(area|rail)\.json$/,
            handler: 'StaleWhileRevalidate',
            options: { cacheName: 'map-data', cacheableResponse: { statuses: [0, 200] } },
          },
          {
            // イベント情報は、新しいものがあれば次に開いた時に反映する
            urlPattern: /\/data\/events\.json$/,
            handler: 'StaleWhileRevalidate',
            options: { cacheName: 'events', cacheableResponse: { statuses: [0, 200] } },
          },
        ],
      },
    }),
  ],
})
