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
