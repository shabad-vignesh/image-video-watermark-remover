const theme = document.querySelector('.theme')
const root = document.documentElement
theme.setAttribute('aria-pressed', String(root.dataset.theme === 'dark'))
theme.addEventListener('click', () => {
  const dark = root.dataset.theme !== 'dark'
  root.dataset.theme = dark ? 'dark' : 'light'
  theme.setAttribute('aria-pressed', String(dark))
  try { localStorage.setItem('clearframe-theme', root.dataset.theme) } catch { /* storage disabled */ }
})

const menu = document.querySelector('.menu')
const nav = document.querySelector('#primary')
function setMenu(open) {
  menu.setAttribute('aria-expanded', String(open))
  nav.classList.toggle('open', open)
}
menu.addEventListener('click', () => {
  setMenu(!nav.classList.contains('open'))
  if (nav.classList.contains('open')) nav.querySelector('a').focus()
})
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && nav.classList.contains('open')) {
    setMenu(false)
    menu.focus()
  }
})
document.addEventListener('click', e => { if (!menu.contains(e.target)) setMenu(false) })
document.addEventListener('focusin', e => { if (!e.target.closest('.site-head')) setMenu(false) })
document.querySelectorAll('[data-compare]').forEach(el => {
  const input = el.querySelector('input[type=range]')
  const update = () => el.style.setProperty('--split', input.value + '%')
  input.addEventListener('input', update)
  update()
})

// Opt in only. Future integrations must also handle revocation and local consent rules.
const ads = document.querySelector('#ads')
if (ads) {
  const slot = document.querySelector('#ad-slot')
  try { ads.checked = localStorage.getItem('clearframe-ads') === 'yes' } catch {}
  const refresh = () => {
    if (!ads.checked && slot.childNodes.length) slot.replaceChildren()
    slot.hidden = !ads.checked || !slot.childElementCount
  }
  ads.addEventListener('change', () => {
    try { localStorage.setItem('clearframe-ads', ads.checked ? 'yes' : 'no') } catch {}
    refresh()
  })
  new MutationObserver(refresh).observe(slot, { childList:true })
  refresh()
}

document.querySelector('#copy-note')?.addEventListener('click', async () => {
  const subject = document.querySelector('#subject')
  const message = document.querySelector('#message')
  const status = document.querySelector('#copy-status')
  if (!subject.reportValidity() || !message.reportValidity()) return
  try {
    await navigator.clipboard.writeText(subject.value.trim() + '\n\n' + message.value.trim())
    status.textContent = 'Copied to your clipboard. Nothing was sent.'
  } catch {
    message.select()
    status.textContent = 'Clipboard access is unavailable. Use your device’s Copy command to copy the selected text.'
  }
})
