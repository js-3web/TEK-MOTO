// wiki.js — ciekawe miejsca z Wikipedii wzdłuż trasy.
//
// Jak to działa:
//   1. Trasę przykrywamy kołami (środek co kilkanaście km). Dla każdego koła pytamy wyszukiwarkę
//      Wikipedii o artykuły położone w tym kole (nearcoord).
//   2. Samo „w pobliżu” dałoby głównie wsie, gminy i parafie. Dlatego bierzemy tylko artykuły z ramką
//      informacyjną (infobox) zabytku, muzeum, przełęczy, jaskini itd. (hastemplate).
//   3. Gdy polska Wikipedia zna w okolicy mało miejsc (np. w Dolomitach), dokładamy angielską.
//   4. Ocena: w ilu językach opisano miejsce (sławne miejsca mają kilkadziesiąt wersji), rodzaj miejsca
//      i odległość od trasy. Potem pilnujemy, żeby jedno miasto nie zajęło całej listy.
import { sampleEvery, dist } from './geo.js';

const PL = ['Zabytek', 'Budynek', 'Zamek', 'Fortyfikacje', 'Świątynia', 'Świątynia chrześcijańska', 'Klasztor', 'Synagoga', 'UNESCO', 'Stanowisko archeologiczne', 'Muzeum',
  'Latarnia morska', 'Most', 'Obszar chroniony', 'Pomnik przyrody', 'Jaskinia', 'Góra', 'Przełęcz', 'Jezioro', 'Wodospad', 'Park', 'Zoo'].map(x => x + ' infobox');
const EN = ['building', 'historic site', 'museum', 'church', 'religious building', 'protected area', 'mountain', 'mountain pass', 'waterfall', 'cave', 'dam', 'lake', 'monument',
  'military installation', 'bridge', 'UNESCO World Heritage Site'].map(x => 'Infobox ' + x);
const LANGS = { pl: { ns: 'Szablon:', boxes: PL }, en: { ns: 'Template:', boxes: EN } };

export const WIKI_KINDS = {
  castle: { label: 'Zamki i pałace', icon: 'sight', bonus: 14 },
  pass: { label: 'Przełęcze', icon: 'trail', bonus: 16 },
  nature: { label: 'Przyroda i widoki', icon: 'view', bonus: 7 },
  museum: { label: 'Muzea', icon: 'museum', bonus: 6 },
  old: { label: 'Zabytki i inne', icon: 'star', bonus: 0 },
  church: { label: 'Świątynie', icon: 'church', bonus: -6 },
};

// Czego nie pokazujemy: budynki bez wartości dla turysty, miejsca nieistniejące i ścisłe rezerwaty (zakaz wstępu).
const DULL = /szkoł|liceum|gimnazjum|uczelni|uniwersytet|szpital|urząd|osiedl|blok mieszk|wieżow|biurow|centrum handl|galeria handl|stadion|hala sport|hala widow|hotel|parafi|nieistniej|ochrony ścisłej|użytek ekolog|muzyk|polityk|\b(school|university|college|hospital|office|shopping|stadium|arena|hotel|residential|skyscraper|railway station|former|demolished)\b/i;
const RULES = [
  ['pass', /przełęcz|\bpass\b/i],
  ['museum', /muze|skansen|museum/i],
  ['church', /kości[oó]ł|cerki?ew|cerkwi|klasztor|katedr|bazylik|synagog|sanktuari|kaplic|świąty|sobór|opactw|\b(church|cathedral|abbey|monastery|basilica|chapel|synagogue|convent)\b/i],
  ['castle', /zam(ek|ku|czysk)|pałac|dw[oó]r(ek|zysko|ze)?\b|ruin|twierdz|\bfort|baszt|donżon|\b(castle|palace|fortress|citadel|manor|schloss|burg)\b/i],
  ['nature', /rezerwat|park narod|park krajobr|jaskini|jezior|wodospad|szczyt|\bgór[ay]\b|wzgórz|wąw[oó]z|dolin|wysp|skał|zalew|punkt widok|wież[ay] widok|\b(mountain|peak|lake|waterfall|cave|gorge|canyon|glacier|nature reserve|national park|massif|reservoir|dam)\b/i],
];
export function wikiKind(title, desc, boxes = []) {
  const b = boxes.join('|');
  if (/Przełęcz|mountain pass/.test(b)) return 'pass';
  if (/Góra|Jezioro|Jaskinia|Wodospad|Obszar chroniony|Pomnik przyrody|Infobox (mountain|lake|cave|waterfall|protected|dam)/.test(b)) return 'nature';
  for (const text of [title, desc || '']) for (const [k, re] of RULES) if (re.test(text)) return k; // tytuł jest pewniejszy niż opis
  if (/Muzeum|museum/.test(b)) return 'museum';
  if (/Świątynia|Klasztor|Synagoga|church|religious/.test(b)) return 'church';
  if (/Zamek|Fortyfikacje/.test(b)) return 'castle';
  return 'old';
}
// Na szczyt nie dojedziesz, więc przy górach nie proponujemy zjazdu z trasy.
const isPeak = (boxes, desc) => boxes.some(b => /Góra|Infobox mountain$/.test(b)) || /^(mountain|szczyt|massif)/i.test(desc || '');
const okImg = u => /^https:\/\/[a-z]+\.wikimedia\.org\//.test(u || '') ? u : '';

export function parseWiki(json, lang) {
  if (json.error) throw new Error('Wikipedia: ' + (json.error.info || 'błąd zapytania'));
  return (json.query?.pages || []).map(p => {
    const c = p.coordinates?.[0], boxes = (p.templates || []).map(t => t.title.replace(/^[^:]+:/, '')), desc = p.description || '';
    if (!c || DULL.test(p.title) || DULL.test(desc)) return null;
    const kind = wikiKind(p.title, desc, boxes);
    return { key: p.pageprops?.wikibase_item || lang + p.pageid, lang, pageid: p.pageid, lat: c.lat, lon: c.lon, title: p.title, desc, kind, peak: kind === 'nature' && isPeak(boxes, desc),
      langs: p.langlinkscount || 0, img: okImg(p.thumbnail?.source), base: Math.log2(1 + (p.langlinkscount || 0)) * 10 + (p.thumbnail ? 8 : 0) + WIKI_KINDS[kind].bonus + Math.max(0, 50 - (p.index || 50)) / 10 };
  }).filter(Boolean);
}

const api = (lang, params) => `https://${lang}.wikipedia.org/w/api.php?` + new URLSearchParams({ action: 'query', format: 'json', formatversion: '2', origin: '*', ...params }); // origin=* → Wikipedia pozwala czytać odpowiedź z innej strony (CORS)
export function searchUrl(lang, [lat, lon], radiusM) {
  const { ns, boxes } = LANGS[lang];
  return api(lang, {
    generator: 'search', gsrsearch: `nearcoord:${Math.round(radiusM)}m,${lat.toFixed(4)},${lon.toFixed(4)} hastemplate:"${boxes.join('|')}"`, gsrlimit: '50',
    prop: 'description|langlinkscount|coordinates|pageprops|pageimages|templates', ppprop: 'wikibase_item', colimit: '50', piprop: 'thumbnail', pithumbsize: '250', pilimit: '50',
    tllimit: '500', tltemplates: boxes.map(b => ns + b).join('|'),
  });
}
// Koła pokrywające trasę. Bardzo długa trasa dostaje większe koła, żeby nie wysłać setek zapytań.
export function circles(pts, lengthM, radius, max = 40) {
  const step = Math.max(12000, lengthM / max), out = [];
  for (const { p } of sampleEvery(pts, step)) if (!out.some(q => dist(q, p) < step * .15)) out.push(p);
  return { at: out, r: step / 2 + radius };
}
// Pytania idą po kolei, nie równolegle: tak prosi regulamin Wikipedii.
export async function wikiAlong(pts, lengthM, radius, getJson, progress) {
  const { at, r } = circles(pts, lengthM, radius), found = new Map(); let failed = 0, err;
  for (let i = 0; i < at.length; i++) {
    progress?.(i + 1, at.length);
    try {
      const pl = parseWiki(await getJson(searchUrl('pl', at[i], r)), 'pl');
      const en = pl.length < 8 ? parseWiki(await getJson(searchUrl('en', at[i], r)), 'en') : [];
      for (const x of [...pl, ...en]) { const old = found.get(x.key); if (!old || (old.lang === 'en' && x.lang === 'pl')) found.set(x.key, x); }
    } catch (e) { failed++; err = e; if (failed > 3 && failed === i + 1) break; } // serwer nie działa: nie ma sensu pytać dalej
  }
  if (failed && !found.size) throw err;
  return { items: [...found.values()], failed, of: at.length };
}

// Wybór najlepszych. `items` mają już km (kilometr trasy) i off (metry od trasy).
// Z każdego odcinka 20 km bierzemy tylko kilka, żeby jedno miasto nie zajęło całej listy.
// Na koniec dbamy, żeby każdy włączony rodzaj miał choć trzy miejsca. Reszta czeka pod „Pokaż więcej”.
export function pickBest(items, totalKm, limit = 30) {
  const all = items.map(x => ({ ...x, score: x.base - x.off / 1000 * 2 })).sort((a, b) => b.score - a.score), byKm = (a, b) => a.km - b.km;
  if (limit > 30 && all.length <= limit) return all.sort(byKm);
  const part = 20, cap = Math.max(2, Math.ceil(limit / Math.max(1, totalKm / part))), perPart = {}, perKind = {}, out = new Set();
  const take = x => { out.add(x); perKind[x.kind] = (perKind[x.kind] || 0) + 1; };
  for (const x of all) { const k = Math.floor(x.km / part); if (out.size < limit && (perPart[k] || 0) < Math.min(cap, limit > 30 ? cap : 5)) { perPart[k] = (perPart[k] || 0) + 1; take(x); } }
  for (const x of all) if (!out.has(x) && (perKind[x.kind] || 0) < 3) take(x);
  return [...out].sort(byKm);
}

// Początek artykułu, przycięty na końcu zdania.
export function shorten(text, max = 650) {
  const t = String(text || '').replace(/\s+/g, ' ').trim(); if (t.length <= max) return t;
  const cut = t.slice(0, max), dot = Math.max(...['. ', '! ', '? '].map(x => cut.lastIndexOf(x))); return dot > max * .4 ? cut.slice(0, dot + 1) : cut.replace(/\s\S*$/, '') + '…';
}
export const wikiUrl = x => `https://${x.lang}.wikipedia.org/?curid=${x.pageid}`;
export async function wikiText(x, getJson) {
  const j = await getJson(api(x.lang, { prop: 'extracts', exintro: '1', explaintext: '1', pageids: String(x.pageid) }));
  return shorten(j.query?.pages?.[0]?.extract) || 'Artykuł nie ma wstępu. Otwórz go w Wikipedii.';
}
