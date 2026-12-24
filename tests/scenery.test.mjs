import test from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import * as C from '../js/scenery.js';
import * as G from '../js/geo.js';
const E = 20037508.34, mx = l => l / 180 * E, my = l => Math.log(Math.tan((90 + l) * Math.PI / 360)) / Math.PI * E;
// mały koder PNG (z różnymi filtrami wierszy), żeby sprawdzić własny dekoder
export function png(w, h, f, ch = 3) {
  const crcT = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const chunk = (t, d) => { const b = Buffer.concat([Buffer.from(t), d]); let c = ~0 >>> 0; for (const x of b) c = crcT[(c ^ x) & 255] ^ (c >>> 8); const o = Buffer.alloc(8); o.writeUInt32BE(d.length); o.writeUInt32BE(~c >>> 0, 4); return Buffer.concat([o.subarray(0, 4), b, o.subarray(4)]); };
  const px = Buffer.alloc(w * h * ch); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const c = f(x, y); for (let k = 0; k < ch; k++) px[(y * w + x) * ch + k] = k < 3 ? c[k] : 255; }
  const raw = Buffer.alloc(h * (w * ch + 1)); let s = 0;
  for (let y = 0; y < h; y++) { const ft = y % 5; raw[s++] = ft; for (let i = 0; i < w * ch; i++) { const o = y * w * ch + i, a = i >= ch ? px[o - ch] : 0, b = y ? px[o - w * ch] : 0, c = y && i >= ch ? px[o - w * ch - ch] : 0; const q = a + b - c, pa = Math.abs(q - a), pb = Math.abs(q - b), pc = Math.abs(q - c); raw[s++] = px[o] - [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][ft]; } }
  const ih = Buffer.alloc(13); ih.writeUInt32BE(w); ih.writeUInt32BE(h, 4); ih[8] = 8; ih[9] = ch === 4 ? 6 : 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ih), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
// sztuczny świat: na zachód od 22.5 las z łąkami, jeziorami i pagórkami; na wschód płaskie pola i zabudowa
const world = (lat, lon) => lon < 22.5 ? ((Math.floor(lat * 60) + Math.floor(lon * 40)) % 7 === 0 ? [128, 242, 230] : (Math.floor(lat * 45) + Math.floor(lon * 30)) % 2 ? [0, 166, 0] : [230, 230, 77]) : (Math.floor(lon * 40) % 5 === 0 ? [255, 0, 0] : [255, 255, 168]);
const height = (lat, lon) => 200 + (lon < 22.5 ? 60 * Math.sin(lat * 200) * Math.sin(lon * 150) : 0);
const inv = (x, y) => [Math.atan(Math.exp(y / E * Math.PI)) * 360 / Math.PI - 90, x / E * 180];
const calls = [];
const get = async (url) => {
  calls.push(url);
  if (url.includes('CLC2018')) { const [x0, y0, x1, y1] = /bbox=([^&]+)/.exec(url)[1].split(',').map(Number), [w, h] = /size=([^&]+)/.exec(url)[1].split(',').map(Number);
    return new Response(png(w, h, (x, y) => world(...inv(x0 + (x + .5) * (x1 - x0) / w, y1 - (y + .5) * (y1 - y0) / h)), 4)); }
  const [z, X, Y] = /terrarium\/(\d+)\/(\d+)\/(\d+)/.exec(url).slice(1).map(Number), k = 2 * E / 2 ** z;
  return new Response(png(256, 256, (x, y) => { const v = height(...inv((X + (x + .5) / 256) * k - E, E - (Y + (y + .5) / 256) * k)) + 32768; return [v >> 8, v & 255, (v % 1) * 256 | 0]; }));
};
const F = await C.loadField([[50.6, 21.9], [51.4, 23.1]], get);

test('PNG: dekoder zgodny co do piksela dla wszystkich filtrów', async () => {
  const f = (x, y) => [(x * 7 + y) & 255, (x * y) & 255, (x ^ y) & 255];
  for (const ch of [3, 4]) { const d = await C.decodePng(png(33, 21, f, ch)); for (let y = 0; y < 21; y++) for (let x = 0; x < 33; x++) assert.deepEqual([...d.rgb.subarray((y * 33 + x) * 3, (y * 33 + x) * 3 + 3)], f(x, y)); }
});
test('pole: zachód (las, woda, pagórki) ładniejszy niż wschód', () => {
  assert.ok(F.hasEle); assert.equal(C.landOf(0, 166, 0), C.LAND.forest); assert.equal(C.landOf(1, 2, 3), C.LAND.none);
  const w = C.beauty([[50.7, 22.2], [51.3, 22.2]], F), e = C.beauty([[50.7, 22.8], [51.3, 22.8]], F);
  console.log('  zachód', w.score, 'wschód', e.score); assert.ok(w.score > e.score + 20); assert.ok(w.hills > e.hills + .3); assert.ok(e.water < .05 && w.water > .2);
  assert.ok(calls.length <= 31, 'liczba pobrań ' + calls.length);
});
test('pole: obejmuje zamówiony obszar, większego nie', () => {
  assert.ok(C.covers(F, [[50.6, 21.9], [51.4, 23.1]])); assert.ok(!C.covers(F, [[50.6, 21.9], [51.4, 23.2]])); assert.ok(!C.covers(null, [[0, 0], [1, 1]]));
});
test('główne drogi obniżają ocenę', () => {
  const p = [[50.7, 22.2], [51.3, 22.2]]; assert.ok(C.beauty(p, F, { nat: 1, reg: 0 }).score < C.beauty(p, F).score - 15);
  const st = (ref, distance) => ({ ref, distance }); assert.equal(C.mainShare([{ steps: [st('17', 50), st('S12;E 372', 50)] }]).nat, 1);
  const no = { nat: 0, reg: 0 }; assert.deepEqual(C.mainShare([{ steps: [st('', 100)] }]), no); assert.deepEqual(C.mainShare([{ steps: [st('835', 100)] }]), { nat: 0, reg: 1 }); assert.deepEqual(C.mainShare([{ steps: [st('2203L', 100)] }]), no); assert.deepEqual(C.mainShare(null), no);
});
test('najładniejszy przebieg skręca na ładną stronę i mieści się w limicie', () => {
  const wps = [[50.75, 22.52], [51.25, 22.52]], t = Date.now(), l = C.scenicLines(wps, F, G.rng(5), 6);
  assert.equal(l.length, 6); console.log('  500 prób w', Date.now() - t, 'ms');
  for (const x of l.slice(0, 3)) { assert.ok(x.slice(1, -1).reduce((a, p) => a + p[1], 0) / (x.length - 2) < 22.5); assert.ok(G.length(x) / G.length(wps) < 1.6); }
  assert.deepEqual(C.scenicLines([[51, 22.5], [51.02, 22.5]], F, G.rng(1), 4), []);
});
test('pętla: bez kierunku wybiera ładną stronę, kierunek jest szanowany; mutacja nie psuje', () => {
  const S = [51, 22.5], a = C.scenicLoops(S, 100000, null, F, G.rng(3), 3), avg = l => l.slice(1, -1).reduce((s, p) => s + p[1], 0) / (l.length - 2);
  assert.ok(avg(a[0].line) < 22.45); const east = C.scenicLoops(S, 100000, 90, F, G.rng(3), 3); assert.ok(avg(east[0].line) > 22.5);
  const m = C.mutate(a[0].line, F, G.rng(9), 6000); assert.equal(m.length, a[0].line.length); assert.deepEqual(m[0], S);
});
test('brak wysokości: ocena działa dalej; brak mapy terenu: błąd', async () => {
  const f2 = await C.loadField([[50.9, 22.2], [51.1, 22.6]], u => u.includes('terrarium') ? Promise.reject(new TypeError('x')) : get(u));
  assert.equal(f2.hasEle, false); const b = C.beauty([[50.95, 22.3], [51.05, 22.3]], f2); assert.ok(b.score > 0 && b.score <= 100); assert.equal(b.hills, null);
  await assert.rejects(C.loadField([[50.9, 22.2], [51.1, 22.6]], () => Promise.reject(new TypeError('x'))));
});

test('kolejność: główne kryterium, przy podobnym wyniku drugie, wady na końcu', () => {
  const c = (n, curv, score, bad) => ({ n, curv, beauty: { score }, bad }), l = () => [c('a', 50, 40), c('b', 47, 70), c('c', 30, 71), c('d', 90, 90, true), c('e', 31, 72)];
  assert.deepEqual(C.rank(l(), 'very').map(x => x.n), ['b', 'a', 'e', 'c', 'd']);   // a i b podobnie kręte, b ładniejsza
  assert.deepEqual(C.rank(l(), 'scenic').map(x => x.n), ['b', 'e', 'c', 'a', 'd']); // b, e, c w jednym przedziale widoków, b najbardziej kręta
  assert.deepEqual(C.rank([{ n: 1, curv: 10 }, { n: 2, curv: 20 }], 'very').map(x => x.n), [2, 1]);
});

// ---------- zapasowe źródło krajobrazu ----------
const WCOL = { 'las': [0, 100, 0], 'pole': [240, 150, 255], 'miasto': [250, 0, 0], 'woda': [0, 100, 200] };
const viaWC = (seen, paint) => async url => {
  seen.push(url); if (url.includes('discomap')) return new Response('403', { status: 403 });
  if (!url.includes('mapproxy')) return get(url);
  const q = new URL(url).searchParams, [x0, y0, x1, y1] = q.get('bbox').split(',').map(Number), w = +q.get('width'), h = +q.get('height');
  return new Response(png(w, h, (x, y) => paint(...inv(x0 + (x + .5) * (x1 - x0) / w, y1 - (y + .5) * (y1 - y0) / h), x, y), 3));
};
test('odmowa pierwszego serwera: krajobraz z ESA WorldCover, następnym razem od razu stamtąd', async () => {
  const seen = [], g = viaWC(seen, (la, lo) => lo < 22.4 ? WCOL.las : WCOL.pole), box = [[50.9, 22.2], [51.1, 22.6]];
  const f = await C.loadField(box, g); assert.equal(f.source, 'WorldCover'); assert.ok(seen.some(u => u.includes('discomap')));
  const a = C.beauty([[50.95, 22.27], [51.05, 22.27]], f), b = C.beauty([[50.95, 22.53], [51.05, 22.53]], f); assert.ok(a.score > b.score + 10, a.score + ' ' + b.score); assert.ok(a.forest > .95 && b.forest < .05);
  const n = seen.length; await C.loadField(box, g); assert.ok(!seen.slice(n).some(u => u.includes('discomap')), 'drugi raz bez pytania serwera, który odmówił');
});
test('WorldCover: miasto z ogródkami to nadal miasto; pusta mapa i obie odmowy to błąd', async () => {
  const box = [[50.9, 22.2], [51.1, 22.6]], f = await C.loadField(box, viaWC([], (la, lo, x, y) => (x + y) % 2 ? WCOL.miasto : WCOL.las));
  const c = C.beauty([[50.95, 22.3], [51.05, 22.3]], f); assert.ok(c.urban > .95); assert.ok(c.forest < .2, String(c.forest));
  await assert.rejects(C.loadField(box, viaWC([], () => [255, 255, 255])));
  await assert.rejects(C.loadField(box, async () => new Response('', { status: 403 })));
});
test('PNG z paletą po 1, 2 i 4 bity na piksel', async () => {
  const { deflateSync } = await import('node:zlib'), be = n => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; }, chunk = (t, d) => Buffer.concat([be(d.length), Buffer.from(t), d, be(0)]);
  for (const bits of [1, 2, 4]) {
    const w = 13, h = 5, n = 1 << bits, row = Math.ceil(w * bits / 8), raw = Buffer.alloc((row + 1) * h), v = (x, y) => (x * 3 + y) % n, pal = Buffer.from(Array.from({ length: n * 3 }, (_, i) => i * 5));
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw[y * (row + 1) + 1 + (x * bits >> 3)] |= v(x, y) << (8 - bits - (x * bits & 7));
    const d = await C.decodePng(new Uint8Array(Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', Buffer.concat([be(w), be(h), Buffer.from([bits, 3, 0, 0, 0])])), chunk('PLTE', pal), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))])).buffer);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) assert.deepEqual([...d.rgb.subarray((y * w + x) * 3, (y * w + x) * 3 + 3)], [0, 1, 2].map(k => (v(x, y) * 3 + k) * 5));
  }
});
