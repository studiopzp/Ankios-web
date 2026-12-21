import { fsrs, createEmptyCard, Rating } from 'https://cdn.jsdelivr.net/npm/ts-fsrs@4.7.1/+esm';

const SQL_BASE = 'https://cdn.jsdelivr.net/npm/sql.js@1.12.0/dist/';
const MJ_BASE = 'https://cdn.jsdelivr.net/npm/mathjax@3.2.2/es5';
const JQ_URL = 'https://cdn.jsdelivr.net/npm/jquery@3.7.1/dist/jquery.min.js';
const $ = id => document.getElementById(id);
const scheduler = fsrs();
const LABELS = ['Powtórz', 'Trudne', 'Dobre', 'Łatwe'];
const open = new Set();
let db, cards = [], models = new Map(), progress = new Map();
let profile = localStorage.profile || 'profil1', deck = '', current, back = false;
let typed = '', urls = [], seq = 0, frame, observer, mjUrl = '', jqUrl = '', busy = false;

const status = t => $('status').textContent = t;
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const plain = s => new DOMParser().parseFromString(String(s).replace(/<br\s*\/?>/gi, ' '), 'text/html').body.textContent;

/* IndexedDB */
const openDb = () => new Promise((ok, no) => {
  const r = indexedDB.open('fiszki', 1);
  r.onupgradeneeded = () => ['cards', 'models', 'media', 'progress'].forEach(s => r.result.createObjectStore(s));
  r.onsuccess = () => ok(r.result);
  r.onerror = () => no(r.error);
});
const tx = (store, mode, fn) => new Promise((ok, no) => {
  const t = db.transaction(store, mode), r = fn(t.objectStore(store));
  t.oncomplete = () => ok(r?.result);
  t.onerror = t.onabort = () => no(t.error);
});

const revive = f => ({ ...f, due: new Date(f.due), last_review: f.last_review ? new Date(f.last_review) : undefined });

async function load() {
  cards = await tx('cards', 'readonly', s => s.getAll());
  models = new Map((await tx('models', 'readonly', s => s.getAll())).map(m => [String(m.id), m]));
  const range = IDBKeyRange.bound(profile + ':', profile + ':\uffff');
  const rows = await tx('progress', 'readonly', s => s.getAll(range));
  progress = new Map(rows.map(r => [r.key, revive(r.fsrs)]));
  renderTree();
  next();
}

/* Import */
const MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', ogg: 'audio/ogg', wav: 'audio/wav', mp4: 'video/mp4', css: 'text/css', js: 'text/javascript',
  woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf' };

async function importApkg(file) {
  status('Rozpakowuję paczkę…');
  const zip = await JSZip.loadAsync(file);
  const entry = zip.file('collection.anki21') || (!zip.file('collection.anki21b') && zip.file('collection.anki2'));
  if (!entry) {
    if (zip.file('collection.anki21b')) throw new Error('Paczka używa nowego, skompresowanego formatu. W Anki wybierz Plik → Eksportuj → Paczka talii Anki (.apkg), zaznacz „Obsługuj starsze wersje Anki” i zaimportuj nowy plik.');
    throw new Error('W archiwum nie ma bazy kolekcji Anki.');
  }
  const SQL = await initSqlJs({ locateFile: f => SQL_BASE + f });
  const sql = new SQL.Database(await entry.async('uint8array'));
  const rows = q => sql.exec(q)[0]?.values || [];
  const [[modelJson, deckJson]] = rows('select models, decks from col');
  const newModels = JSON.parse(modelJson), decks = JSON.parse(deckJson);
  const newCards = rows('select c.id, c.did, c.odid, c.ord, n.mid, n.tags, n.flds from cards c join notes n on n.id=c.nid')
    .map(([id, did, odid, ord, mid, tags, flds]) => {
      const names = [...newModels[mid].flds].sort((a, b) => a.ord - b.ord).map(f => f.name);
      const values = flds.split('\x1f');
      return { id, ord, mid: String(mid), tags: tags.trim(), deck: decks[odid || did]?.name || 'Domyślna',
        fields: Object.fromEntries(names.map((n, i) => [n, values[i] || ''])) };
    });
  sql.close();
  const media = zip.file('media') ? JSON.parse(await zip.file('media').async('string')) : {};
  let done = 0;
  for (const [index, name] of Object.entries(media)) {
    const f = zip.file(index);
    if (!f) continue;
    const type = MIME[name.split('.').pop().toLowerCase()] || 'application/octet-stream';
    const blob = new Blob([await f.async('uint8array')], { type });
    await tx('media', 'readwrite', s => s.put(blob, name.normalize()));
    if (++done % 25 === 0) status(`Zapisuję multimedia: ${done}…`);
  }
  await tx('models', 'readwrite', s => { for (const [id, m] of Object.entries(newModels)) s.put({ ...m, id }, id); });
  await tx('cards', 'readwrite', s => { for (const c of newCards) s.put(c, c.id); });
  await tx('progress', 'readwrite', s => {
    for (const c of newCards) for (const p of ['profil1', 'profil2']) {
      const key = `${p}:${c.id}`;
      const r = s.add({ key, fsrs: createEmptyCard() }, key); // istniejące postępy zostają
      r.onerror = e => { e.preventDefault(); e.stopPropagation(); };
    }
  });
  navigator.storage?.persist?.();
  await load();
  status(`Zaimportowano karty: ${newCards.length}.`);
}

/* Drzewo talii */
const inDeck = c => !deck || c.deck === deck || c.deck.startsWith(deck + '::');
const isDue = c => progress.get(`${profile}:${c.id}`)?.due <= new Date();

function renderTree() {
  const root = { kids: new Map(), due: 0, all: 0 };
  for (const c of cards) {
    const due = isDue(c) ? 1 : 0;
    let node = root, path = '';
    root.all++; root.due += due;
    for (const name of c.deck.split('::')) {
      path += (path ? '::' : '') + name;
      if (!node.kids.has(name)) node.kids.set(name, { name, path, kids: new Map(), due: 0, all: 0 });
      node = node.kids.get(name);
      node.all++; node.due += due;
    }
  }
  const button = (n, name, path) => `<button class="deck${deck === path ? ' on' : ''}" data-deck="${esc(path)}"><span>${esc(name)}</span><small>${n.due} / ${n.all}</small></button>`;
  const branch = node => [...node.kids.values()].sort((a, b) => a.name.localeCompare(b.name, 'pl')).map(n => n.kids.size
    ? `<details data-path="${esc(n.path)}"${open.has(n.path) ? ' open' : ''}><summary>${button(n, n.name, n.path)}</summary>${branch(n)}</details>`
    : `<div class="leaf">${button(n, n.name, n.path)}</div>`).join('');
  $('tree').innerHTML = `<div class="leaf all">${button(root, 'Wszystkie talie', '')}</div>` + branch(root);
  for (const d of $('tree').querySelectorAll('details'))
    d.ontoggle = () => d.open ? open.add(d.dataset.path) : open.delete(d.dataset.path);
}

/* Szablony */
function cloze(text, ord, reveal) {
  const stack = [{ a: '', h: null }];
  const add = t => { const n = stack.at(-1); n.h === null ? n.a += t : n.h += t; };
  for (const tok of text.split(/(\{\{c\d+(?:,\d+)*::|\}\}|::)/)) {
    const m = tok.match(/^\{\{c([\d,]+)::$/);
    if (m) stack.push({ nums: m[1].split(',').map(Number), raw: tok, a: '', h: null });
    else if (tok === '}}' && stack.length > 1) {
      const n = stack.pop();
      add(n.nums.includes(ord) ? `<span class="cloze">${reveal ? n.a : `[${n.h || '...'}]`}</span>` : n.a);
    } else if (tok === '::' && stack.length > 1 && stack.at(-1).h === null) stack.at(-1).h = '';
    else add(tok);
  }
  while (stack.length > 1) { const n = stack.pop(); add(n.raw + n.a + (n.h === null ? '' : '::' + n.h)); }
  return stack[0].a;
}

function answersOf(text, ord) {
  const box = document.createElement('template');
  box.innerHTML = cloze(text, ord, true);
  return [...box.content.querySelectorAll('.cloze')].map(e => e.textContent).join(', ');
}

function renderSide(template, vars, card, reveal, ctx) {
  const block = /\{\{([#^])([^}]+)\}\}((?:(?!\{\{[#^])[\s\S])*?)\{\{\/\2\}\}/g;
  const filled = v => String(v || '').replace(/<(?!img|audio|video)[^>]*>|&nbsp;|\s/gi, '') !== '';
  let out = template, previous;
  do {
    previous = out;
    out = out.replace(block, (_, kind, key, body) => (filled(vars[key.trim()]) === (kind === '#')) ? body : '');
  } while (out !== previous);
  return out.replace(/\{\{([^}]+)\}\}/g, (_, tag) => {
    const parts = tag.trim().split(':'), name = parts.pop();
    if (name === 'FrontSide') return vars.FrontSide || '';
    let value = vars[name] ?? '';
    if (parts.includes('type')) {
      ctx.expected = parts.includes('cloze') ? answersOf(value, card.ord + 1) : plain(value).trim();
      return ctx.expected ? '@@TYPE@@' : '';
    }
    for (const f of parts.reverse()) {
      if (f === 'cloze') value = cloze(value, card.ord + 1, reveal);
      else if (f === 'text') value = esc(plain(value));
      else if (f === 'hint') value = filled(value) ? `<details class="hint"><summary>${esc(name)}</summary>${value}</details>` : '';
    }
    return value;
  });
}

function compare(a, b) {
  if (!a) return `<code class="typed">${esc(b)}</code>`;
  if (a.trim() === b) return `<code class="typed ok">${esc(b)}</code>`;
  const x = [...a], y = [...b];
  const L = Array.from({ length: x.length + 1 }, () => Array(y.length + 1).fill(0));
  for (let i = x.length - 1; i >= 0; i--) for (let j = y.length - 1; j >= 0; j--)
    L[i][j] = x[i] === y[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const mx = new Set(), my = new Set();
  for (let i = 0, j = 0; i < x.length && j < y.length;) {
    if (x[i] === y[j]) { mx.add(i++); my.add(j++); }
    else if (L[i + 1][j] >= L[i][j + 1]) i++; else j++;
  }
  const mark = (s, ok) => s.map((c, i) => `<span class="${ok.has(i) ? 'ok' : 'bad'}">${esc(c)}</span>`).join('');
  return `<code class="typed">${mark(x, mx)}<br>↓<br>${mark(y, my)}</code>`;
}

/* Multimedia */
async function replaceAsync(text, regex, fn) {
  const results = [];
  for (const m of text.matchAll(regex)) results.push(await fn(...m));
  return text.replace(regex, () => results.shift());
}

async function mediaUrl(ref, cache, depth = 0) {
  let name = ref.replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&quot;/g, '"');
  if (/^(https?:|data:|blob:|#|\/\/)/i.test(name) || depth > 3) return null;
  name = name.replace(/^\.\//, '');
  let decoded = name;
  try { decoded = decodeURIComponent(name); } catch {}
  for (const key of [name.normalize(), decoded.normalize()]) {
    if (cache.has(key)) return cache.get(key);
    let blob = await tx('media', 'readonly', s => s.get(key));
    if (!blob) continue;
    if (/\.css$/i.test(key)) blob = new Blob([await cssUrls(await blob.text(), cache, depth + 1)], { type: 'text/css' });
    const url = URL.createObjectURL(blob);
    urls.push(url); cache.set(key, url);
    return url;
  }
  return null;
}

async function cssUrls(text, cache, depth) {
  text = await replaceAsync(text, /@import\s+(["'])(.*?)\1/gi, async (all, q, ref) => {
    const u = await mediaUrl(ref, cache, depth); return u ? `@import "${u}"` : all;
  });
  return replaceAsync(text, /url\(\s*(["']?)([^"')]+)\1\s*\)/gi, async (all, q, ref) => {
    const u = await mediaUrl(ref, cache, depth); return u ? `url("${u}")` : all;
  });
}

async function localize(html, cache) {
  html = await replaceAsync(html, /\[sound:([^\]]+)\]/g, async (all, ref) => {
    const u = await mediaUrl(ref, cache); return u ? `<audio controls preload="metadata" src="${u}"></audio>` : esc(all);
  });
  html = await replaceAsync(html, /\b(src|href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+))/gi, async (all, attr, a, b, c) => {
    const u = await mediaUrl(a ?? b ?? c ?? '', cache); return u ? `${attr}="${u}"` : all;
  });
  return cssUrls(html, cache, 0);
}

/* Karta w iframe */
const dark = () => document.documentElement.dataset.theme === 'dark';
const bodyClass = () => dark() ? 'card nightMode night_mode' : 'card';

async function show(reveal) {
  const run = ++seq, card = current, model = models.get(card.mid);
  back = reveal;
  if (!reveal) typed = '';
  const tmpl = model.type === 1 ? model.tmpls[0] : model.tmpls.find(t => t.ord === card.ord) || model.tmpls[0];
  const vars = { ...card.fields, Tags: card.tags, Deck: card.deck, Subdeck: card.deck.split('::').pop(), Type: model.name, Card: tmpl.name };
  if (model.type === 1) vars['c' + (card.ord + 1)] = '1';
  const ctx = {};
  let html = renderSide(tmpl.qfmt, vars, card, false, ctx);
  if (reveal) html = renderSide(tmpl.afmt, { ...vars, FrontSide: html }, card, true, ctx);
  let first = true;
  html = html.replace(/@@TYPE@@/g, () => {
    if (!first) return '';
    first = false;
    return reveal ? compare(typed, ctx.expected) : '<input id="typeans" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="Wpisz odpowiedź">';
  }).replace(/\[\$\$?\]|\[latex\]/g, '\\(').replace(/\[\/\$\$?\]|\[\/latex\]/g, '\\)');

  urls.forEach(URL.revokeObjectURL); urls = [];
  const cache = new Map();
  html = await localize(html, cache);
  const css = await cssUrls(model.css || '', cache, 0);
  if (run !== seq) return;

  // W ramce 1vh zależy od jej wysokości, więc min-height w vh rozciągałoby ją bez końca.
  const screen = Math.max(320, innerHeight - 220);
  const fixVh = s => s.replace(/(\d*\.?\d+)[dsl]?vh\b/gi, (_, n) => Math.round(n * screen / 100) + 'px');
  html = html.replace(/(<style[^>]*>)([\s\S]*?)(<\/style>)|(\sstyle\s*=\s*")([^"]*)(")/gi,
    (_, a, b, c, d, e, f) => a ? a + fixVh(b) + c : d + fixVh(e) + f);

  const mathjax = JSON.stringify({ tex: { inlineMath: [['\\(', '\\)'], ['$', '$']], displayMath: [['\\[', '\\]'], ['$$', '$$']] },
    loader: { paths: { mathjax: MJ_BASE } }, svg: { fontCache: 'local' } });
  const doc = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{margin:0;padding:16px;font:20px/1.45 -apple-system,sans-serif;text-align:center;background:#fff;color:#000;overflow-wrap:anywhere}
body.nightMode{background:#22282d;color:#eee}img,video{max-width:100%;height:auto}audio{max-width:100%}.cloze{color:#0277bd;font-weight:700}.nightMode .cloze{color:#4fc3f7}
#typeans{width:100%;box-sizing:border-box;font-size:20px;padding:8px}.typed{white-space:pre-wrap}.ok{background:#2e7d32;color:#fff}.bad{background:#c62828;color:#fff}</style>
<style>${fixVh(css)}</style><style>html,body{height:auto!important;min-height:0!important}</style>
<script>window.pycmd=window.bridgeCommand=function(c){parent.postMessage({anki:String(c)},'*')};window.MathJax=${mathjax};</script>
<script src="${jqUrl || JQ_URL}"></script></head>
<body class="${bodyClass()}"><div id="qa">${html}</div>
<script>(function(){var t=document.getElementById('typeans');if(t){t.oninput=function(){parent.postMessage({typed:t.value},'*')};t.onkeydown=function(e){if(e.key==='Enter')pycmd('ans')}}})()</script>
${mjUrl ? `<script async src="${mjUrl}"></script>` : ''}</body></html>`;

  observer?.disconnect();
  const el = document.createElement('iframe');
  el.title = reveal ? 'Tył karty' : 'Przód karty';
  el.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms');
  el.onload = () => {
    if (el !== frame) return;
    const d = el.contentDocument;
    const fit = () => { el.style.height = Math.ceil(d.documentElement.getBoundingClientRect().height) + 'px'; };
    observer = new ResizeObserver(fit);
    observer.observe(d.body);
    d.addEventListener('load', fit, true);
    d.addEventListener('toggle', fit, true);
    fit(); setTimeout(fit, 300);
  };
  el.srcdoc = doc;
  frame = el;
  $('card').replaceChildren(el);
  $('show').hidden = reveal;
  $('ratings').hidden = !reveal;
  if (reveal) buttons();
}

/* Nauka */
function next() {
  seq++; observer?.disconnect(); busy = false;
  const now = Date.now(), state = c => progress.get(`${profile}:${c.id}`);
  const pool = cards.filter(c => inDeck(c) && state(c)).sort((a, b) => state(a).due - state(b).due);
  const due = pool.filter(c => state(c).due <= now);
  current = due.find(c => state(c).state !== 0) || due[0]
    || pool.find(c => (state(c).state === 1 || state(c).state === 3) && state(c).due - now < 20 * 60000);
  $('show').hidden = $('ratings').hidden = true;
  if (current) return show(false);
  $('card').innerHTML = `<p>${cards.length ? 'Na teraz wszystko powtórzone.' : 'Zaimportuj plik .apkg, aby zacząć naukę.'}</p>`;
}

function interval(ms) {
  const min = ms / 60000, days = min / 1440;
  if (min < 60) return `${Math.max(1, Math.round(min))} min`;
  if (days < 1) return `${Math.round(min / 60)} godz.`;
  if (days < 30) return `${Math.round(days)} d`;
  if (days < 365) return `${Math.round(days / 30)} mies.`;
  return `${(days / 365).toLocaleString('pl', { maximumFractionDigits: 1 })} r.`;
}

function buttons() {
  const now = new Date(), result = scheduler.repeat(progress.get(`${profile}:${current.id}`), now);
  $('ratings').innerHTML = [Rating.Again, Rating.Hard, Rating.Good, Rating.Easy].map((r, i) =>
    `<button class="r${i + 1}" data-ease="${i + 1}"><small>${interval(result[r].card.due - now)}</small>${LABELS[i]}</button>`).join('');
}

async function rate(ease) {
  if (!current || !back || busy) return;
  busy = true;
  const key = `${profile}:${current.id}`;
  const rating = [Rating.Again, Rating.Hard, Rating.Good, Rating.Easy][ease - 1];
  const state = scheduler.repeat(progress.get(key), new Date())[rating].card;
  try {
    await tx('progress', 'readwrite', s => s.put({ key, fsrs: state }, key));
    progress.set(key, state);
    renderTree(); next();
  } catch (e) { busy = false; status('Nie udało się zapisać oceny: ' + e.message); }
}

/* Zdarzenia */
const reveal = () => { if (current && !back) show(true); };
$('show').onclick = reveal;
$('ratings').onclick = e => { const b = e.target.closest('[data-ease]'); if (b) rate(+b.dataset.ease); };
$('tree').onclick = e => {
  const b = e.target.closest('[data-deck]');
  if (!b) return;
  e.preventDefault();
  deck = b.dataset.deck; renderTree(); next();
};
addEventListener('message', e => {
  if (!frame || e.source !== frame.contentWindow) return;
  if (typeof e.data?.typed === 'string') typed = e.data.typed;
  const cmd = e.data?.anki;
  if (cmd === 'ans') reveal();
  else if (/^ease[1-4]$/.test(cmd)) rate(+cmd[4]);
});

const media = matchMedia('(prefers-color-scheme: dark)');
function theme() {
  const choice = $('theme').value;
  localStorage.theme = choice;
  const value = choice === 'auto' ? (media.matches ? 'dark' : 'light') : choice;
  document.documentElement.dataset.theme = value;
  document.querySelector('meta[name=theme-color]').content = value === 'dark' ? '#15191c' : '#f3f5f7';
  if (frame?.contentDocument?.body) {
    const list = frame.contentDocument.body.classList;
    list.add('card');
    list.toggle('nightMode', dark());
    list.toggle('night_mode', dark());
  }
}
$('theme').value = localStorage.theme || 'auto';
$('theme').onchange = media.onchange = theme;
theme();

$('profile').value = profile;
$('profile').onchange = e => { profile = localStorage.profile = e.target.value; load(); };

const pick = (id, fn) => $(id).onchange = async e => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try { await fn(file); } catch (err) { status('Błąd importu: ' + err.message); }
};
pick('apkg', importApkg);
pick('json', async file => {
  const data = JSON.parse(await file.text());
  if (!data.karty) throw new Error('To nie jest plik postępów.');
  const known = new Set(await tx('progress', 'readonly', s => s.getAllKeys()));
  const match = Object.entries(data.karty).filter(([k, f]) => known.has(k) && !isNaN(Date.parse(f.due)));
  await tx('progress', 'readwrite', s => { for (const [key, f] of match) s.put({ key, fsrs: revive(f) }, key); });
  await load();
  status(`Zaktualizowano karty: ${match.length}.`);
});
$('serverBtn').onclick = async () => {
  const button = $('serverBtn');
  button.disabled = true;
  try {
    const list = await fetch('./talie/lista.json', { cache: 'no-store' });
    if (!list.ok) throw new Error('Brak pliku talie/lista.json.');
    const names = await list.json();
    for (const name of names) {
      status(`Pobieram: ${name}…`);
      const response = await fetch('./talie/' + encodeURIComponent(name), { cache: 'no-store' });
      if (!response.ok) throw new Error(`Nie znaleziono pliku talie/${name}.`);
      await importApkg(await response.blob());
    }
    status(`Wczytano paczki: ${names.length}.`);
  } catch (e) { status('Błąd pobierania: ' + e.message); }
  button.disabled = false;
};
$('exportBtn').onclick = () => {
  const data = { profil: profile, karty: Object.fromEntries(progress) };
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([JSON.stringify(data)], { type: 'application/json' }));
  a.download = `postep-${profile}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
};

/* Ikona iOS, Service Worker, start */
const icon = document.createElement('canvas');
icon.width = icon.height = 180;
const g = icon.getContext('2d');
g.fillStyle = '#0277bd'; g.fillRect(0, 0, 180, 180);
g.fillStyle = '#fff'; g.fillRect(35, 50, 110, 80);
$('touchIcon').href = icon.toDataURL();

if ('serviceWorker' in navigator)
  navigator.serviceWorker.register('./sw.js').catch(e => status('Tryb offline niedostępny: ' + e.message));

try {
  const response = await fetch(MJ_BASE + '/tex-svg.js');
  if (response.ok) mjUrl = URL.createObjectURL(await response.blob());
} catch { status('MathJax niedostępny bez internetu.'); }
try {
  const response = await fetch(JQ_URL);
  if (response.ok) jqUrl = URL.createObjectURL(await response.blob());
} catch { status('jQuery niedostępne bez internetu.'); }
try { db = await openDb(); await load(); }
catch (e) { status('Nie można otworzyć pamięci lokalnej: ' + e.message); }
