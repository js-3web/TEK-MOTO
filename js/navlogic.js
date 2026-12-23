// navlogic.js — „mózg” nawigacji: same obliczenia, bez mapy, GPS i dźwięku.
//
// Skąd wiadomo, gdzie jest skręt? Trasa to tylko lista punktów i sama linia nie mówi,
// czy zakręt to łuk drogi, czy skrzyżowanie. Dlatego pytamy serwer dróg (OSRM), stawiając
// na naszej trasie gęsto punkty pośrednie. Serwer opisuje manewry, a my sprawdzamy, czy jego
// droga ma tę samą długość co nasza. Gdzie się nie zgadza (np. leśny szuter), skręty
// odczytujemy z kształtu śladu.
import { dist, bearing, pointAt, cut } from './geo.js';

export const angDiff = (a, b) => ((b - a + 540) % 360) - 180; // różnica kierunków: + w prawo, − w lewo
export const dirAt = (p, m, span = 25) => bearing(pointAt(p.pts, p.cum, Math.max(0, m - 1)), pointAt(p.pts, p.cum, Math.min(p.len, m + span)));

// ---------------- PUNKTY KONTROLNE ----------------
// Co `step` metrów, ale na prostym kawałku: punkt postawiony na samym skrzyżowaniu „zjadłby” skręt.
export function viaPoints(p, from, to, step) {
  const bend = m => { const a = dirAt(p, Math.max(from, m - 90), 60), b = dirAt(p, m, 60); return Math.abs(angDiff(a, b)); };
  const n = Math.max(1, Math.round((to - from) / step)), gap = (to - from) / n, out = [from];
  for (let i = 1; i < n; i++) {
    const base = from + i * gap; let best = base, val = Infinity;
    for (let d = 0; d <= gap * .3; d += 40) for (const m of d ? [base - d, base + d] : [base]) { const v = bend(m) + d / 100; if (v < val) { val = v; best = m; } }
    out.push(best);
  }
  return [...out, to];
}

// ---------------- MANEWRY Z MAPY DRÓG ----------------
const SKIP = new Set(['depart', 'arrive', 'new name', 'notification', 'merge', 'exit roundabout', 'exit rotary', 'use lane']);
export function stepManeuver(st, next) {
  const mv = st.maneuver, round = /^(roundabout|rotary)$/.test(mv.type);
  if (SKIP.has(mv.type)) return null;
  const angle = round ? (next && /^exit/.test(next.maneuver.type) ? angDiff(mv.bearing_before, next.maneuver.bearing_after) : 0) : angDiff(mv.bearing_before, mv.bearing_after);
  if (!round && !/ramp|fork/.test(mv.type) && (mv.modifier === 'straight' || Math.abs(angle) < 22)) return null; // jedziesz prosto: bez komunikatu
  const road = round && next ? next : st, x = st.intersections?.[0];
  return {
    at: [mv.location[1], mv.location[0]], angle, before: mv.bearing_before,
    kind: round ? 'round' : /ramp/.test(mv.type) ? 'ramp' : mv.type === 'fork' ? 'fork' : 'turn',
    ...(round && mv.exit ? { exit: mv.exit } : {}),
    side: /left/.test(mv.modifier || '') ? -1 : /right/.test(mv.modifier || '') ? 1 : Math.sign(angle),
    name: road.name || '', ref: (road.ref || '').split(';')[0].trim(), to: (road.destinations || st.destinations || '').split(/[:;]/).pop().split(',').slice(0, 2).join(',').trim(),
    arms: (x?.bearings || []).slice(0, 8), // kierunki wszystkich dróg skrzyżowania: do rysunku, gdy nie ma mapy
  };
}
// Rzut punktu na trasę w zakresie [from, to]: {m, d}
export function project(p, q, from = 0, to = p.len) {
  let lo = 0, hi = p.cum.length - 1; while (hi - lo > 1) { const k = (lo + hi) >> 1; if (p.cum[k] <= from) lo = k; else hi = k; }
  const kx = Math.cos(q[0] * Math.PI / 180) * 111320, ky = 110540; let best = { m: from, d: Infinity };
  for (let i = lo; i < p.pts.length - 1 && p.cum[i] <= to; i++) {
    const x1 = (p.pts[i][1] - q[1]) * kx, y1 = (p.pts[i][0] - q[0]) * ky, dx = (p.pts[i + 1][1] - p.pts[i][1]) * kx, dy = (p.pts[i + 1][0] - p.pts[i][0]) * ky, L2 = dx * dx + dy * dy;
    const L = p.cum[i + 1] - p.cum[i], lim = t => L ? Math.max(Math.max(0, (from - p.cum[i]) / L), Math.min(Math.min(1, (to - p.cum[i]) / L), t)) : 0;
    const t = lim(L2 ? -(x1 * dx + y1 * dy) / L2 : 0), d = Math.hypot(x1 + t * dx, y1 + t * dy);
    if (d < best.d - .01) best = { m: p.cum[i] + t * L, d };
  }
  return best;
}
// Odpowiedź OSRM dla punktów `vias` (metry na trasie) → {mans, bad:[[od, do]]}; bad = odcinki, na których
// serwer prowadzi inną drogą niż nasza trasa, więc jego wskazówkom nie wierzymy.
export function matchLegs(p, vias, json) {
  const mans = [], bad = [], legs = json.routes[0].legs;
  legs.forEach((leg, i) => {
    const a = vias[i], b = vias[i + 1], L = b - a, snap = Math.max(json.waypoints?.[i]?.distance ?? 0, json.waypoints?.[i + 1]?.distance ?? 0);
    if (snap > 25 || Math.abs(leg.distance - L) > 40 + L * .04) return bad.push([a, b]);
    const found = [];
    for (let k = 0; k < leg.steps.length; k++) {
      const x = stepManeuver(leg.steps[k], leg.steps[k + 1]); if (!x) continue;
      const q = project(p, x.at, Math.max(0, a - 40), Math.min(p.len, b + 40));
      if (q.d > 30) return bad.push([a, b]);
      found.push({ ...x, m: q.m });
    }
    mans.push(...found);
  });
  return { mans, bad };
}

// ---------------- MANEWRY Z KSZTAŁTU ŚLADU ----------------
// Wyraźne załamanie (≥ 55° na ok. 40 m) uznajemy za skręt. W terenie to najlepsze, co mamy.
export function shapeTurns(p, from = 0, to = p.len) {
  const out = []; let run = null;
  const angle = m => angDiff(bearing(pointAt(p.pts, p.cum, m - 32), pointAt(p.pts, p.cum, m - 6)), bearing(pointAt(p.pts, p.cum, m + 6), pointAt(p.pts, p.cum, m + 32)));
  const push = () => { if (run) out.push({ m: run.m, at: pointAt(p.pts, p.cum, run.m), angle: run.a, side: Math.sign(run.a), before: bearing(pointAt(p.pts, p.cum, run.m - 32), pointAt(p.pts, p.cum, run.m - 6)), kind: 'shape', name: '', ref: '', to: '', arms: [] }); run = null; };
  for (let m = Math.max(from, 40); m < Math.min(to, p.len - 40); m += 6) {
    const a = angle(m);
    if (Math.abs(a) < 55 || (run && Math.sign(a) !== Math.sign(run.a))) { push(); if (Math.abs(a) < 55) continue; }
    if (!run || Math.abs(a) > Math.abs(run.a)) run = { m, a };
  }
  push(); return out;
}
// Sortuje i usuwa powtórki (dwa opisy tego samego skrzyżowania).
export function tidy(mans) {
  const out = [];
  for (const x of [...mans].sort((a, b) => a.m - b.m)) {
    const l = out.at(-1);
    if (l && x.m - l.m < 25 && (l.kind === 'shape' || x.kind === 'shape' || Math.abs(l.angle - x.angle) < 25)) { if (l.kind === 'shape') out[out.length - 1] = x; continue; }
    out.push(x);
  }
  return out;
}
export const makePath = (pts, cum, extra = {}) => ({ pts, cum, len: cum[cum.length - 1], mans: [], ...extra });

// Pobiera wskazówki dla całej trasy. `ask(points, bearings)` pyta serwer (podajemy go z zewnątrz, więc w testach może być udawany).
export async function guide(p, ask, say = () => { }) {
  const mans = [], shape = []; let fails = 0, done = 0;
  const run = async (from, to, step, again) => {
    const vias = viaPoints(p, from, to, step), N = 80, redo = [];
    for (let i = 0; i < vias.length - 1; i += N - 1) {
      const v = vias.slice(i, i + N);
      try { const r = matchLegs(p, v, await ask(v.map(m => pointAt(p.pts, p.cum, m)), v.map(m => Math.round(dirAt(p, m, 20)) % 360))); mans.push(...r.mans); redo.push(...r.bad); }
      catch (e) { fails++; shape.push([v[0], v.at(-1)]); if (fails > 2) throw e; }
      if (again) { done = Math.max(done, v.at(-1)); say(done / p.len); }
    }
    // Odcinki niezgodne: druga próba z gęstszymi punktami, potem kształt śladu.
    const wide = []; for (const [a, b] of redo) { const l = wide.at(-1); if (l && a - l[1] < 1) l[1] = b; else wide.push([a, b]); }
    for (const [a, b] of wide) if (again && b - a > 700 && b - a < 60000) await run(a, b, 500, false); else shape.push([a, b]);
  };
  await run(0, p.len, 2500, true);
  for (const [a, b] of shape) mans.push(...shapeTurns(p, a, b));
  return { mans: tidy(mans), rough: shape.reduce((s, [a, b]) => s + b - a, 0) };
}

// ---------------- GDZIE JESTEM NA TRASIE ----------------
// Szukamy najpierw blisko ostatniego miejsca. Dzięki temu na pętli, która mija to samo skrzyżowanie
// dwa razy, nie przeskoczymy na zły przejazd.
export function locate(p, q, last, { acc = 15, heading = null, v = 0 } = {}) {
  const lim = 35 + Math.min(40, acc);
  if (last != null) {
    const r = project(p, q, Math.max(0, last - 120), Math.min(p.len, last + Math.max(400, v * 20)));
    if (r.d <= lim) return { ...r, on: true };
    return { ...r, m: last, on: false };
  }
  const r = project(p, q); if (r.d > lim) return { ...r, on: false };
  // Start: droga może mijać to miejsce kilka razy. Bierzemy najwcześniejszy przejazd zgodny z kierunkiem jazdy.
  let any = null;
  for (let m = 0; m < p.len; m += 400) {
    const e = project(p, q, m, Math.min(p.len, m + 400)); if (e.d > Math.min(lim, r.d + 25)) continue;
    if (heading == null || Math.abs(angDiff(heading, dirAt(p, e.m))) < 80) return { ...e, on: true };
    any ??= e;
  }
  return { ...(any || r), on: true };
}
// Dokąd wrócić po zjechaniu z trasy: punkt PRZED nami, do którego jest blisko, z małą karą za pominięcie trasy.
export function rejoinPoint(p, q, last, ahead = 20000) {
  let best = null;
  for (let m = Math.min(p.len, last && last + 200); m <= Math.min(p.len, last + ahead); m += 100) { const c = dist(q, pointAt(p.pts, p.cum, m)) * 1.4 + (m - last) * .3; if (!best || c < best.c) best = { m, c }; }
  return best ? best.m : p.len;
}
// Droga powrotna + reszta trasy jako jedna nowa ścieżka. `join`: metr głównej trasy, od którego jedziemy dalej.
export function joinPath(conn, connMans, main, join, cumulative) {
  const rest = main.len - join > 5 ? cut(main.pts, main.cum, join, main.len) : [], pts = [...conn, ...rest], cum = cumulative(pts), p = makePath(pts, cum, { join });
  let L = 0; for (let i = 1; i < conn.length; i++) L += dist(conn[i - 1], conn[i]);
  const mans = connMans.map(x => ({ ...x, m: project(p, x.at, 0, L + 30).m })), gap = rest.length ? dist(conn.at(-1), rest[0]) : 0;
  mans.push(...shapeTurns(p, Math.max(0, L - 60), Math.min(p.len, L + gap + 60)));
  mans.push(...main.mans.filter(x => x.m > join + 15).map(x => ({ ...x, m: x.m - join + L + gap })));
  p.mans = tidy(mans); p.shift = L + gap - join; return p;
}

// ---------------- KIEDY MÓWIĆ I KIEDY POKAZAĆ ZBLIŻENIE ----------------
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
export const zoomFrom = v => clamp(v * 15, 180, 600);        // zbliżenie ok. 15 s przed skrętem
export function cue(d, v, said = {}) {
  const now = clamp(v * 4, 30, 110), near = clamp(v * 13, 150, 500), far = v > 18 ? clamp(v * 32, 700, 2000) : 0;
  const k = d <= now ? 'now' : d <= near ? 'near' : d <= far ? 'far' : null;
  if (!k || said[k]) return null;
  return k;
}
export const saidAfter = (said, k) => ({ ...said, far: 1, ...(k !== 'far' ? { near: 1 } : {}), ...(k === 'now' ? { now: 1 } : {}) });

// ---------------- SŁOWA ----------------
export function plural(n, one, few, many) { const a = n % 10, b = n % 100; return n === 1 ? one : a >= 2 && a <= 4 && (b < 12 || b > 14) ? few : many; }
export function sayDist(d) {
  if (d < 950) { const m = d < 100 ? Math.max(10, Math.round(d / 10) * 10) : Math.round(d / 50) * 50; return `${m} metrów`; }
  const k = Math.round(d / 500) / 2;
  if (k === 1) return 'kilometr'; if (k === 1.5) return 'półtora kilometra';
  return k % 1 ? `${Math.floor(k)} i pół kilometra` : `${k} ${plural(k, 'kilometr', 'kilometry', 'kilometrów')}`;
}
export function showDist(d) { return d < 950 ? [String(d < 30 ? Math.max(0, Math.round(d / 5) * 5) : Math.round(d / 10) * 10), 'm'] : [(d / 1000).toFixed(d < 9950 ? 1 : 0).replace('.', ','), 'km']; }
const ORD = ['', 'pierwszy', 'drugi', 'trzeci', 'czwarty', 'piąty', 'szósty', 'siódmy', 'ósmy'];
export function manText(x) {
  const a = Math.abs(x.angle), s = x.side < 0 ? 'w lewo' : 'w prawo';
  if (x.kind === 'round') return x.exit ? `Na rondzie ${ORD[x.exit] || x.exit + '.'} zjazd` : 'Wjedź na rondo';
  if (x.kind === 'fork') return `Trzymaj się ${x.side < 0 ? 'lewej' : 'prawej'}`;
  if (x.kind === 'ramp') return `Zjazd ${s}`;
  if (a > 165) return 'Zawróć';
  if (a > 115) return `Ostro ${s}`;
  return a < 50 ? `Lekko ${s}` : x.kind === 'shape' ? `${s[0].toUpperCase()}${s.slice(1)}` : `Skręć ${s}`;
}
const spokenRef = r => /^[A-Z]{0,2}\s?\d+$/.test(r) ? `, droga ${r.replace(/^(DK|DW)\s?/, '')}` : '';
export function speech(x, d, k, then) {
  const t = manText(x), low = t[0].toLowerCase() + t.slice(1), way = x.to && /ramp|fork/.test(x.kind) ? `, kierunek ${x.to.split(',')[0]}` : spokenRef(x.ref);
  const tail = then ? `, a potem ${manText(then)[0].toLowerCase()}${manText(then).slice(1)}` : '';
  return k === 'now' ? `${t}${tail}` : `Za ${sayDist(d)} ${low}${way}${tail}`;
}
