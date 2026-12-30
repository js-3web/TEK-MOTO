// store.js — zapisywanie danych w telefonie.
// - Ustawienia (małe) → localStorage: prosty schowek "klucz → tekst".
// - Trasy (duże, plik TET może mieć kilka MB) → IndexedDB: baza danych wbudowana
//   w przeglądarkę. Dane zostają w telefonie, nigdzie nie są wysyłane.

const DEFAULTS = {
  theme: 'auto',        // auto = jak w telefonie; day / night
  prefer: 'very',       // co ważniejsze: 'very' = zakręty, 'scenic' = widoki
  maxDetour: 1.6,       // trasa kręta może być max 1,6× dłuższa od najkrótszej
  variants: 10,         // ile objazdów sprawdzać w trybach "kręta" i "widokowa"
  speedRoad: 70,        // średnia prędkość na asfalcie, km/h (z postojami)
  speedOff: 35,         // średnia prędkość na szutrze/TET, km/h
  tank: 20,             // zbiornik Explorera XCx wg instrukcji: 20 l
  consumption: 6.0,     // spalanie l/100 km (ustaw swoje!)
  reserve: 4,           // rezerwa, której nie planujemy zużyć, l
  fuelRadius: 1500,     // jak daleko od trasy szukać stacji, m
  placeRadius: 1000,    // jak daleko od trasy szukać ciekawych miejsc, m
  gmSegKm: 80,          // długość odcinka linku Google Maps
  gmPerSeg: 9,          // punkty pośrednie w linku (max 9)
  weatherStepKm: 25,    // co ile km sprawdzać pogodę
  navVoice: true        // nawigacja mówi, gdzie skręcić
};

export function loadSettings() {
  try {
    const { apiKey, model, ...saved } = JSON.parse(localStorage.getItem('tekmoto.settings') || '{}'), s = { ...DEFAULTS, ...saved };
    if (apiKey != null || model != null) saveSettings(s); // sprzątanie po usuniętym asystencie AI: klucz znika z telefonu
    return s;
  } catch { return { ...DEFAULTS }; }
}
export function saveSettings(s) {
  try { localStorage.setItem('tekmoto.settings', JSON.stringify(s)); } catch { }
}

// ---- IndexedDB: mała "obietnicowa" (Promise) nakładka ----
function db() {
  return new Promise((res, rej) => {
    // Wersja 2 bazy: doszła szuflada "layers" na ślady TET/RATS.
    // onupgradeneeded uruchamia się tylko przy zmianie numeru wersji.
    const r = indexedDB.open('tekmoto', 2);
    r.onupgradeneeded = () => {
      const d = r.result;
      if (!d.objectStoreNames.contains('routes')) d.createObjectStore('routes', { keyPath: 'id' });
      if (!d.objectStoreNames.contains('layers')) d.createObjectStore('layers', { keyPath: 'id' });
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
async function tx(mode, fn, store = 'routes') {
  const d = await db();
  return new Promise((res, rej) => {
    const t = d.transaction(store, mode);
    const out = fn(t.objectStore(store));
    t.oncomplete = () => res(out?.result ?? out);
    t.onerror = () => rej(t.error);
  });
}
export const saveRoute = r => tx('readwrite', s => s.put(r));
export const deleteRoute = id => tx('readwrite', s => s.delete(id));
const isNav = r => typeof r.id === 'string' && r.id.startsWith('nav:');
export const listRoutes = async () => (await tx('readonly', s => s.getAll())).filter(r => !isNav(r));

// Dane nawigacji leżą w tej samej szufladzie, z przedrostkiem „nav:”, i nie widać ich na liście tras:
// nav:last = trasa ostatniej jazdy (do wznowienia), nav:g:… = wskazówki skrętów, żeby działały bez zasięgu.
export const putNav = (id, data) => tx('readwrite', s => s.put({ ...data, id: 'nav:' + id, t: Date.now() }));
export const getNav = id => tx('readonly', s => s.get('nav:' + id));
export const dropNav = id => tx('readwrite', s => s.delete('nav:' + id));
export async function trimNav(keep = 25) {
  const old = (await tx('readonly', s => s.getAll())).filter(r => isNav(r) && r.id.startsWith('nav:g:')).sort((a, b) => b.t - a.t).slice(keep);
  for (const r of old) await tx('readwrite', s => s.delete(r.id));
}

// Warstwy terenowe: {id, kind: 'TET'|'RATS'|'inne', name, tracks:[{name, pts}], added}
export const saveLayer = l => tx('readwrite', s => s.put(l), 'layers');
export const deleteLayer = id => tx('readwrite', s => s.delete(id), 'layers');
export const listLayers = () => tx('readonly', s => s.getAll(), 'layers');
