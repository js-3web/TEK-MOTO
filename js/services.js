// services.js — wszystkie zapytania do zewnętrznych usług (API).
// API = adres w internecie, któremu wysyłamy pytanie (najczęściej w adresie URL),
// a on odsyła odpowiedź w formacie JSON (tekst, który JavaScript zamienia na obiekty).
//
// Używane usługi (wszystkie darmowe do użytku niekomercyjnego):
//  - OSRM (router.project-osrm.org)  — wyznaczanie trasy; limit: 1 zapytanie/s
//  - BRouter (brouter.de)            — drugi silnik tras, daje inne warianty
//  - Nominatim (OpenStreetMap)       — wyszukiwanie miejscowości; limit: 1 zapytanie/s
//  - Open-Meteo                      — prognoza pogody; dane na licencji CC BY 4.0
//  - Overpass API + Nominatim         — stacje paliw z bazy OpenStreetMap
//  - Anthropic (Claude)              — asystent AI; potrzebny WŁASNY klucz API

import { sampleEvery, length } from './geo.js';
import { mainShare } from './scenery.js';

// ---------- pomocnik: kolejka, żeby nie przekraczać limitu 1 zapytanie/s ----------
const lastCall = {};
async function throttle(host, ms = 1100) {
  const now = Date.now();
  const wait = Math.max(0, (lastCall[host] || 0) + ms - now);
  lastCall[host] = now + wait;
  if (wait) await new Promise(r => setTimeout(r, wait));
}

// Publiczne serwery czasem gubią połączenie. Zwykłe pobranie danych ponawiamy raz po 1,5 s.
export async function getJson(url, opts = {}, timeoutMs = 30000) {
  try { return await getJsonOnce(url, opts, timeoutMs); }
  catch (e) { if (!e.network || opts.method === 'POST') throw e; await new Promise(r => setTimeout(r, 1500)); return getJsonOnce(url, opts, timeoutMs); }
}
async function getJsonOnce(url, opts, timeoutMs) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...opts, signal: ctrl.signal });
    if (!res.ok) {
      let msg = `${res.status}`;
      try { const j = await res.json(); msg += ' ' + (j.message || j.error?.message || j.reason || ''); } catch { }
      throw new Error(`Serwer odpowiedział błędem ${msg}`);
    }
    return await res.json();
  } catch (e) {
    const host = new URL(url).host;
    if (e.name === 'AbortError') throw new Error(`Serwer ${host} nie odpowiedział na czas.`);
    if (e instanceof TypeError) throw Object.assign(new Error(`Brak połączenia z serwerem ${host}. Sprawdź internet i spróbuj ponownie.`), { network: true });
    throw e;
  } finally { clearTimeout(t); }
}

// ---------- OSRM ----------
// Zwraca listę wariantów: [{pts:[[lat,lon],...], distance (m), duration (s), source}]
export async function osrmRoute(waypoints, { alternatives = false, exclude = null } = {}) {
  await throttle('osrm');
  const coords = waypoints.map(p => `${p[1].toFixed(6)},${p[0].toFixed(6)}`).join(';');
  const q = new URLSearchParams({ overview: 'full', geometries: 'geojson', alternatives: alternatives ? '3' : 'false', steps: 'true' }); // steps: opis z numerami dróg
  if (exclude) q.set('exclude', exclude);
  const j = await getJson(`https://router.project-osrm.org/route/v1/driving/${coords}?${q}`);
  if (j.code !== 'Ok') throw new Error('OSRM: ' + (j.message || j.code));
  return j.routes.map((r, i) => ({
    pts: r.geometry.coordinates.map(c => [c[1], c[0]]),
    distance: r.distance, duration: r.duration, v: r.distance / r.duration * 3.6 || null, // v: średnia prędkość wg mapy dróg
    roads: mainShare(r.legs), // udział dróg krajowych i wojewódzkich
    legs: r.legs?.map(l => l.distance), // długości odcinków między punktami pośrednimi
    source: `OSRM${exclude ? ' bez autostrad' : ''}${i ? ' wariant ' + (i + 1) : ''}`
  }));
}

// ---------- BRouter ----------
// Profil "car-eco" omija drogi szybkiego ruchu chętniej niż OSRM.
export async function brouterRoute(waypoints, profile = 'car-eco', alt = 0) {
  await throttle('brouter', 600);
  const lonlats = waypoints.map(p => `${p[1].toFixed(6)},${p[0].toFixed(6)}`).join('|');
  const url = `https://brouter.de/brouter?lonlats=${lonlats}&profile=${profile}&alternativeidx=${alt}&format=geojson`;
  const j = await getJson(url, {}, 40000);
  const f = j.features[0];
  return {
    pts: f.geometry.coordinates.map(c => [c[1], c[0], c[2] ?? null]),
    roads: brouterRoads(j),
    distance: +f.properties['track-length'],
    duration: +f.properties['total-time'], v: f.properties['track-length'] / f.properties['total-time'] * 3.6 || null,
    source: `BRouter ${profile}${alt ? ' wariant ' + (alt + 1) : ''}`
  };
}

function brouterRoads(j) {
  try { let nat = 0, reg = 0, all = 0; for (const w of parseWayTags(j)) { const L = length(w.pts); all += L; if (/^(motorway|trunk|primary)/.test(w.tags.highway)) nat += L; else if (/^secondary/.test(w.tags.highway)) reg += L; } return { nat: nat / all, reg: reg / all }; }
  catch { return null; } // brak opisu dróg nie psuje trasy
}

// ---------- Nominatim (wyszukiwanie miejsc) ----------
export async function geocode(text) {
  await throttle('nominatim');
  const q = new URLSearchParams({ format: 'jsonv2', q: text, limit: '5', 'accept-language': 'pl' });
  const j = await getJson(`https://nominatim.openstreetmap.org/search?${q}`);
  return j.map(r => ({ name: r.display_name, lat: +r.lat, lon: +r.lon }));
}

// ---------- Open-Meteo (pogoda) ----------
// Serwer zwraca dla każdego punktu CAŁĄ prognozę godzinową na 16 dni. Zapamiętujemy ją,
// dlatego porównanie wielu godzin wyjazdu nie wymaga żadnych dodatkowych zapytań.
export async function weatherRaw(points) {
  const out = [];
  for (let i = 0; i < points.length; i += 50) { // po 50 lokalizacji w jednym zapytaniu
    const chunk = points.slice(i, i + 50);
    const q = new URLSearchParams({
      latitude: chunk.map(p => p[0].toFixed(4)).join(','),
      longitude: chunk.map(p => p[1].toFixed(4)).join(','),
      hourly: 'temperature_2m,precipitation,precipitation_probability,weather_code,wind_speed_10m,wind_gusts_10m',
      timeformat: 'unixtime', timezone: 'auto', forecast_days: '16', wind_speed_unit: 'kmh'
    });
    const j = await getJson(`https://api.open-meteo.com/v1/forecast?${q}`);
    (Array.isArray(j) ? j : [j]).forEach(loc => out.push(loc.hourly));
  }
  return out;
}
// Prognoza dla najbliższej pełnej godziny; ok = false, gdy termin jest poza prognozą.
export function pickHour(h, t) {
  const i = Math.max(0, Math.min(h.time.length - 1, Math.round((t - h.time[0]) / 3600)));
  return {
    ok: Math.abs(h.time[i] - t) <= 3600 && h.temperature_2m[i] != null,
    temp: h.temperature_2m[i], rain: h.precipitation[i], prob: h.precipitation_probability[i],
    code: h.weather_code[i], wind: h.wind_speed_10m[i], gust: h.wind_gusts_10m[i]
  };
}

// Kody pogody WMO → opis po polsku + ikona.
export function wmo(code) {
  const m = {
    0: ['☀️', 'bezchmurnie'], 1: ['🌤️', 'prawie bezchmurnie'], 2: ['⛅', 'częściowe zachmurzenie'], 3: ['☁️', 'pochmurno'],
    45: ['🌫️', 'mgła'], 48: ['🌫️', 'mgła szadziowa'], 51: ['🌦️', 'lekka mżawka'], 53: ['🌦️', 'mżawka'], 55: ['🌧️', 'gęsta mżawka'],
    56: ['🧊', 'marznąca mżawka'], 57: ['🧊', 'marznąca mżawka'], 61: ['🌦️', 'słaby deszcz'], 63: ['🌧️', 'deszcz'], 65: ['🌧️', 'ulewa'],
    66: ['🧊', 'marznący deszcz'], 67: ['🧊', 'marznący deszcz'], 71: ['🌨️', 'słaby śnieg'], 73: ['🌨️', 'śnieg'], 75: ['❄️', 'intensywny śnieg'],
    77: ['🌨️', 'ziarna śniegu'], 80: ['🌦️', 'przelotny deszcz'], 81: ['🌧️', 'przelotne opady'], 82: ['⛈️', 'gwałtowne opady'],
    85: ['🌨️', 'przelotny śnieg'], 86: ['❄️', 'przelotny śnieg'], 95: ['⛈️', 'burza'], 96: ['⛈️', 'burza z gradem'], 99: ['⛈️', 'burza z gradem']
  };
  return m[code] || ['❔', 'brak danych'];
}

// ---------- Stacje paliw ----------
// Źródło 1: Overpass API (baza OpenStreetMap). Publiczne serwery bywają przeciążone
// albo zwracają błąd w treści odpowiedzi przy statusie 200 — dlatego:
//  - pytamy po kolei kilka serwerów,
//  - używamy lekkiego zapytania o prostokąty (bbox) wzdłuż trasy,
//  - odległość od trasy liczymy sami, już w telefonie.
// Źródło 2 (awaryjne): Nominatim — wyszukiwarka OSM, inna infrastruktura.
const OVERPASS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.private.coffee/api/interpreter'
];

// Dzieli trasę na kawałki ~`chunkKm` km i zwraca prostokąty [S, W, N, E] powiększone o `radius`.
export function routeBoxes(linePts, radius, chunkKm = 40) {
  const boxes = [];
  const step = Math.max(2, Math.round(chunkKm / 2)); // punkty linii są co ~2 km
  for (let i = 0; i < linePts.length - 1; i += step) {
    const part = linePts.slice(i, i + step + 1);
    let s = 90, w = 180, n = -90, e = -180;
    for (const p of part) { s = Math.min(s, p[0]); n = Math.max(n, p[0]); w = Math.min(w, p[1]); e = Math.max(e, p[1]); }
    const dLat = radius / 111000, dLon = radius / (111000 * Math.cos(s * Math.PI / 180));
    boxes.push([s - dLat, w - dLon, n + dLat, e + dLon]);
  }
  return boxes;
}

// Zaczynamy od serwera, który ostatnio zadziałał. Gdy odmówią wszystkie, czekamy chwilę
// i próbujemy jeszcze raz: limity na tych serwerach zwalniają się zwykle po kilku sekundach.
let overpassFirst = 0;
async function overpassQuery(query, tries = 2) {
  const errors = [];
  for (let k = 0; k < tries * OVERPASS.length; k++) {
    if (k && k % OVERPASS.length === 0) await new Promise(r => setTimeout(r, 4000));
    const n = (overpassFirst + k) % OVERPASS.length, url = OVERPASS[n];
    try {
      const res = await fetch(url, { method: 'POST', body: new URLSearchParams({ data: query }), signal: AbortSignal.timeout(32000) });
      const text = await res.text();
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      let j;
      try { j = JSON.parse(text); } catch { throw new Error('strona błędu: ' + (/Error<\/strong>:([^<]+)/.exec(text)?.[1] || text.replace(/<[^>]+>/g, ' ')).trim().slice(0, 80)); }
      // Błąd w treści, np. "runtime error: Query timed out" — elementów wtedy brak.
      if (j.remark && /error|timed out|out of memory/i.test(j.remark)) throw new Error(j.remark.slice(0, 100));
      overpassFirst = n;
      return { elements: j.elements || [], server: new URL(url).host };
    } catch (e) { errors.push(`${new URL(url).host}: ${e.name === 'TimeoutError' ? 'brak odpowiedzi' : e.message}`); }
  }
  console.warn('Overpass:', errors.join(' | ')); // szczegóły dla ciekawych, w konsoli przeglądarki
  throw new Error('Serwery OpenStreetMap są teraz przeciążone. Spróbuj ponownie za minutę.');
}

async function nominatimFuel(boxes) {
  const out = [];
  for (const [s, w, n, e] of boxes) {
    await throttle('nominatim');
    const q = new URLSearchParams({ format: 'jsonv2', q: 'fuel', viewbox: `${w},${n},${e},${s}`, bounded: '1', limit: '50', extratags: '1' });
    const j = await getJson(`https://nominatim.openstreetmap.org/search?${q}`);
    for (const r of j) if (r.category === 'amenity' && r.type === 'fuel')
      out.push({ id: 'n' + r.osm_type + r.osm_id, lat: +r.lat, lon: +r.lon, name: r.name || r.display_name.split(',')[0] || 'Stacja paliw', hours: r.extratags?.opening_hours || '' });
  }
  return out;
}

// Zwraca {stations:[{lat, lon, name, hours}], source, note}
export async function fuelAlong(linePts, radius = 1500) {
  const boxes = routeBoxes(linePts, radius);
  let stations = [], source = '', note = '';
  try {
    const parts = [];
    for (let i = 0; i < boxes.length; i += 40) { // max 40 prostokątów w jednym zapytaniu
      const body = boxes.slice(i, i + 40).map(b => `nwr["amenity"="fuel"](${b.map(v => v.toFixed(4)).join(',')});`).join('');
      parts.push(await overpassQuery(`[out:json][timeout:30];(${body});out center tags;`));
    }
    source = 'OpenStreetMap (Overpass, ' + parts[0].server + ')';
    stations = parts.flatMap(p => p.elements).map(el => {
      const t = el.tags || {};
      return { id: el.type + el.id, lat: el.lat ?? el.center?.lat, lon: el.lon ?? el.center?.lon,
        name: t.name || t.brand || t.operator || 'Stacja paliw', hours: t.opening_hours || '' };
    }).filter(x => x.lat != null);
  } catch (e) {
    note = 'Główna baza stacji jest teraz przeciążona. Użyłem zapasowej wyszukiwarki, która może pominąć część stacji.';
    try { stations = await nominatimFuel(boxes); } catch { throw e; }
    source = 'OpenStreetMap (Nominatim)';
  }
  const uniq = new Map(stations.map(x => [x.id, x]));
  return { stations: [...uniq.values()], source, note };
}

// ---------- Miejsca po drodze ----------
export const PLACE_CATS = {
  food: { label: 'Jedzenie', icon: 'food', q: ['["amenity"~"^(restaurant|cafe|fast_food|biergarten)$"]'] },
  view: { label: 'Widoki', icon: 'view', q: ['["tourism"="viewpoint"]', '["man_made"="tower"]["tower:type"="observation"]'] },
  sight: { label: 'Atrakcje', icon: 'sight', q: ['["tourism"~"^(attraction|museum)$"]', '["historic"~"^(castle|ruins|fort|monastery)$"]'] },
  rest: { label: 'Odpoczynek', icon: 'rest', q: ['["tourism"="picnic_site"]', '["leisure"="picnic_table"]', '["amenity"="shelter"]["shelter_type"!="public_transport"]'] },
  camp: { label: 'Kempingi', icon: 'tent', q: ['["tourism"="camp_site"]'] },
  moto: { label: 'Serwis moto', icon: 'gear', q: ['["shop"~"^(motorcycle|motorcycle_repair)$"]'] },
};
const KIND_PL = { restaurant: 'restauracja', cafe: 'kawiarnia', fast_food: 'bar', biergarten: 'ogródek', viewpoint: 'punkt widokowy', tower: 'wieża widokowa',
  attraction: 'atrakcja', museum: 'muzeum', castle: 'zamek', ruins: 'ruiny', fort: 'fort', monastery: 'klasztor', picnic_site: 'miejsce piknikowe', picnic_table: 'stół',
  shelter: 'wiata', camp_site: 'kemping', motorcycle: 'salon/serwis', motorcycle_repair: 'serwis', hotel: 'hotel', guest_house: 'pensjonat', hostel: 'hostel',
  motel: 'motel', chalet: 'domki', apartment: 'apartament' };
function toPlace(el, cat) {
  const t = el.tags || {};
  const kind = KIND_PL[t.tourism] || KIND_PL[t.amenity] || KIND_PL[t.historic] || KIND_PL[t.leisure] || KIND_PL[t.shop] || KIND_PL[t.man_made] || '';
  const web = t.website || t['contact:website'] || '';
  return { id: el.type + el.id, cat, lat: el.lat ?? el.center?.lat, lon: el.lon ?? el.center?.lon, name: t.name || kind || 'miejsce', kind, named: !!t.name,
    hours: t.opening_hours || '', phone: t.phone || t['contact:phone'] || '', web: /^https?:\/\//i.test(web) ? web : '' };
}
export async function placesAlong(linePts, radius, cat) {
  const boxes = routeBoxes(linePts, radius, 30), out = new Map();
  for (let i = 0; i < boxes.length; i += 20) {
    const body = boxes.slice(i, i + 20).flatMap(b => PLACE_CATS[cat].q.map(f => `nwr${f}(${b.map(v => v.toFixed(4)).join(',')});`)).join('');
    const r = await overpassQuery(`[out:json][timeout:30];(${body});out center tags;`);
    r.elements.map(el => toPlace(el, cat)).filter(p => p.lat != null).forEach(p => out.set(p.id, p));
  }
  return [...out.values()];
}
export async function lodgingNear(p, radius = 8000) {
  const r = await overpassQuery(`[out:json][timeout:30];nwr["tourism"~"^(hotel|guest_house|hostel|motel|camp_site|chalet|apartment)$"](around:${radius},${p[0].toFixed(5)},${p[1].toFixed(5)});out center tags;`);
  return r.elements.map(el => toPlace(el, 'bed')).filter(x => x.lat != null);
}

// ---------- Drogi pod trasą (nawierzchnia) ----------
// Pytamy o drogi do 18 m od linii trasy, po kawałkach ok. 25 km, żeby serwer zdążył odpowiedzieć.
// `done` to schowek na pobrane kawałki: ponowna próba dociąga tylko brakujące.
export async function waysAlong(parts, done = [], progress) {
  for (let i = 0; i < parts.length; i++) {
    if (done[i]) continue;
    progress?.(i + 1, parts.length);
    const line = parts[i].map(p => `${p[0].toFixed(5)},${p[1].toFixed(5)}`).join(',');
    try {
      const r = await overpassQuery(`[out:json][timeout:30];way["highway"]["highway"!~"^(steps|proposed|construction|platform|corridor)$"](around:18,${line});out tags geom;`, 1);
      done[i] = r.elements.filter(w => w.geometry).map(w => ({ tags: w.tags || {}, pts: w.geometry.filter(Boolean).map(g => [g.lat, g.lon]) }));
    } catch {
      try { done[i] = await brouterWays(parts[i]); } catch { await new Promise(r => setTimeout(r, 2000)); }
    }
  }
  return done;
}
// Zapasowo: BRouter prowadzi "najkrótszą" drogą przez punkty trasy co ok. 600 m i przy każdym
// kawałku podaje tagi OSM (kolumna WayTags). Dalej dopasowujemy je tak samo jak dane z Overpass.
async function brouterWays(line) {
  const via = sampleEvery(line, 600).map(o => o.p); if (via.length < 2) return [];
  await throttle('brouter', 1000);
  const q = via.map(p => `${p[1].toFixed(5)},${p[0].toFixed(5)}`).join('|');
  return parseWayTags(await getJson(`https://brouter.de/brouter?lonlats=${q}&profile=shortest&alternativeidx=0&format=geojson`, {}, 30000));
}
export function parseWayTags(j) {
  const f = j.features[0], g = f.geometry.coordinates, [head, ...rows] = f.properties.messages;
  const cx = head.indexOf('Longitude'), cy = head.indexOf('Latitude'), ct = head.indexOf('WayTags'), out = []; let from = 0;
  if (cx < 0 || cy < 0 || ct < 0) throw new Error('BRouter: nieznany format odpowiedzi.');
  for (const r of rows) { // wiersz opisuje kawałek KOŃCZĄCY SIĘ w podanym punkcie (współrzędne w milionowych stopnia)
    const x = r[cx] / 1e6, y = r[cy] / 1e6; let to = from;
    while (to < g.length && !(Math.abs(g[to][0] - x) < 2e-6 && Math.abs(g[to][1] - y) < 2e-6)) to++;
    if (to >= g.length) continue;
    if (to > from) out.push({ tags: Object.fromEntries((r[ct] || '').split(' ').filter(t => t.includes('=')).map(t => [t.slice(0, t.indexOf('=')), t.slice(t.indexOf('=') + 1)])), pts: g.slice(from, to + 1).map(c => [c[1], c[0]]) });
    from = to;
  }
  if (!out.length) throw new Error('BRouter: brak opisu dróg.');
  return out;
}

// ---------- Claude (asystent AI) ----------
// Klucz API trzymamy tylko w pamięci tej przeglądarki (localStorage) i wysyłamy
// wyłącznie do api.anthropic.com. Nagłówek "anthropic-dangerous-direct-browser-access"
// jest wymagany, gdy wywołujemy API prosto z przeglądarki — nazwa ostrzega, że
// klucz jest widoczny w przeglądarce, więc NIE udostępniaj nikomu tej aplikacji z wpisanym kluczem.
export async function askClaude({ apiKey, model, system, prompt, maxTokens = 1500 }) {
  if (!apiKey) throw new Error('Wpisz klucz API Anthropic w Ustawieniach.');
  const j = await getJson('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
      'anthropic-dangerous-direct-browser-access': 'true',
      'content-type': 'application/json'
    },
    body: JSON.stringify({ model, max_tokens: maxTokens, system, messages: [{ role: 'user', content: prompt }] })
  }, 120000);
  return (j.content || []).filter(c => c.type === 'text').map(c => c.text).join('\n');
}

// ---------------- WSKAZÓWKI DO NAWIGACJI ----------------
// Pytamy OSRM o manewry na naszej trasie: punkty leżą na niej co 2–3 km, a `bearings` mówi,
// w którą stronę jedziemy (ważne na drogach dwujezdniowych).
const osrmCoords = pts => pts.map(p => `${p[1].toFixed(6)},${p[0].toFixed(6)}`).join(';');
async function osrmAsk(pts, q, bearings) {
  const url = b => `https://router.project-osrm.org/route/v1/driving/${osrmCoords(pts)}?${new URLSearchParams({ steps: 'true', ...q, ...(b ? { bearings: b } : {}) })}`;
  await throttle('osrm');
  let j; try { j = await getJson(url(bearings)); }
  catch (e) { if (!bearings || e.network || !/ 400/.test(e.message)) throw e; await throttle('osrm'); j = await getJson(url(null)); } // brak drogi w tym kierunku: pytamy bez niego
  if (j.code !== 'Ok') throw new Error('OSRM: ' + (j.message || j.code));
  return j;
}
export const guideSteps = (pts, brg) => osrmAsk(pts, { overview: 'false', continue_straight: 'true' }, brg.map(b => `${b},50`).join(';'));
// Droga z miejsca, w którym jesteś, do punktu na trasie (po zjechaniu z niej).
export async function backToRoute(from, to, heading) {
  const j = await osrmAsk([from, to], { overview: 'full', geometries: 'geojson' }, heading == null ? null : `${Math.round(heading) % 360},70;`), r = j.routes[0];
  return { pts: r.geometry.coordinates.map(c => [c[1], c[0]]), distance: r.distance, duration: r.duration, steps: r.legs.flatMap(l => l.steps) };
}
