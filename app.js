'use strict';
/* Surveyor's Little Helper, iteration 1.
   GPS -> section -> surveys nearby. No libraries; all geometry runs on the phone. */

const VERSION = 'SLH-v0.26';
const ZOOM = { min: 0.004, max: 1.5 };   // zoom-out cap (pixels per meter). Lower min = can zoom out farther; raise the reach when more counties are loaded.
const CFG = window.SLH_CONFIG || {};
const MI = 1609.344;          // meters per mile
const FT = 3.28084;           // feet per meter
const CENTER = { lat: 42.6, lon: -97.65 };   // middle of Cedar/Knox, used before a location exists
const PAGE = 100;
const NUDGE = 20;               // px: how far a count circle steps aside from the map-center crosshair (diagonal)
const NGS_SINCE = [0, 1960, 1980, 1990, 2000, 2010, 2020];   // 0 = any (unknown years included)
const NS = 'http://www.w3.org/2000/svg';
const $ = id => document.getElementById(id);

const state = {
  loc: null,            // {lat, lon, acc, source}
  mode: 'gps',          // 'gps' | 'manual'
  radiusIdx: 0,         // 0 = current section only, then 1/4-mile steps
  tab: 'map',
  filters: { ls: new Set(), sub: new Set(), y0: null, y1: null, sec: null },
  sort: 'near',
  pickMode: false,
  shown: PAGE,
  selected: null,       // section key tapped on the map
  gpsMsg: '',
  ready: false,
  gps: null,            // latest real GPS fix, kept even when searching from the map center
  center: false,        // search from map center instead of GPS
  basemap: ['sections', 'map', 'sat'].includes(store('slhBase2')) ? store('slhBase2') : 'map',
  ngs: store('slhNgs') === '1',
  cor: store('slhCor') === '1',          // SSO PLSS corners (yellow squares)
  ngsMin: Math.max(0, Math.min(6, +store('slhNgsMin') || 0)),   // index into NGS_SINCE: hide marks not recovered since that year
  glo: store('slhGlo') !== '0',          // GLO plats (original survey plats, 1800s)
  blm: store('slhBlm') !== '0',          // BLM resurvey plats
  sso: store('slhSso') !== '0',          // State Surveyor's Office surveys, notes and resurveys
  secInTown: store('slhSecInTown') === '1',   // inside a town: also list section surveys and plats (off = town surveys only)
  townSv: store('slhTownSv') === '1',    // include surveys filed by town (no section)
  names: store('slhNames') === '1',      // show surveyor last names
  roads: store('slhRoads') !== '0',        // road lines and big road names
  towns: store('slhTown') !== '0',        // town shading, outlines and names
  cty: store('slhCty') !== '0',          // county lines, labels and neighbor tint
  selMark: null,
  goOpen: false, allCty: false, enteredTxt: '',
  gpsBlocked: false,    // location permission turned off for this site/app
};
const D = { sections: [], byKey: new Map(), surveys: [], bySec: new Map(), roster: {}, meta: {}, townships: [], cities: [], towns: [], counties: [], states: [], marks: null, townSv: new Map(), roads: [], platBySec: new Map(), nPlats: 0, yMin: 1995, yMax: 2026,
  index: null, loaded: new Set(), loading: new Map(), failed: new Map(), surveyById: new Map(), platById: new Map(), unmappedKeys: new Set(), hasRoads: false, saving: new Set(), saveFail: new Map(), saveErr: '' };
let V = null;           // last computed view
let watchId = null;

/* ---------- small helpers ---------- */
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const keyOf = (twp, rge, dir, sec) => `${+twp}-${+rge}-${dir}-${+sec}`;
const secLabel = s => `S${s.sec}-T${s.twp}N-R${s.rge}${s.dir}`;
const trLabel = (twp, rge, dir) => `T${+twp}N R${+rge}${dir}`;
function store(k, v) { try { if (v === undefined) return localStorage.getItem(k); localStorage.setItem(k, v); } catch (e) { return null; } }

// Slider stops, equal spacing on the slider: current section, then 1/4 mi steps to 2 mi,
// 1/2 mi steps to 6 mi, and 1 mi steps to 10 mi.
const RADII = [0, 0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3, 3.5, 4, 4.5, 5, 5.5, 6, 7, 8, 9, 10];
function radiusMeters(idx) { return RADII[idx] * MI; }
function radiusText(idx) {
  if (idx === 0) return 'Current section only';
  const mi = RADII[idx], whole = Math.floor(mi), frac = mi - whole;
  const sym = { 0: '', 0.25: '¼', 0.5: '½', 0.75: '¾' }[frac];
  const num = (whole ? whole : '') + sym;
  return `${num} ${mi <= 1 ? 'mile' : 'miles'}`;
}
function fmtDate(iso) {
  if (!iso) return 'No date';
  const d = new Date(iso + 'T00:00:00');
  return d.toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });
}
function lsLabel(ls) {
  if (ls === 'BLM') return 'BLM';
  const n = state.names && D.roster[ls];
  return n ? `${ls} · ${n}` : `${ls}`;
}
function fmtDist(m) {
  const mi = m / MI;
  return mi < 0.1 ? 'under 0.1 mi' : `${mi.toFixed(1)} mi`;
}

/* ---------- geometry (everything in meters around a reference point) ---------- */
function makeProj(lat0, lon0) {
  const ky = Math.PI / 180 * 6371008.8;
  const kx = ky * Math.cos(lat0 * Math.PI / 180);
  return { kx, ky, lat0, lon0, fwd: (lon, lat) => [(lon - lon0) * kx, (lat - lat0) * ky], inv: (x, y) => [lon0 + x / kx, lat0 + y / ky] };
}
function pip(x, y, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0], yi = ring[i][1], xj = ring[j][0], yj = ring[j][1];
    if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
function segDist(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay, l = dx * dx + dy * dy;
  let t = l ? ((px - ax) * dx + (py - ay) * dy) / l : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}
function inPolys(x, y, pp) {
  for (const poly of pp) {
    if (!pip(x, y, poly[0])) continue;
    let hole = false;
    for (let h = 1; h < poly.length; h++) if (pip(x, y, poly[h])) { hole = true; break; }
    if (!hole) return true;
  }
  return false;
}
function distToPolys(x, y, pp) {
  let d = Infinity;
  for (const poly of pp) for (const ring of poly)
    for (let i = 0; i < ring.length - 1; i++) {
      const v = segDist(x, y, ring[i][0], ring[i][1], ring[i + 1][0], ring[i + 1][1]);
      if (v < d) d = v;
    }
  return d;
}

/* ---------- data ---------- */
async function loadData() {
  const get = u => fetch(u, { cache: 'no-cache' }).then(r => { if (!r.ok) throw new Error(u + ' ' + r.status); return r.json(); });
  const [idx, ros, twp, cty, sts, plc, cit] = await Promise.all([
    get('data/index.json'),                         // which counties exist, how big, which townships they hold
    get('data/surveyors.json').catch(() => ({})),
    get('data/townships.json').catch(() => null),
    get('data/counties.json').catch(() => null),
    get('data/states.json').catch(() => null),      // optional: neighboring states, used for lines and name tags
    get('data/places.json').catch(() => null),      // optional: incorporated places (towns)
    get('data/cities.json').catch(() => null),      // optional: surveys filed by town and subdivision
  ]);
  D.index = idx; D.hasRoads = !!idx.roads;
  D.indexBy = new Map(idx.counties.map(c => [c.name, c]));
  D.yMin = idx.yMin; D.yMax = idx.yMax;
  D.roster = ros || {};
  for (const f of (twp && twp.features) || []) {
    const polys = f.type === 'Polygon' ? [f.coords] : f.coords;
    let a = 1e9, b = 1e9, c = -1e9, d = -1e9;
    for (const poly of polys) for (const p of poly[0]) {
      if (p[0] < a) a = p[0]; if (p[0] > c) c = p[0]; if (p[1] < b) b = p[1]; if (p[1] > d) d = p[1];
    }
    const t = { name: f.name.replace(/^(.+) city$/i, 'City of $1'), county: f.county, polys, bbox: [a, b, c, d] };
    D.townships.push(t);
    if (/^City of /.test(t.name)) D.cities.push(t);
  }
  for (const f of (cty && cty.features) || []) {
    const polys = f.type === 'Polygon' ? [f.coords] : f.coords;
    let a = 1e9, b = 1e9, c = -1e9, d = -1e9;
    for (const poly of polys) for (const p of poly[0]) {
      if (p[0] < a) a = p[0]; if (p[0] > c) c = p[0]; if (p[1] < b) b = p[1]; if (p[1] > d) d = p[1];
    }
    D.counties.push({ name: f.name, polys, bbox: [a, b, c, d] });
  }
  for (const f of (plc && plc.features) || []) {
    const polys = f.type === 'Polygon' ? [f.coords] : f.coords;
    let a = 1e9, b = 1e9, c = -1e9, d = -1e9;
    for (const poly of polys) for (const p of poly[0]) {
      if (p[0] < a) a = p[0]; if (p[0] > c) c = p[0]; if (p[1] < b) b = p[1]; if (p[1] > d) d = p[1];
    }
    D.towns.push({ name: f.name, polys, bbox: [a, b, c, d], pop: f.pop || 0 });
  }
  if (!D.towns.length) for (const c of D.cities) D.towns.push({ name: c.name.replace(/^City of /, ''), polys: c.polys, bbox: c.bbox, pop: 0 });
  for (const f of (sts && sts.features) || []) {
    const polys = f.type === 'Polygon' ? [f.coords] : f.coords;
    D.states.push({ name: f.name, polys });
  }
  const title = t => t.toLowerCase().replace(/\b([a-z])/g, c => c.toUpperCase()).replace(/\bMc([a-z])/g, (m, c) => 'Mc' + c.toUpperCase());
  for (const r of (cit && cit.surveys) || []) {
    const a = r.id.split('-')[0];
    const sv = { id: r.id, date: r.date, ls: r.ls, locations: [], keys: [], town: r.town, sub: title(r.sub || ''), block: r.block, lot: r.lot,
      sheets: [{ page: '1', id: r.id, pdf: `https://sso.nebraska.gov/pdf/repos/${a}/${r.id}.pdf`, thumb: `https://sso.nebraska.gov/pdf/repos/${a}/t_${r.id}.jpg` }] };
    if (!D.townSv.has(r.town)) D.townSv.set(r.town, []);
    D.townSv.get(r.town).push(sv);
    D.nTownSv = (D.nTownSv || 0) + 1;
  }
  D.meta = { collected: idx.collected };
  await ensureCounties(defaultCounties());
  verifySaved();
}

/* ---------- county files: loaded when a search needs them, never twice ---------- */
function defaultCounties() {                      // before a location exists: all counties if few, else the one at the centre
  const all = D.index.counties.map(c => c.name);
  if (all.length <= 4) return all;
  return [countyAt(CENTER.lon, CENTER.lat) || nearCounty(CENTER.lon, CENTER.lat, 50) || all[0]];
}
function ensureCounties(names) {
  return Promise.all(names.map(n => {
    if (D.loaded.has(n)) return null;
    if (D.loading.has(n)) return D.loading.get(n);
    const e = D.indexBy.get(n); if (!e) return null;
    setLoadPill();
    const pr = fetchCounty(e)
      .then(j => { ingestCounty(j); D.loaded.add(n); D.failed.delete(n); markUsed([n]); })
      .catch(err => { D.failed.set(n, Date.now()); throw err; })
      .finally(() => { D.loading.delete(n); setLoadPill(); });
    D.loading.set(n, pr);
    setLoadPill();
    return pr;
  }));
}
/* ---------- saved counties: county files kept on the phone (Cache Storage); checked counties stay, the 6 most recently used others rotate ---------- */
const SAVE_KEY = 'slhSaved', CACHE = 'slh-counties', AUTO_SLOTS = 6;
const canSave = () => typeof caches !== 'undefined' && !!caches.open;
function savedMap() { try { return JSON.parse(store(SAVE_KEY) || '{}') || {}; } catch (e) { return {}; } }
function putSaved(m) { store(SAVE_KEY, JSON.stringify(m)); }
const verOf = e => `${e.bytes}|${D.index.collected}`;
const urlOf = e => 'data/' + e.file;
async function fetchCounty(e) {
  const sv = savedMap()[e.name];
  if (canSave() && sv && sv.v === verOf(e)) {                       // already on this phone and still current
    try {
      const c = await caches.open(CACHE), r = await c.match(urlOf(e));
      if (r) { const j = await r.json(); return j; }
    } catch (err) { /* fall through to the network */ }
  }
  const r = await fetch(urlOf(e), { cache: 'no-cache' });
  if (!r.ok) throw new Error(e.file + ' ' + r.status);
  const copy = r.clone(), j = await r.json();
  if (canSave()) saveCounty(e, copy).catch(err => { D.saveErr = String((err && err.message) || err); refreshOfflineUi(); });   // the county still works, it just isn't kept
  return j;
}
async function saveCounty(e, resp) {
  const c = await caches.open(CACHE);
  await c.put(urlOf(e), resp);
  const m = savedMap(), fresh = !m[e.name];
  m[e.name] = { pin: fresh ? false : !!m[e.name].pin, t: Date.now(), v: verOf(e) };
  putSaved(m);
  await enforceRotation();
  D.saveErr = '';
  if (fresh && savedMap()[e.name] && !savedMap()[e.name].pin) toast(`Saving ${e.name} County to this phone`);
  refreshOfflineUi();
}
function refreshOfflineUi() { renderOfflineSum(); if ($('offline') && !$('offline').classList.contains('hidden')) renderOffline(); }
/* a county can be open in memory without being saved (after "Clear saved counties", or once it rotated out): save it when a search touches it */
let lastSaveCheck = 0;
function ensureSaved(names) {
  if (!canSave() || Date.now() - lastSaveCheck < 2000) return;
  lastSaveCheck = Date.now();
  const m = savedMap();
  for (const n of names) if (D.loaded.has(n) && !m[n]) trySave(D.indexBy.get(n));
}
function trySave(e) {
  if (!e || D.saving.has(e.name)) return;
  const f = D.saveFail.get(e.name); if (f && Date.now() - f < 60000) return;      // after a failure, wait a minute before trying again
  D.saving.add(e.name);
  fetch(urlOf(e), { cache: 'no-cache' })
    .then(r => { if (!r.ok) throw new Error('server answered ' + r.status); return saveCounty(e, r); })
    .then(() => D.saveFail.delete(e.name))
    .catch(err => { D.saveFail.set(e.name, Date.now()); D.saveErr = String((err && err.message) || err); })
    .finally(() => { D.saving.delete(e.name); refreshOfflineUi(); });
}
async function verifySaved() {                    // forget counties the browser has quietly removed from its storage
  if (!canSave()) return;
  const gone = [];
  try {
    const c = await caches.open(CACHE);
    for (const k of Object.keys(savedMap())) { const e = D.indexBy.get(k); if (!e || !(await c.match(urlOf(e)))) gone.push(k); }
  } catch (err) { return; }
  if (gone.length) { const m = savedMap(); for (const k of gone) delete m[k]; putSaved(m); }       // re-read first, so a save that finished meanwhile is kept
  refreshOfflineUi();
}
async function enforceRotation() {
  const m = savedMap();
  const autos = Object.keys(m).filter(k => !m[k].pin).sort((a, b) => m[b].t - m[a].t);
  for (const k of autos.slice(AUTO_SLOTS)) {
    delete m[k];
    const e = D.indexBy.get(k);
    try { if (e) await (await caches.open(CACHE)).delete(urlOf(e)); } catch (err) { /* ignore */ }
  }
  putSaved(m);
}
let lastUsedWrite = 0;
function markUsed(names, force) {                   // counties a search touches count as "recently used"
  if (!force && Date.now() - lastUsedWrite < 60000) return;
  const m = savedMap(); let ch = false;
  for (const n of names) if (m[n] && Date.now() - m[n].t > 1000) { m[n].t = Date.now(); ch = true; }
  if (ch) { putSaved(m); lastUsedWrite = Date.now(); }
}
async function setPinned(name, on) {
  const e = D.indexBy.get(name); if (!e) return;
  if (!canSave()) { toast("This browser can't keep county data."); renderOffline(); return; }
  let m = savedMap();
  if (on) {
    if (!m[name]) {                                   // not on the phone yet: download and keep it
      try { const r = await fetch(urlOf(e), { cache: 'no-cache' }); if (!r.ok) throw new Error(r.status); await saveCounty(e, r); }
      catch (err) { toast('Could not save ' + name + ' County. Check your connection.'); renderOffline(); return; }
    }
    m = savedMap();
    if (m[name]) { m[name].pin = true; m[name].t = Date.now(); putSaved(m); }
    try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist(); } catch (err) { /* ignore */ }
  } else if (m[name]) { m[name].pin = false; putSaved(m); await enforceRotation(); }
  renderOffline(); renderOfflineSum();
}
const NE_COUNTIES = ['Adams','Antelope','Arthur','Banner','Blaine','Boone','Box Butte','Boyd','Brown','Buffalo','Burt','Butler','Cass','Cedar','Chase','Cherry','Cheyenne','Clay','Colfax','Cuming','Custer','Dakota','Dawes','Dawson','Deuel','Dixon','Dodge','Douglas','Dundy','Fillmore','Franklin','Frontier','Furnas','Gage','Garden','Garfield','Gosper','Grant','Greeley','Hall','Hamilton','Harlan','Hayes','Hitchcock','Holt','Hooker','Howard','Jefferson','Johnson','Kearney','Keith','Keya Paha','Kimball','Knox','Lancaster','Lincoln','Logan','Loup','Madison','McPherson','Merrick','Morrill','Nance','Nemaha','Nuckolls','Otoe','Pawnee','Perkins','Phelps','Pierce','Platte','Polk','Red Willow','Richardson','Rock','Saline','Sarpy','Saunders','Scotts Bluff','Seward','Sheridan','Sherman','Sioux','Stanton','Thayer','Thomas','Thurston','Valley','Washington','Wayne','Webster','Wheeler','York'];
function renderOfflineSum() {
  const el = $('offSum'); if (!el) return;
  const m = savedMap(), n = Object.keys(m).length;
  el.textContent = !canSave() ? 'Not available in this browser' : n ? `${n} saved` : 'None saved yet';
}
function renderOffline() {
  const w = !canSave() ? "This browser can't keep county data on the phone, so counties download each time." : D.saveErr ? `Counties could not be saved on this phone (${D.saveErr}). They still work, but they download each time.` : '';
  $('oWarn').textContent = w; $('oWarn').classList.toggle('hidden', !w);
  const m = savedMap(), have = new Set(D.index.counties.map(c => c.name));
  const mb = b => (b / 1048576).toFixed(1) + ' MB';
  const d0 = (D.index.collected || '').slice(0, 10);
  const day = d0 ? new Date(d0 + 'T12:00:00').toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) : '';
  const row = c => {
    const sv = m[c.name], txt = sv ? (sv.pin ? 'Kept' : 'Saved automatically') : 'Not saved';
    return `<label class="orow"><input type="checkbox" data-c="${esc(c.name)}" class="${sv ? (sv.pin ? 'kept' : 'auto') : ''}"${sv ? ' checked' : ''}${canSave() ? '' : ' disabled'}><span>${esc(c.name)}<small>${txt} · ${mb(c.bytes)} · collected ${esc(day)}</small></span></label>`;
  };
  const rest = NE_COUNTIES.filter(n => !have.has(n));
  const head = t => rest.length && D.index.counties.length ? `<div class="ohead">${t}</div>` : '';          // headings only while some counties are still missing
  $('oList').innerHTML = head('Available') + D.index.counties.slice().sort((a, b) => a.name.localeCompare(b.name)).map(row).join('') +
    (rest.length ? head('Not available yet') + rest.map(n => `<div class="orow dis"><span>${esc(n)}<small>Not available yet</small></span></div>`).join('') : '');
  $('oClear').classList.toggle('hidden', !Object.keys(m).length);
}
async function clearSaved() {
  if (!confirm('Remove all saved county data from this phone? Counties are downloaded again when you need them.')) return;
  try { await caches.delete(CACHE); } catch (e) { /* ignore */ }
  putSaved({}); renderOffline(); renderOfflineSum(); toast('Saved counties cleared');
}
function requestCounties(names) {                 // used while searching: draw what is loaded now, redraw when the rest arrives
  const todo = names.filter(n => D.indexBy.has(n) && !D.loaded.has(n) && !D.loading.has(n) && !(D.failed.has(n) && Date.now() - D.failed.get(n) < 15000));
  if (!todo.length) return;
  ensureCounties(todo).then(() => refresh(), () => { toast('Could not load ' + todo.join(', ') + ' County. Check your connection.'); refresh(); });
}
function setLoadPill() {
  const el = $('loadPill'); if (!el) return;
  const n = [...D.loading.keys()];
  el.textContent = n.length ? `Loading ${n.join(', ')} County…` : '';
  el.classList.toggle('hidden', !n.length);
}
function ingestCounty(j) {
  const cn = j.name;
  for (const s of j.sections) {
    const key = keyOf(s.twp, s.rge, s.dir, s.sec);
    if (D.byKey.has(key)) continue;
    const polys = s.type === 'Polygon' ? [s.coords] : s.coords;
    let a = 1e9, b = 1e9, c = -1e9, d = -1e9;
    for (const poly of polys) for (const p of poly[0]) {
      if (p[0] < a) a = p[0]; if (p[0] > c) c = p[0]; if (p[1] < b) b = p[1]; if (p[1] > d) d = p[1];
    }
    const o = { key, twp: +s.twp, rge: +s.rge, dir: s.dir, sec: +s.sec, polys, bbox: [a, b, c, d], county: cn };
    D.sections.push(o); D.byKey.set(key, o);
  }
  // surveys: a survey that touches two counties is in both files; keep one copy and attach it to every section now known
  for (const raw of j.surveys) {
    let sv = D.surveyById.get(raw.id);
    if (!sv) {
      sv = raw;
      const keys = new Set();
      for (const loc of sv.locations) for (const n of loc.sections) keys.add(keyOf(loc.twp, loc.rge, loc.dir, n));
      sv.keys = [...keys]; sv.att = new Set();
      D.surveyById.set(sv.id, sv); D.surveys.push(sv);
    }
    for (const k of sv.keys) {
      if (sv.att.has(k) || !D.byKey.has(k)) continue;
      sv.att.add(k);
      if (!D.bySec.has(k)) D.bySec.set(k, []);
      D.bySec.get(k).push(sv);
    }
  }
  for (const k of j.unmapped || []) D.unmappedKeys.add(k);
  for (const r of j.roads || []) {
    let a = 1e9, b = 1e9, c = -1e9, d = -1e9;
    for (let i = 0; i < r.c.length; i += 2) { const x = r.c[i], y = r.c[i + 1]; if (x < a) a = x; if (x > c) c = x; if (y < b) b = y; if (y > d) d = y; }
    D.roads.push({ t: r.t, n: r.n || '', h: r.h || '', k: r.k || '', c: r.c, bb: [a, b, c, d] });
  }
  buildPlats(j.plats, D.index.plats.base);
  D.meta.nSections = D.sections.length; D.meta.nSurveys = D.surveys.length; D.meta.unmapped = D.unmappedKeys.size;
}

/* ---------- plats: GLO and BLM plats cover a whole township, SSO surveys name their sections ---------- */
function rangeText(a) {
  const out = []; let i = 0;
  while (i < a.length) { let j = i; while (j + 1 < a.length && a[j + 1] === a[j] + 1) j++; out.push(j > i + 1 ? `${a[i]}-${a[j]}` : a.slice(i, j + 1).join(', ')); i = j + 1; }
  return out.join(', ');
}
function buildPlats(plt, base) {
  if (!plt) return;
  const url = u => u ? base + u : '';
  const secKeys = (t, r, d, list) => (list || Array.from({ length: 36 }, (_, i) => i + 1)).map(n => keyOf(t, r, d, n));
  // a plat that covers sections in two counties arrives with both; keep one copy and attach it to the sections known so far
  const add = (id, make, keys) => {
    let p = D.platById.get(id);
    if (!p) { p = make(); p.att = new Set(); D.platById.set(id, p); p.locations = []; p.ls = ''; p.sub = ''; }
    for (const k of new Set(keys)) {
      if (p.att.has(k) || !D.byKey.has(k)) continue;
      if (!p.att.size) D.nPlats++;
      p.att.add(k); p.keys = [...p.att];
      if (!D.platBySec.has(k)) D.platBySec.set(k, []);
      D.platBySec.get(k).push(p);
    }
  };
  const twText = list => { const seen = []; for (const [t, r, d] of list) { const x = trLabel(t, r, d); if (!seen.includes(x)) seen.push(x); } return seen.join(', '); };
  for (const g of plt.glo || []) {
    add('glo' + g.gid, () => ({ plat: 'glo', id: 'glo' + g.gid, date: '', title: 'GLO plat' + (g.n > 1 ? ` (${g.j} of ${g.n})` : ''), where: `Whole township · ${trLabel(g.t, g.r, g.d)}`, rank: 3,
      keys: [], sheets: [{ label: 'Color', pdf: url(g.c), thumb: url(g.th) }, { label: 'Black & white', pdf: url(g.bw) }, { label: 'Patent plat', pdf: url(g.p) }] }), secKeys(g.t, g.r, g.d));
  }
  for (const b of plt.blm || []) {
    add('blm' + b.gid, () => ({ plat: 'blm', id: 'blm' + b.gid, date: '', title: 'BLM resurvey plat', where: `Whole township · ${twText(b.tw)}`, rank: 2,
      keys: [], sheets: [{ label: 'Plat', pdf: url(b.pdf), thumb: url(b.th) }] }), b.tw.flatMap(([t, r, d]) => secKeys(t, r, d)));
  }
  for (const x of plt.sso || []) {
    add('sso' + x.gid, () => {
      const title = x.pdf.startsWith('apps/') ? `SSO survey${x.app ? ' #' + x.app : ''}` : x.pdf.startsWith('blmnotes/') ? 'BLM survey notes'
        : x.pdf.startsWith('usresurveys/') ? `US resurvey${x.book ? ' book ' + x.book : ''}${x.page ? ' p.' + x.page : ''}` : 'SSO record';
      const desc = x.desc && !/^T[\d,]+N/.test(x.desc) ? x.desc : '';
      return { plat: 'sso', id: 'sso' + x.gid, date: x.date || '', title, desc, rank: x.date ? 0 : 1,
        where: `Sec ${rangeText(x.s)} · ${twText(x.tw)}`, keys: [], sheets: [{ label: 'Open', pdf: url(x.pdf), thumb: url(x.th) }] };
    }, x.tw.flatMap(([t, r, d]) => secKeys(t, r, d, x.s)));
  }
}
const platsOk = f => !f.ls.size && !f.sub.size;         // a surveyor or subdivision filter hides plats; the year slider never touches them
const secPlats = (key, f) => platsOk(f) ? (D.platBySec.get(key) || []).filter(p => state[p.plat]) : [];

function nearCounty(lon, lat, maxMi) {           // sections just outside a simplified outline still belong to it
  const k = Math.cos(lat * Math.PI / 180);
  let best = null, bd = maxMi * MI / 111195;
  for (const t of D.counties)
    for (const poly of t.polys) for (const ring of poly)
      for (let i = 0; i < ring.length - 1; i++) {
        const d = segDist(lon * k, lat, ring[i][0] * k, ring[i][1], ring[i + 1][0] * k, ring[i + 1][1]);
        if (d < bd) { bd = d; best = t.name; }
      }
  return best;
}
function countyAt(lon, lat) {
  for (const t of D.counties)
    if (lon >= t.bbox[0] && lon <= t.bbox[2] && lat >= t.bbox[1] && lat <= t.bbox[3] && inPolys(lon, lat, t.polys)) return t.name;
  return null;
}
function townshipAt(lon, lat) {              // a town if inside one, otherwise the civil township or precinct
  for (const t of D.towns)
    if (lon >= t.bbox[0] && lon <= t.bbox[2] && lat >= t.bbox[1] && lat <= t.bbox[3] && inPolys(lon, lat, t.polys)) return t.name;
  for (const t of D.townships)
    if (lon >= t.bbox[0] && lon <= t.bbox[2] && lat >= t.bbox[1] && lat <= t.bbox[3] && inPolys(lon, lat, t.polys)) return t.name.replace(/^City of /, '');
  return null;
}
async function loadCorners() {
  if (D.corners !== undefined && D.corners !== null) return;
  D.corners = [];
  try {
    const r = await fetch('data/corners.json', { cache: 'no-cache' });
    if (!r.ok) throw new Error('missing');
    const j = await r.json();
    D.corners = j.pts || [];
    D.corFile = true;
  } catch (e) { D.corFile = false; D.corners = null; }
  refresh();
}
async function loadNgs() {
  if (D.marks !== null) return;
  D.marks = [];
  try {
    const r = await fetch('data/ngs.json', { cache: 'no-cache' });
    if (!r.ok) throw new Error('missing');
    const j = await r.json();
    D.marks = j.marks || [];
    D.ngsFile = true;
  } catch (e) { D.ngsFile = false; }
  refresh();
}

/* ---------- compute what is near, what is in range, which surveys qualify ---------- */
const y0Of = f => f.y0 == null ? D.yMin : f.y0, y1Of = f => f.y1 == null ? D.yMax : f.y1;
const yearsOn = f => y0Of(f) > D.yMin || y1Of(f) < D.yMax;
const anyFilter = f => f.ls.size || f.sub.size || f.sec || yearsOn(f);
function passes(sv, f, skip) {            // skip: 'ls' or 'sub' leaves that one filter out (used to build its choices)
  if (skip !== 'ls' && f.ls.size && !f.ls.has(sv.ls)) return false;
  if (skip !== 'sub' && f.sub.size && !f.sub.has(sv.sub)) return false;
  if (yearsOn(f)) {
    const y = +(sv.date || '').slice(0, 4);
    if (!y || y < y0Of(f) || y > y1Of(f)) return false;
  }
  return true;
}
function compute() {
  const ref = state.loc || CENTER;
  const proj = makeProj(ref.lat, ref.lon);
  const hasLoc = !!state.loc;
  const R = hasLoc ? radiusMeters(state.radiusIdx) : -1;
  const drawR = hasLoc ? Math.max(R, 0.75 * MI) + 1.5 * MI : Infinity;
  const latPad = drawR / 111000, lonPad = latPad / Math.cos(ref.lat * Math.PI / 180);
  const near = [];
  const farBox = (s, pad1, pad2) => s.bbox[0] > ref.lon + pad2 || s.bbox[2] < ref.lon - pad2 || s.bbox[1] > ref.lat + pad1 || s.bbox[3] < ref.lat - pad1;
  // Which loaded counties does the search circle touch? Every section of those counties is drawn.
  const useCty = D.counties.length > 0;
  let touched = null;
  if (hasLoc && useCty) {
    touched = new Set();
    const reach = Math.max(R, 0.5 * MI), nearby = [];
    for (const c of D.counties) {
      const pp = c.polys.map(poly => poly.map(ring => ring.map(p => proj.fwd(p[0], p[1]))));
      const inside = inPolys(0, 0, pp), dist = inside ? 0 : distToPolys(0, 0, pp);
      if (inside || dist <= reach) touched.add(c.name);
      if (dist <= drawR) nearby.push(c.name);
    }
    // county files are fetched when a search reaches them; what is loaded is drawn now, the rest when it arrives
    requestCounties(touched.size ? [...touched] : nearby);
    markUsed([...touched]); ensureSaved([...touched]);
  }
  const dPad = hasLoc ? (Math.max(R, 8 * MI) + 2000) / 111000 : 0, dPadLon = dPad / Math.cos(ref.lat * Math.PI / 180);
  for (const s of D.sections) {
    if (useCty) {
      if (!s.county) continue;                                   // outside the loaded counties: show nothing
      if (touched && touched.size && !touched.has(s.county)) continue;
      if (touched && !touched.size && farBox(s, latPad, lonPad)) continue;   // outside everything: just the nearest sections
    } else if (isFinite(drawR) && farBox(s, latPad, lonPad)) continue;
    const pp = s.polys.map(poly => poly.map(ring => ring.map(p => proj.fwd(p[0], p[1]))));
    const info = { s, pp, inside: false, dist: Infinity, in: false };
    if (hasLoc) {
      info.inside = inPolys(0, 0, pp);
      if (info.inside) info.dist = 0;
      else if (!farBox(s, dPad, dPadLon)) info.dist = distToPolys(0, 0, pp);
    }
    // center for labels (middle of the biggest piece)
    let best = null, ba = -1;
    for (const poly of pp) {
      let a = 1e12, b = 1e12, c = -1e12, d = -1e12;
      for (const p of poly[0]) { if (p[0] < a) a = p[0]; if (p[0] > c) c = p[0]; if (p[1] < b) b = p[1]; if (p[1] > d) d = p[1]; }
      const area = (c - a) * (d - b);
      if (area > ba) { ba = area; best = [(a + c) / 2, -(b + d) / 2]; }
    }
    info.c = best || [0, 0];
    near.push(info);
  }
  const current = near.find(i => i.inside) || null;
  // inside a town with "Include Section while inside a Town" off: only town surveys, no section circles, no section highlight
  const hereTown = hasLoc ? (D.towns.find(t => ref.lon >= t.bbox[0] && ref.lon <= t.bbox[2] && ref.lat >= t.bbox[1] && ref.lat <= t.bbox[3] && inPolys(ref.lon, ref.lat, t.polys)) || null) : null;
  const secHidden = !!hereTown && !state.secInTown;
  if (secHidden) for (const i of near) i.inside = false;
  // towns: surveys filed by town join the list for the town you stand in, and (if switched on in Settings) every town in range
  const townIn = [];
  if (hasLoc && D.townSv.size) {
    const tPad = (Math.max(R, 0) + 2000) / 111000, tPadLon = tPad / Math.cos(ref.lat * Math.PI / 180);
    for (const t of D.towns) {
      if (!D.townSv.has(t.name) || farBox(t, tPad, tPadLon)) continue;
      const pp = t.polys.map(poly => poly.map(ring => ring.map(p => proj.fwd(p[0], p[1]))));
      const inside = inPolys(0, 0, pp);
      const dist = inside ? 0 : distToPolys(0, 0, pp);
      if (inside || (state.townSv && dist <= R)) townIn.push({ t, inside, dist });
    }
  }
  const infoByKey = new Map(near.map(i => [i.s.key, i]));
  const included = [];
  if (hasLoc && !secHidden) {
    if (state.radiusIdx === 0) { if (current) included.push(current); }
    else for (const i of near) if (i.dist <= R) included.push(i);
  }
  for (const i of included) i.in = true;

  // candidate surveys from included sections, with distance
  const f = state.filters;
  const cand = new Map();
  for (const i of included) for (const sv of D.bySec.get(i.s.key) || []) {
    const d = cand.get(sv);
    if (d === undefined || i.dist < d) cand.set(sv, i.dist);
  }
  const pcand = new Map();
  for (const i of included) for (const p of secPlats(i.s.key, f)) {
    const d = pcand.get(p);
    if (d === undefined || i.dist < d) pcand.set(p, i.dist);
  }
  const tcand = new Map();
  for (const ti of townIn) for (const sv of D.townSv.get(ti.t.name)) tcand.set(sv, ti);
  // surveyor choices (ignore the surveyor filter itself, respect the other filters)
  const lsCount = new Map(), subCount = new Map();
  for (const sv of cand.keys()) if (passes(sv, f, 'ls')) lsCount.set(sv.ls, (lsCount.get(sv.ls) || 0) + 1);
  for (const sv of tcand.keys()) if (!f.sec && passes(sv, f, 'ls')) lsCount.set(sv.ls, (lsCount.get(sv.ls) || 0) + 1);
  for (const sv of tcand.keys()) if (sv.sub && passes(sv, f, 'sub')) subCount.set(sv.sub, (subCount.get(sv.sub) || 0) + 1);

  let results = [];
  const curKey = current ? current.s.key : null;
  if (f.sec) {
    const si = infoByKey.get(f.sec);
    for (const sv of D.bySec.get(f.sec) || []) if (passes(sv, f))
      results.push({ sv, dist: cand.has(sv) ? cand.get(sv) : (si ? si.dist : Infinity) });
  } else {
    for (const [sv, d] of cand) if (passes(sv, f)) results.push({ sv, dist: d });
    for (const [sv, ti] of tcand) if (passes(sv, f)) results.push({ sv, dist: ti.dist, town: ti.t.name, hereTown: ti.inside });
  }
  const byDate0 = (a, b) => (b.sv.date || '').localeCompare(a.sv.date || '') || (b.sv.id || '').localeCompare(a.sv.id || '');
  results.sort(state.sort === 'new' ? byDate0 : (a, b) => (a.dist - b.dist) || byDate0(a, b));
  const plats = [];
  if (f.sec) { const si = infoByKey.get(f.sec); for (const p of secPlats(f.sec, f)) plats.push({ sv: p, plat: true, dist: pcand.has(p) ? pcand.get(p) : (si ? si.dist : Infinity) }); }
  else for (const [p, d] of pcand) plats.push({ sv: p, plat: true, dist: d });
  plats.sort((a, b) => (a.sv.rank - b.sv.rank) || (b.sv.date || '').localeCompare(a.sv.date || '') || (a.dist - b.dist) || a.sv.id.localeCompare(b.sv.id));
  results = results.concat(plats);
  for (const r of results) r.here = r.town ? r.hereTown : (!!curKey && r.sv.keys.includes(curKey));

  const counts = new Map();
  if (!secHidden) for (const i of near) counts.set(i.s.key, (D.bySec.get(i.s.key) || []).filter(sv => passes(sv, f)).length + secPlats(i.s.key, f).length);

  const own = hasLoc ? (countyAt(ref.lon, ref.lat) || (current && current.s.county) || null) : null;
  const subPresent = new Set(); for (const sv of tcand.keys()) if (sv.sub) subPresent.add(sv.sub);
  V = { ref, proj, R, near, current, hereTown, secHidden, included, results, lsCount, subCount, subPresent, townIn, counts, infoByKey, hasLoc, own };
  return V;
}

/* ---------- GPS ---------- */
function startGPS() {
  stopGPS();
  state.mode = 'gps';
  startWatch();
}
function startWatch() {
  if (watchId !== null) return;
  if (!('geolocation' in navigator)) { state.gpsMsg = 'This browser has no location support.'; refresh(); return; }
  if (!state.loc) state.gpsMsg = 'Finding you…';
  watchId = navigator.geolocation.watchPosition(onPos, onPosErr,
    { enableHighAccuracy: true, maximumAge: 5000, timeout: 30000 });
}
function stopGPS() { if (watchId !== null) { navigator.geolocation.clearWatch(watchId); watchId = null; } }
function stopWatchOnly() { stopGPS(); }
function onPos(p) {
  const n = { lat: p.coords.latitude, lon: p.coords.longitude, acc: p.coords.accuracy, source: 'gps' };
  state.gps = n;
  if (state.gpsBlocked) { state.gpsBlocked = false; if (state.ready) renderMenu(); }
  if (state.mode === 'center') { state.gpsMsg = ''; if (state.ready) renderMap(); return; }
  if (state.mode !== 'gps') return;
  const o = state.loc;
  let move = true;
  if (o && o.source === 'gps') {
    const dy = (n.lat - o.lat) * 111195, dx = (n.lon - o.lon) * 111195 * Math.cos(n.lat * Math.PI / 180);
    move = Math.hypot(dx, dy) > 15 || n.acc < o.acc * 0.6;
  }
  state.gpsMsg = '';
  if (move) {
    if (o && o.source === 'gps') state.rebase = true;             // you walked: keep the center on you, keep the zoom you chose
    else state.needFit = true;                                      // first fix: fit the search radius
    state.loc = n; refresh();
  }
}
const GPS_OFF = 'GPS Location Permissions is turned off. Allow it for this site/app, or choose a different option.';
function onPosErr(e) {
  if (e.code === 1) { state.gpsBlocked = true; if (state.ready) renderMenu(); }
  if (state.loc || state.mode === 'center') return;
  state.gpsMsg = e.code === 1
    ? GPS_OFF
    : 'Could not get your location yet. You can choose a spot on the map (menu).';
  refresh();
}
/* ---------- go to a typed section ---------- */
function sectionPoint(sec) {                  // a point that is really inside the section outline
  const [a, b, c, d] = sec.bbox;
  const tries = [[(a + c) / 2, (b + d) / 2]];
  for (let i = 1; i < 10; i++) for (let j = 1; j < 10; j++) tries.push([a + (c - a) * i / 10, b + (d - b) * j / 10]);
  for (const [lon, lat] of tries) if (inPolys(lon, lat, sec.polys)) return [lat, lon];
  return [(b + d) / 2, (a + c) / 2];
}
// Statewide grid from the state's township/range data: T1N-T35N, R1E-R19E and R1W-R59W (6th Principal Meridian).
const ALL_TWPS = Array.from({ length: 35 }, (_, i) => i + 1);
const ALL_RGES = [...Array.from({ length: 19 }, (_, i) => (19 - i) + 'E'), ...Array.from({ length: 59 }, (_, i) => (i + 1) + 'W')];   // east to west
const rgeVal = r => (r.slice(-1) === 'W' ? -1 : 1) * parseInt(r);
function gotoOptions() {
  const tw = new Map();
  if (state.allCty) { for (const t of ALL_TWPS) tw.set(t, new Set(ALL_RGES)); return tw; }
  const mine = new Set([...Object.keys(savedMap()), ...D.loaded]);        // counties saved on this phone (plus any already open this session)
  for (const c of D.index.counties) if (mine.has(c.name)) for (const [t, r] of c.tr) { if (!tw.has(t)) tw.set(t, new Set()); tw.get(t).add(r); }
  return tw;
}
function fillGoto(twp, rge, secN) {             // twp 0, rge '' and secN 0 mean "Pick one"
  const tw = gotoOptions();
  const twps = [...tw.keys()].sort((a, b) => a - b);
  if (!tw.has(twp)) twp = 0;
  $('gTwp').innerHTML = '<option value="">Pick one</option>' + twps.map(t => `<option value="${t}"${t === twp ? ' selected' : ''}>T${t}N</option>`).join('');
  let rs;
  if (twp) rs = [...tw.get(twp)];
  else rs = [...new Set([...tw.values()].flatMap(x => [...x]))];       // no township yet: every range that exists
  rs.sort((a, b) => rgeVal(b) - rgeVal(a));                              // east to west
  if (!rs.includes(rge)) rge = '';
  $('gRge').innerHTML = '<option value="">Pick one</option>' + rs.map(r => `<option value="${r}"${r === rge ? ' selected' : ''}>R${r}</option>`).join('');
  $('gSec').innerHTML = '<option value="">Pick one</option>' + Array.from({ length: 36 }, (_, i) => `<option value="${i + 1}"${i + 1 === secN ? ' selected' : ''}>${i + 1}</option>`).join('');
  $('gotoMsg').classList.add('hidden');
  updateGoBtn();
}
function updateGoBtn() { $('gotoGo').disabled = !($('gSec').value && $('gTwp').value && $('gRge').value); }
function syncGoto() {                           // fill the boxes with the last section you went to; "Pick one" the first time
  let last = null; try { last = JSON.parse(store('slhGoto') || 'null'); } catch (e) { last = null; }
  fillGoto(last ? last.t : 0, last ? last.r : '', last ? last.n : 0);
}
function renderGoto() {
  const on = curSrc() === 'entered';
  $('goRow').classList.toggle('on', on);
  $('goRowT').textContent = on && state.enteredTxt ? 'Go to a section · ' + state.enteredTxt : 'Go to a section';
  $('goBody').classList.toggle('hidden', !state.goOpen);
  $('goChev').textContent = state.goOpen ? '▾' : '▸';
  $('goRow').setAttribute('aria-expanded', state.goOpen);
  $('optAllCty').checked = state.allCty;
  $('allCtyTag').textContent = state.allCty ? 'All counties' : 'Saved only';
}
async function doGoto() {
  const t = +$('gTwp').value, rr = $('gRge').value, n = +$('gSec').value;
  if (!t || !rr || !n) return;
  const rge = parseInt(rr), dir = rr.slice(-1);
  store('slhGoto', JSON.stringify({ t, r: rr, n }));
  const msg = m => { $('gotoMsg').textContent = m; $('gotoMsg').classList.remove('hidden'); };
  const nope = `S${n}-T${t}N-R${rr} isn't available yet.`;
  const holders = D.index.counties.filter(c => c.tr.some(([tt, r]) => tt === t && r === rr)).map(c => c.name);
  if (!holders.length) { msg(nope); return; }
  if (holders.some(h => !D.loaded.has(h))) {
    $('gotoGo').disabled = true; msg('Loading county data…');
    try { await ensureCounties(holders); }
    catch (e) { msg('Could not load that county. Check your connection.'); updateGoBtn(); return; }
    updateGoBtn();
  }
  const sec = D.byKey.get(keyOf(t, rge, dir, n));
  if (!sec) { msg(nope); return; }
  const [lat, lon] = sectionPoint(sec);
  state.enteredTxt = secLabel(sec);
  unwind('menu');
  stopGPS(); state.center = false; state.mode = 'manual'; state.pickMode = false;
  state.loc = { lat, lon, acc: 0, source: 'entered' };
  state.selected = null; state.selMark = null; state.shown = PAGE; state.rebase = true;
  if (state.tab === 'list') goMap();
  refresh();
}
function setManual(lat, lon) {
  stopGPS();
  state.center = false;
  state.mode = 'manual';
  state.loc = { lat, lon, acc: 0, source: 'manual' };
  state.pickMode = false;
  state.needFit = true;
  refresh();
}

/* ---------- Search from: GPS / Map Center / Tapped Location ---------- */
const curSrc = () => state.center ? 'center' : state.mode === 'gps' ? 'gps' : (state.loc && state.loc.source === 'entered') ? 'entered' : 'tap';
function chooseSrc(src) {
  state.goOpen = false; renderGoto();
  if (src === 'gps') {
    if (state.gpsBlocked) { $('gpsNote').textContent = GPS_OFF + ' Website in Chrome: tap the ⓘ or lock icon by the address, then Permissions, then Location, then Allow. Installed app: press and hold the app icon, tap App info, then Permissions, then Location.'; $('gpsNote').classList.remove('hidden'); return; }
    $('gpsNote').classList.add('hidden');
    if (curSrc() === 'gps') { closeMenu(); return; }
    state.center = false; state.pickMode = false;
    state.loc = state.gps ? Object.assign({}, state.gps) : null;
    state.selected = null; state.selMark = null; state.shown = PAGE; state.needFit = true;
    startGPS(); refresh(); closeMenu();
  } else if (src === 'center') {
    if (curSrc() !== 'center') setCenterMode(true);
    closeMenu();
  } else {                                      // tapped location: wait for a tap on the map; Cancel keeps what you had
    state.pickMode = true; showTab('map'); renderMap(); if (!unwind('list')) unwind('menu');
  }
}
function watchPermission() {
  try {
    navigator.permissions.query({ name: 'geolocation' }).then(p => {
      const f = () => { state.gpsBlocked = p.state === 'denied'; if (state.ready) renderMenu(); };
      f(); p.onchange = f;
    }).catch(() => {});
  } catch (e) { /* no permission API: the error code does the work */ }
}

/* search from map center */
function setCenterMode(on) {
  state.center = on;
  state.pickMode = false;
  if (on) {
    state.mode = 'center';
    const o = state.loc || state.gps || { lat: CENTER.lat, lon: CENTER.lon };
    state.loc = { lat: o.lat, lon: o.lon, acc: 0, source: 'center' };
    startWatch();
  } else {
    if (state.gps) { state.mode = 'gps'; state.loc = Object.assign({}, state.gps); }
    else { state.mode = 'manual'; state.loc = Object.assign({}, state.loc, { source: 'manual' }); startGPS(); state.mode = 'manual'; }
  }
  state.selected = null; state.selMark = null; state.shown = PAGE; state.needFit = true;
  refresh();
}
let commitTimer = 0;
function scheduleCommit() {
  if (!state.center) return;
  clearTimeout(commitTimer);
  commitTimer = setTimeout(() => { if (pts.size) scheduleCommit(); else commitCenter(); }, 220);
}
function commitCenter() {
  if (!state.center || !V || !mapRef) return;
  const x = view.cx, n = -view.cy;
  if (Math.hypot(x, n) < 3) return;
  state.loc = { lat: mapRef.lat0 + n / mapRef.ky, lon: mapRef.lon0 + x / mapRef.kx, acc: 0, source: 'center' };
  state.shown = PAGE; state.selected = null; state.rebase = true;
  refresh();
}

/* ---------- rendering: header, list, map ---------- */
let toastTimer = 0;
function toast(msg) {
  const t = $('toast'); t.textContent = msg; t.classList.remove('hidden');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.add('hidden'), 3500);
}
function clearFilters() { state.filters = { ls: new Set(), sub: new Set(), y0: null, y1: null, sec: null }; state.shown = PAGE; refresh(); }
function filterWords(f) {
  const w = [];
  if (f.sec) w.push('one section');
  if (f.ls.size) w.push(`${f.ls.size} surveyor${f.ls.size > 1 ? 's' : ''}`);
  if (f.sub.size) w.push(`${f.sub.size} subdivision${f.sub.size > 1 ? 's' : ''}`);
  if (yearsOn(f)) w.push(`years ${y0Of(f)}–${y1Of(f)}`);
  return w.join(', ');
}
function refresh() {
  if (!state.ready) return;
  compute();
  const fs = state.filters;                       // subdivision picks belong to a place: drop them once none of them is in range
  if (V.hasLoc && fs.sub.size && ![...fs.sub].some(n => V.subPresent.has(n))) {
    fs.sub = new Set(); compute(); toast('Subdivision filter cleared (none in this area)');
  }
  renderHeader(); renderFilters(); renderList(); renderMap(); renderMenu();
  const on = anyFilter(state.filters);
  $('filterPill').classList.toggle('hidden', !on);
  if (on) $('filterPill').firstElementChild.textContent = 'Filters on: ' + filterWords(state.filters);
}
function renderHeader() {
  const L = $('secLabel'), S = $('subLabel');
  const A = $('areaLabel');
  if (!state.loc) { A.textContent = ''; L.textContent = 'No location yet'; S.textContent = state.gpsMsg; return; }
  if (V.current) {
    L.textContent = secLabel(V.current.s);
  } else {
    let near = null;
    for (const i of V.near) if (!near || i.dist < near.dist) near = i;
    if (near && near.dist < 1000) L.textContent = 'Between sections';
    else L.textContent = D.loading.size ? 'Loading county data…' : 'Outside the data area';
  }
  const tw = townshipAt(state.loc.lon, state.loc.lat);
  const inTown = D.towns.find(t => state.loc.lon >= t.bbox[0] && state.loc.lon <= t.bbox[2] && state.loc.lat >= t.bbox[1] && state.loc.lat <= t.bbox[3] && inPolys(state.loc.lon, state.loc.lat, t.polys));
  const cty = V.own || (V.current ? ((V.current.s.dir === 'E' || V.current.s.rge === 1) ? 'Cedar' : 'Knox') : null);
  if (inTown && cty) {                       // in a town: county and section on top, the town name big underneath
    A.textContent = `${cty} County · ${L.textContent}`;
    L.textContent = inTown.name;
  } else if (V.own) A.textContent = `${V.own} County` + (tw ? ' · ' + tw : '');
  else if (V.current) {
    const cedar = V.current.s.dir === 'E' || V.current.s.rge === 1;
    A.textContent = (cedar ? 'Cedar County' : 'Knox County') + (tw ? ' · ' + tw : '');
  } else A.textContent = '';
  if (state.loc.source === 'gps') S.textContent = `GPS ±${Math.round(state.loc.acc * FT)} ft`;
  else if (state.loc.source === 'center') S.textContent = 'Map center (not your location)';
  else if (state.loc.source === 'entered') S.textContent = 'Section you entered (not GPS)';
  else S.textContent = 'Spot you picked (not GPS)';
  if (!V.current) {
    let near = null;
    for (const i of V.near) if (!near || i.dist < near.dist) near = i;
    S.textContent += near && near.dist < 8 * MI ? ` · nearest ${secLabel(near.s)}, ${fmtDist(near.dist)}` : ' · Cedar and Knox counties only for now';
  }
}
function setYears(a, b) {                   // keep the two number boxes and the two slider handles in step
  for (const [id, v] of [['fY0', a], ['fY1', b], ['rY0', a], ['rY1', b]]) $(id).value = v;
  $('yrFill').style.left = ((a - D.yMin) / Math.max(1, D.yMax - D.yMin) * 100) + '%';
  $('yrFill').style.right = ((D.yMax - b) / Math.max(1, D.yMax - D.yMin) * 100) + '%';
  $('rY0').style.zIndex = a === b && a > (D.yMin + D.yMax) / 2 ? 3 : 2; $('rY1').style.zIndex = 2.5;
}
const lsEntries = () => {
  const e = [...V.lsCount.entries()];
  for (const c of state.filters.ls) if (!V.lsCount.has(c)) e.push([c, 0]);
  return e.sort((a, b) => (a[0] === 'BLM' ? -1 : b[0] === 'BLM' ? 1 : (+a[0] - +b[0]) || String(a[0]).localeCompare(b[0])));
};
const subEntries = () => {
  const e = [...V.subCount.entries()];
  for (const c of state.filters.sub) if (!V.subCount.has(c)) e.push([c, 0]);
  return e.sort((a, b) => a[0].localeCompare(b[0]));
};
function pickText(set, total, one) {
  return set.size === 0 ? `All (${total})` : set.size === 1 ? one([...set][0]) : `${set.size} selected`;
}
function renderFilters() {
  const f = state.filters;
  const lsTotal = [...V.lsCount.values()].reduce((a, b) => a + b, 0), subTotal = [...V.subCount.values()].reduce((a, b) => a + b, 0);
  $('fLs').textContent = pickText(f.ls, lsTotal, lsLabel);
  $('fSub').textContent = pickText(f.sub, subTotal, x => x);
  const showSub = V.subCount.size > 0 || f.sub.size > 0;
  $('fSub').parentNode.classList.toggle('hidden', !showSub);
  $('fLs').parentNode.classList.toggle('full', !showSub);
  setYears(y0Of(f), y1Of(f));
  const chips = [];
  if (state.filters.sec) {
    const s = D.byKey.get(state.filters.sec);
    chips.push(`<button class="chip" data-chip="sec">Section ${s.sec}, ${trLabel(s.twp, s.rge, s.dir)} ✕</button>`);
  }
  $('chips').innerHTML = chips.join('');
  const any = anyFilter(state.filters);
  $('clearBtn').classList.toggle('hidden', !any);
  $('sortBtn').textContent = 'Sort: ' + (state.sort === 'near' ? 'Nearest' : 'Newest');
}
/* ---------- multi-select panel (surveyors and subdivisions) ---------- */
const pick = { kind: null, draft: new Set(), q: '', opts: [] };
function openPick(kind) {
  pick.kind = kind; pick.q = ''; pick.draft = new Set(state.filters[kind]);
  pick.opts = (kind === 'ls' ? lsEntries() : subEntries()).map(([v, n]) => ({ v, n, text: kind === 'ls' ? lsLabel(v) : v }));
  $('pickTitle').textContent = kind === 'ls' ? 'Surveyors' : 'Subdivisions';
  $('pickQ').value = ''; $('pickQ').placeholder = kind === 'ls' ? 'Search number or name' : 'Search subdivisions';
  renderPick(); openUi('pick');
}
function pickShown() { const q = pick.q.trim().toLowerCase(); return pick.opts.filter(o => !q || o.text.toLowerCase().includes(q)); }
function renderPick() {
  const shown = pickShown();
  $('pickList').innerHTML = shown.length ? shown.map(o =>
    `<label class="prow"><input type="checkbox" data-v="${esc(o.v)}"${pick.draft.has(o.v) ? ' checked' : ''}><span>${esc(o.text)}</span><b>${o.n}</b></label>`).join('')
    : '<div class="empty">Nothing matches.</div>';
  $('pickAll').textContent = pick.q.trim() ? 'Select shown' : 'Select all';
  pickApplyText();
}
function pickApplyText() { $('pickApply').textContent = pick.draft.size ? `Apply (${pick.draft.size})` : 'Apply (show all)'; }
function sectionsText(sv) {
  if (sv.town) {
    const lots = String(sv.lot || '');
    return [sv.town, sv.sub, sv.block ? 'Blk ' + sv.block : '', lots ? (/[,-]/.test(lots) ? 'Lots ' : 'Lot ') + lots : ''].filter(Boolean).join(' · ');
  }
  const parts = sv.locations.map(l => {
    const list = l.sections;
    const shown = list.slice(0, 6).join(', ') + (list.length > 6 ? ` +${list.length - 6}` : '');
    return `Sec ${shown} · ${trLabel(l.twp, l.rge, l.dir)}`;
  });
  return parts.join(' ; ');
}
function cardInner(r) {
  const sv = r.sv, n = sv.sheets.length;
  if (sv.plat) {
    const th = sv.sheets[0].thumb ? `<img class="thumb" loading="lazy" referrerpolicy="no-referrer" alt="" src="${esc(sv.sheets[0].thumb)}" onerror="this.style.visibility='hidden'">` : '<div class="thumb"></div>';
    const where = r.here ? '<span class="badge">Your section</span>' : (isFinite(r.dist) ? `<span>${fmtDist(r.dist)} away</span>` : '');
    return `${th}<div class="cbody">
      <div class="crow"><span class="cdate">${esc(sv.title)}</span><span class="cls">${sv.date ? fmtDate(sv.date) : ''}</span></div>
      <div class="csec">${sv.desc ? esc(sv.desc) + '<br>' : ''}${esc(sv.where)}</div>
      <div class="cmeta">${where}<span>${n > 1 ? n + ' versions' : 'PDF'}</span></div></div>`;
  }
  const th = sv.sheets[0].thumb
    ? `<img class="thumb" loading="lazy" referrerpolicy="no-referrer" alt="" src="${esc(sv.sheets[0].thumb)}" onerror="this.style.visibility='hidden'">`
    : '<div class="thumb"></div>';
  const where = r.here ? `<span class="badge">${r.town ? 'Your town' : 'Your section'}</span>`
    : (isFinite(r.dist) ? `<span>${fmtDist(r.dist)} away</span>` : '');
  return `${th}<div class="cbody">
    <div class="crow"><span class="cdate">${fmtDate(sv.date)}</span><span class="cls">LS ${esc(lsLabel(sv.ls))}</span></div>
    <div class="csec">${esc(sectionsText(sv))}</div>
    <div class="cmeta">${where}<span>${n} sheet${n > 1 ? 's' : ''}</span></div></div>`;
}
function renderList() {
  const total = V.results.length;
  $('listCount').textContent = state.loc ? `(${total})` : '';
  const ul = $('results');
  if (!state.loc) {
    $('summary').textContent = '';
    ul.innerHTML = `<li class="empty">${esc(state.gpsMsg || 'Finding you…')}</li>`;
    $('moreBtn').classList.add('hidden'); return;
  }
  const inHere = V.results.filter(r => r.here).length;
  const nPl = V.results.filter(r => r.plat).length;
  $('summary').textContent = `${total - nPl} survey${total - nPl === 1 ? '' : 's'}${nPl ? ` + ${nPl} plat${nPl === 1 ? '' : 's'}` : ''} · ${radiusText(state.radiusIdx).toLowerCase()}` +
    (state.radiusIdx > 0 && inHere ? ` · ${inHere} in your ${V.results.some(r => r.here && r.town) && !V.results.some(r => r.here && !r.town) ? 'town' : 'section'}` : '');
  if (!total) {
    let why = 'No surveys match.';
    if (state.radiusIdx === 0 && !V.current) why = 'You are not inside a mapped section. Slide the distance up to look around you.';
    else if (anyFilter(state.filters)) why = 'No surveys match these filters. Try clearing them or sliding the distance up.';
    else if (state.radiusIdx === 0) why = 'No surveys on file for this section. Slide the distance up to look at nearby sections.';
    ul.innerHTML = `<li class="empty">${why}${anyFilter(state.filters) ? `<br><b>Active: ${esc(filterWords(state.filters))}</b><br><button class="primary" data-clear="1">Clear filters</button>` : ''}</li>`; $('moreBtn').classList.add('hidden'); return;
  }
  const shown = V.results.slice(0, state.shown);
  ul.innerHTML = shown.map((r, i) => {
    const sv = r.sv;
    const head = r.plat && (i === 0 || !shown[i - 1].plat) ? '<li class="lhead">Plats and older records</li>' : '';
    const cc = r.plat ? 'card plat' : 'card';
    if (sv.sheets.length === 1)
      return `${head}<li><a class="${cc}" href="${esc(sv.sheets[0].pdf)}" target="_blank" rel="noopener noreferrer">${cardInner(r)}</a></li>`;
    return `${head}<li><button class="${cc}" data-multi="${i}">${cardInner(r)}</button>
      <div class="sheets hidden" id="sh${i}">${sv.sheets.map(s =>
        `<a href="${esc(s.pdf)}" target="_blank" rel="noopener noreferrer">${s.label ? esc(s.label) : 'Sheet ' + esc(s.page || '?')}</a>`).join('')}</div></li>`;
  }).join('');
  $('moreBtn').classList.toggle('hidden', total <= shown.length);
  $('moreBtn').textContent = `Show more (${total - shown.length} left)`;
}
function renderMenu() {
  for (const b of $('srcSeg').children) {
    b.classList.toggle('on', b.dataset.src === curSrc()); b.setAttribute('aria-checked', b.dataset.src === curSrc());
    if (b.dataset.src === 'gps') b.classList.toggle('dis', state.gpsBlocked);
  }
  if (!state.gpsBlocked) $('gpsNote').classList.add('hidden');
  renderGoto(); renderOfflineSum();
  $('lyNgs').checked = state.ngs; $('lyCor').checked = state.cor;
  $('ngsSince').classList.toggle('hidden', !state.ngs); $('ngsSinceR').value = state.ngsMin;
  $('ngsSinceT').textContent = state.ngsMin ? `Recovered since ${NGS_SINCE[state.ngsMin]}` : 'Recovered since: any year';
  for (const k of ['glo', 'blm', 'sso']) $('ly' + k[0].toUpperCase() + k.slice(1)).checked = state[k];
  $('lyCty').checked = state.cty;
  $('lyTown').checked = state.towns;
  $('lyRoads').checked = state.roads;
  $('optNames').checked = state.names;
  $('optTownSv').checked = state.townSv; $('optSecInTown').checked = state.secInTown;
  for (const r of document.querySelectorAll('input[name=bm]')) r.checked = r.value === state.basemap;
  const nn = $('ngsNote');
  nn.classList.toggle('hidden', !(state.ngs && D.marks !== null && !D.ngsFile));
  nn.textContent = 'The monument file is not installed yet (data/ngs.json).';
  const cn = $('corNote');
  cn.classList.toggle('hidden', !(state.cor && D.corners === null && D.corFile === false));
  cn.textContent = 'The corner file is not installed yet (data/corners.json).';
  const m = D.meta;
  const nc = D.index.counties.length, ld = D.loaded.size;
  $('dataInfo').innerHTML = `${VERSION}. Survey list collected ${esc((m.collected || '').slice(0, 10))}. ${nc} count${nc > 1 ? 'ies' : 'y'} available; ${ld} loaded so far (${m.nSurveys.toLocaleString()} surveys by section, ${(D.nTownSv || 0).toLocaleString()} by town, ${m.nSections.toLocaleString()} section outlines).` +
    (m.unmapped ? ` ${m.unmapped} section${m.unmapped > 1 ? 's' : ''} named in surveys could not be placed on the map.` : '');
}

/* ----- map ----- */
const svg = $('map');
const gTiles = document.createElementNS(NS, 'g');
const gWorld = document.createElementNS(NS, 'g');
const gLabels = document.createElementNS(NS, 'g');
svg.append(gTiles, gWorld, gLabels);
const view = { cx: 0, cy: 0, s: 0.05, W: 300, H: 300 };
let mapRef = null, labelRaf = 0, markPts = [], townPts = [], regions = [];

function sizeMap() {
  const r = svg.getBoundingClientRect();
  view.W = r.width || 300; view.H = r.height || 300;
}
function applyView() {
  const t = `translate(${view.W / 2 - view.cx * view.s} ${view.H / 2 - view.cy * view.s}) scale(${view.s})`;
  gWorld.setAttribute('transform', t);
  const ppm = MI * view.s;                                   // pixels per mile: which road levels show
  for (const [c, min] of [['z2', 22], ['z3', 50], ['z4', 100]]) svg.classList.toggle(c, ppm >= min);
  let off = '';
  if (tileRef && mapRef) off = ` translate(${-(mapRef.lon0 - tileRef.lon0) * tileRef.kx} ${(mapRef.lat0 - tileRef.lat0) * tileRef.ky})`;
  gTiles.setAttribute('transform', t + off);
  if (!labelRaf) labelRaf = requestAnimationFrame(() => { labelRaf = 0; drawLabels(); updateTiles(); });
}

/* satellite tiles (USGS imagery, public domain), placed on the same local meter grid */
const HI = (window.devicePixelRatio || 1) > 1.5;
const SRC = {
  sat: { maxZ: 16, url: (z, x, y) => `https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryOnly/MapServer/tile/${z}/${y}/${x}`,
    attrib: 'Imagery: USGS The National Map (USDA NAIP)' },
  carto: { maxZ: 18, url: (z, x, y) => `https://basemaps.cartocdn.com/rastertiles/${state.roads && D.hasRoads ? 'voyager_nolabels' : 'voyager'}/${z}/${x}/${y}${HI ? '@2x' : ''}.png?key=${encodeURIComponent(CFG.cartoKey)}`,
    attrib: '© OpenStreetMap contributors © CARTO' },
  topo: { maxZ: 16, url: (z, x, y) => `https://basemap.nationalmap.gov/arcgis/rest/services/USGSTopo/MapServer/tile/${z}/${y}/${x}`,
    attrib: 'Map: USGS The National Map' },
};
function tileSrc() {
  if (state.basemap === 'sat') return SRC.sat;
  if (state.basemap === 'map') return CFG.cartoKey ? SRC.carto : SRC.topo;
  return null;
}
const TILE_URL = (z, x, y) => tileSrc().url(z, x, y);
let tileRef = null, tileZ = 0, tileCleanup = 0;
const tileEls = new Map();
const tx2lon = (x, z) => x / 2 ** z * 360 - 180;
const ty2lat = (y, z) => Math.atan(Math.sinh(Math.PI * (1 - 2 * y / 2 ** z))) * 180 / Math.PI;
const lon2tx = (lon, z) => Math.floor((lon + 180) / 360 * 2 ** z);
const lat2ty = (lat, z) => { const r = lat * Math.PI / 180; return Math.floor((1 - Math.asinh(Math.tan(r)) / Math.PI) / 2 * 2 ** z); };
function clearTiles() { gTiles.textContent = ''; tileEls.clear(); tileRef = null; }
function updateTiles() {
  const src = tileSrc();
  if (!src || !mapRef) { if (gTiles.firstChild) clearTiles(); return; }
  if (tileRef && (Math.abs(mapRef.lat0 - tileRef.lat0) > 0.07 || Math.abs(mapRef.lon0 - tileRef.lon0) > 0.1)) clearTiles();
  if (!tileRef) tileRef = { lat0: mapRef.lat0, lon0: mapRef.lon0, kx: mapRef.kx, ky: mapRef.ky };
  const { W, H, s, cx, cy } = view;
  const lonA = mapRef.lon0 + (cx - W / 2 / s) / mapRef.kx, lonB = mapRef.lon0 + (cx + W / 2 / s) / mapRef.kx;
  const latA = mapRef.lat0 - (cy + H / 2 / s) / mapRef.ky, latB = mapRef.lat0 - (cy - H / 2 / s) / mapRef.ky;   // south, north
  let z = Math.min(src.maxZ, Math.max(8, Math.ceil(Math.log2(156543.03 * Math.cos(mapRef.lat0 * Math.PI / 180) * s))));
  let x0, x1, y0, y1;
  for (;; z--) {
    x0 = lon2tx(lonA, z); x1 = lon2tx(lonB, z); y0 = lat2ty(latB, z); y1 = lat2ty(latA, z);
    if ((x1 - x0 + 1) * (y1 - y0 + 1) <= 70 || z <= 6) break;
  }
  tileZ = z;
  const want = new Set();
  for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) {
    const k = `${z}/${x}/${y}`; want.add(k);
    if (tileEls.has(k)) continue;
    const w = tx2lon(x, z), e = tx2lon(x + 1, z), n = ty2lat(y, z), so = ty2lat(y + 1, z);
    const im = document.createElementNS(NS, 'image');
    const px = (w - tileRef.lon0) * tileRef.kx, px2 = (e - tileRef.lon0) * tileRef.kx;
    const py = -(n - tileRef.lat0) * tileRef.ky, py2 = -(so - tileRef.lat0) * tileRef.ky;
    im.setAttribute('x', px); im.setAttribute('y', py);
    im.setAttribute('width', px2 - px + 0.8); im.setAttribute('height', py2 - py + 0.8);
    im.setAttribute('preserveAspectRatio', 'none');
    im.setAttribute('href', TILE_URL(z, x, y));
    im.addEventListener('error', () => { im.remove(); tileEls.delete(k); });
    gTiles.appendChild(im); tileEls.set(k, im);
    im.dataset.z = z;
  }
  for (const [k, im] of tileEls) if (+im.dataset.z === z && !want.has(k)) { im.remove(); tileEls.delete(k); }
  clearTimeout(tileCleanup);
  tileCleanup = setTimeout(() => { for (const [k, im] of tileEls) if (+im.dataset.z !== tileZ) { im.remove(); tileEls.delete(k); } }, 900);
}
function applyBasemap() {
  svg.classList.toggle('sat', state.basemap === 'sat');
  svg.classList.toggle('road', state.basemap === 'map');
  const src = tileSrc();
  $('attrib').classList.toggle('hidden', !src);
  if (src) $('attrib').textContent = src.attrib + (state.roads && D.hasRoads ? ' · Roads: U.S. Census Bureau' : '');
  gTiles.style.filter = state.basemap === 'sat' ? 'contrast(1.22) saturate(1.15)' : state.basemap === 'map' ? 'contrast(1.3) saturate(1.35)' : '';
  clearTiles();
  applyView();
  if (V) renderMap();
}
function fitView() {
  sizeMap();
  if (!V) return;
  if (V.hasLoc) {
    const r = Math.max(V.R, 0.5 * MI) * 1.2;
    view.s = 0.5 * Math.min(view.W, view.H) / r; view.cx = 0; view.cy = 0;
  } else {
    let a = 1e12, b = 1e12, c = -1e12, d = -1e12;
    for (const i of V.near) for (const p of i.pp[0][0]) { a = Math.min(a, p[0]); c = Math.max(c, p[0]); b = Math.min(b, p[1]); d = Math.max(d, p[1]); }
    view.s = Math.min(view.W / (c - a), view.H / (d - b)) * 0.92;
    view.cx = (a + c) / 2; view.cy = -(b + d) / 2;
  }
  applyView();
}
function pathD(pp) {
  let d = '';
  for (const poly of pp) for (const ring of poly) {
    d += ring.map((p, i) => (i ? 'L' : 'M') + p[0].toFixed(1) + ' ' + (-p[1]).toFixed(1)).join('') + 'Z';
  }
  return d;
}
/* Roads: projected once per render, grouped by level (1 highways, 2 county and rural roads, 3 town streets,
   4 unnamed minor roads, 5 trails). Only roads near the sections being drawn are kept. */
let roadsByTier = null;
function buildRoads(proj) {
  roadsByTier = null;
  if (!state.roads || !D.hasRoads || !V.near.length) return;
  let a = 1e12, b = 1e12, c = -1e12, d = -1e12;
  for (const i of V.near) for (const q of i.pp[0][0]) { if (q[0] < a) a = q[0]; if (q[0] > c) c = q[0]; if (q[1] < b) b = q[1]; if (q[1] > d) d = q[1]; }
  const m = 1700; a -= m; b -= m; c += m; d += m;
  const p0 = proj.inv ? proj.inv(a, b) : null, p1 = proj.inv ? proj.inv(c, d) : null;
  const out = { 1: [], 2: [], 3: [], 4: [], 5: [] };
  for (const r of D.roads) {
    if (p0 && (r.bb[2] < p0[0] - 0.02 || r.bb[0] > p1[0] + 0.02 || r.bb[3] < p0[1] - 0.02 || r.bb[1] > p1[1] + 0.02)) continue;
    const P = new Array(r.c.length);
    let x0 = 1e12, y0 = 1e12, x1 = -1e12, y1 = -1e12;
    const Wm = new Array(r.c.length / 2);
    for (let i = 0; i < r.c.length; i += 2) {
      const q = proj.fwd(r.c[i], r.c[i + 1]), x = q[0], y = -q[1];
      P[i] = x; P[i + 1] = y;
      Wm[i / 2] = i ? Wm[i / 2 - 1] + Math.hypot(x - P[i - 2], y - P[i - 1]) : 0;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
    }
    if (x1 < a || x0 > c || -y0 < b || -y1 > d) continue;
    out[r.t].push({ n: r.n, h: r.h, k: r.k, p: P, w: Wm, x0, x1, y0, y1 });
  }
  roadsByTier = out;
}
function lvl(n) { return n >= 6 ? 3 : n >= 3 ? 2 : n >= 1 ? 1 : 0; }
function renderMap() {
  mapRef = V.proj;
  gWorld.textContent = '';
  const proj = mapRef;
  const projPolys = polys => polys.map(poly => poly.map(ring => ring.map(p => proj.fwd(p[0], p[1]))));
  townPts = [];
  const townD = [];
  if (state.towns) for (const t of D.towns) {
    const pp = projPolys(t.polys);
    townD.push(pathD(pp));
    let a = 1e12, b = 1e12, c = -1e12, d = -1e12;
    for (const poly of pp) for (const q of poly[0]) { if (q[0] < a) a = q[0]; if (q[0] > c) c = q[0]; if (q[1] < b) b = q[1]; if (q[1] > d) d = q[1]; }
    townPts.push({ name: t.name, x0: a, x1: c, y0: -d, y1: -b, rank: t.pop || (c - a) * (d - b) });   // screen-style y (south positive)
  }
  townPts.sort((p, q) => q.rank - p.rank);
  regions = [];
  for (const c of D.counties) regions.push({ label: c.name.toUpperCase() + ' COUNTY', pp: projPolys(c.polys), kind: 'county' });
  for (const st of D.states) regions.push({ label: st.name.toUpperCase(), pp: projPolys(st.polys), kind: 'state' });
  const mk = (cls, d) => { const p = document.createElementNS(NS, 'path'); p.setAttribute('class', cls); p.setAttribute('d', d); gWorld.appendChild(p); return p; };
  const isOc = i => state.cty && V.own && i.s.county && i.s.county !== V.own;
  const plain = [], plainOc = [], special = [];
  for (const i of V.near) {
    if (i.inside || i.in || state.selected === i.s.key) special.push(i);
    else (isOc(i) ? plainOc : plain).push(pathD(i.pp));
  }
  if (townD.length) mk('town', townD.join(''));
  if (V.secHidden && V.hereTown) mk('townHere', pathD(projPolys(V.hereTown.polys)));
  if (state.basemap !== 'sections') mk('gridCase', V.near.map(i => pathD(i.pp)).join(''));   // white edge under the grid so it reads on any picture
  if (plain.length) mk('sec', plain.join(''));
  if (plainOc.length) mk('sec oc', plainOc.join(''));
  special.sort((a, b) => (a.inside - b.inside) || (a.in - b.in));
  for (const i of special)
    mk('sec' + (i.inside ? ' cur' : i.in ? ' in' : '') + (i.in || i.inside ? ' c' + lvl(V.counts.get(i.s.key) || 0) : '') +
      (state.selected === i.s.key ? ' sel' : '') + (isOc(i) ? ' oc' : ''), pathD(i.pp));
  buildRoads(proj);
  const topGrid = V.near.map(i => pathD(i.pp)).join('');
  if (roadsByTier) {
    const g = document.createElementNS(NS, 'g'); g.setAttribute('id', 'gRoads');
    for (const t of [5, 4, 3, 2, 1]) {
      const list = roadsByTier[t]; if (!list.length) continue;
      let d = '';
      for (const r of list) { const P = r.p; d += 'M' + P[0].toFixed(1) + ' ' + P[1].toFixed(1); for (let i = 2; i < P.length; i += 2) d += 'L' + P[i].toFixed(1) + ' ' + P[i + 1].toFixed(1); }
      for (const cls of ['roadCase', 'roadLine']) { const p = document.createElementNS(NS, 'path'); p.setAttribute('class', cls + ' rt' + t); p.setAttribute('d', d); g.appendChild(p); }
    }
    gWorld.appendChild(g);
    mk('secTop', topGrid);                                   // section lines stay on top, so a road shows as a colored edge on each side
  }
  if (townD.length) { const d = townD.join(''); mk('townCase', d); mk('townLine', d); }
  if (state.cty) for (const r of regions) {
    const d = pathD(r.pp);
    mk(r.kind === 'state' ? 'stCase' : 'ctyCase', d); mk(r.kind === 'state' ? 'stLine' : 'ctyLine', d);
  }
  if (V.hasLoc) {
    if (V.R > 0 && !state.center) {
      const c = document.createElementNS(NS, 'circle');
      c.setAttribute('id', 'ring'); c.setAttribute('r', V.R); gWorld.appendChild(c);
    }
    if (state.loc.source === 'gps' && state.loc.acc > 4 && !state.center) {
      const a = document.createElementNS(NS, 'circle');
      a.setAttribute('id', 'accCircle'); a.setAttribute('r', Math.min(state.loc.acc, 400)); gWorld.appendChild(a);
    }
  }
  $('pickBanner').classList.toggle('hidden', !state.pickMode);
  markPts = [];
  const minY = NGS_SINCE[state.ngsMin];
  if (state.ngs && D.marks) for (const m of D.marks) {
    if (minY) { const yr = +(/^\d{4}/.test(m.lastRecovered || '') ? m.lastRecovered.slice(0, 4) : 0); if (!yr || yr < minY) continue; }
    const p = mapRef.fwd(m.lon, m.lat); markPts.push({ m, id: m.pid, kind: 'ngs', x: p[0], y: -p[1] }); }
  if (state.cor && D.corners && V && V.ref) {
    const la = V.ref.lat, lo = V.ref.lon, dl = 0.6, dn = 0.6 / Math.cos(la * Math.PI / 180);     // only points near the search spot (about 40 mi)
    for (const c of D.corners) {
      if (c[1] < la - dl || c[1] > la + dl || c[2] < lo - dn || c[2] > lo + dn) continue;
      const p = mapRef.fwd(c[2], c[1]); markPts.push({ m: c, id: 'sso:' + c[0] + ':' + c[3], kind: 'cor', x: p[0], y: -p[1] });
    }
  }
  if (state.rebase) { state.rebase = false; view.cx = 0; view.cy = 0; }
  if (state.needFit) { state.needFit = false; fitView(); } else { sizeMap(); applyView(); }
  updateMapInfo();
}
/* County / state name tags: beside a border that separates two named regions, on each region's own side.
   North-south borders: text runs along the border, tops of letters toward the border (Knox reads top to bottom,
   Cedar bottom to top). East-west borders: normal upright text. Never diagonal. Very forgiving: if a tag does not fit
   it moves farther from the line, and if it still does not fit it is skipped. */
function regionTags() {
  const out = [];
  if (!regions.length || !mapRef) return out;
  const { W, H, s, cx, cy } = view, M = 14;
  const toN = (sx, sy) => [cx + (sx - W / 2) / s, -(cy + (sy - H / 2) / s)];
  const inR = (r, sx, sy) => { const q = toN(sx, sy); return inPolys(q[0], q[1], r.pp); };
  const other = (sx, sy, skip) => { for (const r of regions) if (r !== skip && inR(r, sx, sy)) return true; return false; };
  for (const R of regions) {
    let best = null, bd = 1e12;
    const L = R.label.length * 9 + 12, half = L / 2;
    for (const poly of R.pp) for (const ring of poly) for (let i = 0; i < ring.length - 1; i++) {
      const ax = W / 2 + (ring[i][0] - cx) * s, ay = H / 2 + (-ring[i][1] - cy) * s;
      const bx = W / 2 + (ring[i + 1][0] - cx) * s, by = H / 2 + (-ring[i + 1][1] - cy) * s;
      if ((ax < M && bx < M) || (ax > W - M && bx > W - M) || (ay < M && by < M) || (ay > H - M && by > H - M)) continue;
      const len = Math.hypot(bx - ax, by - ay); if (len < 1) continue;
      const tx = (bx - ax) / len, ty = (by - ay) / len, vertical = Math.abs(ty) > Math.abs(tx);
      const steps = Math.max(1, Math.min(40, Math.ceil(len / 40)));
      for (let k = 0; k <= steps; k++) {
        const px = ax + (bx - ax) * k / steps, py = ay + (by - ay) * k / steps;
        if (px < M || px > W - M || py < M || py > H - M) continue;
        let nx = -ty, ny = tx;
        if (!inR(R, px + nx * 10, py + ny * 10)) { nx = -nx; ny = -ny; if (!inR(R, px + nx * 10, py + ny * 10)) continue; }
        if (!other(px - nx * 28, py - ny * 28, R)) continue;              // other side must be a named region
        const ux = vertical ? (nx < 0 ? -1 : 1) : 0, uy = vertical ? 0 : (ny < 0 ? -1 : 1);
        const ex = vertical ? 0 : 1, ey = vertical ? 1 : 0;
        for (const gap of [14, 24, 34, 44]) {
          const tx0 = px + ux * gap, ty0 = py + uy * gap;
          const x1 = tx0 - ex * half, y1 = ty0 - ey * half, x2 = tx0 + ex * half, y2 = ty0 + ey * half;
          if (Math.min(x1, x2, tx0) < M || Math.max(x1, x2, tx0) > W - M || Math.min(y1, y2, ty0) < M || Math.max(y1, y2, ty0) > H - M) continue;
          let fits = true;                                 // the whole text, including its edge nearest the line, must sit inside the region
          for (let t = -1; t <= 1.01 && fits; t += 1 / 3) if (!inR(R, tx0 + ex * half * t - ux * 9, ty0 + ey * half * t - uy * 9)) fits = false;
          if (!fits) continue;
          const d = Math.hypot(tx0 - W / 2, ty0 - H / 2) + gap;
          if (d < bd) { bd = d; best = { x: tx0, y: ty0, rot: vertical ? (ux < 0 ? 90 : -90) : 0, label: R.label, w: L }; }
          break;
        }
      }
    }
    if (best) out.push(best);
  }
  return out;
}
const inAttrib = (x, y, W, H) => !$('attrib').classList.contains('hidden') && y > H - 24 && x > 60 && x < W - 60;
/* Road names and highway shields: bigger than the base map's, placed along straight stretches, highways first,
   never on top of section numbers or survey counts, and each name repeated no closer than about 200 px. */
function roadLabels(g, sx, sy, W, H, px, avoid) {
  if (!roadsByTier) return;
  const placed = [], byName = new Map();
  let count = 0;
  const s = view.s;
  const sp = 2 ** Math.ceil(Math.log2(260 / view.s));       // meters between repeat spots; doubles as you zoom out, so spots only drop out, never move
  const free = b => !avoid.some(r => Math.abs(r.x - b.x) < (r.w + b.w) / 2 && Math.abs(r.y - b.y) < (r.h + b.h) / 2) &&
                    !placed.some(r => Math.abs(r.x - b.x) < (r.w + b.w) / 2 && Math.abs(r.y - b.y) < (r.h + b.h) / 2);
  for (const tier of [1, 2, 3]) {
    if (tier === 2 && px < 45 || tier === 3 && px < 85) continue;
    for (const r of roadsByTier[tier]) {
      if (count >= 90) return;
      const text = tier === 1 ? r.h : r.n;
      if (!text) continue;
      if (sx(r.x1) < 0 || sx(r.x0) > W || sy(r.y1) < 0 || sy(r.y0) > H) continue;
      const n = r.p.length / 2, X = new Array(n), Y = new Array(n), L = new Array(n);
      for (let i = 0; i < n; i++) { X[i] = sx(r.p[2 * i]); Y[i] = sy(r.p[2 * i + 1]); L[i] = r.w[i] * s; }
      const total = L[n - 1];
      const tw = tier === 1 ? text.length * 8.5 + 16 : text.length * 7.4 + 10, th = tier === 1 ? 20 : 15;
      if (total < tw + 10) continue;
      const at = d => { let i = 1; while (i < n - 1 && L[i] < d) i++; const k = (d - L[i - 1]) / ((L[i] - L[i - 1]) || 1); return [X[i - 1] + (X[i] - X[i - 1]) * k, Y[i - 1] + (Y[i] - Y[i - 1]) * k]; };
      // label spots are fixed to the road itself (its middle, then multiples of 2^n meters), so names slide with the map instead of hopping
      const cands = [total / 2];
      const js = []; for (let j = 1; j * sp * s < total; j++) js.push(j);
      js.sort((p, q) => (q & -q) - (p & -p) || p - q);           // spots that stay on the grid at coarser zooms come first, so zooming adds names but never moves one
      for (const j of js) cands.push(j * sp * s);
      const key = tier === 1 ? r.k + text : text, gap = tier === 1 ? 280 : 200;
      for (const d of cands) {
        if (d - tw / 2 < 0 || d + tw / 2 > total) continue;
        const a = at(d - tw / 2), b = at(d + tw / 2), cxp = (a[0] + b[0]) / 2, cyp = (a[1] + b[1]) / 2;
        if (cxp < 12 || cxp > W - 12 || cyp < 12 || cyp > H - 12 || inAttrib(cxp, cyp, W, H)) continue;
        const dx = b[0] - a[0], dy = b[1] - a[1], len = Math.hypot(dx, dy) || 1;
        let bend = 0;                                              // keep the text on a nearly straight stretch
        for (let i = 1; i < n - 1; i++) if (L[i] > d - tw / 2 && L[i] < d + tw / 2) bend = Math.max(bend, Math.abs((X[i] - a[0]) * dy - (Y[i] - a[1]) * dx) / len);
        if (bend > 6) continue;
        let deg = Math.atan2(dy, dx) * 180 / Math.PI;
        if (deg > 90) deg -= 180; else if (deg < -90) deg += 180;
        const rad = deg * Math.PI / 180, box = { x: cxp, y: cyp, w: Math.abs(Math.cos(rad)) * tw + Math.abs(Math.sin(rad)) * th, h: Math.abs(Math.sin(rad)) * tw + Math.abs(Math.cos(rad)) * th };
        const prev = byName.get(key) || [];
        if (prev.some(q => Math.hypot(q[0] - cxp, q[1] - cyp) < gap) || !free(box)) continue;
        placed.push(box); prev.push([cxp, cyp]); byName.set(key, prev); count++;
        const e = document.createElementNS(NS, 'g');
        e.setAttribute('transform', `translate(${cxp.toFixed(1)} ${cyp.toFixed(1)}) rotate(${deg.toFixed(1)})`);
        if (tier === 1) e.innerHTML = `<rect class="shield ${r.k}" x="${-tw / 2 + 2}" y="-10" width="${tw - 4}" height="20" rx="${r.k === 'US' ? 4 : 10}"/><text class="shieldTx">${esc(text)}</text>`;
        else e.innerHTML = `<text class="roadName t${tier}">${esc(text)}</text>`;
        g.appendChild(e);
        break;
      }
    }
  }
}
function drawLabels() {
  gLabels.textContent = '';
  if (!V) return;
  const { W, H, s, cx, cy } = view;
  const px = MI * s;                      // pixels per mile
  const sx = x => W / 2 + (x - cx) * s, sy = y => H / 2 + (y - cy) * s;
  const gRoad = document.createElementNS(NS, 'g'); gLabels.appendChild(gRoad);   // road names sit under the numbers and counts
  const avoid = [];
  if (px >= 32) {
    for (const i of V.near) {
      let x = sx(i.c[0]), y = sy(i.c[1]);
      if (x < -20 || y < -20 || x > W + 20 || y > H + 20 || inAttrib(x, y, W, H)) continue;
      const n = V.counts.get(i.s.key) || 0;
      if (state.center && Math.hypot(x - W / 2, y - H / 2) < 40) {             // crosshair on top of the count: nudge it diagonally, staying inside its own section
        const D1 = NUDGE, k = D1 / Math.SQRT2, hw = 6 + String(n).length * 4 + 2;
        const inside = (px_, py_) => inPolys(view.cx + (px_ - W / 2) / view.s, -(view.cy + (py_ - H / 2) / view.s), i.pp);
        let best = null, bd = -1; i.nudged = 0;
        for (const sgn of [1, -1]) {                                            // +1 = north-east, -1 = south-west
          const cx_ = x + sgn * k, cy_ = y - sgn * k;
          const pts_ = [[0, -22], [0, 18], [-hw, -22], [hw, -22], [-hw, 18], [hw, 18], [0, 0]];
          if (!pts_.every(([a, b]) => inside(cx_ + a, cy_ + b))) continue;
          const away = Math.hypot(cx_ - W / 2, cy_ - H / 2);                    // farther from the crosshair wins; a tie alternates by section number
          const score = away + ((i.s.sec % 2 ? sgn : -sgn) * 0.01);
          if (score > bd) { bd = score; best = [cx_, cy_]; i.nudged = sgn; }
        }
        if (best) { x = best[0]; y = best[1]; }
      }
      const t = document.createElementNS(NS, 'text');
      t.setAttribute('class', 'secNum'); t.setAttribute('x', x); t.setAttribute('y', y - (n && (i.in || i.inside) ? 13 : 0));
      t.textContent = i.s.sec; gLabels.appendChild(t);
      avoid.push({ x, y: y - (n && (i.in || i.inside) ? 13 : 0), w: 26, h: 18 });
      if (n && (i.in || i.inside)) {
        const g = document.createElementNS(NS, 'g');
        const w = 12 + String(n).length * 8;
        avoid.push({ x, y: y + 7, w: w + 4, h: 24 });
        g.innerHTML = `<rect class="pillBg" x="${x - w / 2}" y="${y - 3}" width="${w}" height="20" rx="10"/>` +
          `<text class="pillTx" x="${x}" y="${y + 7.5}">${n}</text>`;
        gLabels.appendChild(g);
      }
    }
  } else if (px >= 16) {                    // too small for circles: section numbers stay (crosshair or not), a plain count goes under them when there is room
    for (const i of V.near) {
      const x = sx(i.c[0]), y = sy(i.c[1]);
      if (x < -20 || y < -20 || x > W + 20 || y > H + 20 || inAttrib(x, y, W, H)) continue;
      const n = V.counts.get(i.s.key) || 0;
      const withN = px >= 24 && n && (i.in || i.inside) && Math.hypot(x - W / 2, y - H / 2) > 24;
      const t = document.createElementNS(NS, 'text');
      t.setAttribute('class', 'secNum'); t.setAttribute('x', x); t.setAttribute('y', withN ? y - 5 : y); t.textContent = i.s.sec; t.style.fontSize = px < 24 ? '10px' : '11px'; gLabels.appendChild(t);
      avoid.push({ x, y: withN ? y - 5 : y, w: 22, h: 14 });
      if (withN) {
        const c = document.createElementNS(NS, 'text');
        c.setAttribute('class', 'secNum'); c.setAttribute('x', x); c.setAttribute('y', y + 9); c.textContent = n;
        c.style.fontWeight = '700'; c.style.fill = '#143325'; gLabels.appendChild(c);
        avoid.push({ x, y: y + 9, w: 20, h: 14 });
      }
    }
  }
  const townPlaced = [];                  // town names: biggest first, never overlapping, about 12 at most (drawn last, so roads give way)
  if (state.towns) {
    for (const q of townPts) {
      if (townPlaced.length >= 12) break;
      const bx0 = sx(q.x0), bx1 = sx(q.x1), by0 = sy(q.y0), by1 = sy(q.y1);
      if (bx1 < 0 || bx0 > W || by1 < 0 || by0 > H) continue;
      const w = q.name.length * 8 + 12, h = 20;
      let x = (Math.max(bx0, 0) + Math.min(bx1, W)) / 2, y;
      if (by1 - by0 < 26 || bx1 - bx0 < w * 0.8) { y = by0 - 12; if (y < 14) y = by1 + 12; }   // small on screen: name sits beside the town
      else y = (Math.max(by0, 0) + Math.min(by1, H)) / 2;                                      // large: name sits on the part you can see
      x = Math.max(w / 2 + 4, Math.min(W - w / 2 - 4, x)); y = Math.max(14, Math.min(H - 14, y));
      if (townPlaced.some(r => Math.abs(r.x - x) < (r.w + w) / 2 && Math.abs(r.y - y) < (r.h + h) / 2)) continue;
      townPlaced.push({ x, y, w, h, name: q.name });
    }
  }
  for (const r of townPlaced) avoid.push(r);
  roadLabels(gRoad, sx, sy, W, H, px, avoid);
  // county and state name tags: over the survey-count circles, under town names
  if (state.cty) for (const t of regionTags()) {
    const g = document.createElementNS(NS, 'g');
    g.setAttribute('transform', `translate(${t.x.toFixed(1)} ${t.y.toFixed(1)}) rotate(${t.rot})`);
    const bg = document.createElementNS(NS, 'rect');
    bg.setAttribute('class', 'tagBg'); bg.setAttribute('x', -t.w / 2); bg.setAttribute('y', -10); bg.setAttribute('width', t.w); bg.setAttribute('height', 20); bg.setAttribute('rx', 10);
    const e = document.createElementNS(NS, 'text');
    e.setAttribute('class', 'ctyName'); e.textContent = t.label;
    g.append(bg, e); gLabels.appendChild(g);
  }
  if (markPts.length && px >= 12) {
    let n = 0;
    for (const q of markPts) {
      const x = sx(q.x), y = sy(q.y);
      if (x < -12 || y < -12 || x > W + 12 || y > H + 12) continue;
      if (++n > 900) break;
      let t;
      if (q.kind === 'cor') {                                   // SSO corner: square, same footprint as the NGS triangle
        t = document.createElementNS(NS, 'rect');
        t.setAttribute('x', x - 7.5); t.setAttribute('y', y - 9); t.setAttribute('width', 15); t.setAttribute('height', 15);
        t.setAttribute('class', 'ck' + (state.selMark === q.id ? ' sel' : ''));
      } else {
        t = document.createElementNS(NS, 'polygon');
        t.setAttribute('points', `${x},${y - 9} ${x - 8},${y + 6} ${x + 8},${y + 6}`);
        t.setAttribute('class', 'mk' + (state.selMark === q.id ? ' sel' : ''));
      }
      gLabels.appendChild(t);
    }
  }
  for (const pl of townPlaced) {
    const t = document.createElementNS(NS, 'text');
    t.setAttribute('class', 'townName'); t.setAttribute('x', pl.x); t.setAttribute('y', pl.y); t.textContent = pl.name; gLabels.appendChild(t);
  }
  if (V.hasLoc && state.center) {
    if (V.R > 0) {
      const c = document.createElementNS(NS, 'circle');
      c.setAttribute('class', 'ring2'); c.setAttribute('cx', W / 2); c.setAttribute('cy', H / 2); c.setAttribute('r', V.R * s);
      gLabels.appendChild(c);
    }
    if (state.gps) {                                   // your real position, as a normal blue dot
      const p = mapRef.fwd(state.gps.lon, state.gps.lat);
      const g = document.createElementNS(NS, 'circle');
      g.setAttribute('class', 'you'); g.setAttribute('cx', sx(p[0])); g.setAttribute('cy', sy(-p[1])); g.setAttribute('r', 8);
      gLabels.appendChild(g);
    }
    const cx0 = W / 2, cy0 = H / 2, a = 8, b = 20;
    const d = `M${cx0 - b} ${cy0}H${cx0 - a}M${cx0 + a} ${cy0}H${cx0 + b}M${cx0} ${cy0 - b}V${cy0 - a}M${cx0} ${cy0 + a}V${cy0 + b}`;
    for (const cls of ['xhd', 'xh']) { const pth = document.createElementNS(NS, 'path'); pth.setAttribute('d', d); pth.setAttribute('class', cls); gLabels.appendChild(pth); }
  } else if (V.hasLoc) {
    const d = document.createElementNS(NS, 'circle');
    d.setAttribute('class', 'you'); d.setAttribute('cx', sx(0)); d.setAttribute('cy', sy(0)); d.setAttribute('r', 8);
    gLabels.appendChild(d);
  }
}
const CARD = ['north', 'northeast', 'east', 'southeast', 'south', 'southwest', 'west', 'northwest'];
function updateMapInfo() {
  const box = $('mapInfo');
  const mk = state.selMark && markPts.find(q => q.id === state.selMark);
  $('miList').classList.toggle('hidden', !!mk);
  if (!mk) $('miExtra').classList.add('hidden');
  $('miSheet').classList.toggle('hidden', !mk); $('miNav').classList.toggle('hidden', !mk);
  if (mk && mk.kind === 'cor') {
    const c = mk.m, dx = mk.x, dn = -mk.y, d = Math.hypot(dx, dn);
    const dir = CARD[Math.round(((Math.atan2(dx, dn) * 180 / Math.PI + 360) % 360) / 45) % 8];
    const far = d < 0.1 * MI ? `${Math.round(d * FT)} ft` : `${(d / MI).toFixed(1)} mi`;
    const m = /^(NE|NW|SE|SW|N|E|S|W|C)(\d{1,2})\s+T(\d+)N\s?R(\d+)([EW])$/i.exec(c[3]);
    const KIND = { NE: 'NE corner', NW: 'NW corner', SE: 'SE corner', SW: 'SW corner', N: 'North quarter corner', E: 'East quarter corner', S: 'South quarter corner', W: 'West quarter corner', C: 'Center of section' };
    $('miTitle').textContent = m ? `SSO corner: ${KIND[m[1].toUpperCase()]}, Section ${+m[2]}` : `SSO corner: ${c[3] || c[0]}`;
    $('miCount').textContent = `${c[0]} · ${far} ${dir} of ${state.center ? 'the map center' : 'you'}`;
    const bits = [];
    if (m) bits.push(`T${+m[3]}N R${+m[4]}${m[5].toUpperCase()}`);
    if (c[4]) bits.push(`Submitted by ${c[4]}${c[5] ? ', ' + c[5] : ''}`);
    if (c[6]) bits.push(`Ellipsoid height ${Math.round(c[6] * FT).toLocaleString()} ft (published)`);
    bits.push('Approximate position');
    $('miExtra').textContent = bits.join(' · ');
    $('miExtra').classList.remove('hidden');
    $('miSheet').textContent = 'SSO page'; $('miSheet').href = 'https://sso.nebraska.gov/nescdb/nesc.html';
    $('miNav').href = `https://www.google.com/maps/dir/?api=1&destination=${c[1]},${c[2]}`;
    box.classList.remove('hidden'); return;
  }
  if (mk) {
    $('miSheet').textContent = 'Datasheet';
    const m = mk.m, dx = mk.x, dn = -mk.y, d = Math.hypot(dx, dn);
    const dir = CARD[Math.round(((Math.atan2(dx, dn) * 180 / Math.PI + 360) % 360) / 45) % 8];
    const far = d < 0.1 * MI ? `${Math.round(d * FT)} ft` : `${(d / MI).toFixed(1)} mi`;
    $('miTitle').textContent = `NGS mark: ${m.name || m.pid}`;
    $('miCount').textContent = `${m.pid} · ${far} ${dir} of ${state.center ? 'the map center' : 'you'}`;
    const bits = [];
    const tp = (m.monumentType || '').replace(/^[A-Z0-9]+\s*=\s*/, '');
    if (tp) bits.push(tp.charAt(0) + tp.slice(1).toLowerCase());
    const yr = /^\d{4}/.test(m.lastRecovered || '') ? m.lastRecovered.slice(0, 4) : '';     // "UNK" and the like are left out
    if (m.condition) {
      const c = m.condition.charAt(0) + m.condition.slice(1).toLowerCase();
      bits.push(yr ? `Last recovery ${yr}: ${c.toLowerCase()}${m.recoveredBy ? ' (' + m.recoveredBy + ')' : ''}` : 'Condition: ' + c.toLowerCase());
    } else if (yr) bits.push('Last recovered ' + yr);
    const el = parseFloat(m.orthoHt);
    if (isFinite(el)) {                                                                      // published in meters; shown in feet
      const rough = !/\.\d/.test(String(m.orthoHt));                                          // whole meters only: lower precision
      bits.push(`Elevation ${rough ? 'about ' : ''}${Math.round(el * 3.28084).toLocaleString()} ft (${m.vertDatum || 'NAVD 88'}, published)`);
    }
    $('miExtra').textContent = bits.join(' · ');
    $('miExtra').classList.toggle('hidden', !bits.length);
    $('miSheet').href = `https://www.ngs.noaa.gov/cgi-bin/ds_mark.prl?PidBox=${encodeURIComponent(m.pid)}`;
    $('miNav').href = `https://www.google.com/maps/dir/?api=1&destination=${m.lat},${m.lon}`;
    box.classList.remove('hidden'); return;
  }
  const s = state.selected && D.byKey.get(state.selected);
  if (!s) { box.classList.add('hidden'); return; }
  const np = secPlats(s.key, state.filters).length;
  const n = (V.counts.get(s.key) !== undefined ? V.counts.get(s.key) : (D.bySec.get(s.key) || []).filter(sv => passes(sv, state.filters)).length + np) - np;
  $('miTitle').textContent = `Section ${s.sec} · ${trLabel(s.twp, s.rge, s.dir)}`;
  $('miCount').textContent = V.secHidden ? '' : `${n} survey${n === 1 ? '' : 's'}${np ? ` + ${np} plat${np === 1 ? '' : 's'}` : ''} list this section`;
  $('miList').classList.toggle('hidden', !!V.secHidden);
  box.classList.remove('hidden');
}

/* map gestures */
const pts = new Map();
let gest = null;
svg.addEventListener('pointerdown', e => {
  svg.setPointerCapture(e.pointerId);
  pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
  gest = { moved: 0, t: Date.now(), x: e.clientX, y: e.clientY, multi: pts.size > 1 || (gest && gest.multi && pts.size > 0) };
  if (pts.size > 1) gest.multi = true;
});
svg.addEventListener('pointermove', e => {
  const p = pts.get(e.pointerId); if (!p) return;
  const r = svg.getBoundingClientRect();
  if (pts.size === 1) {
    if (!gest.drag && Math.hypot(e.clientX - gest.x, e.clientY - gest.y) < 8) return;     // a steady-ish tap is not a drag
    gest.drag = true;
    const dx = e.clientX - p.x, dy = e.clientY - p.y;
    view.cx -= dx / view.s; view.cy -= dy / view.s;
    gest.moved += Math.abs(dx) + Math.abs(dy);
  } else if (pts.size === 2) {
    const [a, b] = [...pts.values()];
    const other = a === p ? b : a;
    const d0 = Math.hypot(a.x - b.x, a.y - b.y);
    const m0 = { x: (a.x + b.x) / 2 - r.left, y: (a.y + b.y) / 2 - r.top };
    const na = a === p ? { x: e.clientX, y: e.clientY } : a, nb = b === p ? { x: e.clientX, y: e.clientY } : b;
    const d1 = Math.hypot(na.x - nb.x, na.y - nb.y);
    const m1 = { x: (na.x + nb.x) / 2 - r.left, y: (na.y + nb.y) / 2 - r.top };
    const ns = Math.max(ZOOM.min, Math.min(ZOOM.max, view.s * (d0 ? d1 / d0 : 1)));
    const wx = view.cx + (m0.x - view.W / 2) / view.s, wy = view.cy + (m0.y - view.H / 2) / view.s;
    view.s = ns; view.cx = wx - (m1.x - view.W / 2) / ns; view.cy = wy - (m1.y - view.H / 2) / ns;
    gest.drag = true; gest.moved += 20; void other;
  }
  p.x = e.clientX; p.y = e.clientY;
  applyView();
  scheduleCommit();
});
function endPointer(e) {
  if (!pts.has(e.pointerId)) return;
  pts.delete(e.pointerId);
  if (pts.size === 0 && gest && !gest.multi && gest.moved < 8 && Date.now() - gest.t < 700 && e.type === 'pointerup') mapTap(e.clientX, e.clientY);
  if (pts.size === 0) { gest = null; scheduleCommit(); }
}
svg.addEventListener('pointerup', endPointer);
svg.addEventListener('pointercancel', endPointer);
svg.addEventListener('wheel', e => {
  e.preventDefault();
  const r = svg.getBoundingClientRect(), mx = e.clientX - r.left, my = e.clientY - r.top;
  const ns = Math.max(ZOOM.min, Math.min(ZOOM.max, view.s * Math.exp(-e.deltaY * 0.0015)));
  const wx = view.cx + (mx - view.W / 2) / view.s, wy = view.cy + (my - view.H / 2) / view.s;
  view.s = ns; view.cx = wx - (mx - view.W / 2) / ns; view.cy = wy - (my - view.H / 2) / ns;
  applyView();
  scheduleCommit();
}, { passive: false });

function mapTap(clientX, clientY) {
  if (!V) return;
  const r = svg.getBoundingClientRect();
  const x = view.cx + (clientX - r.left - view.W / 2) / view.s;
  const y = -(view.cy + (clientY - r.top - view.H / 2) / view.s);     // meters, north up
  if (state.pickMode) {
    setManual(mapRef.lat0 + y / mapRef.ky, mapRef.lon0 + x / mapRef.kx);
    return;
  }
  if (markPts.length) {
    const lx = clientX - r.left, ly = clientY - r.top;
    let best = null, bd = 26;
    for (const q of markPts) {
      const d = Math.hypot(view.W / 2 + (q.x - view.cx) * view.s - lx, view.H / 2 + (q.y - view.cy) * view.s - 3 - ly);
      if (d < bd) { bd = d; best = q; }
    }
    if (best) { state.selMark = best.id; state.selected = null; drawLabels(); updateMapInfo(); return; }
  }
  let hit = null;
  const tl = mapRef.lon0 + x / mapRef.kx, tb = mapRef.lat0 + y / mapRef.ky;
  for (const i of V.near) {
    const b = i.s.bbox;
    if (tl < b[0] || tl > b[2] || tb < b[1] || tb > b[3]) continue;
    if (inPolys(x, y, i.pp)) { hit = i; break; }
  }
  state.selected = hit ? hit.s.key : null; state.selMark = null;
  renderMap();
}

/* ---------- UI wiring ---------- */
/* Back-button handling: every screen layered on top of the map (List tab, menu, layers panel, about)
   gets one history entry. Back closes the top one; Back from the bare map leaves the app. */
const nav = { stack: [] };
function pushUi(name) { nav.stack.push(name); try { history.pushState({ slh: nav.stack.length }, ''); } catch (e) { /* ignore */ } }
function closeUi(name) {
  if (name === 'list') showTab('map');
  else if (name === 'menu') $('menu').classList.add('hidden');
  else if (name === 'layers') $('layersOv').classList.add('hidden');
  else if (name === 'about') $('disclaimer').classList.add('hidden');
  else if (name === 'offline') $('offline').classList.add('hidden');
  else if (name === 'pick') $('pickOv').classList.add('hidden');
}
window.addEventListener('popstate', e => {
  const d = (e.state && e.state.slh) || 0;
  while (nav.stack.length > d) closeUi(nav.stack.pop());
});
function unwind(name) {                       // close `name` and everything above it
  const idx = nav.stack.lastIndexOf(name);
  if (idx < 0) return false;
  const before = nav.stack.length;
  history.go(-(before - idx));
  setTimeout(() => { if (nav.stack.length === before) while (nav.stack.length > idx) closeUi(nav.stack.pop()); }, 450);
  return true;
}
function openUi(name) {
  if (nav.stack.includes(name)) return;
  if (name === 'menu') $('menu').classList.remove('hidden');
  else if (name === 'layers') $('layersOv').classList.remove('hidden');
  else if (name === 'pick') $('pickOv').classList.remove('hidden');
  pushUi(name);
}
function showTab(t) {
  state.tab = t;
  $('tab-map').classList.toggle('hidden', t !== 'map');
  $('tab-list').classList.toggle('hidden', t !== 'list');
  $('tabMapBtn').classList.toggle('on', t === 'map');
  $('tabListBtn').classList.toggle('on', t === 'list');
  if (t === 'map') { sizeMap(); applyView(); }
}
function goList() { if (state.tab !== 'list') { showTab('list'); pushUi('list'); } }
function goMap() { if (!unwind('list')) showTab('map'); }
function closeMenu() { if (!unwind('menu')) $('menu').classList.add('hidden'); }
// The disclaimer is shown on first use, again once a year, and again whenever its wording changes (raise DISC_VERSION).
const DISC_VERSION = 3, DISC_DAYS = 365;
function ackState() {                             // 'ok' | 'first' | 'again'
  let a = null; try { a = JSON.parse(store('slhAck') || 'null'); } catch (e) { a = null; }
  if (!a) return store('slhAccepted') ? 'again' : 'first';   // the older yes/no flag counts as "seen before"
  const age = Date.now() - a.t;
  return a.v === DISC_VERSION && age >= 0 && age < DISC_DAYS * 864e5 ? 'ok' : 'again';
}
function showDisclaimer(mode) {                   // mode: 'first' | 'again' | 'about'
  $('disclaimer').dataset.mode = mode;
  $('dOk').textContent = mode === 'about' ? 'Close' : 'I understand';
  $('dRemind').classList.toggle('hidden', mode !== 'again');
  $('disclaimer').classList.remove('hidden');
}
function wire() {
  try { history.replaceState({ slh: 0 }, ''); } catch (e) { /* ignore */ }
  $('tabMapBtn').onclick = goMap;
  $('tabListBtn').onclick = goList;
  $('menuBtn').onclick = () => { if (nav.stack.includes('menu')) closeMenu(); else { state.goOpen = curSrc() === 'entered'; syncGoto(); renderMenu(); openUi('menu'); } };
  $('goRow').onclick = () => { state.goOpen = !state.goOpen; renderGoto(); };
  $('optAllCty').onchange = () => { state.allCty = $('optAllCty').checked; fillGoto(+$('gTwp').value || 0, $('gRge').value, +$('gSec').value || 0); renderGoto(); };
  $('gRge').onchange = $('gSec').onchange = () => { $('gotoMsg').classList.add('hidden'); updateGoBtn(); };
  $('mOffline').onclick = () => { pushUi('offline'); renderOffline(); $('offline').classList.remove('hidden'); verifySaved(); };
  $('oClose').onclick = () => { if (!unwind('offline')) $('offline').classList.add('hidden'); };
  $('oList').onclick = e => {                       // empty -> kept; kept <-> saved automatically
    const c = e.target.dataset && e.target.dataset.c; if (!c) return;
    e.preventDefault();
    const sv = savedMap()[c];
    setPinned(c, !(sv && sv.pin));
  };
  $('oClear').onclick = clearSaved;
  $('menu').onclick = e => { if (e.target === $('menu')) closeMenu(); };
  $('mAbout').onclick = () => { pushUi('about'); showDisclaimer('about'); };           // opens over the menu, so Close or Back returns to it
  $('gTwp').onchange = () => fillGoto(+$('gTwp').value || 0, $('gRge').value, +$('gSec').value || 0);
  $('gotoGo').onclick = doGoto;
  for (const b of $('srcSeg').children) b.onclick = () => chooseSrc(b.dataset.src);
  $('pickCancel').onclick = () => { state.pickMode = false; renderMap(); };
  $('dOk').onclick = () => { if ($('disclaimer').dataset.mode !== 'about') store('slhAck', JSON.stringify({ v: DISC_VERSION, t: Date.now() })); if (!unwind('about')) $('disclaimer').classList.add('hidden'); };
  $('layersBtn').onclick = () => openUi('layers');
  $('layersOv').onclick = e => { if (e.target === $('layersOv')) unwind('layers'); };
  $('optNames').onchange = e => { state.names = e.target.checked; store('slhNames', state.names ? '1' : '0'); refresh(); };
  $('updGo').onclick = () => location.reload();

  let rafPending = false;
  $('radius').oninput = e => {
    state.radiusIdx = +e.target.value; state.shown = PAGE; state.selected = null;
    $('radiusText').textContent = radiusText(state.radiusIdx);
    $('pinBtn').classList.toggle('on', state.radiusIdx === 0);
    if (!rafPending) { rafPending = true; requestAnimationFrame(() => { rafPending = false; state.needFit = true; refresh(); }); }
  };
  $('pinBtn').onclick = () => { $('radius').value = 0; $('radius').oninput({ target: $('radius') }); };
  $('pinBtn').classList.add('on');

  $('fLs').onclick = () => openPick('ls');
  $('fSub').onclick = () => openPick('sub');
  $('pickOv').onclick = e => { if (e.target === $('pickOv')) unwind('pick'); };
  $('pickClose').onclick = () => unwind('pick');
  $('pickQ').oninput = e => { pick.q = e.target.value; renderPick(); };
  $('pickList').onchange = e => { const c = e.target; if (c.dataset.v === undefined) return; c.checked ? pick.draft.add(c.dataset.v) : pick.draft.delete(c.dataset.v); pickApplyText(); };
  $('pickAll').onclick = () => { for (const o of pickShown()) pick.draft.add(o.v); renderPick(); };
  $('pickClear').onclick = () => { pick.draft.clear(); renderPick(); };
  $('pickApply').onclick = () => { state.filters[pick.kind] = new Set(pick.draft); state.shown = PAGE; unwind('pick'); refresh(); };
  const setRange = (a, b, live) => {             // a, b: years; handle order is kept (start never after end)
    a = Math.max(D.yMin, Math.min(D.yMax, Math.round(a) || D.yMin)); b = Math.max(D.yMin, Math.min(D.yMax, Math.round(b) || D.yMax));
    if (a > b) [a, b] = [b, a];
    state.filters.y0 = a <= D.yMin ? null : a; state.filters.y1 = b >= D.yMax ? null : b;
    setYears(a, b);
    if (!live) { state.shown = PAGE; refresh(); }
  };
  for (const id of ['rY0', 'rY1']) {
    $(id).oninput = () => setRange(+$('rY0').value, +$('rY1').value, true);
    $(id).onchange = () => setRange(+$('rY0').value, +$('rY1').value, false);
  }
  for (const id of ["fY0", "fY1"]) $(id).onchange = () => setRange(+$('fY0').value, +$('fY1').value, false);
  $('optSecInTown').onchange = e => { state.secInTown = e.target.checked; store('slhSecInTown', state.secInTown ? '1' : '0'); state.selected = null; state.shown = PAGE; refresh(); };
  $('optTownSv').onchange = e => { state.townSv = e.target.checked; store('slhTownSv', state.townSv ? '1' : '0'); state.shown = PAGE; refresh(); };
  $('clearBtn').onclick = clearFilters;
  $('sortBtn').onclick = () => { state.sort = state.sort === 'near' ? 'new' : 'near'; refresh(); };
  $('chips').onclick = e => { if (e.target.dataset.chip === 'sec') { state.filters.sec = null; refresh(); } };
  $('moreBtn').onclick = () => { state.shown += PAGE; renderList(); };
  $('filterPill').onclick = clearFilters;
  $('results').onclick = e => {
    if (e.target.dataset.clear) { clearFilters(); return; }
    const b = e.target.closest('[data-multi]'); if (!b) return;
    $('sh' + b.dataset.multi).classList.toggle('hidden');
  };
  $('recenter').onclick = () => {                 // from Map Center, a section you entered or a tapped spot: go back to GPS; already on GPS: re-center the view
    if (curSrc() === 'gps') { fitView(); return; }
    if (state.gpsBlocked) { toast(GPS_OFF); return; }
    chooseSrc('gps');
  };
  for (const r of document.querySelectorAll('input[name=bm]')) r.onchange = () => {
    state.basemap = r.value; store('slhBase2', r.value); applyBasemap(); renderMenu();
  };
  $('lyNgs').onchange = e => {
    state.ngs = e.target.checked; store('slhNgs', state.ngs ? '1' : '0');
    state.selMark = null; if (state.ngs) loadNgs(); refresh();
  };
  for (const k of ['glo', 'blm', 'sso']) $('ly' + k[0].toUpperCase() + k.slice(1)).onchange = e => {
    state[k] = e.target.checked; store('slh' + k[0].toUpperCase() + k.slice(1), state[k] ? '1' : '0'); state.shown = PAGE; refresh();
  };
  $('lyCor').onchange = e => {
    state.cor = e.target.checked; store('slhCor', state.cor ? '1' : '0');
    state.selMark = null; if (state.cor) loadCorners(); refresh();
  };
  $('ngsSinceR').oninput = e => { state.ngsMin = +e.target.value; store('slhNgsMin', String(state.ngsMin)); state.selMark = null; refresh(); };
  $('lyRoads').onchange = e => { state.roads = e.target.checked; store('slhRoads', state.roads ? '1' : '0'); applyBasemap(); };
  $('lyTown').onchange = e => { state.towns = e.target.checked; store('slhTown', state.towns ? '1' : '0'); refresh(); };
  $('lyCty').onchange = e => { state.cty = e.target.checked; store('slhCty', state.cty ? '1' : '0'); refresh(); };
  $('miClose').onclick = () => { state.selected = null; state.selMark = null; renderMap(); };
  $('miList').onclick = () => { state.filters.sec = state.selected; state.shown = PAGE; refresh(); goList(); };
  new ResizeObserver(() => { sizeMap(); applyView(); }).observe($('mapWrap'));
  window.addEventListener('scroll', () => { if (window.scrollX || window.scrollY) window.scrollTo(0, 0); }, { passive: true });
  document.addEventListener('focusin', () => setTimeout(() => window.scrollTo(0, 0), 50));
  document.addEventListener('focusout', () => setTimeout(() => window.scrollTo(0, 0), 50));
  if (window.visualViewport) for (const ev of ['scroll', 'resize']) visualViewport.addEventListener(ev, () => { if (visualViewport.offsetTop || visualViewport.offsetLeft) window.scrollTo(0, 0); });
}

/* ---------- "new version available" notice ---------- */
let lastVerCheck = 0;
async function checkVersion() {
  if (Date.now() - lastVerCheck < 120000) return;
  lastVerCheck = Date.now();
  try {
    const r = await fetch('version.json?t=' + Date.now(), { cache: 'no-store' });
    if (!r.ok) return;
    const j = await r.json();
    if (j.version && j.version !== VERSION) $('updateBar').classList.remove('hidden');
  } catch (e) { /* offline or missing: say nothing */ }
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') checkVersion(); });

/* ---------- start ---------- */
(async function init() {
  wire();
  if ('serviceWorker' in navigator) { try { navigator.serviceWorker.register('sw.js'); } catch (e) { /* ignore */ } }
  { const a = ackState(); if (a !== 'ok') showDisclaimer(a); }
  watchPermission();
  $('secLabel').textContent = 'Loading data…';
  try { await loadData(); }
  catch (err) {
    $('secLabel').textContent = 'Could not load data';
    $('subLabel').textContent = 'Check your connection and reload. ' + err.message;
    return;
  }
  for (const id of ['rY0', 'rY1']) { $(id).min = D.yMin; $(id).max = D.yMax; }
  for (const id of ['fY0', 'fY1']) { let o = ''; for (let y = D.yMin; y <= D.yMax; y++) o += `<option>${y}</option>`; $(id).innerHTML = o; }
  state.ready = true;
  checkVersion();
  applyBasemap();
  if (state.ngs) loadNgs();
  if (state.cor) loadCorners();
  const q = new URLSearchParams(location.search);
  const lat = parseFloat(q.get('lat')), lon = parseFloat(q.get('lon'));
  if (isFinite(lat) && isFinite(lon)) { state.mode = 'manual'; state.loc = { lat, lon, acc: 0, source: 'manual' }; state.needFit = true; }
  else { state.needFit = true; startGPS(); }
  const r = parseFloat(q.get('r'));
  if (isFinite(r)) { state.radiusIdx = RADII.reduce((best, v, i) => Math.abs(v - r) < Math.abs(RADII[best] - r) ? i : best, 0); $('radius').value = state.radiusIdx; $('radiusText').textContent = radiusText(state.radiusIdx); $('pinBtn').classList.toggle('on', state.radiusIdx === 0); }
  refresh();
})();
