"""The Recipe Book integration."""

from __future__ import annotations

import hashlib
import logging
from pathlib import Path

from homeassistant.components import frontend
from homeassistant.components.http import StaticPathConfig
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant

from .const import (
    DOMAIN,
    FRONTEND_SCRIPT_URL,
    MEDIA_SUBDIR,
    PANEL_ICON,
    PANEL_TITLE,
    PANEL_URL_PATH,
    STATIC_URL_BASE,
)
from .views import RecipeCollectionView, RecipeItemView, RecipeStorage, RecipeImageView

_LOGGER = logging.getLogger(__name__)


def _panel_module_url(base_url: str) -> str:
    """Version the panel by its contents, not by the copied file's timestamp."""
    panel_path = Path(__file__).resolve().parent / "www" / "recipe-book-panel.js"
    version = hashlib.sha256(panel_path.read_bytes()).hexdigest()[:16]
    sep = "&" if "?" in base_url else "?"
    return f"{base_url}{sep}v={version}"

async def async_setup(hass: HomeAssistant, config: dict) -> bool:
    """Set up Recipe Book domain (views & static paths)."""
    hass.data.setdefault(DOMAIN, {})

    if not hass.data[DOMAIN].get("http_registered"):
        component_dir = Path(__file__).parent
        www_dir = component_dir / "www"
        media_dir = Path(hass.config.path(MEDIA_SUBDIR))
        await hass.async_add_executor_job(
            lambda: media_dir.mkdir(parents=True, exist_ok=True)
        )

        static_configs = [
            StaticPathConfig(
                url_path=STATIC_URL_BASE,
                path=str(www_dir),
                cache_headers=False,
            )
        ]
        await hass.http.async_register_static_paths(static_configs)

        hass.http.register_view(RecipeCollectionView())
        hass.http.register_view(RecipeItemView())
        hass.http.register_view(RecipeImageView())

        storage = RecipeStorage(hass, media_dir=media_dir)
        await storage.async_load()
        hass.data[DOMAIN]["storage"] = storage
        hass.data[DOMAIN]["http_registered"] = True

    return True


async def async_setup_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    """Set up Recipe Book from a config entry."""
    await async_setup(hass, {})

    panels = hass.data.get("frontend_panels", {})
    module_url = await hass.async_add_executor_job(_panel_module_url, FRONTEND_SCRIPT_URL)
    # A running browser cannot redefine an already registered custom element.
    # Give each module revision its own tag as well as a fresh URL.
    panel_name = f"recipe-book-panel-{module_url.rsplit('=', 1)[-1]}"
    panel_config = {
        "_panel_custom": {
            "name": panel_name,
            "module_url": module_url,
        }
    }

    if PANEL_URL_PATH in panels:
        frontend.async_register_built_in_panel(
            hass,
            component_name="custom",
            sidebar_title=PANEL_TITLE,
            sidebar_icon=PANEL_ICON,
            frontend_url_path=PANEL_URL_PATH,
            config=panel_config,
            require_admin=False,
            update=True,
        )
    else:
        frontend.async_register_built_in_panel(
            hass,
            component_name="custom",
            sidebar_title=PANEL_TITLE,
            sidebar_icon=PANEL_ICON,
            frontend_url_path=PANEL_URL_PATH,
            config=panel_config,
            require_admin=False,
        )

    hass.data[DOMAIN]["panel_registered"] = True
    return True


async def async_unload_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    """Unload a config entry."""
    panels = hass.data.get("frontend_panels", {})
    if PANEL_URL_PATH in panels:
        try:
            frontend.async_remove_panel(hass, PANEL_URL_PATH)
        except Exception:  # noqa: BLE001
            _LOGGER.debug("Nie udało się usunąć panelu %s przy odładowaniu", PANEL_URL_PATH)
    hass.data.get(DOMAIN, {})["panel_registered"] = False
    return True
