// navmap.js — rysownik mapy do nawigacji. Leaflet nie potrafi obracać mapy w kierunku jazdy,
// dlatego kafelki i trasę rysujemy sami na dwóch płótnach (canvas): spód = mapa, wierzch = trasa i strzałki.
// Ten sam kod rysuje dużą mapę i zbliżenie skrzyżowania, zmienia się tylko „kamera”: {x, y, z, rot, ax, ay}.
import { destination, pointAt } from './geo.js';

export const merc = p => [(p[1] + 180) / 360, (1 - Math.asinh(Math.tan(p[0] * Math.PI / 180)) / Math.PI) / 2];
const KM_EQ = 40075016.7;
export const mPerPx = (lat, z) => KM_EQ * Math.cos(lat * Math.PI / 180) / (256 * 2 ** z);
export const zoomForSpan = (lat, meters, px) => Math.log2(KM_EQ * Math.cos(lat * Math.PI / 180) * px / (256 * meters));

// Kafelki pobieramy tylko dla miejsca, które właśnie widać (regulamin OSM zabrania pobierania na zapas).
const tiles = new Map(), MAX = 220;
function tile(z, x, y, onload) {
  const n = 2 ** z; if (y < 0 || y >= n) return null; x = ((x % n) + n) % n;
  const k = `${z}/${x}/${y}`; let t = tiles.get(k);
  if (t && t.failed && Date.now() - t.failed > 15000) { tiles.delete(k); t = null; }
  if (!t) {
    if (navigator.onLine === false) return null;
    t = { img: new Image(), ok: false }; tiles.set(k, t);
    // Rozpakowanie obrazka (decode) przeglądarka robi w tle. Inaczej zrobiłaby to w chwili rysowania i mapa by przycięła.
    const ready = () => { t.ok = true; onload?.(); }; t.img.onload = () => { if (t.img.decode) t.img.decode().then(ready, ready); else ready(); };
    t.img.onerror = () => { t.failed = Date.now(); };
    t.img.src = `https://tile.openstreetmap.org/${k}.png`;
    if (tiles.size > MAX) for (const old of tiles.keys()) { tiles.delete(old); if (tiles.size <= MAX * .8) break; }
  } else { tiles.delete(k); tiles.set(k, t); } // ostatnio użyte na koniec kolejki
  return t.ok ? t.img : null;
}
const cached = (z, x, y) => { const t = tiles.get(`${z}/${x}/${y}`); return t?.ok ? t.img : null; };

// Trasa w układzie mapy + pudełka co 150 punktów: rysujemy tylko te fragmenty, które mieszczą się w kadrze.
export function prepLine(path) {
  const n = path.pts.length, X = new Float64Array(n), Y = new Float64Array(n), box = [];
  for (let i = 0; i < n; i++) [X[i], Y[i]] = merc(path.pts[i]);
  for (let s = 0; s < n - 1; s += 150) { const e = Math.min(n - 1, s + 150); let a = 1, b = 1, c = 0, d = 0; for (let i = s; i <= e; i++) { a = Math.min(a, X[i]); b = Math.min(b, Y[i]); c = Math.max(c, X[i]); d = Math.max(d, Y[i]); } box.push({ s, e, a, b, c, d }); }
  return { X, Y, box };
}

// Kamera, która pokazuje punkt świata `w` dokładnie w miejscu ekranu (sx, sy). Na tym opiera się dotyk:
// punkt mapy, który złapałeś palcem, ma zostać pod palcem także po zmianie skali.
export function camHolding(w, sx, sy, z, rot, W, H) {
  const S = 256 * 2 ** z, a = -rot * Math.PI / 180, u = sx - W / 2, v = sy - H / 2;
  return { x: w[0] - (u * Math.cos(a) + v * Math.sin(a)) / S, y: w[1] - (-u * Math.sin(a) + v * Math.cos(a)) / S, z, rot, ax: .5, ay: .5 };
}
export class View {
  constructor(tileCanvas, topCanvas) { this.tc = tileCanvas; this.oc = topCanvas; this.t = tileCanvas.getContext('2d'); this.o = topCanvas.getContext('2d'); this.w = this.h = 0; }
  size() {
    const r = this.oc.getBoundingClientRect(), dpr = Math.min(2, devicePixelRatio || 1); if (!r.width) return false;
    if (r.width !== this.w || r.height !== this.h || dpr !== this.dpr) { this.w = r.width; this.h = r.height; this.dpr = dpr; for (const c of [this.tc, this.oc]) { c.width = Math.round(r.width * dpr); c.height = Math.round(r.height * dpr); } }
    return true;
  }
  // Ustawia „kamerę”: środek świata trafia w punkt kotwicy (ax, ay), a całość obraca się o −rot.
  begin(cam) {
    this.cam = cam; this.S = 256 * 2 ** cam.z; const a = -cam.rot * Math.PI / 180; this.cos = Math.cos(a); this.sin = Math.sin(a);
    for (const c of [this.t, this.o]) { c.setTransform(1, 0, 0, 1, 0, 0); c.clearRect(0, 0, c.canvas.width, c.canvas.height); c.setTransform(this.dpr, 0, 0, this.dpr, 0, 0); }
  }
  xy(X, Y) { const dx = (X - this.cam.x) * this.S, dy = (Y - this.cam.y) * this.S; return [this.cam.ax * this.w + dx * this.cos - dy * this.sin, this.cam.ay * this.h + dx * this.sin + dy * this.cos]; }
  at(p) { return this.xy(...merc(p)); }
  world(sx, sy) { const u = sx - this.cam.ax * this.w, v = sy - this.cam.ay * this.h; return [this.cam.x + (u * this.cos + v * this.sin) / this.S, this.cam.y + (-u * this.sin + v * this.cos) / this.S]; } // odwrotność xy()
  frame() { // prostokąt świata widoczny na ekranie
    const xs = [], ys = [];
    for (const [sx, sy] of [[0, 0], [this.w, 0], [0, this.h], [this.w, this.h]]) { const u = sx - this.cam.ax * this.w, v = sy - this.cam.ay * this.h; xs.push(this.cam.x + (u * this.cos + v * this.sin) / this.S); ys.push(this.cam.y + (-u * this.sin + v * this.cos) / this.S); }
    return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
  }
  tiles(onload) { // zwraca udział kadru pokryty mapą (0–1)
    const z = Math.max(3, Math.min(19, Math.floor(this.cam.z + .35))), n = 2 ** z, [a, b, c, d] = this.frame(), px = this.S / n, ctx = this.t; let all = 0, ok = 0;
    ctx.save(); ctx.translate(this.cam.ax * this.w, this.cam.ay * this.h); ctx.transform(this.cos, this.sin, -this.sin, this.cos, 0, 0);
    for (let ty = Math.floor(b * n); ty <= Math.floor(d * n); ty++) for (let tx = Math.floor(a * n); tx <= Math.floor(c * n); tx++) {
      const x = (tx / n - this.cam.x) * this.S, y = (ty / n - this.cam.y) * this.S;
      // kafelek poza obróconym kadrem pomijamy
      const mx = x + px / 2, my = y + px / 2, sx = this.cam.ax * this.w + mx * this.cos - my * this.sin, sy = this.cam.ay * this.h + mx * this.sin + my * this.cos, R = px * .71;
      if (sx < -R || sy < -R || sx > this.w + R || sy > this.h + R) continue;
      all++; const im = tile(z, tx, ty, onload);
      if (im) { ctx.drawImage(im, x, y, px + .6, px + .6); ok++; continue; }
      for (let k = 1; k <= 4; k++) { const f = 2 ** k, p = cached(z - k, Math.floor(tx / f), Math.floor(ty / f)); if (!p) continue; const s = 256 / f; ctx.drawImage(p, (((tx % f) + f) % f) * s, (((ty % f) + f) % f) * s, s, s, x, y, px + .6, px + .6); ok += k < 3 ? 1 : .3; break; }
    }
    ctx.restore(); return all ? ok / all : 0;
  }
  stroke(width, color) { const c = this.o; c.lineWidth = width; c.strokeStyle = color; c.lineJoin = 'round'; c.lineCap = 'round'; c.stroke(); }
  route(path, split, col) { // split: metr, do którego trasa jest już przejechana
    const c = this.o, L = path.line ??= prepLine(path), [a, b, cc, d] = this.frame(), done = new Path2D(), todo = new Path2D(); let cut = 0;
    const skip = Math.max(1, Math.floor(1.2 / this.S / (Math.abs(path.len) / path.pts.length / KM_EQ || 1))); // przy oddalonej mapie co któryś punkt: gęściej i tak nie widać
    if (split > 0) { let lo = 0, hi = path.cum.length - 1; while (hi - lo > 1) { const k = (lo + hi) >> 1; if (path.cum[k] <= split) lo = k; else hi = k; } cut = lo; }
    const mid = merc(pointAt(path.pts, path.cum, split));
    const add = (P, s, e) => { if (e <= s) return; let [x, y] = this.xy(L.X[s], L.Y[s]); P.moveTo(x, y); for (let i = s + 1; i < e; i += skip) { [x, y] = this.xy(L.X[i], L.Y[i]); P.lineTo(x, y); } [x, y] = this.xy(L.X[e], L.Y[e]); P.lineTo(x, y); };
    for (const q of L.box) { if (q.c < a || q.a > cc || q.d < b || q.b > d) continue; if (cut > q.s) add(done, q.s, Math.min(q.e, cut)); if (cut < q.e) add(todo, Math.max(q.s, cut + 1), q.e); }
    if (cut + 1 < L.X.length) { const [x, y] = this.xy(...mid), [u, v] = this.xy(L.X[cut], L.Y[cut]), [s, t] = this.xy(L.X[cut + 1], L.Y[cut + 1]); done.moveTo(u, v); done.lineTo(x, y); todo.moveTo(x, y); todo.lineTo(s, t); }
    c.lineJoin = c.lineCap = 'round';
    for (const [P, w, k] of [[done, 7, col.done], [todo, col.w + 5, col.edge], [todo, col.w, col.line]]) { c.lineWidth = w; c.strokeStyle = k; c.stroke(P); }
  }
  part(path, from, to) { const c = this.o; c.beginPath(); for (let m = from, first = true; ; m = Math.min(to, m + 4)) { const [x, y] = this.at(pointAt(path.pts, path.cum, m)); first ? c.moveTo(x, y) : c.lineTo(x, y); first = false; if (m >= to) return [x, y]; } }
  arrow(path, from, to, w, fill, edge) { // gruba strzałka biegnąca po trasie
    to = Math.min(to, path.len); from = Math.max(0, from); if (to - from < 5) return;
    const c = this.o, e = this.at(pointAt(path.pts, path.cum, to)), b = this.at(pointAt(path.pts, path.cum, to - Math.min(14, (to - from) / 2))), a = Math.atan2(e[1] - b[1], e[0] - b[0]);
    const head = (s, col) => { c.beginPath(); c.moveTo(e[0] + Math.cos(a) * s * 1.25, e[1] + Math.sin(a) * s * 1.25); for (const k of [1, -1]) c.lineTo(e[0] + Math.cos(a + k * 2.1) * s, e[1] + Math.sin(a + k * 2.1) * s); c.closePath(); c.fillStyle = col; c.strokeStyle = col; c.lineWidth = 4; c.fill(); c.stroke(); };
    c.lineCap = 'butt'; c.lineJoin = 'round';
    this.part(path, from, to); c.lineWidth = w + 7; c.strokeStyle = edge; c.stroke(); head(w * 1.55, edge);
    this.part(path, from, to); c.lineWidth = w; c.strokeStyle = fill; c.stroke(); head(w * 1.25, fill);
  }
  arms(at, list, len, col) { // skrzyżowanie jako szkic, gdy mapa się nie wczytała
    const c = this.o, o = this.at(at); for (const [w, k] of [[30, col.edge], [22, col.fill]]) for (const b of list) { const e = this.at(destination(at, b, len)); c.beginPath(); c.moveTo(...o); c.lineTo(...e); this.stroke(w, k); }
  }
  rider(p, heading, col) {
    const c = this.o, [x, y] = this.at(p), a = (heading - this.cam.rot) * Math.PI / 180; c.save(); c.translate(x, y); c.rotate(a);
    c.beginPath(); c.moveTo(0, -19); c.lineTo(14, 15); c.lineTo(0, 8); c.lineTo(-14, 15); c.closePath(); c.lineJoin = 'round'; c.lineWidth = 7; c.strokeStyle = '#fff'; c.stroke(); c.lineWidth = 3; c.strokeStyle = '#1E2B2B'; c.stroke(); c.fillStyle = col; c.fill(); c.restore();
  }
}
