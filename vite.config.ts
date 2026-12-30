import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig, type Plugin } from 'vite'

/**
 * Relief et manifestes demandés dès la page lue, sans attendre que le moteur soit chargé.
 * Mêmes adresses que fetchData (src/engine/tiles/codec.ts), version comprise : sinon tout serait téléchargé deux fois.
 */
const precharge = (): Plugin => ({
  name: 'precharge',
  transformIndexHtml: () => {
    const v = process.env.VITE_DONNEES
    const couches = ['ground', 'structures', 'buildings', 'trees', 'labels'].map((c) => `${c}/manifest.json`)
    return ['terrain/height.bin', ...couches, 'landmarks/landmarks.json'].map((f) => ({
      tag: 'link', injectTo: 'head' as const, attrs: { rel: 'preload', as: 'fetch', crossorigin: true, href: `./data/${f}${v ? `?v=${v}` : ''}` },
    }))
  },
})

// base relative : l'app fonctionne à la racine comme sous un sous-chemin (GitHub Pages)
export default defineConfig({
  base: './',
  plugins: [react(), tailwindcss(), precharge()],
  resolve: { alias: { '@': new URL('./src', import.meta.url).pathname } },
  build: { target: 'es2022', chunkSizeWarningLimit: 1500 },
  worker: { format: 'es' },
  server: { host: '127.0.0.1', hmr: process.env.SANS_HMR ? false : undefined },
})
