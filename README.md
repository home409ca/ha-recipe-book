# Recipe Book (`ha-recipe-book`)

Prosta, prywatna integracja dla **Home Assistant** (zgodna z **HACS**), umożliwiająca zapisywanie własnych przepisów jako zdjęć (z aparatu telefonu lub galerii) wraz z nazwą, kategorią i komentarzem — w pełni lokalnie, bez OCR, AI i usług chmurowych.

## Funkcje
- Dodawanie wielu zdjęć do jednego przepisu (np. kilka stron notatek + zdjęcie gotowego dania) z wyborem **zdjęcia głównego**.
- Komentarz / notatka do przepisu (zapisywana przy dodawaniu i edytowana w widoku przepisu).
- Powiększanie i przesuwanie zdjęć gestami (dwa palce / pinch-to-zoom, przesuwanie, podwójne stuknięcie, kółko myszy, przyciski `+`/`-`/Reset).
- Siatka kafelków „Moje przepisy”, wyszukiwanie po nazwie i komentarzu oraz filtrowanie po kategoriach.
- Lokalne zdjęcia w `/config/www/recipe_book/`, metadane w `homeassistant.helpers.storage.Store`.
- Automatyczne sprzątanie osieroconych plików przy starcie oraz rollback przy błędzie zapisu.

## Instalacja przez HACS
1. W Home Assistant przejdź do **HACS** → **Integracje** → menu (⋮) → **Niestandardowe repozytoria**.
2. Dodaj URL repozytorium `https://github.com/home409ca/ha-recipe-book`, kategoria: **Integration**.
3. Zainstaluj **Recipe Book** i uruchom ponownie Home Assistant.
4. Przejdź do **Ustawienia** → **Urządzenia oraz usługi** → **Dodaj integrację** → wyszukaj **Recipe Book**.
5. W panelu bocznym pojawi się pozycja **Moje przepisy** (`/recipe-book`).

## Licencja
MIT
