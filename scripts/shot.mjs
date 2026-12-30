// Capture l'app dans Chromium (rendu logiciel). Usage :
//   node scripts/shot.mjs <sortie.png> "#45.5017,-73.5686,1800,0,55&lumiere=jour" [--w 1280] [--h 720] [--ui] [--wait 60] [--port 5173] [--eval "js"]
// Lance un serveur Vite sur un port libre sauf si --port est donné. Qualité basse sauf mention contraire dans le lien.
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const { chromium } = require('playwright')
const a = process.argv.slice(2)
const opt = (n, d) => { const i = a.indexOf(`--${n}`); return i < 0 ? d : a[i + 1] }
const [out, hash = ''] = a
let server, port = opt('port')
if (!port) {
  const { createServer } = await import('vite')
  server = await createServer({ server: { port: 0, host: '127.0.0.1', hmr: false, watch: null }, logLevel: 'error' })
  await server.listen()
  port = server.httpServer.address().port
}
const b = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] })
const p = await b.newPage({ viewport: { width: +opt('w', 1280), height: +opt('h', 720) } })
const logs = new Set()
p.on('console', (m) => ['error', 'warning'].includes(m.type()) && !m.text().includes('GPU stall') && logs.add(m.text().slice(0, 400)))
p.on('pageerror', (e) => logs.add('EXCEPTION ' + String(e.stack || e).slice(0, 600)))
await p.goto(`http://127.0.0.1:${port}/${(hash || '#') + (hash.includes('q=') ? '' : '&q=basse') + (a.includes('--ui') || hash.includes('ui=') ? '' : '&ui=0')}`)
const t0 = Date.now(), max = +opt('wait', 60) * 1000
try {
  await p.waitForFunction(() => { const e = window.__mtl; if (!e || !e.ready) return false; const s = (window.__calm = e.pending() === 0 ? (window.__calm || 0) + 1 : 0); return s > 6 }, null, { timeout: max, polling: 250 })
} catch { logs.add(`délai dépassé : ${await p.evaluate(() => window.__mtl?.pending())} éléments en attente`) }
await p.waitForTimeout(600)
const js = opt('eval')
if (js) { console.log('eval:', JSON.stringify(await p.evaluate(js))); await p.waitForTimeout(800) }
const info = await p.evaluate(() => { const e = window.__mtl; const i = e?.renderer.info; return i && { appels: i.render.calls, triangles: i.render.triangles, geometries: i.memory.geometries } })
if (!a.includes('--ui')) await p.addStyleTag({ content: '[data-ui]{display:none!important}' })
await p.screenshot({ path: out, timeout: 120000 })
console.log(JSON.stringify({ out, secondes: (Date.now() - t0) / 1000, ...info }))
if (a.includes('--ui')) console.log('INTERFACE : maquette validée par l\'utilisateur le 29 déc. 2026, à suivre (disposition, jetons, recherche en haut bien visible) : docs/maquette/LISEZMOI.md, jour-vue.jpg, soir-transport.jpg')
if (logs.size) console.log('console:\n' + [...logs].slice(0, 12).join('\n'))
await b.close()
await server?.close()
process.exit(0)
