// gpx.js — czytanie i zapisywanie plików GPX.
// GPX to zwykły XML. Najważniejsze elementy:
//   <trk> (ślad) → <trkseg> (segment) → <trkpt lat=".." lon=".."><ele>..</ele></trkpt>
//   <rte> (trasa) → <rtept lat=".." lon="..">
//   <wpt> (pojedyncze punkty, np. stacje, noclegi)
// Pliki TET zawierają wiele śladów w jednym pliku — dlatego zwracamy listę.

export function parseGpx(text, fileName = 'plik.gpx') {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length) throw new Error('To nie jest poprawny plik GPX (błąd XML).');

  const num = (el, name) => parseFloat(el.getAttribute(name));
  const ele = el => {
    const e = el.getElementsByTagName('ele')[0];
    return e ? parseFloat(e.textContent) : null;
  };
  const nameOf = (el, fallback) => {
    const n = [...el.children].find(c => c.localName === 'name');
    return (n && n.textContent.trim()) || fallback;
  };

  const tracks = [];
  [...doc.getElementsByTagName('trk')].forEach((trk, ti) => {
    const pts = [];
    for (const p of trk.getElementsByTagName('trkpt')) {
      const lat = num(p, 'lat'), lon = num(p, 'lon');
      if (isFinite(lat) && isFinite(lon)) pts.push([lat, lon, ele(p)]);
    }
    if (pts.length > 1) tracks.push({ name: nameOf(trk, `${fileName} – ślad ${ti + 1}`), pts });
  });
  [...doc.getElementsByTagName('rte')].forEach((rte, ri) => {
    const pts = [];
    for (const p of rte.getElementsByTagName('rtept')) {
      const lat = num(p, 'lat'), lon = num(p, 'lon');
      if (isFinite(lat) && isFinite(lon)) pts.push([lat, lon, ele(p)]);
    }
    if (pts.length > 1) tracks.push({ name: nameOf(rte, `${fileName} – trasa ${ri + 1}`), pts });
  });
  const wpts = [...doc.getElementsByTagName('wpt')].map(w => ({
    lat: num(w, 'lat'), lon: num(w, 'lon'), name: nameOf(w, 'punkt')
  })).filter(w => isFinite(w.lat) && isFinite(w.lon));

  if (!tracks.length && !wpts.length) throw new Error('W pliku nie ma śladów ani punktów.');
  return { tracks, wpts };
}

// Łączy kilka śladów w jedną linię, w podanej kolejności.
export function joinTracks(tracks) {
  return tracks.flatMap(t => t.pts);
}

const esc = s => String(s).replace(/[<>&'"]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c]));

// Zapis GPX 1.1 — jeden ślad (dla OsmAnd: "Nawigacja wg śladu") + opcjonalne punkty.
export function writeGpx(name, pts, wpts = []) {
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<gpx version="1.1" creator="TEK-MOTO" xmlns="http://www.topografix.com/GPX/1/1">',
    `<metadata><name>${esc(name)}</name><time>${new Date().toISOString()}</time></metadata>`
  ];
  for (const w of wpts) lines.push(`<wpt lat="${w.lat.toFixed(6)}" lon="${w.lon.toFixed(6)}"><name>${esc(w.name)}</name>${w.desc ? `<desc>${esc(w.desc)}</desc>` : ''}${w.url ? `<link href="${esc(w.url)}"/>` : ''}</wpt>`);
  lines.push(`<trk><name>${esc(name)}</name><trkseg>`);
  for (const p of pts) {
    const e = p[2] != null && !isNaN(p[2]) ? `<ele>${(+p[2]).toFixed(1)}</ele>` : '';
    lines.push(`<trkpt lat="${p[0].toFixed(6)}" lon="${p[1].toFixed(6)}">${e}</trkpt>`);
  }
  lines.push('</trkseg></trk>', '</gpx>');
  return lines.join('\n');
}
