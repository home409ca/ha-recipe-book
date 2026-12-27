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
    MAX_NOTE_CHARS,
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

    @staticmethod
    def _recipe_filenames(recipe: dict[str, Any]) -> list[str]:
        files = recipe.get("filenames")
        if isinstance(files, list) and files:
            return [f for f in files if isinstance(f, str) and f]
        legacy = recipe.get("filename")
        return [legacy] if isinstance(legacy, str) and legacy else []

    async def async_load(self) -> None:
        """Load persisted data, normalize legacy entries, and clean up orphans."""
        async with self._lock:
            data = await self._store.async_load()
            if isinstance(data, dict):
                raw_recipes = data.get("recipes")
                if isinstance(raw_recipes, list):
                    normalized: list[dict[str, Any]] = []
                    for r in raw_recipes:
                        if not isinstance(r, dict):
                            continue
                        files = self._recipe_filenames(r)
                        cover_idx = int(r.get("cover_index", 0) or 0)
                        if cover_idx < 0 or cover_idx >= len(files):
                            cover_idx = 0
                        entry = dict(r)
                        entry["filenames"] = files
                        entry["cover_index"] = cover_idx
                        entry["note"] = str(r.get("note", "") or "")
                        normalized.append(entry)
                    self._recipes = normalized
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
        known_files: set[str] = set()
        for r in self._recipes:
            known_files.update(self._recipe_filenames(r))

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
                        _LOGGER.warning(
                            "Nie udało się usunąć osieroconego pliku %s: %s",
                            entry.name,
                            err,
                        )
            return removed

        removed_count = await self.hass.async_add_executor_job(_delete_orphans)
        if removed_count:
            _LOGGER.info(
                "Usunięto %s osieroconych zdjęć z %s", removed_count, self.media_dir
            )

    async def ensure_thumb(self, filename: str, max_side: int = 480) -> Path | None:
        """Return path to cached thumbnail if Pillow is available, else original file."""
        def _make() -> Path | None:
            src_path = _safe_resolve_inside(self.media_dir, filename)
            if src_path is None or not src_path.is_file():
                return None
            thumbs_dir = self.media_dir / "thumbs"
            thumb_path = _safe_resolve_inside(thumbs_dir, f"{src_path.stem}_{max_side}.jpg")
            if thumb_path is None:
                return src_path
            try:
                if thumb_path.stat().st_mtime >= src_path.stat().st_mtime:
                    return thumb_path
            except OSError:
                pass
            try:
                from PIL import Image, ImageOps  # type: ignore
            except Exception:
                return src_path

            try:
                thumbs_dir.mkdir(parents=True, exist_ok=True)
                with Image.open(src_path) as im:
                    if im.format == "JPEG":
                        im.draft("RGB", (max_side, max_side))
                    im = ImageOps.exif_transpose(im)
                    if im.mode not in ("RGB", "L"):
                        im = im.convert("RGB")
                    im.thumbnail((max_side, max_side))
                    tmp = thumbs_dir / f".tmp_{uuid.uuid4().hex}.jpg"
                    try:
                        im.save(tmp, format="JPEG", quality=85 if max_side > 480 else 78, optimize=True)
                        tmp.replace(thumb_path)
                    finally:
                        tmp.unlink(missing_ok=True)
                return thumb_path
            except Exception:
                return src_path

        return await self.hass.async_add_executor_job(_make)

    async def rebuild_thumbs(self, max_side: int = 480) -> int:
        """Delete existing thumbs/ cache and regenerate thumbnails for all recipes."""
        thumbs_dir = self.media_dir / "thumbs"

        def _clear() -> None:
            if thumbs_dir.exists():
                for entry in thumbs_dir.iterdir():
                    if entry.is_file():
                        entry.unlink(missing_ok=True)

        await self.hass.async_add_executor_job(_clear)

        known_files: list[str] = []
        async with self._lock:
            for r in self._recipes:
                for fn in self._recipe_filenames(r):
                    if fn not in known_files:
                        known_files.append(fn)

        rebuilt = 0
        for fn in known_files:
            path = await self.ensure_thumb(fn, max_side=max_side)
            if path is not None and path.parent == thumbs_dir:
                rebuilt += 1
        return rebuilt

    async def _save_unlocked(self) -> None:
        await self._store.async_save(
            {"categories": self._categories, "recipes": self._recipes}
        )

    def _serialize(self, recipe: dict[str, Any]) -> dict[str, Any]:
        files = self._recipe_filenames(recipe)
        cover_idx = int(recipe.get("cover_index", 0) or 0)
        if cover_idx < 0 or cover_idx >= len(files):
            cover_idx = 0
        urls = [f"/api/recipe_book/media/{fn}" for fn in files]
        cover_url = urls[cover_idx] if urls else ""
        return {
            "id": recipe["id"],
            "title": recipe["title"],
            "category": recipe["category"],
            "note": str(recipe.get("note", "") or ""),
            "created_at": recipe["created_at"],
            "cover_index": cover_idx,
            "image_url": cover_url or (f"/api/recipe_book/media/{files[0]}" if files else ""),
            "images": [
                {"index": i, "url": u, "is_cover": i == cover_idx}
                for i, u in enumerate(urls)
            ],
        }

    async def list_recipes(self, query: str = "", category: str = "") -> dict[str, Any]:
        q = query.strip().lower()
        cat = category.strip()
        async with self._lock:
            items = []
            for r in self._recipes:
                if cat and cat != "Wszystkie" and r.get("category") != cat:
                    continue
                haystack = f"{r.get('title', '')} {r.get('note', '')}".lower()
                if q and q not in haystack:
                    continue
                items.append(self._serialize(r))
            return {"categories": list(self._categories), "recipes": items}

    async def create_recipe(
        self,
        title: str,
        category: str,
        note: str,
        cover_index: int,
        uploads: list[tuple[str, bytes]],
    ) -> dict[str, Any]:
        clean_title = title.strip()
        if not clean_title:
            raise ValueError("Nazwa przepisu jest wymagana.")
        if len(clean_title) > 160:
            raise ValueError("Nazwa przepisu jest zbyt długa (maks. 160 znaków).")

        clean_category = category.strip() or "Inne"
        clean_note = note.strip()[:MAX_NOTE_CHARS]

        if not uploads:
            raise ValueError("Wybierz co najmniej jedno zdjęcie.")

        saved_paths: list[Path] = []
        filenames: list[str] = []

        try:
            for content_type, data in uploads:
                if len(data) == 0:
                    raise ValueError("Jeden z plików zdjęcia jest pusty.")
                if len(data) > MAX_UPLOAD_BYTES:
                    raise ValueError("Zdjęcie jest zbyt duże (maks. 15 MB).")
                ext = _detect_image_extension(content_type, data)
                if ext is None:
                    raise ValueError(
                        "Nieobsługiwany format zdjęcia. Dozwolone: JPG, PNG, WEBP, HEIC."
                    )

                photo_id = uuid.uuid4().hex
                safe_filename = f"{photo_id}{ext}"
                target_path = _safe_resolve_inside(self.media_dir, safe_filename)
                if target_path is None:
                    raise ValueError("Nieprawidłowa ścieżka zapisu zdjęcia.")

                def _write_file(
                    path: Path = target_path,
                    payload: bytes = data,
                    pid: str = photo_id,
                    ext_s: str = ext,
                ) -> None:
                    self.media_dir.mkdir(parents=True, exist_ok=True)
                    tmp_path = self.media_dir / f".tmp_{pid}{ext_s}"
                    tmp_path.write_bytes(payload)
                    tmp_path.replace(path)

                await self.hass.async_add_executor_job(_write_file)
                saved_paths.append(target_path)
                filenames.append(safe_filename)

            safe_cover = cover_index if 0 <= cover_index < len(filenames) else 0
            recipe_id = uuid.uuid4().hex
            record = {
                "id": recipe_id,
                "title": clean_title,
                "category": clean_category,
                "note": clean_note,
                "filenames": filenames,
                "cover_index": safe_cover,
                "created_at": datetime.now(timezone.utc).isoformat(),
            }

            async with self._lock:
                if clean_category not in self._categories:
                    self._categories.append(clean_category)
                self._recipes.insert(0, record)
                try:
                    await self._save_unlocked()
                except Exception:
                    self._recipes = [
                        r for r in self._recipes if r.get("id") != recipe_id
                    ]
                    raise
                return self._serialize(record)
        except Exception:
            for p in saved_paths:
                await self.hass.async_add_executor_job(
                    lambda path=p: path.unlink(missing_ok=True)
                )
            raise

    async def update_recipe(
        self,
        recipe_id: str,
        note: str | None = None,
        cover_index: int | None = None,
        category: str | None = None,
    ) -> dict[str, Any] | None:
        async with self._lock:
            idx = next(
                (i for i, r in enumerate(self._recipes) if r.get("id") == recipe_id),
                None,
            )
            if idx is None:
                return None

            backup = [dict(r) for r in self._recipes]
            categories = list(self._categories)
            record = dict(self._recipes[idx])
            files = self._recipe_filenames(record)
            record["filenames"] = files

            if note is not None:
                record["note"] = note.strip()[:MAX_NOTE_CHARS]
            if category is not None:
                clean_cat = " ".join(category.strip().split())[:60]
                if not clean_cat:
                    raise ValueError("Nazwa kategorii jest wymagana.")
                record["category"] = clean_cat
                if clean_cat not in categories:
                    categories.append(clean_cat)
            if cover_index is not None:
                if cover_index < 0 or cover_index >= len(files):
                    raise ValueError("Nieprawidłowy indeks zdjęcia głównego.")
                record["cover_index"] = cover_index

            previous_categories = self._categories
            self._categories = categories
            self._recipes[idx] = record
            try:
                await self._save_unlocked()
                _LOGGER.debug("Zapisano kategorię %s dla przepisu %s", record.get("category"), recipe_id)
            except Exception:
                self._recipes = backup
                self._categories = previous_categories
                raise
            return self._serialize(record)

    async def add_recipe_images(
        self, recipe_id: str, uploads: list[tuple[str, bytes]]
    ) -> dict[str, Any] | None:
        """Append new images to an existing recipe."""
        if not uploads:
            raise ValueError("Wybierz co najmniej jedno zdjęcie.")

        saved_paths: list[Path] = []
        new_filenames: list[str] = []

        try:
            for content_type, data in uploads:
                if len(data) == 0:
                    raise ValueError("Jeden z plików zdjęcia jest pusty.")
                if len(data) > MAX_UPLOAD_BYTES:
                    raise ValueError("Zdjęcie jest zbyt duże (maks. 15 MB).")
                ext = _detect_image_extension(content_type, data)
                if ext is None:
                    raise ValueError(
                        "Nieobsługiwany format zdjęcia. Dozwolone: JPG, PNG, WEBP, HEIC."
                    )

                photo_id = uuid.uuid4().hex
                safe_filename = f"{photo_id}{ext}"
                target_path = _safe_resolve_inside(self.media_dir, safe_filename)
                if target_path is None:
                    raise ValueError("Nieprawidłowa ścieżka zapisu zdjęcia.")

                def _write_file(
                    path: Path = target_path,
                    payload: bytes = data,
                    pid: str = photo_id,
                    ext_s: str = ext,
                ) -> None:
                    self.media_dir.mkdir(parents=True, exist_ok=True)
                    tmp_path = self.media_dir / f".tmp_{pid}{ext_s}"
                    tmp_path.write_bytes(payload)
                    tmp_path.replace(path)

                await self.hass.async_add_executor_job(_write_file)
                saved_paths.append(target_path)
                new_filenames.append(safe_filename)

            async with self._lock:
                idx = next(
                    (i for i, r in enumerate(self._recipes) if r.get("id") == recipe_id),
                    None,
                )
                if idx is None:
                    raise KeyError(recipe_id)

                backup = [dict(r) for r in self._recipes]
                record = dict(self._recipes[idx])
                files = list(self._recipe_filenames(record))
                files.extend(new_filenames)
                record["filenames"] = files
                self._recipes[idx] = record
                try:
                    await self._save_unlocked()
                except Exception:
                    self._recipes = backup
                    raise
                return self._serialize(record)
        except KeyError:
            for p in saved_paths:
                await self.hass.async_add_executor_job(
                    lambda path=p: path.unlink(missing_ok=True)
                )
            return None
        except Exception:
            for p in saved_paths:
                await self.hass.async_add_executor_job(
                    lambda path=p: path.unlink(missing_ok=True)
                )
            raise

    async def replace_recipe_image(
        self, recipe_id: str, index: int, content_type: str, data: bytes
    ) -> dict[str, Any] | None:
        """Replace a single image at `index` and delete the old file safely."""
        if len(data) == 0:
            raise ValueError("Plik zdjęcia jest pusty.")
        if len(data) > MAX_UPLOAD_BYTES:
            raise ValueError("Zdjęcie jest zbyt duże (maks. 15 MB).")
        ext = _detect_image_extension(content_type, data)
        if ext is None:
            raise ValueError(
                "Nieobsługiwany format zdjęcia. Dozwolone: JPG, PNG, WEBP, HEIC."
            )

        photo_id = uuid.uuid4().hex
        safe_filename = f"{photo_id}{ext}"
        target_path = _safe_resolve_inside(self.media_dir, safe_filename)
        if target_path is None:
            raise ValueError("Nieprawidłowa ścieżka zapisu zdjęcia.")

        def _write_file() -> None:
            self.media_dir.mkdir(parents=True, exist_ok=True)
            tmp_path = self.media_dir / f".tmp_{photo_id}{ext}"
            tmp_path.write_bytes(data)
            tmp_path.replace(target_path)

        await self.hass.async_add_executor_job(_write_file)

        old_path: Path | None = None
        async with self._lock:
            idx = next(
                (i for i, r in enumerate(self._recipes) if r.get("id") == recipe_id),
                None,
            )
            if idx is None:
                await self.hass.async_add_executor_job(
                    lambda: target_path.unlink(missing_ok=True)
                )
                return None

            backup = [dict(r) for r in self._recipes]
            record = dict(self._recipes[idx])
            files = list(self._recipe_filenames(record))
            if index < 0 or index >= len(files):
                await self.hass.async_add_executor_job(
                    lambda: target_path.unlink(missing_ok=True)
                )
                raise ValueError("Nieprawidłowy indeks zdjęcia do podmiany.")

            old_filename = files[index]
            old_path = _safe_resolve_inside(self.media_dir, old_filename)
            files[index] = safe_filename
            record["filenames"] = files
            self._recipes[idx] = record

            try:
                await self._save_unlocked()
            except Exception:
                self._recipes = backup
                await self.hass.async_add_executor_job(
                    lambda: target_path.unlink(missing_ok=True)
                )
                raise

        if old_path is not None and old_path != target_path:
            await self.hass.async_add_executor_job(
                lambda p=old_path: p.unlink(missing_ok=True)
            )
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
            filenames = self._recipe_filenames(record)

            backup = list(self._recipes)
            self._recipes.pop(idx)
            try:
                await self._save_unlocked()
            except Exception:
                self._recipes = backup
                raise

            for fn in filenames:
                target_path = _safe_resolve_inside(self.media_dir, fn)
                if target_path is not None:
                    await self.hass.async_add_executor_job(
                        lambda path=target_path: path.unlink(missing_ok=True)
                    )
            return True


def _get_storage(request: web.Request) -> RecipeStorage:
    hass: HomeAssistant = request.app["hass"]
    storage = hass.data.get(DOMAIN, {}).get("storage")
    if not isinstance(storage, RecipeStorage):
        raise web.HTTPServiceUnavailable(text="Magazyn przepisów nie jest gotowy.")
    return storage


class RecipeImageView(HomeAssistantView):
    """GET /api/recipe_book/media/{filename} with optional ?thumb=1 and cache headers."""

    url = "/api/recipe_book/media/{filename}"
    name = "api:recipe_book:media"
    requires_auth = True

    async def get(self, request: web.Request, filename: str) -> web.Response:
        storage = _get_storage(request)
        use_thumb = request.query.get("thumb") in ("1", "true", "yes")
        if use_thumb:
            max_side = 1200 if request.query.get("size") == "1200" else 480
            file_to_send = await storage.ensure_thumb(filename, max_side=max_side)
        else:
            def _resolve_file() -> Path | None:
                target = _safe_resolve_inside(storage.media_dir, filename)
                return target if target is not None and target.is_file() else None

            file_to_send = await storage.hass.async_add_executor_job(_resolve_file)
        if file_to_send is None:
            return self.json_message("Nie znaleziono pliku.", status_code=404)

        headers = {
            "Cache-Control": (
                "private, max-age=86400"
                if use_thumb
                else "private, max-age=3600"
            ),
            "X-Content-Type-Options": "nosniff",
        }
        return web.FileResponse(path=file_to_send, headers=headers)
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
        response = self.json(payload)
        response.headers["Cache-Control"] = "no-store"
        return response

    async def post(self, request: web.Request) -> web.Response:
        storage = _get_storage(request)
        if not (request.content_type or "").startswith("multipart/"):
            return self.json_message(
                "Oczekiwano żądania multipart/form-data.", status_code=400
            )

        try:
            reader = await request.multipart()
        except Exception:
            return self.json_message("Nieprawidłowe dane formularza.", status_code=400)

        title = ""
        category = "Inne"
        note = ""
        cover_index = 0
        uploads: list[tuple[str, bytes]] = []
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
            elif field_name == "note":
                raw = await part.read(decode=False)
                note = raw.decode("utf-8", errors="replace").strip()
            elif field_name == "cover_index":
                raw = await part.read(decode=False)
                try:
                    cover_index = int(raw.decode("utf-8", errors="replace").strip())
                except ValueError:
                    cover_index = 0
            elif field_name == "image":
                image_content_type = part.headers.get("Content-Type", "")
                chunks: list[bytes] = []
                while True:
                    chunk = await part.read_chunk(size=65536)
                    if not chunk:
                        break
                    total_read += len(chunk)
                    if total_read > MAX_UPLOAD_BYTES * 6:
                        return self.json_message(
                            "Łączny rozmiar zdjęć jest zbyt duży.", status_code=413
                        )
                    chunks.append(chunk)
                uploads.append((image_content_type, b"".join(chunks)))

        if not uploads:
            return self.json_message("Brak pliku zdjęcia.", status_code=400)

        try:
            created = await storage.create_recipe(
                title=title,
                category=category,
                note=note,
                cover_index=cover_index,
                uploads=uploads,
            )
        except ValueError as err:
            return self.json_message(str(err), status_code=400)
        except Exception:
            _LOGGER.exception("Błąd podczas zapisywania przepisu")
            return self.json_message(
                "Wystąpił błąd podczas zapisywania przepisu.", status_code=500
            )

        return self.json({"recipe": created}, status_code=201)


class RecipeItemView(HomeAssistantView):
    """PATCH and DELETE /api/recipe_book/recipes/{recipe_id}."""

    url = "/api/recipe_book/recipes/{recipe_id}"
    name = "api:recipe_book:recipe_item"
    requires_auth = True

    async def patch(self, request: web.Request, recipe_id: str) -> web.Response:
        storage = _get_storage(request)

        if recipe_id == "categories":
            content_type = request.content_type or ""
            if not content_type.startswith("application/json"):
                return self.json_message("Oczekiwano JSON.", status_code=400)
            try:
                body = await request.json()
            except Exception:
                return self.json_message("Nieprawidłowy JSON.", status_code=400)

            raw_cat = body.get("category", "") if isinstance(body, dict) else ""
            clean_cat = " ".join(raw_cat.split())[:60] if isinstance(raw_cat, str) else ""
            if not clean_cat:
                return self.json_message("Nazwa kategorii jest wymagana.", status_code=400)

            async with storage._lock:
                if clean_cat not in storage._categories:
                    previous_categories = storage._categories
                    storage._categories = [*previous_categories, clean_cat]
                    try:
                        await storage._save_unlocked()
                    except Exception:
                        storage._categories = previous_categories
                        _LOGGER.exception("Błąd podczas zapisywania kategorii")
                        return self.json_message("Nie udało się zapisać kategorii.", status_code=500)
                cats = list(storage._categories)
            return self.json({"categories": cats})

        if not recipe_id or not recipe_id.isalnum():
            return self.json_message(
                "Nieprawidłowy identyfikator przepisu.", status_code=400
            )

        content_type = request.content_type or ""
        if content_type.startswith("multipart/"):
            try:
                reader = await request.multipart()
            except Exception:
                return self.json_message("Nieprawidłowe dane formularza.", status_code=400)

            action = "add"
            replace_index = -1
            uploads: list[tuple[str, bytes]] = []
            total_read = 0

            while True:
                part = await reader.next()
                if part is None:
                    break
                field = part.name or ""
                if field == "action":
                    raw = await part.read(decode=False)
                    action = raw.decode("utf-8", errors="replace").strip()
                elif field == "replace_index":
                    raw = await part.read(decode=False)
                    try:
                        replace_index = int(raw.decode("utf-8", errors="replace").strip())
                    except ValueError:
                        replace_index = -1
                elif field == "image":
                    img_ct = part.headers.get("Content-Type", "")
                    chunks: list[bytes] = []
                    while True:
                        chunk = await part.read_chunk(size=65536)
                        if not chunk:
                            break
                        total_read += len(chunk)
                        if total_read > MAX_UPLOAD_BYTES * 6:
                            return self.json_message(
                                "Łączny rozmiar zdjęć jest zbyt duży.", status_code=413
                            )
                        chunks.append(chunk)
                    uploads.append((img_ct, b"".join(chunks)))

            try:
                if action == "replace":
                    if not uploads:
                        return self.json_message("Brak pliku zdjęcia.", status_code=400)
                    img_ct, img_bytes = uploads[0]
                    updated = await storage.replace_recipe_image(
                        recipe_id=recipe_id,
                        index=replace_index,
                        content_type=img_ct,
                        data=img_bytes,
                    )
                else:
                    updated = await storage.add_recipe_images(
                        recipe_id=recipe_id, uploads=uploads
                    )
            except ValueError as err:
                return self.json_message(str(err), status_code=400)
            except Exception:
                _LOGGER.exception("Błąd podczas aktualizacji zdjęć przepisu %s", recipe_id)
                return self.json_message(
                    "Wystąpił błąd podczas zapisywania zdjęć.", status_code=500
                )

            if updated is None:
                return self.json_message("Nie znaleziono przepisu.", status_code=404)
            return self.json({"recipe": updated})

        try:
            body = await request.json()
        except Exception:
            return self.json_message("Nieprawidłowy JSON.", status_code=400)

        if not isinstance(body, dict):
            return self.json_message("Nieprawidłowe dane.", status_code=400)

        category = body.get("category")
        if "category" in body and (
            not isinstance(category, str) or not category.strip()
        ):
            return self.json_message("Nazwa kategorii jest wymagana.", status_code=400)

        custom_cat = body.get("add_category")
        if isinstance(custom_cat, str) and custom_cat.strip():
            clean_cat = custom_cat.strip()[:60]
            async with storage._lock:
                if clean_cat not in storage._categories:
                    storage._categories.append(clean_cat)
                    await storage._save_unlocked()

        note = (
            body["note"]
            if "note" in body and isinstance(body["note"], str)
            else None
        )
        cover_index = (
            body["cover_index"]
            if "cover_index" in body
            and isinstance(body["cover_index"], int)
            and not isinstance(body["cover_index"], bool)
            else None
        )

        try:
            updated = await storage.update_recipe(
                recipe_id=recipe_id, note=note, cover_index=cover_index, category=category
            )
        except ValueError as err:
            return self.json_message(str(err), status_code=400)
        except Exception:
            _LOGGER.exception("Błąd podczas aktualizacji przepisu %s", recipe_id)
            return self.json_message(
                "Wystąpił błąd podczas zapisywania zmian.", status_code=500
            )

        if updated is None:
            return self.json_message("Nie znaleziono przepisu.", status_code=404)

        return self.json({"recipe": updated})

    async def delete(self, request: web.Request, recipe_id: str) -> web.Response:
        storage = _get_storage(request)
        if not recipe_id or not recipe_id.isalnum():
            return self.json_message(
                "Nieprawidłowy identyfikator przepisu.", status_code=400
            )

        try:
            deleted = await storage.delete_recipe(recipe_id)
        except Exception:
            _LOGGER.exception("Błąd podczas usuwania przepisu %s", recipe_id)
            return self.json_message(
                "Wystąpił błąd podczas usuwania przepisu.", status_code=500
            )

        if not deleted:
            return self.json_message("Nie znaleziono przepisu.", status_code=404)

        return self.json({"deleted": True, "id": recipe_id})
