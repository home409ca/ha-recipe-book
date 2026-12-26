"""HTTP API views for Recipe Book integration."""

from __future__ import annotations

import asyncio
from datetime import datetime, timezone
import logging
from pathlib import Path
from typing import Any
import uuid

from aiohttp import web
from homeassistant.components.http import HomeAssistantView
from homeassistant.core import HomeAssistant
from homeassistant.helpers.storage import Store

from .const import (
    ALLOWED_IMAGE_TYPES,
    DEFAULT_CATEGORIES,
    DOMAIN,
    MAX_UPLOAD_BYTES,
    MEDIA_URL_BASE,
    STORAGE_KEY,
    STORAGE_VERSION,
)

_LOGGER = logging.getLogger(__name__)


def _detect_image_extension(content_type: str, data: bytes) -> str | None:
    """Validate image bytes (magic numbers) and content type; never trust filename."""
    ct = (content_type or "").lower().split(";")[0].strip()

    if data.startswith(b"\xff\xd8\xff"):
        return ".jpg"
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return ".png"
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return ".webp"
    if len(data) >= 12 and data[4:8] == b"ftyp":
        brand = data[8:12]
        if brand in (b"heic", b"heix", b"hevc", b"hevx", b"mif1", b"msf1"):
            return ".heic"
    if ct in ALLOWED_IMAGE_TYPES and len(data) > 64:
        return ALLOWED_IMAGE_TYPES[ct]
    return None


def _safe_resolve_inside(base_dir: Path, filename: str) -> Path | None:
    """Ensure resolved path stays strictly inside base_dir."""
    if not filename or "/" in filename or "\\" in filename or ".." in filename:
        return None
    base_resolved = base_dir.resolve()
    target = (base_resolved / filename).resolve()
    if target.parent != base_resolved:
        return None
    return target


class RecipeStorage:
    """Lock-guarded storage manager for recipes + orphan cleanup."""

    def __init__(self, hass: HomeAssistant, media_dir: Path) -> None:
        self.hass = hass
        self.media_dir = media_dir
        self._store: Store[dict[str, Any]] = Store(
            hass, STORAGE_VERSION, STORAGE_KEY
        )
        self._lock = asyncio.Lock()
        self._recipes: list[dict[str, Any]] = []
        self._categories: list[str] = list(DEFAULT_CATEGORIES)

    async def async_load(self) -> None:
        """Load persisted data and clean up orphaned image files."""
        async with self._lock:
            data = await self._store.async_load()
            if isinstance(data, dict):
                raw_recipes = data.get("recipes")
                if isinstance(raw_recipes, list):
                    self._recipes = [r for r in raw_recipes if isinstance(r, dict)]
                raw_cats = data.get("categories")
                if isinstance(raw_cats, list) and raw_cats:
                    merged = list(DEFAULT_CATEGORIES)
                    for c in raw_cats:
                        if isinstance(c, str) and c.strip() and c not in merged:
                            merged.append(c.strip())
                    self._categories = merged
            else:
                self._recipes = []
                self._categories = list(DEFAULT_CATEGORIES)

            await self._cleanup_orphans_unlocked()

    async def _cleanup_orphans_unlocked(self) -> None:
        """Remove files in media_dir not referenced by any recipe."""
        known_files = {
            r.get("filename")
            for r in self._recipes
            if isinstance(r.get("filename"), str)
        }

        def _delete_orphans() -> int:
            if not self.media_dir.exists():
                return 0
            removed = 0
            base_resolved = self.media_dir.resolve()
            for entry in base_resolved.iterdir():
                if not entry.is_file() or entry.name.startswith("."):
                    continue
                if entry.name not in known_files:
                    try:
                        entry.unlink()
                        removed += 1
                    except OSError as err:
                        _LOGGER.warning("Nie udało się usunąć osieroconego pliku %s: %s", entry.name, err)
            return removed

        removed_count = await self.hass.async_add_executor_job(_delete_orphans)
        if removed_count:
            _LOGGER.info("Usunięto %s osieroconych zdjęć z %s", removed_count, self.media_dir)

    async def _save_unlocked(self) -> None:
        await self._store.async_save(
            {"categories": self._categories, "recipes": self._recipes}
        )

    def _serialize(self, recipe: dict[str, Any]) -> dict[str, Any]:
        filename = recipe["filename"]
        return {
            "id": recipe["id"],
            "title": recipe["title"],
            "category": recipe["category"],
            "created_at": recipe["created_at"],
            "image_url": f"{MEDIA_URL_BASE}/{filename}",
        }

    async def list_recipes(self, query: str = "", category: str = "") -> dict[str, Any]:
        q = query.strip().lower()
        cat = category.strip()
        async with self._lock:
            items = []
            for r in self._recipes:
                if cat and cat != "Wszystkie" and r.get("category") != cat:
                    continue
                if q and q not in str(r.get("title", "")).lower():
                    continue
                items.append(self._serialize(r))
            return {"categories": list(self._categories), "recipes": items}

    async def create_recipe(
        self, title: str, category: str, content_type: str, data: bytes
    ) -> dict[str, Any]:
        clean_title = title.strip()
        if not clean_title:
            raise ValueError("Nazwa przepisu jest wymagana.")
        if len(clean_title) > 160:
            raise ValueError("Nazwa przepisu jest zbyt długa (maks. 160 znaków).")

        clean_category = category.strip() or "Inne"
        if len(data) == 0:
            raise ValueError("Plik zdjęcia jest pusty.")
        if len(data) > MAX_UPLOAD_BYTES:
            raise ValueError("Zdjęcie jest zbyt duże (maks. 15 MB).")

        ext = _detect_image_extension(content_type, data)
        if ext is None:
            raise ValueError("Nieobsługiwany format zdjęcia. Dozwolone: JPG, PNG, WEBP, HEIC.")

        recipe_id = uuid.uuid4().hex
        safe_filename = f"{recipe_id}{ext}"
        target_path = _safe_resolve_inside(self.media_dir, safe_filename)
        if target_path is None:
            raise ValueError("Nieprawidłowa ścieżka zapisu zdjęcia.")

        def _write_file() -> None:
            self.media_dir.mkdir(parents=True, exist_ok=True)
            tmp_path = self.media_dir / f".tmp_{recipe_id}{ext}"
            tmp_path.write_bytes(data)
            tmp_path.replace(target_path)

        await self.hass.async_add_executor_job(_write_file)

        record = {
            "id": recipe_id,
            "title": clean_title,
            "category": clean_category,
            "filename": safe_filename,
            "created_at": datetime.now(timezone.utc).isoformat(),
        }

        async with self._lock:
            if clean_category not in self._categories:
                self._categories.append(clean_category)
            self._recipes.insert(0, record)
            try:
                await self._save_unlocked()
            except Exception:
                self._recipes = [r for r in self._recipes if r.get("id") != recipe_id]
                await self.hass.async_add_executor_job(
                    lambda: target_path.unlink(missing_ok=True)
                )
                raise
            return self._serialize(record)

    async def delete_recipe(self, recipe_id: str) -> bool:
        async with self._lock:
            idx = next(
                (i for i, r in enumerate(self._recipes) if r.get("id") == recipe_id),
                None,
            )
            if idx is None:
                return False

            record = self._recipes[idx]
            filename = str(record.get("filename", ""))
            target_path = _safe_resolve_inside(self.media_dir, filename)

            backup = list(self._recipes)
            self._recipes.pop(idx)
            try:
                await self._save_unlocked()
            except Exception:
                self._recipes = backup
                raise

            if target_path is not None:
                await self.hass.async_add_executor_job(
                    lambda: target_path.unlink(missing_ok=True)
                )
            return True


def _get_storage(request: web.Request) -> RecipeStorage:
    hass: HomeAssistant = request.app["hass"]
    storage = hass.data.get(DOMAIN, {}).get("storage")
    if not isinstance(storage, RecipeStorage):
        raise web.HTTPServiceUnavailable(text="Magazyn przepisów nie jest gotowy.")
    return storage


class RecipeCollectionView(HomeAssistantView):
    """GET and POST /api/recipe_book/recipes."""

    url = "/api/recipe_book/recipes"
    name = "api:recipe_book:recipes"
    requires_auth = True

    async def get(self, request: web.Request) -> web.Response:
        storage = _get_storage(request)
        payload = await storage.list_recipes(
            query=request.query.get("q", ""),
            category=request.query.get("category", ""),
        )
        return self.json(payload)

    async def post(self, request: web.Request) -> web.Response:
        storage = _get_storage(request)
        if not (request.content_type or "").startswith("multipart/"):
            return self.json_message("Oczekiwano żądania multipart/form-data.", status_code=400)

        try:
            reader = await request.multipart()
        except Exception:
            return self.json_message("Nieprawidłowe dane formularza.", status_code=400)

        title = ""
        category = "Inne"
        image_bytes: bytes | None = None
        image_content_type = ""
        total_read = 0

        while True:
            part = await reader.next()
            if part is None:
                break
            field_name = part.name or ""
            if field_name == "title":
                raw = await part.read(decode=False)
                title = raw.decode("utf-8", errors="replace").strip()
            elif field_name == "category":
                raw = await part.read(decode=False)
                category = raw.decode("utf-8", errors="replace").strip() or "Inne"
            elif field_name == "image":
                image_content_type = part.headers.get("Content-Type", "")
                chunks: list[bytes] = []
                while True:
                    chunk = await part.read_chunk(size=65536)
                    if not chunk:
                        break
                    total_read += len(chunk)
                    if total_read > MAX_UPLOAD_BYTES:
                        return self.json_message("Zdjęcie jest zbyt duże (maks. 15 MB).", status_code=413)
                    chunks.append(chunk)
                image_bytes = b"".join(chunks)

        if image_bytes is None:
            return self.json_message("Brak pliku zdjęcia.", status_code=400)

        try:
            created = await storage.create_recipe(
                title=title,
                category=category,
                content_type=image_content_type,
                data=image_bytes,
            )
        except ValueError as err:
            return self.json_message(str(err), status_code=400)
        except Exception:
            _LOGGER.exception("Błąd podczas zapisywania przepisu")
            return self.json_message("Wystąpił błąd podczas zapisywania przepisu.", status_code=500)

        return self.json({"recipe": created}, status_code=201)


class RecipeItemView(HomeAssistantView):
    """DELETE /api/recipe_book/recipes/{recipe_id}."""

    url = "/api/recipe_book/recipes/{recipe_id}"
    name = "api:recipe_book:recipe_item"
    requires_auth = True

    async def delete(self, request: web.Request, recipe_id: str) -> web.Response:
        storage = _get_storage(request)
        if not recipe_id or not recipe_id.isalnum():
            return self.json_message("Nieprawidłowy identyfikator przepisu.", status_code=400)

        try:
            deleted = await storage.delete_recipe(recipe_id)
        except Exception:
            _LOGGER.exception("Błąd podczas usuwania przepisu %s", recipe_id)
            return self.json_message("Wystąpił błąd podczas usuwania przepisu.", status_code=500)

        if not deleted:
            return self.json_message("Nie znaleziono przepisu.", status_code=404)

        return self.json({"deleted": True, "id": recipe_id})
