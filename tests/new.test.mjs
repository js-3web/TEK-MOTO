import test from 'node:test';
import assert from 'node:assert/strict';
import * as G from '../js/geo.js';
import * as T from '../js/time.js';
import * as SF from '../js/surface.js';
import * as SH from '../js/share.js';
const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg || ''} ${a} vs ${b}`);

test('słońce: Warszawa w przesilenia (±4 min)', () => {
  const at = s => Date.parse(s) / 1000;
  const w = T.sunTimes(52.23, 21.01, at('2026-12-22T12:00:00+01:00'));
  near(w.rise, at('2026-12-22T07:43:00+01:00'), 240, 'wschód zima'); near(w.set, at('2026-12-22T15:25:00+01:00'), 240, 'zachód zima');
  const l = T.sunTimes(52.23, 21.01, at('2026-06-21T12:00:00+02:00'));
  near(l.rise, at('2026-06-21T04:14:00+02:00'), 240, 'wschód lato'); near(l.set, at('2026-06-21T21:01:00+02:00'), 240, 'zachód lato');
  // ta sama doba niezależnie od pory zapytania
  near(T.sunTimes(52.23, 21.01, at('2026-06-21T23:30:00+02:00')).set, l.set, 5);
  near(T.sunTimes(52.23, 21.01, at('2026-06-21T01:30:00+02:00')).set, l.set, 5);
  assert.ok(T.isDark([52.23, 21.01], at('2026-12-22T17:00:00+01:00')));
});
test('dni: równy podział czasu i godziny przyjazdu z noclegiem', () => {
  const tt = m => m / 10; // 10 m/s
  const ends = T.splitDays(300000, 3, tt);
  near(ends[0], 100000, 5); near(ends[1], 200000, 5); assert.equal(ends[2], 300000);
  const t0 = new Date(2026, 5, 1, 9, 0).getTime() / 1000, st = T.dayStarts(t0, 3, '08:30');
  assert.equal(new Date(st[1] * 1000).getHours(), 8); assert.equal(new Date(st[2] * 1000).getDate(), 3);
  near(T.arrival(50000, ends, st, tt), t0 + 5000, 1); near(T.arrival(150000, ends, st, tt), st[1] + 5000, 2);
  near(T.arrival(300000, ends, st, tt), st[2] + 10000, 2);
});
test('ocena wyjazdu: sucho > deszcz > burza, brak danych = null', () => {
  const w = { code: 1, rain: 0, prob: 5, gust: 20, temp: 20 };
  const s = x => T.rideScore([T.penalty({ ...w, ...x }, false, false)]);
  assert.equal(s({}), 100); assert.ok(s({ rain: 1 }) < 80); assert.ok(s({ code: 95, rain: 3 }) < s({ rain: 1 }));
  assert.equal(T.rideScore([0, null]), null); assert.ok(T.penalty(w, true, true) > T.penalty(w, true, false));
});
test('pętla: punkty dają obwód zbliżony do celu i właściwy kierunek', () => {
  const S = [51.25, 22.57];
  for (let k = 0; k < 20; k++) {
    const p = G.loopPoints(S, 200000, 180, G.rng(k));
    assert.deepEqual(p[0], p[p.length - 1]); near(G.length(p) * 1.35, 200000, 45000, 'obwód');
    assert.ok(p.slice(1, -1).reduce((a, x) => a + x[0], 0) / (p.length - 2) < S[0], 'na południe');
  }
  near(G.dist(S, G.destination(S, 77, 12345)), 12345, 1);
});
test('punkt pośredni w ślepej drodze: nawrót wycięty', () => {
  const pts = [[51, 22], [51, 22.05], [51.01, 22.05], [51, 22.05], [51, 22.1]];
  const l1 = G.length(pts.slice(0, 3)), l2 = G.length(pts.slice(2));
  const out = G.cleanVias(pts, [l1, l2]);
  near(G.length(out), G.dist(pts[0], pts[4]), 60);
  assert.equal(G.cleanVias(pts, null), pts);
});
test('okno przeciągania nie wychodzi poza odcinek', () => {
  assert.deepEqual(G.dragWindow(5000, 100, 4000, 90000), [4000, 8000]);
  const [a, b] = G.dragWindow(50000, 10000, 0, 90000); assert.ok(b - a > 30000);
});
test('wspólna droga dwóch linii', () => {
  const a = [[51, 22], [51, 22.2]]; assert.equal(G.sharedWith(a, a), 1);
  near(G.sharedWith(a, [[51, 22], [51, 22.1]]), 0.5, 0.05); assert.equal(G.sharedWith(a, [[51.1, 22], [51.1, 22.2]]), 0);
});
test('podział odcinków uwzględnia przerwy jak composeSegments', () => {
  const segs = [{ type: 'road', pts: [[51, 22], [51, 22.1]] }, { type: 'track', pts: [[51, 22.11], [51, 22.2]] }];
  const c = G.composeSegments(segs), at = c.bounds[1].from + 1000;
  const [, after] = G.splitSegmentsAt(segs, at);
  near(G.dist(after[0].pts[0], G.pointAt(c.pts, G.cumulative(c.pts), at)), 0, 3);
});
test('nawierzchnia: grupy, przypuszczenia, zakazy, dopasowanie do drogi', () => {
  assert.deepEqual(SF.classify({ highway: 'track', surface: 'gravel' }), { g: 'szuter', guess: false });
  assert.deepEqual(SF.classify({ highway: 'secondary' }), { g: 'asfalt', guess: true });
  assert.equal(SF.classify({ highway: 'unclassified' }).g, 'brak');
  assert.ok(SF.restricted({ highway: 'track', motor_vehicle: 'forestry' })); assert.ok(!SF.restricted({ access: 'no', motorcycle: 'yes' }));
  const ways = [
    { tags: { highway: 'tertiary', surface: 'asphalt' }, pts: [[51, 22], [51, 22.05]] },
    { tags: { highway: 'track', surface: 'sand', motor_vehicle: 'no' }, pts: [[51, 22.05], [51, 22.1]] },
    { tags: { highway: 'residential', surface: 'sett' }, pts: [[50.99, 22.02], [51.01, 22.02]] }]; // w poprzek
  const r = SF.matchSurface([[51.00005, 22], [51.00005, 22.1]], ways);
  assert.deepEqual(r.runs.map(x => x.g), ['asfalt', 'piach']); near(r.runs[1].from, 3500, 80);
  assert.equal(r.no.length, 1); assert.equal(SF.matchSurface([[52, 22], [52, 22.1]], ways).runs[0].g, 'brak');
});
test('link/QR: zapis i odczyt trasy, kawałki w losowej kolejności, złe dane', async () => {
  const pts = Array.from({ length: 4000 }, (_, i) => [51 + Math.sin(i / 9) * 0.004 + i * 1e-4, 22 + i * 2e-4]);
  const rt = { name: 'Pętla „Ż” <b>', segments: [{ type: 'road', name: 'Dojazd', pts }, { type: 'track', name: 'TET', pts: pts.map(p => [p[0], p[1] + 1]) }],
    marks: [{ lat: 51.1, lon: 22.2, name: 'Widok' }], depart: '2027-05-01T09:00', trip: { days: 2, hour: '08:00', ends: [1, 2] } };
  const txt = await SH.packRoute(rt), fr = SH.toFrames(txt), c = new SH.FrameCollector();
  console.log('  km', Math.round(G.length(pts) * 2 / 1000), 'znaków', txt.length, 'kodów', fr.length);
  [...fr].reverse().forEach(f => c.add(f)); assert.ok(c.done);
  const o = await SH.unpackRoute(c.text);
  assert.equal(o.name, rt.name); assert.equal(o.segments[1].type, 'track'); assert.equal(o.trip.days, 2); assert.equal(o.marks[0].name, 'Widok');
  near(G.length(o.segments[0].pts), G.length(pts), G.length(pts) * 0.01);
  assert.equal(c.add('https://example.com'), false);
  await assert.rejects(SH.unpackRoute('zAAAA')); await assert.rejects(SH.unpackRoute(txt.slice(0, 500)));
});

test('BRouter: opis dróg z tabeli messages', async () => {
  const { parseWayTags } = await import('../js/services.js');
  const w = parseWayTags({ features: [{ geometry: { coordinates: [[22, 51, 200], [22.01, 51, 200], [22.02, 51, 201], [22.03, 51, 201]] }, properties: { messages: [
    ['Longitude', 'Latitude', 'Elevation', 'Distance', 'CostPerKm', 'WayTags', 'NodeTags'],
    ['22010000', '51000000', '200', '700', '1000', 'highway=tertiary surface=asphalt', ''], ['22030000', '51000000', '201', '1400', '1000', 'highway=track surface=gravel motor_vehicle=no', '']] } }] });
  assert.equal(w.length, 2); assert.equal(w[1].pts.length, 3);
  const r = SF.matchSurface([[51, 22], [51, 22.03]], w); assert.deepEqual(r.runs.map(x => x.g), ['asfalt', 'szuter']); assert.equal(r.no.length, 1);
  assert.throws(() => parseWayTags({ features: [{ geometry: { coordinates: [] }, properties: { messages: [['x']] } }] }));
});
test('pętla: długi ślepy wjazd (2 × 5 km) wycięty przy większym limicie', () => {
  const up = Array.from({ length: 26 }, (_, i) => [51 + i * 0.0018, 22.05]);
  const pts = [[51, 22], ...up, ...[...up].reverse().slice(1), [51, 22.1]], k = 1 + up.length;
  const legs = [G.length(pts.slice(0, k)), G.length(pts.slice(k - 1))];
  assert.ok(G.length(G.cleanVias(pts, legs, 6000)) > 9000); near(G.length(G.cleanVias(pts, legs, 30000)), G.dist(pts[0], pts.at(-1)), 80);
});
