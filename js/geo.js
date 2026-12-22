// geo.js — czysta matematyka na współrzędnych (bez sieci, bez mapy).
// Punkt trasy to tablica [lat, lon] albo [lat, lon, ele].
// Wszystko tu jest "czystymi funkcjami": to samo wejście = to samo wyjście,
// dlatego łatwo to przetestować (patrz tests/).

const R = 6371000; // promień Ziemi w metrach
const rad = d => d * Math.PI / 180;
const deg = r => r * 180 / Math.PI;

// Odległość po kuli ziemskiej między dwoma punktami (wzór haversine), w metrach.
export function dist(a, b) {
  const dLat = rad(b[0] - a[0]);
  const dLon = rad(b[1] - a[1]);
  const s = Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(a[0])) * Math.cos(rad(b[0])) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}

// Kierunek (azymut) z punktu a do b, w stopniach 0–360.
export function bearing(a, b) {
  const y = Math.sin(rad(b[1] - a[1])) * Math.cos(rad(b[0]));
  const x = Math.cos(rad(a[0])) * Math.sin(rad(b[0])) -
    Math.sin(rad(a[0])) * Math.cos(rad(b[0])) * Math.cos(rad(b[1] - a[1]));
  return (deg(Math.atan2(y, x)) + 360) % 360;
}

// Skumulowany dystans: cum[i] = metry od startu do punktu i.
export function cumulative(pts) {
  const cum = new Float64Array(pts.length);
  for (let i = 1; i < pts.length; i++) cum[i] = cum[i - 1] + dist(pts[i - 1], pts[i]);
  return cum;
}

export function length(pts) {
  const c = cumulative(pts);
  return c.length ? c[c.length - 1] : 0;
}

// Suma podjazdów (m). Wygładzamy szum GPS progiem 3 m.
export function ascent(pts) {
  let up = 0, ref = null;
  for (const p of pts) {
    if (p[2] == null || isNaN(p[2])) continue;
    if (ref == null) { ref = p[2]; continue; }
    const d = p[2] - ref;
    if (d > 3) { up += d; ref = p[2]; } else if (d < -3) ref = p[2];
  }
  return up;
}

// Punkt leżący dokładnie `m` metrów od startu (interpolacja liniowa).
export function pointAt(pts, cum, m) {
  if (m <= 0) return pts[0];
  const last = pts.length - 1;
  if (m >= cum[last]) return pts[last];
  let lo = 0, hi = last;
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (cum[mid] < m) lo = mid; else hi = mid; }
  const seg = cum[hi] - cum[lo] || 1;
  const t = (m - cum[lo]) / seg;
  return [pts[lo][0] + (pts[hi][0] - pts[lo][0]) * t, pts[lo][1] + (pts[hi][1] - pts[lo][1]) * t];
}

// Próbki co `step` metrów (zawsze z początkiem i końcem). Zwraca [{p, m}].
export function sampleEvery(pts, step) {
  const cum = cumulative(pts);
  const total = cum[cum.length - 1] || 0;
  const out = [];
  for (let m = 0; m < total; m += step) out.push({ p: pointAt(pts, cum, m), m });
  out.push({ p: pts[pts.length - 1], m: total });
  return out;
}

// Wycięcie odcinka trasy od km `fromKm` do km `toKm`.
export function slice(pts, fromKm, toKm) {
  const cum = cumulative(pts);
  const a = fromKm * 1000, b = toKm * 1000;
  const out = [pointAt(pts, cum, a)];
  for (let i = 0; i < pts.length; i++) if (cum[i] > a && cum[i] < b) out.push(pts[i]);
  out.push(pointAt(pts, cum, b));
  return out;
}

// Upraszczanie linii algorytmem Douglasa-Peuckera.
// Usuwa punkty, które odbiegają od prostej o mniej niż `tol` metrów.
// Po co? Plik TET ma dziesiątki tysięcy punktów — mapa i eksport działają szybciej.
export function simplify(pts, tol) {
  if (pts.length < 3) return pts.slice();
  const keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  const stack = [[0, pts.length - 1]];
  // Rzut na płaszczyznę lokalną (wystarczająco dokładny dla krótkich odcinków).
  const k = Math.cos(rad(pts[0][0]));
  const xy = pts.map(p => [p[1] * 111320 * k, p[0] * 110540]);
  while (stack.length) {
    const [s, e] = stack.pop();
    let maxD = 0, idx = -1;
    const [x1, y1] = xy[s], [x2, y2] = xy[e];
    const dx = x2 - x1, dy = y2 - y1, L2 = dx * dx + dy * dy || 1e-9;
    for (let i = s + 1; i < e; i++) {
      const [x, y] = xy[i];
      let t = ((x - x1) * dx + (y - y1) * dy) / L2;
      t = Math.max(0, Math.min(1, t));
      const d = Math.hypot(x - (x1 + t * dx), y - (y1 + t * dy));
      if (d > maxD) { maxD = d; idx = i; }
    }
    if (maxD > tol && idx > 0) { keep[idx] = 1; stack.push([s, idx], [idx, e]); }
  }
  return pts.filter((_, i) => keep[i]);
}

// "Krętość" trasy: suma zmian kierunku (stopnie) na kilometr.
// Liczymy na trasie przepróbkowanej co 50 m, żeby gęstość punktów nie zawyżała wyniku.
// Orientacyjnie: autostrada ~5–15°/km, zwykła krajówka ~20–40, kręta droga lokalna 60+.
export function curviness(pts) {
  const total = length(pts);
  if (total < 500) return 0;
  const s = sampleEvery(pts, 50).map(o => o.p);
  let sum = 0;
  for (let i = 2; i < s.length; i++) {
    const b1 = bearing(s[i - 2], s[i - 1]), b2 = bearing(s[i - 1], s[i]);
    let d = Math.abs(b2 - b1); if (d > 180) d = 360 - d;
    if (d < 120) sum += d; // ostre "zawrotki" to zwykle artefakty, pomijamy
  }
  return sum / (total / 1000);
}

// Najbliższy punkt trasy do punktu q: zwraca {i, d} (indeks i odległość w m).
// Liniowo, ale na uproszczonej trasie to szybkie.
export function nearest(pts, q) {
  let best = { i: 0, d: Infinity };
  for (let i = 0; i < pts.length; i++) {
    const d = dist(pts[i], q);
    if (d < best.d) best = { i, d };
  }
  return best;
}

// Najbliższy punkt NA ODCINKACH linii (dokładniej niż najbliższy wierzchołek).
// Zwraca {i, along, d}: indeks początku odcinka, metry wzdłuż odcinka, odległość od linii.
export function nearestOnLine(pts, q) {
  const k = Math.cos(rad(q[0]));
  const X = p => (p[1] - q[1]) * 111320 * k, Y = p => (p[0] - q[0]) * 110540;
  let best = { i: 0, along: 0, d: Infinity };
  for (let i = 0; i < pts.length - 1; i++) {
    const x1 = X(pts[i]), y1 = Y(pts[i]), x2 = X(pts[i + 1]), y2 = Y(pts[i + 1]);
    const dx = x2 - x1, dy = y2 - y1, L2 = dx * dx + dy * dy;
    const t = L2 ? Math.max(0, Math.min(1, -(x1 * dx + y1 * dy) / L2)) : 0;
    const d = Math.hypot(x1 + t * dx, y1 + t * dy);
    if (d < best.d) best = { i, along: t * Math.sqrt(L2), d };
  }
  if (pts.length === 1) best.d = dist(pts[0], q);
  return best;
}

export function bounds(pts) {
  let s = 90, w = 180, n = -90, e = -180;
  for (const p of pts) { s = Math.min(s, p[0]); n = Math.max(n, p[0]); w = Math.min(w, p[1]); e = Math.max(e, p[1]); }
  return [[s, w], [n, e]];
}

export const km = m => (m / 1000).toFixed(m < 10000 ? 1 : 0);
export function hhmm(sec) {
  const h = Math.floor(sec / 3600), m = Math.round((sec % 3600) / 60);
  return `${h} h ${String(m).padStart(2, '0')} min`;
}

// Gdzie tankować: od startu (pełny bak) wybieramy NAJDALSZĄ stację w zasięgu — tzw. algorytm zachłanny.
export function planStops(stationsKm, totalKm, range) {
  const stops = [], gaps = [];
  let pos = 0;
  const s = [...stationsKm].sort((a, b) => a - b);
  while (pos + range < totalKm) {
    const reach = s.filter(k => k > pos + 0.5 && k <= pos + range);
    if (!reach.length) {
      const next = s.find(k => k > pos);
      gaps.push({ from: pos, to: next ?? totalKm });
      if (next == null) break;
      pos = next; stops.push(next); continue;
    }
    pos = reach[reach.length - 1]; stops.push(pos);
  }
  return { stops, gaps };
}


// ---------------- TRASA "BARDZO KRĘTA" ----------------
// Krętość "przyjemna": liczymy tylko łagodne i średnie łuki (2–45° na 50 m).
// Ostre skręty na skrzyżowaniach (np. 90° w wiosce) NIE podbijają wyniku,
// bo to nie są zakręty, które daje się "przejechać" — to tylko zmiana ulicy.
export function bendiness(pts) {
  const total = length(pts);
  if (total < 500) return 0;
  const s = sampleEvery(pts, 50).map(o => o.p);
  // zmiany kierunku ze znakiem (+ w prawo, − w lewo) między kolejnymi krokami 50 m
  const ch = [];
  for (let i = 2; i < s.length; i++) {
    let d = bearing(s[i - 1], s[i]) - bearing(s[i - 2], s[i - 1]);
    if (d > 180) d -= 360; if (d < -180) d += 360;
    ch.push(d);
  }
  let sum = 0;
  for (let i = 0; i < ch.length; i++) {
    // skręt "skrzyżowaniowy": > 55° na ~150 m (3 kroki) — pomijamy cały
    const win = (ch[i - 1] || 0) + ch[i] + (ch[i + 1] || 0);
    if (Math.abs(win) > 55) continue;
    const d = Math.abs(ch[i]);
    if (d >= 2) sum += d;
  }
  return sum / (total / 1000);
}

// Jaka część trasy to "jazda tam i z powrotem" tą samą drogą (0–1).
// Punkty pośrednie postawione obok drogi potrafią wymusić taki ślepy zaułek — odrzucamy to.
// `ends` m: wspólny wyjazd/powrót przy starcie pętli (np. przez miasto) nie jest błędem.
export function selfOverlap(pts, ends = 15000) {
  const s = sampleEvery(pts, 100);
  if (s.length < 30) return 0;
  const total = s[s.length - 1].m;
  // siatka ~100 m: zapamiętujemy, gdzie (który metr trasy) już byliśmy
  const cell = p => `${Math.round(p[0] * 900)}:${Math.round(p[1] * 600)}`;
  const seen = new Map();
  let dup = 0;
  for (const { p, m } of s) {
    const c = cell(p), first = seen.get(c);
    if (first != null && m - first > 1500 && !(first < ends && m > total - ends)) dup++;
    else if (first == null) seen.set(c, m);
  }
  return dup / s.length;
}

// Prosty generator liczb pseudolosowych z ziarnem — ten sam "seed" daje te same warianty.
export function rng(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

// Punkt przesunięty w bok od odcinka a→b: w miejscu `frac` długości, o `offM` metrów (+ w lewo, − w prawo).
export function sidePoint(a, b, frac, offM) {
  const k = Math.cos(rad((a[0] + b[0]) / 2));
  const ax = a[1] * 111320 * k, ay = a[0] * 110540, bx = b[1] * 111320 * k, by = b[0] * 110540;
  const dx = bx - ax, dy = by - ay, L = Math.hypot(dx, dy) || 1;
  const px = ax + dx * frac - dy / L * offM, py = ay + dy * frac + dx / L * offM;
  return [py / 110540, px / (111320 * k)];
}

// Wariant trasy z "objazdami": dla każdego odcinka dłuższego niż 12 km dokładamy
// 1–2 punkty z boku. Zwraca nową listę punktów [lat, lon] do wyznaczenia trasy.
export function detourVariant(wps, rand, spread = 0.18) {
  const out = [wps[0]];
  for (let i = 1; i < wps.length; i++) {
    const a = wps[i - 1], b = wps[i], L = dist(a, b);
    if (L > 12000) {
      const n = L > 60000 ? 2 : 1;
      for (let j = 1; j <= n; j++) {
        const frac = j / (n + 1) + (rand() - 0.5) * 0.15;
        const off = (rand() < 0.5 ? -1 : 1) * L * spread * (0.4 + rand() * 0.8);
        out.push(sidePoint(a, b, frac, Math.sign(off) * Math.min(Math.abs(off), 25000)));
      }
    }
    out.push(b);
  }
  return out;
}

// ---------------- TRASA Z ODCINKÓW (edytor) ----------------
// Trasa = lista odcinków: {type: 'track' (teren, ślad GPX) | 'road' (asfalt), name, pts}.
// Dzięki temu można np. dołożyć dojazd asfaltem albo zjazd na stację w środku śladu.

// Skleja odcinki w jedną linię. Zwraca {pts, bounds:[{type, name, from, to}]} (from/to w metrach).
export function composeSegments(segs) {
  const pts = [], bounds = [];
  let m = 0;
  for (const s of segs) {
    if (!s.pts || s.pts.length < 2) continue;
    let add = s.pts;
    if (pts.length) {
      const gap = dist(pts[pts.length - 1], add[0]);
      if (gap < 30) add = add.slice(1); else m += gap; // drobną szczelinę pomijamy, większą liczymy jako prostą
    }
    const from = m;
    for (let i = 0; i < add.length; i++) {
      if (pts.length) m += dist(pts[pts.length - 1], add[i]);
      pts.push(add[i]);
    }
    const b = { type: s.type, name: s.name, from, to: m };
    for (const k of ['kind', 'v', 'leg']) if (s[k] != null) b[k] = s[k]; // rodzaj drogi, prędkość, etap
    bounds.push(b);
  }
  return { pts, bounds };
}

// Dzieli listę odcinków w miejscu `m` metrów od startu → [przed, po].
export function splitSegmentsAt(segs, m) {
  const before = [], after = [];
  let acc = 0, prev = null;
  for (const s of segs) {
    // przerwa między odcinkami (≥ 30 m) liczy się do kilometrażu tak samo jak w composeSegments
    if (prev && s.pts?.length) { const gap = dist(prev, s.pts[0]); if (gap >= 30) acc += gap; }
    if (s.pts?.length) prev = s.pts[s.pts.length - 1];
    const L = length(s.pts);
    if (acc + L <= m) before.push(s);
    else if (acc >= m) after.push(s);
    else {
      const local = m - acc;
      before.push({ ...s, pts: slice(s.pts, 0, local / 1000) });
      after.push({ ...s, pts: slice(s.pts, local / 1000, L / 1000) });
    }
    acc += L;
  }
  return [before.filter(s => s.pts.length > 1), after.filter(s => s.pts.length > 1)];
}

// Wycina fragment od a do b metrów (a < b), zachowując typy odcinków.
export function sliceSegments(segs, a, b) {
  const [, rest] = splitSegmentsAt(segs, a);
  const [mid] = splitSegmentsAt(rest, b - a);
  return mid;
}

// Prędkość (km/h) na odcinku. `b.v` to średnia z mapy dróg (zna autostrady, miasta i serpentyny).
// Droga „szybka”: wierzymy mapie (do 120 km/h). Pozostały asfalt: Twoja prędkość z ustawień,
// ale nie więcej, niż pozwala droga. Teren: zawsze prędkość z ustawień.
export function speedOf(b, vRoad, vOff) {
  if (b.type === 'track') return vOff;
  return b.kind === 'fast' ? Math.min(120, b.v || vRoad) : Math.min(vRoad, b.v || vRoad);
}

// Czas przejazdu (s) od startu do metra `m`, przy różnych prędkościach na asfalcie i w terenie.
export function timeAt(bounds, m, vRoad, vOff) {
  let t = 0;
  for (const b of bounds) {
    const v = speedOf(b, vRoad, vOff) / 3.6; // km/h → m/s
    if (m <= b.from) break;
    t += (Math.min(m, b.to) - b.from) / v;
  }
  return t;
}

// ---------------- CZYSZCZENIE ŁĄCZEŃ ODCINKÓW ----------------
// Silnik tras kończy dojazd na NAJBLIŻSZEJ DRODZE, a nie dokładnie na początku śladu TET.
// Wtedy na łączeniu powstaje "wąs": trasa jedzie kawałek za daleko i wraca tą samą drogą
// albo przeskakuje prostą kreską. W nawigacji wygląda to jak dziwna pętla lub nawrót.
// joinSpur szuka na styku odcinków a→b takiego wycieczkowego kawałka (łącznie do `maxLen` m),
// który wraca w to samo miejsce (≤ `tol` m), i go wycina.
export function joinSpur(a, b, maxLen = 4000, tol = 30) {
  const tailLen = [0]; // tailLen[k] = długość a od punktu (a.length-1-k) do końca
  for (let k = 1; k < a.length; k++) {
    const L = tailLen[k - 1] + dist(a[a.length - k], a[a.length - 1 - k]);
    if (L > maxLen) break; tailLen.push(L);
  }
  const headLen = [0];
  for (let k = 1; k < b.length; k++) {
    const L = headLen[k - 1] + dist(b[k - 1], b[k]);
    if (L > maxLen) break; headLen.push(L);
  }
  const gap = dist(a[a.length - 1], b[0]);
  let best = null;
  for (let ka = 0; ka < tailLen.length; ka++) {
    const i = a.length - 1 - ka;
    for (let j = 0; j < headLen.length; j++) {
      const removed = tailLen[ka] + headLen[j] + gap;
      if (removed < 40 || removed > maxLen) continue;
      if (dist(a[i], b[j]) > tol) continue;
      if (!best || removed > best.removed) best = { i, j, removed };
    }
  }
  if (!best) return { a, b, removed: 0 };
  return { a: a.slice(0, best.i + 1), b: b.slice(best.j), removed: best.removed };
}

// Czyści wszystkie łączenia. Odcinków "zjazd" (do stacji/punktu i z powrotem) nie ruszamy:
// tam jazda tam i z powrotem jest celowa.
export function cleanJoins(segs, maxLen = 4000) {
  const out = segs.map(s => ({ ...s, pts: s.pts.slice() }));
  let total = 0;
  const isDetour = s => /^zjazd/i.test(s.name || '');
  for (let k = 1; k < out.length; k++) {
    const A = out[k - 1], B = out[k];
    if (isDetour(A) || isDetour(B) || A.pts.length < 2 || B.pts.length < 2) continue;
    const r = joinSpur(A.pts, B.pts, maxLen);
    if (r.removed && r.a.length > 1 && r.b.length > 1) { A.pts = r.a; B.pts = r.b; total += r.removed; }
  }
  return { segs: out, removed: total };
}

// Gdzie trasa przejeżdża drugi raz po tym samym miejscu (np. dojazd i powrót tą samą drogą).
// Zwraca listę zakresów km drugiego przejazdu, scalonych, dłuższych niż `minKm`.
export function repeatedStretches(pts, minKm = 0.5) {
  const s = sampleEvery(pts, 100);
  const cell = p => `${Math.round(p[0] * 900)}:${Math.round(p[1] * 600)}`;
  const seen = new Map(), hits = [];
  for (const { p, m } of s) {
    const c = cell(p), first = seen.get(c);
    if (first != null && m - first > 1500) hits.push(m); else if (first == null) seen.set(c, m);
  }
  const out = [];
  for (const m of hits) {
    const last = out[out.length - 1];
    if (last && m - last.to <= 300) last.to = m; else out.push({ from: m, to: m });
  }
  return out.filter(r => (r.to - r.from) / 1000 >= minKm).map(r => ({ fromKm: r.from / 1000, toKm: r.to / 1000 }));
}

// ---------------- PRZECIĄGANIE TRASY I PĘTLE ----------------
// Punkt odległy o `d` metrów od p w kierunku `brg` (stopnie, 0 = północ).
export function destination(p, brg, d) {
  const a = d / R, b = rad(brg), la = rad(p[0]), lo = rad(p[1]);
  const la2 = Math.asin(Math.sin(la) * Math.cos(a) + Math.cos(la) * Math.sin(a) * Math.cos(b));
  const lo2 = lo + Math.atan2(Math.sin(b) * Math.sin(a) * Math.cos(la), Math.cos(a) - Math.sin(la) * Math.sin(la2));
  return [deg(la2), deg(lo2)];
}

// Trasa przez punkty pośrednie potrafi wjechać w ślepą drogę i zawrócić. Znamy długości
// odcinków między punktami (`legs`, metry), więc tniemy w tych miejscach i usuwamy nawroty.
export function cleanVias(pts, legs, maxLen = 6000) {
  if (!legs || legs.length < 2) return pts;
  const cum = cumulative(pts), total = cum[cum.length - 1], sum = legs.reduce((a, b) => a + b, 0) || 1;
  const parts = []; let from = 0, acc = 0;
  for (let k = 0; k < legs.length; k++) {
    acc += legs[k];
    const to = k === legs.length - 1 ? total : acc / sum * total;
    if (to - from > 1) parts.push(slice(pts, from / 1000, to / 1000));
    from = to;
  }
  let out = parts[0] || pts;
  for (let k = 1; k < parts.length; k++) {
    const r = joinSpur(out, parts[k], maxLen);
    out = r.a.concat(dist(r.a[r.a.length - 1], r.b[0]) < 1 ? r.b.slice(1) : r.b);
  }
  return out;
}

// Pętla o zadanej długości: stawiamy punkty na okręgu, który przechodzi przez start,
// a środek ma w wybranym kierunku. Drogi są dłuższe niż łuk okręgu ok. 1,35 raza,
// dlatego obwód bierzemy odpowiednio mniejszy (potem `scale` poprawia go po pierwszym pomiarze).
export function loopPoints(start, targetM, brg, rand, scale = 1) {
  const radius = targetM / 1.35 / (2 * Math.PI) * scale;
  const center = destination(start, brg, radius);
  const n = targetM < 120000 ? 3 : targetM < 300000 ? 4 : 5;
  const dir = rand() < 0.5 ? 1 : -1;
  const mid = [];
  for (let j = 1; j <= n; j++) {
    const ang = brg + 180 + dir * (j * 360 / (n + 1) + (rand() - 0.5) * 24);
    mid.push(destination(center, ang, radius * (0.85 + rand() * 0.3)));
  }
  return [start, ...mid, start];
}

// Fragment trasy, który przeliczamy po przeciągnięciu: im dalej odciągnięto linię,
// tym większe okno, ale nigdy poza odcinek [from, to]. Reszta trasy zostaje bez zmian.
export function dragWindow(m, pullM, from, to) {
  const half = Math.min(40000, Math.max(3000, pullM * 1.6 + 1500));
  return [Math.max(from, m - half), Math.min(to, m + half)];
}

// Jaka część linii a biegnie po linii b (0–1), z dokładnością ok. 100 m.
export function sharedWith(a, b) {
  const cell = (y, x) => `${y}:${x}`, set = new Set();
  for (const { p } of sampleEvery(b, 60)) {
    const y = Math.round(p[0] * 1100), x = Math.round(p[1] * 700);
    for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) set.add(cell(y + i, x + j));
  }
  const s = sampleEvery(a, 100);
  return s.filter(({ p }) => set.has(cell(Math.round(p[0] * 1100), Math.round(p[1] * 700)))).length / s.length;
}

// Wycięcie fragmentu od a do b metrów, gdy mamy już policzone `cum` — bez liczenia odległości od nowa.
export function cut(pts, cum, a, b) {
  const out = [pointAt(pts, cum, a)];
  let lo = 0, hi = pts.length; while (lo < hi) { const mid = (lo + hi) >> 1; if (cum[mid] <= a) lo = mid + 1; else hi = mid; }
  for (let i = lo; i < pts.length && cum[i] < b; i++) out.push(pts[i]);
  out.push(pointAt(pts, cum, b));
  return out;
}
