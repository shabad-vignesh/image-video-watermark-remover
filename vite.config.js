import { defineConfig, loadEnv } from 'vite'
import { resolve } from 'node:path'
import { writeFileSync } from 'node:fs'
import { engineCacheKey, prepareAssets } from './scripts/engines.js'
import { pages, renderPage } from './scripts/pages.js'

export default defineConfig(({mode}) => {
  const env = loadEnv(mode, process.cwd(), '')
  const site = new URL(env.VITE_SITE_URL || 'http://127.0.0.1:4173/')
  if (!/^https?:$/.test(site.protocol) || site.username || site.password || site.search || site.hash) {
    throw new Error('Use an HTTP(S) site URL without credentials, query or hash.')
  }
  if (!site.pathname.endsWith('/')) site.pathname += '/'
  const base = site.pathname
  const canonical = id => new URL(id === 'index' ? '' : id + '.html', site).href
  prepareAssets()
  const urls = Object.keys(pages).filter(id => id !== '404')
    .map(id => `  <url><loc>${canonical(id)}</loc></url>`).join('\n')
  writeFileSync('public/sitemap.xml', `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`)
  writeFileSync('public/robots.txt', `User-agent: *\nAllow: /\nSitemap: ${site}sitemap.xml\n`)
  return {
    base, appType: 'mpa',
    define: { __ENGINE_CACHE_KEY__: JSON.stringify(engineCacheKey) },
    worker: {format: 'es'},
    build: {rollupOptions: {input: Object.keys(pages).map(id => resolve(id + '.html'))}},
    plugins: [{
      name: 'clearframe-static-pages',
      transformIndexHtml: {
        order: 'pre',
        handler(html, ctx) {
          const id = ctx.filename.split(/[\\/]/).pop().replace(/\.html$/, '')
          return renderPage(html, {id, site: site.href, canonical: canonical(id), env})
        }
      }
    }]
  }
})
