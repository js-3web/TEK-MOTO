// services.js — wszystkie zapytania do zewnętrznych usług (API).
// API = adres w internecie, któremu wysyłamy pytanie (najczęściej w adresie URL),
// a on odsyła odpowiedź w formacie JSON (tekst, który JavaScript zamienia na obiekty).
//
// Używane usługi (wszystkie darmowe do użytku niekomercyjnego):
//  - OSRM (router.project-osrm.org)  — wyznaczanie trasy; limit: 1 zapytanie/s
//  - BRouter (brouter.de)            — drugi silnik tras, daje inne warianty
//  - Nominatim (OpenStreetMap)       — wyszukiwanie miejscowości; limit: 1 zapytanie/s
//  - Open-Meteo                      — prognoza pogody; dane na licencji CC BY 4.0
//  - Overpass API                    — stacje paliw z bazy OpenStreetMap
//  - Anthropic (Claude)              — asystent AI; potrzebny WŁASNY klucz API

// ---------- pomocnik: kolejka, żeby nie przekraczać limitu 1 zapytanie/s ----------
const lastCall = {};
async function throttle(host, ms = 1100) {
  const now = Date.now();
  const wait = Math.max(0, (lastCall[host] || 0) + ms - now);
  lastCall[host] = now + wait;
  if (wait) await new Promise(r => setTimeout(r, wait));
}

async function getJson(url, opts = {}, timeoutMs = 30000) {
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
    if (e.name === 'AbortError') throw new Error('Przekroczony czas odpowiedzi serwera.');
    throw e;
  } finally { clearTimeout(t); }
}

// ---------- OSRM ----------
// Zwraca listę wariantów: [{pts:[[lat,lon],...], distance (m), duration (s), source}]
export async function osrmRoute(waypoints, { alternatives = false, exclude = null } = {}) {
  await throttle('osrm');
  const coords = waypoints.map(p => `${p[1].toFixed(6)},${p[0].toFixed(6)}`).join(';');
  const q = new URLSearchParams({ overview: 'full', geometries: 'geojson', alternatives: alternatives ? '3' : 'false' });
  if (exclude) q.set('exclude', exclude);
  const j = await getJson(`https://router.project-osrm.org/route/v1/driving/${coords}?${q}`);
  if (j.code !== 'Ok') throw new Error('OSRM: ' + (j.message || j.code));
  return j.routes.map((r, i) => ({
    pts: r.geometry.coordinates.map(c => [c[1], c[0]]),
    distance: r.distance, duration: r.duration,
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
    distance: +f.properties['track-length'],
    duration: +f.properties['total-time'],
    source: `BRouter ${profile}${alt ? ' wariant ' + (alt + 1) : ''}`
  };
}

// ---------- Nominatim (wyszukiwanie miejsc) ----------
export async function geocode(text) {
  await throttle('nominatim');
  const q = new URLSearchParams({ format: 'jsonv2', q: text, limit: '5', 'accept-language': 'pl' });
  const j = await getJson(`https://nominatim.openstreetmap.org/search?${q}`);
  return j.map(r => ({ name: r.display_name, lat: +r.lat, lon: +r.lon }));
}

// ---------- Open-Meteo (pogoda) ----------
// points: [{p:[lat,lon], t: czas uniksowy w sekundach}] → zwraca prognozę dla godziny przejazdu.
export async function weatherAlong(points) {
  const out = [];
  for (let i = 0; i < points.length; i += 50) { // po 50 lokalizacji w jednym zapytaniu
    const chunk = points.slice(i, i + 50);
    const q = new URLSearchParams({
      latitude: chunk.map(o => o.p[0].toFixed(4)).join(','),
      longitude: chunk.map(o => o.p[1].toFixed(4)).join(','),
      hourly: 'temperature_2m,precipitation,precipitation_probability,weather_code,wind_speed_10m,wind_gusts_10m',
      timeformat: 'unixtime', timezone: 'auto', forecast_days: '16', wind_speed_unit: 'kmh'
    });
    let j = await getJson(`https://api.open-meteo.com/v1/forecast?${q}`);
    if (!Array.isArray(j)) j = [j];
    j.forEach((loc, k) => {
      const h = loc.hourly, want = chunk[k].t;
      let best = -1, bd = Infinity;
      h.time.forEach((tt, idx) => { const d = Math.abs(tt - want); if (d < bd) { bd = d; best = idx; } });
      const inRange = bd <= 3600;
      out.push({
        ...chunk[k], ok: inRange,
        temp: h.temperature_2m[best], rain: h.precipitation[best], prob: h.precipitation_probability[best],
        code: h.weather_code[best], wind: h.wind_speed_10m[best], gust: h.wind_gusts_10m[best]
      });
    });
  }
  return out;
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

// ---------- Overpass (stacje paliw) ----------
// Szuka stacji w promieniu `radius` m wzdłuż linii (lista punktów co kilka km).
export async function fuelAlong(linePts, radius = 1500) {
  const out = new Map();
  for (let i = 0; i < linePts.length; i += 250) {
    const chunk = linePts.slice(Math.max(0, i - 1), i + 250);
    const line = chunk.map(p => `${p[0].toFixed(5)},${p[1].toFixed(5)}`).join(',');
    const query = `[out:json][timeout:60];nwr["amenity"="fuel"](around:${radius},${line});out center tags;`;
    const j = await getJson('https://overpass-api.de/api/interpreter', {
      method: 'POST', body: new URLSearchParams({ data: query })
    }, 90000);
    for (const el of j.elements) {
      const lat = el.lat ?? el.center?.lat, lon = el.lon ?? el.center?.lon;
      if (lat == null) continue;
      const t = el.tags || {};
      out.set(el.type + el.id, {
        lat, lon,
        name: t.name || t.brand || t.operator || 'Stacja paliw',
        hours: t.opening_hours || '', brand: t.brand || ''
      });
    }
  }
  return [...out.values()];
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
