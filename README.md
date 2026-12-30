# TEK-MOTO — planer tras motocyklowych

Prywatna aplikacja webowa (PWA) do planowania wyjazdów motocyklem. Działa na iPhonie z ekranu głównego, hostowana na GitHub Pages.

**Nawigacja w trakcie jazdy odbywa się w innych aplikacjach:** OsmAnd (teren, ślady GPX, CarPlay) albo Google Maps (asfalt, CarPlay). TEK-MOTO służy do przygotowania trasy.

## Co potrafi (wersja 0.11)

- **Nawigacja w aplikacji** (przycisk „Jedź”): mapa podąża za kierunkiem jazdy, głos zapowiada skręty, a przed każdym skrętem widać zbliżenie skrzyżowania z góry. Po zjechaniu z trasy program prowadzi z powrotem. Wskazówki przygotowane w domu działają bez zasięgu (`js/navlogic.js`, `js/navmap.js`, `js/nav.js`). Telefon musi mieć włączony ekran; CarPlay nie jest dostępny dla stron internetowych.

- **Etapy**: przy każdym odcinku między punktami osobno wybierasz drogę szybką, krętą, widokową albo teren (po wczytanych śladach TET/RATS). Zmiana jednego etapu nie rusza pozostałych, a całość to jeden plik GPX (`js/stages.js`).
- **Czas jazdy z mapy dróg**: autostrada, kręty asfalt i teren mają różne prędkości, więc podział na dni jest bliższy rzeczywistości.

| Zakładka | Funkcja |
|---|---|
| Planer | **Trasa do celu** (szybka; **kręta**: najpierw zakręty, potem widoki; **widokowa**: najpierw widoki, potem zakręty) albo **losowa pętla** o zadanej długości i kierunku. Linię trasy można przytrzymać i przeciągnąć na inną drogę. Sprawdzanie nawierzchni i możliwych zakazów wjazdu |
| Teren | Ślady TET i RATS zapisane w telefonie, edytor odcinków: dojazd, powrót inną drogą, zjazd na stację, wycinanie, omijanie asfaltem, cofanie |
| Pogoda | Pogoda na godzinę przejazdu, podpowiedź najlepszego dnia i godziny wyjazdu, zachód słońca, podział na dni z noclegami |
| Po drodze | Stacje i plan tankowania, ciekawe miejsca z Wikipedii (zdjęcie, opis, zapis do GPX), jedzenie, widoki, atrakcje, odpoczynek, kempingi, serwisy moto |
| Eksport | Jeden plik GPX do OsmAnd (z punktami: stacje, noclegi, wybrane miejsca), linki do Google Maps |
| Trasy | Foldery, notatki, „przejechana”, kopia zapasowa do pliku, przesyłanie trasy kodami QR lub linkiem |
| Opcje | Motyw, motocykl i zasięg, planowanie |

Na szerokim ekranie (od 900 px) panel stoi z lewej strony, więc wygodnie planuje się na laptopie.

## Instalacja na iPhonie

1. Otwórz w **Safari** adres strony z GitHub Pages.
2. Stuknij **Udostępnij → Do ekranu początkowego**.
3. Aplikacja otwiera się teraz bez paska przeglądarki, jak zwykła aplikacja.

## Wygląd (od wersji 0.5)

- **Kolory:** papier mapy (#F3F5F1), grafitowa zieleń tekstu, leśna zieleń (#3E6B57) dla wybranych elementów i bursztyn „hi-vis” (#FFB000) dla głównych akcji. Na mapie asfalt jest czerwono-pomarańczowy, a teren ochrowy. Tryb nocny podmienia zmienne CSS (`[data-theme="night"]` w `css/app.css`) i przyciemnia mapę filtrem.
- **Pismo:** Barlow i Barlow Condensed (licencja SIL OFL, pliki w `vendor/fonts/`), wzorowane na tablicach drogowych.
- **Karta trasy:** duże liczby oraz profil trasy rysowany na `<canvas>` (`drawProfile` w `app.js`), z ikonami pogody i kreskami stacji.
- **Ikony:** zestaw SVG zdefiniowany raz na górze `index.html` (`<symbol id="i-…">`) i wstawiany przez `<use href="#i-…">`.

## Jak to jest zbudowane (dla nauki)

Aplikacja nie ma serwera. To zwykłe pliki (HTML, CSS, JavaScript), które GitHub Pages wysyła do telefonu. Cała logika działa **w przeglądarce telefonu**, a dane pochodzą z darmowych, publicznych usług (API).

```
index.html            szkielet strony: mapa + panel z zakładkami
css/app.css           wygląd: zmienne kolorów, motyw dzień/noc, komponenty
css/fonts.css         kroje Barlow (lokalne pliki, działają offline)
js/app.js             "mózg": obsługa przycisków, stan aplikacji, rysowanie na mapie
js/geo.js             matematyka: odległości, krętość, upraszczanie linii, plan tankowania
js/gpx.js             czytanie i zapis plików GPX (to zwykły XML)
js/gmaps.js           budowa linków do Google Maps (limit 9 punktów na link)
js/services.js        zapytania do usług: trasy, wyszukiwarka, pogoda, stacje, Claude
js/time.js            słońce, podział na dni, ocena godziny wyjazdu
js/scenery.js         ocena krajobrazu i szukanie najładniejszej trasy
js/surface.js         nawierzchnia: dopasowanie trasy do dróg z OpenStreetMap
js/share.js           pakowanie trasy do linku i kodów QR
js/library.js         zakładka Trasy: zapisane trasy, kopia, wysyłanie i skanowanie
js/store.js           zapis ustawień (localStorage) oraz tras i warstw TET/RATS (IndexedDB) w telefonie
sw.js                 service worker: aplikacja otwiera się także bez internetu
manifest.webmanifest  opis aplikacji dla telefonu (nazwa, ikona, kolory)
vendor/qr/            kody QR: qrcode-generator (MIT), jsQR (Apache 2.0)
vendor/leaflet/       biblioteka map Leaflet 1.9.4 (licencja BSD-2)
tests/                testy matematyki: npm test
```

**Przepływ danych przy „Wyznacz trasę”:**
punkty → `services.js` pyta OSRM i BRouter → kilka wariantów → `geo.js` liczy krętość (suma skrętów w stopniach na km) → wybór wariantu → `app.js` rysuje go na mapie.

**Jak działa „bardzo kręta”:** `geo.js → detourVariant` stawia punkty z boku prostej między Twoimi punktami (losowo w lewo lub w prawo, 12–24% długości odcinka). OSRM wyznacza trasę przez nie z pominięciem autostrad. `bendiness` liczy sumę łagodnych łuków na km, pomijając skręty na skrzyżowaniach, a `selfOverlap` odrzuca warianty z jazdą tam i z powrotem.

**Jak działa edytor:** `geo.js → composeSegments / splitSegmentsAt / sliceSegments` operują na liście odcinków `{type, name, pts}`. Każda edycja w `app.js → editRoute` tworzy nową listę, a poprzednią odkłada na stos `state.history`. Na tym polega „Cofnij”. Czas przejazdu liczy `timeAt` osobno dla asfaltu i terenu.

**Jak działa „Kręta” i „Widokowa”:** `scenery.js → loadField` pobiera mapę pokrycia terenu (CORINE) i wysokości, a `buildField` liczy dla każdej kratki przyrodę i rzeźbę. `scenicLines` ocenia 500 losowych przebiegów, najlepsze trafiają do OSRM, a `mutate` ulepsza zwycięzcę. Wagi oceny są w `WEIGHTS` — **ćwiczenie 3:** zwiększ `rel` (pagórki) kosztem `quiet` i porównaj propozycje. O kolejności decyduje `rank`: najpierw główne kryterium w przedziałach, w środku przedziału drugie.

**Jak działa przeciąganie trasy:** `app.js → lineDrag` łapie palec (przytrzymanie 0,3 s) lub mysz, a `dragRoute` przelicza tylko okolicę złapanego miejsca (`geo.js → dragWindow`). Reszta trasy zostaje bez zmian.

**Jak działa nawierzchnia:** `services.js → waysAlong` pobiera drogi leżące do 18 m od trasy, a `surface.js → matchSurface` co 50 m wybiera tę, która biegnie w tym samym kierunku. Tagi OSM (`surface`, `tracktype`, `motor_vehicle`) zamienia na grupy i ostrzeżenia.

**Ćwiczenie 2:** w `js/time.js`, w funkcji `penalty`, zmień próg temperatury `w.temp < 8` na `< 12` i zobacz, jak zmienią się oceny w „Kiedy najlepiej jechać?”.

**Ćwiczenie na początek:** w `js/geo.js`, w funkcji `bendiness`, zmień próg `Math.abs(win) > 55` na `> 90` i sprawdź, jak zmieni się wynik tej samej trasy (zaczną się liczyć ostre skręty).

## Uruchomienie na komputerze

```bash
python -m http.server 8000     # w folderze projektu
# potem w przeglądarce: http://localhost:8000
npm test                       # testy (wymaga Node.js 22+)
```

## Usługi i zasady korzystania

| Usługa | Do czego | Zasady |
|---|---|---|
| OpenStreetMap (kafelki) | mapa | widoczna atrybucja; zakaz pobierania map na zapas (dlatego nie ma map offline) |
| OSRM demo | trasy | niekomercyjnie, max 1 zapytanie/s |
| BRouter | warianty tras | publiczny serwer, bez gwarancji dostępności |
| Nominatim | wyszukiwarka | max 1 zapytanie/s |
| Open-Meteo | pogoda | darmowe niekomercyjnie, CC BY 4.0, < 10 000 zapytań/dzień |
| CORINE Land Cover 2018 (EEA) | krajobraz (pierwsze źródło) | dane Copernicus, otwarte, z podaniem źródła |
| ESA WorldCover 2021 (Terrascope) | krajobraz (gdy CORINE nie odpowiada) | CC BY 4.0, z podaniem źródła |
| Terrain Tiles (AWS) | wysokości | otwarte dane, z podaniem źródła |
| Wikipedia (pl, en) | ciekawe miejsca i opisy | teksty CC BY-SA 4.0 z podaniem źródła, zapytania po kolei |
| Overpass API | stacje paliw | publiczny serwer, rozsądne użycie |

## Planowanie poza telefonem

Folder `narzedzia` służy do przygotowania trasy na komputerze: `trasa.mjs` robi link z planem i plik GPX, `kody.py` rysuje kod QR do zeskanowania w zakładce Trasy.

## Prywatność i ograniczenia

- **Pliki TET i RATS nie są częścią repozytorium.** Regulamin TET zabrania ich rozpowszechniania i użycia komercyjnego, więc wczytujesz własne pliki, pobrane przez siebie.
- Trasa „kręta” jest przybliżeniem. Pewną krętość dają punkty pośrednie na znanych drogach.
- Legalności dróg leśnych nie da się sprawdzić automatycznie. O tym, czy wolno wjechać, decyduje oznakowanie na miejscu.
