// app.js — "mózg" aplikacji: łączy mapę, przyciski i usługi.
// Ogólny schemat działania:
//   1. Użytkownik coś robi (dotyka mapy, klika przycisk) → "zdarzenie" (event).
//   2. Funkcja obsługi zdarzenia zmienia STAN (obiekt `state` poniżej).
//   3. Po zmianie stanu wołamy funkcję draw…/render…, która odświeża mapę i listy.
// Dzięki temu jest jedno źródło prawdy (state), a ekran zawsze z niego wynika.

import * as G from './geo.js';
import { planStops } from './geo.js';
import { parseGpx, joinTracks, writeGpx } from './gpx.js';
import { splitToLinks } from './gmaps.js';
import * as S from './services.js';
import { loadSettings, saveSettings, saveRoute, listRoutes, deleteRoute, saveLayer, deleteLayer, listLayers } from './store.js';

const VERSION = '0.4.2';
const $ = id => document.getElementById(id);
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
};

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
const layerCtl = L.control.layers({ 'OpenStreetMap': osm, 'Topograficzna': topo }, null, { position: 'topright' }).addTo(map);
L.control.zoom({ position: 'topright' }).addTo(map);

const layers = {
  candidates: L.layerGroup().addTo(map),
  route: L.layerGroup().addTo(map),
  wps: L.layerGroup().addTo(map),
  weather: L.layerGroup().addTo(map),
  fuel: L.layerGroup().addTo(map),
  me: L.layerGroup().addTo(map),
};

// ---------------- POMOCNIKI UI ----------------
let toastT;
function toast(msg, ms = 2600) {
  const t = $('toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('show'), ms);
}
async function busy(btn, fn) {
  const label = btn.textContent; btn.disabled = true; btn.textContent = '⏳ ' + label;
  try { return await fn(); }
  catch (e) { console.error(e); toast('❌ ' + e.message, 5000); }
  finally { btn.disabled = false; btn.textContent = label; }
}
function setSheet(size) { $('sheet').className = size; }
$('grip').onclick = () => {
  const c = $('sheet').className;
  setSheet(c === 'min' ? 'half' : c === 'half' ? 'full' : 'min');
};
document.querySelectorAll('#tabs button').forEach(b => b.onclick = () => {
  document.querySelectorAll('#tabs button').forEach(x => x.classList.toggle('active', x === b));
  document.querySelectorAll('.tab').forEach(t => t.classList.toggle('active', t.id === 'tab-' + b.dataset.tab));
  if ($('sheet').className === 'min') setSheet('half');
  if (b.dataset.tab === 'export') renderExport();
  if (b.dataset.tab === 'settings') renderSettings();
});
const needRoute = () => { if (!state.route) throw new Error('Najpierw wyznacz trasę albo wczytaj GPX.'); return state.route; };

// ---------------- PLANOWANIE: punkty ----------------
function pinIcon(n) { return L.divIcon({ className: '', html: `<div class="pin">${n}</div>`, iconSize: [28, 28], iconAnchor: [14, 14] }); }

function renderWaypoints() {
  layers.wps.clearLayers();
  state.waypoints.forEach((w, i) => {
    const m = L.marker([w.lat, w.lon], { icon: pinIcon(i + 1), draggable: true }).addTo(layers.wps);
    m.on('dragend', () => { const p = m.getLatLng(); w.lat = p.lat; w.lon = p.lng; w.name = `punkt ${p.lat.toFixed(4)}, ${p.lng.toFixed(4)}`; renderWaypoints(); });
  });
  $('wpList').innerHTML = state.waypoints.map((w, i) => `
    <li><span class="grow">${esc(w.name)}</span>
      <button data-up="${i}" aria-label="w górę">↑</button>
      <button data-del="${i}" aria-label="usuń">✕</button></li>`).join('') ||
    '<li class="sub">Dodaj min. 2 punkty: wyszukaj miejsce albo dotknij mapy.</li>';
}
$('wpList').onclick = e => {
  const up = e.target.dataset.up, del = e.target.dataset.del;
  if (up != null && +up > 0) { const a = state.waypoints; [a[up - 1], a[up]] = [a[up], a[up - 1]]; }
  if (del != null) state.waypoints.splice(+del, 1);
  renderWaypoints();
};
function addWaypoint(lat, lon, name) {
  state.waypoints.push({ lat, lon, name: name || `punkt ${lat.toFixed(4)}, ${lon.toFixed(4)}` });
  renderWaypoints();
}

map.on('click', e => {
  if (state.pick) { handlePick(e.latlng); return; } // tryb wskazywania punktów (edytor)
  // Dotknięcie mapy: w zakładce Plan dodaje punkt; gdy jest trasa — pokazuje kilometr.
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
  $('searchResults').innerHTML = res.map((r, i) => `<li><span class="grow">${esc(r.name)}</span><button data-i="${i}">＋</button></li>`).join('') || '<li class="sub">Nic nie znaleziono.</li>';
  $('searchResults').onclick = e => {
    const r = res[e.target.dataset.i]; if (!r) return;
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
  L.circleMarker(state.me, { radius: 8, color: '#fff', weight: 2, fillColor: '#4aa3ff', fillOpacity: 1, interactive: false }).addTo(layers.me);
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
    b.title = 'Pokaż moją pozycję'; b.textContent = '📍';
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
  state.waypoints = []; state.candidates = []; renderWaypoints();
  layers.candidates.clearLayers(); $('candidates').innerHTML = '';
};

// ---------------- WYZNACZANIE TRASY ----------------
// Pobieramy kilka wariantów i liczymy dla każdego "krętość" (stopnie skrętu na km).
async function getCandidates(wps, mode, progress) {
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

  if (mode === 'very') {
    // "Bardzo kręta": dokładamy punkty z boku trasy (objazdy) i sprawdzamy wiele wariantów.
    // Każdy wariant to jedno zapytanie do OSRM (limit 1/s), więc trwa to kilkanaście sekund.
    const n = state.settings.variants, seed = Date.now() % 100000;
    let exclude = 'motorway', fails = 0;
    for (let v = 0; v < n; v++) {
      progress?.(`wariant ${v + 1}/${n}`);
      const via = G.detourVariant(pts, G.rng(seed + v), 0.12 + 0.06 * (v % 3));
      try {
        let r;
        try { r = (await S.osrmRoute(via, { exclude }))[0]; }
        catch (e) { if (!exclude) throw e; exclude = null; r = (await S.osrmRoute(via))[0]; } // serwer nie zna "exclude"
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
  }
  // Usuwamy duplikaty (różne serwery potrafią zwrócić tę samą drogę).
  return list.filter((c, i) => !list.slice(0, i).some(o =>
    Math.abs(o.distance - c.distance) < c.distance * 0.005 && Math.abs(o.curv - c.curv) < 1));
}

$('routeBtn').onclick = () => busy($('routeBtn'), async () => {
  if (state.waypoints.length < 2) throw new Error('Potrzebne są co najmniej 2 punkty.');
  const mode = $('mode').value;
  const btn = $('routeBtn');
  const list = await getCandidates(state.waypoints, mode, msg => btn.textContent = '⏳ ' + msg);
  const shortest = Math.min(...list.map(c => c.distance));
  const maxRatio = state.settings.maxDetour;
  list.forEach(c => {
    c.ratio = c.distance / shortest;
    c.tooLong = mode !== 'fast' && c.ratio > maxRatio;
    c.deadEnd = c.overlap > 0.04; // >4% trasy jazdy tam i z powrotem
    c.bad = c.tooLong || c.deadEnd;
  });
  if (mode === 'fast') list.sort((a, b) => a.duration - b.duration);
  else list.sort((a, b) => (a.bad - b.bad) || (b.curv - a.curv));
  state.candidates = list;
  selectCandidate(0);
});

function selectCandidate(i) {
  const c = state.candidates[i];
  layers.candidates.clearLayers();
  state.candidates.forEach((o, k) => {
    if (k !== i) L.polyline(o.pts, { color: '#8a93a0', weight: 4, opacity: .6, dashArray: '6 8', bubblingMouseEvents: false })
      .on('click', () => selectCandidate(k)).addTo(layers.candidates);
  });
  $('candidates').innerHTML = state.candidates.map((o, k) => `
    <li class="${k === i ? 'sel' : ''}" data-k="${k}"><span class="grow">${esc(o.source)}
      <div class="sub">${G.km(o.distance)} km${o.ratio > 1.02 ? ` (+${Math.round((o.ratio - 1) * 100)}%)` : ''} · zakręty ${o.curv.toFixed(0)}°/km${o.tooLong ? ' · <span class="badge b-warn">za długa</span>' : ''}${o.deadEnd ? ' · <span class="badge b-warn">nawroty</span>' : ''}</div></span>
      <button data-k="${k}">${k === i ? '✓' : 'Wybierz'}</button></li>`).join('');
  $('candidates').onclick = e => { const k = e.target.closest('[data-k]')?.dataset.k; if (k != null) selectCandidate(+k); };
  setRoute({
    name: routeName(state.waypoints),
    pts: c.pts, offroad: false, source: c.source
  }, false);
  toast(`Wybrano: ${c.source}, ${G.km(c.distance)} km`);
}

function routeName(wps) {
  const n = wps.map(w => w.name.split(',')[0].replace(' (powrót)', ''));
  return (n.length <= 4 ? n : [n[0], '…', n[n.length - 1]]).join(' → ');
}
// Dopasowanie widoku mapy z uwzględnieniem panelu, który zasłania dół ekranu.
function fitRoute(pts, maxZoom = 15) {
  const sheetH = $('sheet').getBoundingClientRect().height;
  map.fitBounds(G.bounds(pts), { paddingTopLeft: [20, 90], paddingBottomRight: [20, sheetH + 20], maxZoom });
}

// ---------------- AKTYWNA TRASA ----------------
// Trasa zawsze składa się z odcinków (route.segments): 'track' = teren (żółty), 'road' = asfalt.
function setRoute(route, fit = true) {
  if (!route.segments) route.segments = [{ type: route.offroad ? 'track' : 'road', name: route.name, pts: route.pts }];
  route.segments = route.segments
    .map(sg => ({ ...sg, pts: sg.pts.filter(p => isFinite(p[0]) && isFinite(p[1])) }))
    .filter(sg => sg.pts.length > 1);
  if (!route.segments.length) throw new Error('Trasa jest pusta.');
  const c = G.composeSegments(route.segments);
  route.pts = c.pts; route.bounds = c.bounds;
  route.offroad = route.segments.some(sg => sg.type === 'track');
  route.cum = G.cumulative(route.pts);
  route.lengthM = route.cum[route.cum.length - 1];
  route.curv = G.bendiness(route.pts);
  route.asc = G.ascent(route.pts);
  if (fit !== null) { state.fuelRaw = null; state.history = []; } // nowa trasa (nie edycja): stare stacje i historia nieaktualne
  state.route = route; state.weather = []; state.fuel = [];
  layers.weather.clearLayers(); layers.fuel.clearLayers();
  $('weatherOut').innerHTML = ''; $('fuelOut').innerHTML = ''; $('editInfo').innerHTML = '';
  drawRoute();
  if (fit !== null) fitRoute(route.pts, fit ? 15 : 13);
  renderSummary(); renderEditor();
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
  $('sumStats').textContent = `${G.km(r.lengthM)} km · ~${G.hhmm(timeTo(r, r.lengthM))} · zakręty ${r.curv.toFixed(0)}°/km` +
    (r.asc ? ` · ↗ ${Math.round(r.asc)} m` : '') + (offKm ? ` · teren ${offKm.toFixed(0)} km` : '');
}
function drawRoute() {
  layers.route.clearLayers();
  const r = state.route;
  L.polyline(r.pts, { color: '#000', weight: 8, opacity: .5 }).addTo(layers.route);
  for (const sg of r.segments) L.polyline(sg.pts, { color: sg.type === 'track' ? '#ffcc33' : '#ff8a1f', weight: 5 }).addTo(layers.route);
  // znaczniki co 50 km
  for (let m = 50000; m < r.lengthM; m += 50000) {
    L.marker(G.pointAt(r.pts, r.cum, m), { icon: L.divIcon({ className: '', html: `<span class="km-label">${m / 1000} km</span>`, iconSize: null }), interactive: false }).addTo(layers.route);
  }
}

// ---------------- EDYTOR TRASY ----------------
// Każda zmiana tworzy NOWĄ listę odcinków; poprzednią odkładamy na stos (history) — stąd „Cofnij”.
function editRoute(segments, label) {
  const r = state.route;
  state.history.push({ name: r.name, segments: r.segments, source: r.source });
  if (state.history.length > 30) state.history.shift();
  setRoute({ name: r.name, segments, source: r.source }, null);
  if (state.fuelRaw) renderFuel(); // stacje zostają na mapie po zmianie trasy
  toast('✓ ' + label + ' (↶ Cofnij, jeśli źle)', 3000);
}
$('undoBtn').onclick = () => {
  const prev = state.history.pop();
  if (!prev) return toast('Nie ma czego cofnąć.');
  setRoute(prev, null); if (state.fuelRaw) renderFuel(); toast('Cofnięto.');
};

function renderEditor() {
  const r = state.route;
  $('editBox').classList.toggle('hidden', !r);
  if (!r) return;
  $('segList').innerHTML = r.bounds.map((b, i) => `<li><span class="ico">${b.type === 'track' ? '🟡' : '🛣️'}</span>
    <span class="grow">${esc(b.name || (b.type === 'track' ? 'teren' : 'asfalt'))}<div class="sub">km ${(b.from / 1000).toFixed(1)}–${(b.to / 1000).toFixed(1)} · ${((b.to - b.from) / 1000).toFixed(1)} km · ${b.type === 'track' ? 'teren' : 'asfalt'}</div></span>
    ${r.bounds.length > 1 ? `<button data-segdel="${i}" aria-label="usuń odcinek">✕</button>` : ''}</li>`).join('');
  $('undoBtn').disabled = !state.history.length;
}
$('segList').onclick = e => {
  const i = e.target.dataset.segdel; if (i == null) return;
  const segs = state.route.segments.filter((_, k) => k != i);
  editRoute(segs, 'usunięto odcinek');
};

// Najlepsza trasa asfaltowa między punktami, wg stylu z listy „Asfalt: szybko / kręto”.
async function roadBetween(points) {
  const style = $('roadStyle').value;
  const wps = points.map(p => ({ lat: p[0], lon: p[1], name: '' }));
  const list = await getCandidates(wps, style === 'curvy' ? 'curvy' : 'fast');
  const shortest = Math.min(...list.map(c => c.distance));
  const ok = list.filter(c => c.distance <= shortest * state.settings.maxDetour && c.overlap <= 0.04);
  const pool = ok.length ? ok : list;
  pool.sort(style === 'curvy' ? (a, b) => b.curv - a.curv : (a, b) => a.duration - b.duration);
  return pool[0].pts;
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
    const pts = await roadBetween([start, r.pts[0]]);
    editRoute([{ type: 'road', name: 'Dojazd asfaltem', pts }, ...r.segments], 'dodano dojazd');
  };
  if (from) return go(from);
  toast('Brak lokalizacji — wskaż start na mapie.', 3000);
  startPick(1, () => 'Stuknij miejsce startu dojazdu', async ([a]) => go(a.p));
});
$('addReturn').onclick = () => busy($('addReturn'), async () => {
  const r = needRoute();
  const pts = await roadBetween([r.pts[r.pts.length - 1], r.pts[0]]);
  editRoute([...r.segments, { type: 'road', name: 'Powrót asfaltem', pts }], 'dodano powrót do startu');
});
// Zjazd z trasy do punktu i z powrotem w to samo miejsce trasy.
async function insertDetour(target, name) {
  const r = needRoute();
  const n = G.nearestOnLine(r.pts, target);
  const m = r.cum[n.i] + n.along, at = G.pointAt(r.pts, r.cum, m);
  const there = await roadBetween([at, target]);
  const back = await roadBetween([target, at]);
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
  editRoute([...before, { type: 'road', name: 'Objazd asfaltem', pts: road }, ...after], `ominięto km ${(x / 1000).toFixed(1)}–${(y / 1000).toFixed(1)}`);
}, true); };

$('editWeather').onclick = () => busy($('editWeather'), async () => {
  const w = await runWeather();
  $('editInfo').innerHTML = w.alerts + '<details><summary>Tabela pogody</summary>' + w.table + '</details>';
});
$('editFuel').onclick = () => busy($('editFuel'), async () => {
  const f = await runFuel();
  $('editInfo').innerHTML = f.summary + `<p class="hint">${f.count} stacji na mapie (⛽). Stuknij stację → „Dodaj zjazd”. Pełna lista w zakładce Paliwo.</p>`;
});
$('editExport').onclick = () => $('gpxExport').click();

// Przycisk „Dodaj zjazd” w okienku stacji i w tabeli (zakładka Paliwo).
document.addEventListener('click', e => {
  const i = e.target.dataset?.st; if (i == null) return;
  const s = state.fuel[+i]; if (!s) return;
  map.closePopup();
  busy(e.target, () => insertDetour([s.lat, s.lon], `⛽ Zjazd: ${s.name}`));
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
const KIND_COLOR = { TET: '#ffd21f', RATS: '#3ccf7a', inne: '#b48cff' };
const overlay = {}; // kind -> L.layerGroup (pozycje w przełączniku warstw)

function kindGroup(kind) {
  if (!overlay[kind]) {
    overlay[kind] = L.layerGroup().addTo(map);
    layerCtl.addOverlay(overlay[kind], `<span style="color:${KIND_COLOR[kind]}">■</span> ${kind}`);
  }
  return overlay[kind];
}

function drawLayers() {
  Object.values(overlay).forEach(g => g.clearLayers());
  for (const L1 of state.layers) {
    const g = kindGroup(L1.kind);
    L1.tracks.forEach((t, ti) => {
      L.polyline(t.pts, { color: KIND_COLOR[L1.kind], weight: 4, opacity: .85, bubblingMouseEvents: false })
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
  const z = e.target.dataset.zoom, d = e.target.dataset.rml;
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
      <button data-pa="from">▶ Jedź stąd do końca (${(total - kmHere).toFixed(0)} km)</button>
      <button data-pa="rev">◀ Jedź stąd do początku (${kmHere.toFixed(0)} km)</button>
      <button data-pa="all">⟷ Cały ślad</button>
      <button data-pa="go">🧭 Wyznacz dojazd tutaj</button>
    </div>`).openOn(map);
}
// Popup Leaflet zatrzymuje kliknięcia, więc nasłuchujemy w fazie "capture" na całym dokumencie.
document.addEventListener('click', async e => {
  const act = e.target.dataset?.pa; if (!act || !popupCtx) return;
  const { layer, ti, kmHere, point } = popupCtx;
  const t = layer.tracks[ti], total = G.length(t.pts) / 1000;
  map.closePopup();
  if (act === 'go') {
    // dojazd: z mojej pozycji (albo z pierwszego punktu na liście) do miejsca na śladzie
    let start = null;
    try { const me = await locate(); start = { lat: me[0], lon: me[1], name: '📍 moja lokalizacja' }; } catch { }
    state.waypoints = [start || state.waypoints[0], { lat: point[0], lon: point[1], name: `${layer.kind}: ${t.name} km ${kmHere.toFixed(0)}` }].filter(Boolean);
    renderWaypoints();
    document.querySelector('#tabs [data-tab=plan]').click();
    $('mode').value = 'fast';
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
$('depart').onchange = () => $('depart2').value = $('depart').value;
$('depart2').onchange = () => $('depart').value = $('depart2').value;

async function runWeather() {
  const r = needRoute();
  const t0 = new Date($('depart').value).getTime() / 1000;
  if (!t0) throw new Error('Ustaw godzinę startu.');
  const samples = G.sampleEvery(r.pts, state.settings.weatherStepKm * 1000)
    .map(o => ({ ...o, t: t0 + timeTo(r, o.m) }));
  const wx = await S.weatherAlong(samples);
  state.weather = wx;
  layers.weather.clearLayers();
  wx.forEach(w => {
    const [ic, desc] = S.wmo(w.code);
    L.marker(w.p, { icon: L.divIcon({ className: '', html: `<span class="wx-pin">${ic}</span>`, iconSize: [24, 24] }) })
      .bindPopup(`km ${(w.m / 1000).toFixed(0)}, ${fmtTime(w.t)}<br>${desc}, ${Math.round(w.temp)}°C<br>opady ${w.rain} mm (${w.prob ?? '–'}%)<br>wiatr ${Math.round(w.wind)}, porywy ${Math.round(w.gust)} km/h`)
      .addTo(layers.weather);
  });
  const missing = wx.filter(w => !w.ok).length;
  const rainy = wx.filter(w => w.ok && (w.rain >= 0.5 || w.prob >= 60));
  const gusty = wx.filter(w => w.ok && w.gust >= 55);
  const cold = wx.filter(w => w.ok && w.temp <= 5);
  const alerts = [];
  if (missing) alerts.push(`<div class="alert warn">${missing} z ${wx.length} punktów poza zasięgiem prognozy (max 16 dni).</div>`);
  if (rainy.length) alerts.push(`<div class="alert bad">🌧️ Opady na ${rainy.length} odcinkach, od km ${(rainy[0].m / 1000).toFixed(0)}.</div>`);
  if (gusty.length) alerts.push(`<div class="alert bad">💨 Porywy ≥ 55 km/h na ${gusty.length} odcinkach.</div>`);
  if (cold.length) alerts.push(`<div class="alert warn">🥶 Temperatura ≤ 5°C — ryzyko śliskiej nawierzchni.</div>`);
  if (!alerts.length) alerts.push('<div class="alert ok">Bez opadów i silnego wiatru na całej trasie 👍</div>');
  const table = `<table><tr><th>km</th><th>godz.</th><th></th><th>°C</th><th>opad</th><th>porywy</th></tr>` +
    wx.map(w => `<tr><td>${(w.m / 1000).toFixed(0)}</td><td>${fmtTime(w.t, true)}</td><td class="wx-icon">${S.wmo(w.code)[0]}</td>
      <td>${w.ok ? Math.round(w.temp) : '–'}</td><td>${w.ok ? `${w.rain} mm<div class="sub">${w.prob ?? '–'}%</div>` : '–'}</td><td>${w.ok ? Math.round(w.gust) : '–'}</td></tr>`).join('') + '</table>';
  $('weatherOut').innerHTML = alerts.join('') + table;
  return { alerts: alerts.join(''), table };
}
$('weatherBtn').onclick = () => busy($('weatherBtn'), runWeather);

function fmtTime(t, short) {
  const d = new Date(t * 1000);
  return short ? d.toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit' })
    : d.toLocaleString('pl-PL', { weekday: 'short', hour: '2-digit', minute: '2-digit' });
}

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
  st.forEach((s, i) => L.marker([s.lat, s.lon], { icon: L.divIcon({ className: '', html: '<span class="fuel-pin">⛽</span>', iconSize: [20, 20] }) })
    .bindPopup(`${esc(s.name)}<br>km ${s.km.toFixed(0)} · ${(s.off / 1000).toFixed(1)} km od trasy${s.hours ? '<br>' + esc(s.hours) : ''}
      <div class="popbtns"><button data-st="${i}">➕ Dodaj zjazd na tę stację</button></div>`).addTo(layers.fuel));
  const summary = `<div class="alert ${gaps.length ? 'bad' : 'ok'}">Zasięg z ustawień: <b>${range.toFixed(0)} km</b>. ` +
    (gaps.length ? `⚠️ Brak stacji na odcinkach: ${gaps.map(g => `km ${g.from.toFixed(0)}–${g.to.toFixed(0)}`).join(', ')}. Zabierz kanister albo zmień trasę.`
      : `Wystarczy ${stops.length ? `tankować na km: <b>${stops.map(k => k.toFixed(0)).join(', ')}</b>` : 'jeden bak'}.`) + '</div>';
  let html = summary + `<table><tr><th>km</th><th>stacja</th><th>od trasy</th><th></th></tr>` + st.map((s, i) =>
    `<tr${stops.some(k => Math.abs(k - s.km) < 0.01) ? ' style="background:rgba(255,138,31,.15)"' : ''}><td>${s.km.toFixed(0)}</td><td>${esc(s.name)}${s.hours ? `<div class="sub">${esc(s.hours)}</div>` : ''}</td><td>${(s.off / 1000).toFixed(1)} km</td><td><button data-st="${i}" title="dodaj zjazd">➕</button></td></tr>`).join('') + '</table>';
  if (!st.length) html += `<p class="hint">Brak stacji do ${state.settings.fuelRadius} m od trasy (serwer zwrócił ${stations.length} w okolicy). Zwiększ promień w Ustawieniach.</p>`;
  if (note) html = `<div class="alert warn">${esc(note)}</div>` + html;
  html += `<p class="hint">Źródło: ${esc(source)}. ➕ dodaje zjazd na stację i powrót na trasę.</p>`;
  $('fuelOut').innerHTML = html;
  return { summary, count: st.length };
}
$('fuelBtn').onclick = () => busy($('fuelBtn'), runFuel);

// ---------------- EKSPORT ----------------
function renderExport() {
  const r = state.route;
  $('exportWhat').innerHTML = r ? `Eksportujesz: <b>${esc(r.name)}</b>${r.source ? ` · ${esc(r.source)}` : ''} · ${G.km(r.lengthM)} km` : '';
  if (!r) { $('gmOut').innerHTML = '<p class="hint">Brak trasy.</p>'; renderSaved(); return; }
  const links = splitToLinks(r.pts, state.settings.gmSegKm, Math.min(9, state.settings.gmPerSeg));
  $('gmOut').innerHTML = (r.offroad ? '<div class="alert bad">To trasa terenowa — Google Maps nie poprowadzi po szutrach i drogach leśnych. Użyj GPX + OsmAnd.</div>' : '') +
    '<ul class="list">' + links.map((l, i) => `<li><span class="grow">Odcinek ${i + 1}<div class="sub">km ${l.fromKm.toFixed(0)}–${l.toKm.toFixed(0)}</div></span>
      <a href="${l.url}" target="_blank" rel="noopener"><button>Otwórz</button></a></li>`).join('') + '</ul>' +
    '<p class="hint">Google układa drogę między punktami po swojemu — przed jazdą porównaj z mapą tutaj.</p>';
  renderSaved();
}
$('gpxExport').onclick = () => busy($('gpxExport'), async () => {
  const r = needRoute();
  // Każdy eksport ma inną nazwę (wariant + data i godzina). Przy tej samej nazwie OsmAnd
  // mógł pokazywać wcześniej zaimportowany plik zamiast nowego.
  const d = new Date(), pad = n => String(n).padStart(2, '0');
  const stamp = `${pad(d.getDate())}.${pad(d.getMonth() + 1)} ${pad(d.getHours())}${pad(d.getMinutes())}`;
  const label = `${r.name}${r.source && r.source !== 'GPX' ? ' - ' + r.source : ''} ${stamp}`;
  const name = label.replace(/→/g, '-').replace(/[^\p{L}\p{N} _.-]/gu, '').replace(/\s+/g, ' ').trim() || 'trasa';
  const fuelW = state.fuel.map(s => ({ lat: s.lat, lon: s.lon, name: '⛽ ' + s.name }));
  const blob = new Blob([writeGpx(label, r.pts, fuelW)], { type: 'application/gpx+xml' });
  const file = new File([blob], name + '.gpx', { type: 'application/gpx+xml' });
  // Na iPhonie "Udostępnij" pozwala wysłać plik prosto do OsmAnd.
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file], title: r.name }); return; }
    catch (e) { if (e.name === 'AbortError') return; }
  }
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = file.name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
});
$('saveBtn').onclick = () => busy($('saveBtn'), async () => {
  const r = needRoute();
  await saveRoute({ id: Date.now(), name: r.name, pts: r.pts, segments: r.segments, offroad: r.offroad, source: r.source, saved: new Date().toISOString() });
  toast('Zapisano w telefonie.'); renderSaved();
});
async function renderSaved() {
  let list = [];
  try { list = await listRoutes(); } catch { }
  list.sort((a, b) => b.id - a.id);
  $('savedList').innerHTML = list.map(r => `<li><span class="grow">${esc(r.name)}<div class="sub">${G.km(G.length(r.pts))} km · ${new Date(r.saved).toLocaleDateString('pl-PL')}</div></span>
    <button data-load="${r.id}">Otwórz</button><button data-rm="${r.id}">✕</button></li>`).join('') || '<li class="sub">Brak zapisanych tras.</li>';
  $('savedList').onclick = async e => {
    const l = e.target.dataset.load, d = e.target.dataset.rm;
    if (l) { const r = list.find(x => x.id == l); layers.candidates.clearLayers(); state.history = []; setRoute({ ...r }); setSheet('min'); }
    if (d && confirm('Usunąć tę trasę z telefonu?')) { await deleteRoute(+d); renderSaved(); }
  };
}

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
{"nazwa":"krótka nazwa","punkty":[{"nazwa":"Miejscowość, gmina, Polska","lat":51.0,"lon":22.0}],"tryb":"curvy" lub "fast","uwagi":"2–4 zdania: co warto zobaczyć, na co uważać"}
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
  state.waypoints = wps; renderWaypoints();
  $('mode').value = json.tryb === 'fast' ? 'fast' : 'curvy';
  $('aiOut').textContent = `${json.nazwa}\n\n${json.uwagi || ''}\n\nPunkty wstawione do zakładki Plan — wyznaczam trasę.`;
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
    pogoda_sprawdzona: state.weather.length > 0, stacje_sprawdzone: state.fuel.length > 0
  };
  const q = $('aiPrompt').value.trim();
  const prompt = `Oceń tę trasę i plan przejazdu. Dane (JSON): ${JSON.stringify(summary)}
${q ? 'Pytanie kierowcy: ' + q : ''}
Odpowiedz w punktach: 1) największe ryzyka (pogoda, paliwo, czas, zmrok), 2) konkretne zmiany, 3) czy plan jest realny. Max 200 słów. Jeśli pogoda lub stacje nie były sprawdzone, powiedz to.`;
  $('aiOut').textContent = await S.askClaude({ apiKey: s.apiKey, model: s.model, system: AI_SYSTEM, prompt, maxTokens: 900 });
});

// ---------------- USTAWIENIA ----------------
const SETTING_KEYS = ['maxDetour', 'variants', 'speedRoad', 'speedOff', 'tank', 'consumption', 'reserve', 'fuelRadius', 'weatherStepKm', 'gmSegKm', 'gmPerSeg', 'apiKey', 'model'];
function renderSettings() {
  SETTING_KEYS.forEach(k => $('s-' + k).value = state.settings[k]);
  $('rangeInfo').textContent = `Zasięg do rezerwy: ${rangeKm().toFixed(0)} km.`;
}
$('saveSettings').onclick = () => {
  SETTING_KEYS.forEach(k => {
    const el = $('s-' + k);
    state.settings[k] = el.type === 'number' ? (parseFloat(el.value) || state.settings[k]) : el.value.trim();
  });
  state.settings.gmPerSeg = Math.max(1, Math.min(9, Math.round(state.settings.gmPerSeg)));
  saveSettings(state.settings); renderSettings(); renderSummary(); toast('Zapisano ustawienia.');
};
$('ver').textContent = VERSION;

// ---------------- START ----------------
renderWaypoints();
listLayers().then(l => { state.layers = l || []; drawLayers(); }).catch(err => console.warn('warstwy:', err));
if ('serviceWorker' in navigator && location.protocol === 'https:') {
  navigator.serviceWorker.register('sw.js').catch(err => console.warn('SW:', err));
}
window.__tekmoto = { state, map, G }; // do testów i podglądu w konsoli
