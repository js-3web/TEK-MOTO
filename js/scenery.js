// scenery.js — szukanie NAJŁADNIEJSZEJ trasy.
// Skąd komputer wie, co jest ładne? Z dwóch darmowych map danych (nie obrazków do oglądania):
//   1. Mapa pokrycia terenu: kratki, w których kolor = rodzaj terenu (las, łąka, woda, pole,
//      zabudowa…). Kolory są stałe, więc z koloru odczytujemy rodzaj. Mamy dwa niezależne serwery:
//      CORINE (EEA, kratka 100 m), a gdy odmawia — ESA WorldCover (Terrascope, kratka 10 m).
//   2. Terrain Tiles: wysokość n.p.m. zapisana w kolorach pikseli.
// Z nich liczymy dla każdej kratki dwie liczby 0–1: przyrodę (nat) i rzeźbę terenu (rel).
// Potem losujemy setki możliwych przebiegów, oceniamy je na tej mapie (to trwa ułamek sekundy)
// i dopiero kilka najlepszych wysyłamy do serwera tras.
import { sampleEvery, dist, length, loopPoints, sidePoint } from './geo.js';

const E = 20037508.34;
const mx = lon => lon / 180 * E, my = lat => Math.log(Math.tan((90 + lat) * Math.PI / 360)) / Math.PI * E;

// ---------- odczyt PNG ----------
// Czytamy plik sami, bez rysowania na ekranie: część przeglądarek celowo lekko zmienia kolory
// odczytywane z ekranu (ochrona prywatności), a u nas kolor to dane i musi być dokładny.
export async function decodePng(buf) {
  const u = new Uint8Array(buf), dv = new DataView(u.buffer, u.byteOffset, u.byteLength);
  if (dv.getUint32(0) !== 0x89504E47) throw new Error('to nie jest PNG');
  let p = 8, w, h, bits, type, pal = null; const idat = [];
  while (p < u.length) {
    const n = dv.getUint32(p), t = String.fromCharCode(...u.subarray(p + 4, p + 8)), d = u.subarray(p + 8, p + 8 + n);
    if (t === 'IHDR') { w = dv.getUint32(p + 8); h = dv.getUint32(p + 12); bits = d[8]; type = d[9]; if ((bits !== 8 && !([1, 2, 4].includes(bits) && type === 3)) || d[12] || ![0, 2, 3, 6].includes(type)) throw new Error('nieobsługiwany PNG'); }
    if (t === 'PLTE') pal = d; if (t === 'IDAT') idat.push(d); if (t === 'IEND') break;
    p += 12 + n;
  }
  const raw = new Uint8Array(await new Response(new Blob(idat).stream().pipeThrough(new DecompressionStream('deflate'))).arrayBuffer());
  const ch = { 0: 1, 2: 3, 3: 1, 6: 4 }[type], row = Math.ceil(w * ch * bits / 8), px = new Uint8Array(row * h), rgb = new Uint8Array(w * h * 3);
  for (let y = 0, s = 0; y < h; y++) { // PNG zapisuje różnice względem sąsiednich pikseli — odwracamy to
    const f = raw[s++], o = y * row;
    for (let i = 0; i < row; i++, s++) {
      const a = i >= ch ? px[o + i - ch] : 0, b = y ? px[o + i - row] : 0, c = y && i >= ch ? px[o + i - row - ch] : 0;
      let v = raw[s];
      if (f === 1) v += a; else if (f === 2) v += b; else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) { const q = a + b - c, pa = Math.abs(q - a), pb = Math.abs(q - b), pc = Math.abs(q - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      px[o + i] = v;
    }
  }
  if (bits < 8) { // mało kolorów: w jednym bajcie siedzi kilka pikseli, trzeba je rozdzielić
    for (let y = 0, i = 0; y < h; y++) for (let x = 0; x < w; x++, i++) { const b = x * bits, v = px[y * row + (b >> 3)] >> (8 - bits - (b & 7)) & ((1 << bits) - 1); for (let k = 0; k < 3; k++) rgb[i * 3 + k] = pal[v * 3 + k]; }
    return { w, h, rgb };
  }
  for (let i = 0; i < w * h; i++) for (let k = 0; k < 3; k++) rgb[i * 3 + k] = type === 3 ? pal[px[i] * 3 + k] : ch < 3 ? px[i] : px[i * ch + k];
  return { w, h, rgb };
}

// ---------- rodzaje terenu wg legendy CORINE ----------
export const LAND = { none: 0, urban: 1, field: 2, open: 3, forest: 4, rock: 5, water: 6 };
const LEGEND = [
  [LAND.urban, '230,0,77 255,0,0 204,77,242 204,0,0 230,204,204 230,204,230 166,0,204 166,77,0 255,77,255'],
  [LAND.field, '255,255,168 255,255,0 230,230,0'],
  // łąki, sady, winnice, mozaiki pól, zieleń miejska, mokradła — teren otwarty i urozmaicony
  [LAND.open, '230,128,0 242,166,77 230,166,0 230,230,77 255,230,166 255,230,77 230,204,77 242,204,166 204,242,77 255,166,255 255,230,255 166,166,255 77,77,255 204,204,255 166,166,230'],
  [LAND.forest, '128,255,0 0,166,0 77,255,0 166,255,128 166,230,77 166,242,0'],
  [LAND.rock, '204,204,204 204,255,204 166,230,204'],
  [LAND.water, '0,204,242 128,242,230 0,255,166 166,255,230 230,242,255'],
];
const BY_COLOR = new Map(LEGEND.flatMap(([g, l]) => l.split(' ').map(c => { const [r, gg, b] = c.split(',').map(Number); return [r << 16 | gg << 8 | b, g]; })));
export const landOf = (r, g, b) => BY_COLOR.get(r << 16 | g << 8 | b) ?? LAND.none;

// Legenda ESA WorldCover (podręcznik produktu v2.0). Biel = brak danych, czyli otwarte morze.
const WC = [[0, 100, 0, LAND.forest], [255, 187, 34, LAND.open], [255, 255, 76, LAND.open], [240, 150, 255, LAND.field], [250, 0, 0, LAND.urban], [180, 180, 180, LAND.rock], [240, 240, 240, LAND.rock],
  [0, 100, 200, LAND.water], [0, 150, 160, LAND.open], [0, 207, 117, LAND.forest], [250, 230, 160, LAND.rock], [255, 255, 255, LAND.water]];
export const landOfWC = (r, g, b) => WC.find(c => (c[0] - r) ** 2 + (c[1] - g) ** 2 + (c[2] - b) ** 2 < 60)?.[3] ?? LAND.none;

// ---------- pole krajobrazu ----------
// `town`: CORINE maluje całe miasto jednym kolorem, a WorldCover tylko dachy i asfalt (ogródki to już
// „drzewa” i „trawa”). Dlatego przy WorldCover udział zabudowy mnożymy, a resztę proporcjonalnie zmniejszamy.
// `ele` = wysokości w tych samych kratkach (albo null). cell = bok kratki w metrach w terenie.
export function buildField({ x0, y1, px, w, h, land, ele, lat, town = 1 }) {
  const cell = px * Math.cos(lat * Math.PI / 180), N = w * h;
  // „Obraz sumaryczny": suma od rogu mapy do każdej kratki. Dzięki niemu średnią z dowolnego
  // prostokąta dostajemy z 4 odczytów zamiast sumować tysiące kratek.
  const integral = f => { const s = new Float64Array((w + 1) * (h + 1)); for (let y = 0; y < h; y++) { let r = 0; for (let x = 0; x < w; x++) { r += f(y * w + x); s[(y + 1) * (w + 1) + x + 1] = s[y * (w + 1) + x + 1] + r; } } return s; };
  const mean = (s, x, y, r) => { const a = Math.max(0, x - r), b = Math.min(w, x + r + 1), c = Math.max(0, y - r), d = Math.min(h, y + r + 1), W = w + 1; return (s[d * W + b] - s[c * W + b] - s[d * W + a] + s[c * W + a]) / ((b - a) * (d - c)); };
  const I = {}; for (const k of ['urban', 'field', 'open', 'forest', 'rock', 'water']) I[k] = integral(i => land[i] === LAND[k] ? 1 : 0);
  const e0 = ele ? ele[0] : 0, Ie = ele && integral(i => ele[i] - e0), Ie2 = ele && integral(i => (ele[i] - e0) ** 2);
  const rn = Math.max(1, Math.round(700 / cell)), rw = Math.max(1, Math.round(1500 / cell)), rh = Math.max(2, Math.round(1200 / cell));
  const F = { x0, y1, px, w, h, land, hasEle: !!ele, nat: new Float32Array(N), rel: new Float32Array(N), forest: new Float32Array(N), water: new Float32Array(N), urban: new Float32Array(N) };
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x, u0 = mean(I.urban, x, y, rn), u = Math.min(1, u0 * town), g = u0 < 1 ? (1 - u) / (1 - u0) : 1;
    const f = g * mean(I.forest, x, y, rn), o = g * mean(I.open, x, y, rn), a = g * mean(I.field, x, y, rn), k = g * mean(I.rock, x, y, rn);
    const wat = Math.min(1, mean(I.water, x, y, rw) / 0.05); // jezioro lub rzeka do ok. 1,5 km
    // Sam las to zielony tunel, samo pole jest nudne. Najładniej jest na styku, stąd premia za urozmaicenie.
    const variety = f + o + a > 0.3 ? 1 - (f * f + o * o + a * a) / (f + o + a) ** 2 : 0;
    F.nat[i] = Math.max(0, Math.min(1, 0.5 * f + 0.5 * o + 0.15 * a + 0.9 * k + 0.5 * variety * (1 - u) + 0.3 * wat - 0.8 * u));
    F.forest[i] = f; F.water[i] = wat; F.urban[i] = u;
    if (ele) { const m = mean(Ie, x, y, rh), v = Math.max(0, mean(Ie2, x, y, rh) - m * m); F.rel[i] = Math.min(1, Math.sqrt(Math.sqrt(v) / 40)); } // odchylenie 40 m = góry
  }
  return F;
}
const idx = (F, p) => { const x = Math.floor((mx(p[1]) - F.x0) / F.px), y = Math.floor((F.y1 - my(p[0])) / F.px); return x < 0 || y < 0 || x >= F.w || y >= F.h ? -1 : y * F.w + x; };
const looks = (F, i) => i < 0 ? 0.2 : F.hasEle ? 0.62 * F.nat[i] + 0.38 * F.rel[i] : F.nat[i];
// Czy pobrane pole obejmuje prostokąt b (z tolerancją jednej kratki na zaokrąglenia).
export const covers = (F, [[s, w], [n, e]]) => !!F && mx(w) >= F.x0 - F.px && mx(e) <= F.x0 + (F.w + 1) * F.px && my(n) <= F.y1 + F.px && my(s) >= F.y1 - (F.h + 1) * F.px;

// ---------- pobieranie danych ----------
// Dwa niezależne źródła mapy pokrycia terenu. `box` = [x0, y0, x1, y1] w układzie mapy internetowej (EPSG:3857).
const SOURCES = [
  { name: 'CORINE', wait: 12000, town: 1, of: landOf, url: (box, W, H) => `https://image.discomap.eea.europa.eu/arcgis/rest/services/Corine/CLC2018_WM/MapServer/export?bbox=${box}&bboxSR=3857&imageSR=3857&size=${W},${H}&format=png32&transparent=false&layers=show:1&f=image` },
  { name: 'WorldCover', wait: 25000, town: 1.8, of: landOfWC, url: (box, W, H) => `https://mapproxy.terrascope.be/mapproxy/service?service=WMS&version=1.3.0&request=GetMap&layers=esa-worldcover-map-10m-2021-v2_map&styles=&crs=EPSG:3857&bbox=${box}&width=${W}&height=${H}&format=image/png&transparent=false` },
];
let first = 0; // które źródło ostatnio zadziałało: od niego zaczynamy następnym razem
async function loadLand(grab, box, W, H) {
  let fail; for (const k of [first, 1 - first]) {
    const src = SOURCES[k];
    try {
      const { w, h, rgb } = await grab(src.url(box, W, H), src.wait); if (w !== W || h !== H) throw new Error('mapa ma inny rozmiar niż zamówiony');
      const land = new Uint8Array(W * H); let known = 0;
      for (let i = 0; i < W * H; i++) { const r = rgb[i * 3], g = rgb[i * 3 + 1], b = rgb[i * 3 + 2]; land[i] = i && r === rgb[i * 3 - 3] && g === rgb[i * 3 - 2] && b === rgb[i * 3 - 1] ? land[i - 1] : src.of(r, g, b); known += land[i] !== LAND.none && r + g + b < 765; }
      if (known < W * H * .01) throw new Error('mapa jest pusta'); // serwer odpowiedział, ale bez danych
      first = k; return { land, town: src.town, name: src.name };
    } catch (err) { console.warn('krajobraz, źródło ' + src.name + ':', err?.message || err); fail = err; }
  }
  throw fail;
}
export async function loadField([[s, w], [n, e]], get = fetch) {
  const bx0 = mx(w), bx1 = mx(e), by0 = my(s), by1 = my(n);
  const px = Math.max(150, Math.max(bx1 - bx0, by1 - by0) / 900), W = Math.ceil((bx1 - bx0) / px), H = Math.ceil((by1 - by0) / px);
  const grab = async (url, wait = 25000) => { const r = await get(url, { signal: AbortSignal.timeout(wait) }); if (!r.ok) throw new Error('HTTP ' + r.status); return decodePng(await r.arrayBuffer()); };
  const clc = loadLand(grab, [bx0, by1 - H * px, bx0 + W * px, by1].map(v => v.toFixed(0)).join(), W, H);
  // wysokości: kafelki 256×256; dobieramy powiększenie tak, żeby było ich najwyżej ok. 30
  let z = Math.min(11, Math.max(5, Math.round(Math.log2(2 * E / 256 / px)))), t;
  for (; ; z--) { const k = 2 * E / 2 ** z; t = { k, a: Math.floor((bx0 + E) / k), b: Math.floor((bx0 + W * px + E) / k), c: Math.floor((E - by1) / k), d: Math.floor((E - by1 + H * px) / k) }; if ((t.b - t.a + 1) * (t.d - t.c + 1) <= 30 || z <= 5) break; }
  const elev = (async () => {
    const out = new Float32Array(W * H), tiles = new Map(), jobs = [];
    for (let x = t.a; x <= t.b; x++) for (let y = t.c; y <= t.d; y++) jobs.push(grab(`https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${x}/${y}.png`).then(im => tiles.set(x + ':' + y, im)));
    await Promise.all(jobs);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const X = (bx0 + (x + .5) * px + E) / t.k, Y = (E - by1 + (y + .5) * px) / t.k, im = tiles.get(Math.floor(X) + ':' + Math.floor(Y));
      const j = (Math.floor((Y % 1) * 256) * 256 + Math.floor((X % 1) * 256)) * 3;
      out[y * W + x] = im.rgb[j] * 256 + im.rgb[j + 1] + im.rgb[j + 2] / 256 - 32768;
    }
    return out;
  })();
  const [c, el] = await Promise.allSettled([clc, elev]);
  if (c.status === 'rejected') { elev.catch(() => { }); throw c.reason; }
  return Object.assign(buildField({ x0: bx0, y1: by1, px, w: W, h: H, land: c.value.land, town: c.value.town, ele: el.status === 'fulfilled' ? el.value : null, lat: (s + n) / 2 }), { source: c.value.name });
}

// ---------- ocena gotowej trasy ----------
// Ocena widoków: krajobraz 47%, pagórki 29%, spokojne drogi 24%. Zmień wagi, jeśli masz inny gust.
// Zakręty celowo liczymy osobno (geo.js → bendiness), bo to drugie, niezależne kryterium.
export const WEIGHTS = { nat: 0.47, rel: 0.29, quiet: 0.24 };
// roads = {nat, reg}: udział dróg krajowych i wojewódzkich (0–1); wojewódzkie przeszkadzają mniej
export function beauty(pts, F, roads = null) {
  const { nat: dk = 0, reg: dw = 0 } = roads || {}, main = dk + 0.35 * dw;
  const s = sampleEvery(pts, 250), look = []; let nat = 0, rel = 0, forest = 0, water = 0, urban = 0;
  for (const { p } of s) {
    const i = idx(F, p); look.push(looks(F, i)); if (i < 0) { nat += 0.2; continue; }
    nat += F.nat[i]; rel += F.rel[i]; forest += F.forest[i]; water += F.water[i] > 0.3; urban += F.urban[i] > 0.35;
  }
  const n = s.length, W = WEIGHTS;
  const sum = W.nat * nat / n + W.rel * rel / n + W.quiet * (1 - main), max = F.hasEle ? 1 : 1 - W.rel;
  // najładniejszy odcinek: okno 15 km o najwyższej średniej
  const k = Math.min(n, 60); let run = look.slice(0, k).reduce((a, b) => a + b, 0), best = run, at = 0;
  for (let i = k; i < n; i++) { run += look[i] - look[i - k]; if (run > best) { best = run; at = i - k + 1; } }
  return { score: Math.round(100 * sum / max), forest: forest / n, water: water / n, urban: urban / n, hills: F.hasEle ? rel / n : null, dk, dw, best: [s[at].m / 1000, s[Math.min(n - 1, at + k - 1)].m / 1000] };
}

// Udział dróg z opisu trasy OSRM: numer A/S lub 1–2 cyfry = autostrada, ekspresowa, krajowa (nat);
// 3 cyfry = wojewódzka (reg).
export function mainShare(legs) {
  let nat = 0, reg = 0, all = 0;
  for (const st of (legs || []).flatMap(l => l.steps || [])) {
    all += st.distance; const refs = (st.ref || '').split(/[;,]/).map(x => x.trim());
    if (refs.some(r => /^(A|S)\s?\d/.test(r) || /^(DK\s?)?\d{1,2}$/.test(r) || /^[BIN]\s?\d{1,3}[a-z]?$/.test(r))) nat += st.distance;
    else if (refs.some(r => /^(DW\s?)?\d{3}$/.test(r))) reg += st.distance;
  }
  return all ? { nat: nat / all, reg: reg / all } : { nat: 0, reg: 0 };
}

// ---------- kolejność propozycji ----------
// pref 'very':   najpierw krętość; trasy różniące się o mniej niż 10% najlepszej uznajemy za tak samo
//                kręte i wtedy wygrywa ładniejsza.
// pref 'scenic': odwrotnie — najpierw widoki (przedziały co 3 punkty), potem krętość.
// Trasy z wadą (za długie, z nawrotami) zawsze lądują na końcu.
export function rank(list, pref) {
  const good = list.filter(c => !c.bad), pool = good.length ? good : list;
  const maxC = Math.max(...pool.map(c => c.curv), 1), maxB = Math.max(...pool.map(c => c.beauty?.score ?? 0));
  const tier = c => pref === 'scenic' && c.beauty ? Math.floor((maxB - c.beauty.score) / 3) : Math.floor((1 - c.curv / maxC) * 10 + 1e-9);
  const second = c => pref === 'scenic' && c.beauty ? c.curv : c.beauty?.score ?? c.curv;
  return list.sort((a, b) => (!!a.bad - !!b.bad) || (tier(a) - tier(b)) || (second(b) - second(a)));
}

// ---------- szukanie przebiegu ----------
// Przesuwa punkt na najładniejsze miejsce w promieniu r (nie na środek jeziora i nie do miasta).
function snap(p, F, r, rand) {
  let best = p, bs = -1; const kx = 111320 * Math.cos(p[0] * Math.PI / 180);
  for (let k = 0; k < 24; k++) {
    const d = r * Math.sqrt(k ? rand() : 0), a = rand() * 6.283, q = [p[0] + d * Math.cos(a) / 110540, p[1] + d * Math.sin(a) / kx], i = idx(F, q);
    if (i < 0 || F.land[i] === LAND.water) continue;
    const v = looks(F, i); if (v > bs) { bs = v; best = q; }
  }
  return best;
}
const lineLooks = (line, F) => { const s = sampleEvery(line, 600); return s.reduce((a, o) => a + looks(F, idx(F, o.p)), 0) / s.length; };
// Najlepsze n przebiegów, które wyraźnie się od siebie różnią (inaczej dostalibyśmy 3 razy to samo).
function pickDiverse(list, n, gap) {
  list.sort((a, b) => b.v - a.v); const out = [];
  for (const g of [gap, gap / 3, 0]) for (const c of list) {
    if (out.length >= n) return out;
    if (!out.includes(c) && out.every(o => o.line.length !== c.line.length || o.line.reduce((a, p, i) => a + dist(p, c.line[i]), 0) / (o.line.length - 2 || 1) > g)) out.push(c);
  }
  return out;
}
// Trasa przez podane punkty: na każdym odcinku > 10 km dokładamy 1–3 punkty w ładnych miejscach z boku.
export function scenicLines(wps, F, rand, n, maxRatio = 1.6) {
  const list = [], direct = length(wps);
  for (let t = 0; t < 500; t++) {
    const line = [wps[0]];
    for (let i = 1; i < wps.length; i++) {
      const a = wps[i - 1], b = wps[i], L = dist(a, b);
      if (L > 10000) { const m = L < 35000 ? 1 : L < 90000 ? 2 : 3, side = rand() < 0.5 ? -1 : 1;
        for (let j = 1; j <= m; j++) line.push(snap(sidePoint(a, b, j / (m + 1) + (rand() - .5) * .2, side * (rand() < .8 ? 1 : -1) * L * (0.04 + rand() * 0.3)), F, Math.min(5000, L * .1), rand)); }
      line.push(b);
    }
    if (line.length === wps.length) return [];
    if (length(line) / direct > maxRatio / 1.12) continue; // drogi i tak są dłuższe od prostych
    list.push({ line, v: lineLooks(line, F) });
  }
  return pickDiverse(list, n, Math.max(3000, direct * 0.06)).map(c => c.line);
}
export function scenicLoops(start, target, brg, F, rand, n) {
  const list = [];
  for (let t = 0; t < 400; t++) {
    const b = brg == null ? rand() * 360 : brg + (rand() - .5) * 50, c = loopPoints(start, target, b, rand);
    const line = c.map((p, i) => i && i < c.length - 1 ? snap(p, F, target * 0.03, rand) : p);
    list.push({ line, brg: (b + 360) % 360, v: lineLooks(line, F) });
  }
  return pickDiverse(list, n, target * 0.06);
}
// „Ewolucja": biorąc najlepszą dotąd trasę, lekko przesuwamy jej punkty i sprawdzamy, czy jest jeszcze ładniej.
export function mutate(line, F, rand, spread) {
  let best = null;
  for (let t = 0; t < 40; t++) {
    const l = line.map((p, i) => i && i < line.length - 1 ? snap([p[0] + (rand() - .5) * spread / 55000, p[1] + (rand() - .5) * spread / 35000], F, spread * .4, rand) : p), v = lineLooks(l, F);
    if (!best || v > best.v) best = { l, v };
  }
  return best.l;
}
