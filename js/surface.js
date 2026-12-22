// surface.js — z czego jest droga pod trasą.
// OpenStreetMap opisuje drogi "tagami", np. highway=track, surface=gravel, tracktype=grade2.
// Pobieramy drogi leżące przy trasie (services.js → waysAlong) i co 50 m szukamy tej,
// po której faktycznie jedziemy: najbliższej i biegnącej w tym samym kierunku.
import { sampleEvery, bearing } from './geo.js';

export const SURF = {
  asfalt: { label: 'asfalt', css: '--tarmac' },
  bruk: { label: 'bruk', css: '--sett' },
  szuter: { label: 'szuter', css: '--gravel' },
  grunt: { label: 'grunt', css: '--dirt' },
  piach: { label: 'piach', css: '--sand' },
  brak: { label: 'brak danych', css: '--nodata' },
};
const GROUP = {
  asfalt: ['asphalt', 'paved', 'concrete', 'concrete:plates', 'concrete:lanes', 'paving_stones', 'chipseal', 'metal', 'wood'],
  bruk: ['sett', 'cobblestone', 'unhewn_cobblestone', 'grass_paver'],
  szuter: ['gravel', 'fine_gravel', 'compacted', 'pebblestone', 'unpaved', 'rock', 'stone'],
  grunt: ['ground', 'dirt', 'earth', 'grass', 'mud', 'clay', 'woodchips', 'soil'],
  piach: ['sand'],
};
const BY_SURFACE = Object.fromEntries(Object.entries(GROUP).flatMap(([g, l]) => l.map(s => [s, g])));
const MAIN = /^(motorway|trunk|primary|secondary|tertiary)(_link)?$/;

// Zwraca {g: grupa, guess: czy to przypuszczenie z rodzaju drogi, a nie wpis o nawierzchni}
export function classify(t = {}) {
  const s = (t.surface || '').split(';')[0].trim();
  if (BY_SURFACE[s]) return { g: BY_SURFACE[s], guess: false };
  if (MAIN.test(t.highway || '')) return { g: 'asfalt', guess: true };
  if (/^grade[12]$/.test(t.tracktype || '')) return { g: 'szuter', guess: true };
  if (/^grade[345]$/.test(t.tracktype || '') || t.highway === 'track') return { g: 'grunt', guess: true };
  return { g: 'brak', guess: false };
}
// Czy OSM wskazuje na ograniczenie wjazdu motocyklem. Najbardziej szczegółowy tag wygrywa.
export function restricted(t = {}) {
  const v = t.motorcycle ?? t.motor_vehicle ?? t.vehicle ?? t.access;
  if (v != null) return /^(no|private|forestry|agricultural|permit|military)$/.test(v);
  return /^(path|footway|bridleway|cycleway|pedestrian|steps)$/.test(t.highway || '');
}

const K = 500; // oczko siatki: 1/500 stopnia (ok. 220 × 140 m)
export function matchSurface(pts, ways, step = 50, maxD = 22) {
  // indeks: w którym oczku siatki leżą które kawałki dróg (żeby nie sprawdzać wszystkich)
  const grid = new Map();
  ways.forEach((w, wi) => {
    for (let i = 0; i < w.pts.length - 1; i++) {
      const a = w.pts[i], b = w.pts[i + 1];
      const y0 = Math.floor(Math.min(a[0], b[0]) * K) - 1, y1 = Math.floor(Math.max(a[0], b[0]) * K) + 1;
      const x0 = Math.floor(Math.min(a[1], b[1]) * K) - 1, x1 = Math.floor(Math.max(a[1], b[1]) * K) + 1;
      if ((y1 - y0) * (x1 - x0) > 4000) continue; // błędna geometria
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
        const k = y + ':' + x; let l = grid.get(k); if (!l) grid.set(k, l = []); l.push([wi, i]);
      }
    }
  });
  const s = sampleEvery(pts, step), marks = [];
  for (let k = 0; k < s.length - 1; k++) {
    const p = [(s[k].p[0] + s[k + 1].p[0]) / 2, (s[k].p[1] + s[k + 1].p[1]) / 2], dir = bearing(s[k].p, s[k + 1].p);
    const c = Math.cos(p[0] * Math.PI / 180);
    let best = null;
    for (const [wi, i] of grid.get(Math.floor(p[0] * K) + ':' + Math.floor(p[1] * K)) || []) {
      const a = ways[wi].pts[i], b = ways[wi].pts[i + 1];
      const x1 = (a[1] - p[1]) * 111320 * c, y1 = (a[0] - p[0]) * 110540, x2 = (b[1] - p[1]) * 111320 * c, y2 = (b[0] - p[0]) * 110540;
      const dx = x2 - x1, dy = y2 - y1, L2 = dx * dx + dy * dy; if (!L2) continue;
      const t = Math.max(0, Math.min(1, -(x1 * dx + y1 * dy) / L2)), d = Math.hypot(x1 + t * dx, y1 + t * dy);
      if (d > maxD) continue;
      let ang = Math.abs(bearing(a, b) - dir) % 180; if (ang > 90) ang = 180 - ang;
      const cost = d + (ang > 40 ? 40 : ang * 0.3); // droga w poprzek = tylko skrzyżowanie
      if (!best || cost < best.cost) best = { cost, wi };
    }
    const tags = best ? ways[best.wi].tags : null, cl = classify(tags || {});
    marks.push({ from: s[k].m, to: s[k + 1].m, g: tags ? cl.g : 'brak', guess: cl.guess, no: tags ? restricted(tags) : false });
  }
  return { runs: smooth(merge(marks, 'g')), totals: totals(marks), guessM: sum(marks.filter(m => m.guess)),
    no: merge(marks, 'no').filter(r => r.no && r.to - r.from >= 150) };
}
const sum = l => l.reduce((a, m) => a + m.to - m.from, 0);
const totals = marks => { const t = {}; marks.forEach(m => t[m.g] = (t[m.g] || 0) + m.to - m.from); return t; };
function merge(list, key) {
  const out = [];
  for (const m of list) { const l = out[out.length - 1]; if (l && l[key] === m[key]) l.to = m.to; else out.push({ ...m }); }
  return out;
}
// Krótkie wtręty (< 200 m) między takimi samymi odcinkami to zwykle skrzyżowanie albo mostek.
function smooth(runs) {
  const r = runs.map(x => ({ ...x }));
  for (let i = 1; i < r.length - 1; i++) if (r[i].to - r[i].from < 200 && r[i - 1].g === r[i + 1].g) r[i].g = r[i - 1].g;
  return merge(r, 'g');
}
