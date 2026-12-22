// library.js — zakładka „Trasy”: zapisane trasy (foldery, notatki), kopia zapasowa
// i przesyłanie trasy między urządzeniami (kody QR, link).
// Dostaje od app.js obiekt `ctx` z tym, czego potrzebuje (stan, pomocniki, setRoute…).
// Dzięki temu ten plik nie musi wiedzieć nic o mapie ani o reszcie aplikacji.
import * as G from './geo.js';
import { packRoute, unpackRoute, toFrames, FrameCollector } from './share.js';
import { saveRoute, listRoutes, deleteRoute, saveLayer, listLayers, saveSettings } from './store.js';

export function initLibrary(ctx) {
  const { $, esc, ic, busy, toast, state } = ctx;
  let list = [], openEdit = null;

  // To, co zapisujemy: odcinki, plan dni, gwiazdki, termin. Bez pogody — ta szybko się starzeje.
  const snapshot = r => ({ name: r.name, pts: r.pts, segments: r.segments, offroad: r.offroad, source: r.source, surface: r.surface || null,
    marks: r.marks || [], trip: state.trip, depart: $('depart').value, plan: ctx.planOf(r) });
  const current = () => { const r = state.route; if (!r) throw new Error('Najpierw wyznacz trasę albo wczytaj GPX.'); return r; };

  async function store(rec) {
    // Prosimy przeglądarkę, żeby nie usuwała naszych danych, gdy w telefonie brakuje miejsca.
    navigator.storage?.persist?.().catch(() => { });
    await saveRoute(rec);
  }
  $('saveBtn').onclick = () => busy($('saveBtn'), async () => {
    const r = current(), id = Date.now();
    await store({ id, ...snapshot(r), saved: new Date().toISOString(), folder: '', note: '', done: '' });
    r.savedId = id; openEdit = id; await render(); toast('Zapisano. Możesz dodać folder i notatkę.');
  });
  $('updateBtn').onclick = () => busy($('updateBtn'), async () => {
    const r = current(), old = list.find(x => x.id === r.savedId); if (!old) throw new Error('Tej trasy nie ma już na liście.');
    await store({ ...old, ...snapshot(r), name: old.name, saved: new Date().toISOString() });
    await render(); toast('Zapisano zmiany w trasie.');
  });

  function item(r) {
    const e = openEdit === r.id;
    return `<li class="saved${e ? ' open' : ''}" data-id="${r.id}"><div class="row1"><span class="grow"><b>${esc(r.name)}</b>
        <div class="sub">${G.km(G.length(r.pts))} km${r.trip?.days > 1 ? `, ${r.trip.days} dni` : ''}${r.done ? `, <span class="done">przejechana ${esc(r.done.split('-').reverse().join('.'))}</span>` : ''}</div>
        ${r.note && !e ? `<div class="note">${esc(r.note)}</div>` : ''}</span>
      <button class="secondary" data-act="load">Otwórz</button><button class="ghost" data-act="edit" aria-expanded="${e}" aria-label="szczegóły trasy ${esc(r.name)}">${e ? 'Zwiń' : 'Więcej'}</button></div>
      ${e ? `<div class="editform">
        <label>Nazwa<input data-f="name" value="${esc(r.name)}"></label>
        <label>Folder<input data-f="folder" list="folders" value="${esc(r.folder || '')}" placeholder="np. Roztocze, Wakacje 2027"></label>
        <label>Notatka<textarea data-f="note" rows="2" placeholder="np. piach za Józefowem, dobra karczma w Suścu">${esc(r.note || '')}</textarea></label>
        <label class="toggle"><input type="checkbox" data-f="done" ${r.done ? 'checked' : ''}> Przejechana</label>
        <div class="chips"><button class="secondary" data-act="save">Zapisz opis</button><button class="chip" data-act="qr">${ic('qr')}Wyślij kodem QR</button><button class="chip" data-act="rm">${ic('trash')}Usuń</button></div></div>` : ''}</li>`;
  }
  async function render() {
    try { list = await listRoutes(); } catch { list = []; }
    list.sort((a, b) => b.id - a.id);
    const q = $('libSearch').value.trim().toLowerCase(), f = $('libFilter').value;
    const show = list.filter(r => (f === 'all' || (f === 'done') === !!r.done) &&
      (!q || `${r.name} ${r.folder || ''} ${r.note || ''}`.toLowerCase().includes(q)));
    const folders = [...new Set(list.map(r => r.folder).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'pl'));
    $('folders').innerHTML = folders.map(x => `<option value="${esc(x)}">`).join('');
    $('libTools').classList.toggle('hidden', list.length < 4);
    const groups = [...folders.map(x => [x, show.filter(r => r.folder === x)]), [folders.length ? 'Bez folderu' : '', show.filter(r => !r.folder)]].filter(g => g[1].length);
    $('savedList').innerHTML = groups.map(([name, rs]) => (name ? `<li class="folder">${ic('folder')}${esc(name)} <small>${rs.length}</small></li>` : '') + rs.map(item).join('')).join('') ||
      `<li class="sub">${list.length ? 'Nic nie pasuje do wyszukiwania.' : 'Tu pojawią się trasy zapisane przyciskiem „Zapisz trasę”.'}</li>`;
    $('updateBtn').classList.toggle('hidden', !list.some(r => r.id === state.route?.savedId));
    $('saveBtn').disabled = !state.route;
    const last = +localStorage.getItem('tekmoto.backup') || 0;
    $('backupInfo').textContent = last ? `Ostatnia kopia: ${new Date(last).toLocaleDateString('pl-PL')}.` : list.length || state.layers.length ? 'Nie masz jeszcze kopii. Trasy i ślady są tylko w tym urządzeniu.' : '';
  }
  $('libSearch').oninput = render; $('libFilter').onchange = render;

  $('savedList').onclick = async e => {
    const b = e.target.closest('button[data-act]'); if (!b) return;
    const li = b.closest('li'), r = list.find(x => x.id === +li.dataset.id); if (!r) return;
    const act = b.dataset.act;
    if (act === 'load') ctx.openRoute({ ...r, savedId: r.id });
    if (act === 'edit') { openEdit = openEdit === r.id ? null : r.id; render(); }
    if (act === 'qr') busy(b, () => showQr(r));
    if (act === 'rm' && confirm(`Usunąć trasę „${r.name}” z tego urządzenia?`)) { await deleteRoute(r.id); render(); }
    if (act === 'save') {
      const v = k => li.querySelector(`[data-f=${k}]`);
      const d = new Date(), today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      await saveRoute({ ...r, name: v('name').value.trim() || r.name, folder: v('folder').value.trim(), note: v('note').value.trim(), done: v('done').checked ? r.done || today : '' });
      openEdit = null; await render(); toast('Zapisano opis.');
    }
  };

  // ---------- kopia zapasowa ----------
  // Zwykły plik tekstowy JSON: ten sam zapis, w jakim trasy leżą w pamięci aplikacji.
  $('backupBtn').onclick = () => busy($('backupBtn'), async () => {
    const { apiKey, ...settings } = state.settings; // klucza API celowo nie zapisujemy do pliku
    const data = { app: 'TEK-MOTO', v: 1, created: new Date().toISOString(), settings, routes: await listRoutes(), layers: await listLayers() };
    const d = new Date(), name = `TEK-MOTO kopia ${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}.json`;
    const sent = await ctx.shareFiles([new File([JSON.stringify(data)], name, { type: 'application/json' })], 'Kopia TEK-MOTO');
    if (sent === false) return; // anulowano udostępnianie
    localStorage.setItem('tekmoto.backup', Date.now()); render();
    toast(`Kopia: ${data.routes.length} tras, ${data.layers.length} plików ze śladami.`, 4000);
  });
  $('restoreFile').onchange = async e => {
    const f = e.target.files[0]; e.target.value = ''; if (!f) return;
    try {
      let d; try { d = JSON.parse(await f.text()); } catch { throw new Error('To nie jest plik kopii TEK-MOTO.'); }
      if (d?.app !== 'TEK-MOTO' || !Array.isArray(d.routes) || !Array.isArray(d.layers)) throw new Error('To nie jest plik kopii TEK-MOTO.');
      const line = p => Array.isArray(p) && p.length > 1 && p.every(x => isFinite(x?.[0]) && isFinite(x?.[1]));
      const routes = d.routes.filter(r => Number.isFinite(r?.id) && line(r.pts)), lays = d.layers.filter(l => Number.isFinite(l?.id) && ['TET', 'RATS', 'inne'].includes(l.kind) && Array.isArray(l.tracks) && l.tracks.every(t => line(t.pts)));
      const haveR = new Set((await listRoutes()).map(r => r.id)), haveL = new Set((await listLayers()).map(l => l.id));
      const nr = routes.filter(r => !haveR.has(r.id)), nl = lays.filter(l => !haveL.has(l.id));
      for (const r of nr) await saveRoute(r);
      for (const l of nl) await saveLayer(l);
      if (d.settings && confirm('Przywrócić też ustawienia (spalanie, prędkości, wygląd)?')) {
        for (const k of Object.keys(state.settings)) if (k !== 'apiKey' && typeof d.settings[k] === typeof state.settings[k]) state.settings[k] = d.settings[k];
        saveSettings(state.settings); ctx.applyTheme();
      }
      await ctx.reloadLayers(); await render();
      toast(`Przywrócono: ${nr.length} tras, ${nl.length} plików ze śladami. To, co już było, zostało bez zmian.`, 5000);
    } catch (err) { toast('❌ ' + err.message, 6000); }
  };

  // ---------- wysyłanie: kody QR i link ----------
  let timer = null, stream = null, packed = '';
  const dlg = $('qrDlg');
  function stop() { clearInterval(timer); timer = null; stream?.getTracks().forEach(t => t.stop()); stream = null; $('qrVideo').srcObject = null; }
  dlg.addEventListener('close', stop);
  $('qrClose').onclick = () => dlg.close();
  // Biblioteki QR (razem ~180 kB) wczytujemy dopiero, gdy są potrzebne — aplikacja startuje szybciej.
  async function showQr(r) {
    const { qrcode } = await import('../vendor/qr/qrcode.mjs');
    packed = await packRoute(r);
    const codes = toFrames(packed).map(f => { const q = qrcode(0, 'L'); q.addData(f); q.make(); return q; });
    const cv = $('qrCanvas'), g = cv.getContext('2d'); let i = 0;
    const draw = () => {
      const q = codes[i], n = q.getModuleCount(), s = Math.max(4, Math.floor(1000 / (n + 8)));
      cv.width = cv.height = s * (n + 8); g.fillStyle = '#fff'; g.fillRect(0, 0, cv.width, cv.height); g.fillStyle = '#000';
      for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (q.isDark(y, x)) g.fillRect((x + 4) * s, (y + 4) * s, s, s);
      $('qrStatus').textContent = codes.length > 1 ? `Kod ${i + 1} z ${codes.length}, zmieniają się same` : 'Jeden kod';
      i = (i + 1) % codes.length;
    };
    stop(); $('qrTitle').textContent = r.name;
    $('qrHelp').innerHTML = 'Na drugim urządzeniu otwórz TEK-MOTO, zakładka <b>Trasy → Skanuj kod</b>, i skieruj aparat na ten ekran. Zwykły Aparat w telefonie nie wystarczy, bo kodów jest kilka.';
    $('qrCanvas').classList.remove('hidden'); $('qrVideo').classList.add('hidden'); $('qrLink').classList.remove('hidden');
    dlg.showModal(); draw(); if (codes.length > 1) timer = setInterval(draw, 350);
  }
  $('qrSend').onclick = () => busy($('qrSend'), () => showQr({ ...current(), trip: state.trip, depart: $('depart').value, plan: ctx.planOf(current()) }));
  const linkOf = () => `${location.origin}${location.pathname}#t=${packed}`;
  $('qrLink').onclick = async () => {
    try { await navigator.clipboard.writeText(linkOf()); toast('Link skopiowany. Wyślij go sobie i wklej w zakładce Trasy.', 4000); }
    catch { prompt('Skopiuj link:', linkOf()); }
  };

  // ---------- odbieranie ----------
  async function receive(txt) {
    const o = await unpackRoute(txt), id = Date.now();
    ctx.openRoute({ ...o, savedId: id });
    const r = state.route;
    await store({ id, ...snapshot(r), saved: new Date().toISOString(), folder: o.folder || 'Odebrane', note: o.note, done: '' });
    await render(); toast(`Odebrano i zapisano: ${o.name}, ${G.km(r.lengthM)} km.`, 5000);
  }
  $('qrScan').onclick = () => busy($('qrScan'), async () => {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('Ta przeglądarka nie udostępnia aparatu.');
    const { default: jsQR } = await import('../vendor/qr/jsqr.mjs');
    stop();
    try { stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment', width: { ideal: 1920 }, height: { ideal: 1080 } } }); }
    catch (e) { throw new Error(e.name === 'NotAllowedError' ? 'Brak zgody na aparat. Zezwól na niego w ustawieniach strony i spróbuj ponownie.' : 'Nie udało się włączyć aparatu.'); }
    const v = $('qrVideo'), col = new FrameCollector(), cv = document.createElement('canvas'), g = cv.getContext('2d', { willReadFrequently: true });
    v.srcObject = stream; $('qrTitle').textContent = 'Skanuj kod z drugiego ekranu'; $('qrStatus').textContent = 'Szukam kodu…';
    $('qrHelp').textContent = 'Trzymaj telefon tak, żeby cały kod mieścił się w kadrze. Kawałki zbierają się same, w dowolnej kolejności.';
    $('qrCanvas').classList.add('hidden'); v.classList.remove('hidden'); $('qrLink').classList.add('hidden');
    dlg.showModal(); await v.play().catch(() => { });
    let work = false;
    timer = setInterval(async () => {
      if (work || !v.videoWidth) return; work = true;
      try {
        // środkowy kwadrat obrazu, zmniejszony — szybciej się go analizuje
        const side = Math.min(v.videoWidth, v.videoHeight), n = Math.min(900, side);
        cv.width = cv.height = n; g.drawImage(v, (v.videoWidth - side) / 2, (v.videoHeight - side) / 2, side, side, 0, 0, n, n);
        const hit = jsQR(g.getImageData(0, 0, n, n).data, n, n, { inversionAttempts: 'dontInvert' });
        if (hit && col.add(hit.data)) $('qrStatus').textContent = `Mam ${col.have} z ${col.n}`;
        if (col.done) { const t = col.text; dlg.close(); await receive(t); }
      } catch (e) { dlg.close(); toast('❌ ' + e.message, 5000); } finally { work = false; }
    }, 110);
  });
  const fromLink = s => /#t=([zr][\w-]+)/.exec(s)?.[1];
  $('linkPaste').onclick = () => busy($('linkPaste'), async () => {
    let s = ''; try { s = await navigator.clipboard.readText(); } catch { }
    let t = fromLink(s); if (!t) t = fromLink(prompt('Wklej link z trasą:') || '');
    if (!t) throw new Error('W schowku nie ma linku z trasą TEK-MOTO.');
    await receive(t);
  });
  // Aplikacja otwarta przez link: trasa jest w części adresu po znaku # — ta część
  // nigdy nie jest wysyłana do serwera, zostaje w przeglądarce.
  async function fromHash() {
    const t = fromLink(location.hash); if (!t) return;
    history.replaceState(null, '', location.pathname + location.search);
    try { await receive(t); } catch (e) { toast('❌ ' + e.message, 6000); }
  }
  window.addEventListener('hashchange', fromHash);
  return { render, fromHash };
}
