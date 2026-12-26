"""Constants for the Recipe Book integration."""

from __future__ import annotations

DOMAIN = "recipe_book"
STORAGE_VERSION = 1
STORAGE_KEY = f"{DOMAIN}_recipes"

PANEL_URL_PATH = "recipe-book"
PANEL_TITLE = "Moje przepisy"
PANEL_ICON = "mdi:book-open-page-variant"

STATIC_URL_BASE = "/recipe_book_static"
FRONTEND_SCRIPT_URL = f"{STATIC_URL_BASE}/recipe-book-panel.js"

MEDIA_SUBDIR = "www/recipe_book"
MEDIA_URL_BASE = "/local/recipe_book"

MAX_UPLOAD_BYTES = 15 * 1024 * 1024  # 15 MB
MAX_NOTE_CHARS = 2000

ALLOWED_IMAGE_TYPES: dict[str, str] = {
    "image/jpeg": ".jpg",
    "image/jpg": ".jpg",
    "image/png": ".png",
    "image/webp": ".webp",
    "image/heic": ".heic",
    "image/heif": ".heif",
}

DEFAULT_CATEGORIES: list[str] = [
    "Ciasta i desery",
    "Obiady",
    "Zupy",
    "Sałatki",
    "Przetwory",
    "Pieczywo",
    "Inne",
]
