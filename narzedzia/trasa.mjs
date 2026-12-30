// trasa.mjs — planowanie trasy poza telefonem (używa tego Claude na komputerze).
//   node narzedzia/trasa.mjs link  plan.json              → link do TEK-MOTO z samym planem; aplikacja policzy drogi
//   node narzedzia/trasa.mjs pliki plan.json kody.json kat → policzona trasa: plik GPX, link i dane do kodu QR
// plan.json: { "nazwa": "...", "punkty": [["Lublin",51.2465,22.5684], ["Bychawa",51.015,22.533,"scenic"], ...],
//              "miejsca": [{ "lat":.., "lon":.., "name":"Obiad: ...", "desc":"adres, telefon" }] }
// Czwarta wartość punktu to rodzaj drogi PROWADZĄCEJ do niego: fast, very (kręta), scenic (widokowa).
import fs from 'node:fs';
import path from 'node:path';
import { packRoute, unpackRoute, toFrames, FrameCollector } from '../js/share.js';
import { writeGpx } from '../js/gpx.js';
import { qrcode } from '../vendor/qr/qrcode.mjs';
import * as G from '../js/geo.js';

const APP = 'https://js-3web.github.io/TEK-MOTO/';
const [cmd, planFile, codes, dir = '.'] = process.argv.slice(2);
const plan = JSON.parse(fs.readFileSync(planFile, 'utf8')), KINDS = ['fast', 'very', 'scenic'];
const pts = plan.punkty.map(([name, lat, lon, leg], i) => {
  if (!isFinite(lat) || !isFinite(lon)) throw new Error(`Punkt ${i + 1} (${name}): złe współrzędne`);
  if (i && !KINDS.includes(leg)) throw new Error(`Punkt ${i + 1} (${name}): rodzaj drogi ma być jednym z ${KINDS}`);
  return { name, lat, lon, leg };
});

if (cmd === 'link') {
  const r = { name: plan.nazwa, segments: [{ type: 'road', name: 'szkic', pts: pts.map(p => [p.lat, p.lon]) }], plan: pts };
  // ?p=… wymusza wczytanie strony od nowa, gdy ten sam plan otwieramy drugi raz
  console.log(`${APP}?p=${Date.now().toString(36)}#t=${await packRoute(r)}`);
} else if (cmd === 'pliki') {
  const col = new FrameCollector(); JSON.parse(fs.readFileSync(codes, 'utf8')).forEach(f => col.add(f));
  if (!col.done) throw new Error(`Mam ${col.have} z ${col.n} kodów. Brakuje: ${Array.from({ length: col.n }, (_, i) => i).filter(i => !col.parts[i]).map(i => i + 1)}`);
  const r = await unpackRoute(col.text); r.name = plan.nazwa; r.marks = plan.miejsca || [];
  const line = []; for (const s of r.segments) for (const p of s.pts) if (!line.length || G.dist(line.at(-1), p) > 0.5) line.push(p);
  // punkty co najwyżej 100 m: nawigacja pewniej trzyma się śladu na długich prostych
  const dense = [line[0]]; for (let i = 1; i < line.length; i++) { const a = line[i - 1], b = line[i], n = Math.ceil(G.dist(a, b) / 100); for (let k = 1; k <= n; k++) dense.push([a[0] + (b[0] - a[0]) * k / n, a[1] + (b[1] - a[1]) * k / n]); }
  // kontrola
  const cum = G.cumulative(dense), total = cum.at(-1); let at = 0, h = 0;
  console.log('etap  km   od startu  km/h (mapa dróg)  do');
  r.segments.forEach((s, i) => { const d = G.length(s.pts); at += d; h += s.v ? d / 1000 / s.v : 0; console.log(`${i + 1}  ${(d / 1000).toFixed(1)}  ${(at / 1000).toFixed(1)}  ${s.v || '?'}  ${r.plan?.[i + 1]?.name || s.name}${s.v && s.v < 40 ? '  <-- wolno: możliwe drogi gminne lub szuter' : ''}`); });
  const jump = Math.max(0, ...r.segments.slice(1).map((s, i) => G.dist(r.segments[i].pts.at(-1), s.pts[0]))), back = [];
  const smp = []; for (let m = 0; m < total; m += 100) smp.push(G.pointAt(dense, cum, m));
  for (let i = 0; i < smp.length; i++) for (let j = i + 5; j < Math.min(smp.length, i + 200); j++) if (G.dist(smp[i], smp[j]) < 25) { back.push(i / 10); break; }
  console.log(`Razem ${(total / 1000).toFixed(1)} km, ok. ${h.toFixed(1)} h jazdy, największa przerwa między etapami ${jump.toFixed(0)} m, start–meta ${G.dist(dense[0], dense.at(-1)).toFixed(0)} m`);
  console.log(back.length ? `UWAGA, zawracanie tą samą drogą około km: ${back.filter((x, i) => !i || x - back[i - 1] > 1).join(', ')}` : 'Bez zawracania tą samą drogą.');
  for (const w of r.marks) { const k = smp.reduce((b, p, i) => G.dist(p, [w.lat, w.lon]) < G.dist(smp[b], [w.lat, w.lon]) ? i : b, 0); console.log(`${w.name}: km ${(k / 10).toFixed(0)}, ${G.dist(smp[k], [w.lat, w.lon]).toFixed(0)} m od trasy`); }
  // pliki
  const base = path.join(dir, plan.nazwa.replace(/[^\p{L}\p{N} ._-]/gu, '').trim()), packed = await packRoute(r);
  fs.writeFileSync(base + '.gpx', writeGpx(r.name, dense, r.marks));
  const qr = toFrames(packed).map(f => { const q = qrcode(0, 'L'); q.addData(f); q.make(); const n = q.getModuleCount(); return Array.from({ length: n }, (_, y) => Array.from({ length: n }, (_, x) => +q.isDark(y, x)).join('')); });
  fs.writeFileSync(path.join(dir, 'qr.json'), JSON.stringify({ base, title: `${r.name}, ${Math.round(total / 1000)} km`, qr }));
  fs.writeFileSync(path.join(dir, 'link.txt'), `${APP}#t=${packed}`);
  console.log(`Zapisano ${base}.gpx i qr.json (${qr.length} kodów). Teraz: python3 narzedzia/kody.py rysuj ${path.join(dir, 'qr.json')}`);
} else throw new Error('Użycie: trasa.mjs link plan.json | pliki plan.json kody.json katalog');
