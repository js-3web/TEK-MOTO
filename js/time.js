// time.js — wszystko o czasie: słońce, podział na dni i ocena, kiedy najlepiej wyjechać.
// Same obliczenia (bez sieci i bez ekranu), więc da się je łatwo przetestować.
// Czas trzymamy jako liczbę sekund od 1.01.1970 UTC ("czas uniksowy") — wtedy porównywanie
// i dodawanie to zwykła arytmetyka, bez zastanawiania się nad strefą i czasem letnim.

const RAD = Math.PI / 180, DAY = 86400;

// Wschód i zachód słońca dla miejsca i doby, w której leży czas t.
// Uproszczony wzór astronomiczny, dokładność ok. 2 minut. Zwraca sekundy albo null (dzień/noc polarna).
export function sunTimes(lat, lon, t) {
  const J0 = 2440587.5;                                   // początek czasu uniksowego w dniach juliańskich
  const dayStart = Math.floor((t + lon / 360 * DAY) / DAY) * DAY; // doba wg czasu słonecznego
  const n = dayStart / DAY + J0 + 0.5 - 2451545;          // dni od 1.01.2000
  const Js = n - lon / 360;
  const M = (357.5291 + 0.98560028 * Js) % 360;           // położenie Ziemi na orbicie
  const C = 1.9148 * Math.sin(M * RAD) + 0.02 * Math.sin(2 * M * RAD) + 0.0003 * Math.sin(3 * M * RAD);
  const L = (M + C + 282.9372) % 360;                     // długość ekliptyczna Słońca
  const noon = 2451545 + Js + 0.0053 * Math.sin(M * RAD) - 0.0069 * Math.sin(2 * L * RAD);
  const sinD = Math.sin(L * RAD) * Math.sin(23.44 * RAD); // deklinacja
  const cosH = (Math.sin(-0.833 * RAD) - Math.sin(lat * RAD) * sinD) / (Math.cos(lat * RAD) * Math.cos(Math.asin(sinD)));
  if (Math.abs(cosH) > 1) return { rise: null, set: null };
  const H = Math.acos(cosH) / RAD / 360;
  const unix = j => (j - J0) * DAY;
  return { rise: unix(noon - H), set: unix(noon + H) };
}
export function isDark(p, t) {
  const s = sunTimes(p[0], p[1], t);
  return s.rise != null && (t < s.rise || t > s.set);
}

// Podział trasy na `n` dni o równym czasie jazdy. timeTo(m) = sekundy jazdy do metra m.
// Zwraca metry końca kolejnych dni (ostatni = meta).
export function splitDays(totalM, n, timeTo) {
  const T = timeTo(totalM), ends = [];
  for (let i = 1; i < n; i++) {
    let lo = 0, hi = totalM;
    for (let k = 0; k < 40; k++) { const mid = (lo + hi) / 2; if (timeTo(mid) < T * i / n) lo = mid; else hi = mid; }
    ends.push(hi);
  }
  return [...ends, totalM];
}

// Start każdego dnia: pierwszy = wybrana godzina wyjazdu, następne o `hour` ("08:30") kolejnych dat.
export function dayStarts(t0, n, hour) {
  const [h, mi] = String(hour || '09:00').split(':').map(Number);
  return Array.from({ length: n }, (_, i) => {
    if (!i) return t0;
    const d = new Date(t0 * 1000); d.setDate(d.getDate() + i); d.setHours(h || 0, mi || 0, 0, 0);
    return d.getTime() / 1000;
  });
}
// O której będę na metrze m, z uwzględnieniem noclegów.
export function arrival(m, ends, starts, timeTo) {
  let i = ends.findIndex(e => m <= e); if (i < 0) i = ends.length - 1;
  return starts[i] + timeTo(m) - timeTo(i ? ends[i - 1] : 0);
}

// Kara pogodowa za jedno miejsce trasy (0 = idealnie). Wartości progowe to rozsądny punkt
// wyjścia, nie norma — można je tu zmienić pod siebie.
export function penalty(w, dark, offroad) {
  let p = 0;
  if (w.code >= 95) p += 60;                                                // burza
  if ([56, 57, 66, 67].includes(w.code) || (w.code >= 71 && w.code <= 77) || w.code === 85 || w.code === 86) p += 80; // lód, śnieg
  if (w.rain >= 0.1) p += 10 + 15 * Math.min(w.rain, 4) * (offroad ? 1.3 : 1);
  else if (w.prob > 40) p += (w.prob - 40) * 0.4;
  if (w.gust > 50) p += (w.gust - 50) * 1.5;
  if (w.temp < 8) p += (8 - w.temp) * 4;
  if (w.temp > 30) p += (w.temp - 30) * 4;
  if (dark) p += offroad ? 35 : 15;
  return p;
}
// Ocena 0–100 całego przejazdu: średnia kar plus udział najgorszego miejsca.
export function rideScore(list) {
  if (!list.length || list.some(x => x == null)) return null; // brak prognozy
  const mean = list.reduce((a, b) => a + b, 0) / list.length;
  return Math.max(0, Math.round(100 - mean - 0.3 * Math.max(...list)));
}
