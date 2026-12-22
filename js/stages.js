// stages.js — tryb „Etapy”: każdy odcinek między dwoma punktami ma własny rodzaj drogi.
// Same obliczenia (bez sieci i bez ekranu), dlatego łatwo je przetestować.
//
// Pomysł: etap rozpoznajemy po KLUCZU, czyli tekście „skąd > dokąd : rodzaj”.
// Każdy kawałek trasy nosi klucz etapu, z którego powstał (pole `leg`). Gdy zmienisz jeden etap,
// zmienia się tylko jego klucz, więc program wie, że resztę może zostawić bez liczenia od nowa.
import { dist, cumulative, nearestOnLine, cut } from './geo.js';

export const LEGS = {
  fast: { label: 'Szybka', gen: 'szybkiej', css: '--road-fast' },
  very: { label: 'Kręta', gen: 'krętej', css: '--tarmac' },
  scenic: { label: 'Widokowa', gen: 'widokowej', css: '--road-scenic' },
  track: { label: 'Teren', gen: 'po śladach', css: '--gravel' },
};
export const legType = w => LEGS[w?.leg] ? w.leg : 'fast';
const at = w => `${(+w.lat).toFixed(5)},${(+w.lon).toFixed(5)}`;
export const legKey = (a, b) => `${at(a)}>${at(b)}:${legType(b)}`;

// Rozkłada gotową trasę na etapy: klucz → kawałki. Kawałki bez klucza (np. „Zjazd na stację”
// dodany ręcznie) należą do etapu, po którym stoją; te przed pierwszym etapem to `head`.
export function groupLegs(segments = []) {
  const legs = new Map(), head = []; let cur = null;
  for (const s of segments) {
    if (s.leg) { cur = s.leg; if (!legs.has(cur)) legs.set(cur, []); }
    (cur ? legs.get(cur) : head).push(s);
  }
  return { head, legs };
}
// Czy kawałki etapu nadal prowadzą od a do b (użytkownik mógł w edytorze wyciąć pół etapu)?
export function legWhole(segs, a, b, tol = 5000) {
  const own = segs?.filter(s => s.leg) || []; if (!own.length) return false;
  const p = own[0].pts[0], q = own[own.length - 1].pts.at(-1);
  return dist(p, [a.lat, a.lon]) <= tol && dist(q, [b.lat, b.lon]) <= tol;
}
// Skleja trasę z etapów. `fresh(key)` zwraca nowo policzone kawałki albo null; wtedy bierzemy
// etap z obecnej trasy, razem z ręcznymi poprawkami. Gdy któregoś etapu brakuje, zwraca null.
export function buildStages(wps, segments, fresh) {
  const { head, legs } = groupLegs(segments), out = [];
  for (let i = 1; i < wps.length; i++) {
    const key = legKey(wps[i - 1], wps[i]), neu = fresh(key), last = i === wps.length - 1;
    let part = neu;
    if (!part) {
      part = legs.get(key); if (!legWhole(part, wps[i - 1], wps[i])) return null;
      // dodatki na końcu etapu zostają, jeśli wracają na trasę (zjazd) albo to koniec całej trasy (powrót)
      let k = part.length; while (!part[k - 1].leg) k--;
      if (!last && k < part.length && dist(part[k - 1].pts.at(-1), part.at(-1).pts.at(-1)) > 300) part = part.slice(0, k);
    }
    if (i === 1 && !neu) out.push(...head);
    out.push(...part);
  }
  return out;
}

// ---------------- ETAP TERENOWY ----------------
// Szuka drogi z A do B po zapisanych śladach (TET/RATS). Ślady traktujemy jak sieć:
// końce śladów to węzły, same ślady to połączenia. Najtańszą drogę znajduje algorytm Dijkstry,
// ten sam pomysł, na którym działają nawigacje. Asfalt „kosztuje” 3 razy więcej niż teren,
// żeby program nie uciekał ze śladu bez potrzeby.
// Zwraca {parts:[{name, pts}], from, to}: from/to = odległość punktów A i B od śladu (m).
const ROAD = 3;
export function trackLeg(A, B, tracks, { reach = 30000, gap = 5000 } = {}) {
  const T = tracks.filter(t => t.pts?.length > 1).map(t => {
    const cum = cumulative(t.pts), L = cum[cum.length - 1], pos = q => { const n = nearestOnLine(t.pts, q); return { d: n.d, m: Math.min(L, cum[n.i] + n.along) }; };
    return { ...t, cum, L, a: pos(A), b: pos(B) };
  });
  if (!T.length) throw new Error('Nie masz jeszcze śladów. Wczytaj plik TET lub RATS w zakładce Teren.');
  const far = (k, txt) => { const d = Math.min(...T.map(t => t[k].d)); if (d > reach) throw new Error(`${txt} jest ${Math.round(d / 1000)} km od najbliższego śladu. Postaw punkt bliżej niż ${reach / 1000} km.`); };
  far('a', 'Początek etapu'); far('b', 'Koniec etapu');
  // Węzeł = [numer śladu, koniec 0 lub 1]; best: najniższy koszt dojścia; from: skąd przyszliśmy.
  const N = T.length * 2, best = new Float64Array(N).fill(Infinity), from = Array(N).fill(null), seen = new Uint8Array(N);
  const endM = k => k % 2 ? T[k >> 1].L : 0, endP = k => k % 2 ? T[k >> 1].pts.at(-1) : T[k >> 1].pts[0];
  let goal = { c: Infinity };
  T.forEach((t, i) => {
    if (t.a.d > reach) return;
    for (const e of [0, 1]) { const k = i * 2 + e, c = ROAD * t.a.d + Math.abs(endM(k) - t.a.m); if (c < best[k]) { best[k] = c; from[k] = { start: true, i }; } }
    if (t.b.d <= reach) { const c = ROAD * (t.a.d + t.b.d) + Math.abs(t.a.m - t.b.m); if (Math.abs(t.a.m - t.b.m) > 500 && c < goal.c) goal = { c, i, direct: true }; }
  });
  for (;;) {
    let k = -1; for (let j = 0; j < N; j++) if (!seen[j] && best[j] < Infinity && (k < 0 || best[j] < best[k])) k = j;
    if (k < 0 || best[k] >= goal.c) break;
    seen[k] = 1; const i = k >> 1, p = endP(k);
    // przejście na koniec innego śladu, a stamtąd albo do celu, albo dalej na jego drugi koniec
    for (let j = 0; j < N; j++) {
      const o = j >> 1; if (o === i) continue;
      const g = dist(p, endP(j)); if (g > gap) continue;
      const t = T[o], c = best[k] + ROAD * g, other = j ^ 1;
      if (t.b.d <= reach && c + Math.abs(endM(j) - t.b.m) + ROAD * t.b.d < goal.c) goal = { c: c + Math.abs(endM(j) - t.b.m) + ROAD * t.b.d, i: o, enter: j, prev: k };
      if (c + t.L < best[other]) { best[other] = c + t.L; from[other] = { enter: j, prev: k }; }
    }
  }
  if (goal.c === Infinity && T.some(t => t.a.d <= reach && t.b.d <= reach)) throw new Error('Oba punkty leżą przy tym samym miejscu śladu. Rozsuń je.');
  if (goal.c === Infinity) throw new Error('Zapisane ślady nie łączą tych dwóch punktów. Postaw oba przy tym samym śladzie.');
  const piece = (i, x, y) => { const t = T[i], pts = cut(t.pts, t.cum, Math.min(x, y), Math.max(x, y)); return { name: t.name, pts: x <= y ? pts : pts.reverse(), len: Math.abs(x - y) }; };
  const parts = [], last = T[goal.i];
  if (goal.direct) parts.push(piece(goal.i, last.a.m, last.b.m));
  else {
    parts.push(piece(goal.i, endM(goal.enter), last.b.m));
    for (let k = goal.prev; ;) { const f = from[k], i = k >> 1; if (f.start) { parts.unshift(piece(i, T[i].a.m, endM(k))); break; } parts.unshift(piece(i, endM(f.enter), endM(k))); k = f.prev; }
  }
  const good = parts.filter(x => x.len > 30);
  if (good.reduce((s, x) => s + x.len, 0) < 500) throw new Error('Oba punkty leżą przy tym samym miejscu śladu. Rozsuń je.');
  return { parts: good.map(({ name, pts }) => ({ name, pts })), from: dist(A, good[0].pts[0]), to: dist(B, good.at(-1).pts.at(-1)) };
}

// Ile dni zaproponować: ok. 7,5 h samej jazdy dziennie to już pełny dzień w siodle.
export const suggestDays = (sec, perDay = 7.5) => Math.max(1, Math.min(14, Math.ceil(sec / 3600 / perDay - 0.1)));
