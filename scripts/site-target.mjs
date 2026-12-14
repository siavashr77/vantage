// Per-site build target. Both the Vantage dealer app and the TradeLane consumer
// site build from this one repo. Netlify host-based redirect conditions are NOT
// supported (only Country/Language/Role/Cookie), so we choose the root page at
// BUILD time instead: when SITE_TARGET=tradelane (set only on the tradelane-site
// Netlify project), we replace dist/index.html with the TradeLane page so the
// site's root serves TradeLane. The Vantage site has no SITE_TARGET, so its
// build is untouched and its root stays the dealer app.
import { copyFileSync, existsSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

const target = process.env.SITE_TARGET || ''
const dist = resolve(process.cwd(), 'dist')

if (target === 'tradelane') {
  const src = resolve(dist, 'tradelane.html')
  const dest = resolve(dist, 'index.html')
  if (existsSync(src)) {
    copyFileSync(src, dest)
    console.log('[site-target] SITE_TARGET=tradelane -> dist/index.html now serves the TradeLane page')

    // robots.txt + sitemap.xml for tradelane.ca only. Written here rather than
    // in public/ so the Vantage dealer site doesn't ship a sitemap pointing at
    // another domain. Without these, both paths fell through the SPA catch-all
    // and returned the homepage HTML.
    const today = new Date().toISOString().slice(0, 10)
    writeFileSync(resolve(dist, 'robots.txt'), [
      'User-agent: *',
      'Allow: /',
      'Disallow: /widget',
      '',
      'Sitemap: https://tradelane.ca/sitemap.xml',
      '',
    ].join('\n'))
    writeFileSync(resolve(dist, 'sitemap.xml'), `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>https://tradelane.ca/</loc><lastmod>${today}</lastmod><priority>1.0</priority></url>
  <url><loc>https://tradelane.ca/privacy</loc><lastmod>${today}</lastmod><priority>0.3</priority></url>
</urlset>
`)
    console.log('[site-target] wrote robots.txt and sitemap.xml for tradelane.ca')
  } else {
    console.warn('[site-target] tradelane.html not found in dist; leaving index.html as-is')
  }
} else {
  console.log('[site-target] no SITE_TARGET -> default build (Vantage dealer app at root)')
}
