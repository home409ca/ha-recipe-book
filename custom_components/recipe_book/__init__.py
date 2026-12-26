"""The Recipe Book integration."""

from __future__ import annotations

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
from .views import RecipeCollectionView, RecipeItemView, RecipeStorage

_LOGGER = logging.getLogger(__name__)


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

        storage = RecipeStorage(hass, media_dir=media_dir)
        await storage.async_load()
        hass.data[DOMAIN]["storage"] = storage
        hass.data[DOMAIN]["http_registered"] = True

    return True


async def async_setup_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    """Set up Recipe Book from a config entry."""
    await async_setup(hass, {})

    if not hass.data[DOMAIN].get("panel_registered"):
        # async_register_built_in_panel jest synchroniczne w aktualnym HA
        frontend.async_register_built_in_panel(
            hass,
            component_name="custom",
            sidebar_title=PANEL_TITLE,
            sidebar_icon=PANEL_ICON,
            frontend_url_path=PANEL_URL_PATH,
            config={
                "_panel_custom": {
                    "name": "recipe-book-panel",
                    "module_url": FRONTEND_SCRIPT_URL,
                }
            },
            require_admin=False,
        )
        hass.data[DOMAIN]["panel_registered"] = True

    return True


async def async_unload_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    """Unload a config entry."""
    if hass.data.get(DOMAIN, {}).get("panel_registered"):
        frontend.async_remove_panel(hass, PANEL_URL_PATH, frontend_url_path_update=True) if False else frontend.async_remove_panel(hass, PANEL_URL_PATH)
        hass.data[DOMAIN]["panel_registered"] = False
    return True
