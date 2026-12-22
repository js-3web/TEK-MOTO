// share.js — pakowanie trasy do tekstu, żeby przesłać ją linkiem albo kodami QR.
// Kolejne kroki "odchudzania":
//   1. zapisujemy RÓŻNICE między kolejnymi punktami zamiast pełnych współrzędnych (polyline),
//   2. kompresujemy (ten sam algorytm co w plikach ZIP: deflate),
//   3. zamieniamy bajty na litery, które wolno wstawić do adresu (base64url).
import { simplify } from './geo.js';
import { LEGS, legKey } from './stages.js';

export function encodePoly(pts) {
  let out = '', pa = 0, pb = 0;
  const put = v => { v = v < 0 ? ~(v << 1) : v << 1; while (v >= 32) { out += String.fromCharCode((32 | (v & 31)) + 63); v >>= 5; } out += String.fromCharCode(v + 63); };
  for (const p of pts) { const a = Math.round(p[0] * 1e5), b = Math.round(p[1] * 1e5); put(a - pa); put(b - pb); pa = a; pb = b; }
  return out;
}
export function decodePoly(str) {
  const out = []; let i = 0, a = 0, b = 0;
  const get = () => { let v = 0, sh = 0, c; do { c = str.charCodeAt(i++) - 63; if (!(c >= 0 && c < 64)) throw new Error('Uszkodzone dane trasy.'); v |= (c & 31) << sh; sh += 5; } while (c >= 32); return v & 1 ? ~(v >> 1) : v >> 1; };
  while (i < str.length) { a += get(); b += get(); out.push([a / 1e5, b / 1e5]); }
  return out;
}

async function pipe(bytes, stream, limit = 8e6) {
  const rd = new Blob([bytes]).stream().pipeThrough(stream).getReader(), parts = []; let n = 0;
  for (;;) { const { done, value } = await rd.read(); if (done) break; n += value.length; if (n > limit) throw new Error('Za duże dane trasy.'); parts.push(value); }
  const out = new Uint8Array(n); let o = 0; for (const p of parts) { out.set(p, o); o += p.length; } return out;
}
const toB64 = u => { let s = ''; for (let i = 0; i < u.length; i += 8192) s += String.fromCharCode(...u.subarray(i, i + 8192)); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
const fromB64 = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));

export async function packRoute(r) {
  const plan = r.plan?.length > 1 ? r.plan : null, keys = plan ? plan.slice(1).map((w, i) => legKey(plan[i], w)) : [];
  const o = { v: 1, n: r.name, src: r.source || '', d: r.depart || '', f: r.folder || '', o: r.note || '', trip: r.trip || null,
    m: (r.marks || []).map(x => [+x.lat.toFixed(5), +x.lon.toFixed(5), x.name]),
    // na końcu: rodzaj drogi, prędkość i numer etapu (starsze wersje aplikacji po prostu to pominą)
    s: r.segments.map(s => [s.type === 'track' ? 1 : 0, s.name || '', encodePoly(simplify(s.pts, 5)), s.kind || '', Math.round(s.v) || 0, s.leg ? keys.indexOf(s.leg) : -1]) };
  if (plan) o.p = plan.map(w => [+(+w.lat).toFixed(5), +(+w.lon).toFixed(5), w.name || '', w.leg || '']);
  const raw = new TextEncoder().encode(JSON.stringify(o));
  return typeof CompressionStream === 'undefined' ? 'r' + toB64(raw) : 'z' + toB64(await pipe(raw, new CompressionStream('deflate-raw')));
}
// Dane z linku lub QR mogą pochodzić od kogokolwiek, dlatego sprawdzamy każde pole.
export async function unpackRoute(txt) {
  let o;
  try {
    const u = fromB64(txt.slice(1));
    o = JSON.parse(new TextDecoder().decode(txt[0] === 'z' ? await pipe(u, new DecompressionStream('deflate-raw')) : u));
  } catch { throw new Error('To nie jest pełny link z trasą TEK-MOTO.'); }
  if (o?.v !== 1 || !Array.isArray(o.s) || !o.s.length || o.s.length > 200) throw new Error('Nieznany format trasy.');
  const str = (x, n = 200) => String(x ?? '').slice(0, n);
  const ok = p => Math.abs(p[0]) <= 90 && Math.abs(p[1]) <= 180;
  const plan = Array.isArray(o.p) && o.p.length > 1 && o.p.length <= 60 && o.p.every(w => Array.isArray(w) && isFinite(w[0]) && isFinite(w[1]) && ok([+w[0], +w[1]]))
    ? o.p.map(w => ({ lat: +w[0], lon: +w[1], name: str(w[2]) || 'punkt', leg: Object.hasOwn(LEGS, w[3]) ? w[3] : undefined })) : null;
  const segments = o.s.map(s => {
    const g = { type: s[0] ? 'track' : 'road', name: str(s[1]), pts: decodePoly(str(s[2], 4e6)) }, k = s[5];
    if (Object.hasOwn(LEGS, s[3])) g.kind = s[3];
    if (s[4] > 3 && s[4] < 200) g.v = +s[4];
    if (plan && Number.isInteger(k) && k >= 0 && k < plan.length - 1) g.leg = legKey(plan[k], plan[k + 1]);
    return g;
  });
  if (segments.some(s => s.pts.length < 2 || !s.pts.every(ok))) throw new Error('Uszkodzone dane trasy.');
  const n = Math.round(+o.trip?.days);
  return { name: str(o.n) || 'Trasa', source: str(o.src, 60), folder: str(o.f, 60), note: str(o.o, 2000), segments, plan,
    depart: /^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(o.d) ? o.d : '',
    trip: n > 1 && n <= 14 ? { days: n, hour: /^\d\d:\d\d$/.test(o.trip.hour) ? o.trip.hour : '09:00',
      ends: Array.isArray(o.trip.ends) && o.trip.ends.every(e => isFinite(e)) ? o.trip.ends.map(Number) : null, lodging: {} } : null,
    marks: (Array.isArray(o.m) ? o.m : []).slice(0, 200).map(m => ({ lat: +m[0], lon: +m[1], name: str(m[2]) })).filter(m => ok([m.lat, m.lon])) };
}

// Jeden kod QR mieści ok. 600 znaków wygodnych do zeskanowania, więc trasę dzielimy na
// ponumerowane kawałki i wyświetlamy je po kolei. Skaner zbiera je w dowolnej kolejności.
export function toFrames(txt, size = 560) {
  let h = 5381; for (let i = 0; i < txt.length; i++) h = ((h * 33) ^ txt.charCodeAt(i)) >>> 0;
  const id = h.toString(36), n = Math.ceil(txt.length / size);
  return Array.from({ length: n }, (_, i) => `TM1:${id}:${i}:${n}:${txt.slice(i * size, (i + 1) * size)}`);
}
export class FrameCollector {
  constructor() { this.id = null; this.parts = []; this.n = 0; }
  add(frame) {
    const m = /^TM1:(\w+):(\d+):(\d+):([\w-]+)$/.exec(frame); if (!m) return false;
    if (m[1] !== this.id) { this.id = m[1]; this.n = +m[3]; this.parts = []; } // inna trasa: zaczynamy od nowa
    if (+m[2] < this.n) this.parts[+m[2]] = m[4];
    return true;
  }
  get have() { return this.parts.filter(Boolean).length; }
  get done() { return this.n > 0 && this.have === this.n; }
  get text() { return this.parts.join(''); }
}
