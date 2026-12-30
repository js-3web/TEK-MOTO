// app.js — "mózg" aplikacji: łączy mapę, przyciski i usługi.
// Ogólny schemat działania:
//   1. Użytkownik coś robi (dotyka mapy, klika przycisk) → "zdarzenie" (event).
//   2. Funkcja obsługi zdarzenia zmienia STAN (obiekt `state` poniżej).
//   3. Po zmianie stanu wołamy funkcję draw…/render…, która odświeża mapę i listy.
// Dzięki temu jest jedno źródło prawdy (state), a ekran zawsze z niego wynika.

import * as G from './geo.js';
import { planStops } from './geo.js';
import * as W from './wiki.js';
import { parseGpx, joinTracks, writeGpx } from './gpx.js';
import { splitToLinks } from './gmaps.js';
import * as S from './services.js';
import * as T from './time.js';
import { SURF, matchSurface } from './surface.js';
import * as C from './scenery.js';
import { LEGS, legType, legKey, groupLegs, legWhole, buildStages, trackLeg, suggestDays } from './stages.js';
import { initLibrary } from './library.js';
import { initNav } from './nav.js';
import { loadSettings, saveSettings, saveLayer, deleteLayer, listLayers } from './store.js';

const VERSION = '0.12.2';
const $ = id => document.getElementById(id);
// ikona z zestawu w index.html (<symbol id="i-...">)
const ic = name => `<svg class="ic"><use href="#i-${name}"/></svg>`;
// kolor z arkusza CSS (zmienia się z motywem dzień/noc)
const cssVar = n => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
const esc = s => String(s ?? '').replace(/[<>&"]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c]));

// ---------------- STAN ----------------
const state = {
  settings: loadSettings(),
  waypoints: [],     // [{lat, lon, name}] — punkty planowanej trasy
  candidates: [],    // warianty z silników tras
  route: null,       // aktywna trasa: {name, pts, offroad, source}
  gpx: null,         // ostatnio wczytany plik: {tracks, wpts}
  weather: [],
  fuel: [],
  me: null,         // [lat, lon] — ostatnio ustalona pozycja
  layers: [],       // ślady TET/RATS zapisane w telefonie
  history: [],      // poprzednie wersje trasy (do „Cofnij”)
  pick: null,       // tryb wskazywania punktów na mapie
  trip: { days: 1, hour: '09:00', ends: null, lodging: {} }, // podział na dni; ends = końce dni w metrach
  planType: 'route', // co planujemy: 'route' (do celu), 'stages' (etapy), 'loop' (pętla)
  legs: new Map(),  // policzone etapy: klucz -> {cands, idx, err} (stages.js → legKey)
  pool: null,       // sprawdzone już drogi dla tych samych punktów: {key, list}
  scene: null,      // pole krajobrazu dla okolicy (scenery.js)
  wxCache: null,    // pobrana prognoza godzinowa dla obecnej trasy
  places: {},       // znalezione miejsca: kategoria -> lista
};
let library = null; // zakładka „Trasy” (library.js), uruchamiana na końcu pliku

// ---------------- MAPA ----------------
// Leaflet to biblioteka do map. Kafelki (tiles) to małe obrazki 256×256 px,
// z których składa się mapa; pobieramy je z serwerów OpenStreetMap.
// tolerance: 12 px — łatwiej trafić palcem w cienką linię śladu
const map = L.map('map', { zoomControl: false, renderer: L.canvas({ tolerance: 12 }) }).setView([51.25, 22.57], 9); // Lublin
const osm = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
  maxZoom: 19, attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
}).addTo(map);
const topo = L.tileLayer('https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png', {
  maxZoom: 17, attribution: '© OpenStreetMap, SRTM | styl © <a href="https://opentopomap.org">OpenTopoMap</a> (CC-BY-SA)'
});
const layerCtl = L.control.layers({ 'Mapa drogowa': osm, 'Mapa terenowa': topo }, null, { position: 'topright' }).addTo(map);
const svgRenderer = L.svg({ padding: .5 }); // trasa w SVG: można ją animować (rysowanie od startu)
L.control.zoom({ position: 'topright' }).addTo(map);

const layers = {
  candidates: L.layerGroup().addTo(map),
  route: L.layerGroup().addTo(map),
  wps: L.layerGroup().addTo(map),
  weather: L.layerGroup().addTo(map),
  fuel: L.layerGroup().addTo(map),
  places: L.layerGroup().addTo(map),
  wiki: L.layerGroup().addTo(map),
  days: L.layerGroup().addTo(map),
  me: L.layerGroup().addTo(map),
};
// Szeroki ekran (laptop, tablet poziomo): panel stoi z lewej strony zamiast wysuwać się z dołu.
const wideQuery = window.matchMedia('(min-width: 900px)');

// ---------------- POMOCNIKI UI ----------------
let toastT;
function toast(msg, ms = 2600) {
  const t = $('toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('show'), ms);
}
async function busy(btn, fn) {
  // zapamiętujemy całą zawartość przycisku (z ikoną), na czas pracy pokazujemy "kręciołek"
  const html = btn.innerHTML; btn.disabled = true; btn.classList.add('busy');
  try { return await fn(); }
  catch (e) { console.error(e); toast('❌ ' + e.message, 5000); }
  finally { btn.disabled = false; btn.classList.remove('busy'); if (!btn.dataset.keep) btn.innerHTML = html; delete btn.dataset.keep; }
}
function setSheet(size) { $('sheet').className = size; }

// ---------------- MOTYW: dzień / noc ----------------
const darkQuery = window.matchMedia('(prefers-color-scheme: dark)');
function applyTheme() {
  const t = state.settings.theme === 'auto' ? (darkQuery.matches ? 'night' : 'day') : state.settings.theme;
  document.documentElement.dataset.theme = t;
  document.querySelector('meta[name=theme-color]').content = t === 'night' ? '#17211E' : '#F3F5F1';
  if (state.route) { drawRoute(false); drawProfile(); }
}
darkQuery.addEventListener?.('change', applyTheme);
$('grip').onclick = () => {
  if (sheetDrag.justDragged) return;
  const c = $('sheet').className;
  setSheet(c === 'min' ? 'half' : c === 'half' ? 'full' : 'min');
};

// ---------------- PRZECIĄGANIE PANELU PALCEM ----------------
// Panel ma 3 położenia: min (same zakładki), half (pół ekranu), full (prawie cały).
// Ciągniesz za uchwyt albo pasek zakładek; panel jedzie za palcem, a po puszczeniu
// "dociąga się" do najbliższego położenia. Szybki ruch (machnięcie) przeskakuje
// od razu w stronę ruchu. Z treści panelu da się go zsunąć w dół,
// gdy treść jest przewinięta na samą górę.
const sheetDrag = { active: false, justDragged: false };
function sheetSnaps() {
  const vh = window.innerHeight, safeB = parseFloat(getComputedStyle($('sheet')).paddingBottom) || 0;
  return { min: 108 + safeB, half: vh * 0.5, full: vh * 0.88 };
}
function dragStart(y) {
  if (wideQuery.matches) return; // na laptopie panel jest nieruchomy
  const el = $('sheet');
  Object.assign(sheetDrag, { active: true, moved: false, y0: y, h0: el.getBoundingClientRect().height, t: performance.now(), lastY: y, v: 0 });
}
function dragMove(y) {
  if (!sheetDrag.active) return false;
  const dy = y - sheetDrag.y0;
  if (!sheetDrag.moved && Math.abs(dy) < 6) return false; // drobne drgnięcie palca = zwykłe stuknięcie
  const el = $('sheet'), snaps = sheetSnaps();
  if (!sheetDrag.moved) { sheetDrag.moved = true; el.classList.add('dragging'); }
  const now = performance.now();
  sheetDrag.v = (y - sheetDrag.lastY) / Math.max(1, now - sheetDrag.t); // prędkość w px/ms (+ w dół)
  sheetDrag.t = now; sheetDrag.lastY = y;
  const h = Math.min(snaps.full + 20, Math.max(snaps.min - 20, sheetDrag.h0 - dy));
  el.style.height = h + 'px';
  return true;
}
function dragEnd() {
  if (!sheetDrag.active) return;
  sheetDrag.active = false;
  if (!sheetDrag.moved) return;
  const el = $('sheet'), snaps = sheetSnaps(), h = el.getBoundingClientRect().height;
  const order = ['min', 'half', 'full'];
  let target;
  if (Math.abs(sheetDrag.v) > 0.5) {
    // machnięcie: następne położenie w kierunku ruchu
    const cur = order.reduce((a, k) => Math.abs(snaps[k] - h) < Math.abs(snaps[a] - h) ? k : a, 'min');
    const i = order.indexOf(cur), dir = sheetDrag.v > 0 ? -1 : 1;
    target = order[Math.min(2, Math.max(0, (snaps[cur] - h) * dir > 0 ? i : i + dir))];
  } else {
    target = order.reduce((a, k) => Math.abs(snaps[k] - h) < Math.abs(snaps[a] - h) ? k : a, 'min');
  }
  el.classList.remove('dragging'); el.style.height = '';
  setSheet(target);
  // kliknięcie, które przeglądarka wyśle po puszczeniu palca, nie ma przełączać zakładki
  sheetDrag.justDragged = true; setTimeout(() => sheetDrag.justDragged = false, 350);
}
// Uchwyt i pasek zakładek: zdarzenia "pointer" (działają dla palca i myszy).
for (const handle of [$('grip'), $('tabs')]) {
  handle.addEventListener('pointerdown', e => { if (e.button === 0 || e.pointerType !== 'mouse') dragStart(e.clientY); });
}
window.addEventListener('pointermove', e => { if (dragMove(e.clientY)) e.preventDefault(); }, { passive: false });
window.addEventListener('pointerup', dragEnd);
window.addEventListener('pointercancel', dragEnd);
// Kliknięcie zakładki tuż po przeciągnięciu ignorujemy.
$('tabs').addEventListener('click', e => { if (sheetDrag.justDragged) { e.stopPropagation(); e.preventDefault(); } }, true);
// Treść panelu: zsuwanie w dół, gdy lista jest przewinięta do góry (zdarzenia "touch", bo iPhone
// przewija treść sam i inaczej nie dałoby się odróżnić przewijania od zsuwania).
document.querySelectorAll('.tab').forEach(tab => {
  let startY = null, pulling = false;
  tab.addEventListener('touchstart', e => { startY = e.touches[0].clientY; pulling = false; }, { passive: true });
  tab.addEventListener('touchmove', e => {
    if (startY == null) return;
    const y = e.touches[0].clientY;
    if (!pulling && tab.scrollTop <= 0 && y - startY > 8) { pulling = true; dragStart(startY); }
    if (pulling) { dragMove(y); e.preventDefault(); }
  }, { passive: false });
  tab.addEventListener('touchend', () => { if (pulling) dragEnd(); startY = null; pulling = false; });
  tab.addEventListener('touchcancel', () => { if (pulling) dragEnd(); startY = null; pulling = false; });
});
document.querySelectorAll('#tabs button').forEach(b => b.onclick = () => {
  document.querySelectorAll('#tabs button').forEach(x => x.classList.toggle('active', x === b));
  document.querySelectorAll('.tab').forEach(t => t.classList.toggle('active', t.id === 'tab-' + b.dataset.tab));
  if ($('sheet').className === 'min') setSheet('half');
  if (b.dataset.tab === 'export') renderExport();
  if (b.dataset.tab === 'lib') library.render();
  if (b.dataset.tab === 'weather') renderWhen();
  if (b.dataset.tab === 'settings') renderSettings();
});
const needRoute = () => { if (!state.route) throw new Error('Najpierw wyznacz trasę albo wczytaj GPX.'); return state.route; };

// ---------------- PLANOWANIE: punkty ----------------
function pinIcon(n, kind = '') { return L.divIcon({ className: '', html: `<div class="pin ${kind}"><b>${n}</b></div>`, iconSize: [30, 30], iconAnchor: [15, 34] }); }

function renderWaypoints() {
  layers.wps.clearLayers();
  state.waypoints.forEach((w, i) => {
    const kind = i === 0 ? 'start' : i === state.waypoints.length - 1 && i > 0 ? 'end' : '';
    const m = L.marker([w.lat, w.lon], { icon: pinIcon(i + 1, kind), draggable: true }).addTo(layers.wps);
    m.on('dragend', () => { const p = m.getLatLng(); w.lat = p.lat; w.lon = p.lng; w.name = `punkt ${p.lat.toFixed(4)}, ${p.lng.toFixed(4)}`; renderWaypoints();
      if (state.route?.fromPlan && state.waypoints.length > 1) $('routeBtn').click(); // przesunięty punkt = nowa trasa
    });
  });
  const st = state.planType === 'stages';
  $('wpList').classList.toggle('stages', st);
  $('wpList').innerHTML = state.waypoints.map((w, i) => (st && i ? legRow(i) : '') + `
    <li><span class="grow">${esc(w.name)}</span>
      ${i ? `<button class="ghost" data-up="${i}" aria-label="przesuń wyżej">▲</button>` : ''}
      <button class="ghost" data-del="${i}" aria-label="usuń punkt">✕</button></li>`).join('') ||
    `<li class="empty sub">${st ? 'Dodaj punkty w kolejności jazdy, np. dom, koniec autostrady, początek szutrów, nocleg.' : 'Dodaj start i cel: wyszukaj miejsce, stuknij mapę albo „Tu jestem”.'}</li>`;
  renderStages();
}
$('wpList').onclick = e => {
  const b = e.target.closest('button'); if (!b) return;
  if (b.closest('.leg')) return legClick(b, +b.closest('.leg').dataset.leg);
  const up = b.dataset.up, del = b.dataset.del;
  if (up != null && +up > 0) { const a = state.waypoints; [a[up - 1], a[up]] = [a[up], a[up - 1]]; }
  if (del != null) state.waypoints.splice(+del, 1);
  renderWaypoints();
};
function addWaypoint(lat, lon, name) {
  state.waypoints.push({ lat, lon, name: name || `punkt ${lat.toFixed(4)}, ${lon.toFixed(4)}` });
  renderWaypoints();
}

map.on('click', e => {
  if (lineDrag.just) return; // to było puszczenie przeciąganej trasy, nie stuknięcie
  if (state.pick) { handlePick(e.latlng); return; } // tryb wskazywania punktów (edytor)
  // Dotknięcie mapy: w zakładce Planer dodaje punkt; gdy jest trasa — pokazuje kilometr.
  const planOpen = $('tab-plan').classList.contains('active');
  if (planOpen && $('tapAdd').checked) { addWaypoint(e.latlng.lat, e.latlng.lng); return; }
  if (state.route) {
    const n = G.nearest(state.route.pts, [e.latlng.lat, e.latlng.lng]);
    if (n.d < 3000) {
      const kmAt = G.cumulative(state.route.pts)[n.i] / 1000;
      L.popup().setLatLng(state.route.pts[n.i]).setContent(`km ${kmAt.toFixed(1)}`).openOn(map);
    }
  }
});

$('searchBtn').onclick = () => busy($('searchBtn'), async () => {
  const q = $('search').value.trim(); if (!q) return;
  const res = await S.geocode(q);
  $('searchResults').innerHTML = res.map((r, i) => `<li><span class="grow">${esc(r.name.split(',').slice(0, 2).join(','))}<div class="sub">${esc(r.name.split(',').slice(2, 5).join(','))}</div></span><button class="secondary" data-i="${i}">Dodaj</button></li>`).join('') || '<li class="sub">Nic nie znaleziono — spróbuj nazwy miejscowości.</li>';
  $('searchResults').onclick = e => {
    const r = res[e.target.closest('button')?.dataset.i]; if (!r) return;
    addWaypoint(r.lat, r.lon, r.name.split(',').slice(0, 2).join(','));
    map.setView([r.lat, r.lon], 11); $('searchResults').innerHTML = ''; $('search').value = '';
  };
});
$('search').addEventListener('keydown', e => { if (e.key === 'Enter') $('searchBtn').click(); });

// ---------------- LOKALIZACJA ----------------
// navigator.geolocation to wbudowane API przeglądarki. iPhone pyta o zgodę;
// jeśli raz odmówiono (albo wyłączone są usługi lokalizacji), dostajemy błąd z kodem:
//   1 = brak zgody, 2 = brak sygnału, 3 = przekroczony czas.
function getPosition(opts) {
  return new Promise((res, rej) => navigator.geolocation.getCurrentPosition(res, rej, opts));
}
async function locate() {
  if (!('geolocation' in navigator)) throw new Error('Ta przeglądarka nie udostępnia lokalizacji.');
  let p;
  try {
    p = await getPosition({ enableHighAccuracy: true, timeout: 12000, maximumAge: 60000 });
  } catch (e) {
    if (e.code === 1) { showLocationHelp(); throw new Error('Brak zgody na lokalizację — instrukcja poniżej.'); }
    // druga próba: mniej dokładnie (sieć/Wi-Fi), ale szybciej
    try { p = await getPosition({ enableHighAccuracy: false, timeout: 15000, maximumAge: 300000 }); }
    catch (e2) {
      if (e2.code === 1) showLocationHelp();
      throw new Error(e2.code === 3 ? 'Nie udało się ustalić pozycji w 15 s — spróbuj na zewnątrz.' : 'Brak sygnału lokalizacji.');
    }
  }
  state.me = [p.coords.latitude, p.coords.longitude];
  layers.me.clearLayers();
  L.circle(state.me, { radius: p.coords.accuracy, color: '#4aa3ff', weight: 1, fillOpacity: .12, interactive: false }).addTo(layers.me);
  L.circleMarker(state.me, { radius: 8, color: '#fff', weight: 3, fillColor: '#2F7FB5', fillOpacity: 1, interactive: false }).addTo(layers.me);
  return state.me;
}
function showLocationHelp() {
  const standalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone;
  const box = document.createElement('div');
  box.className = 'alert warn'; box.id = 'locHelp';
  const android = /Android/i.test(navigator.userAgent);
  box.innerHTML = android ? `<b>Jak włączyć lokalizację na Androidzie:</b><br>
    1. Ustawienia → Lokalizacja → <b>włączona</b>.<br>
    2. Ustawienia → Aplikacje → Chrome → Uprawnienia → Lokalizacja → <b>Zezwalaj tylko podczas używania</b>.<br>
    3. W Chrome: ikona kłódki/ustawień obok adresu → Uprawnienia → <b>Lokalizacja → Zezwalaj</b>. Potem odśwież stronę.<br>`
  : `<b>Jak włączyć lokalizację na iPhonie:</b><br>
    1. Ustawienia → Prywatność i ochrona → Usługi lokalizacji → <b>włączone</b>.<br>
    2. Tamże, na liście: <b>Witryny Safari → Podczas używania aplikacji</b> (+ włącz „Dokładna lokalizacja”).<br>
    3. Otwórz ten adres w Safari, stuknij <b>aA</b> (lub ikonę ustawień) w pasku adresu → <b>Ustawienia witryny → Lokalizacja → Zezwalaj</b>.<br>
    ${standalone ? '4. Jeśli w aplikacji z ekranu głównego dalej nie działa, a w Safari działa — to znany problem nowszych wersji iOS z aplikacjami webowymi. Wtedy planuj w karcie Safari albo ustaw start dotykiem mapy.' : ''}`;
  box.innerHTML += `
    <div class="row"><button id="locHelpClose" class="ghost">Zamknij</button></div>`;
  document.getElementById('locHelp')?.remove();
  $('tab-plan').prepend(box);
  $('locHelpClose').onclick = () => box.remove();
  document.querySelector('#tabs [data-tab=plan]').click();
}

$('locBtn').onclick = () => busy($('locBtn'), async () => {
  const me = await locate();
  state.waypoints.unshift({ lat: me[0], lon: me[1], name: '📍 moja lokalizacja' });
  renderWaypoints(); map.setView(me, 11);
});

// Przycisk 📍 na mapie: tylko pokazuje, gdzie jestem.
const LocateCtl = L.Control.extend({
  options: { position: 'topright' },
  onAdd() {
    const b = L.DomUtil.create('button', 'leaflet-bar locate-btn');
    b.title = 'Pokaż moją pozycję'; b.setAttribute('aria-label', 'Pokaż moją pozycję'); b.innerHTML = ic('locate');
    L.DomEvent.disableClickPropagation(b);
    b.onclick = async () => {
      try { const me = await locate(); map.setView(me, Math.max(map.getZoom(), 12)); }
      catch (e) { toast('❌ ' + e.message, 5000); }
    };
    return b;
  }
});
new LocateCtl().addTo(map);

$('loopBtn').onclick = () => {
  if (!state.waypoints.length) return;
  const f = state.waypoints[0]; addWaypoint(f.lat, f.lon, f.name + ' (powrót)');
};
$('clearBtn').onclick = () => {
  state.waypoints = []; state.candidates = []; state.legs.clear(); renderWaypoints();
  layers.candidates.clearLayers(); $('candidates').innerHTML = '';
};

// przełącznik Szybka / Kręta / Bardzo kręta ustawia ukrytą listę #mode
function syncModeButtons() { document.querySelectorAll('[data-mode]').forEach(b => { const on = b.dataset.mode === $('mode').value; b.classList.toggle('on', on); b.setAttribute('aria-checked', on); }); }
document.querySelectorAll('[data-mode]').forEach(b => b.onclick = () => { setMode(b.dataset.mode); if (b.dataset.mode !== 'fast') { state.settings.prefer = b.dataset.mode; saveSettings(state.settings); reorder(); } }); // zapamiętujemy, co wolisz
function setMode(m) { $('mode').value = m; syncModeButtons(); }
$('mode').onchange = syncModeButtons;

// Zmiana „Kręta/Widokowa” przestawia gotowe propozycje od razu, bez nowego szukania
// (chyba że trasa była już ręcznie poprawiana, wtedy jej nie ruszamy).
function reorder() {
  const l = state.candidates; if (!l.length || !l.every(c => c.beauty) || state.history.length || !l.some(c => c.source === state.route?.source)) return;
  C.rank(l, $('mode').value); selectCandidate(0);
}
// przełącznik „Trasa do celu / Losowa pętla”
function setPlanType(type) {
  const was = state.planType; state.planType = type;
  document.querySelectorAll('[data-plan]').forEach(b => { const on = b.dataset.plan === type; b.classList.toggle('on', on); b.setAttribute('aria-checked', on); });
  $('loopBox').classList.toggle('hidden', type !== 'loop');
  for (const id of ['routeBtn', 'loopBtn']) $(id).classList.toggle('hidden', type === 'loop');
  $('modeBox').classList.toggle('hidden', type === 'stages'); $('stageHelp').classList.toggle('hidden', type !== 'stages');
  if (type === 'stages') { state.candidates = []; layers.candidates.clearLayers(); $('candidates').innerHTML = ''; }
  $('modeBox').classList.toggle('two', type === 'loop'); document.querySelector('[data-mode=fast]').classList.toggle('hidden', type === 'loop'); // pętla „szybka” nie ma sensu
  if (type === 'loop' && $('mode').value === 'fast') setMode(state.settings.prefer);
  if (was !== type) renderWaypoints();
}
document.querySelectorAll('[data-plan]').forEach(b => b.onclick = () => setPlanType(b.dataset.plan));

// ---------------- KRAJOBRAZ ----------------
// Pobiera mapę krajobrazu dla okolicy punktów `pts` z zapasem `padM` metrów (albo używa pobranej wcześniej).
// Gdy serwer nie odpowie, zwraca null: wtedy szukamy po samych zakrętach i mówimy o tym wprost.
async function sceneFor(pts, padM) {
  const [[s, w], [n, e]] = G.bounds(pts), dy = padM / 110540, dx = padM / (111320 * Math.cos((s + n) / 2 * Math.PI / 180));
  const box = [[s - dy, w - dx], [n + dy, e + dx]];
  if (C.covers(state.scene, box)) return state.scene;
  for (let k = 0; k < 2; k++) {
    try { return state.scene = await C.loadField(box); }
    catch (err) { console.warn('krajobraz:', err); if (!k) await new Promise(r => setTimeout(r, 1500)); }
  }
  toast('Mapa krajobrazu nie odpowiada. Szukam po samych zakrętach.', 5000);
  return null;
}
const judge = (c, F) => { if (F) c.beauty = C.beauty(c.pts, F, c.roads); };
// Krótki opis, dlaczego trasa dostała taką ocenę.
function beautyText(b) {
  const p = x => Math.round(x * 100);
  return [`las ${p(b.forest)}%`, b.water > .02 ? `woda w pobliżu ${p(b.water)}%` : '', b.hills == null ? '' : b.hills > .6 ? 'góry i duże wzniesienia' : b.hills > .42 ? 'pagórki' : 'raczej płasko',
    b.urban > .03 ? `zabudowa ${p(b.urban)}%` : '', b.dk > .02 ? `krajowe ${p(b.dk)}%` : 'bez dróg krajowych', b.dw > .02 ? `wojewódzkie ${p(b.dw)}%` : ''].filter(Boolean).join(', ');
}

// ---------------- LOSOWA PĘTLA ----------------
// Losujemy 400 pętli na mapie krajobrazu i bierzemy najładniejsze (scenery.js → scenicLoops),
// wyznaczamy przez nie trasę i mierzymy. Gdy długość odbiega o ponad 12%, skalujemy okrąg i próbujemy jeszcze raz.
// Z kilku prób zostają 3 najlepsze wg wybranego kryterium (scenery.js → rank).
const DIRS = ['północ', 'północny wschód', 'wschód', 'południowy wschód', 'południe', 'południowy zachód', 'zachód', 'północny zachód'];
async function viaRoute(pts, box = {}, maxSpur = 6000) {
  let r;
  if (!box.noExclude) try { r = (await S.osrmRoute(pts, { exclude: 'motorway' }))[0]; } catch { }
  if (!r) { r = (await S.osrmRoute(pts))[0]; box.noExclude = true; }
  r.pts = G.cleanVias(r.pts, r.legs, maxSpur); r.distance = G.length(r.pts);
  return r;
}
$('loopGen').onclick = () => busy($('loopGen'), async () => {
  const target = Math.max(30, Math.min(600, +$('loopKm').value || 200)) * 1000, btn = $('loopGen');
  if (!state.waypoints.length) {
    btn.textContent = 'Ustalam pozycję…';
    const me = await locate(); state.waypoints = [{ lat: me[0], lon: me[1], name: 'moja lokalizacja' }];
  }
  state.waypoints = [state.waypoints[0]]; renderWaypoints();
  const w = state.waypoints[0], start = [w.lat, w.lon], rand = G.rng(Date.now() % 1e9), fixed = $('loopDir').value, box = {}, list = [];
  const base = rand() * 360; let err = null;
  btn.textContent = 'Czytam krajobraz okolicy';
  const pref = $('mode').value, F = await sceneFor([start], target * 0.3);
  // widoki najważniejsze: wszystkie próby przez ładne okolice; zakręty najważniejsze: część prób losowo, żeby nie pominąć krętych dróg
  const plan = F ? C.scenicLoops(start, target, fixed === '' ? null : +fixed, F, rand, pref === 'scenic' ? 7 : 4) : [];
  for (let k = 0; k < 7; k++) {
    btn.textContent = `Szukam pętli ${k + 1} z 7`;
    // kierunek dowolny: próby rozkładamy równo dookoła; wybrany: lekkie odchylenia
    const brg = plan[k]?.brg ?? (fixed === '' ? (base + k * 144) % 360 : (+fixed + (rand() - 0.5) * 40 + 360) % 360), seed = Math.floor(rand() * 1e9);
    // przy poprawce długości rozciągamy lub ściskamy całą pętlę względem startu
    const line = sc => plan[k] ? plan[k].line.map(p => [start[0] + (p[0] - start[0]) * sc, start[1] + (p[1] - start[1]) * sc]) : G.loopPoints(start, target, brg, G.rng(seed), sc);
    try {
      let r = await viaRoute(line(1), box, 30000);
      if (Math.abs(r.distance / target - 1) > 0.12) {
        const r2 = await viaRoute(line(Math.max(0.4, Math.min(2, target / r.distance))), box, 30000);
        if (Math.abs(r2.distance - target) < Math.abs(r.distance - target)) r = r2;
      }
      const dir = DIRS[Math.round(brg / 45) % 8];
      const c = { ...r, curv: G.bendiness(r.pts), overlap: G.selfOverlap(r.pts), source: `Pętla na ${dir}`, loop: true, title: `${/^(punkt|moja|📍)/.test(w.name) ? 'Pętla' : w.name.split(',')[0] + ', pętla'} na ${dir}, ${G.km(r.distance)} km` };
      judge(c, F); list.push(c);
    } catch (e) { err = e; }
  }
  if (!list.length) throw new Error('Serwer tras nie odpowiedział: ' + (err?.message || ''));
  // wada = nawroty albo długość inna od zadanej o ponad 12%
  list.forEach(c => { c.deadEnd = c.overlap > 0.06; c.bad = c.deadEnd || Math.abs(c.distance / target - 1) > 0.12; });
  C.rank(list, pref);
  state.candidates = list.slice(0, 3);
  selectCandidate(0);
});

// ---------------- WYZNACZANIE TRASY ----------------
// Pobieramy kilka wariantów i liczymy dla każdego "krętość" (stopnie skrętu na km).
async function getCandidates(wps, mode, progress, variants = state.settings.variants) {
  const pts = wps.map(w => [w.lat, w.lon]);
  const tasks = [
    S.osrmRoute(pts, { alternatives: pts.length === 2 }),
  ];
  if (mode !== 'fast') {
    tasks.push(S.osrmRoute(pts, { exclude: 'motorway' }));
    tasks.push(S.brouterRoute(pts, 'car-eco', 0).then(r => [r]));
    tasks.push(S.brouterRoute(pts, 'car-eco', 1).then(r => [r]));
  }
  // allSettled = czekamy na wszystkie; jeśli któryś serwer zawiedzie, reszta i tak działa.
  const res = await Promise.allSettled(tasks);
  const list = res.filter(r => r.status === 'fulfilled').flatMap(r => r.value);
  if (!list.length) throw new Error('Żaden silnik tras nie odpowiedział: ' + (res[0].reason?.message || ''));

  let F = null, searched = false;
  if (mode === 'scenic' || mode === 'very') {
    // Z 500 losowych przebiegów wybieramy te przez najładniejsze okolice, wyznaczamy je na drogach,
    // a na koniec ulepszamy zwycięzcę. Przy „Krętej” połowa prób to zwykłe objazdy, bez patrzenia na widoki.
    progress?.('Czytam krajobraz okolicy');
    F = await sceneFor(pts, Math.max(8000, Math.max(...pts.map((p, i) => i ? G.dist(pts[i - 1], p) : 0)) * 0.4));
    if (F) {
      searched = true;
      const rand = G.rng(Date.now() % 1e9), box = {}, extra = Math.min(3, Math.floor(variants / 3)), base = variants - extra;
      // Drogi sprawdzone wcześniej dla tych samych punktów zostają w puli, więc kolejne szukanie
      // (także w drugim trybie) może wynik tylko poprawić.
      const key = pts.map(p => p.map(x => x.toFixed(4))).join('|');
      if (state.pool?.key !== key) state.pool = { key, n: 0, list: [] };
      const done = state.pool.list;
      const plain = mode === 'very' ? Math.floor(base / 2) : 0, lines = C.scenicLines(pts, F, rand, base - plain, state.settings.maxDetour);
      for (let k = 0; k < plain; k++) { const d = G.detourVariant(pts, rand, 0.12 + 0.06 * (k % 3)); if (d.length > pts.length) lines.push(d); }
      const run = async (line, k) => {
        progress?.(`Sprawdzam drogę ${k + 1} z ${lines.length + extra}`);
        try {
          const r = await viaRoute(line, box, 20000); r.curv = G.bendiness(r.pts); r.overlap = G.selfOverlap(r.pts); judge(r, F);
          r.source = `Wariant ${++state.pool.n}`; r.line = line; done.push(r);
        } catch { /* pojedynczy nieudany wariant pomijamy */ }
      };
      for (let k = 0; k < lines.length; k++) await run(lines[k], k);
      const short = Math.min(...list.map(c => G.length(c.pts))), spread = Math.max(4000, G.length(pts) * 0.12);
      for (let k = 0; k < extra && done.length; k++) {
        done.forEach(r => r.bad = r.overlap > 0.04 || r.distance > short * state.settings.maxDetour);
        await run(C.mutate(C.rank([...done], mode)[0].line, F, rand, spread / (k + 1)), lines.length + k);
      }
      list.push(...done);
      if (done.length > 40) { C.rank(done, mode); done.length = 40; }
    }
  }
  if (!searched && (mode === 'very' || mode === 'scenic')) {
    // Zapasowo, bez mapy krajobrazu: dokładamy punkty z boku trasy (objazdy) i sprawdzamy wiele wariantów.
    // Każdy wariant to jedno zapytanie do OSRM (limit 1/s), więc trwa to kilkanaście sekund.
    const n = variants, seed = Date.now() % 100000;
    let exclude = 'motorway', fails = 0;
    for (let v = 0; v < n; v++) {
      progress?.(`Sprawdzam objazd ${v + 1} z ${n}`);
      const via = G.detourVariant(pts, G.rng(seed + v), 0.12 + 0.06 * (v % 3));
      try {
        let r;
        try { r = (await S.osrmRoute(via, { exclude }))[0]; }
        catch (e) { if (!exclude) throw e; exclude = null; r = (await S.osrmRoute(via))[0]; } // serwer nie zna "exclude"
        r.pts = G.cleanVias(r.pts, r.legs, 20000); // bez wjazdów w ślepe drogi
        r.source = `Objazd ${v + 1}`; r.via = via; list.push(r);
      } catch { fails++; /* pojedynczy nieudany wariant pomijamy */ }
    }
    if (fails === n && n) toast('Objazdy nie zadziałały — pokazuję zwykłe warianty.', 4000);
  }
  // Długość liczymy zawsze z geometrii — każdy serwer liczy ją trochę inaczej.
  for (const c of list) {
    c.distance = G.length(c.pts);
    c.curv = G.bendiness(c.pts);
    c.overlap = G.selfOverlap(c.pts);
    judge(c, F);
  }
  // Usuwamy duplikaty (różne serwery potrafią zwrócić tę samą drogę).
  return list.filter((c, i) => !list.slice(0, i).some(o =>
    Math.abs(o.distance - c.distance) < c.distance * 0.005 && Math.abs(o.curv - c.curv) < 1));
}

$('routeBtn').onclick = () => state.planType === 'stages' ? runStages() : busy($('routeBtn'), async () => {
  if (state.waypoints.length < 2) throw new Error('Potrzebne są co najmniej 2 punkty.');
  const mode = $('mode').value;
  const btn = $('routeBtn');
  const list = sortRoads(await getCandidates(state.waypoints, mode, msg => btn.textContent = msg), mode);
  state.candidates = list;
  selectCandidate(0);
});
// Oznacza wady (za długa, nawroty) i układa propozycje od najlepszej.
function sortRoads(list, mode) {
  const shortest = Math.min(...list.map(c => c.distance));
  const maxRatio = state.settings.maxDetour;
  list.forEach(c => {
    c.ratio = c.distance / shortest;
    c.tooLong = mode !== 'fast' && c.ratio > maxRatio;
    c.deadEnd = c.overlap > 0.04; // >4% trasy jazdy tam i z powrotem
    c.bad = c.tooLong || c.deadEnd;
  });
  if (mode === 'fast') list.sort((a, b) => a.duration - b.duration);
  else C.rank(list, mode);
  return list;
}

// ---------------- ETAPY ----------------
// Każdy odcinek między punktami ma własny rodzaj drogi (pole `leg` przy punkcie, DO którego jedziemy).
// Policzone etapy leżą w state.legs, a gotowa trasa pamięta, z którego etapu jest każdy jej kawałek.
// Dlatego po zmianie liczymy tylko to, czego brakuje (stages.js → buildStages).
const legSegs = i => { const a = state.waypoints[i - 1], b = state.waypoints[i], s = groupLegs(state.route?.segments).legs.get(legKey(a, b)); return legWhole(s, a, b) ? s : null; };
const hours = s => `${Math.floor(s / 3600)}:${String(Math.floor(s % 3600 / 60)).padStart(2, '0')} h`;
const segTime = s => G.length(s.pts) / 1000 / G.speedOf(s, state.settings.speedRoad, state.settings.speedOff) * 3600;
function legRow(i) {
  const w = state.waypoints[i], type = legType(w), key = legKey(state.waypoints[i - 1], w), c = state.legs.get(key), segs = legSegs(i) || c?.cands?.[c.idx]?.segs;
  let info = '';
  if (segs) {
    const m = segs.reduce((a, s) => a + G.length(s.pts), 0), off = segs.filter(s => s.type === 'track').reduce((a, s) => a + G.length(s.pts), 0), now = c?.cands?.[c.idx];
    info = `<b>${G.km(m)} km</b><span>${hours(segs.reduce((a, s) => a + segTime(s), 0))}</span>` +
      (type === 'track' ? `<span>terenu ${G.km(off)} km</span>` : now ? `<span>${now.curv.toFixed(0)}°/km${now.look != null ? `, widoki ${now.look}` : ''}</span>` : '') +
      (c?.cands?.length > 1 ? `<button class="chip" data-legdo="next">Inna droga (${c.idx + 1} z ${c.cands.length})</button>` : '') +
      (type === 'very' || type === 'scenic' ? '<button class="chip" data-legdo="more">Szukaj dalej</button>' : '');
  } else if (c?.err) info = `<span class="bad">${esc(c.err)}</span>`;
  else if (type === 'track' && !state.layers.length) info = '<span class="bad">Najpierw wczytaj ślad TET lub RATS w zakładce Teren.</span>';
  else info = type === 'track' ? 'Pojedziesz zapisanym śladem. Oba punkty postaw przy nim.' : 'Jeszcze niewyznaczony.';
  return `<li class="leg" data-leg="${i}" style="--leg:var(${LEGS[type].css})"><div class="seg-control four" role="radiogroup" aria-label="Rodzaj drogi na etapie ${i}">` +
    Object.entries(LEGS).map(([k, v]) => `<button data-legtype="${k}" role="radio" aria-checked="${k === type}" class="${k === type ? 'on' : ''}">${v.label}</button>`).join('') + `</div><div class="leg-info">${info}</div></li>`;
}
// Napis na przycisku i podsumowanie całej wyprawy.
function renderStages() {
  const btn = $('routeBtn'), st = state.planType === 'stages', wps = state.waypoints; if (btn.disabled) return;
  const miss = st ? wps.slice(1).filter((_, k) => !legSegs(k + 1) && !state.legs.get(legKey(wps[k], wps[k + 1]))?.cands).length : 0;
  btn.textContent = !st ? 'Wyznacz trasę' : miss && miss < wps.length - 1 ? `Wyznacz brakujące etapy (${miss})` : 'Wyznacz etapy';
  const r = state.route, ready = st && !miss && r?.bounds.some(b => b.leg) && wps.length > 1;
  if (!ready) { $('stageSum').innerHTML = ''; return; }
  const sec = timeTo(r, r.lengthM), n = suggestDays(sec);
  $('stageSum').innerHTML = `<div class="alert ok"><span>Razem <b>${G.km(r.lengthM)} km</b> i <b>${hours(sec)}</b> jazdy bez postojów.` +
    (n > 1 && state.trip.days !== n ? ` To około ${n} dni.</span></div><button class="secondary wide" data-setdays="${n}">Podziel na ${n} dni</button>` : `${state.trip.days > 1 ? ` Podzielone na ${state.trip.days} dni.` : ''}</span></div>`);
}
$('stageSum').onclick = e => { const n = e.target.closest('[data-setdays]')?.dataset.setdays; if (!n) return; $('tripDays').value = n; $('tripDays').onchange(); renderStages(); document.querySelector('#tabs [data-tab=weather]').click(); };

function legClick(b, i) {
  if ($('routeBtn').disabled) return toast('Poczekaj, liczę etapy.');
  const w = state.waypoints[i], a = state.waypoints[i - 1];
  if (b.dataset.legtype) {
    if (legType(w) === b.dataset.legtype) return;
    const before = state.waypoints.map(x => ({ ...x })), had = groupLegs(state.route?.segments).legs.size;
    w.leg = b.dataset.legtype;
    if (had && state.legs.get(legKey(a, w))?.cands) applyStages(null, before); // był już policzony: wstawiamy od razu
    return renderWaypoints();
  }
  const key = legKey(a, w), c = state.legs.get(key);
  if (b.dataset.legdo === 'next') { c.idx = (c.idx + 1) % c.cands.length; applyStages(key); renderWaypoints(); }
  if (b.dataset.legdo === 'more') runStages(i);
}
// Liczy brakujące etapy (albo szuka dalej dla jednego: `only`), a potem skleja trasę.
const runStages = only => busy($('routeBtn'), async () => {
  const btn = $('routeBtn'), wps = state.waypoints.map(w => ({ ...w })), n = wps.length - 1;
  if (n < 1) throw new Error('Potrzebne są co najmniej 2 punkty.');
  let bad = 0, force = null;
  for (let i = 1; i <= n; i++) {
    const a = wps[i - 1], b = wps[i], key = legKey(a, b), old = state.legs.get(key);
    if (only ? i !== only : legSegs(i) || old?.cands) continue;
    const say = t => btn.textContent = n > 1 ? `Etap ${i} z ${n}: ${t[0].toLowerCase()}${t.slice(1)}` : t;
    say(`Szukam drogi ${LEGS[legType(b)].gen}`);
    try { const cands = await planLeg(a, b, key, i, say, only ? old?.cands || knownLeg(i) : null); state.legs.set(key, { cands, idx: 0 }); force = key; }
    catch (e) { console.warn('etap', i, e); bad++; if (!old?.cands) state.legs.set(key, { err: e.message }); else toast('❌ ' + e.message, 5000); }
  }
  if (bad) { if (!only) toast(`${bad === 1 ? 'Jeden etap się nie udał' : `Nieudane etapy: ${bad}`}. Pozostałe są zapamiętane, popraw go i spróbuj ponownie.`, 6000); return; }
  if (wps.map(w => w.lat + legType(w)).join() !== state.waypoints.map(w => w.lat + legType(w)).join()) return; // plan zmienił się w trakcie
  applyStages(only ? force : null);
}).finally(renderWaypoints);

// Etap z zapisanej trasy jako jedna z propozycji, żeby „Szukaj dalej” go nie zgubiło.
function knownLeg(i) {
  const segs = legSegs(i); if (!segs) return null;
  const pts = segs.flatMap(s => s.pts); return [{ segs, pts, curv: G.bendiness(pts), look: null, distance: G.length(pts) }];
}
// Jeden etap → lista propozycji [{segs, curv, look}], najlepsza pierwsza.
async function planLeg(a, b, key, i, say, old) {
  const type = legType(b), A = [a.lat, a.lon], B = [b.lat, b.lon], short = w => w.name.split(',')[0], name = `${i}. ${short(a)} → ${short(b)}`;
  if (type === 'track') {
    const { parts } = trackLeg(A, B, state.layers.flatMap(l => l.tracks.map(t => ({ name: `${l.kind}: ${t.name}`, pts: t.pts })))), segs = [];
    // Punkt obok śladu albo przerwa między śladami: dokładamy łącznik drogą.
    const link = async (p, q) => { if (G.dist(p, q) < 80) return; say('Szukam dojazdu do śladu'); const r = (await S.osrmRoute([p, q]))[0]; if (r.pts.length > 1) segs.push({ type: 'road', name: 'Łącznik', pts: r.pts, v: r.v, leg: key }); };
    let at = A;
    for (const p of parts) { await link(at, p.pts[0]); segs.push({ type: 'track', kind: 'track', name: `${name}, ${p.name}`, pts: p.pts, leg: key }); at = p.pts.at(-1); }
    await link(at, B);
    return [{ segs, curv: G.bendiness(parts.flatMap(p => p.pts)), look: null }];
  }
  const list = sortRoads(await getCandidates([a, b], type, say), type), good = list.filter(c => !c.bad);
  let top = (good.length ? good : list.slice(0, 1)).map(c => ({ segs: [{ type: 'road', kind: type, name: `${name}, ${LEGS[type].label.toLowerCase()}`, pts: c.pts, v: c.v, leg: key }], curv: c.curv, look: c.beauty?.score ?? null, beauty: c.beauty, distance: c.distance }));
  if (old) { // „Szukaj dalej”: nowe drogi dokładamy do znanych, więc wynik może się tylko poprawić
    for (const c of old) if (!c.beauty && c.pts) { judge(c, state.scene); c.look = c.beauty?.score ?? null; }
    top = [...old, ...top].filter((c, k, l) => !l.slice(0, k).some(o => Math.abs(o.distance - c.distance) < c.distance * 0.005 && Math.abs(o.curv - c.curv) < 1));
    if (top.every(c => c.beauty)) C.rank(top, type); else top.sort((x, y) => y.curv - x.curv);
  }
  return top.slice(0, 5);
}
// Wstawia etapy do trasy. `force`: klucz etapu, który bierzemy z nowo policzonych zamiast z obecnej trasy.
function applyStages(force = null, before = null) {
  const wps = state.waypoints, r = state.route, had = groupLegs(r?.segments).legs, fresh = k => (k === force || !had.has(k)) ? state.legs.get(k)?.cands?.[state.legs.get(k).idx].segs || null : null;
  const segments = buildStages(wps, r?.segments, fresh) || buildStages(wps, [], k => { const c = state.legs.get(k); return c?.cands?.[c.idx].segs || null; });
  if (!segments) return toast('Brakuje etapów. Stuknij „Wyznacz etapy”.');
  layers.candidates.clearLayers();
  const name = routeName(wps.length > 4 ? [wps[0], wps.at(-1)] : wps), next = { name, segments, source: '', fromPlan: true };
  if (!had.size) setRoute(next, true);
  else { pushHistory(before); setRoute(next, null); fitRoute(state.route.pts); if (state.fuelRaw) renderFuel(); }
  toast(`${wps.length - 1 === 1 ? '1 etap' : `Etapy: ${wps.length - 1}`}, razem ${G.km(state.route.lengthM)} km`);
}
// Plan do zapisania razem z trasą, żeby po otwarciu dało się zmienić pojedynczy etap.
const planOf = r => r?.segments.some(s => s.leg) && state.waypoints.length > 1 ? state.waypoints.map(({ lat, lon, name, leg }) => ({ lat, lon, name, leg })) : null;

function selectCandidate(i) {
  const c = state.candidates[i];
  layers.candidates.clearLayers();
  state.candidates.forEach((o, k) => {
    if (k !== i && (!c.beauty || k < Math.max(6, i + 1))) L.polyline(o.pts, { color: '#6B7A76', weight: 5, opacity: .65, dashArray: '2 9', lineCap: 'round', bubblingMouseEvents: false })
      .on('click', () => selectCandidate(k)).addTo(layers.candidates);
  });
  const maxCurv = Math.max(...state.candidates.map(o => o.curv), 1);
  const show = state.candidates.length > 6 && c.beauty ? state.candidates.slice(0, Math.max(6, i + 1)) : state.candidates; // przy wielu wariantach pokazujemy najlepsze
  $('candidates').innerHTML = show.map((o, k) => `
    <li class="${k === i ? 'sel' : ''}" data-k="${k}"><div class="grow">
      <div class="cand-name">${esc(o.source)} ${o.tooLong ? '<span class="badge b-warn">za długa</span>' : ''}${o.deadEnd ? ' <span class="badge b-warn">nawroty</span>' : ''}</div>
      <div class="cand-stats"><span>${G.km(o.distance)}<small>km${o.ratio > 1.02 ? ` +${Math.round((o.ratio - 1) * 100)}%` : ''}</small></span>
        ${(scenic => { const curv = `<span>${o.curv.toFixed(0)}<small>°/km zakrętów</small></span>`, look = o.beauty ? `<span>${o.beauty.score}<small>/100 widoki</small></span>` : ''; return scenic ? look + curv : curv + look; })($('mode').value === 'scenic')}</div>
      ${o.beauty ? `<div class="sub">${beautyText(o.beauty)}</div>${k === i && o.distance > 25000 ? `<div class="sub"><b>Najładniej: km ${o.beauty.best.map(x => x.toFixed(0)).join('–')}</b></div>` : ''}` : ''}
      <div class="curvebar"><i style="width:${Math.max(4, $('mode').value === 'scenic' && o.beauty ? o.beauty.score : o.curv / maxCurv * 100).toFixed(0)}%"></i></div></div>
      ${k === i ? `<span class="badge" style="background:var(--moss);color:#fff">wybrana</span>` : ''}</li>`).join('');
  $('candidates').onclick = e => { const k = e.target.closest('[data-k]')?.dataset.k; if (k != null) selectCandidate(+k); };
  setRoute({
    name: c.title || routeName(state.waypoints),
    segments: [{ type: 'road', name: c.title || routeName(state.waypoints), pts: c.pts, v: c.v, ...(!c.loop && $('mode').value === 'fast' ? { kind: 'fast' } : {}) }], source: c.source, fromPlan: !c.loop
  }, false);
  toast(`Wybrano: ${c.source}, ${G.km(c.distance)} km${c.beauty ? `, ${c.curv.toFixed(0)}°/km, widoki ${c.beauty.score}/100` : ''}`);
}

function routeName(wps) {
  const n = wps.map(w => w.name.split(',')[0].replace(' (powrót)', ''));
  return (n.length <= 4 ? n : [n[0], '…', n[n.length - 1]]).join(' → ');
}
// Dopasowanie widoku mapy z uwzględnieniem panelu, który zasłania dół ekranu.
function fitRoute(pts, maxZoom = 15) {
  const box = $('sheet').getBoundingClientRect(), wide = wideQuery.matches;
  map.fitBounds(G.bounds(pts), { paddingTopLeft: wide ? [box.width + 40, 200] : [20, 90], paddingBottomRight: [wide ? 70 : 20, wide ? 30 : box.height + 20], maxZoom });
}

// ---------------- AKTYWNA TRASA ----------------
// Trasa zawsze składa się z odcinków (route.segments): 'track' = teren (żółty), 'road' = asfalt.
function setRoute(route, fit = true) {
  if (!route.segments) route.segments = [{ type: route.offroad ? 'track' : 'road', name: route.name, pts: route.pts }];
  route.segments = route.segments
    .map(sg => ({ ...sg, pts: sg.pts.filter(p => isFinite(p[0]) && isFinite(p[1])) }))
    .filter(sg => sg.pts.length > 1);
  if (!route.segments.length) throw new Error('Trasa jest pusta.');
  // usuwamy "wąsy" (nawroty) na styku dojazdu/powrotu z terenem — w OsmAnd wyglądały jak dziwne pętle
  const cleaned = G.cleanJoins(route.segments);
  route.segments = cleaned.segs;
  if (cleaned.removed > 30) toast(`Usunięto nawroty na łączeniach odcinków (${Math.round(cleaned.removed)} m).`, 3500);
  const prev = state.route;
  if (fit === null) for (const k of ['marks', 'savedId']) route[k] ??= prev?.[k]; // edycja: zachowujemy, co było
  route.marks ??= []; route.surface ??= null;
  const c = G.composeSegments(route.segments);
  route.pts = c.pts; route.bounds = c.bounds;
  route.offroad = route.segments.some(sg => sg.type === 'track');
  route.cum = G.cumulative(route.pts);
  route.lengthM = route.cum[route.cum.length - 1];
  route.curv = G.bendiness(route.pts);
  route.asc = G.ascent(route.pts);
  if (fit !== null) { // nowa trasa (nie edycja): stare stacje, miejsca, historia i podział na dni są nieaktualne
    state.fuelRaw = null; state.history = []; state.places = {}; state.wiki = null;
    state.trip = { days: 1, hour: state.trip.hour, ends: null, lodging: {}, ...route.trip };
  } else if (state.trip.ends && prev) { // edycja: granice dni przesuwamy proporcjonalnie do nowej długości
    state.trip.ends = state.trip.ends.map(e => e / prev.lengthM * route.lengthM);
  }
  state.route = route; state.weather = []; state.fuel = []; state.wxCache = null;
  layers.weather.clearLayers(); layers.fuel.clearLayers();
  $('weatherOut').innerHTML = ''; $('bestOut').innerHTML = ''; $('fuelOut').innerHTML = ''; $('editInfo').innerHTML = '';
  drawRoute(fit !== null); renderPlaces(); renderWiki();
  if (fit !== null) fitRoute(route.pts, fit ? 15 : 13);
  renderSummary(); renderEditor(); renderWhen(); renderSurface();
  if (state.planType === 'stages') renderWaypoints();
  $('dragHint').classList.toggle('hidden', !route.segments.some(sg => sg.type === 'road'));
  $('sliceBox').classList.remove('hidden');
  $('sliceFrom').value = 0; $('sliceTo').value = Math.ceil(route.lengthM / 1000);
}
// Czas jazdy do metra m (różne prędkości: asfalt / teren).
const timeTo = (r, m) => G.timeAt(r.bounds, m, state.settings.speedRoad, state.settings.speedOff);
const avgSpeed = r => r.lengthM / 1000 / (timeTo(r, r.lengthM) / 3600);
function renderSummary() {
  const r = state.route; if (!r) return;
  $('summary').classList.remove('hidden');
  $('sumName').textContent = r.name;
  const offKm = r.bounds.filter(b => b.type === 'track').reduce((a, b) => a + b.to - b.from, 0) / 1000;
  const sec = timeTo(r, r.lengthM), h = Math.floor(sec / 3600), mi = Math.round(sec % 3600 / 60);
  const stat = (val, unit, label) => `<div class="stat"><b>${val}<small>${unit}</small></b><span>${label}</span></div>`;
  $('sumStats').innerHTML =
    stat(G.km(r.lengthM), 'km', 'dystans') +
    stat(`${h}:${String(mi).padStart(2, '0')}`, 'h', 'czas jazdy') +
    stat(r.curv.toFixed(0), '°/km', 'zakręty') +
    (offKm ? stat(offKm.toFixed(0), 'km', 'teren') : r.asc ? stat(Math.round(r.asc), 'm', 'podjazdy') : stat(Math.round(avgSpeed(r)), 'km/h', 'średnio'));
  // pasek odcinków: proporcje asfalt / teren
  $('segStrip').innerHTML = colorRuns(r).map(b => `<i style="flex:${Math.max(b.to - b.from, 1)};background:var(${b.css})"></i>`).join('');
  $('segStrip').classList.toggle('dense', !!r.surface);
  $('sumUndo').classList.toggle('hidden', !state.history.length);
  drawProfile();
  updateControlsOffset();
}
// Z czego kolorujemy trasę: z nawierzchni (gdy sprawdzona), inaczej z podziału asfalt/teren.
const colorRuns = r => r.surface ? r.surface.runs.map(x => ({ ...x, css: SURF[x.g].css }))
  : r.bounds.map(b => ({ ...b, css: segCss(b) }));
const segCss = b => b.leg && b.kind ? LEGS[b.kind].css : b.type === 'track' ? '--gravel' : '--tarmac'; // etapy: kolor wg rodzaju drogi
$('sumUndo').onclick = () => $('undoBtn').click();
// Przyciski mapy (warstwy, zoom, lokalizacja) przesuwamy pod kartę trasy.
function updateControlsOffset() {
  const h = wideQuery.matches || $('summary').classList.contains('hidden') ? 0 : $('summary').getBoundingClientRect().height + 8;
  document.documentElement.style.setProperty('--top-offset', `${h + 12}px`);
}
$('sumToggle').onclick = () => {
  const c = $('summary').classList.toggle('collapsed');
  $('sumToggle').setAttribute('aria-expanded', String(!c));
  updateControlsOffset(); if (!c) drawProfile();
};

// Profil trasy na <canvas> (płótno do rysowania pikselami):
// wysokość terenu, a gdy pliku brak wysokości — liczba zakrętów na każdym kilometrze.
// Na profil nanosimy też pogodę i stacje, kiedy są już pobrane.
function profileData(r) {
  const withEle = r.pts.filter(p => p[2] != null && isFinite(p[2])).length;
  const n = 140, step = r.lengthM / n;
  const out = [];
  if (withEle > r.pts.length * 0.6) {
    let j = 0;
    for (let k = 0; k <= n; k++) {
      const m = k * step;
      while (j < r.cum.length - 1 && r.cum[j + 1] < m) j++;
      let e = r.pts[j][2]; if (e == null || !isFinite(e)) e = out.length ? out[out.length - 1].v : 0;
      out.push({ m, v: e });
    }
    return { kind: 'ele', pts: out };
  }
  // zakręty na kilometr — liczone w oknach ~1/40 trasy, wygładzone
  const win = Math.max(1000, r.lengthM / 40);
  for (let k = 0; k <= n; k++) {
    const m = k * step, a = Math.max(0, m - win / 2), b = Math.min(r.lengthM, m + win / 2);
    const part = G.slice(r.pts, a / 1000, b / 1000);
    out.push({ m, v: G.bendiness(part) });
  }
  return { kind: 'curv', pts: out };
}
let profileCache = null;
function drawProfile() {
  const r = state.route, cv = $('profile');
  if (!r || $('summary').classList.contains('collapsed')) return;
  if (!profileCache || profileCache.route !== r) profileCache = { route: r, data: profileData(r) };
  const { kind, pts } = profileCache.data;
  const dpr = window.devicePixelRatio || 1, W = cv.clientWidth, H = cv.clientHeight;
  cv.width = W * dpr; cv.height = H * dpr;
  const g = cv.getContext('2d'); g.scale(dpr, dpr); g.clearRect(0, 0, W, H);
  const top = 14, bottom = H - 2;
  const vals = pts.map(p => p.v), lo = kind === 'ele' ? Math.min(...vals) : 0, hi = Math.max(...vals, lo + 1);
  const X = m => m / r.lengthM * W, Y = v => bottom - (v - lo) / (hi - lo) * (bottom - top);
  // wypełnienie kolorem odcinka (asfalt/teren), z przejściem do przezroczystości
  const shape = new Path2D(); shape.moveTo(0, bottom); pts.forEach(p => shape.lineTo(X(p.m), Y(p.v))); shape.lineTo(W, bottom); shape.closePath();
  for (const b of colorRuns(r)) {
    const col = cssVar(b.css), grad = g.createLinearGradient(0, top, 0, bottom);
    grad.addColorStop(0, col + 'CC'); grad.addColorStop(1, col + '1A');
    g.save(); g.beginPath(); g.rect(X(b.from), 0, Math.max(1, X(b.to) - X(b.from)), H); g.clip(); // rysujemy tylko w pasku tego odcinka
    g.fillStyle = grad; g.fill(shape); g.restore();
  }
  // granice dni
  if (state.trip.days > 1) { g.fillStyle = cssVar('--ink'); schedule(r).ends.slice(0, -1).forEach(e => { for (let y = top; y < bottom; y += 6) g.fillRect(X(e) - .75, y, 1.5, 3); }); }
  g.beginPath(); pts.forEach((p, k) => k ? g.lineTo(X(p.m), Y(p.v)) : g.moveTo(X(p.m), Y(p.v)));
  g.strokeStyle = cssVar('--ink'); g.lineWidth = 1.5; g.stroke();
  // stacje: pionowe kreski u dołu
  g.fillStyle = cssVar('--ink');
  state.fuel.forEach(s => g.fillRect(X(s.km * 1000) - 1, bottom - 10, 2, 10));
  // pogoda: ikonki nad profilem (co druga, żeby się nie nakładały)
  g.font = '12px sans-serif'; g.textAlign = 'center';
  state.weather.filter(w => w.ok).forEach((w, k, arr) => { if (arr.length > 12 && k % 2) return; g.fillText(S.wmo(w.code)[0], Math.min(W - 8, Math.max(8, X(w.m))), 11); });
  const lbl = kind === 'ele' ? `wysokość ${Math.round(lo)}–${Math.round(hi)} m n.p.m.` : `zakręty wzdłuż trasy (max ${Math.round(hi)}°/km)`;
  $('profileLegend').innerHTML = `<span>${lbl}</span>` +
    (r.surface ? Object.keys(SURF).filter(k => r.surface.totals[k] >= 100).map(k => `<span><i style="background:var(${SURF[k].css})"></i>${SURF[k].label} ${kmTxt(r.surface.totals[k])} km</span>`).join('')
      : r.bounds.some(b => b.leg) ? Object.keys(LEGS).filter(k => r.bounds.some(b => b.kind === k)).map(k => `<span><i style="background:var(${LEGS[k].css})"></i>${LEGS[k].label.toLowerCase()}</span>`).join('')
      : (r.bounds.some(b => b.type === 'road') ? '<span><i style="background:var(--tarmac)"></i>asfalt</span>' : '') +
        (r.bounds.some(b => b.type === 'track') ? '<span><i style="background:var(--gravel)"></i>teren</span>' : '')) +
    (state.fuel.length ? `<span>│ stacje (${state.fuel.length})</span>` : '');
}
const kmTxt = m => (m / 1000).toFixed(m < 10000 ? 1 : 0).replace('.', ',');
window.addEventListener('resize', () => { drawProfile(); updateControlsOffset(); });

function drawRoute(animate = true) {
  layers.route.clearLayers();
  const r = state.route;
  const casing = cssVar('--ink') || '#1E2B2B';
  L.polyline(r.pts, { color: casing, weight: 9, opacity: .35, lineCap: 'round', interactive: false }).addTo(layers.route);
  const runs = r.surface ? colorRuns(r).map(x => ({ css: x.css, pts: G.cut(r.pts, r.cum, x.from, x.to) }))
    : r.segments.map(sg => ({ css: segCss(sg), pts: sg.pts }));
  for (const sg of runs) {
    const line = L.polyline(sg.pts, { renderer: svgRenderer, interactive: false, color: cssVar(sg.css), weight: 5.5, lineCap: 'round', lineJoin: 'round' }).addTo(layers.route);
    // animacja: długość ścieżki ustawiamy na 1000 "jednostek" i odsłaniamy ją przez CSS
    const el = line.getElement?.();
    if (el && animate) { el.setAttribute('pathLength', '1000'); el.classList.add('route-draw');
      el.addEventListener('animationend', () => { el.classList.remove('route-draw'); el.removeAttribute('pathLength'); }, { once: true }); }
  }
  // znaczniki co 50 km, na długich trasach rzadziej, żeby nie zasłaniały mapy
  const every = r.lengthM > 12e5 ? 200000 : r.lengthM > 6e5 ? 100000 : 50000;
  for (let m = every; m < r.lengthM; m += every) {
    L.marker(G.pointAt(r.pts, r.cum, m), { icon: L.divIcon({ className: '', html: `<span class="km-label">${m / 1000} km</span>`, iconSize: null }), interactive: false }).addTo(layers.route);
  }
}

// ---------------- PRZECIĄGANIE TRASY PALCEM LUB MYSZĄ ----------------
// Palec: przytrzymaj linię 0,3 s (krótszy ruch przesuwa mapę). Mysz: złap linię i pociągnij.
// Po puszczeniu przeliczamy TYLKO okolicę tego miejsca (geo.js → dragWindow), a resztę
// trasy — np. znalezione wcześniej kręte drogi — zostawiamy bez zmian.
const lineDrag = { on: false, just: false };
{
  const el = $('map');
  const at = e => { const b = el.getBoundingClientRect(); return map.containerPointToLatLng([e.clientX - b.left, e.clientY - b.top]); };
  const cancel = () => { clearTimeout(lineDrag.timer); lineDrag.wait = false; };
  const finish = () => { lineDrag.on = false; lineDrag.ghost?.remove(); lineDrag.dot?.remove(); map.dragging.enable(); };
  function grab() {
    lineDrag.wait = false; lineDrag.on = true; map.dragging.disable(); map.closePopup();
    const g = lineDrag.hit;
    lineDrag.dot = L.marker(g.p, { icon: L.divIcon({ className: '', html: '<div class="drag-dot"></div>', iconSize: [34, 34] }), interactive: false, zIndexOffset: 1000 }).addTo(map);
    lineDrag.ghost = L.polyline([g.a, g.p, g.b], { renderer: svgRenderer, interactive: false, color: cssVar('--ink'), weight: 3, dashArray: '4 7' }).addTo(map);
  }
  el.addEventListener('pointerdown', e => {
    if (lineDrag.on || lineDrag.wait) { cancel(); if (lineDrag.on) finish(); return; } // drugi palec = powiększanie mapy
    const r = state.route;
    if (!r || state.pick || lineDrag.working || (e.pointerType === 'mouse' && e.button) || e.target.closest('.leaflet-marker-icon, .leaflet-popup, .leaflet-control')) return;
    const ll = at(e), n = G.nearestOnLine(r.pts, [ll.lat, ll.lng]), m = r.cum[n.i] + n.along, p = G.pointAt(r.pts, r.cum, m);
    const a = map.latLngToContainerPoint(ll), b = map.latLngToContainerPoint(p);
    if (a.distanceTo(b) > (e.pointerType === 'mouse' ? 8 : 20)) return;
    const w = Math.max(2000, r.lengthM * 0.01);
    lineDrag.hit = { m, p, a: G.pointAt(r.pts, r.cum, m - w), b: G.pointAt(r.pts, r.cum, m + w) };
    Object.assign(lineDrag, { wait: true, moved: false, x: e.clientX, y: e.clientY, mouse: e.pointerType === 'mouse' });
    if (lineDrag.mouse) map.dragging.disable(); // żeby mysz nie ruszyła mapy
    else lineDrag.timer = setTimeout(grab, 300);
  }, true);
  window.addEventListener('pointermove', e => {
    if (lineDrag.wait && Math.hypot(e.clientX - lineDrag.x, e.clientY - lineDrag.y) > (lineDrag.mouse ? 4 : 9)) { if (lineDrag.mouse) grab(); else cancel(); }
    if (!lineDrag.on) return;
    const ll = at(e); lineDrag.moved = true;
    lineDrag.dot.setLatLng(ll); lineDrag.ghost.setLatLngs([lineDrag.hit.a, ll, lineDrag.hit.b]);
  });
  window.addEventListener('pointercancel', () => { cancel(); if (lineDrag.on) finish(); });
  window.addEventListener('pointerup', async e => {
    if (lineDrag.wait) { cancel(); if (lineDrag.mouse) map.dragging.enable(); return; }
    if (!lineDrag.on) return;
    const ll = at(e), moved = lineDrag.moved, { m, p } = lineDrag.hit;
    lineDrag.just = true; setTimeout(() => lineDrag.just = false, 400);
    if (!moved || map.latLngToContainerPoint(ll).distanceTo(map.latLngToContainerPoint(p)) < 12) return finish();
    lineDrag.on = false; lineDrag.working = true; lineDrag.dot.getElement()?.firstChild.classList.add('wait');
    try { await dragRoute(m, [ll.lat, ll.lng]); } catch (err) { toast('❌ ' + err.message, 5000); }
    finally { lineDrag.working = false; finish(); }
  });
}
async function dragRoute(m, target) {
  const r = needRoute(), k = r.bounds.findIndex(b => m >= b.from - 1 && m <= b.to + 1), b = r.bounds[k];
  if (!b) throw new Error('Tego miejsca nie da się przesunąć.');
  if (b.type === 'track') throw new Error('To ślad terenowy, jego przebiegu nie zmieniam. Użyj „Omiń asfaltem” w zakładce Teren.');
  const p = G.pointAt(r.pts, r.cum, m), [x, y] = G.dragWindow(m, G.dist(p, target), b.from, b.to);
  const A = G.pointAt(r.pts, r.cum, x), B = G.pointAt(r.pts, r.cum, y);
  toast('Przeliczam trasę…', 6000);
  let mid;
  try { mid = await viaRoute([A, target, B]); }
  catch { mid = await S.brouterRoute([A, target, B]); } // zapasowy silnik tras
  if (state.route !== r) throw new Error('Trasa zmieniła się w trakcie przeliczania.');
  // skład nowego odcinka: początek bez zmian + przeliczony środek + koniec bez zmian
  let line = mid.pts;
  if (x - b.from > 1) { const j = G.joinSpur(G.cut(r.pts, r.cum, b.from, x), line); line = [...j.a, ...j.b]; }
  if (b.to - y > 1) { const j = G.joinSpur(line, G.cut(r.pts, r.cum, y, b.to)); line = [...j.a, ...j.b]; }
  const d = (G.length(line) - (b.to - b.from)) / 1000;
  editRoute(r.segments.map((sg, i) => i === k ? { ...sg, pts: line } : sg), `trasa ${d >= 0 ? 'dłuższa' : 'krótsza'} o ${Math.abs(d).toFixed(1).replace('.', ',')} km`);
}

// ---------------- NAWIERZCHNIA ----------------
async function runSurface() {
  const r = needRoute(), pts = G.simplify(r.pts, 10), parts = []; let cur = [pts[0]], len = 0;
  for (let i = 1; i < pts.length; i++) {
    len += G.dist(pts[i - 1], pts[i]); cur.push(pts[i]);
    if (len > 25000 || cur.length > 350) { parts.push(cur); cur = [pts[i]]; len = 0; }
  }
  if (cur.length > 1) parts.push(cur);
  const got = r.surfParts ??= []; // schowek przy trasie: ponowna próba pobiera tylko brakujące kawałki
  await S.waysAlong(parts, got, (i, n) => document.querySelectorAll('.surfBtn').forEach(b => b.textContent = `Sprawdzam ${i} z ${n}`));
  if (state.route !== r) return;
  const failed = parts.filter((_, i) => !got[i]).length;
  if (failed === parts.length) throw new Error('Serwery OpenStreetMap są teraz przeciążone. Spróbuj ponownie za minutę.');
  r.surface = { ...matchSurface(r.pts, got.filter(Boolean).flat()), failed, parts: parts.length };
  drawRoute(false); renderSummary(); renderSurface();
}
document.querySelectorAll('.surfBtn').forEach(b => b.onclick = () => busy(b, runSurface).finally(renderSurface));
function renderSurface() {
  const r = state.route, sf = r?.surface;
  document.querySelectorAll('.surfBox').forEach(x => x.classList.toggle('hidden', !r));
  document.querySelectorAll('.surfBtn').forEach(b => { if (!b.disabled) b.innerHTML = ic('ground') + (sf ? (sf.failed ? 'Dociągnij brakujące' : 'Sprawdź ponownie') : 'Sprawdź nawierzchnię'); });
  let html = '';
  if (sf) {
    const off = ['szuter', 'grunt', 'piach'].reduce((a, k) => a + (sf.totals[k] || 0), 0), rng = l => l.slice(0, 8).map(x => `${(x.from / 1000).toFixed(1)}–${(x.to / 1000).toFixed(1)}`.replaceAll('.', ',')).join('; km ') + (l.length > 8 ? ` i ${l.length - 8} innych` : '');
    if (sf.failed) html += `<div class="alert warn">Brakuje ${sf.failed} z ${sf.parts} fragmentów trasy, bo serwer był zajęty. „Dociągnij brakujące” pobierze tylko je.</div>`;
    if (sf.no.length) html += `<div class="alert bad"><b>Możliwy zakaz wjazdu</b> wg OpenStreetMap: km ${rng(sf.no)}. Sprawdź znaki na miejscu, decydują one, a nie mapa.</div>`;
    const sand = sf.runs.filter(x => x.g === 'piach');
    if (sand.length) html += `<div class="alert warn">Piach: km ${rng(sand)}.</div>`;
    const road = r.bounds.filter(b => b.type === 'road'), bad = sf.runs.filter(x => ['szuter', 'grunt', 'piach'].includes(x.g) && x.to - x.from > 300 && road.some(b => x.from >= b.from - 50 && x.to <= b.to + 50));
    if (bad.length) html += `<div class="alert warn">Na odcinkach asfaltowych trafia się nieutwardzona droga: km ${rng(bad)}.</div>`;
    html += `<p class="hint">Bez asfaltu: ${kmTxt(off)} km z ${kmTxt(r.lengthM - (sf.totals.brak || 0))} km o znanej nawierzchni.${sf.guessM > 500 ? ` Dla ${kmTxt(sf.guessM)} km nawierzchnię oceniłem po rodzaju drogi, bo mapa jej nie podaje.` : ''}</p>`;
  }
  document.querySelectorAll('.surfOut').forEach(x => x.innerHTML = html);
}

// ---------------- EDYTOR TRASY ----------------
// Każda zmiana tworzy NOWĄ listę odcinków; poprzednią odkładamy na stos (history) — stąd „Cofnij”.
function pushHistory(wps = null) {
  const r = state.route;
  state.history.push({ name: r.name, segments: r.segments, source: r.source, surface: r.surface, wps: wps || state.waypoints.map(w => ({ ...w })) });
  if (state.history.length > 30) state.history.shift();
}
function editRoute(segments, label) {
  const r = state.route;
  pushHistory();
  setRoute({ name: r.name, segments, source: r.source, fromPlan: segments.some(s => s.leg) }, null);
  if (state.fuelRaw) renderFuel(); // stacje zostają na mapie po zmianie trasy
  toast('Zrobione: ' + label + '. Możesz cofnąć.', 3000);
}
$('undoBtn').onclick = () => {
  const prev = state.history.pop();
  if (!prev) return toast('Nie ma czego cofnąć.');
  if (prev.segments.some(s => s.leg)) state.waypoints = prev.wps; // etapy: cofamy też wybór rodzaju drogi
  setRoute(prev, null); if (state.fuelRaw) renderFuel(); toast('Cofnięto.');
};

function renderEditor() {
  const r = state.route;
  $('editBox').classList.toggle('hidden', !r);
  if (!r) return;
  $('segList').innerHTML = r.bounds.map((b, i) => `<li><span class="swatch" style="background:var(${segCss(b)})"></span>
    <span class="grow">${esc(b.name || (b.type === 'track' ? 'Teren' : 'Asfalt'))}<div class="sub">${((b.to - b.from) / 1000).toFixed(1)} km ${b.type === 'track' ? 'terenu' : 'asfaltu'}, od km ${(b.from / 1000).toFixed(1)}</div></span>
    ${r.bounds.length > 1 ? `<button class="ghost" data-segdel="${i}" aria-label="usuń odcinek">✕</button>` : ''}</li>`).join('');
  $('undoBtn').disabled = !state.history.length;
}
$('segList').onclick = e => {
  const i = e.target.closest('button')?.dataset.segdel; if (i == null) return;
  const segs = state.route.segments.filter((_, k) => k != i);
  editRoute(segs, 'usunięto odcinek');
};

// Najlepsza trasa asfaltowa między punktami, wg stylu z listy „Asfalt: szybko / kręto”.
// `avoid`: linia, której nie chcemy powtarzać (np. powrót inną drogą niż dojazd).
async function roadBetween(points, avoid = null) {
  const style = $('roadStyle').value;
  const wps = points.map(p => ({ lat: p[0], lon: p[1], name: '' }));
  const list = await getCandidates(wps, style === 'scenic' ? 'scenic' : style === 'curvy' || avoid ? 'curvy' : 'fast', null, 5);
  const shortest = Math.min(...list.map(c => c.distance));
  const ok = list.filter(c => c.distance <= shortest * state.settings.maxDetour && c.overlap <= 0.04);
  const pool = ok.length ? ok : list;
  pool.sort(style === 'scenic' && pool[0].beauty ? (a, b) => b.beauty.score - a.beauty.score : style !== 'fast' ? (a, b) => b.curv - a.curv : (a, b) => a.duration - b.duration);
  if (avoid) { // najpierw jak najmniej wspólnej drogi (w progach co 10%), potem wybrany styl
    pool.forEach(c => c.shared = Math.round(G.sharedWith(c.pts, avoid) * 10));
    pool.sort((a, b) => a.shared - b.shared); // sort jest stabilny: przy remisie zostaje poprzednia kolejność
  }
  return { pts: pool[0].pts, v: pool[0].v, ...(style === 'fast' && !avoid ? { kind: 'fast' } : {}) };
}

// Wskazywanie punktów na mapie: `n` stuknięć, potem wywołanie done(points).
// Przy onRoute=true punkt jest "przyklejany" do trasy (zwracamy też metr trasy m).
function startPick(n, text, done, onRoute = false) {
  state.pick = { n, text, done, onRoute, pts: [], marks: [] };
  $('pickText').textContent = text(0);
  $('pickBar').classList.remove('hidden');
  setSheet('min');
}
function endPick() {
  if (!state.pick) return;
  state.pick.marks.forEach(m => m.remove());
  state.pick = null; $('pickBar').classList.add('hidden');
}
$('pickCancel').onclick = () => { endPick(); setSheet('half'); };
async function handlePick(latlng) {
  const pk = state.pick; if (!pk) return;
  let p = [latlng.lat, latlng.lng], m = null;
  if (pk.onRoute) {
    const r = state.route, n = G.nearestOnLine(r.pts, p);
    if (n.d > 2000) return toast('Stuknij bliżej trasy (max 2 km).');
    m = r.cum[n.i] + n.along; p = G.pointAt(r.pts, r.cum, m);
  }
  pk.pts.push({ p, m });
  pk.marks.push(L.marker(p, { icon: L.divIcon({ className: '', html: `<div class="pick-pin">${pk.pts.length}</div>`, iconSize: [22, 22] }), interactive: false }).addTo(map));
  if (pk.pts.length < pk.n) { $('pickText').textContent = pk.text(pk.pts.length); return; }
  const pts = pk.pts, done = pk.done;
  endPick(); setSheet('half');
  try { await done(pts); } catch (e) { toast('❌ ' + e.message, 5000); }
}

// --- operacje edytora ---
$('addApproach').onclick = () => busy($('addApproach'), async () => {
  const r = needRoute();
  let from = null;
  try { from = await locate(); } catch { }
  const go = async start => {
    const road = await roadBetween([start, r.pts[0]]);
    editRoute([{ type: 'road', name: 'Dojazd asfaltem', ...road }, ...r.segments], 'dodano dojazd');
  };
  if (from) return go(from);
  toast('Brak lokalizacji — wskaż start na mapie.', 3000);
  startPick(1, () => 'Stuknij miejsce startu dojazdu', async ([a]) => go(a.p));
});
$('addReturn').onclick = () => busy($('addReturn'), async () => {
  const r = needRoute();
  const roads = r.segments.filter(sg => sg.type === 'road').flatMap(sg => sg.pts);
  const road = await roadBetween([r.pts[r.pts.length - 1], r.pts[0]], roads.length ? roads : null);
  editRoute([...r.segments, { type: 'road', name: 'Powrót asfaltem', ...road }], 'dodano powrót do startu');
});
// Zjazd z trasy do punktu i z powrotem w to samo miejsce trasy.
async function insertDetour(target, name) {
  const r = needRoute();
  const n = G.nearestOnLine(r.pts, target);
  const m = r.cum[n.i] + n.along, at = G.pointAt(r.pts, r.cum, m);
  const { pts: there } = await roadBetween([at, target]);
  const { pts: back } = await roadBetween([target, at]);
  const [before, after] = G.splitSegmentsAt(r.segments, m);
  editRoute([...before, { type: 'road', name, pts: [...there, ...back.slice(1)] }, ...after], `dodano ${name.toLowerCase()} (km ${(m / 1000).toFixed(0)})`);
}
$('addFuel').onclick = () => busy($('addFuel'), async () => {
  if (!state.fuel.length) { const f = await runFuel(); $('editInfo').innerHTML = f.summary; }
  if (!state.fuel.length) throw new Error('Brak stacji w pobliżu trasy — zwiększ promień w Ustawieniach.');
  setSheet('min');
  toast('Stuknij ⛽ na mapie i wybierz „Dodaj zjazd”.', 5000);
});
$('addDetour').onclick = () => startPick(1, () => 'Stuknij punkt, do którego chcesz zjechać', async ([a]) => {
  await insertDetour(a.p, 'Zjazd do punktu');
});
$('cutMap').onclick = () => { needRoute(); startPick(2, k => k ? 'Stuknij KONIEC odcinka na trasie' : 'Stuknij POCZĄTEK odcinka na trasie', async ([a, b]) => {
  const [x, y] = [Math.min(a.m, b.m), Math.max(a.m, b.m)];
  if (y - x < 200) throw new Error('Punkty są za blisko siebie.');
  editRoute(G.sliceSegments(state.route.segments, x, y), `wycięto km ${(x / 1000).toFixed(1)}–${(y / 1000).toFixed(1)}`);
}, true); };
$('bypass').onclick = () => { needRoute(); startPick(2, k => k ? 'Stuknij KONIEC odcinka do ominięcia' : 'Stuknij POCZĄTEK odcinka do ominięcia', async ([a, b]) => {
  const [x, y] = [Math.min(a.m, b.m), Math.max(a.m, b.m)];
  const r = state.route;
  const pa = G.pointAt(r.pts, r.cum, x), pb = G.pointAt(r.pts, r.cum, y);
  const road = await roadBetween([pa, pb]);
  const [before] = G.splitSegmentsAt(r.segments, x);
  const [, after] = G.splitSegmentsAt(r.segments, y);
  editRoute([...before, { type: 'road', name: 'Objazd asfaltem', ...road }, ...after], `ominięto km ${(x / 1000).toFixed(1)}–${(y / 1000).toFixed(1)}`);
}, true); };

$('editWeather').onclick = () => busy($('editWeather'), async () => {
  const w = await runWeather();
  $('editInfo').innerHTML = w.alerts + '<details><summary>Tabela pogody</summary>' + w.table + '</details>';
});
$('editFuel').onclick = () => busy($('editFuel'), async () => {
  const f = await runFuel();
  $('editInfo').innerHTML = f.summary + `<p class="hint">${f.count} stacji na mapie (⛽). Stuknij stację → „Dodaj zjazd”. Pełna lista w zakładce Po drodze.</p>`;
});
// „Do OsmAnd” w edytorze otwiera zakładkę Eksport: tam jest kontrola trasy przed wysłaniem.
$('editExport').onclick = () => document.querySelector('#tabs [data-tab=export]').click();

// Przycisk „Dodaj zjazd” w okienku stacji i w tabeli (zakładka Paliwo).
document.addEventListener('click', e => {
  const btn = e.target.closest?.('[data-st]'); const i = btn?.dataset.st; if (i == null) return;
  const s = state.fuel[+i]; if (!s) return;
  map.closePopup();
  busy(btn, () => insertDetour([s.lat, s.lon], `Zjazd na stację: ${s.name}`));
}, true);

// ---------------- GPX ----------------
$('gpxFile').onchange = async e => {
  const f = e.target.files[0]; if (!f) return;
  try {
    const text = await f.text();
    state.gpx = parseGpx(text, f.name.replace(/\.gpx$/i, ''));
    const t = state.gpx.tracks;
    $('gpxTracks').innerHTML = t.map((tr, i) => `<li><label class="toggle grow"><input type="checkbox" data-i="${i}" ${t.length <= 3 ? 'checked' : ''}>
      <span>${esc(tr.name)}<div class="sub">${G.km(G.length(tr.pts))} km · ${tr.pts.length} pkt</div></span></label></li>`).join('');
    $('gpxActions').classList.toggle('hidden', !t.length);
    toast(`Wczytano. Śladów: ${t.length}${state.gpx.wpts.length ? `, punktów: ${state.gpx.wpts.length}` : ''}.`);
    // podgląd wszystkich śladów na szaro
    layers.candidates.clearLayers();
    t.forEach(tr => L.polyline(G.simplify(tr.pts, 15), { color: '#8a93a0', weight: 3, opacity: .7 }).addTo(layers.candidates));
    if (t.length) fitRoute(t.flatMap(tr => G.simplify(tr.pts, 200)));
  } catch (err) { toast('❌ ' + err.message, 5000); }
  e.target.value = '';
};
$('gpxAll').onclick = () => document.querySelectorAll('#gpxTracks input').forEach(c => c.checked = true);
$('gpxNone').onclick = () => document.querySelectorAll('#gpxTracks input').forEach(c => c.checked = false);
$('gpxUse').onclick = () => {
  const sel = [...document.querySelectorAll('#gpxTracks input:checked')].map(c => state.gpx.tracks[c.dataset.i]);
  if (!sel.length) return toast('Zaznacz co najmniej jeden ślad.');
  layers.candidates.clearLayers();
  const pts = joinTracks(sel);
  setRoute({ name: sel.length === 1 ? sel[0].name : `${sel[0].name} (+${sel.length - 1} kolejne)`, pts, offroad: $('gpxOff').checked, source: 'GPX' });
};
$('sliceBtn').onclick = () => {
  const r = needRoute();
  const a = +$('sliceFrom').value, b = Math.min(+$('sliceTo').value, r.lengthM / 1000);
  if (!(b > a)) return toast('„do km” musi być większe niż „od km”.');
  editRoute(G.sliceSegments(r.segments, a * 1000, b * 1000), `wycięto km ${a}–${b.toFixed(0)}`);
};

// ---------------- WARSTWY TET / RATS ----------------
// Plik wczytujemy raz, upraszczamy (co ~8 m wystarczy do nawigacji wzrokowej i planowania)
// i zapisujemy w IndexedDB. Przy każdym starcie aplikacja rysuje je z pamięci telefonu.
const KIND_COLOR = { TET: '#C99A12', RATS: '#2F9E44', inne: '#7B61C9' };
const overlay = {}; // kind -> L.layerGroup (pozycje w przełączniku warstw)

function kindGroup(kind) {
  if (!overlay[kind]) {
    overlay[kind] = L.layerGroup().addTo(map);
    layerCtl.addOverlay(overlay[kind], `<span class="swatch" style="display:inline-block;vertical-align:-2px;background:${KIND_COLOR[kind]}"></span> Ślady ${kind}`);
  }
  return overlay[kind];
}

function drawLayers() {
  Object.values(overlay).forEach(g => g.clearLayers());
  for (const L1 of state.layers) {
    const g = kindGroup(L1.kind);
    L1.tracks.forEach((t, ti) => {
      L.polyline(t.pts, { color: KIND_COLOR[L1.kind], weight: 3.5, opacity: .75, dashArray: L1.kind === 'RATS' ? '8 5' : null, bubblingMouseEvents: false })
        .on('click', e => state.pick ? handlePick(e.latlng) : trackPopup(L1, ti, e.latlng))
        .addTo(g);
    });
  }
  renderLayerList();
}

function renderLayerList() {
  $('layerList').innerHTML = state.layers.map(l => {
    const km = l.tracks.reduce((a, t) => a + G.length(t.pts), 0) / 1000;
    return `<li><span class="swatch" style="background:${KIND_COLOR[l.kind]}"></span>
      <span class="grow">${esc(l.name)}<div class="sub">${l.kind} · ${l.tracks.length} śladów · ${km.toFixed(0)} km · wczytano ${new Date(l.added).toLocaleDateString('pl-PL')}</div></span>
      <button data-zoom="${l.id}">Pokaż</button><button data-rml="${l.id}">✕</button></li>`;
  }).join('') || '<li class="sub">Brak — wczytaj plik TET lub RATS poniżej.</li>';
}
$('layerList').onclick = async e => {
  const bt = e.target.closest('button'); if (!bt) return;
  const z = bt.dataset.zoom, d = bt.dataset.rml;
  if (z) { const l = state.layers.find(x => x.id == z); fitRoute(l.tracks.flatMap(t => [t.pts[0], t.pts[t.pts.length - 1]])); setSheet('min'); }
  if (d && confirm('Usunąć tę warstwę z telefonu?')) {
    await deleteLayer(+d); state.layers = state.layers.filter(x => x.id != d); drawLayers();
  }
};

document.querySelectorAll('.layerFile').forEach(inp => inp.onchange = async e => {
  const f = e.target.files[0]; if (!f) return;
  const kind = e.target.dataset.kind;
  try {
    toast('Wczytuję i upraszczam plik…', 8000);
    const { tracks } = parseGpx(await f.text(), f.name.replace(/\.gpx$/i, ''));
    if (!tracks.length) throw new Error('W pliku nie ma śladów.');
    const simple = tracks.map(t => ({ name: t.name, pts: G.simplify(t.pts, 8).map(p => [+p[0].toFixed(6), +p[1].toFixed(6)]) }));
    const layer = { id: Date.now(), kind, name: f.name.replace(/\.gpx$/i, ''), tracks: simple, added: new Date().toISOString() };
    await saveLayer(layer);
    state.layers.push(layer); drawLayers();
    fitRoute(simple.flatMap(t => [t.pts[0], t.pts[t.pts.length - 1]]));
    const pts0 = tracks.reduce((a, t) => a + t.pts.length, 0), pts1 = simple.reduce((a, t) => a + t.pts.length, 0);
    toast(`${kind}: ${simple.length} śladów zapisanych w telefonie (punkty ${pts0} → ${pts1}).`, 5000);
  } catch (err) { toast('❌ ' + err.message, 6000); }
  e.target.value = '';
});

// Okienko po stuknięciu śladu na mapie.
let popupCtx = null;
function trackPopup(layer, ti, latlng) {
  const t = layer.tracks[ti];
  const n = G.nearestOnLine(t.pts, [latlng.lat, latlng.lng]);
  const cum = G.cumulative(t.pts);
  const kmHere = (cum[n.i] + n.along) / 1000, total = cum[cum.length - 1] / 1000;
  popupCtx = { layer, ti, kmHere, point: G.pointAt(t.pts, cum, kmHere * 1000) };
  L.popup({ maxWidth: 260 }).setLatLng(popupCtx.point).setContent(`
    <b>${esc(t.name)}</b><br>${layer.kind} · ${total.toFixed(0)} km · tu: km ${kmHere.toFixed(1)}
    <div class="popbtns">
      ${state.planType === 'stages' ? '<button data-pa="stage">Dodaj jako punkt etapu</button>' : ''}
      <button data-pa="from"${state.planType === 'stages' ? ' class="alt"' : ''}>Jedź stąd do końca, ${(total - kmHere).toFixed(0)} km</button>
      <button data-pa="rev"${state.planType === 'stages' ? ' class="alt"' : ''}>Jedź stąd do początku, ${kmHere.toFixed(0)} km</button>
      <button data-pa="all" class="alt">Cały ślad</button>
      <button data-pa="go" class="alt">Wyznacz dojazd tutaj</button>
    </div>`).openOn(map);
}
// Popup Leaflet zatrzymuje kliknięcia, więc nasłuchujemy w fazie "capture" na całym dokumencie.
document.addEventListener('click', async e => {
  const act = e.target.closest?.('[data-pa]')?.dataset.pa; if (!act || !popupCtx) return;
  const { layer, ti, kmHere, point } = popupCtx;
  const t = layer.tracks[ti], total = G.length(t.pts) / 1000;
  map.closePopup();
  if (act === 'stage') {
    const prev = state.waypoints.at(-1);
    addWaypoint(point[0], point[1], `${layer.kind} km ${kmHere.toFixed(0)}, ${t.name}`);
    const w = state.waypoints.at(-1); w.onTrack = `${layer.id}`;
    if (prev?.onTrack === w.onTrack) { w.leg = 'track'; renderWaypoints(); } // dwa punkty na śladzie po kolei: między nimi teren
    toast(w.leg === 'track' ? 'Dodano. Między tymi punktami pojedziesz terenem.' : 'Dodano. Teraz stuknij miejsce, w którym chcesz zjechać ze śladu.', 4000);
    return;
  }
  if (act === 'go') {
    setPlanType('route');
    // dojazd: z mojej pozycji (albo z pierwszego punktu na liście) do miejsca na śladzie
    let start = null;
    try { const me = await locate(); start = { lat: me[0], lon: me[1], name: '📍 moja lokalizacja' }; } catch { }
    state.waypoints = [start || state.waypoints[0], { lat: point[0], lon: point[1], name: `${layer.kind}: ${t.name} km ${kmHere.toFixed(0)}` }].filter(Boolean);
    renderWaypoints();
    document.querySelector('#tabs [data-tab=plan]').click();
    $('mode').value = 'fast'; syncModeButtons();
    if (state.waypoints.length >= 2) $('routeBtn').click();
    else toast('Brak lokalizacji — dodaj punkt startu (wyszukaj lub dotknij mapy) i stuknij „Wyznacz trasę”.', 6000);
    return;
  }
  let pts = t.pts, name = `${layer.kind}: ${t.name}`;
  if (act === 'from') { pts = G.slice(t.pts, kmHere, total); name += ` (od km ${kmHere.toFixed(0)})`; }
  if (act === 'rev') { pts = G.slice(t.pts, 0, kmHere).reverse(); name += ` (od km ${kmHere.toFixed(0)} wstecz)`; }
  layers.candidates.clearLayers();
  state.history = [];
  setRoute({ name, segments: [{ type: 'track', name: `${layer.kind}: ${t.name}`, pts }], source: layer.kind });
  toast('Trasa ustawiona — możesz ją edytować w zakładce TET/RATS.', 4000);
}, true);

// ---------------- POGODA ----------------
function defaultDepart() {
  const d = new Date(); d.setDate(d.getDate() + (d.getHours() >= 9 ? 1 : 0)); d.setHours(9, 0, 0, 0);
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T09:00`;
}
$('depart').value = defaultDepart();

// Start: dwa pola (zakładka Pogoda i edytor) pokazują tę samą wartość.
$('depart2').value = $('depart').value;
function setDepart(v) { $('depart').value = $('depart2').value = v; if (state.weather.length) runWeather().catch(() => { }); renderWhen(); }
$('depart').onchange = () => setDepart($('depart').value);
$('depart2').onchange = () => setDepart($('depart2').value);
const departT = () => new Date($('depart').value).getTime() / 1000;

// Plan dni dla trasy: ends = gdzie kończy się każdy dzień (m), starts = kiedy się zaczyna (s).
function schedule(r, t0 = departT()) {
  const { days, hour, ends } = state.trip;
  return { ends: ends?.length === days ? [...ends.slice(0, -1), r.lengthM] : T.splitDays(r.lengthM, days, m => timeTo(r, m)), starts: T.dayStarts(t0, days, hour) };
}
const arriveAt = (r, m, sc) => T.arrival(m, sc.ends, sc.starts, x => timeTo(r, x));
const typeAt = (r, m) => (r.bounds.find(b => m <= b.to) || r.bounds[r.bounds.length - 1]).type;

// Pobiera prognozę godzinową raz na trasę; potem przez pół godziny korzysta z zapamiętanej.
async function forecast(r) {
  const c = state.wxCache;
  if (c?.route === r && Date.now() - c.at < 18e5) return c;
  const samples = G.sampleEvery(r.pts, Math.max(5, state.settings.weatherStepKm) * 1000);
  const raw = await S.weatherRaw(samples.map(o => o.p));
  return state.wxCache = { route: r, at: Date.now(), samples, raw };
}

async function runWeather() {
  const r = needRoute();
  if (!departT()) throw new Error('Ustaw godzinę startu.');
  const { samples, raw } = await forecast(r);
  if (state.route !== r) throw new Error('Trasa zmieniła się w trakcie pobierania.');
  const sc = schedule(r), multi = state.trip.days > 1;
  const wx = samples.map((o, i) => { const t = arriveAt(r, o.m, sc); return { ...o, t, ...S.pickHour(raw[i], t) }; });
  state.weather = wx;
  layers.weather.clearLayers();
  wx.forEach(w => {
    const [ic, desc] = S.wmo(w.code);
    const wet = w.ok && (w.rain >= 0.5 || w.prob >= 60);
    L.marker(w.p, { icon: L.divIcon({ className: '', html: `<span class="wx-pin${wet ? ' wet' : ''}">${ic}${w.ok ? Math.round(w.temp) + '°' : ''}</span>`, iconSize: null, iconAnchor: [20, 12] }) })
      .bindPopup(`km ${(w.m / 1000).toFixed(0)}, ${fmtTime(w.t)}<br>${desc}, ${Math.round(w.temp)}°C<br>opady ${w.rain} mm (${w.prob ?? '–'}%)<br>wiatr ${Math.round(w.wind)}, porywy ${Math.round(w.gust)} km/h`)
      .addTo(layers.weather);
  });
  const missing = wx.filter(w => !w.ok).length;
  const rainy = wx.filter(w => w.ok && (w.rain >= 0.5 || w.prob >= 60));
  const gusty = wx.filter(w => w.ok && w.gust >= 55);
  const cold = wx.filter(w => w.ok && w.temp <= 5);
  const alerts = [];
  if (missing) alerts.push(`<div class="alert warn">${missing} z ${wx.length} punktów poza zasięgiem prognozy (max 16 dni).</div>`);
  if (rainy.length) alerts.push(`<div class="alert bad">Opady na ${rainy.length} z ${wx.length} odcinków, pierwsze od km ${(rainy[0].m / 1000).toFixed(0)}.</div>`);
  if (gusty.length) alerts.push(`<div class="alert bad">Porywy wiatru od 55 km/h na ${gusty.length} odcinkach.</div>`);
  if (cold.length) alerts.push(`<div class="alert warn">Temperatura do 5°C — możliwa śliska nawierzchnia.</div>`);
  if (!alerts.length) alerts.push('<div class="alert ok">Bez opadów i silnego wiatru na całej trasie.</div>');
  // kafelki: godzina, ikona, temperatura, opad, kilometr — przewijane w bok
  const table = `<div class="wxstrip">` + wx.map(w => {
    const wet = w.ok && (w.rain >= 0.5 || w.prob >= 60), windy = w.ok && w.gust >= 55;
    return `<div class="wx${wet ? ' wet' : ''}${windy ? ' windy' : ''}" title="${S.wmo(w.code)[1]}">
      <span class="t">${fmtTime(w.t, !multi)}</span><span class="i">${S.wmo(w.code)[0]}</span>
      <span class="temp">${w.ok ? Math.round(w.temp) + '°' : '–'}</span>
      <span class="r">${w.ok ? (w.rain > 0 ? w.rain + ' mm' : (w.prob ?? 0) + '%') : ''}</span>
      <span class="k">km ${(w.m / 1000).toFixed(0)}${windy ? ', wiatr' : ''}</span></div>`;
  }).join('') + '</div>';
  $('weatherOut').innerHTML = alerts.join('') + table;
  drawProfile(); renderWhen();
  return { alerts: alerts.join(''), table };
}
$('weatherBtn').onclick = () => busy($('weatherBtn'), runWeather);

function fmtTime(t, short) {
  const d = new Date(t * 1000);
  return short ? d.toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit' })
    : d.toLocaleString('pl-PL', { weekday: 'short', hour: '2-digit', minute: '2-digit' });
}

// ---------------- KIEDY JECHAĆ ----------------
// Dla każdego dnia i godziny wyjazdu liczymy, kiedy byłbyś w każdym miejscu trasy, i oceniamy
// pogodę oraz zmrok (time.js → penalty, rideScore). Prognozę mamy już w telefonie.
const HOURS = [6, 8, 10, 12, 14, 16, 18];
const isoLocal = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}T${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
$('bestBtn').onclick = () => busy($('bestBtn'), async () => {
  const r = needRoute(), { samples, raw } = await forecast(r), base = schedule(r).ends, rows = [];
  for (let d = 0; d < 10; d++) {
    const cells = HOURS.map(h => {
      const dt = new Date(); dt.setDate(dt.getDate() + d); dt.setHours(h, 0, 0, 0);
      const t0 = dt.getTime() / 1000; if (t0 < Date.now() / 1000) return null;
      const sc = { ends: base, starts: T.dayStarts(t0, state.trip.days, state.trip.hour) };
      const at = samples.map((o, i) => { const t = arriveAt(r, o.m, sc), w = S.pickHour(raw[i], t), dark = T.isDark(o.p, t); return { w, dark, p: w.ok ? T.penalty(w, dark, typeAt(r, o.m) === 'track') : null }; });
      const score = T.rideScore(at.map(x => x.p)); if (score == null) return null;
      const share = f => Math.round(at.filter(f).length / at.length * 100), temps = at.map(x => x.w.temp);
      const wet = share(x => x.w.rain >= 0.1), dark = share(x => x.dark), gust = Math.max(...at.map(x => x.w.gust));
      return { dt, score, why: [wet ? `opady na ${wet}% trasy` : 'sucho', `${Math.round(Math.min(...temps))} do ${Math.round(Math.max(...temps))}°C`, gust > 45 ? `porywy ${Math.round(gust)} km/h` : '', dark ? `po ciemku ${dark}% trasy` : ''].filter(Boolean).join(', ') };
    });
    if (cells.some(Boolean)) rows.push(cells);
  }
  if (!rows.length) throw new Error('Prognoza nie obejmuje tej trasy w najbliższych dniach.');
  const best = rows.map(c => c.filter(Boolean).sort((a, b) => b.score - a.score)[0]).sort((a, b) => b.score - a.score).slice(0, 3);
  const cls = x => x >= 75 ? 'good' : x >= 50 ? 'mid' : 'poor', day = d => d.toLocaleDateString('pl-PL', { weekday: 'short', day: 'numeric', month: 'numeric' });
  $('bestOut').innerHTML = `<ul class="list cards">` + best.map((c, i) => `<li data-dep="${isoLocal(c.dt)}"><span class="score ${cls(c.score)}">${c.score}</span><span class="grow"><b>${day(c.dt)}, ${c.dt.getHours()}:00</b><div class="sub">${c.why}</div></span><button class="secondary">Ustaw</button></li>`).join('') + `</ul>
    <details class="howto"><summary>Wszystkie dni i godziny</summary><table class="heat"><thead><tr><th></th>${HOURS.map(h => `<th>${h}:00</th>`).join('')}</tr></thead><tbody>${rows.map(c => `<tr><th>${day(c.find(Boolean).dt)}</th>${c.map(x => x ? `<td><button class="score ${cls(x.score)}" data-dep="${isoLocal(x.dt)}" title="${x.why}">${x.score}</button></td>` : '<td></td>').join('')}</tr>`).join('')}</tbody></table>
    <p>Ocena od 0 do 100: im mniej deszczu, wiatru, zimna i jazdy po ciemku, tym wyższa. Progi dobrałem sam, to podpowiedź, a nie norma.</p></details>`;
});
$('bestOut').onclick = e => { const v = e.target.closest('[data-dep]')?.dataset.dep; if (!v) return; setDepart(v); busy($('weatherBtn'), runWeather); toast('Ustawiono wyjazd: ' + new Date(v).toLocaleString('pl-PL', { weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' })); };

// Słońce i lista dni. Liczone na miejscu, bez internetu, więc odświeżamy po każdej zmianie.
const dur = s => { const m = Math.round(s / 60); return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')} h`; };
const hm = t => new Date(t * 1000).toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit' });
function renderWhen() {
  const r = state.route; layers.days.clearLayers();
  $('tripDays').value = state.trip.days; $('tripHour').value = state.trip.hour;
  if (!r || !departT()) { $('sunOut').innerHTML = r ? '' : '<p class="hint">Najpierw wyznacz trasę albo wczytaj ślad.</p>'; $('dayList').innerHTML = ''; return; }
  const sc = schedule(r), n = state.trip.days, step = Math.max(1000, r.lengthM / 300);
  let dark = 0, darkOff = 0;
  for (let m = step / 2; m < r.lengthM; m += step) if (T.isDark(G.pointAt(r.pts, r.cum, m), arriveAt(r, m, sc))) { dark += step; if (typeAt(r, m) === 'track') darkOff += step; }
  const sun = T.sunTimes(r.pts[0][0], r.pts[0][1], sc.starts[0]), end = arriveAt(r, r.lengthM, sc);
  $('sunOut').innerHTML = `<div class="alert ${darkOff > 500 ? 'bad' : dark > 500 ? 'warn' : 'ok'}">${ic('moon')}<span>` +
    (n === 1 ? `Meta o <b>${fmtTime(end, new Date(end * 1000).getDate() === new Date(sc.starts[0] * 1000).getDate())}</b> (wg średnich prędkości). ` : '') +
    (sun.set ? `Słońce: ${hm(sun.rise)}–<b>${hm(sun.set)}</b>. ` : '') +
    (darkOff > 500 ? `<b>${kmTxt(darkOff)} km terenu wypada po ciemku.</b> Wyjedź wcześniej albo skróć trasę.` : dark > 500 ? `Po ciemku ${kmTxt(dark)} km asfaltu.` : 'Cała trasa za dnia.') + '</span></div>';
  $('dayList').innerHTML = n < 2 ? '' : sc.ends.map((e, i) => {
    const from = i ? sc.ends[i - 1] : 0, bed = state.trip.lodging[i], a = sc.starts[i], b = a + timeTo(r, e) - timeTo(r, from);
    const w = state.weather.filter(x => x.ok && x.m >= from && x.m <= e), wet = w.filter(x => x.rain >= 0.1).length;
    if (i < n - 1) L.marker(G.pointAt(r.pts, r.cum, e), { icon: L.divIcon({ className: '', html: `<span class="day-pin">${ic('moon')}${i + 1}</span>`, iconSize: null, iconAnchor: [22, 14] }) }).bindPopup(`Koniec dnia ${i + 1}, km ${(e / 1000).toFixed(0)}`).addTo(layers.days);
    return `<li><div class="grow"><b>${new Date(a * 1000).toLocaleDateString('pl-PL', { weekday: 'long', day: 'numeric', month: 'numeric' })}</b>
      <div class="sub">km ${(from / 1000).toFixed(0)}–${(e / 1000).toFixed(0)}, czyli ${G.km(e - from)} km, jazda ${dur(b - a)}, ${hm(a)}–${hm(b)}${w.length ? `, ${wet ? 'deszcz po drodze' : 'sucho'}, ${Math.round(Math.min(...w.map(x => x.temp)))} do ${Math.round(Math.max(...w.map(x => x.temp)))}°C` : ''}</div>
      ${bed ? `<div class="note">Nocleg: ${esc(bed.name)}</div>` : ''}
      <div class="chips"><button class="chip" data-day="zoom:${i}">Pokaż</button>${i < n - 1 ? `<button class="chip" data-day="less:${i}" aria-label="skróć dzień o 10 km">−10 km</button><button class="chip" data-day="more:${i}" aria-label="wydłuż dzień o 10 km">+10 km</button><button class="chip" data-day="bed:${i}">${ic('bed')}${bed ? 'Zmień nocleg' : 'Szukaj noclegu'}</button>` : ''}</div><div class="beds" id="beds${i}"></div></div></li>`;
  }).join('');
}
const tripChanged = () => { renderWhen(); drawProfile(); if (state.weather.length) runWeather().catch(() => { }); };
$('tripDays').onchange = () => { const n = Math.max(1, Math.min(14, Math.round(+$('tripDays').value) || 1)); state.trip = { ...state.trip, days: n, ends: null, lodging: {} }; tripChanged(); renderStages(); };
$('tripHour').onchange = () => { state.trip.hour = $('tripHour').value || '09:00'; tripChanged(); };
let beds = [];
$('dayList').onclick = e => {
  const b = e.target.closest('button'), r = state.route; if (!b || !r) return;
  if (b.dataset.bed != null) { const x = beds[+b.dataset.bed]; state.trip.lodging[x.day] = { name: x.name, lat: x.lat, lon: x.lon }; renderWhen(); toast('Nocleg zapisany, trafi też do pliku GPX.'); return; }
  const [act, k] = (b.dataset.day || '').split(':'), i = +k, sc = schedule(r); if (!act) return;
  if (act === 'zoom') { fitRoute(G.cut(r.pts, r.cum, i ? sc.ends[i - 1] : 0, sc.ends[i])); setSheet('min'); }
  if (act === 'less' || act === 'more') {
    const lo = (i ? sc.ends[i - 1] : 0) + 5000, hi = sc.ends[i + 1] - 5000, v = sc.ends[i] + (act === 'more' ? 10000 : -10000);
    if (v < lo || v > hi) return toast('Dalej się nie da, sąsiedni dzień byłby za krótki.');
    sc.ends[i] = v; state.trip.ends = sc.ends; delete state.trip.lodging[i]; tripChanged();
  }
  if (act === 'bed') busy(b, async () => {
    const p = G.pointAt(r.pts, r.cum, sc.ends[i]), all = await S.lodgingNear(p);
    beds = all.map(x => ({ ...x, day: i, off: G.dist(p, [x.lat, x.lon]) })).sort((x, y) => (y.named - x.named) || (x.off - y.off)).slice(0, 12);
    const box = $('beds' + i); if (!box) return;
    box.innerHTML = beds.length ? '<ul class="list">' + beds.map((x, j) => `<li><span class="grow"><b>${esc(x.name)}</b><div class="sub">${[x.name === x.kind ? '' : esc(x.kind), kmTxt(x.off) + ' km od końca dnia', x.phone ? `<a href="tel:${esc(x.phone.replace(/[^+\d]/g, ''))}">${esc(x.phone)}</a>` : '', x.web ? `<a href="${esc(x.web)}" target="_blank" rel="noopener">strona</a>` : ''].filter(Boolean).join(', ')}</div></span><button class="secondary" data-bed="${j}">Wybierz</button></li>`).join('') + '</ul>' : '<p class="hint">Brak noclegów do 8 km. Przesuń koniec dnia o 10 km i spróbuj ponownie.</p>';
  });
};

// ---------------- CIEKAWE MIEJSCA ----------------
$('placeCats').innerHTML = Object.entries(S.PLACE_CATS).map(([k, c]) => `<button class="chip" data-cat="${k}" aria-pressed="false">${ic(c.icon)}${c.label}</button>`).join('');
$('placeCats').onclick = e => {
  const b = e.target.closest('[data-cat]'); if (!b) return; const cat = b.dataset.cat;
  if (state.places[cat]) { delete state.places[cat]; renderPlaces(); return; } // drugie stuknięcie chowa kategorię
  busy(b, async () => {
    const r = needRoute(), found = await S.placesAlong(G.sampleEvery(r.pts, 2000).map(o => o.p), state.settings.placeRadius, cat);
    if (state.route === r) state.places[cat] = found;
  }).then(renderPlaces);
};
let placeList = [], wikiList = [];
const sameSpot = (p, m) => Math.abs(m.lat - p.lat) < 1e-5 && Math.abs(m.lon - p.lon) < 1e-5;
const isMark = p => state.route.marks.some(m => Math.abs(m.lat - p.lat) < 1e-5 && Math.abs(m.lon - p.lon) < 1e-5);
function renderPlaces() {
  layers.places.clearLayers();
  document.querySelectorAll('[data-cat]').forEach(b => { const on = !!state.places[b.dataset.cat]; b.classList.toggle('on', on); b.setAttribute('aria-pressed', on); });
  const r = state.route, cats = Object.keys(state.places); if (!r) { $('placeOut').innerHTML = ''; return; }
  const simp = cats.length ? G.simplify(r.pts, 20) : [], cum = G.cumulative(simp), seen = new Set();
  // przy każdym miejscu liczymy kilometr trasy; nazwane i bliższe trasy mają pierwszeństwo
  let all = cats.flatMap(c => state.places[c]).map(p => { const n = G.nearestOnLine(simp, [p.lat, p.lon]); return { ...p, km: (cum[n.i] + n.along) / 1000, off: n.d }; }).filter(p => p.off <= state.settings.placeRadius);
  const total = all.length;
  all = all.sort((a, b) => (b.named - a.named) || (a.off - b.off)).slice(0, 80).sort((a, b) => a.km - b.km);
  placeList = all.filter(p => !seen.has(p.id) && seen.add(p.id));
  const info = p => [p.name === p.kind ? '' : p.kind, kmTxt(p.off) + ' km od trasy', p.hours].filter(Boolean).map(esc).join(', ');
  placeList.forEach((p, i) => L.marker([p.lat, p.lon], { icon: L.divIcon({ className: '', html: `<span class="place-pin${isMark(p) ? ' star' : ''}">${ic(S.PLACE_CATS[p.cat].icon)}</span>`, iconSize: [26, 26] }) })
    .bindPopup(`<b>${esc(p.name)}</b><br>km ${p.km.toFixed(0)}, ${info(p)}<div class="popbtns"><button data-pl="go:${i}">Dodaj zjazd</button><button data-pl="star:${i}" class="alt">${isMark(p) ? 'Usuń z pliku GPX' : 'Zapisz w pliku GPX'}</button></div>`).addTo(layers.places));
  // gwiazdki spoza aktualnie pokazanych kategorii też rysujemy
  r.marks.filter(m => !wikiList.some(p => sameSpot(p, m)) && !placeList.some(p => Math.abs(m.lat - p.lat) < 1e-5 && Math.abs(m.lon - p.lon) < 1e-5)).forEach(m => L.marker([m.lat, m.lon], { icon: L.divIcon({ className: '', html: `<span class="place-pin star">${ic('star')}</span>`, iconSize: [26, 26] }) }).bindPopup(esc(m.name)).addTo(layers.places));
  $('placeOut').innerHTML = (r.marks.length ? `<div class="callout">W pliku GPX: ${r.marks.map(m => esc(m.name)).join(', ')}.</div>` : '') +
    (!cats.length ? '' : placeList.length ? '<ul class="list">' + placeList.map((p, i) => `<li><span class="place-pin${isMark(p) ? ' star' : ''}">${ic(S.PLACE_CATS[p.cat].icon)}</span><span class="grow"><b>km ${p.km.toFixed(0)}</b> ${esc(p.name)}<div class="sub">${info(p)}</div></span>
      <button class="ghost starbtn" data-pl="star:${i}" aria-pressed="${isMark(p)}" aria-label="${isMark(p) ? 'usuń z pliku GPX' : 'zapisz w pliku GPX'}">${ic('star')}</button><button class="secondary" data-pl="go:${i}">Zjazd</button></li>`).join('') + '</ul>' + (total > 80 ? `<p class="hint">Pokazuję 80 najbliższych trasy z ${total}. Zmniejsz odległość w zakładce Więcej, żeby zawęzić.</p>` : '')
      : `<p class="hint">Nic do ${state.settings.placeRadius} m od trasy. Zwiększ odległość w zakładce Więcej.</p>`);
}
document.addEventListener('click', e => {
  const btn = e.target.closest?.('[data-pl]'); if (!btn) return;
  const [act, i] = btn.dataset.pl.split(':'), p = placeList[+i], r = state.route; if (!p || !r) return;
  map.closePopup();
  if (act === 'go') return busy(btn, () => insertDetour([p.lat, p.lon], `Zjazd: ${p.name}`));
  if (isMark(p)) r.marks = r.marks.filter(m => !(Math.abs(m.lat - p.lat) < 1e-5 && Math.abs(m.lon - p.lon) < 1e-5));
  else r.marks = [...r.marks, { lat: p.lat, lon: p.lon, name: p.name }];
  renderPlaces();
}, true);

// ---------------- WARTO ZOBACZYĆ (Wikipedia) ----------------
// state.wiki = { items: wszystkie znalezione, radius: do ilu metrów od trasy, off: wyłączone rodzaje, texts: przeczytane wstępy }
$('wikiBtn').onclick = () => busy($('wikiBtn'), async () => {
  const r = needRoute(), radius = +$('wikiRadius').value;
  const res = await W.wikiAlong(r.pts, r.lengthM, radius, S.getJson, (i, n) => { $('wikiBtn').textContent = `Szukam, część ${i} z ${n}`; });
  if (state.route !== r) return; // w trakcie szukania zmieniłeś trasę
  state.wiki = { ...res, radius, off: state.wiki?.off || new Set(['church']), texts: state.wiki?.texts || new Map(), limit: 30, open: null };
}).then(() => { renderWiki(); renderPlaces(); });
function wikiCard(p, i, popup) {
  const t = state.wiki.texts.get(p.key), open = popup || state.wiki.open === p.key, on = isMark(p), k = W.WIKI_KINDS[p.kind];
  return `${p.img ? `<img class="wiki-img" src="${esc(p.img)}" alt="" loading="lazy">` : `<span class="wiki-img none">${ic(k.icon)}</span>`}
    <div class="grow"><b>${esc(p.title)}</b><div class="sub">km ${p.km.toFixed(0)}, ${p.off < 100 ? 'przy samej trasie' : kmTxt(p.off) + ' km od trasy'}</div>${p.desc && !t ? `<div class="sub">${esc(p.desc)}</div>` : ''}
    ${open && t ? `<p class="wiki-text">${esc(t)}</p><div class="sub"><a href="${W.wikiUrl(p)}" target="_blank" rel="noopener">Cały artykuł</a>, tekst: Wikipedia, CC BY-SA 4.0${p.lang === 'en' ? ', po angielsku' : ''}</div>` : ''}
    <div class="chips">${t && !popup ? `<button class="chip" data-wk="read:${i}">${open ? 'Zwiń' : 'Czytaj'}</button>` : t ? '' : `<button class="chip" data-wk="read:${i}">Czytaj</button>`}${p.peak ? '' : `<button class="chip" data-wk="go:${i}">Zjazd</button>`}<button class="chip${on ? ' on' : ''}" data-wk="star:${i}" aria-pressed="${on}">${ic('star')}${on ? 'W pliku GPX' : 'Do GPX'}</button>${popup ? '' : `<button class="chip" data-wk="map:${i}">Mapa</button>`}</div></div>`;
}
const wikiPins = [];
// Na telefonie mapę zasłania z góry panel trasy, a z dołu wysuwany panel. Dymek ma się zmieścić pomiędzy nimi.
function popRoom(pop) {
  const m = map.getContainer().getBoundingClientRect(), a = document.querySelector('#summary')?.getBoundingClientRect(), b = $('sheet').getBoundingClientRect(), wide = wideQuery.matches;
  const top = a?.height ? Math.max(0, a.bottom - m.top) : 0, bottom = wide ? 0 : Math.max(0, m.bottom - b.top);
  pop.options.autoPanPaddingTopLeft = [12, top + 12]; pop.options.autoPanPaddingBottomRight = [66, bottom + 12];
  return Math.max(150, Math.min(420, m.height - top - bottom - 90));
}
function renderWiki() {
  layers.wiki.clearLayers(); wikiPins.length = 0; wikiList = [];
  const w = state.wiki, r = state.route, out = $('wikiOut'); if (!w || !r) { out.innerHTML = ''; return; }
  const simp = G.simplify(r.pts, 20), cum = G.cumulative(simp);
  const near = w.items.map(p => { const n = G.nearestOnLine(simp, [p.lat, p.lon]); return { ...p, km: (cum[n.i] + n.along) / 1000, off: n.d }; }).filter(p => p.off <= w.radius);
  const count = {}; near.forEach(p => { count[p.kind] = (count[p.kind] || 0) + 1; });
  const shown = near.filter(p => !w.off.has(p.kind)); wikiList = W.pickBest(shown, r.lengthM / 1000, w.limit);
  wikiList.forEach((p, i) => { wikiPins[i] = L.marker([p.lat, p.lon], { icon: L.divIcon({ className: '', html: `<span class="place-pin wiki${isMark(p) ? ' star' : ''}">${ic(W.WIKI_KINDS[p.kind].icon)}</span>`, iconSize: [26, 26] }), title: p.title })
    .bindPopup(m => { const h = popRoom(m.getPopup()); return `<div class="wiki-pop" style="max-height:${h}px">${wikiCard(p, i, true)}</div>`; }, { maxWidth: 290, minWidth: 250 }).addTo(layers.wiki); });
  out.innerHTML = (w.failed ? `<div class="alert warn">${ic('sight')}<span>Wikipedia nie odpowiedziała dla ${w.failed} z ${w.of} części trasy. Lista może być niepełna, spróbuj jeszcze raz.</span></div>` : '') +
    (near.length ? `<div class="chips wiki-kinds">${Object.entries(W.WIKI_KINDS).filter(([k]) => count[k]).map(([k, c]) => `<button class="chip${w.off.has(k) ? '' : ' on'}" data-wkind="${k}" aria-pressed="${!w.off.has(k)}">${ic(c.icon)}${c.label} ${count[k]}</button>`).join('')}</div>` : '') +
    (wikiList.length ? `<ul class="list wiki">${wikiList.map((p, i) => `<li>${wikiCard(p, i)}</li>`).join('')}</ul>` + (shown.length > wikiList.length ? `<button class="secondary wide" data-wkmore>Pokaż więcej, jest jeszcze ${shown.length - wikiList.length}</button>` : '')
      : `<p class="hint">${near.length ? 'Wszystkie rodzaje miejsc są wyłączone. Stuknij któryś powyżej.' : `Nic ciekawego do ${w.radius / 1000} km od trasy. Zwiększ odległość.`}</p>`);
}
document.addEventListener('click', async e => {
  const q = s => e.target.closest?.(s), w = state.wiki; if (!w) return;
  const kind = q('[data-wkind]')?.dataset.wkind; if (kind) { w.off.has(kind) ? w.off.delete(kind) : w.off.add(kind); renderWiki(); renderPlaces(); return; }
  if (q('[data-wkmore]')) { w.limit += 30; renderWiki(); return; }
  const btn = q('[data-wk]'); if (!btn) return;
  const [act, i] = btn.dataset.wk.split(':'), p = wikiList[+i], r = state.route, popup = !!btn.closest('.wiki-pop'); if (!p || !r) return;
  const read = async () => { if (!w.texts.has(p.key)) w.texts.set(p.key, await W.wikiText(p, S.getJson)); return w.texts.get(p.key); };
  const reopen = () => { const n = wikiList.findIndex(x => x.key === p.key); if (popup && n >= 0) wikiPins[n].openPopup(); }; // po przerysowaniu pinezek dymek trzeba otworzyć na nowo
  if (act === 'map') { setSheet('min'); map.setView([p.lat, p.lon], 14, { animate: false }); setTimeout(() => wikiPins[wikiList.findIndex(x => x.key === p.key)]?.openPopup(), 380); } // panel musi najpierw zjechać na dół
  if (act === 'read') { if (!popup && w.open === p.key) { w.open = null; return renderWiki(); } await busy(btn, read); if (!w.texts.has(p.key) || state.wiki !== w) return; if (!popup) w.open = p.key; renderWiki(); reopen(); }
  if (act === 'go') { map.closePopup(); busy(btn, () => insertDetour([p.lat, p.lon], `Zjazd: ${p.title}`)); }
  if (act === 'star') {
    if (isMark(p)) r.marks = r.marks.filter(m => !sameSpot(p, m));
    else { // opis dociągamy w tle i dopisujemy do punktu: OsmAnd pokaże go potem bez internetu
      const m = { lat: p.lat, lon: p.lon, name: p.title, desc: p.desc, url: W.wikiUrl(p) }; r.marks = [...r.marks, m];
      read().then(t => { m.desc = `${t} (Wikipedia, CC BY-SA 4.0)`; }).catch(() => { });
    }
    renderWiki(); renderPlaces(); reopen();
  }
}, true);

// ---------------- PALIWO ----------------
// Zasięg = (pojemność − rezerwa) / spalanie × 100.
const rangeKm = () => (state.settings.tank - state.settings.reserve) / state.settings.consumption * 100;

async function runFuel() {
  const r = needRoute();
  const line = G.sampleEvery(r.pts, 2000).map(o => o.p);
  state.fuelRaw = await S.fuelAlong(line, state.settings.fuelRadius);
  return renderFuel();
}
// Liczy położenie stacji względem AKTUALNEJ trasy i rysuje je (bez internetu) —
// dzięki temu po edycji trasy nie trzeba szukać stacji od nowa.
function renderFuel() {
  const r = needRoute();
  const { stations, source, note } = state.fuelRaw;
  // Serwer zwraca stacje z prostokątów — zostawiamy tylko te bliżej trasy niż zadany promień.
  const simp = G.simplify(r.pts, 20), simpCum = G.cumulative(simp);
  stations.forEach(s => { const n = G.nearestOnLine(simp, [s.lat, s.lon]); s.km = (simpCum[n.i] + n.along) / 1000; s.off = n.d; });
  const st = stations.filter(s => s.off <= state.settings.fuelRadius).sort((a, b) => a.km - b.km);
  state.fuel = st;
  const total = r.lengthM / 1000, range = rangeKm();
  const { stops, gaps } = planStops(st.map(s => s.km), total, range);
  layers.fuel.clearLayers();
  st.forEach((s, i) => L.marker([s.lat, s.lon], { icon: L.divIcon({ className: '', html: `<span class="fuel-pin">${ic('fuel')}</span>`, iconSize: [26, 26] }) })
    .bindPopup(`<b>${esc(s.name)}</b><br>km ${s.km.toFixed(0)} trasy, ${(s.off / 1000).toFixed(1)} km od niej${s.hours ? '<br>' + esc(s.hours) : ''}
      <div class="popbtns"><button data-st="${i}">Dodaj zjazd na tę stację</button></div>`).addTo(layers.fuel));
  const pct = km => (Math.min(Math.max(km / total, 0), 1) * 100).toFixed(2) + '%';
  const isStop = s => stops.some(k => Math.abs(k - s.km) < 0.01);
  // oś trasy: każda kreska to stacja, bursztynowe — proponowane tankowanie, czerwone — odcinki bez stacji w zasięgu
  const bar = `<div class="fuelbar" aria-hidden="true"><div class="track"></div>` +
    gaps.map(g => `<div class="gap" style="left:${pct(g.from)};width:calc(${pct(g.to)} - ${pct(g.from)})"></div>`).join('') +
    st.filter(s => !isStop(s)).map(s => `<div class="st" style="left:${pct(s.km)}"></div>`).join('') +
    st.filter(isStop).map(s => `<div class="stop" style="left:${pct(s.km)}"></div><span class="lbl" style="left:${pct(s.km)}">km ${s.km.toFixed(0)}</span>`).join('') +
    `<span class="lbl" style="left:0;transform:none">start</span><span class="lbl" style="left:100%;transform:translateX(-100%)">${total.toFixed(0)} km</span></div>`;
  const summary = `<div class="alert ${gaps.length ? 'bad' : 'ok'}">Zasięg do rezerwy: <b>${range.toFixed(0)} km</b>. ` +
    (gaps.length ? `Bez stacji w zasięgu: ${gaps.map(g => `km ${g.from.toFixed(0)}–${g.to.toFixed(0)}`).join(', ')}. Zabierz kanister albo zmień trasę.`
      : stops.length ? `Tankuj na km <b>${stops.map(k => k.toFixed(0)).join(', ')}</b>.` : 'Wystarczy jeden bak.') + '</div>' + bar;
  let html = summary + '<ul class="list">' + st.map((s, i) => `<li${isStop(s) ? ' style="background:var(--warn-soft);border-radius:10px"' : ''}>
      <span class="fuel-pin" style="${isStop(s) ? 'background:var(--signal);border-color:var(--signal-ink);color:var(--signal-ink)' : ''}">${ic('fuel')}</span>
      <span class="grow"><b>km ${s.km.toFixed(0)}</b> ${esc(s.name)}<div class="sub">${isStop(s) ? 'proponowane tankowanie, ' : ''}${(s.off / 1000).toFixed(1)} km od trasy${s.hours ? ', ' + esc(s.hours) : ''}</div></span>
      <button class="secondary" data-st="${i}" aria-label="dodaj zjazd na stację">Zjazd</button></li>`).join('') + '</ul>';
  if (!st.length) html += `<p class="hint">Brak stacji do ${state.settings.fuelRadius} m od trasy (serwer zwrócił ${stations.length} w okolicy). Zwiększ promień w zakładce Więcej.</p>`;
  if (note) html = `<div class="alert warn">${esc(note)}</div>` + html;
  html += `<p class="hint">Źródło: ${esc(source)}. „Zjazd” dodaje dojazd do stacji i powrót na trasę.</p>`;
  drawProfile();
  $('fuelOut').innerHTML = html;
  return { summary, count: st.length };
}
$('fuelBtn').onclick = () => busy($('fuelBtn'), runFuel);

// ---------------- EKSPORT ----------------
function renderExport() {
  const r = state.route;
  $('exportWhat').innerHTML = r ? `Eksportujesz: <b>${esc(r.name)}</b>, ${G.km(r.lengthM)} km${r.source && !r.name.toLowerCase().includes(r.source.toLowerCase()) ? ` (${esc(r.source)})` : ''}` : '';
  const rep = r ? G.repeatedStretches(r.pts) : [];
  $('exportCheck').innerHTML = !r ? '' : rep.length
    ? `<div class="alert warn">Trasa przejeżdża drugi raz tą samą drogą: ${rep.map(x => `km ${x.fromKm.toFixed(1)}–${x.toKm.toFixed(1)}`.replaceAll('.', ',')).join('; ')}.
       Tam OsmAnd może pomylić przejazd „tam” z „z powrotem”, więc patrz na mapę, a nie tylko na strzałkę.</div>`
    : '<div class="alert ok">Trasa nie przejeżdża dwa razy tą samą drogą.</div>';
  const parts = !!r && r.segments.length > 1, days = !!r && state.trip.days > 1;
  $('gpxExportParts').classList.toggle('hidden', !parts); $('gpxExportDays').classList.toggle('hidden', !days);
  $('moreExport').classList.toggle('hidden', !parts && !days);
  if (!r) { $('gmOut').innerHTML = '<p class="hint">Brak trasy.</p>'; return; }
  const links = splitToLinks(r.pts, state.settings.gmSegKm, Math.min(9, state.settings.gmPerSeg));
  $('gmOut').innerHTML = (r.offroad ? '<div class="alert bad">Trasa ma odcinki terenowe — Google Maps nie poprowadzi po szutrach i drogach leśnych. Do terenu użyj GPX i OsmAnd.</div>' : '') +
    '<ul class="list">' + links.map((l, i) => `<li><span class="swatch" style="background:var(--tarmac)"></span><span class="grow">Odcinek ${i + 1}<div class="sub">km ${l.fromKm.toFixed(0)}–${l.toKm.toFixed(0)}</div></span>
      <a class="btnlink" href="${l.url}" target="_blank" rel="noopener">${ic('map')}Otwórz</a></li>`).join('') + '</ul>' +
    '<p class="hint">Google układa drogę między punktami po swojemu — przed jazdą porównaj z mapą tutaj.</p>';
}
// Nazwa pliku: trasa + wariant + data i godzina. Przy tej samej nazwie OsmAnd
// mógł pokazywać wcześniej zaimportowany plik zamiast nowego.
function exportLabel(r, suffix = '') {
  const d = new Date(), pad = n => String(n).padStart(2, '0');
  const stamp = `${pad(d.getDate())}.${pad(d.getMonth() + 1)} ${pad(d.getHours())}${pad(d.getMinutes())}`;
  return `${suffix ? suffix + ' - ' : ''}${r.name}${r.source && r.source !== 'GPX' && !r.name.toLowerCase().includes(r.source.toLowerCase()) ? ' - ' + r.source : ''} ${stamp}`;
}
const fileName = label => (label.replace(/→/g, '-').replace(/[^\p{L}\p{N} _.-]/gu, '').replace(/\s+/g, ' ').trim() || 'trasa') + '.gpx';
async function shareFiles(files, title) {
  // Na iPhonie "Udostępnij" pozwala wysłać pliki prosto do OsmAnd; gdzie się nie da — pobieramy.
  if (navigator.canShare && navigator.canShare({ files })) {
    try { await navigator.share({ files, title }); return true; }
    catch (e) { if (e.name === 'AbortError') return false; } // użytkownik zamknął okno udostępniania
  }
  for (const f of files) {
    const a = document.createElement('a'); a.href = URL.createObjectURL(f); a.download = f.name; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    await new Promise(r => setTimeout(r, 400));
  }
  return true;
}
const gpxFile = (label, pts, wpts = []) => new File([writeGpx(label, pts, wpts)], fileName(label), { type: 'application/gpx+xml' });
// Punkty w pliku GPX: stacje, miejsca z gwiazdką, noclegi i końce dni bez noclegu.
const extraWpts = r => [...state.fuel.map(s => ({ lat: s.lat, lon: s.lon, name: 'Stacja: ' + s.name })), ...r.marks,
  ...schedule(r).ends.slice(0, -1).map((e, i) => { const b = state.trip.lodging[i], p = b ? [b.lat, b.lon] : G.pointAt(r.pts, r.cum, e); return { lat: p[0], lon: p[1], name: b ? `Nocleg ${i + 1}: ${b.name}` : `Koniec dnia ${i + 1}` }; })];
const near = (pts, w) => G.nearestOnLine(G.simplify(pts, 30), [w.lat, w.lon]).d < 10000;

$('gpxExport').onclick = () => busy($('gpxExport'), async () => {
  const r = needRoute(), label = exportLabel(r);
  await shareFiles([gpxFile(label, r.pts, extraWpts(r))], r.name);
});
// W częściach: dojazd (asfalt przed pierwszym terenem), środek (teren + zjazdy), powrót (asfalt po terenie).
// Uwaga: część ze „Zjazdem” (np. na stację) nadal ma krótki odcinek przejeżdżany tam i z powrotem.
$('gpxExportDays').onclick = () => busy($('gpxExportDays'), async () => {
  const r = needRoute(), { ends } = schedule(r), w = extraWpts(r);
  await shareFiles(ends.map((e, i) => { const pts = G.cut(r.pts, r.cum, i ? ends[i - 1] : 0, e); return gpxFile(exportLabel(r, `dzień ${i + 1}`), pts, w.filter(x => near(pts, x))); }), r.name);
});
$('gpxExportParts').onclick = () => busy($('gpxExportParts'), async () => {
  const r = needRoute(), segs = r.segments;
  const firstT = segs.findIndex(s => s.type === 'track');
  const lastT = segs.length - 1 - [...segs].reverse().findIndex(s => s.type === 'track');
  let groups;
  if (firstT < 0) groups = segs.map((s, i) => ({ name: `${i + 1} ${s.name || 'odcinek'}`, segs: [s] }));
  else groups = [
    { name: '1 dojazd', segs: segs.slice(0, firstT) },
    { name: '2 teren', segs: segs.slice(firstT, lastT + 1) },
    { name: '3 powrót', segs: segs.slice(lastT + 1) },
  ].filter(g => g.segs.length);
  const files = groups.map(g => gpxFile(exportLabel(r, g.name), G.composeSegments(g.segs).pts, g.name.includes('teren') ? extraWpts(r) : []));
  await shareFiles(files, r.name);
  toast(`Wysłano ${files.length} pliki. W OsmAnd jedź po kolei: ${groups.map(g => g.name.slice(2)).join(', ')}.`, 5000);
});
// ---------------- AI ----------------
const AI_SYSTEM = `Jesteś asystentem planowania wycieczek motocyklowych w Polsce i Europie.
Motocykl: Triumph Tiger Explorer XCx (2017), 1215 cm³, zbiornik 20 l, opony 70/30 (szosa/teren).
Kierowca uczy się jazdy w lekkim i średnim terenie. Odpowiadasz po polsku, konkretnie.
Nigdy nie twierdzisz, że droga leśna lub gruntowa jest legalna do jazdy — przypominasz, by sprawdzić oznakowanie i zasady Lasów Państwowych.`;

$('aiPlan').onclick = () => busy($('aiPlan'), async () => {
  const want = $('aiPrompt').value.trim(); if (!want) throw new Error('Opisz, jaką trasę chcesz.');
  const s = state.settings;
  const prompt = `Zaplanuj trasę motocyklową: ${want}
Zwróć WYŁĄCZNIE obiekt JSON (bez komentarza, bez \`\`\`) w formacie:
{"nazwa":"krótka nazwa","punkty":[{"nazwa":"Miejscowość, gmina, Polska","lat":51.0,"lon":22.0}],"tryb":"very" (najpierw zakręty), "scenic" (najpierw widoki) lub "fast","uwagi":"2–4 zdania: co warto zobaczyć, na co uważać"}
Daj 4–12 punktów w kolejności jazdy (pierwszy = start, ostatni = meta; przy pętli powtórz start). Wybieraj punkty leżące na drogach publicznych, które wymuszą przejazd ładnymi, krętymi drogami.`;
  const txt = await S.askClaude({ apiKey: s.apiKey, model: s.model, system: AI_SYSTEM, prompt, maxTokens: 1500 });
  const json = JSON.parse(txt.slice(txt.indexOf('{'), txt.lastIndexOf('}') + 1));
  $('aiOut').textContent = `${json.nazwa}\n\n${json.uwagi || ''}\n\nSprawdzam punkty na mapie…`;
  // AI potrafi pomylić współrzędne — weryfikujemy każdy punkt w Nominatim.
  const wps = [];
  for (const p of json.punkty) {
    let use = { lat: p.lat, lon: p.lon, name: p.nazwa };
    try {
      const g = (await S.geocode(p.nazwa))[0];
      if (g && (!isFinite(p.lat) || G.dist([g.lat, g.lon], [p.lat, p.lon]) < 30000)) use = { lat: g.lat, lon: g.lon, name: p.nazwa };
    } catch { }
    if (isFinite(use.lat) && isFinite(use.lon)) wps.push(use);
  }
  setPlanType('route'); state.waypoints = wps; renderWaypoints();
  setMode(json.tryb === 'fast' ? 'fast' : json.tryb === 'scenic' ? 'scenic' : 'very');
  $('aiOut').textContent = `${json.nazwa}\n\n${json.uwagi || ''}\n\nPunkty wstawione do zakładki Planer — wyznaczam trasę.`;
  document.querySelector('#tabs [data-tab=plan]').click();
  $('routeBtn').click();
});

$('aiReview').onclick = () => busy($('aiReview'), async () => {
  const r = needRoute(), s = state.settings;
  const summary = {
    nazwa: r.name, dlugosc_km: +(r.lengthM / 1000).toFixed(0), kretosc_st_na_km: +r.curv.toFixed(0),
    podjazdy_m: Math.round(r.asc), teren_km: +(r.bounds.filter(b => b.type === 'track').reduce((a, b) => a + b.to - b.from, 0) / 1000).toFixed(0), srednia_predkosc_kmh: Math.round(avgSpeed(r)), start: $('depart').value,
    zasieg_km: +rangeKm().toFixed(0),
    pogoda: state.weather.filter(w => w.ok).map(w => ({ km: +(w.m / 1000).toFixed(0), godz: fmtTime(w.t, true), temp: Math.round(w.temp), opad_mm: w.rain, szansa_opadu: w.prob, porywy: Math.round(w.gust), opis: S.wmo(w.code)[1] })),
    stacje_km: state.fuel.map(f => +f.km.toFixed(0)),
    nawierzchnia_km: r.surface ? Object.fromEntries(Object.entries(r.surface.totals).map(([k, v]) => [k, +(v / 1000).toFixed(1)])) : 'nie sprawdzono', dni: state.trip.days,
    pogoda_sprawdzona: state.weather.length > 0, stacje_sprawdzone: state.fuel.length > 0
  };
  const q = $('aiPrompt').value.trim();
  const prompt = `Oceń tę trasę i plan przejazdu. Dane (JSON): ${JSON.stringify(summary)}
${q ? 'Pytanie kierowcy: ' + q : ''}
Odpowiedz w punktach: 1) największe ryzyka (pogoda, paliwo, czas, zmrok), 2) konkretne zmiany, 3) czy plan jest realny. Max 200 słów. Jeśli pogoda lub stacje nie były sprawdzone, powiedz to.`;
  $('aiOut').textContent = await S.askClaude({ apiKey: s.apiKey, model: s.model, system: AI_SYSTEM, prompt, maxTokens: 900 });
});

// ---------------- USTAWIENIA ----------------
const SETTING_KEYS = ['theme', 'maxDetour', 'variants', 'speedRoad', 'speedOff', 'tank', 'consumption', 'reserve', 'fuelRadius', 'placeRadius', 'weatherStepKm', 'gmSegKm', 'gmPerSeg', 'apiKey', 'model'];
function renderSettings() {
  SETTING_KEYS.forEach(k => $('s-' + k).value = state.settings[k]);
  $('rangeInfo').innerHTML = `Zasięg do rezerwy: <b>${rangeKm().toFixed(0)} km</b> (zbiornik ${state.settings.tank} l, rezerwa ${state.settings.reserve} l, spalanie ${state.settings.consumption} l/100 km).`;
}
$('saveSettings').onclick = () => {
  SETTING_KEYS.forEach(k => {
    const el = $('s-' + k);
    state.settings[k] = el.type === 'number' ? (parseFloat(el.value) || state.settings[k]) : el.value.trim();
  });
  state.settings.gmPerSeg = Math.max(1, Math.min(9, Math.round(state.settings.gmPerSeg)));
  saveSettings(state.settings); state.wxCache = null; renderSettings(); renderSummary(); renderWaypoints(); renderWhen(); applyTheme(); toast('Zapisano ustawienia.');
};
$('ver').textContent = VERSION;

// ---------------- START ----------------
applyTheme(); setMode(state.settings.prefer);
renderWaypoints();
const reloadLayers = () => listLayers().then(l => { state.layers = l || []; drawLayers(); }).catch(err => console.warn('warstwy:', err));
reloadLayers();
library = initLibrary({ $, esc, ic, busy, toast, state, shareFiles, applyTheme, reloadLayers, planOf,
  openRoute(r) {
    if (r.plan?.length > 1) { state.waypoints = r.plan.map(w => ({ ...w })); state.legs.clear(); setPlanType('stages'); } // trasa z etapów: wraca cały plan
    else if (state.planType === 'stages') setPlanType('route');
    layers.candidates.clearLayers(); state.candidates = []; $('candidates').innerHTML = '';
    if (r.depart && new Date(r.depart) > new Date()) $('depart').value = $('depart2').value = r.depart; // miniony termin pomijamy
    setRoute({ ...r, trip: r.trip || undefined, fromPlan: !!r.plan }); setSheet('min');
  } });
wideQuery.addEventListener?.('change', () => { updateControlsOffset(); map.invalidateSize(); });
renderWhen(); renderPlaces(); renderWiki(); library.fromHash();
if ('serviceWorker' in navigator && location.protocol === 'https:') {
  navigator.serviceWorker.register('sw.js').catch(err => console.warn('SW:', err));
}
const nav = initNav({ $, esc, toast, state, save: () => saveSettings(state.settings),
  dayCuts: r => state.trip.days > 1 ? [0, ...schedule(r).ends] : [0, r.lengthM] });
window.__tekmoto = { state, map, G, nav }; // do testów i podglądu w konsoli
