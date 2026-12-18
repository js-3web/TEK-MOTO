# TEK-MOTO — planer tras motocyklowych

Prywatna aplikacja webowa (PWA) do planowania wyjazdów motocyklem. Działa na iPhonie z ekranu głównego, hostowana na GitHub Pages.

**Nawigacja w trakcie jazdy odbywa się w innych aplikacjach:** OsmAnd (teren, ślady GPX, CarPlay) albo Google Maps (asfalt, CarPlay). TEK-MOTO służy do przygotowania trasy.

## Co potrafi (wersja 0.5)

| Zakładka | Funkcja |
|---|---|
| 🧭 Plan | Punkty z wyszukiwarki, dotknięcia mapy albo GPS; trasa **szybka**, **kręta** (najlepszy z wariantów OSRM i BRouter) lub **bardzo kręta** (dodatkowo ~10 objazdów bocznymi drogami, wybór wg liczby łuków na km) |
| 🏕️ TET/RATS | Pliki TET i RATS wczytane raz zostają w telefonie jako warstwy na mapie (TET żółty, RATS zielony). Stuknięcie śladu: jedź stąd do końca lub do początku, cały ślad albo wyznacz dojazd z Twojej pozycji. Jest też jednorazowy import innego GPX |
| ✏️ Edytor (w zakładce TET/RATS) | Trasa składa się z odcinków: teren (żółty) i asfalt (pomarańczowy). Możesz dodać dojazd i powrót asfaltem, zjazd na stację lub do punktu z powrotem w to samo miejsce, wyciąć odcinek dwoma stuknięciami na mapie i ominąć fragment asfaltem. Jest „Cofnij”. Pogoda i stacje działają od razu w tej zakładce |
| 🌦️ Pogoda | Prognoza na **godzinę przejazdu** w punktach co 25 km: opady, porywy, temperatura i ostrzeżenia |
| ⛽ Paliwo | Stacje z OpenStreetMap wzdłuż trasy, miejsca tankowania przy zasięgu z ustawień, ostrzeżenie o dziurach |
| 📤 Eksport | GPX do OsmAnd (przez „Udostępnij”), linki do Google Maps dzielone na odcinki, zapis tras w telefonie |
| 🤖 AI | Claude planuje trasę z opisu i ocenia przygotowany plan (pogoda, paliwo, czas). Wymaga własnego klucza API |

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
js/store.js           zapis ustawień (localStorage) oraz tras i warstw TET/RATS (IndexedDB) w telefonie
sw.js                 service worker: aplikacja otwiera się także bez internetu
manifest.webmanifest  opis aplikacji dla telefonu (nazwa, ikona, kolory)
vendor/leaflet/       biblioteka map Leaflet 1.9.4 (licencja BSD-2)
tests/                testy matematyki: npm test
```

**Przepływ danych przy „Wyznacz trasę”:**
punkty → `services.js` pyta OSRM i BRouter → kilka wariantów → `geo.js` liczy krętość (suma skrętów w stopniach na km) → wybór wariantu → `app.js` rysuje go na mapie.

**Jak działa „bardzo kręta”:** `geo.js → detourVariant` stawia punkty z boku prostej między Twoimi punktami (losowo w lewo lub w prawo, 12–24% długości odcinka). OSRM wyznacza trasę przez nie z pominięciem autostrad. `bendiness` liczy sumę łagodnych łuków na km, pomijając skręty na skrzyżowaniach, a `selfOverlap` odrzuca warianty z jazdą tam i z powrotem.

**Jak działa edytor:** `geo.js → composeSegments / splitSegmentsAt / sliceSegments` operują na liście odcinków `{type, name, pts}`. Każda edycja w `app.js → editRoute` tworzy nową listę, a poprzednią odkłada na stos `state.history`. Na tym polega „Cofnij”. Czas przejazdu liczy `timeAt` osobno dla asfaltu i terenu.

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
| Overpass API | stacje paliw | publiczny serwer, rozsądne użycie |
| Anthropic API | asystent AI | płatne wg zużycia, własny klucz |

## Prywatność i ograniczenia

- **Pliki TET i RATS nie są częścią repozytorium.** Regulamin TET zabrania ich rozpowszechniania i użycia komercyjnego, więc wczytujesz własne pliki, pobrane przez siebie.
- Klucz API zostaje tylko w pamięci przeglądarki na Twoim telefonie. Nie wpisuj go na cudzym urządzeniu.
- Trasa „kręta” jest przybliżeniem. Pewną krętość dają punkty pośrednie na znanych drogach.
- Legalności dróg leśnych nie da się sprawdzić automatycznie. O tym, czy wolno wjechać, decyduje oznakowanie na miejscu.
