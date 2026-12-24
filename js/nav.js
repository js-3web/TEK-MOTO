// nav.js — ekran jazdy: GPS, mapa podążająca za Tobą, zbliżenie skrzyżowania przed skrętem, głos.
// Obliczenia są w navlogic.js, rysowanie w navmap.js; tutaj łączymy je z telefonem.
//
// Ograniczenie iPhone'a: strona działa tylko, gdy jest na ekranie. Po zablokowaniu telefonu GPS i głos milkną,
// dlatego prosimy system, żeby nie wygaszał ekranu (Wake Lock, od iOS 18.4 także dla ikon z ekranu głównego).
import * as G from './geo.js';
import * as S from './services.js';
import * as N from './navlogic.js';
import { View, merc, zoomForSpan, camHolding } from './navmap.js';
import { putNav, getNav, dropNav, trimNav } from './store.js';

const POS = 'tekmoto.navpos';
const lerp = (a, b, k) => a + (b - a) * k;
const CSS = n => getComputedStyle(document.documentElement).getPropertyValue(n).trim();

// Strzałka manewru: rysunek zależy od prawdziwego kąta skrętu.
export function manIcon(x, size = 56) {
  const line = (a, r, ox = 24, oy = 25) => { const t = a * Math.PI / 180; return [ox + Math.sin(t) * r, oy - Math.cos(t) * r]; };
  const head = (a, [x0, y0]) => { const p = d => line(a + d, 9, x0, y0).map(v => v.toFixed(1)).join(' '); return `<path d="M${p(0)}L${p(125)}L${p(-125)}z" fill="currentColor" stroke="currentColor" stroke-width="2"/>`; };
  let g;
  if (x.kind === 'end') g = '<path d="M14 44V6M14 8h22l-5 7 5 7H14"/>';
  else if (x.kind === 'round') { const e = line(x.angle, 19, 24, 21), b = line(x.angle, 10, 24, 21); g = `<circle cx="24" cy="21" r="10" opacity=".55"/><path d="M24 46V31M${b}L${e}"/>${head(x.angle, line(x.angle, 17, 24, 21))}`; }
  else if (Math.abs(x.angle) > 165) g = `<path d="M32 45V18a8 8 0 0 0-16 0v12"/>${head(180, [16, 30])}`;
  else { const a = Math.abs(x.angle) < 25 ? x.side * 25 : x.angle, e = line(a, 15); g = `${/fork|ramp/.test(x.kind) ? '<path d="M24 26V6" opacity=".35"/>' : ''}<path d="M24 45V25L${e}"/>${head(a, e)}`; }
  return `<svg width="${size}" height="${size}" viewBox="0 0 48 48" fill="none" stroke="currentColor" stroke-width="6" stroke-linejoin="round" stroke-linecap="round" aria-hidden="true">${g}</svg>`;
}
// Tabliczka z numerem drogi w kolorach polskich znaków: krajowe i szybkie czerwone, wojewódzkie żółte.
const plate = ref => { const r = ref.replace(/^(DK|DW)\s?/, ''); return `<b class="plate ${/^[AS]\s?\d|^\d{1,2}$/.test(r) ? 'red' : /^\d{3}$/.test(r) ? 'yel' : ''}">`; };

export function initNav(ctx) {
  const { $, esc, toast, state, dayCuts } = ctx;
  const fingers = new Map(); let grab = null; // palce na mapie
  let J = null, main = null, zoom = null, raf = 0, watch = null, lock = null, prep = null;
  const settings = () => state.settings, saySet = k => settings()[k];

  // ---------------- PRZYGOTOWANIE ----------------
  const keyOf = p => `g:${Math.round(p.len)}:${p.pts.length}:${p.pts[0].map(v => v.toFixed(4))}:${p.pts.at(-1).map(v => v.toFixed(4))}`;
  // Cała trasa albo jeden dzień wyprawy.
  function pathOf(route, day) {
    const cuts = dayCuts(route), a = day ? cuts[day - 1] : 0, b = day ? cuts[day] : route.lengthM;
    const pts = day ? G.cut(route.pts, route.cum, a, b) : route.pts, cum = day ? G.cumulative(pts) : route.cum;
    const bounds = route.bounds.filter(x => x.to > a && x.from < b).map(x => ({ ...x, from: Math.max(0, x.from - a), to: Math.min(b, x.to) - a }));
    return N.makePath(pts, cum, { bounds, name: route.name + (day ? `, dzień ${day}` : '') });
  }
  // Wskazówki: najpierw z pamięci telefonu, potem z sieci; bez sieci zostaje kształt śladu.
  async function guidance(p, say) {
    const key = keyOf(p), old = await getNav(key).catch(() => null);
    if (old?.mans) { p.mans = old.mans; p.rough = old.rough; return 'pamięć'; }
    p.mans = N.tidy(N.shapeTurns(p)); p.rough = p.len;
    const g = await N.guide(p, S.guideSteps, say);
    p.mans = g.mans; p.rough = g.rough; p.line = null;
    putNav(key, { mans: g.mans, rough: g.rough }).then(() => trimNav()).catch(() => { });
    return 'sieć';
  }
  function prepare(route, day) {
    const p = pathOf(route, day), mine = prep = { p, done: false }, out = $('navPrep');
    out.textContent = 'Przygotowuję wskazówki skrętów…';
    mine.job = guidance(p, f => { if (prep === mine) out.textContent = `Przygotowuję wskazówki skrętów… ${Math.min(99, Math.round(f * 100))}%`; }).then(() => {
      mine.done = true; if (prep !== mine) return;
      const n = p.mans.filter(x => x.kind !== 'shape').length, s = p.mans.length - n;
      out.innerHTML = `Gotowe: <b>${p.mans.length}</b> ${N.plural(p.mans.length, 'wskazówka', 'wskazówki', 'wskazówek')}${s ? `, w tym ${s} ${N.plural(s, 'odczytana', 'odczytane', 'odczytanych')} z kształtu śladu` : ''}. Zostają w telefonie i działają bez zasięgu.`;
    }).catch(e => { mine.done = true; console.warn('wskazówki', e); if (prep === mine) out.textContent = `Serwer dróg nie odpowiada, więc skręty odczytałem z kształtu trasy (${p.mans.length}). Będą mniej dokładne. Otwórz to okno ponownie, gdy wróci zasięg.`; });
  }
  function open() {
    const r = state.route; if (!r) return toast('Najpierw wyznacz albo otwórz trasę.');
    const n = state.trip.days, sel = $('navDay');
    $('navDayRow').classList.toggle('hidden', n < 2);
    sel.innerHTML = '<option value="0">cała trasa</option>' + Array.from({ length: n }, (_, i) => `<option value="${i + 1}">dzień ${i + 1}</option>`).join('');
    sel.value = n > 1 ? '1' : '0'; sel.onchange = () => prepare(r, +sel.value);
    $('navSound').checked = saySet('navVoice') !== false;
    $('navLock').classList.toggle('hidden', 'wakeLock' in navigator);
    prepare(r, +sel.value); $('navDlg').showModal();
  }

  // ---------------- GŁOS I EKRAN ----------------
  const talk = t => {
    if (!J?.voice || !('speechSynthesis' in window)) return;
    const u = new SpeechSynthesisUtterance(t); u.lang = 'pl-PL'; u.rate = 1.02;
    const pl = speechSynthesis.getVoices().find(v => v.lang?.toLowerCase().startsWith('pl')); if (pl) u.voice = pl;
    speechSynthesis.cancel(); speechSynthesis.speak(u); (J.spoken ??= []).push(t);
  };
  async function stayAwake() { try { lock = await navigator.wakeLock.request('screen'); } catch { lock = null; } if (J && !J.demo && !lock) note('Ekran może zgasnąć. Ustaw w iPhonie: Ustawienia → Ekran i jasność → Autoblokada → Nigdy.'); }
  let noteT = 0; // krótka informacja nad mapą: znika sama, żeby nie zasłaniać drogi
  const note = t => { $('navNote').textContent = t; clearTimeout(noteT); noteT = setTimeout(() => { $('navNote').textContent = ''; }, 9000); };

  // ---------------- START I KONIEC ----------------
  function start(p, { demo = false, from = null } = {}) {
    if (!main) { main = new View($('navT'), $('navO')); zoom = new View($('navZT'), $('navZO')); }
    settings().navVoice = $('navSound').checked; ctx.save();
    J = { main: p, path: p, m: from, mainM: from ?? 0, disp: from ?? 0, v: 0, head: null, fix: null, off: null, demo, rate: 1, voice: settings().navVoice, north: false, pos: null, cam: null, t0: Date.now(), userZ: null, free: null, jz: 0 };
    fingers.clear(); grab = null; ui.free();
    $('nav').classList.remove('hidden'); document.body.classList.add('driving'); $('navDemo').classList.toggle('hidden', !demo); $('navNote').textContent = '';
    ui.voice(); ui.north(); $('navMsg').textContent = demo ? '' : 'Szukam sygnału GPS…'; $('navMsg').classList.remove('good');
    talk(demo ? 'Jazda na próbę.' : 'Ruszamy. Szerokiej drogi.'); // pierwsze zdanie w reakcji na dotyk odblokowuje głos na iPhonie
    stayAwake();
    if (demo) { J.m = J.disp = from ?? 0; J.sim = J.m; J.simT = performance.now(); }
    else {
      putNav('last', { name: p.name, pts: p.pts, bounds: p.bounds, mans: p.mans, rough: p.rough }).catch(() => { });
      watch = navigator.geolocation?.watchPosition(onGps, onGpsError, { enableHighAccuracy: true, maximumAge: 1000, timeout: 20000 });
      if (watch == null) $('navMsg').textContent = 'Ta przeglądarka nie udostępnia lokalizacji.';
    }
    cancelAnimationFrame(raf); raf = requestAnimationFrame(frame);
  }
  function stop(done = false) {
    if (!J) return; const demo = J.demo; if (!done) window.speechSynthesis?.cancel();
    if (watch != null) navigator.geolocation.clearWatch(watch); watch = null; cancelAnimationFrame(raf);
    lock?.release?.().catch(() => { }); lock = null; J = null;
    $('nav').classList.add('hidden'); document.body.classList.remove('driving');
    if (!demo) { try { localStorage.removeItem(POS); } catch { } dropNav('last').catch(() => { }); }
  }

  // ---------------- POZYCJA ----------------
  function onGpsError(e) {
    if (!J) return;
    if (e.code === 1) { stop(true); toast('Brak zgody na lokalizację. Włącz ją w iPhonie: Ustawienia → Prywatność i ochrona → Usługi lokalizacji → Safari.', 8000); }
    else $('navMsg').textContent = 'Brak sygnału GPS';
  }
  function onGps(e) {
    const c = e.coords, q = [c.latitude, c.longitude]; let v = c.speed, h = c.heading;
    const last = J?.fix, dt = last ? (e.timestamp - last.t) / 1000 : 0, d = last ? G.dist(last.q, q) : 0;
    if (v == null || !(v >= 0)) v = dt > .3 ? Math.min(70, d / dt) : J?.v || 0; // nie każdy telefon podaje prędkość
    if (h == null || !(h >= 0) || v < 1.5) h = d > 8 && dt < 15 ? G.bearing(last.q, q) : null;
    onFix({ q, acc: c.accuracy || 20, v, h, t: e.timestamp });
  }
  function onFix(f) {
    if (!J || J.end) return; const now = Date.now();
    if (!J.fix || G.dist(J.fix.q, f.q) > 8 || f.t - J.fix.t > 10000 || J.demo) J.fix = f; else J.fix = { ...J.fix, t: f.t };
    J.v = lerp(J.v, f.v, .6); if (f.h != null) J.head = f.h; J.seen = performance.now(); J.pos = f.q; J.acc = f.acc;
    if (f.acc > 120) { $('navMsg').textContent = 'Słaby sygnał GPS'; return; }
    const first = J.m == null, r = N.locate(J.path, f.q, J.m, { acc: f.acc, heading: J.head, v: J.v });
    if (r.on) {
      J.m = r.m; J.off = null; J.warned = false; J.back = 0; if (first) J.disp = r.m;
      if (J.path !== J.main) { if (J.m + 5 > J.path.join0) { const m = J.m - J.path.shift; J.path = J.main; J.m = J.disp = J.mainM = Math.min(m, J.main.len); } }
      else J.mainM = J.m;
      $('navMsg').textContent = '';
      if (now - (J.savedAt || 0) > 8000 && !J.demo) { J.savedAt = now; try { localStorage.setItem(POS, JSON.stringify({ m: J.mainM, t: now, name: J.main.name, left: J.main.len - J.mainM })); } catch { } }
      if (J.path === J.main && J.path.len - J.m < 35) finish();
      return;
    }
    // Poza trasą. Może wróciłeś na nią dalej (skrót) albo wcześniej niż zakładał objazd?
    const back = N.locate(J.main, f.q, null, { acc: f.acc, heading: J.head }), okDir = back.on && (J.head == null || J.v < 3 || Math.abs(N.angDiff(J.head, N.dirAt(J.main, back.m))) < 60);
    if (!first && okDir && back.m > J.mainM - 300) { if (++J.back >= 3) { J.path = J.main; J.m = J.disp = J.mainM = back.m; J.back = 0; J.off = null; return; } } else J.back = 0;
    J.off ??= f.t; const secs = (f.t - J.off) / 1000, near = N.project(J.main, f.q);
    $('navMsg').textContent = `${first || J.approach ? 'Trasa' : 'Poza trasą, trasa'} ${N.showDist(near.d).join(' ')} ${where(near)}`;
    if (!first && !J.approach && secs >= 4 && !J.warned) { J.warned = true; talk('Zjechałeś z trasy.'); }
    if ((first || secs >= 9) && !J.asking && now - (J.asked || 0) > 25000) reroute(first);
  }
  const where = near => { if (J.head == null) return 'stąd'; const a = N.angDiff(J.head, G.bearing(J.pos, G.pointAt(J.main.pts, J.main.cum, near.m))); return Math.abs(a) < 40 ? 'przed Tobą' : Math.abs(a) > 140 ? 'za Tobą' : a < 0 ? 'po lewej' : 'po prawej'; };
  // Prowadzenie z powrotem na trasę. Nie wraca w to samo miejsce, tylko dołącza dalej, jeśli tak jest bliżej.
  async function reroute(first) {
    // Zanim przyjdzie odpowiedź, przejedziesz jeszcze kawałek, więc miejsca powrotu szukamy z punktu ok. 8 s przed Tobą.
    const mine = J, q = J.pos, soon = J.head == null ? q : G.destination(q, J.head, J.v * 8), join = N.rejoinPoint(J.main, soon, first ? 0 : J.mainM, first ? J.main.len : 20000); J.asking = true; J.asked = Date.now();
    try {
      const c = await S.backToRoute(q, G.pointAt(J.main.pts, J.main.cum, join), J.v > 4 ? J.head : null); if (J !== mine || (J.off == null && !first)) return;
      const mans = c.steps.map((s, i) => N.stepManeuver(s, c.steps[i + 1])).filter(Boolean), p = N.joinPath(c.pts, mans, J.main, join, G.cumulative);
      p.join0 = join + p.shift; J.path = p; J.m = J.disp = 0; J.off = null; J.approach = first; J.mainM = Math.max(J.mainM, join - 1);
      talk(first ? `Do trasy ${N.sayDist(p.join0)}.` : `Prowadzę z powrotem na trasę, ${N.sayDist(p.join0)}.`);
    } catch (e) { console.warn('powrót na trasę', e); if (J === mine) note('Brak zasięgu: jedź w stronę przerywanej linii, a wrócisz na trasę.'); }
    finally { if (J === mine) J.asking = false; }
  }
  function finish() { J.end = true; J.m = J.disp = J.path.len; talk('Jesteś na miejscu.'); $('navMsg').textContent = 'Koniec trasy'; $('navMsg').classList.add('good'); if (!J.demo) { try { localStorage.removeItem(POS); } catch { } dropNav('last').catch(() => { }); } }

  // Jazda na próbę: udawany GPS, który jedzie po trasie z prędkością odcinka i zwalnia przed skrętami.
  function simulate(now) {
    const dt = Math.min(.5, (now - J.simT) / 1000); J.simT = now; if (J.end) return;
    const p = J.main, b = p.bounds.find(x => J.sim < x.to) || p.bounds.at(-1), cr = G.speedOf(b, settings().speedRoad, settings().speedOff) / 3.6, nx = p.mans.find(x => x.m > J.sim - 5), d = nx ? Math.abs(nx.m - J.sim) : 1e9;
    J.sv = lerp(J.sv ?? cr, Math.min(cr, 7 + d * .12), Math.min(1, dt * 1.5)); J.sim = Math.min(p.len, J.sim + J.sv * dt * J.rate);
    if (now - (J.simFix || 0) > 500) { J.simFix = now; onFix({ q: G.pointAt(p.pts, p.cum, J.sim), acc: 5, v: J.sv, h: N.dirAt(p, J.sim), t: now }); }
  }

  // ---------------- RYSOWANIE ----------------
  // Ile razy na sekundę rysować? Palec na mapie: tyle, ile potrafi ekran (60), bo oko od razu widzi opóźnienie.
  // Jazda: 30, postój: 15 — tu płynność nie jest tak ważna, a bateria mniej cierpi.
  // Panel wskazówek i zbliżenie skrzyżowania (busy = false) zawsze najwyżej 30 razy, żeby nie zabierały czasu mapie.
  let lastDraw = 0, lastPanel = 0;
  function frame(now) {
    if (!J) return; raf = requestAnimationFrame(frame);
    const touching = fingers.size || J.glide || performance.now() - J.touched < 400;
    if (!touching && now - lastDraw < (J.v > .5 ? 30 : 62)) return; const dt = Math.min(.3, (now - lastDraw) / 1000); lastDraw = now;
    const rest = !touching || now - lastPanel > 30; if (rest) lastPanel = now;
    if (J.glide) glide(dt);
    if (J.demo) { simulate(now); if (!J) return; }
    const p = J.path, on = J.m != null && J.off == null, age = J.seen ? (now - J.seen) / 1000 : 0;
    if (age > 6 && !J.demo && !J.end) $('navMsg').textContent = 'Brak sygnału GPS';
    // Między odczytami GPS (co ok. 1 s) przewidujemy ruch, w tunelu najwyżej 15 s.
    if (on && !J.end) { const want = Math.min(p.len, J.m + J.v * Math.min(age, 15) * (J.demo ? J.rate : 1)); J.disp = Math.abs(want - J.disp) > 150 ? want : lerp(J.disp, want, 1 - Math.exp(-dt * 5)); }
    const pos = on ? G.pointAt(p.pts, p.cum, J.disp) : J.pos || G.pointAt(p.pts, p.cum, J.m ?? 0), dir = on || J.head == null ? N.dirAt(p, J.disp) : J.head;
    if (rest) panel(p, on); draw(p, pos, dir, on, dt, rest);
  }
  function panel(p, on) {
    const list = p.mans, d0 = J.disp - 22; let i = J.il === list ? J.i || 0 : 0; while (i < list.length && list[i].m < d0) i++; J.il = list; J.i = i;
    const x = list[i] || { kind: 'end', m: p.len, angle: 0, side: 0, name: J.end ? '' : J.main.name, ref: '', to: '' }, d = Math.max(0, x.m - J.disp), nx = list[i + 1], then = nx && nx.m - x.m < 250 ? nx : null; J.x = x; J.d = d;
    if (on && x.kind !== 'end') { const k = N.cue(d, J.v, x.said); if (k) { x.said = N.saidAfter(x.said, k); talk(N.speech(x, d, k, then)); } }
    if (J.shown !== x) {
      J.shown = x; $('navIcon').innerHTML = manIcon(x, 64); $('navMan').textContent = x.kind === 'end' ? 'Koniec trasy' : N.manText(x);
      $('navRoad').innerHTML = (x.ref ? `${plate(x.ref)}${esc(x.ref.replace(/^(DK|DW)\s?/, ''))}</b> ` : '') + esc(x.to ? `kierunek ${x.to}` : x.kind === 'shape' ? 'skręt odczytany ze śladu' : x.name);
      $('navThen').innerHTML = then ? `potem ${manIcon(then, 26)}` : '';
    }
    const [n, u] = N.showDist(d), rem = p.len - J.disp, T = m => G.timeAt(J.main.bounds, m, settings().speedRoad, settings().speedOff);
    const sec = p === J.main ? T(p.len) - T(J.disp) : Math.max(0, p.join0 - J.disp) / 13 + T(J.main.len) - T(Math.max(J.disp, p.join0) - p.shift);
    put('navDist', n); put('navUnit', u); put('navSpeed', String(Math.round(J.v * 3.6))); put('navLeft', N.showDist(rem).join(' '));
    put('navEta', new Date(Date.now() + sec * 1000).toLocaleTimeString('pl', { hour: '2-digit', minute: '2-digit' }));
    const show = on && x.kind !== 'end' && d <= N.zoomFrom(J.v) && !J.end; if (show !== J.zoomed) { J.zoomed = show; J.zc = null; J.jz = 0; $('nav').classList.toggle('zoomed', show); if (show) J.zd = Math.max(d, 60); }
    if (show) $('navBar').style.transform = `scaleX(${Math.min(1, d / J.zd).toFixed(3)})`;
  }
  const put = (id, t) => { const e = $(id); if (e.textContent !== t) e.textContent = t; };
  // Rozpęd: po szybkim puszczeniu palca mapa sunie dalej i łagodnie staje, tak samo jak mapa w planerze.
  function glide(dt) {
    const g = J.glide; if (!J.free || !main.cam) { J.glide = null; return; }
    const S = 256 * 2 ** J.free.z, a = -J.free.rot * Math.PI / 180, u = g.x * dt, v = g.y * dt; // o tyle pikseli przesuwa się obraz
    J.free = { ...J.free, x: J.free.x - (u * Math.cos(a) + v * Math.sin(a)) / S, y: J.free.y - (-u * Math.sin(a) + v * Math.cos(a)) / S };
    const k = Math.exp(-dt * 4); g.x *= k; g.y *= k; J.touched = performance.now(); if (Math.hypot(g.x, g.y) < 12) J.glide = null;
  }
  function draw(p, pos, dir, on, dt, rest = true) {
    const redraw = () => { }, [X, Y] = merc(pos), kmh = J.v * 3.6, wantZ = kmh > 100 ? 14.7 : kmh > 70 ? 15.3 : kmh > 35 ? 15.9 : 16.4, wantR = (J.north ? 0 : dir) + (J.turn || 0); // J.turn: o ile stopni mapę przekręciły palce
    const c = J.cam ??= { z: wantZ, rot: wantR }; c.z = lerp(c.z, J.userZ ?? wantZ, 1 - Math.exp(-dt * (J.userZ == null ? .8 : 14)));
    // Oglądasz inny fragment mapy: podczas jazdy po 12 s bez dotyku wracamy do Twojej pozycji.
    if (J.free && !fingers.size && performance.now() - J.touched > 12000 && J.v > 3) { J.free = null; ui.free(); }
    c.rot = (c.rot + N.angDiff(c.rot, wantR) * (1 - Math.exp(-dt * 3)) + 360) % 360;
    const col = { line: '#1D5FC4', edge: '#fff', done: 'rgba(90,104,100,.55)', w: 11 };
    if (main.size()) {
      if (J.free) c.rot = J.free.rot;
      main.begin(J.free || { x: X, y: Y, z: c.z, rot: c.rot, ax: .5, ay: J.north ? .5 : .72 }); main.tiles(redraw);
      if (p !== J.main) main.route(J.main, 0, { ...col, line: '#7FA3D9', w: 7 });
      main.route(p, on ? J.disp : 0, col);
      if (!on && J.pos) { const n = N.project(J.main, J.pos), o = main.o; o.setLineDash([4, 12]); o.beginPath(); o.moveTo(...main.at(J.pos)); o.lineTo(...main.at(G.pointAt(J.main.pts, J.main.cum, n.m))); main.stroke(6, '#C92A2A'); o.setLineDash([]); }
      const x = J.x; if (x && x.kind !== 'end' && on) main.arrow(p, x.m - 35, x.m + 45, 9, '#FFB000', '#1E2B2B');
      main.rider(pos, dir, '#FFB000');
    }
    if (rest && J.zoomed && zoom.size()) {
      // Zbliżenie z góry: kadr stoi na skrzyżowaniu, droga dojazdu biegnie pionowo, a motocykl wjeżdża od dołu.
      const x = J.x, at = G.pointAt(p.pts, p.cum, x.m), R = Math.max(70, Math.min(230, J.d * 1.05 + 30)), z = Math.min(19.6, Math.min(18.8, zoomForSpan(at[0], R * 2, Math.min(zoom.w, zoom.h))) + J.jz);
      const zc = J.zc ??= { z, rot: J.north ? 0 : N.dirAt(p, Math.max(0, x.m - 60), 45) }; zc.z = lerp(zc.z, z, 1 - Math.exp(-dt * (J.jz ? 12 : 3)));
      const [zx, zy] = merc(at); zoom.begin({ x: zx, y: zy, z: zc.z, rot: zc.rot, ax: .5, ay: .5 });
      const cover = zoom.tiles(redraw); J.cover = cover; if (cover < .6 && x.arms?.length) zoom.arms(at, x.arms, 260, { fill: '#fff', edge: '#8A9691' });
      zoom.route(p, J.disp, { ...col, w: 18 });
      zoom.arrow(p, Math.max(J.disp + 6, x.m - 55), x.m + (x.kind === 'round' ? 85 : 55), 16, '#FFB000', '#1E2B2B');
      zoom.rider(pos, dir, '#FFB000');
    }
  }

  // ---------------- PRZYCISKI ----------------
  const ui = {
    free() { $('navBack').classList.toggle('hidden', !J || (!J.free && J.userZ == null && !J.turn)); }, // „Do mnie” widać tylko po ręcznej zmianie
    voice() { $('navVoice').setAttribute('aria-pressed', String(J.voice)); $('navVoice').querySelector('span').textContent = J.voice ? 'Głos' : 'Cisza'; },
    north() { $('navNorth').setAttribute('aria-pressed', String(J.north)); $('navNorth').querySelector('span').textContent = J.north ? 'Północ' : 'Kierunek'; },
  };
  $('goBtn').onclick = open; $('goBtn2').onclick = open;
  $('navClose').onclick = () => { prep = null; $('navDlg').close(); };
  const go = demo => { if (!prep) return; const p = prep.p; $('navDlg').close(); p.mans.forEach(x => delete x.said); start(p, { demo }); };
  $('navGo').onclick = () => go(false); $('navTry').onclick = () => go(true);
  $('navVoice').onclick = () => { J.voice = !J.voice; settings().navVoice = J.voice; ctx.save(); if (!J.voice) window.speechSynthesis?.cancel(); ui.voice(); if (J.voice) talk('Głos włączony.'); };
  $('navNorth').onclick = () => { J.north = !J.north; J.turn = 0; J.zc = null; J.free = null; ui.north(); ui.free(); };

  // ---------------- DOTYK NA MAPIE ----------------
  // Dwa palce: skala. Jeden palec: przesuwanie. Zbieramy położenie każdego palca (fingers) i porównujemy
  // z chwilą, w której dotknął ekranu (grab). Rozstaw palców 2× większy = mapa 2× większa = zoom +1.
  // Skręcenie dwóch palców obraca mapę. Gdy mapa jedzie za Tobą, motocykl zostaje przy tym na miejscu.
  const area = $('navMid'), spot = e => { const r = $('navO').getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
  const clampZ = z => Math.max(5, Math.min(19.5, z)), gap2 = ([a, b]) => Math.max(20, Math.hypot(a[0] - b[0], a[1] - b[1])), mid2 = ([a, b]) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
  const tilt2 = ([a, b]) => Math.atan2(b[1] - a[1], b[0] - a[0]) * 180 / Math.PI; // pod jakim kątem leżą palce
  // Obrót: sumujemy małe zmiany kąta między palcami. Przy samym przybliżaniu palce też się trochę
  // przekręcają, więc mapa rusza dopiero po 12° (i wtedy liczymy od nowa, żeby nie przeskoczyła).
  function twist(f) {
    if (gap2(f) < 45) { grab.a = tilt2(f); return 0; } // palce prawie razem: kąt skacze, nie ufamy mu
    const a = tilt2(f); grab.sum += N.angDiff(grab.a, a); grab.a = a;
    if (!grab.turning) { if (Math.abs(grab.sum) < 12) return 0; grab.turning = true; grab.sum = 0; }
    return grab.sum;
  }
  function regrab() { // zmieniła się liczba palców: zapamiętujemy nowy punkt odniesienia
    const f = [...fingers.values()]; grab = null; if (!f.length || !J?.cam || !main.cam) return;
    const c = f.length > 1 ? mid2(f) : f[0]; grab = { n: f.length, c, d: f.length > 1 ? gap2(f) : 0, z: main.cam.z, jz: J.jz, w: main.world(...c), inZoom: grabZoom, moved: !!J.free,
      a: f.length > 1 ? tilt2(f) : 0, sum: 0, rot: main.cam.rot, turn: J.turn || 0 };
  }
  let grabZoom = false, trail = []; // trail: ostatnie położenia palca, z nich liczymy prędkość przy puszczeniu
  area.addEventListener('pointerdown', e => {
    if (!J) return; const onButton = e.target.closest('button'); if (!fingers.size) grabZoom = !!e.target.closest('#navZoom');
    if (!onButton) try { area.setPointerCapture(e.pointerId); } catch { } // palec na przycisku też liczy się do gestu, ale stuknięcie nadal go naciska
    fingers.set(e.pointerId, spot(e)); J.touched = performance.now(); J.glide = null; trail = []; regrab();
  });
  area.addEventListener('pointermove', e => {
    if (!J || !fingers.has(e.pointerId)) return; fingers.set(e.pointerId, spot(e)); J.touched = performance.now(); if (!grab) return;
    const f = [...fingers.values()], c = f.length > 1 ? mid2(f) : f[0];
    if (f.length > 1) {
      let dz = Math.log2(gap2(f) / grab.d);
      if (grab.inZoom) { J.jz = Math.max(-2.5, Math.min(2, grab.jz + dz)); return; }
      const da = twist(f);
      if (!grab.scaling) { if (Math.abs(dz) > .08) { grab.scaling = true; grab.d = gap2(f); } dz = 0; } // sam obrót nie zmienia skali
      if (grab.scaling) J.userZ = J.cam.z = clampZ(grab.z + dz);
      // Palce w prawo = obraz w prawo, czyli kierunek „w górę ekranu” cofa się o tyle samo stopni.
      if (J.free) J.free = camHolding(grab.w, c[0], c[1], grab.scaling ? J.cam.z : J.free.z, (grab.rot - da + 360) % 360, main.w, main.h);
      else if (grab.turning) { const t = N.angDiff(0, grab.turn - da); J.cam.rot = (J.cam.rot + N.angDiff(J.turn || 0, t) + 360) % 360; J.turn = t; }
    } else {
      if (grab.inZoom) return; if (!grab.moved) { // drobne drgnięcie to nie przesunięcie; po przekroczeniu progu liczymy od nowa, żeby mapa nie skoczyła
        if (Math.hypot(c[0] - grab.c[0], c[1] - grab.c[1]) < 8) return; grab.moved = true; grab.w = main.world(...c);
      }
      const t = performance.now(); trail.push([t, ...c]); while (t - trail[0][0] > 100) trail.shift(); J.userZ = J.cam.z; J.free = camHolding(grab.w, c[0], c[1], J.cam.z, J.free ? J.free.rot : J.cam.rot, main.w, main.h);
    }
    ui.free();
  });
  for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) area.addEventListener(ev, e => {
    if (!fingers.delete(e.pointerId)) return; const a = trail[0], b = trail.at(-1), t = performance.now(); trail = [];
    if (J?.free && ev === 'pointerup' && !fingers.size && b && b[0] - a[0] > 20 && t - b[0] < 60) { const s = 1000 / (b[0] - a[0]), x = (b[1] - a[1]) * s, y = (b[2] - a[2]) * s, v = Math.hypot(x, y), q = Math.min(1, 3000 / v); if (v > 150) J.glide = { x: x * q, y: y * q }; }
    if (!fingers.size && J && Math.abs(J.turn || 0) < 5) { J.turn = 0; ui.free(); } // prawie prosto = prosto
    regrab();
  });
  // Safari ma własne powiększanie całej strony dwoma palcami. Na ekranie jazdy je wyłączamy, bo zabierałoby gest mapie.
  for (const ev of ['gesturestart', 'gesturechange']) $('nav').addEventListener(ev, e => e.preventDefault(), { passive: false });
  $('nav').addEventListener('touchmove', e => { if (e.touches.length > 1) e.preventDefault(); }, { passive: false });
  function zoomBy(dz) { if (!J?.cam) return; J.glide = null; J.touched = performance.now(); const z = J.userZ = clampZ((J.userZ ?? J.cam.z) + dz); if (J.free) J.free = { ...J.free, z }; ui.free(); }
  $('navIn').onclick = () => zoomBy(.7); $('navOut').onclick = () => zoomBy(-.7);
  $('navBack').onclick = () => { J.glide = null; J.turn = 0; J.free = null; J.userZ = null; ui.free(); };
  area.addEventListener('wheel', e => { e.preventDefault(); zoomBy(-e.deltaY / 400); }, { passive: false });
  let sure = 0; // koniec jazdy wymaga dwóch stuknięć, żeby rękawica nie wyłączyła nawigacji przypadkiem
  $('navStop').onclick = () => { const b = $('navStop').querySelector('span'); if (J?.end || J?.demo || Date.now() - sure < 4000) { b.textContent = 'Zakończ'; sure = 0; return stop(); } sure = Date.now(); b.textContent = 'Na pewno?'; setTimeout(() => { b.textContent = 'Zakończ'; }, 4000); };
  $('navFast').onclick = () => { J.rate = J.rate === 1 ? 4 : 1; $('navFast').textContent = J.rate === 1 ? 'Szybciej ×4' : 'Zwykłe tempo'; };
  $('navNext').onclick = () => { const x = J.main.mans.find(k => k.m - 420 > J.sim); if (!x) return toast('To był ostatni przeskok, dalej jedź do końca trasy.'); J.sim = J.m = J.disp = J.mainM = x.m - 420; J.cam = null; J.free = null; ui.free(); };
  document.addEventListener('visibilitychange', () => {
    if (!J) return; if (document.hidden) { J.hid = Date.now(); return; }
    stayAwake(); J.simT = performance.now(); if (!J.demo && Date.now() - J.hid > 10000) { J.m = null; toast('Nawigacja stała, gdy aplikacja była schowana. Szukam Cię na trasie.', 5000); }
  });

  // iPhone potrafi zamknąć aplikację w tle. Ostatnia jazda czeka wtedy w pamięci do wznowienia (12 godzin).
  (async () => {
    let s; try { s = JSON.parse(localStorage.getItem(POS)); } catch { } const box = $('navResume');
    if (!s || Date.now() - s.t > 12 * 3600e3) return; const r = await getNav('last').catch(() => null); if (!r?.pts) return;
    $('navResumeTxt').innerHTML = `Przerwana jazda: <b>${esc(s.name)}</b>, zostało ${N.showDist(s.left).join(' ')}.`; box.classList.remove('hidden');
    $('navResumeNo').onclick = () => { box.classList.add('hidden'); try { localStorage.removeItem(POS); } catch { } dropNav('last').catch(() => { }); };
    $('navResumeGo').onclick = () => { box.classList.add('hidden'); $('navSound').checked = saySet('navVoice') !== false; const p = N.makePath(r.pts, G.cumulative(r.pts), { bounds: r.bounds, name: r.name, mans: (r.mans || []).map(x => ({ ...x, said: undefined })) }); start(p); J.mainM = Math.max(0, s.m - 300); };
  })();
  return { open, stop, get J() { return J; }, prep: () => prep };
}
