# Recipe Book (`ha-recipe-book`)

Prosta, prywatna integracja dla **Home Assistant** (zgodna z **HACS**), umożliwiająca zapisywanie własnych przepisów jako zdjęć (z aparatu telefonu lub galerii) wraz z nazwą i kategorią — w pełni lokalnie, bez OCR, AI i usług chmurowych.

## Funkcje
- Dodawanie przepisów ze zdjęciem z aparatu lub galerii (wygodne na Androidzie i iOS).
- Siatka kafelków „Moje przepisy”, wyszukiwanie po nazwie i filtrowanie po kategoriach.
- Podgląd zdjęcia w dużym rozmiarze oraz usuwanie przepisu wraz z plikiem.
- Lokalne zdjęcia w `/config/www/recipe_book/`, metadane w `homeassistant.helpers.storage.Store`.
- Automatyczne sprzątanie osieroconych plików przy starcie oraz rollback przy błędzie zapisu.

## Instalacja przez HACS
1. W Home Assistant przejdź do **HACS** → **Integracje** → menu (⋮) → **Niestandardowe repozytoria**.
2. Dodaj URL repozytorium `https://github.com/home409ca/ha-recipe-book`, kategoria: **Integration**.
3. Zainstaluj **Recipe Book** i uruchom ponownie Home Assistant.
4. Przejdź do **Ustawienia** → **Urządzenia oraz usługi** → **Dodaj integrację** → wyszukaj **Recipe Book**.
5. W panelu bocznym pojawi się pozycja **Moje przepisy**.

## Instalacja ręczna
Skopiuj katalog `custom_components/recipe_book` do `/config/custom_components/recipe_book` i zrestartuj Home Assistant.

## Licencja
MIT
