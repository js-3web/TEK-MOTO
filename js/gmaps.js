// gmaps.js — budowa linków do Google Maps.
// Google Maps nie przyjmuje GPX. Przyjmuje tylko link z punktami:
//   https://www.google.com/maps/dir/?api=1&origin=..&destination=..&waypoints=A|B|C&travelmode=driving
// Google sam układa drogę MIĘDZY punktami. Żeby trzymał się naszej trasy,
// "przypinamy" ją gęsto rozłożonymi punktami i dzielimy długą trasę na odcinki.
// Limity (dokumentacja Google): max 9 punktów pośrednich (3 w przeglądarce mobilnej),
// link max 2048 znaków.

import { cumulative, pointAt } from './geo.js';

const ll = p => `${p[0].toFixed(5)},${p[1].toFixed(5)}`;

export function buildLink(origin, destination, waypoints = []) {
  const q = new URLSearchParams({ api: '1', origin: ll(origin), destination: ll(destination), travelmode: 'driving' });
  if (waypoints.length) q.set('waypoints', waypoints.map(ll).join('|'));
  return 'https://www.google.com/maps/dir/?' + q.toString();
}

// Dzieli trasę na odcinki po ~segKm km, w każdym `perSeg` punktów pośrednich.
// Zwraca [{fromKm, toKm, url}].
export function splitToLinks(pts, segKm = 80, perSeg = 9) {
  const cum = cumulative(pts);
  const total = cum[cum.length - 1];
  const n = Math.max(1, Math.ceil(total / (segKm * 1000)));
  const segLen = total / n;
  const out = [];
  for (let s = 0; s < n; s++) {
    const a = s * segLen, b = (s + 1) * segLen;
    const wps = [];
    for (let k = 1; k <= perSeg; k++) wps.push(pointAt(pts, cum, a + (b - a) * k / (perSeg + 1)));
    const url = buildLink(pointAt(pts, cum, a), pointAt(pts, cum, b), wps);
    out.push({ fromKm: a / 1000, toKm: b / 1000, url });
  }
  return out;
}
