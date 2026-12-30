import test from 'node:test'; import assert from 'node:assert/strict';
import * as W from '../js/wiki.js'; import * as G from '../js/geo.js';
const page = (o) => ({ pageid: 1, title: 'X', index: 1, coordinates: [{ lat: 50.7, lon: 23 }], ...o });
test('rodzaj miejsca z tytułu, opisu i ramki', () => {
  const k = (t, d, b) => W.wikiKind(t, d, b);
  assert.equal(k('Zamek w Lublinie', '', ['Budynek infobox']), 'castle'); assert.equal(k('Przełęcz Pordoi', '', []), 'pass'); assert.equal(k('Passo Fedaia', '', ['Przełęcz infobox']), 'pass');
  assert.equal(k('Kaplica Trójcy Świętej w Lublinie', 'zabytkowa kaplica', ['Budynek infobox']), 'church'); assert.equal(k('Muzeum Wsi Lubelskiej w Lublinie', '', []), 'museum');
  assert.equal(k('Wieża widokowa na Białej Górze', '', ['Budynek infobox']), 'nature'); assert.equal(k('Marmolada', 'Mountain in the Dolomites, Italy', ['Infobox mountain']), 'nature');
  assert.equal(k('Brama Krakowska w Lublinie', '', ['Budynek infobox']), 'old'); assert.equal(k('Pałac Plenipotenta w Zwierzyńcu', '', []), 'castle'); assert.equal(k('Museum Gherdëina', 'Museum in Urtijëi, Italy', []), 'museum');
});
test('odsiew: szkoły, hotele, ludzie, ścisłe rezerwaty, brak współrzędnych, obce adresy zdjęć', () => {
  const q = pages => W.parseWiki({ query: { pages } }, 'pl');
  assert.equal(q([page({ title: 'Grand Hotel Lublinianka' }), page({ title: 'I Liceum Ogólnokształcące' }), page({ title: 'Obszar ochrony ścisłej Jarugi' }), page({ title: 'Jan (muzyk)', description: 'polski muzyk' }), page({ coordinates: undefined })]).length, 0);
  assert.equal(q([page({ thumbnail: { source: 'https://zlo.example/x.jpg' } })])[0].img, ''); assert.ok(q([page({ thumbnail: { source: 'https://thumb.wikimedia.org/a.jpg' } })])[0].img);
  assert.deepEqual(W.parseWiki({ batchcomplete: true }, 'pl'), []); assert.throws(() => W.parseWiki({ error: { info: 'limit' } }, 'pl'), /limit/);
});
test('sławne miejsce wyżej; szczyt bez zjazdu', () => {
  const [a, b, c] = W.parseWiki({ query: { pages: [page({ title: 'Zamek A', langlinkscount: 19 }), page({ title: 'Zamek B' }), page({ title: 'Marmolada', description: 'Mountain in Italy', templates: [{ title: 'Template:Infobox mountain' }] })] } }, 'en');
  assert.ok(a.base > b.base + 20); assert.equal(c.peak, true); assert.equal(a.peak, false);
});
test('koła pokrywają całą trasę, a długa trasa nie wysyła setek pytań', () => {
  for (const km of [40, 300, 1700]) {
    const n = 2000, pts = Array.from({ length: n }, (_, i) => [50 + Math.sin(i / 40) * .05, 15 + i / n * km / 71]), cum = G.cumulative(pts), len = cum.at(-1), { at, r } = W.circles(pts, len, 5000);
    assert.ok(at.length <= 42, String(at.length)); for (const p of pts) assert.ok(Math.min(...at.map(q => G.dist(p, q))) + 5000 <= r * 1.35, `${km} km`);
  }
});
test('po kolei, angielska tylko gdy po polsku mało, polski artykuł wygrywa, awaria części trasy', async () => {
  let live = 0, max = 0; const urls = [], pts = [[50.7, 23], [50.7, 23.2], [50.7, 23.5]], len = G.length(pts);
  const get = many => async u => { urls.push(u); live++; max = Math.max(max, live); await new Promise(r => setTimeout(r, 2)); live--; const en = u.includes('//en.');
    return { query: { pages: en ? [page({ pageid: 9, title: 'Pordoi Pass', pageprops: { wikibase_item: 'Q1' } }), page({ pageid: 8, title: 'Sella Pass', pageprops: { wikibase_item: 'Q2' } })] : Array.from({ length: many }, (_, i) => page({ pageid: i, title: 'Przełęcz ' + i, pageprops: { wikibase_item: 'Q' + (i ? i + 50 : 1) } })) } }; };
  let x = await W.wikiAlong(pts, len, 5000, get(1)); assert.equal(max, 1); assert.deepEqual(x.items.map(i => i.lang + i.key).sort(), ['enQ2', 'plQ1']);
  urls.length = 0; x = await W.wikiAlong(pts, len, 5000, get(10)); assert.ok(!urls.some(u => u.includes('//en.'))); assert.equal(x.items.length, 10); assert.ok(urls[0].includes('origin=*'));
  let n = 0; const g = get(10); x = await W.wikiAlong(pts, len, 5000, u => n++ ? g(u) : Promise.reject(new Error('sieć'))); assert.equal(x.failed, 1); assert.equal(x.items.length, 10);
  await assert.rejects(W.wikiAlong(pts, len, 5000, () => Promise.reject(new Error('sieć'))), /sieć/);
});
test('jedno miasto nie zajmuje całej listy', () => {
  const items = [...Array.from({ length: 40 }, (_, i) => ({ key: 'm' + i, base: 60 - i / 10, km: 5, off: 100 })), ...Array.from({ length: 10 }, (_, i) => ({ key: 'd' + i, base: 10, km: 30 + i * 20, off: 1000 }))];
  const b = W.pickBest(items, 230, 30), m = b.filter(x => x.key[0] === 'm').length; assert.equal(b.length - m, 10); assert.ok(m <= 5, String(m)); assert.ok(b.every((x, i) => !i || b[i - 1].km <= x.km));
  assert.equal(W.pickBest(items, 230, 60).length, 50); // „Pokaż więcej” dochodzi do kompletu
});
test('skracanie na końcu zdania', () => { const t = 'Zdanie pierwsze jest tu. '.repeat(60); const s = W.shorten(t); assert.ok(s.length <= 650 && s.endsWith('.')); assert.equal(W.shorten('Krótko.'), 'Krótko.'); });
test('włączony rodzaj zawsze widać na liście', () => {
  const items = Array.from({ length: 80 }, (_, i) => ({ key: 'z' + i, kind: 'castle', base: 60, km: i * 2, off: 0 })).concat(Array.from({ length: 5 }, (_, i) => ({ key: 'k' + i, kind: 'church', base: -5, km: i * 30, off: 0 })));
  const b = W.pickBest(items, 160, 30); assert.ok(b.length >= 25 && b.length <= 36, String(b.length)); assert.ok(b.filter(x => x.kind === 'church').length >= 3);
});
