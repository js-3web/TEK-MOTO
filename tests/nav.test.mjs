import test from 'node:test';
import assert from 'node:assert/strict';
import * as G from '../js/geo.js';
import * as N from '../js/navlogic.js';

// Trasa z narożników: gęste punkty co 20 m między kolejnymi wierzchołkami (metry na wschód, metry na północ).
const O = [51.2, 22.5], K = Math.cos(O[0] * Math.PI / 180), P = ([e, n]) => [O[0] + n / 111195, O[1] + e / (111195 * K)];
const path = c => { const pts = [P(c[0])]; for (let i = 1; i < c.length; i++) { const L = Math.hypot(c[i][0] - c[i - 1][0], c[i][1] - c[i - 1][1]), n = Math.ceil(L / 20); for (let k = 1; k <= n; k++) pts.push(P([c[i - 1][0] + (c[i][0] - c[i - 1][0]) * k / n, c[i - 1][1] + (c[i][1] - c[i - 1][1]) * k / n])); } return N.makePath(pts, G.cumulative(pts)); };
const Z = [[0, 0], [0, 3000], [2000, 3000], [2000, 6000]]; // na północ, w prawo, w lewo
const near = (a, b, t = 15) => assert.ok(Math.abs(a - b) <= t, `${a} ≉ ${b}`);
const turn = (at, before, after, mod, x = {}) => ({ distance: 100, name: 'Polna', ref: '835', maneuver: { type: 'turn', modifier: mod, location: [P(at)[1], P(at)[0]], bearing_before: before, bearing_after: after, ...x }, intersections: [{ bearings: [0, 90, 180] }] });
const dep = { distance: 1, maneuver: { type: 'depart', location: [22.5, 51.2], bearing_before: 0, bearing_after: 0 } };

test('punkty kontrolne omijają skrzyżowania', () => {
  const p = path(Z), v = N.viaPoints(p, 0, p.len, 1000);
  assert.equal(v[0], 0); assert.equal(v.at(-1), p.len); assert.ok(v.every((m, i) => !i || m > v[i - 1]));
  for (const m of v.slice(1, -1)) assert.ok(Math.abs(m - 3000) > 60 && Math.abs(m - 5000) > 60, String(m));
});
test('manewry z mapy trafiają we właściwy metr, a obcej drodze nie wierzymy', () => {
  const p = path(Z), json = { waypoints: [{ distance: 1 }, { distance: 2 }, { distance: 1 }], routes: [{ legs: [{ distance: 4000, steps: [dep, turn([0, 3000], 0, 90, 'right')] }, { distance: 5600, steps: [dep] }] }] };
  const r = N.matchLegs(p, [0, 4000, p.len], json);
  assert.equal(r.mans.length, 1); near(r.mans[0].m, 3000); assert.equal(r.mans[0].side, 1); near(r.mans[0].angle, 90); assert.equal(r.mans[0].ref, '835');
  assert.deepEqual(r.bad, [[4000, p.len]]);
});
test('jazda prosto i łagodny łuk nie są skrętem', () => {
  assert.equal(N.stepManeuver(turn([0, 0], 0, 10, 'straight')), null);
  assert.equal(N.stepManeuver({ ...turn([0, 0], 0, 0, 'right'), maneuver: { type: 'new name', modifier: 'right', location: [0, 0] } }), null);
  assert.equal(N.shapeTurns(path(Array.from({ length: 40 }, (_, i) => [600 * Math.sin(i / 20), 600 * (1 - Math.cos(i / 20))]))).length, 0);
});
test('rondo: numer zjazdu i kąt z wyjazdu', () => {
  const a = turn([0, 0], 0, 45, 'right', { type: 'roundabout', exit: 3 }), b = turn([0, 20], 270, 270, 'right', { type: 'exit roundabout' });
  const x = N.stepManeuver(a, b); assert.equal(x.kind, 'round'); near(Math.abs(x.angle), 90); assert.equal(N.manText(x), 'Na rondzie trzeci zjazd');
});
test('teren: skręty z kształtu śladu', () => {
  const t = N.shapeTurns(path(Z)); assert.deepEqual(t.map(x => x.side), [1, -1]); near(t[0].m, 3000); near(t[1].m, 5000);
});
test('guide: zgodne odcinki z mapy, niezgodne z kształtu, padnięty serwer zgłasza błąd', async () => {
  const p = path(Z); let calls = 0;
  const ask = async v => { calls++; const m = v.map(q => N.project(p, q).m); return { waypoints: v.map(() => ({ distance: 1 })), routes: [{ legs: m.slice(1).map((b, i) => ({ distance: b > 4500 ? 99999 : b - m[i], steps: [dep, ...(m[i] < 3000 && b > 3000 ? [turn([0, 3000], 0, 90, 'right')] : [])] })) }] }; };
  const g = await N.guide(p, ask); assert.deepEqual(g.mans.map(x => x.kind), ['turn', 'shape']); near(g.mans[1].m, 5000); assert.ok(g.rough > 1000 && g.rough < 5000); assert.ok(calls >= 2);
  const big = path([[0, 0], [0, 700000]]); await assert.rejects(N.guide(big, async () => { throw new Error('x'); }));
});
test('pozycja: pętla nie przeskakuje na drugi przejazd, a zjazd z trasy jest wykryty', () => {
  const p = path([[0, 0], [0, 2000], [1500, 2000], [1500, 1000], [-1500, 1000]]); // ostatni odcinek przecina pierwszy
  const a = N.locate(p, P([3, 1000]), 980); assert.ok(a.on); near(a.m, 1000);
  const b = N.locate(p, P([0, 1003]), 5950); assert.ok(b.on); near(b.m, 6000);
  assert.equal(N.locate(p, P([200, 1500]), 1450).on, false);
  near(N.locate(p, P([0, 1002]), null, { heading: 0 }).m, 1000); near(N.locate(p, P([0, 1002]), null, { heading: 270 }).m, 6000, 20);
});
test('powrót na trasę: dołącza przed nami i zachowuje dalsze skręty', () => {
  const p = path(Z); p.mans = N.shapeTurns(p);
  const q = P([400, 2600]), m = N.rejoinPoint(p, q, 2500); assert.ok(m > 2500 && m < 5000, String(m));
  const join = 3800, end = G.pointAt(p.pts, p.cum, join), conn = [q, P([800, 2600]), end], j = N.joinPath(conn, [], p, join, G.cumulative);
  near(j.len - (p.len - join), 800, 20); const last = j.mans.at(-1); near(last.m, 5000 + j.shift); assert.equal(last.side, -1);
  assert.ok(j.mans[0].m < 850); // skręt w miejscu, gdzie wracamy na trasę
});
test('kiedy mówić: daleko, blisko, teraz, każde raz', () => {
  let s = {}; const said = []; for (let d = 2500; d > 0; d -= 25) { const k = N.cue(d, 25, s); if (k) { said.push([k, d]); s = N.saidAfter(s, k); } }
  assert.deepEqual(said.map(x => x[0]), ['far', 'near', 'now']);
  assert.equal(N.cue(60, 5, {}), 'near'); assert.equal(N.cue(25, 25, {}), 'now');
});
test('słowa po polsku', () => {
  assert.equal(N.sayDist(312), '300 metrów'); assert.equal(N.sayDist(1010), 'kilometr'); assert.equal(N.sayDist(1500), 'półtora kilometra'); assert.equal(N.sayDist(2000), '2 kilometry'); assert.equal(N.sayDist(5100), '5 kilometrów');
  const x = { kind: 'turn', angle: 90, side: 1, ref: 'DW835', to: '' }; assert.equal(N.speech(x, 300, 'near'), 'Za 300 metrów skręć w prawo, droga 835');
  assert.equal(N.speech(x, 40, 'now', { kind: 'turn', angle: -88, side: -1 }), 'Skręć w prawo, a potem skręć w lewo');
  assert.deepEqual(N.showDist(1240), ['1,2', 'km']); assert.equal(N.plural(12, 'a', 'b', 'c'), 'c'); assert.equal(N.plural(23, 'a', 'b', 'c'), 'b');
});
test('dotyk: złapany punkt mapy zostaje pod palcem przy każdej skali i obrocie', async () => {
  const { camHolding } = await import('../js/navmap.js'), W = 400, H = 500, w = [.56, .33];
  for (const [z, rot, sx, sy] of [[15, 0, 30, 40], [12.4, 77, 390, 10], [17, 250, 200, 480]]) {
    const c = camHolding(w, sx, sy, z, rot, W, H), S = 256 * 2 ** z, a = -rot * Math.PI / 180, dx = (w[0] - c.x) * S, dy = (w[1] - c.y) * S;
    near(W / 2 + dx * Math.cos(a) - dy * Math.sin(a), sx, .01); near(H / 2 + dx * Math.sin(a) + dy * Math.cos(a), sy, .01);
  }
});
