/* ============================================================
   Universal API Server v3.1 — Test UI shared engine
   Token store (localStorage), request helper, response console,
   toasts, JSON syntax highlighting. Injected on every page.
   ============================================================ */

const API_DEFAULT = 'https://universal-api-server-v4.ecomadebisi8-94e.workers.dev'

const Store = {
  get base() { return localStorage.getItem('uas_base') || API_DEFAULT },
  set base(v) { localStorage.setItem('uas_base', v.replace(/\/+$/, '')) },
  get token() { return localStorage.getItem('uas_token') || '' },
  set token(v) { localStorage.setItem('uas_token', v) },
  get refresh() { return localStorage.getItem('uas_refresh') || '' },
  set refresh(v) { localStorage.setItem('uas_refresh', v) },
  get email() { return localStorage.getItem('uas_email') || '' },
  set email(v) { localStorage.setItem('uas_email', v) },
  get apiKey() { return localStorage.getItem('uas_api_key') || '' },
  set apiKey(v) { localStorage.setItem('uas_api_key', v) },
  /** v3.4/v3.5: the account's owner-class default key plaintext, captured at login/register/rotate */
  get defaultKey() { return localStorage.getItem('uas_default_key') || '' },
  set defaultKey(v) {
    if (v) localStorage.setItem('uas_default_key', v)
    else localStorage.removeItem('uas_default_key')
  },
  get avatar() { return localStorage.getItem('uas_avatar') || '' },
  set avatar(v) {
    if (v) localStorage.setItem('uas_avatar', v)
    else localStorage.removeItem('uas_avatar')
  },
  /** Short-lived signed READ url (private bucket) — never the object url itself */
  get avatarDisplay() { return localStorage.getItem('uas_avatar_display') || '' },
  set avatarDisplay(v) {
    if (v) localStorage.setItem('uas_avatar_display', v)
    else localStorage.removeItem('uas_avatar_display')
  },
  clearSession() {
    localStorage.removeItem('uas_token')
    localStorage.removeItem('uas_refresh')
    localStorage.removeItem('uas_email')
    localStorage.removeItem('uas_avatar')
    localStorage.removeItem('uas_avatar_display')
    localStorage.removeItem('uas_default_key')
    localStorage.removeItem('uas_admin_level')
    localStorage.removeItem('uas_conv_id')
    localStorage.removeItem('uas_conv_title')
  },
  /** v4.1: the signed-in user's admin level (owner | admin | readonly), '' when not an admin */
  get adminLevel() { return localStorage.getItem('uas_admin_level') || '' },
  set adminLevel(v) {
    if (v) localStorage.setItem('uas_admin_level', v)
    else localStorage.removeItem('uas_admin_level')
  },
  /** v4.3 console: the AI chat you had open, so a reload resumes it */
  get convId() { return localStorage.getItem('uas_conv_id') || '' },
  set convId(v) {
    if (v) localStorage.setItem('uas_conv_id', v)
    else localStorage.removeItem('uas_conv_id')
  },
  get convTitle() { return localStorage.getItem('uas_conv_title') || '' },
  set convTitle(v) {
    if (v) localStorage.setItem('uas_conv_title', v)
    else localStorage.removeItem('uas_conv_title')
  },
  /** Which credential is active for API calls: the user JWT or an API key */
  get useKeyFirst() { return localStorage.getItem('uas_use_key_first') === '1' },
  set useKeyFirst(v) {
    if (v) localStorage.setItem('uas_use_key_first', '1')
    else localStorage.removeItem('uas_use_key_first')
  },
}

/** Escape HTML for safe injection into the console (numeric entities). */
function esc(s) {
  return String(s).replace(/[&<>"']/g, (m) => '&#' + m.charCodeAt(0) + ';')
}

/**
 * Pretty-print JSON with syntax colours.
 * Tokens are escaped individually (never pre-escape the whole string:
 * that would double-encode quotes and break the highlighter).
 */
function jsonHTML(value) {
  let obj = value
  if (typeof obj === 'string') {
    try { obj = JSON.parse(obj) } catch { return esc(obj) }
  }
  const s = JSON.stringify(obj, null, 2)
  return s.replace(
    /("(\\u[a-zA-Z0-9]{4}|\\[^u]|[^\\"])*"(\s*:)?|\b(true|false)\b|\bnull\b|-?\d+(?:\.\d*)?(?:[eE][+\-]?\d+)?)/g,
    (match) => {
      let cls = 'json-num'
      if (/^"/.test(match)) {
        cls = /:$/.test(match) ? 'json-key' : 'json-str'
      } else if (/^(true|false|null)$/.test(match)) {
        cls = 'json-bool'
      }
      return '<span class="' + cls + '">' + esc(match) + '</span>'
    }
  )
}

/**
 * Core request helper. Auth headers attach automatically when a token
 * or API key is present. Returns { status, data, ms, raw }.
 */
/**
 * Which credential goes on the wire:
 *  - a page can force the API key with { useApiKey: true }
 *  - the owner of the browser can prefer keys globally (Store.useKeyFirst,
 *    toggled from the token bar)
 *  - otherwise the user JWT wins when present, with the key as fallback
 * Every page that must act AS THE USER (conversations, keys, admin, profile)
 * simply doesn't set useApiKey, so a global key preference never leaks a
 * user action through a key by accident... unless the user asked for it.
 */
/* v4.8.7: a JWT-only route refuses an expired token even when a valid API key
   is also present — refresh once and retry before telling the user. */
async function tryRefreshOnce() {
  if (!Store.refresh) return false
  try {
    const res = await fetch(`${Store.base}/api/v1/auth/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refresh_token: Store.refresh }),
    })
    const data = await res.json().catch(() => null)
    if (res.ok && data?.access_token) {
      Store.token = data.access_token
      if (data.refresh_token) Store.refresh = data.refresh_token
      saveStore()
      return true
    }
  } catch { /* the caller reports the original 401 */ }
  return false
}

async function api(method, path, body, opts = {}) {
  const headers = { ...(opts.headers || {}) }
  if (body !== undefined && body !== null && !opts.rawBody) headers["Content-Type"] = "application/json"
  if (!opts.noAuth) {
    // v4.8.7: send BOTH credentials whenever both exist. The server prefers the
    // JWT when it sees one, so user actions still run as the user, while
    // key-only routes (and pages whose token just expired) keep working.
    // Before, a "key first" preference sent ONLY the key, so JWT-only routes
    // (profile, sessions, account settings…) answered
    //   {"error":"Missing or invalid Authorization header"}
    // while the rest of the console worked fine.
    if (Store.token) headers['Authorization'] = `Bearer ${Store.token}`
    if (Store.apiKey) headers['X-API-Key'] = Store.apiKey
  }

  const started = performance.now()
  let res
  try {
    res = await fetch(`${Store.base}${path}`, {
      method,
      headers,
      // rawBody: send bytes as-is (file uploads), not JSON
      body: body === undefined || body === null ? undefined : (opts.rawBody ? body : JSON.stringify(body)),
    })
  } catch (e) {
    return { status: 0, data: { error: 'Network error', message: String(e) }, ms: 0, raw: null, netError: true }
  }
  // v4.8.7: an expired JWT on a JWT-only route → refresh once, retry once
  if (res.status === 401 && Store.token && Store.refresh && !opts.noRetry) {
    if (await tryRefreshOnce()) {
      return api(method, path, body, { ...opts, noRetry: true })
    }
  }
  const ms = Math.round(performance.now() - started)
  let data = null
  const text = await res.text()
  try { data = text ? JSON.parse(text) : null } catch { data = text }
  // v4.6: expose response headers so every console can show the rate-limit
  // triplet and the idempotent-replay flag. (Named respHeaders: `headers`
  // already holds the REQUEST headers in this function.)
  const respHeaders = {}
  res.headers.forEach((v, k) => { respHeaders[k] = v })
  return { status: res.status, data, ms, raw: text, headers: respHeaders }
}

/** Append an entry to a page console element. */
function consoleLog(elId, method, path, result) {
  const box = document.getElementById(elId)
  if (!box) return
  const empty = box.querySelector('.console-empty')
  if (empty) empty.remove()

  const line = document.createElement('div')
  line.className = 'console-line'
  const cls = result.netError || result.status >= 500 ? 'status-5xx'
    : result.status >= 400 ? 'status-4xx' : 'status-2xx'
  const time = new Date().toLocaleTimeString('en-GB', { hour12: false })
  line.innerHTML = `<span class="t-time">${time}</span><span class="status-pill ${cls}">${result.netError ? 'ERR' : result.status}</span><b>${esc(method)}</b> ${esc(path)}<span class="t-ms">${result.ms}ms</span>`
  box.appendChild(line)

  // v4.6: rate-limit headers + the idempotent-replay flag, when present
  const h = result.headers || {}
  const rlBits = []
  if (h['x-ratelimit-remaining'] !== undefined) rlBits.push(`${h['x-ratelimit-remaining']}/${h['x-ratelimit-limit'] ?? '100'} left`)
  if (h['x-ratelimit-reset']) {
    const secs = Math.max(0, Number(h['x-ratelimit-reset']) - Math.floor(Date.now() / 1000))
    rlBits.push(`resets in ${secs}s`)
  }
  if (h['idempotent-replay'] === 'true') rlBits.push('IDEMPOTENT REPLAY (no new write)')
  if (rlBits.length) {
    const meta = document.createElement('div')
    meta.style.padding = '0 0 6px 16px'
    meta.style.fontSize = '11px'
    meta.style.color = h['idempotent-replay'] === 'true' ? 'var(--cyan)' : 'var(--muted)'
    meta.textContent = '⏱ ' + rlBits.join(' · ')
    box.appendChild(meta)
  }

  if (result.data !== null && result.data !== undefined && result.data !== '') {
    const pre = document.createElement('div')
    pre.style.padding = '2px 0 8px 16px'
    pre.innerHTML = jsonHTML(result.data)
    box.appendChild(pre)
  }
  box.scrollTop = box.scrollHeight
}

/** Lightweight toast. */
function toast(kind, title, body) {
  const wrap = document.querySelector('.toasts') || (() => {
    const d = document.createElement('div')
    d.className = 'toasts'
    document.body.appendChild(d)
    return d
  })()
  const t = document.createElement('div')
  t.className = `toast ${kind}`
  t.innerHTML = `<div><div class="t-title">${esc(title)}</div><div class="t-body">${esc(body || '')}</div></div>`
  wrap.appendChild(t)
  setTimeout(() => {
    t.style.transition = 'opacity .3s, transform .3s'
    t.style.opacity = '0'
    t.style.transform = 'translateY(8px)'
    setTimeout(() => t.remove(), 320)
  }, kind === 'err' ? 5200 : 3200)
}

/** Remember tokens from a login/register/verify-otp/refresh response. */
function captureTokens(data) {
  if (!data) return
  if (data.access_token) {
    Store.token = data.access_token
    if (data.refresh_token) Store.refresh = data.refresh_token
    if (data.user?.email) Store.email = data.user.email
    // v3.4: login/reload responses carry the owner-class default key plaintext
    if (data.default_api_key) {
      Store.defaultKey = data.default_api_key
      if (!Store.apiKey) Store.apiKey = data.default_api_key // first visit: activate it
    }
    renderTokenBar()
    loadProfile() // pulls the stored avatar so every page can show it
    toast('ok', 'Session captured', `Signed in as ${data.user?.email || 'user'} — token stored locally`)
  }
}

/** Fetch the signed-in user's profile (avatar) from the API. */
async function loadProfile() {
  if (!Store.token) { Store.avatar = ''; Store.avatarDisplay = ''; Store.adminLevel = ''; renderTokenBar(); return null }
  const r = await api('GET', '/api/v1/profile/me')
  if (r.status === 200) {
    Store.avatar = r.data?.avatar_url || ''
    Store.avatarDisplay = r.data?.avatar_display_url || ''
    if (r.data?.user?.email) Store.email = r.data.user.email
  }
  loadAdminLevel() // one extra cheap call: shows the owner/admin/readonly pill
  renderTokenBar()
  return r
}

/**
 * v4.1: resolve the signed-in user's admin level for the token-bar pill.
 * A 403 just means "not an admin" — the endpoint is the single source of
 * truth, so this never guesses from localStorage alone on a fresh login.
 */
async function loadAdminLevel() {
  if (!Store.token) { Store.adminLevel = ''; return null }
  const r = await api('GET', '/api/v1/admin/me')
  Store.adminLevel = r.status === 200 ? (r.data?.admin?.level || '') : ''
  renderTokenBar()
  return r
}

/**
 * Re-mint the short-lived signed READ url (private bucket links die after ~5 min).
 * Called when an <img> 403s/expires, and on retry after a fresh load.
 */
async function refreshAvatarDisplay() {
  if (!Store.token || !Store.avatar) return
  const r = await api('GET', '/api/v1/profile/avatar/display-url')
  if (r.status === 200 && r.data?.avatar_display_url) {
    Store.avatarDisplay = r.data.avatar_display_url
    renderTokenBar()
  }
}

/** Initials fallback for the avatar circle: "adebisi..." → "AD" */
function initialsOf(email) {
  const parts = String(email || '?').split('@')[0].split(/[._-]+/).filter(Boolean)
  return ((parts[0]?.[0] || '?') + (parts[1]?.[0] || parts[0]?.[1] || '')).toUpperCase()
}

/** The little avatar circle shown in the token bar on every page.
 *  Renders the short-lived SIGNED url; on a 403 (expired link) it fetches a
 *  fresh one exactly once, then falls back to initials. */
function avatarHTML(size = 22) {
  const style = `width:${size}px;height:${size}px;font-size:${Math.round(size * 0.42)}px`
  if (Store.avatar && Store.avatarDisplay) {
    return `<img class="avatar-img" src="${esc(Store.avatarDisplay)}" alt="" style="${style}"` +
      ` data-avatar-retry="0" onerror="avatarImgError(this)">`
  }
  return `<span class="avatar-fallback" style="${style}">${esc(initialsOf(Store.email))}</span>`
}
/** Expired/403 avatar image: re-mint the link once, else drop to initials. */
function avatarImgError(img) {
  const tries = Number(img.dataset.avatarRetry || '0')
  if (tries === 0) {
    img.dataset.avatarRetry = '1'
    refreshAvatarDisplay().then(() => {
      if (Store.avatarDisplay) {
        img.src = Store.avatarDisplay
        return
      }
      img.replaceWith(initialsSpan())
    })
  } else {
    img.replaceWith(initialsSpan())
  }
}
function initialsSpan() {
  const s = document.createElement('span')
  s.className = 'avatar-fallback'
  s.textContent = initialsOf(Store.email)
  return s
}

/** Re-render the sticky token bar (present on every page). */
function renderTokenBar() {
  const chip = document.getElementById('token-chip')
  const dot = document.getElementById('token-dot')
  const who = document.getElementById('token-who')
  const av = document.getElementById('token-avatar')
  if (!chip) return
  if (Store.token) {
    chip.textContent = Store.token
    chip.classList.remove('empty')
    dot?.classList.add('on')
    if (who) who.textContent = Store.email || 'signed in'
    if (av) { av.innerHTML = avatarHTML(22); av.style.display = '' }
  } else {
    chip.textContent = 'no token — login or register to capture one'
    chip.classList.add('empty')
    dot?.classList.remove('on')
    if (who) who.textContent = 'guest'
    if (av) { av.innerHTML = ''; av.style.display = 'none' }
  }
  // v4.1: owner/admin/readonly pill (only rendered for admins).
  // DOM-built, not innerHTML: the level string comes from the API and is
  // whitelisted here so an unexpected value can never inject markup.
  const pillSlot = document.getElementById('token-level')
  if (pillSlot) {
    const level = Store.adminLevel
    if (['owner', 'admin', 'readonly'].includes(level)) {
      const pill = document.createElement('span')
      pill.className = `level-pill level-${level}`
      pill.textContent = level
      pillSlot.replaceChildren(pill)
      pillSlot.style.display = ''
    } else {
      pillSlot.replaceChildren()
      pillSlot.style.display = 'none'
    }
  }
  // v4.3: credential pill — shows whether calls go out as the user (JWT)
  // or through the API key, with a one-click switch. DOM-built + whitelisted.
  const credPill = document.getElementById('cred-pill')
  const credToggle = document.getElementById('cred-toggle')
  if (credPill) {
    const usingKey = !!Store.apiKey && (Store.useKeyFirst || (!Store.token && !!Store.apiKey))
    const mode = usingKey ? 'api key' : (Store.token ? 'user session' : '')
    if (mode && Store.apiKey && Store.token) {
      const pill = document.createElement('span')
      pill.className = `cred-pill ${usingKey ? 'cred-key' : 'cred-user'}`
      pill.textContent = usingKey ? 'via key' : 'via user'
      credPill.replaceChildren(pill)
      credPill.style.display = ''
    } else {
      credPill.replaceChildren()
      credPill.style.display = 'none'
    }
    if (credToggle) {
      credToggle.style.display = (Store.apiKey && Store.token) ? '' : 'none'
      credToggle.textContent = Store.useKeyFirst ? 'Use session' : 'Use key'
    }
  }
}

/** Flip the active credential between the user session and the API key. */
function toggleCredential() {
  if (!Store.apiKey || !Store.token) return toast('err', 'Needs both', 'Load a session AND an API key to switch')
  Store.useKeyFirst = !Store.useKeyFirst
  renderTokenBar()
  toast('ok', Store.useKeyFirst ? 'Calls now use the API key' : 'Calls now use your user session', 'Every page re-sends with the new credential')
}

/** Build the standard sticky topbar + token bar; call on DOMContentLoaded. */
function renderChrome(active) {
  const links = [
    ['index.html', 'Dashboard'],
    ['status.html', 'Status'],
    ['auth.html', 'Auth'],
    ['api-keys.html', 'API Keys'],
    ['ai.html', 'AI'],
    ['apps.html', 'Apps'],
    ['webhooks.html', 'Webhooks'],
    ['sandbox.html', 'Sandbox'],
    ['database.html', 'Database'],
    ['events.html', 'Events'],
    ['rooms.html', 'Rooms'],
    ['profile.html', 'Profile'],
    ['admin.html', 'Admin'],
  ]
  const topbar = document.createElement('header')
  topbar.className = 'topbar'
  topbar.innerHTML = `
    <a class="brand" href="index.html">
      <div class="brand-mark">UAS</div>
      <div>
        <div class="brand-text">Universal API Server</div>
        <div class="brand-sub">v4.1 test console</div>
      </div>
    </a>
    <nav class="topnav">
      ${links.map(([href, label]) =>
        `<a href="${href}" class="${href === active ? 'active' : ''}">${label}</a>`).join('')}
    </nav>`
  document.body.prepend(topbar)

  const bar = document.createElement('div')
  bar.className = 'tokenbar'
  bar.innerHTML = `
    <span class="token-dot" id="token-dot"></span>
    <span class="label">Session</span>
    <span class="token-chip empty" id="token-chip"></span>
    <span id="token-level" style="display:none;flex:none" title="Your admin level"></span>
    <span id="token-avatar" style="display:none;flex:none"></span>
    <span class="small muted" id="token-who">guest</span>
    <span id="cred-pill" style="display:none" title="Which credential the console sends"></span>
    <button class="btn small ghost" id="cred-toggle" style="display:none" onclick="toggleCredential()">Use key</button>
    <span class="spacer"></span>
    <button class="btn small ghost" onclick="copyToken()">Copy token</button>
    <button class="btn small danger" onclick="clearSession()">Sign out</button>`
  const shell = document.querySelector('.shell')
  if (shell) shell.prepend(bar)

  // Favicon injected here so every console page gets it (local + GitHub Pages)
  if (!document.querySelector('link[rel="icon"]')) {
    const fav = document.createElement('link')
    fav.rel = 'icon'
    fav.type = 'image/svg+xml'
    fav.href = 'assets/favicon.svg'
    document.head.appendChild(fav)
    const favFallback = document.createElement('link')
    favFallback.rel = 'alternate icon'
    favFallback.href = 'favicon.ico'
    document.head.appendChild(favFallback)
  }

  const toasts = document.createElement('div')
  toasts.className = 'toasts'
  document.body.appendChild(toasts)

  const foot = document.createElement('footer')
  foot.innerHTML = 'Built with <span class="heart">♥</span> for Temiloluwa — Universal API Server v4.1 · Hono + Cloudflare Workers + D1'
  document.body.appendChild(foot)

  renderTokenBar()
}

function copyToken() {
  if (!Store.token) return toast('err', 'No session', 'Login or register first')
  navigator.clipboard.writeText(Store.token)
    .then(() => toast('ok', 'Copied', 'Access token on clipboard'))
    .catch(() => toast('err', 'Copy failed', 'Clipboard blocked by browser'))
}

function clearSession() {
  Store.clearSession()
  renderTokenBar()
  toast('ok', 'Signed out', 'Local session cleared — server refresh tokens still live until logout')
}

/** Copy any text to clipboard with a toast. */
function copyValue(text, label) {
  navigator.clipboard.writeText(text)
    .then(() => toast('ok', 'Copied', (label || 'Value') + ' on clipboard'))
    .catch(() => toast('err', 'Copy failed', 'Clipboard blocked by browser'))
}

/**
 * Render records as cards that match the stats-grid card language.
 * fields: [{label, get(row)?, key?, mono?, color?: row => cssColor, copy?: true}]
 */
function renderCards(containerId, rows, fields) {
  const box = document.getElementById(containerId)
  if (!box) return
  if (!Array.isArray(rows) || rows.length === 0) {
    box.innerHTML = '<div class="console-empty">// nothing here yet</div>'
    return
  }
  box.innerHTML = rows.map((r) =>
    '<div class="record">' + fields.map((f) => {
      const v = f.get ? f.get(r) : r[f.key]
      const shown = (v === null || v === undefined || v === '') ? '—' : String(v)
      const style = f.color ? `color:${f.color(r)};` : ''
      const cls = f.mono ? 'mono' : ''
      const click = f.copy ? ` onclick="copyValue(this.textContent,'${esc(f.label)}')"` : ''
      return `<div class="rec-row"><span class="rec-k">${esc(f.label)}</span>` +
        `<span class="rec-v ${cls}" style="${style}"${click}>${esc(shown)}</span></div>`
    }).join('') + '</div>'
  ).join('')
}

/**
 * AutoRefresh: pages register a fetcher + interval and the data keeps itself
 * fresh. Ticks are skipped while the tab is hidden (a background tab must not
 * hammer the API), and every page can stop its own timers on demand.
 * Usage: AutoRefresh.register('admin-stats', () => adminStats(), 30000)
 */
const AutoRefresh = {
  timers: {},
  register(name, fn, ms = 30000) {
    this.stop(name)
    if (typeof fn !== 'function') return
    this.timers[name] = setInterval(() => {
      if (document.hidden) return
      try { fn() } catch (e) { console.warn('[AutoRefresh]', name, e) }
    }, Math.max(5000, ms))
  },
  stop(name) {
    if (this.timers[name]) { clearInterval(this.timers[name]); delete this.timers[name] }
  },
  stopAll() { Object.keys(this.timers).forEach((n) => this.stop(n)) },
}

/** Fill inputs from a JS object by id prefix. */
function fillForm(prefix, obj) {
  Object.entries(obj || {}).forEach(([k, v]) => {
    const el = document.getElementById(`${prefix}-${k}`)
    if (el) el.value = typeof v === 'object' ? JSON.stringify(v) : v
  })
}

/** Read a JSON textarea safely; returns {ok, value} / {ok:false, error}. */
function readJSON(id) {
  const raw = (document.getElementById(id)?.value || '').trim()
  if (!raw) return { ok: true, value: undefined }
  try { return { ok: true, value: JSON.parse(raw) } }
  catch (e) { return { ok: false, error: String(e) } }
}

document.addEventListener('DOMContentLoaded', () => {
  renderChrome(document.body.dataset.page || '')
  if (Store.token) loadProfile() // re-hydrate the avatar on every page load
})