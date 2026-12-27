# Recipe Book (`ha-recipe-book`)

Prosta, prywatna integracja dla **Home Assistant** (zgodna z **HACS**), umożliwiająca zapisywanie własnych przepisów jako zdjęć (z aparatu telefonu lub galerii) wraz z nazwą, kategorią i komentarzem — w pełni lokalnie, bez OCR, AI i usług chmurowych.

## Funkcje
- Dodawanie wielu zdjęć do jednego przepisu (np. kilka stron notatek + zdjęcie gotowego dania) z wyborem **zdjęcia głównego**.
- Komentarz / notatka do przepisu (zapisywana przy dodawaniu i edytowana w widoku przepisu).
- Powiększanie i przesuwanie zdjęć gestami (dwa palce / pinch-to-zoom, przesuwanie, podwójne stuknięcie, kółko myszy, przyciski `+`/`-`/Reset).
- Siatka kafelków „Moje przepisy”, wyszukiwanie po nazwie i komentarzu oraz filtrowanie po kategoriach.
- Lokalne zdjęcia w `/config/www/recipe_book/`, metadane w `homeassistant.helpers.storage.Store`.
- Automatyczne sprzątanie osieroconych plików przy starcie oraz rollback przy błędzie zapisu.

## Wersja 1.7.1

- Zmiana kategorii istniejącego przepisu jest zapisywana i potwierdzana przez serwer; lista jest odświeżana z uwzględnieniem aktywnego filtra.
- Panel ma identyfikator i adres modułu zależne od zawartości JavaScript, aby ograniczyć problemy ze starymi wersjami w aplikacji mobilnej. Numer wersji jest widoczny przy tytule panelu.
- Miniatury listy i galerii mają maksymalnie 480 px, a podgląd otwartego przepisu maksymalnie 1200 px. Oryginał jest pobierany przy powiększeniu lub użyciu opcji pobierania zdjęcia. Jeżeli Pillow nie może wygenerować podglądu, serwer zwraca oryginał.
- Zdjęcia pobierane są z autoryzacją, z ograniczoną pamięcią podręczną (32 MiB i 160 pozycji na otwarty panel) oraz bez powielania jednoczesnych żądań tego samego pliku.
- Zdjęcie główne jest pierwsze w galerii; indeksy zdjęć w magazynie pozostają niezmienione.

### Aktualizacja ręczna

Wykonaj kopię zapasową Home Assistant. Zastąp pliki w `/config/custom_components/recipe_book/` zawartością katalogu `custom_components/recipe_book/` z tej wersji, a następnie uruchom ponownie Home Assistant. Nie zastępuj katalogu `/config/www/recipe_book/` ani plików `.storage`. Na telefonie całkowicie zamknij i ponownie uruchom aplikację HA, otwórz panel „Moje przepisy” i sprawdź, czy obok tytułu widnieje `v1.7.1`. Nie trzeba dodawać osobnego zasobu Lovelace — integracja rejestruje własny panel.

### Testy lokalne

Z katalogu projektu uruchom `python -m unittest discover -s tests -v` oraz `node --test tests/frontend.test.cjs`. Testy Pythona korzystają z atrap usług HA i aiohttp; test generowania miniatur używa Pillow, jeśli jest dostępne. Testy nie zastępują sprawdzenia na działającej instancji HA.

## Instalacja przez HACS
1. W Home Assistant przejdź do **HACS** → **Integracje** → menu (⋮) → **Niestandardowe repozytoria**.
2. Dodaj URL repozytorium `https://github.com/home409ca/ha-recipe-book`, kategoria: **Integration**.
3. Zainstaluj **Recipe Book** i uruchom ponownie Home Assistant.
4. Przejdź do **Ustawienia** → **Urządzenia oraz usługi** → **Dodaj integrację** → wyszukaj **Recipe Book**.
5. W panelu bocznym pojawi się pozycja **Moje przepisy** (`/recipe-book`).

## Licencja
MIT
