/* GitStore storefront. No build step, no dependencies. */
(() => {
'use strict';

const CONFIG = {
  // "owner/repo" of THIS site's GitHub repository, used for the Submit and Report links.
  // Leave empty to auto-detect when hosted at https://<owner>.github.io/<repo>/
  repo: '',
  dataBase: 'data',
  pageSize: 24,
  inactiveMonths: 12,
  liveCacheHours: 3,
  // Anonymous log of searches the catalog could not answer. Only sent when a visitor clicks
  // "Search all of GitHub". Empty string turns it off.
  searchLogUrl: 'https://gitstore-search.chandu0394.workers.dev/log',
};

/* ------------------------------------------------------------------ helpers */
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const safeUrl = (u) => (/^https:\/\//i.test(u || '') ? u : '');
const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };
const hash = (s) => { let h = 0; for (const c of String(s)) h = (h * 31 + c.charCodeAt(0)) >>> 0; return h; };

const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* storage blocked */ } },
  del(k) { try { localStorage.removeItem(k); } catch { /* ignore */ } },
  keys() { try { return Object.keys(localStorage).filter((k) => k.startsWith('gitstore.')); } catch { return []; } },
};

const fmtNum = (n) => {
  n = Number(n) || 0;
  if (n >= 1e6) return (n / 1e6).toFixed(1).replace(/\.0$/, '') + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(n >= 1e4 ? 0 : 1).replace(/\.0$/, '') + 'k';
  return String(n);
};
const fmtSize = (b) => {
  if (!b) return '';
  if (b >= 1073741824) return (b / 1073741824).toFixed(1) + ' GB';
  if (b >= 1048576) return (b / 1048576).toFixed(1) + ' MB';
  return Math.max(1, Math.round(b / 1024)) + ' KB';
};
const fmtDate = (iso) => {
  const d = new Date(iso);
  return isNaN(d) ? '' : d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
};
function timeAgo(iso) {
  const t = Date.parse(iso);
  if (!t) return 'unknown';
  const days = Math.floor((Date.now() - t) / 864e5);
  if (days < 1) return 'today';
  if (days === 1) return 'yesterday';
  if (days < 30) return days + ' days ago';
  const months = Math.floor(days / 30.44);
  if (months < 12) return months + (months === 1 ? ' month ago' : ' months ago');
  const years = Math.floor(days / 365.25);
  return years + (years === 1 ? ' year ago' : ' years ago');
}

/* ------------------------------------------------------------------ platforms / assets */
const PLATFORMS = {
  android: { label: 'Android' },
  windows: { label: 'Windows' },
  macos: { label: 'macOS' },
  linux: { label: 'Linux' },
};
const PLATFORM_EXT = {
  '.apk': 'android', '.aab': 'android', '.exe': 'windows', '.msi': 'windows', '.dmg': 'macos',
  '.pkg': 'macos', '.appimage': 'linux', '.deb': 'linux', '.rpm': 'linux',
};
const EXT_PREF = { android: ['.apk', '.aab'], windows: ['.exe', '.msi'], macos: ['.dmg', '.pkg'], linux: ['.appimage', '.deb', '.rpm'] };

function classifyName(name) {
  const n = String(name).toLowerCase();
  for (const [ext, p] of Object.entries(PLATFORM_EXT)) if (n.endsWith(ext)) return p;
  return null;
}
function archOf(name) {
  const n = String(name).toLowerCase();
  if (/arm[-_.]?64|aarch64|apple[-_ ]?silicon/.test(n)) return 'arm64';
  if (/armeabi|armv7|armhf|arm32|(?<![a-z])arm(?![a-z0-9])/.test(n)) return 'armv7';
  if (/x86[_-]64|x64|amd64|win64|intel/.test(n)) return 'x64';
  if (/x86|i[3-6]86|win32|ia32/.test(n)) return 'x86';
  return 'universal';
}
function extLabel(name) {
  const m = String(name).match(/\.(apk|aab|exe|msi|dmg|pkg|appimage|deb|rpm)$/i);
  if (!m) return 'file';
  const e = m[1].toLowerCase();
  return e === 'appimage' ? 'AppImage' : e.toUpperCase();
}
const assetUrl = (id, tag, a) => a.u || `https://github.com/${id}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(a.n)}`;

function scoreAsset(a, arch) {
  const n = a.n.toLowerCase();
  let s = 0;
  if (a.a === arch) s += 30;
  else if (a.a === 'universal') s += 20;
  else if (arch === 'x64' && a.a === 'x86') s += 5;
  const prefs = EXT_PREF[a.p] || [];
  const i = prefs.findIndex((e) => n.endsWith(e));
  if (i >= 0) s += 10 - i * 3;
  if (/debug|symbols|nightly|unsigned|\bcli\b|-cli-/.test(n)) s -= 6;
  if (/portable/.test(n)) s -= 3;
  if (/setup|installer/.test(n)) s += 2;
  return s;
}
/* Best file for this visitor's OS + CPU. Falls back to the first platform the app supports. */
function pickAsset(version, os, arch) {
  const assets = (version && version.assets) || [];
  if (!assets.length) return null;
  let pool = ['android', 'windows', 'macos', 'linux'].includes(os) ? assets.filter((a) => a.p === os) : [];
  if (!pool.length) {
    const order = ['android', 'windows', 'macos', 'linux'];
    const first = order.find((p) => assets.some((a) => a.p === p));
    pool = assets.filter((a) => a.p === first);
  }
  if (pool.some((a) => /\.apk$/i.test(a.n))) pool = pool.filter((a) => !/\.aab$/i.test(a.n));
  return pool.map((a) => [a, scoreAsset(a, arch)]).sort((x, y) => y[1] - x[1])[0][0];
}

/* ------------------------------------------------------------------ visitor OS / CPU */
function detectOS() {
  const ua = navigator.userAgent || '';
  const plat = (navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || '';
  if (/android/i.test(ua)) return 'android';
  if (/iphone|ipad|ipod/i.test(ua)) return 'ios';
  if (/win/i.test(plat) || /windows/i.test(ua)) return 'windows';
  if (/mac/i.test(plat) || /macintosh/i.test(ua)) return 'macos';
  if (/linux|x11|cros/i.test(plat + ua)) return 'linux';
  return 'other';
}
async function detectArch(os) {
  const uad = navigator.userAgentData;
  if (uad && uad.getHighEntropyValues) {
    try {
      const v = await uad.getHighEntropyValues(['architecture', 'bitness']);
      if (v.architecture === 'arm') return 'arm64';
      if (v.architecture === 'x86') return v.bitness === '32' ? 'x86' : 'x64';
    } catch { /* fall through */ }
  }
  const ua = navigator.userAgent || '';
  if (/arm64|aarch64/i.test(ua)) return 'arm64';
  if (/x86_64|x64|win64|amd64|wow64/i.test(ua)) return 'x64';
  if (os === 'android' || os === 'macos') return 'arm64'; // browsers hide it; most phones and recent Macs are ARM64
  return 'x64';
}

/* ------------------------------------------------------------------ state */
const state = {
  apps: [], byId: new Map(), categories: [], generated: '',
  q: '', platform: 'all', cat: 'all', sort: 'stars', view: 'browse', shelf: null, shown: CONFIG.pageSize,
  sel: {},
  os: detectOS(), arch: 'x64',
  watch: new Set(store.get('gitstore.watch', [])),
  dl: store.get('gitstore.downloaded', {}),
  token: store.get('gitstore.token', ''),
  list: [],
};
const detailCache = new Map();
const M = { app: null, detail: null, tag: null, versions: [] };

function siteRepo() {
  if (CONFIG.repo) return CONFIG.repo;
  const h = location.hostname;
  if (h.endsWith('.github.io')) {
    const owner = h.split('.')[0];
    const repo = location.pathname.split('/')[1] || `${owner}.github.io`;
    return `${owner}/${repo}`;
  }
  return '';
}

/* ------------------------------------------------------------------ search / filter / sort */
function prep(app) {
  app._n = app.name.toLowerCase();
  app._hay = [app.id, app.pitch, (app.tags || []).join(' ')].join(' ').toLowerCase();
}
const isSubseq = (needle, hay) => { let i = 0; for (const c of hay) if (c === needle[i] && ++i === needle.length) return true; return false; };
function scoreApp(app, tokens) {
  let total = 0;
  for (const t of tokens) {
    let s;
    if (app._n.startsWith(t)) s = 100;
    else if (app._n.includes(t)) s = 70;
    else if ((app.tags || []).includes(t)) s = 40;
    else if (app._hay.includes(t)) s = 20;
    else if (t.length >= 3 && isSubseq(t, app._n)) s = 8;
    else return 0;
    total += s;
  }
  return total;
}
function compute() {
  const tokens = state.q.toLowerCase().split(/\s+/).filter(Boolean);
  const shelf = state.shelf && shelfById(state.shelf);
  let base = state.view === 'mine' ? state.apps.filter((a) => state.watch.has(a.id)) : (shelf ? shelf.list(state.apps) : state.apps);
  if (state.platform === 'android') base = base.filter((a) => a.plat.includes('android'));
  else if (state.platform === 'desktop') base = base.filter((a) => a.plat.some((p) => p !== 'android'));
  const scores = new Map();
  if (tokens.length) {
    base = base.filter((a) => { const s = scoreApp(a, tokens); if (s) scores.set(a.id, s); return s > 0; });
  }
  const counts = { all: base.length };
  for (const a of base) counts[a.cat] = (counts[a.cat] || 0) + 1;
  let list = state.cat === 'all' ? base.slice() : base.filter((a) => a.cat === state.cat);
  const by = {
    stars: (a, b) => b.stars - a.stars,
    updated: (a, b) => (Date.parse(b.rel) || 0) - (Date.parse(a.rel) || 0),
    downloads: (a, b) => b.dl - a.dl,
    name: (a, b) => a.name.localeCompare(b.name),
  }[state.sort];
  if (tokens.length) list.sort((a, b) => (scores.get(b.id) - scores.get(a.id)) || (b.stars - a.stars));
  else if (!shelf || state.view === 'mine') list.sort(by);   // a shelf keeps its own order
  return { list, counts, tokens };
}

/* ------------------------------------------------------------------ small renderers */
const STAR_SVG = '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" aria-hidden="true"><path d="m12 3 2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1L3.2 9.5l6.1-.9z"/></svg>';
const DL_SVG = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4v11m0 0 4-4m-4 4-4-4M5 20h14"/></svg>';

/* Generated SVG badge with the app's first letter. Used when an icon is missing or fails to load. */
function monogram(name) {
  const letter = esc((name || '?').trim().charAt(0).toUpperCase() || '?');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="hsl(${hash(name) % 360},55%,42%)"/><text x="32" y="33" text-anchor="middle" dominant-baseline="central" font-family="system-ui,Segoe UI,Arial,sans-serif" font-size="32" font-weight="700" fill="#fff">${letter}</text></svg>`;
  return 'data:image/svg+xml,' + encodeURIComponent(svg);
}
function iconHTML(app, cls = 'icon') {
  const src = safeUrl(app.icon) || monogram(app.name);
  return `<img class="${cls}" src="${esc(src)}" alt="" width="56" height="56" loading="lazy" decoding="async" referrerpolicy="no-referrer" data-name="${esc(app.name)}">`;
}
/* Play-style download bucket: 1k+, 5k+, 10k+, 50k+ ... (summed over the app's latest releases). */
function dlLabel(n) {
  let t = 0;
  for (const s of [1e3, 5e3, 1e4, 5e4, 1e5, 5e5, 1e6, 5e6, 1e7, 5e7, 1e8, 5e8, 1e9]) if (n >= s) t = s;
  return t ? fmtNum(t) + '+ downloads' : '';
}
function activity(app) {
  if (app.archived) return { key: 'archived', html: '<span class="chip warn" title="This repository is archived and no longer maintained">Archived</span>' };
  const last = Math.max(Date.parse(app.pushed) || 0, Date.parse(app.rel) || 0);
  if (last && Date.now() - last > CONFIG.inactiveMonths * 30.44 * 864e5) {
    return { key: 'inactive', html: '<span class="chip warn" title="No updates in over 12 months">Inactive</span>' };
  }
  return { key: 'active', html: '' };
}
const defaultVersion = (app) => app.v.find((v) => !v.pre) || app.v[0];
const currentVersion = (app) => app.v.find((v) => v.tag === state.sel[app.id]) || defaultVersion(app);
function versionLabel(v, latest) {
  return v.tag + (v === latest ? ' \u00b7 latest' : '') + (v.pre ? ' \u00b7 pre-release' : '');
}
function downloadButton(id, ver, asset, cls = 'btn primary') {
  if (!asset) return `<span class="${cls} disabled" aria-disabled="true">No download</span>`;
  const label = `Download ${extLabel(asset.n)}${asset.s ? ' \u00b7 ' + fmtSize(asset.s) : ''}`;
  return `<a class="${cls}" data-dl data-tag="${esc(ver.tag)}" href="${esc(assetUrl(id, ver.tag, asset))}" rel="noopener" title="${esc(asset.n)}">${DL_SVG}<span>${esc(label)}</span></a>`;
}
function statusLine(app) {
  const d = state.dl[app.id];
  const latest = defaultVersion(app);
  if (!d) return `<p class="status">Not downloaded yet \u00b7 latest ${esc(latest.tag)}</p>`;
  if (d.tag !== latest.tag) return `<p class="status update">Update available: ${esc(d.tag)} \u2192 ${esc(latest.tag)}</p>`;
  return `<p class="status ok">Up to date (${esc(d.tag)})</p>`;
}
const hasUpdate = (app) => { const d = state.dl[app.id]; return !!d && d.tag !== defaultVersion(app).tag; };

function cardHTML(app) {
  const ver = currentVersion(app);
  const latest = defaultVersion(app);
  const asset = pickAsset(ver, state.os, state.arch);
  const opts = app.v.map((v) => `<option value="${esc(v.tag)}"${v === ver ? ' selected' : ''}>${esc(versionLabel(v, latest))}</option>`).join('');
  const watching = state.watch.has(app.id);
  return `<article class="card" data-id="${esc(app.id)}">
    <a class="card-open" href="#app=${encodeURIComponent(app.id)}">
      ${iconHTML(app)}
      <span class="card-text"><span class="card-title">${esc(app.name)}</span><span class="pitch">${esc(app.pitch)}</span></span>
    </a>
    <button class="icon-btn watch" type="button" data-watch aria-pressed="${watching}" aria-label="${watching ? 'Remove from' : 'Add to'} My Apps" title="${watching ? 'Remove from' : 'Add to'} My Apps">${STAR_SVG}</button>
    <div class="chips">${app.plat.map((p) => `<span class="chip plat-${p}">${PLATFORMS[p].label}</span>`).join('')}${activity(app).html}</div>
    <div class="meta"><span title="GitHub stars">\u2605 ${fmtNum(app.stars)}</span>${dlLabel(app.dl) ? `<span title="Total across the latest releases">${esc(dlLabel(app.dl))}</span>` : ''}<span>${esc(app.lic || 'No license')}</span><span title="${esc(fmtDate(app.rel))}">Released ${timeAgo(app.rel)}</span></div>
    ${watching ? statusLine(app) : ''}
    <div class="dl-row">
      <select class="ver-select" data-ver aria-label="Version of ${esc(app.name)}">${opts}</select>
      ${downloadButton(app.id, ver, asset)}
    </div>
  </article>`;
}

/* ------------------------------------------------------------------ home shelves (Play Store style) */
const DAY = 864e5;
const within = (iso, days) => { const t = Date.parse(iso); return !!t && Date.now() - t < days * DAY; };
const byStars = (a, b) => b.stars - a.stars;
const platShelf = (id, title, plat) => ({ id, title, min: 2, list: (apps) => apps.filter((a) => a.plat.includes(plat)).sort(byStars) });
const SHELVES = [
  { id: 'new', title: 'New on GitStore', min: 2,
    list: (apps) => apps.filter((a) => a.add).sort((a, b) => String(b.add).localeCompare(String(a.add)) || byStars(a, b)) },
  { id: 'updated', title: 'New & updated', min: 2,
    list: (apps) => apps.filter((a) => within(a.rel, 45)).sort((a, b) => Date.parse(b.rel) - Date.parse(a.rel)) },
  { id: 'popular', title: 'Popular & active', min: 2,
    list: (apps) => apps.filter((a) => within(a.rel, 180) && !a.archived).sort(byStars) },
  { id: 'downloads', title: 'Most downloaded', min: 3, list: (apps) => apps.filter((a) => a.dl > 0).sort((a, b) => b.dl - a.dl) },
  platShelf('android', 'Top Android apps', 'android'),
  platShelf('windows', 'Top Windows apps', 'windows'),
  platShelf('macos', 'Top macOS apps', 'macos'),
  platShelf('linux', 'Top Linux apps', 'linux'),
];
const shelfById = (id) => SHELVES.find((s) => s.id === id);
const catName = (id) => (state.categories.find((c) => c.id === id) || {}).name || '';

function tileHTML(app) {
  const ver = defaultVersion(app);
  const asset = pickAsset(ver, state.os, state.arch);
  const dl = dlLabel(app.dl);
  const get = asset
    ? `<a class="btn small primary tile-get" data-dl data-tag="${esc(ver.tag)}" href="${esc(assetUrl(app.id, ver.tag, asset))}" rel="noopener" title="${esc(asset.n)}${asset.s ? ' \u00b7 ' + esc(fmtSize(asset.s)) : ''}">${DL_SVG}<span>Get</span></a>`
    : '';
  return `<article class="tile" data-id="${esc(app.id)}">
    <a class="tile-open" href="#app=${encodeURIComponent(app.id)}">
      ${iconHTML(app)}
      <span class="tile-title">${esc(app.name)}</span>
      <span class="tile-sub">${esc(catName(app.cat))}</span>
      <span class="tile-meta">\u2605 ${fmtNum(app.stars)}${dl ? ' \u00b7 ' + esc(dl.replace(' downloads', '')) : ''}</span>
    </a>
    ${get}
  </article>`;
}
function renderHome() {
  const box = $('#home');
  const rows = SHELVES.map((s) => ({ s, list: s.list(state.apps) })).filter((r) => r.list.length >= r.s.min);
  box.innerHTML = rows.map(({ s, list }) => `<section class="shelf" aria-label="${esc(s.title)}">
      <div class="shelf-head"><h2>${esc(s.title)}</h2>
        <div class="shelf-ctl"><button type="button" class="btn small ghost" data-see-all="${esc(s.id)}">See all ${list.length > 12 ? '(' + list.length + ')' : ''}</button>
        <button type="button" class="icon-btn small" data-scroll="-1" aria-label="Scroll left">\u2039</button>
        <button type="button" class="icon-btn small" data-scroll="1" aria-label="Scroll right">\u203a</button></div></div>
      <div class="shelf-row">${list.slice(0, 12).map(tileHTML).join('')}</div>
    </section>`).join('') || '<p class="muted">No apps yet.</p>';
}
const isHome = () => state.view === 'browse' && !state.shelf && !state.q && state.cat === 'all' && state.platform === 'all';

/* ------------------------------------------------------------------ browse view */
const grid = $('#grid');
const moreBtn = $('#more');

function renderCats(counts) {
  const items = [{ id: 'all', name: 'All' }, ...state.categories].filter((c) => c.id === 'all' || counts[c.id] || state.cat === c.id);
  $('#cats').innerHTML = items.map((c) =>
    `<button type="button" class="pill" data-cat="${esc(c.id)}" aria-pressed="${state.cat === c.id}">${esc(c.name)} <span class="pill-n">${counts[c.id === 'all' ? 'all' : c.id] || 0}</span></button>`).join('');
}
function renderEmpty(tokens) {
  const box = $('#empty');
  const q = state.q.trim();
  if (state.view === 'mine') {
    box.innerHTML = state.watch.size && (q || state.platform !== 'all' || state.cat !== 'all')
      ? '<h2>No tracked apps match these filters</h2><p>Clear the search or filters to see everything in My Apps.</p>'
      : '<h2>No apps in My Apps yet</h2><p>Tap the star on any app to track it here and see when a newer version is out.</p>';
  } else if (q) {
    box.innerHTML = `<h2>No matches for \u201c${esc(q)}\u201d in the catalog</h2>
      <p>It may still exist on GitHub. GitStore only searches GitHub when you ask it to, to stay within GitHub's free rate limits.</p>
      <button type="button" class="btn primary" data-live-search>Search all of GitHub</button>`;
  } else {
    box.innerHTML = '<h2>Nothing here yet</h2><p>No apps match these filters.</p>';
  }
  box.hidden = false;
}
function renderGrid() {
  const res = compute();
  state.list = res.list;
  renderCats(res.counts);
  renderMineBadge();
  const home = isHome();
  $('#home').hidden = !home;
  $('.toolbar').hidden = home;
  if (home) {
    renderHome();
    grid.innerHTML = '';
    moreBtn.hidden = true;
    $('#empty').hidden = true;
    $('#live').hidden = true;
    return;
  }
  grid.innerHTML = res.list.slice(0, state.shown).map(cardHTML).join('');
  moreBtn.hidden = state.shown >= res.list.length;
  const n = res.list.length;
  const shelf = state.shelf && shelfById(state.shelf);
  $('#crumb').hidden = !shelf;
  $('#result-count').textContent = (shelf ? shelf.title + ' \u00b7 ' : '') + (n ? `${n.toLocaleString()} app${n === 1 ? '' : 's'}` : '');
  $('#sort').closest('.sort').hidden = !!shelf && !state.q;
  $('#empty').hidden = n > 0;
  if (!n) renderEmpty(res.tokens); else $('#live').hidden = true;
}
function renderMineBadge() {
  const b = $('#mine-count');
  const updates = state.apps.filter((a) => state.watch.has(a.id) && hasUpdate(a)).length;
  b.hidden = state.watch.size === 0;
  b.textContent = updates ? `${updates} update${updates === 1 ? '' : 's'}` : String(state.watch.size);
  b.classList.toggle('alert', updates > 0);
  const mine = $('#nav-mine');
  mine.setAttribute('aria-pressed', String(state.view === 'mine'));
  mine.classList.toggle('active', state.view === 'mine');
}
function refreshCard(id, focusSel) {
  const app = state.byId.get(id);
  const el = grid.querySelector(`[data-id="${CSS.escape(id)}"]`);
  if (!app || !el) return;
  const t = document.createElement('template');
  t.innerHTML = cardHTML(app);
  const next = t.content.firstElementChild;
  el.replaceWith(next);
  if (focusSel) { const f = next.querySelector(focusSel); if (f) f.focus(); }
}
function writeUrl() {
  const p = new URLSearchParams();
  if (state.q) p.set('q', state.q);
  if (state.cat !== 'all') p.set('cat', state.cat);
  if (state.platform !== 'all') p.set('p', state.platform);
  if (state.sort !== 'stars') p.set('sort', state.sort);
  if (state.view === 'mine') p.set('view', 'mine');
  if (state.shelf) p.set('shelf', state.shelf);
  const qs = p.toString();
  history.replaceState(null, '', location.pathname + (qs ? '?' + qs : '') + location.hash);
}
function readUrl() {
  const p = new URLSearchParams(location.search);
  state.q = p.get('q') || '';
  state.cat = p.get('cat') || 'all';
  state.platform = ['android', 'desktop'].includes(p.get('p')) ? p.get('p') : 'all';
  state.sort = ['stars', 'updated', 'downloads', 'name'].includes(p.get('sort')) ? p.get('sort') : 'stars';
  state.view = p.get('view') === 'mine' ? 'mine' : 'browse';
  state.shelf = shelfById(p.get('shelf') || '') ? p.get('shelf') : null;
  $('#q').value = state.q;
  $('#sort').value = state.sort;
  $$('.seg button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.platform === state.platform)));
}
function refilter() { state.shown = CONFIG.pageSize; writeUrl(); renderGrid(); }

/* ------------------------------------------------------------------ markdown-lite (release notes) */
function mdLite(src) {
  const inline = (s) => esc(s)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
  let html = '';
  let inList = false;
  const closeList = () => { if (inList) { html += '</ul>'; inList = false; } };
  for (const raw of String(src || '').replace(/\r/g, '').slice(0, 3000).split('\n')) {
    const line = raw.trim();
    let m;
    if (!line) { closeList(); continue; }
    if ((m = line.match(/^#{1,6}\s+(.*)$/))) { closeList(); html += `<h4>${inline(m[1])}</h4>`; continue; }
    if ((m = line.match(/^[-*+]\s+(.*)$/))) { if (!inList) { html += '<ul>'; inList = true; } html += `<li>${inline(m[1])}</li>`; continue; }
    closeList();
    html += `<p>${inline(line)}</p>`;
  }
  closeList();
  return html;
}

/* ------------------------------------------------------------------ toast / clipboard */
let toastTimer;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 2400);
}
async function copyText(text, msg) {
  try { await navigator.clipboard.writeText(text); } catch {
    const ta = document.createElement('textarea');
    ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); } catch { /* ignore */ }
    ta.remove();
  }
  toast(msg || 'Copied');
}

/* ------------------------------------------------------------------ detail modal */
const modal = $('#modal');

async function fetchDetail(app) {
  if (detailCache.has(app.id)) return detailCache.get(app.id);
  const res = await fetch(`${CONFIG.dataBase}/apps/${app.id.replace('/', '__')}.json`);
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const d = await res.json();
  detailCache.set(app.id, d);
  return d;
}
function versionsOf(app, d) {
  if (d && d.releases && d.releases.length) {
    return d.releases.map((r) => ({
      tag: r.tag, pre: !!r.prerelease, date: r.published_at, notes: r.body || '',
      url: r.url || `https://github.com/${app.id}/releases/tag/${encodeURIComponent(r.tag)}`,
      assets: r.assets.map((a) => ({ n: a.name, s: a.size, p: a.platform, a: a.arch, u: a.url, dl: a.downloads || 0, h: a.sha256, hu: a.sha256_url })),
    }));
  }
  return app.v.map((v) => ({ ...v, notes: '', url: `https://github.com/${app.id}/releases/tag/${encodeURIComponent(v.tag)}` }));
}
function shaRow(app, ver, asset) {
  if (!asset) return '';
  if (asset.h) {
    const vt = `https://www.virustotal.com/gui/file/${encodeURIComponent(asset.h)}`;
    return `<div class="sha"><span class="sha-label">SHA-256</span><code title="${esc(asset.h)}">${esc(asset.h.slice(0, 12))}\u2026${esc(asset.h.slice(-8))}</code>
      <button type="button" class="btn small" data-copy="${esc(asset.h)}">Copy</button>
      <a class="btn small" href="${esc(vt)}" target="_blank" rel="noopener noreferrer">Check on VirusTotal</a></div>`;
  }
  if (asset.hu) {
    return `<div class="sha"><span class="sha-label">Checksum</span><a class="btn small" href="${esc(asset.hu)}" rel="noopener">Download .sha256 file</a>
      <a class="btn small" href="https://www.virustotal.com/gui/home/upload" target="_blank" rel="noopener noreferrer">Scan on VirusTotal</a></div>`;
  }
  return `<div class="sha"><span class="sha-label">Checksum</span><span class="muted">Not published by the developer.</span>
    <a class="btn small" href="https://www.virustotal.com/gui/home/upload" target="_blank" rel="noopener noreferrer">Scan on VirusTotal</a></div>`;
}
function renderModal() {
  const { app, detail: d } = M;
  const versions = (M.versions = versionsOf(app, d));
  const latest = versions.find((v) => !v.pre) || versions[0];
  const ver = versions.find((v) => v.tag === M.tag) || latest;
  M.tag = ver.tag;
  const asset = pickAsset(ver, state.os, state.arch);
  const act = activity(app);
  const repo = siteRepo();
  const watching = state.watch.has(app.id);
  const opts = versions.map((v) => `<option value="${esc(v.tag)}"${v === ver ? ' selected' : ''}>${esc(versionLabel(v, latest))}</option>`).join('');

  const shots = d && d.screenshots && d.screenshots.length
    ? `<div class="shots" tabindex="0" aria-label="Screenshots">${d.screenshots.map((u, i) => safeUrl(u) ? `<img class="shot" src="${esc(u)}" alt="${esc(app.name)} screenshot ${i + 1}" loading="lazy" referrerpolicy="no-referrer">` : '').join('')}</div>` : '';
  const desc = d ? d.description || app.pitch : app.pitch;
  const overview = d && d.overview && !d.overview.startsWith(desc.slice(0, 40)) ? `<p>${esc(d.overview)}</p>` : '';
  const loading = d ? '' : '<p class="muted">Loading details\u2026</p>';
  const notes = ver.notes
    ? `<details class="section"><summary>What\u2019s new in ${esc(ver.tag)}</summary><div class="notes">${mdLite(ver.notes)}</div></details>`
    : (d ? `<p class="muted section">No release notes for ${esc(ver.tag)}. <a href="${esc(ver.url)}" target="_blank" rel="noopener noreferrer">View the release on GitHub</a>.</p>` : '');
  const others = ver.assets.length > 1
    ? `<details class="section"><summary>Other downloads (${ver.assets.length})</summary><ul class="others">${ver.assets.map((a) =>
      `<li><a href="${esc(assetUrl(app.id, ver.tag, a))}" rel="noopener" data-dl data-tag="${esc(ver.tag)}"><span class="o-name">${esc(a.n)}</span><span class="o-meta">${esc(PLATFORMS[a.p] ? PLATFORMS[a.p].label : a.p)} \u00b7 ${esc(a.a)}${a.s ? ' \u00b7 ' + fmtSize(a.s) : ''}</span></a></li>`).join('')}</ul></details>` : '';
  const status = act.key === 'active' ? '<strong class="ok">Active</strong>' : `<strong class="warn">${act.key === 'archived' ? 'Archived' : 'Inactive'}</strong>`;
  const warn = act.key === 'active' ? '' : `<p class="warn-box">${act.key === 'archived' ? 'This repository is archived, so it will not receive updates.' : 'This project has not been updated in over 12 months. It may be unmaintained.'} Review the source before installing.</p>`;
  const reportUrl = repo ? `https://github.com/${repo}/issues/new?template=report-link.yml&title=${encodeURIComponent('[Report] ' + app.id)}&app=${encodeURIComponent(app.id)}` : '';

  const prevScroll = modal.scrollTop;
  modal.innerHTML = `
    <div class="modal-bar"><span class="muted">App details</span><button type="button" class="icon-btn" data-close aria-label="Close" autofocus>&times;</button></div>
    <div class="modal-head">
      ${iconHTML(app, 'icon-lg')}
      <div class="modal-title">
        <h2>${esc(app.name)}</h2>
        <p class="by">by <a href="https://github.com/${esc(app.id.split('/')[0])}" target="_blank" rel="noopener noreferrer">${esc(app.id.split('/')[0])}</a> \u00b7 <a href="https://github.com/${esc(app.id)}" target="_blank" rel="noopener noreferrer">${esc(app.id)}</a></p>
        <div class="chips">${app.plat.map((p) => `<span class="chip plat-${p}">${PLATFORMS[p].label}</span>`).join('')}${act.html}</div>
      </div>
    </div>
    <div class="modal-dl">
      <select class="ver-select" data-mver aria-label="Version">${opts}</select>
      ${downloadButton(app.id, ver, asset)}
      <button class="icon-btn watch" type="button" data-watch aria-pressed="${watching}" aria-label="${watching ? 'Remove from' : 'Add to'} My Apps" title="${watching ? 'Remove from' : 'Add to'} My Apps">${STAR_SVG}</button>
    </div>
    ${watching ? statusLine(app) : ''}
    ${shots}
    <div class="section"><p>${esc(desc)}</p>${overview}${loading}</div>
    ${notes}
    <div class="section"><h3>Trust &amp; safety</h3>
      <div class="trust">
        <div class="trust-item"><span>Stars</span><strong>\u2605 ${fmtNum(app.stars)}</strong></div>
        <div class="trust-item"><span>License</span><strong>${esc(app.lic || 'Not stated')}</strong></div>
        <div class="trust-item"><span>Downloads</span><strong title="Total across the latest releases">${esc(dlLabel(app.dl).replace(' downloads', '') || '\u2014')}</strong></div>
        <div class="trust-item"><span>Last updated</span><strong title="${esc(fmtDate(app.pushed || app.rel))}">${timeAgo(app.pushed || app.rel)}</strong></div>
        <div class="trust-item"><span>Status</span>${status}</div>
      </div>
      ${warn}
      ${shaRow(app, ver, asset)}
      <div class="extras">
        <a class="btn small" href="${esc(ver.url)}" target="_blank" rel="noopener noreferrer">Verify source on GitHub</a>
        ${app.plat.includes('android') ? `<a class="btn small" href="obtainium://add/https://github.com/${esc(app.id)}">Add to Obtainium</a>` : ''}
        ${reportUrl ? `<a class="btn small" href="${esc(reportUrl)}" target="_blank" rel="noopener noreferrer">Report broken link</a>` : ''}
      </div>
      <p class="note">Direct download from official GitHub Releases \u2014 never re-hosted.</p>
    </div>
    ${others}${relatedRows(app)}`;
  modal.scrollTop = prevScroll;
}
function relatedRows(app) {
  const owner = app.id.split('/')[0];
  const sameOwner = (a) => a.id.split('/')[0].toLowerCase() === owner.toLowerCase();
  const more = state.apps.filter((a) => a !== app && sameOwner(a)).sort(byStars).slice(0, 10);
  const tags = new Set(app.tags || []);
  const similar = state.apps.filter((a) => a !== app && !sameOwner(a) && a.cat === app.cat)
    .map((a) => [a, (a.tags || []).filter((t) => tags.has(t)).length + (a.plat.some((p) => app.plat.includes(p)) ? 1 : 0)])
    .sort((x, y) => y[1] - x[1] || byStars(x[0], y[0])).slice(0, 10).map((x) => x[0]);
  const row = (title, list) => (list.length ? `<section class="section"><h3>${title}</h3><div class="shelf-row">${list.map(tileHTML).join('')}</div></section>` : '');
  return row(`More from ${esc(owner)}`, more) + row('Similar apps', similar);
}
async function openApp(id) {
  const app = state.byId.get(id);
  if (!app) { toast('That app is not in the catalog'); return; }
  const switching = modal.open && M.app && M.app !== app;   // opened from a Similar / More-from row
  M.app = app; M.detail = detailCache.get(id) || null; M.tag = state.sel[id] || null;
  renderModal();
  if (switching) modal.scrollTop = 0;
  if (!modal.open) modal.showModal();
  if (!M.detail) {
    try { const d = await fetchDetail(app); if (M.app === app) { M.detail = d; renderModal(); } }
    catch { if (M.app === app) { M.detail = { description: app.pitch, screenshots: [], releases: [] }; renderModal(); } }
  }
}
function routeHash() {
  const m = location.hash.match(/^#app=(.+)$/);
  if (m) openApp(decodeURIComponent(m[1]));
  else if (modal.open) modal.close();
}
modal.addEventListener('close', () => {
  if (/^#app=/.test(location.hash)) history.replaceState(null, '', location.pathname + location.search);
  M.app = null;
});
modal.addEventListener('click', (e) => {
  if (e.target === modal) { modal.close(); return; } // click on backdrop
  const t = e.target.closest('[data-close],[data-copy],[data-watch],[data-dl]');
  if (!t) return;
  if (t.hasAttribute('data-close')) modal.close();
  else if (t.hasAttribute('data-copy')) copyText(t.dataset.copy, 'SHA-256 copied');
  else if (t.hasAttribute('data-watch')) { toggleWatch(M.app.id); renderModal(); }
  else if (t.hasAttribute('data-dl')) { const tile = t.closest('.tile'); recordDownload(tile ? tile.dataset.id : M.app.id, t.dataset.tag); }
});
modal.addEventListener('change', (e) => {
  if (e.target.matches('[data-mver]')) {
    M.tag = e.target.value;
    state.sel[M.app.id] = M.tag;
    renderModal();
    const s = $('[data-mver]', modal); if (s) s.focus();
    refreshCard(M.app.id);
  }
});

/* ------------------------------------------------------------------ watchlist / downloads */
function toggleWatch(id) {
  if (state.watch.has(id)) state.watch.delete(id); else state.watch.add(id);
  store.set('gitstore.watch', [...state.watch]);
  toast(state.watch.has(id) ? 'Added to My Apps' : 'Removed from My Apps');
  if (state.view === 'mine') renderGrid(); else { refreshCard(id); renderMineBadge(); }
}
function recordDownload(id, tag) {
  state.dl[id] = { tag, at: Date.now() };
  store.set('gitstore.downloaded', state.dl);
  setTimeout(() => { if (state.watch.has(id)) refreshCard(id); renderMineBadge(); }, 0);
}

/* ------------------------------------------------------------------ live GitHub search fallback */
let liveTimer = 0;

// Fire-and-forget: tells the catalog what people looked for and did not find. Sends the search text only.
function logMiss(q) {
  if (!CONFIG.searchLogUrl || q.length > 40) return;
  try {
    fetch(CONFIG.searchLogUrl, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ q }),
      credentials: 'omit', referrerPolicy: 'no-referrer', keepalive: true,
    }).catch(() => {});
  } catch { /* logging is optional */ }
}
async function ghFetch(url) {
  const headers = { Accept: 'application/vnd.github+json' };
  if (state.token) headers.Authorization = 'Bearer ' + state.token;
  const res = await fetch(url, { headers });
  const remaining = res.headers.get('x-ratelimit-remaining');
  const reset = Number(res.headers.get('x-ratelimit-reset')) || 0;
  const retry = Number(res.headers.get('retry-after')) || 0;
  if ((res.status === 403 || res.status === 429) && (remaining === '0' || retry)) {
    const err = new Error('rate-limit');
    err.rateLimit = true;
    err.reset = reset ? reset * 1000 : Date.now() + (retry || 60) * 1000;
    throw err;
  }
  if (res.status === 401) throw new Error('GitHub rejected the saved token. Remove it in Settings.');
  if (!res.ok) throw new Error('GitHub returned HTTP ' + res.status);
  return res.json();
}
function cached(key) {
  const hit = store.get('gitstore.cache.' + key, null);
  return hit && Date.now() - hit.t < CONFIG.liveCacheHours * 3600e3 ? hit.v : null;
}
const cachePut = (key, v) => store.set('gitstore.cache.' + key, { t: Date.now(), v });

function renderRateLimit(q, reset) {
  const box = $('#live');
  box.hidden = false;
  clearInterval(liveTimer);
  const ghUrl = `https://github.com/search?q=${encodeURIComponent(q)}&type=repositories`;
  const draw = () => {
    const left = Math.max(0, Math.round((reset - Date.now()) / 1000));
    box.innerHTML = `<div class="live-msg"><h2>GitHub\u2019s free search limit was reached</h2>
      <p>${left > 0 ? `You can search again in <strong>${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}</strong>.` : 'You can search again now.'}</p>
      <p><a class="btn primary" href="${esc(ghUrl)}" target="_blank" rel="noopener noreferrer">Search on github.com</a>
      ${left === 0 ? '<button type="button" class="btn" data-live-search>Try again</button>' : ''}</p></div>`;
    if (left === 0) clearInterval(liveTimer);
  };
  draw();
  liveTimer = setInterval(draw, 1000);
}
function renderLive(q, items, fromCache) {
  const box = $('#live');
  box.hidden = false;
  const ghUrl = `https://github.com/search?q=${encodeURIComponent(q)}&type=repositories`;
  box.innerHTML = `<h2>GitHub results for \u201c${esc(q)}\u201d</h2>
    <p class="muted">${fromCache ? 'Saved from an earlier search. ' : ''}These repositories are not reviewed by GitStore. Check the source before installing.</p>
    ${items.length ? `<ul class="live-list">${items.map((r) => `<li class="live-card" data-full="${esc(r.full)}">
      <div class="live-main"><a href="${esc(safeUrl(r.url))}" target="_blank" rel="noopener noreferrer"><strong>${esc(r.full)}</strong></a>
      <p>${esc(r.desc || 'No description')}</p>
      <p class="meta"><span>\u2605 ${fmtNum(r.stars)}</span><span>${esc(r.lic || 'No license')}</span><span>Updated ${timeAgo(r.updated)}</span>${r.archived ? '<span class="chip warn">Archived</span>' : ''}</p>
      <div class="live-dl" data-slot></div></div>
      <div class="live-actions"><button type="button" class="btn small" data-live-releases>Load downloads</button>
      <a class="btn small" href="obtainium://add/${esc(safeUrl(r.url))}">Obtainium</a></div></li>`).join('')}</ul>`
      : '<p>No repositories found.</p>'}
    <p><a href="${esc(ghUrl)}" target="_blank" rel="noopener noreferrer">See more on github.com</a></p>`;
}
async function runLive(q) {
  q = q.trim();
  if (!q) return;
  logMiss(q);
  clearInterval(liveTimer);
  $('#live').hidden = false;
  $('#live').innerHTML = '<p class="muted">Searching GitHub\u2026</p>';
  const key = 'search.' + q.toLowerCase();
  const hit = cached(key);
  if (hit) { renderLive(q, hit, true); return; }
  try {
    const data = await ghFetch(`https://api.github.com/search/repositories?q=${encodeURIComponent(q + ' in:name,description,topics fork:false')}&sort=stars&order=desc&per_page=20`);
    const items = (data.items || []).map((r) => ({
      full: r.full_name, desc: r.description, stars: r.stargazers_count, lic: r.license && r.license.spdx_id,
      url: r.html_url, updated: r.pushed_at, archived: r.archived,
    }));
    cachePut(key, items);
    renderLive(q, items, false);
  } catch (e) {
    if (e.rateLimit) renderRateLimit(q, e.reset);
    else $('#live').innerHTML = `<div class="live-msg"><h2>Could not search GitHub</h2><p>${esc(e.message)}</p><p><a class="btn" href="https://github.com/search?q=${encodeURIComponent(q)}&type=repositories" target="_blank" rel="noopener noreferrer">Search on github.com</a></p></div>`;
  }
}
async function loadLiveReleases(full, slot, btn) {
  btn.disabled = true;
  slot.innerHTML = '<span class="muted">Loading\u2026</span>';
  try {
    const key = 'rel.' + full.toLowerCase();
    let list = cached(key);
    if (!list) {
      const raw = await ghFetch(`https://api.github.com/repos/${full}/releases?per_page=5`);
      list = [];
      for (const r of raw) {
        if (r.draft) continue;
        const assets = (r.assets || []).map((a) => ({ n: a.name, s: a.size, p: classifyName(a.name), a: archOf(a.name), u: a.browser_download_url })).filter((a) => a.p);
        if (assets.length) { list.push({ tag: r.tag_name, pre: r.prerelease, assets }); break; }
      }
      cachePut(key, list);
    }
    if (!list.length) { slot.innerHTML = '<span class="muted">No installable files in recent releases.</span>'; return; }
    const v = list[0];
    const best = pickAsset(v, state.os, state.arch);
    slot.innerHTML = `<p class="muted">${esc(v.tag)}${v.pre ? ' (pre-release)' : ''}</p><div class="live-files">${v.assets.slice(0, 8).map((a) =>
      `<a class="btn small${a === best ? ' primary' : ''}" href="${esc(safeUrl(a.u))}" rel="noopener">${esc(extLabel(a.n))} \u00b7 ${esc(a.a)}${a.s ? ' \u00b7 ' + fmtSize(a.s) : ''}</a>`).join('')}</div>`;
  } catch (e) {
    slot.innerHTML = e.rateLimit ? `<span class="muted">GitHub limit reached. Try again in ${Math.max(1, Math.round((e.reset - Date.now()) / 60000))} min.</span>` : `<span class="muted">${esc(e.message)}</span>`;
  } finally { btn.disabled = false; }
}

/* ------------------------------------------------------------------ theme / settings */
function applyTheme(mode) {
  if (mode) document.documentElement.dataset.theme = mode;
  else delete document.documentElement.dataset.theme;
}
function currentTheme() {
  return document.documentElement.dataset.theme || (matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark');
}

/* ------------------------------------------------------------------ events */
document.addEventListener('error', (e) => {
  const t = e.target;
  if (!t || t.tagName !== 'IMG') return;
  if (t.matches('.icon, .icon-lg, .icon-sm')) {
    if (t.dataset.fb) return;               // already the monogram, do not loop
    t.dataset.fb = '1';
    t.src = monogram(t.dataset.name);       // broken icon -> generated SVG monogram badge
  } else if (t.classList.contains('shot')) t.remove();
}, true);

grid.addEventListener('click', (e) => {
  const card = e.target.closest('.card');
  if (!card) return;
  const id = card.dataset.id;
  if (e.target.closest('[data-watch]')) toggleWatch(id);
  else if (e.target.closest('[data-dl]')) recordDownload(id, e.target.closest('[data-dl]').dataset.tag);
});
grid.addEventListener('change', (e) => {
  if (!e.target.matches('[data-ver]')) return;
  const card = e.target.closest('.card');
  state.sel[card.dataset.id] = e.target.value;
  refreshCard(card.dataset.id, '[data-ver]');
});
$('#cats').addEventListener('click', (e) => {
  const b = e.target.closest('[data-cat]');
  if (b) { state.cat = b.dataset.cat; refilter(); }
});
$('.seg').addEventListener('click', (e) => {
  const b = e.target.closest('[data-platform]');
  if (!b) return;
  state.platform = b.dataset.platform;
  $$('.seg button').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
  refilter();
});
function goHome() {
  state.q = ''; state.cat = 'all'; state.platform = 'all'; state.view = 'browse'; state.shelf = null;
  $('#q').value = '';
  $$('.seg button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.platform === 'all')));
  hideSuggest();
  refilter();
  window.scrollTo({ top: 0 });
}
$('#home').addEventListener('click', (e) => {
  const see = e.target.closest('[data-see-all]');
  if (see) { state.shelf = see.dataset.seeAll; refilter(); window.scrollTo({ top: 0 }); return; }
  const sc = e.target.closest('[data-scroll]');
  if (sc) {
    const row = sc.closest('.shelf').querySelector('.shelf-row');
    row.scrollBy({ left: Number(sc.dataset.scroll) * row.clientWidth * 0.8, behavior: 'smooth' });
    return;
  }
  const dl = e.target.closest('[data-dl]');
  if (dl) recordDownload(dl.closest('.tile').dataset.id, dl.dataset.tag);
});
$('#crumb').addEventListener('click', goHome);
$('.brand').addEventListener('click', (e) => { e.preventDefault(); goHome(); });
$('#sort').addEventListener('change', (e) => { state.sort = e.target.value; refilter(); });
$('#q').addEventListener('input', debounce((e) => { state.q = e.target.value.trim(); state.cat = 'all'; refilter(); }, 90));

/* ---- search suggestions (type-ahead) ---- */
const suggestBox = $('#suggest');
let sugItems = [];
let sugIdx = -1;
function hideSuggest() {
  suggestBox.hidden = true; sugIdx = -1;
  const q = $('#q');
  q.setAttribute('aria-expanded', 'false'); q.removeAttribute('aria-activedescendant');
}
function updateSuggest() {
  const tokens = $('#q').value.toLowerCase().split(/\s+/).filter(Boolean);
  if (!tokens.length) { hideSuggest(); return; }
  sugItems = state.apps.map((a) => [a, scoreApp(a, tokens)]).filter((x) => x[1] > 0)
    .sort((x, y) => y[1] - x[1] || byStars(x[0], y[0])).slice(0, 6).map((x) => x[0]);
  sugIdx = -1;
  if (!sugItems.length) { hideSuggest(); return; }
  suggestBox.innerHTML = sugItems.map((a, i) =>
    `<li role="option" id="sg-${i}" data-id="${esc(a.id)}" aria-selected="false">${iconHTML(a, 'icon-sm')}<span class="sg-name">${esc(a.name)}</span><span class="sg-sub">${esc(catName(a.cat))}</span></li>`).join('');
  suggestBox.hidden = false;
  $('#q').setAttribute('aria-expanded', 'true');
}
function moveSuggest(d) {
  if (suggestBox.hidden || !sugItems.length) return;
  sugIdx = (sugIdx + d + sugItems.length) % sugItems.length;
  $$('#suggest li').forEach((li, i) => { li.classList.toggle('active', i === sugIdx); li.setAttribute('aria-selected', String(i === sugIdx)); });
  $('#q').setAttribute('aria-activedescendant', 'sg-' + sugIdx);
}
$('#q').addEventListener('input', debounce(updateSuggest, 60));
$('#q').addEventListener('focus', updateSuggest);
$('#q').addEventListener('blur', () => setTimeout(hideSuggest, 120));
$('#q').addEventListener('keydown', (e) => {
  if (e.key === 'ArrowDown') { e.preventDefault(); moveSuggest(1); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); moveSuggest(-1); }
  else if (e.key === 'Escape') hideSuggest();
  else if (e.key === 'Enter' && sugIdx >= 0) { e.preventDefault(); location.hash = '#app=' + encodeURIComponent(sugItems[sugIdx].id); hideSuggest(); }
});
suggestBox.addEventListener('mousedown', (e) => e.preventDefault());   // keep focus in the input
suggestBox.addEventListener('click', (e) => {
  const li = e.target.closest('li');
  if (li) { location.hash = '#app=' + encodeURIComponent(li.dataset.id); hideSuggest(); }
});
$('#nav-mine').addEventListener('click', () => { state.view = state.view === 'mine' ? 'browse' : 'mine'; refilter(); });
moreBtn.addEventListener('click', () => { state.shown += CONFIG.pageSize; renderGrid(); });
$('#theme-btn').addEventListener('click', () => { const next = currentTheme() === 'dark' ? 'light' : 'dark'; applyTheme(next); store.set('gitstore.theme', next); });
$('#settings-btn').addEventListener('click', () => { $('#token').value = state.token; $('#settings').showModal(); });
$('#token-save').addEventListener('click', () => {
  state.token = $('#token').value.trim();
  if (state.token) store.set('gitstore.token', state.token); else store.del('gitstore.token');
  toast(state.token ? 'Token saved in this browser' : 'Token removed');
});
$('#data-clear').addEventListener('click', () => {
  store.keys().forEach((k) => store.del(k));
  state.token = ''; state.watch = new Set(); state.dl = {};
  $('#token').value = '';
  toast('Local data cleared');
  renderGrid();
});
$('#settings').addEventListener('click', (e) => { if (e.target === e.currentTarget) e.currentTarget.close(); });
document.addEventListener('click', (e) => {
  if (e.target.closest('[data-live-search]')) { runLive(state.q); return; }
  const rel = e.target.closest('[data-live-releases]');
  if (rel) { const li = rel.closest('.live-card'); loadLiveReleases(li.dataset.full, $('[data-slot]', li), rel); }
});
document.addEventListener('keydown', (e) => {
  if (e.key === '/' && !/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName) && !modal.open) { e.preventDefault(); $('#q').focus(); }
});
window.addEventListener('hashchange', routeHash);
if ('IntersectionObserver' in window) {
  new IntersectionObserver((entries) => { if (entries.some((x) => x.isIntersecting) && !moreBtn.hidden) moreBtn.click(); }, { rootMargin: '500px' }).observe(moreBtn);
}

/* ------------------------------------------------------------------ init */
async function init() {
  const savedTheme = store.get('gitstore.theme', null);
  if (savedTheme) applyTheme(savedTheme);
  // drop expired cache entries
  store.keys().filter((k) => k.startsWith('gitstore.cache.')).forEach((k) => {
    const v = store.get(k, null);
    if (!v || Date.now() - v.t > 6 * 3600e3) store.del(k);
  });
  const repo = siteRepo();
  if (repo) { const s = $('#submit'); s.href = `https://github.com/${repo}/issues/new?template=submit-app.yml`; s.hidden = false; }
  readUrl();
  grid.innerHTML = '<div class="card skeleton"></div>'.repeat(8);
  state.arch = await Promise.race([detectArch(state.os), new Promise((r) => setTimeout(() => r('x64'), 400))]);
  try {
    const res = await fetch(`${CONFIG.dataBase}/index.json`, { cache: 'no-cache' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    state.categories = data.categories || [];
    state.apps = (data.apps || []).filter((a) => a.v && a.v.length);
    state.apps.forEach((a) => { prep(a); state.byId.set(a.id, a); });
    state.generated = data.generated_at || '';
  } catch (err) {
    grid.innerHTML = '';
    $('#empty').hidden = false;
    $('#empty').innerHTML = `<h2>Could not load the catalog</h2><p>${esc(err.message)}. If you opened this file directly, serve the folder instead, for example <code>python -m http.server</code>, then visit http://localhost:8000.</p>`;
    return;
  }
  $('#generated').textContent = state.generated ? `Catalog of ${state.apps.length.toLocaleString()} apps, last synced ${timeAgo(state.generated)}.` : '';
  renderGrid();
  routeHash();
}

window.GitStore = { pickAsset, classifyName, archOf, extLabel, mdLite, fmtSize, fmtNum, timeAgo, scoreApp, dlLabel, monogram, SHELVES, state };
init();

/* Installable + offline-friendly: only on https or localhost, and only if the browser supports it. */
if ('serviceWorker' in navigator && (location.protocol === 'https:' || /^(localhost|127\.0\.0\.1)$/.test(location.hostname))) {
  window.addEventListener('load', () => { navigator.serviceWorker.register('sw.js').catch(() => { /* optional */ }); });
}
})();
