import { icons } from 'lucide'
import { faq } from './faq.js'
import { editorPanel } from './editor.js'

export const pages = {
  index: ['Free Image & Video Watermark Remover', 'Clean images and videos with free, private browser-based editing. Remove authorized visible watermarks, logos and unwanted objects locally. No accounts or uploads.'],
  'image-editor': ['Free Image Editor for Object Removal', 'Use online image inpainting to remove unwanted objects and permitted logos from JPEG, PNG and WebP images. Brush a precise mask and compare at original resolution.'],
  'video-editor': ['Free Video Editor for Fixed Logos', 'Preview and remove authorized fixed marks from compatible MP4, MOV and WebM clips. Online video inpainting runs in your browser with local audio handling.'],
  'how-it-works': ['How Local Image & Video Inpainting Works', 'Learn how to select, repair and export authorized images and videos. Get tips for masks, fixed corner logos, previewing and choosing export settings.'],
  about: ['About Our Browser-Based Editors', 'Learn why ClearFrame AI keeps editing local, how its inpainting tools work and where their limits matter.'],
  contact: ['Contact & Support', 'Prepare a support request for ClearFrame AI. Include browser details and reproducible steps without attaching personal images or videos.'],
  privacy: ['Privacy Policy', 'How local media editing, memory, downloads, browser preferences and hosting requests work in ClearFrame AI.'],
  terms: ['Terms and Conditions', 'Review the conditions for using ClearFrame AI, including editing permissions, acceptable use and your responsibility for exported files.'],
  disclaimer: ['Editing and Provenance Disclaimer', 'Understand permissions, AI content disclosures, provenance, quality limits and re-encoding before removing visible marks from your media.'],
  faq: ['Frequently Asked Questions', 'Answers about local media processing, browser compatibility, watermark permissions, quality, audio and troubleshooting for ClearFrame AI.'],
  '404': ['Page Not Found', 'Find the ClearFrame AI homepage and local image and video editors.']
}

function icon(name) {
  if (!icons[name]) throw new Error(`Unknown Lucide icon: ${name}`)
  const parts = icons[name].map(([tag, attrs]) => `<${tag} ${Object.entries(attrs)
    .map(([key, value]) => `${key}="${value}"`).join(' ')}/>`).join('')
  return `<svg class="icon icon-${name}" width="24" height="24" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" fill="none" aria-hidden="true">${parts}</svg>`
}

const nav = {index:'Home', 'image-editor':'Image Editor', 'video-editor':'Video Editor', 'how-it-works':'How It Works', faq:'FAQ'}
const url = key => '~/' + (key === 'index' ? '' : key + '.html')
const logo = `<a class="brand" href="~/"><img src="~/favicon.svg" width="40" height="40" alt="">ClearFrame<span>AI</span></a>`
function header(id) {
  return `<a class="skip" href="#main">Skip to content</a>
    <header class="site-head"><div class="wrap topbar">
      ${logo}
      <nav id="primary" aria-label="Main">${Object.entries(nav).map(([key, title]) =>
        `<a href="${url(key)}"${id === key ? ' aria-current="page"' : ''}>${title}</a>`).join('')}</nav>
      <div class="head-actions">
        <button class="theme" type="button" aria-label="Toggle dark theme" aria-pressed="false" title="Toggle theme"><span>${icon('Sun')}</span><span>${icon('Moon')}</span></button>
        <button class="menu" type="button" aria-controls="primary" aria-expanded="false" aria-label="Toggle navigation">${icon('Menu')}${icon('X')}</button>
      </div>
    </div></header>`
}
const footer = `<footer><div class="wrap">
  <div class="foot-row"><div class="foot-brand">${logo}<p>Private image and video editing,<br>right in your browser.</p></div>
  <div><h2>Tools</h2><a href="~/image-editor.html">Image Editor</a><a href="~/video-editor.html">Video Editor</a><a href="~/how-it-works.html">How It Works</a></div>
  <div><h2>ClearFrame AI</h2><a href="~/about.html">About Us</a><a href="~/contact.html">Contact Us</a><a href="~/faq.html">FAQ</a></div>
  <div><h2>Legal</h2><a href="~/privacy.html">Privacy Policy</a><a href="~/terms.html">Terms and Conditions</a><a href="~/disclaimer.html">Disclaimer</a><a href="https://github.com/shabad-vignesh/image-video-watermark-remover" rel="noopener">Source Code (GPL-3.0)</a></div></div>
  <div class="foot-note"><span>© ${new Date().getFullYear()} ClearFrame AI · Independent project, not affiliated with or endorsed by Google LLC.</span><span>Only edit media you own or have permission to change.</span></div>
</div></footer>`

export function renderPage(html, {id, site, canonical, env}) {
  const [title, description] = pages[id]
  const editor = id.endsWith('-editor')
  const image = site + 'assets/social.jpg'
  const name = 'ClearFrame AI'
  const heading = title + ' | ' + name
  const schema = {
    '@context':'https://schema.org', '@graph': [
      {'@type':'Organization','@id':site + '#organization', name, url:site, logo:site + 'favicon.svg'},
      ...((editor || id === 'index') ? [{
        '@type':'WebApplication', name: editor ? name + ' ' + nav[id] : name, url:canonical,
        description, applicationCategory:'MultimediaApplication', operatingSystem:'Any',
        browserRequirements:'JavaScript, WebAssembly, Web Workers and Canvas',
        offers:{'@type':'Offer', price:'0', priceCurrency:'USD'}, publisher:{'@id': site + '#organization'}
      }] : [])
    ]
  }
  const content = html.replace('<!-- FAQ -->',faq(id === 'faq'))
    .replace('<!-- EDITOR -->', () => editorPanel(id.split('-')[0]))
  const ads = env.VITE_ADS_ENABLED === 'true' && !editor && id === 'index'
  return `<!doctype html><html lang="en"><head>
    <meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1">
    <title>${heading}</title><meta name="description" content="${description}">
    ${id === '404' ? '<meta name="robots" content="noindex">' : ''}
    <link rel="canonical" href="${canonical}">
    <meta property="og:title" content="${heading}"><meta property="og:type" content="website">
    <meta property="og:description" content="${description}"><meta property="og:url" content="${canonical}">
    <meta property="og:site_name" content="${name}"><meta property="og:image" content="${image}">
    <meta property="og:image:alt" content="Orange camper van overlooking the Pacific coast, AI-generated demo">
    <meta name="twitter:card" content="summary_large_image"><meta name="twitter:title" content="${heading}">
    <meta name="twitter:description" content="${description}"><meta name="twitter:image" content="${image}">
    <link rel="icon" href="~/favicon.svg" type="image/svg+xml">
    <link rel="preload" as="font" type="font/woff2" href="~/assets/inter.woff2" crossorigin>
    <script type="application/ld+json">${JSON.stringify(schema).replaceAll('<','\\u003c')}</script>
    <script>try{if(localStorage.getItem('clearframe-theme')==='dark') document.documentElement.dataset.theme='dark'}catch{}</script>
    <link rel="stylesheet" href="/src/css/main.css">
    ${editor ? '<link rel="stylesheet" href="/src/css/editor.css">' : ''}
    <link rel="stylesheet" href="/src/css/responsive.css">
    <script type="module" src="/src/js/main.js"></script>
    ${editor ? `<script type="module" src="/src/js/${id}.js"></script>` : ''}
    </head><body>${header(id)}${content}
    ${ads ? `<aside class="wrap ad-controls"><label><input id="ads" type="checkbox"> Allow optional ads on this device</label>
    <div id="ad-slot" hidden aria-label="Advertisement"></div></aside>` : ''}
    ${footer}</body></html>`
    .replaceAll('href="~/', `href="${new URL(site).pathname}`)
    .replaceAll('src="~/', `src="${new URL(site).pathname}`)
    .replace(/<i data-icon="(\w+)"><\/i>/g, (_, key) => icon(key))
}
