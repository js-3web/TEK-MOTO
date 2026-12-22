import test from 'node:test';
import assert from 'node:assert/strict';
import * as G from '../js/geo.js';
import * as P from '../js/stages.js';
import { packRoute, unpackRoute } from '../js/share.js';

const W = (lat, lon, leg) => ({ lat, lon, name: `p${lat}`, leg });
const line = (a, b, n = 40) => Array.from({ length: n }, (_, i) => [a[0] + (b[0] - a[0]) * i / (n - 1), a[1] + (b[1] - a[1]) * i / (n - 1)]);
const seg = (a, b, extra = {}) => ({ type: 'road', kind: P.legType(b), v: 90, name: 'x', pts: line([a.lat, a.lon], [b.lat, b.lon]), leg: P.legKey(a, b), ...extra });

test('etapy: zmiana jednego nie rusza pozostałych, także ręcznych poprawek', () => {
  const w = [W(50, 20), W(49, 19, 'fast'), W(48, 18, 'very'), W(47, 17, 'scenic')];
  const s = [seg(w[0], w[1]), { type: 'road', name: 'Zjazd na stację', pts: [...line([49.5, 19.5], [49.5, 19.52]), ...line([49.5, 19.52], [49.5, 19.5])] }, seg(w[0], w[1], { name: 'po stacji' }), seg(w[1], w[2]), seg(w[2], w[3])];
  s[0].pts = line([50, 20], [49.5, 19.5]); s[2].pts = line([49.5, 19.5], [49, 19]);
  w[2].leg = 'fast'; const key = P.legKey(w[1], w[2]), neu = [seg(w[1], w[2], { name: 'nowy' })];
  assert.equal(P.buildStages(w, s, () => null), null); // brakuje etapu
  const out = P.buildStages(w, s, k => k === key ? neu : null);
  assert.deepEqual(out.map(x => x.name), ['x', 'Zjazd na stację', 'po stacji', 'nowy', 'x']);
});
test('etapy: powrót na końcu zostaje, a wycięta połowa etapu wymaga nowej trasy', () => {
  const w = [W(50, 20), W(49, 19), W(48, 18)], home = { type: 'road', name: 'Powrót', pts: line([48, 18], [50, 20]) };
  const s = [seg(w[0], w[1]), seg(w[1], w[2]), home];
  assert.equal(P.buildStages(w, s, () => null).at(-1).name, 'Powrót');
  const longer = [...w, W(47, 17)]; // nowy punkt za powrotem: powrót w środku trasy nie ma sensu
  assert.ok(!P.buildStages(longer, s, k => k === P.legKey(longer[2], longer[3]) ? [seg(longer[2], longer[3])] : null).some(x => x.name === 'Powrót'));
  s[0].pts = s[0].pts.slice(20); assert.equal(P.buildStages(w, s, () => null), null);
});
test('teren: po jednym śladzie, w obie strony', () => {
  const t = [{ name: 'A', pts: line([45, 10], [44, 10], 200) }];
  const r = P.trackLeg([44.8, 10.01], [44.3, 10.01], t); assert.equal(r.parts.length, 1);
  assert.ok(Math.abs(G.length(r.parts[0].pts) - 55600) < 300); assert.ok(r.from < 900 && r.to < 900);
  const back = P.trackLeg([44.3, 10], [44.8, 10], t); assert.ok(back.parts[0].pts[0][0] < back.parts[0].pts.at(-1)[0]);
});
test('teren: łączy kolejne ślady i omija dłuższą drogę', () => {
  const t = [{ name: 'A', pts: line([45, 10], [44.5, 10]) }, { name: 'C', pts: line([44, 10], [44.499, 10]) }, // C narysowany w odwrotną stronę
    { name: 'objazd', pts: [...line([44.5, 10], [44.5, 12]), ...line([44.5, 12], [44, 10])] }];
  const r = P.trackLeg([44.9, 10], [44.1, 10], t);
  assert.deepEqual(r.parts.map(p => p.name), ['A', 'C']);
  assert.ok(G.dist(r.parts[0].pts.at(-1), r.parts[1].pts[0]) < 200);
  assert.ok(r.parts[1].pts[0][0] > r.parts[1].pts.at(-1)[0]);
});
test('teren: jasne komunikaty, gdy się nie da', () => {
  const t = [{ name: 'A', pts: line([45, 10], [44.5, 10]) }, { name: 'B', pts: line([42, 10], [41, 10]) }];
  assert.throws(() => P.trackLeg([45, 10], [44, 10], []), /Wczytaj plik/);
  assert.throws(() => P.trackLeg([52, 21], [44.6, 10], t), /Początek etapu jest \d+ km/);
  assert.throws(() => P.trackLeg([44.9, 10], [41.5, 10], t), /nie łączą/);
  assert.throws(() => P.trackLeg([44.9, 10], [44.901, 10], t), /Rozsuń/);
});
test('czas: autostrada wg mapy dróg, kręta nie szybciej niż w ustawieniach, teren wg ustawień', () => {
  assert.equal(G.speedOf({ type: 'road', kind: 'fast', v: 98 }, 70, 35), 98);
  assert.equal(G.speedOf({ type: 'road', kind: 'very', v: 98 }, 70, 35), 70);
  assert.equal(G.speedOf({ type: 'road', kind: 'very', v: 55 }, 70, 35), 55);
  assert.equal(G.speedOf({ type: 'track', kind: 'track', v: 98 }, 70, 35), 35);
  assert.equal(G.speedOf({ type: 'road' }, 70, 35), 70); // trasy zapisane w starszej wersji
  assert.equal(P.suggestDays(5 * 3600), 1); assert.equal(P.suggestDays(20 * 3600), 3); assert.equal(P.suggestDays(1e7), 14);
});
test('wysyłanie QR/linkiem: etapy wracają z kluczami, a złe dane są odrzucane', async () => {
  const w = [W(50.123456, 20.1), W(49, 19, 'fast'), W(48, 18, 'track')], r = { name: 'Włochy', segments: [seg(w[0], w[1]), seg(w[1], w[2], { type: 'track' })], plan: w };
  const o = await unpackRoute(await packRoute(r));
  assert.deepEqual(o.plan.map(x => x.leg), [undefined, 'fast', 'track']);
  assert.equal(o.segments[1].leg, P.legKey(o.plan[1], o.plan[2])); assert.equal(o.segments[0].v, 90); assert.equal(o.segments[1].kind, 'track');
  assert.ok(P.buildStages(o.plan, o.segments, () => null)); // da się dalej edytować bez liczenia od nowa
  const plain = await unpackRoute(await packRoute({ name: 'x', segments: [{ type: 'road', pts: line([50, 20], [49, 20]) }] }));
  assert.equal(plain.plan, null); assert.equal(plain.segments[0].leg, undefined);
  const bad = await unpackRoute(await packRoute({ ...r, plan: [w[0], { ...w[1], leg: '__proto__' }, w[2]] })); assert.equal(bad.plan[1].leg, undefined);
});
