// Testy jednostkowe: uruchom poleceniem  node --test tests/
// Sprawdzają matematykę bez internetu i bez przeglądarki.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as G from '../js/geo.js';
import { splitToLinks, buildLink } from '../js/gmaps.js';

const lublin = [51.2465, 22.5684], zamosc = [50.7231, 23.2520];

test('odległość Lublin–Zamość w linii prostej ≈ 74 km', () => {
  const d = G.dist(lublin, zamosc) / 1000;
  assert.ok(d > 72 && d < 76, `wyszło ${d}`);
});

test('pointAt i slice zachowują długość', () => {
  const line = [lublin, [51.0, 22.9], zamosc];
  const cum = G.cumulative(line);
  const total = cum[cum.length - 1];
  const mid = G.pointAt(line, cum, total / 2);
  assert.ok(Math.abs(G.dist(line[0], mid) - total / 2) < total * 0.05);
  const part = G.slice(line, 10, 30);
  assert.ok(Math.abs(G.length(part) - 20000) < 50, `odcinek ${G.length(part)}`);
});

test('krętość: prosta ≈ 0, zygzak dużo', () => {
  const straight = Array.from({ length: 100 }, (_, i) => [51 + i * 0.001, 22]);
  const zig = Array.from({ length: 400 }, (_, i) => [51 + i * 0.0005, 22 + Math.sin(i / 4) * 0.002]);
  assert.ok(G.curviness(straight) < 1);
  assert.ok(G.curviness(zig) > 60, `zygzak ${G.curviness(zig)}`);
});

test('upraszczanie usuwa punkty na prostej', () => {
  const straight = Array.from({ length: 1000 }, (_, i) => [51 + i * 0.0001, 22 + i * 0.0001]);
  assert.equal(G.simplify(straight, 5).length, 2);
});

test('linki Google: limit punktów i długości', () => {
  const line = Array.from({ length: 2000 }, (_, i) => [51 + i * 0.002, 22 + Math.sin(i / 50) * 0.05]);
  const links = splitToLinks(line, 80, 9);
  assert.ok(links.length >= 5);
  for (const l of links) {
    const u = new URL(l.url);
    assert.equal(u.searchParams.get('api'), '1');
    assert.equal(u.searchParams.get('waypoints').split('|').length, 9);
    assert.ok(l.url.length < 2048, `długość ${l.url.length}`);
  }
  assert.ok(Math.abs(links.at(-1).toKm - G.length(line) / 1000) < 0.01);
  assert.ok(buildLink(lublin, zamosc).includes('origin=51.24650%2C22.56840'));
});

test('planowanie tankowania', () => {
  // zasięg 250 km, trasa 600 km, stacje co jakiś czas
  const r = G.planStops([50, 200, 240, 400, 470, 560], 600, 250);
  assert.deepEqual(r.stops, [240, 470]);
  assert.equal(r.gaps.length, 0);
  const g = G.planStops([100, 500], 700, 250);
  assert.deepEqual(g.gaps, [{ from: 100, to: 500 }]); // dziura 400 km > zasięg 250
});

test('najbliższy punkt na linii: stacja obok środka odcinka', () => {
  const line = [[51.0, 22.0], [51.0, 22.2]]; // ok. 14 km na wschód
  const n = G.nearestOnLine(line, [51.005, 22.1]);
  assert.equal(n.i, 0);
  assert.ok(Math.abs(n.d - 556) < 15, `odległość ${n.d}`);
  assert.ok(Math.abs(n.along - G.dist(line[0], line[1]) / 2) < 50, `wzdłuż ${n.along}`);
});

test('prostokąty wzdłuż trasy obejmują całą linię z zapasem', async () => {
  const { routeBoxes } = await import('../js/services.js');
  const line = Array.from({ length: 101 }, (_, i) => [51 + i * 0.018, 22]); // ~200 km co 2 km
  const boxes = routeBoxes(line, 1500, 40);
  assert.ok(boxes.length >= 5 && boxes.length <= 6, `boksów ${boxes.length}`);
  for (const p of line) assert.ok(boxes.some(([s, w, n, e]) => p[0] >= s && p[0] <= n && p[1] >= w && p[1] <= e));
  assert.ok(boxes[0][0] < 51 - 0.01, 'zapas na promień');
});

test('bardzo kręta: łuki liczą się, skrzyżowania 90° nie', () => {
  const zig = Array.from({ length: 400 }, (_, i) => [51 + i * 0.0005, 22 + Math.sin(i / 6) * 0.002]);
  const grid = [[51, 22], [51.01, 22], [51.01, 22.01], [51.02, 22.01], [51.02, 22.02], [51.03, 22.02]]; // schodki 90°
  assert.ok(G.bendiness(zig) > 20, `łuki ${G.bendiness(zig)}`);
  assert.ok(G.bendiness(grid) < 10, `schodki ${G.bendiness(grid)}`);
});

test('wykrywanie jazdy tam i z powrotem', () => {
  const there = Array.from({ length: 100 }, (_, i) => [51 + i * 0.001, 22]);
  const back = [...there, ...there.slice().reverse()];
  assert.ok(G.selfOverlap(there) < 0.01);
  assert.ok(G.selfOverlap(back, 0) > 0.3, `${G.selfOverlap(back, 0)}`);
  assert.ok(G.selfOverlap(back) < 0.01, "krótki wyjazd i powrót przy starcie pętli jest OK");
});

test('punkty objazdu leżą z boku odcinka', () => {
  const a = [51, 22], b = [51, 23]; // ~70 km na wschód
  const v = G.detourVariant([a, b], G.rng(1));
  assert.equal(v.length, 4); // start, 2 objazdy, meta
  for (const p of v.slice(1, -1)) assert.ok(Math.abs(p[0] - 51) > 0.02, 'przesunięty na N/S');
  const left = G.sidePoint(a, b, 0.5, 10000);
  assert.ok(left[0] > 51.08 && left[0] < 51.1, `lewo = północ ${left}`);
});

test('edytor: sklejanie, dzielenie i wycinanie odcinków', () => {
  const road = { type: 'road', name: 'dojazd', pts: [[51, 22], [51, 22.1]] };          // ~7 km
  const track = { type: 'track', name: 'TET', pts: [[51, 22.1], [51, 22.3]] };          // ~14 km
  const c = G.composeSegments([road, track]);
  const L1 = G.dist(road.pts[0], road.pts[1]), L2 = G.dist(track.pts[0], track.pts[1]);
  assert.equal(c.pts.length, 3, 'wspólny punkt nie jest dublowany');
  assert.ok(Math.abs(c.bounds[1].from - L1) < 1 && Math.abs(c.bounds[1].to - L1 - L2) < 1);
  const [a, b] = G.splitSegmentsAt([road, track], L1 + 5000);
  assert.equal(a.length, 2); assert.equal(b.length, 1); assert.equal(b[0].type, 'track');
  assert.ok(Math.abs(G.length(b[0].pts) - (L2 - 5000)) < 20);
  const cut = G.sliceSegments([road, track], 3000, L1 + 3000);
  assert.deepEqual(cut.map(s => s.type), ['road', 'track']);
  assert.ok(Math.abs(cut.reduce((s, x) => s + G.length(x.pts), 0) - L1) < 20);
  // czas: asfalt 70 km/h, teren 35 km/h
  const t = G.timeAt(c.bounds, c.bounds[1].to, 70, 35);
  assert.ok(Math.abs(t - (L1 / (70 / 3.6) + L2 / (35 / 3.6))) < 1);
});

test('łączenia: wycięcie "wąsa" (dojazd za daleko i powrót tą samą drogą)', () => {
  // dojazd jedzie na wschód do 22.10, a ślad TET zaczyna się na 22.09 i... najpierw wraca na zachód do 22.09? nie —
  // tu: dojazd kończy 700 m ZA początkiem śladu, a ślad zaczyna się w punkcie, przez który dojazd już przejechał.
  const road = Array.from({ length: 21 }, (_, i) => [51, 22 + i * 0.005]);         // 22.000 → 22.100
  const track = [[51, 22.09], [51.01, 22.09], [51.02, 22.09], [51.03, 22.09]];        // start na 22.09, potem na północ
  const r = G.joinSpur(road, track);
  assert.ok(r.removed > 600 && r.removed < 1600, `wycięto ${r.removed}`);
  assert.ok(G.dist(r.a[r.a.length - 1], r.b[0]) < 40, 'koniec dojazdu = początek śladu');
  // wąs "tam i z powrotem" po tej samej drodze
  const out = Array.from({ length: 11 }, (_, i) => [51, 22 + i * 0.005]);            // do 22.05
  const back = [[51, 22.05], [51, 22.045], [51, 22.04], [51, 22.035], [51, 22.03], [51.01, 22.03], [51.02, 22.03]];
  const r2 = G.joinSpur(out, back);
  assert.ok(G.dist(r2.a[r2.a.length - 1], [51, 22.03]) < 40, 'nawrót usunięty');
  // brak wąsa — nic nie zmieniamy
  const r3 = G.joinSpur([[51, 22], [51, 22.01]], [[51, 22.01], [51.01, 22.01]]);
  assert.equal(r3.removed, 0);
});

test('łączenia: zjazdów na stację nie ruszamy; powtórzone odcinki są wykrywane', () => {
  const t1 = { type: 'track', name: 'TET', pts: [[51, 22], [51, 22.05]] };
  const det = { type: 'road', name: 'Zjazd na stację: Orlen', pts: [[51, 22.05], [51.003, 22.05], [51, 22.05]] };
  const t2 = { type: 'track', name: 'TET', pts: [[51, 22.05], [51, 22.1]] };
  const c = G.cleanJoins([t1, det, t2]);
  assert.equal(c.removed, 0);
  const there = Array.from({ length: 60 }, (_, i) => [51 + i * 0.001, 22]);
  const loop = [...there, [51.06, 22.01], [51.07, 22.02], ...there.slice().reverse()];
  const rep = G.repeatedStretches(loop);
  assert.ok(rep.length >= 1 && rep[0].toKm - rep[0].fromKm > 4, JSON.stringify(rep));
});
