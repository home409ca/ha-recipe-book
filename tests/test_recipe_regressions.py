"""Isolated API/storage regression tests; HA and aiohttp are stubbed intentionally."""

import copy
import hashlib
import importlib
from pathlib import Path
import sys
import tempfile
import types
import unittest
from unittest.mock import patch


class Response:
    def __init__(self, payload, status=200):
        self.payload = payload
        self.status = status
        self.headers = {}


class View:
    def json(self, payload, status_code=200):
        return Response(payload, status_code)

    def json_message(self, message, status_code=200):
        return self.json({"message": message}, status_code)


class Store:
    __class_getitem__ = classmethod(lambda cls, _: cls)

    def __init__(self, hass, version, key):
        self.hass = hass

    async def async_load(self):
        return copy.deepcopy(self.hass.persisted)

    async def async_save(self, data):
        if self.hass.fail_save:
            raise OSError("simulated disk failure")
        self.hass.persisted = copy.deepcopy(data)


class Hass:
    def __init__(self):
        self.data = {}
        self.persisted = None
        self.fail_save = False

    async def async_add_executor_job(self, fn, *args):
        return fn(*args)


class Request:
    content_type = "application/json"
    query = {}

    def __init__(self, hass, body=None):
        self.app = {"hass": hass}
        self.body = body

    async def json(self):
        return self.body


def load_integration():
    modules = {}

    def stub(name, **attrs):
        mod = types.ModuleType(name)
        mod.__dict__.update(attrs)
        modules[name] = mod
        return mod

    stub("aiohttp", web=types.SimpleNamespace())
    stub("homeassistant")
    frontend = stub("homeassistant.components.frontend")
    stub("homeassistant.components", frontend=frontend)
    stub("homeassistant.components.http", HomeAssistantView=View, StaticPathConfig=object)
    stub("homeassistant.config_entries", ConfigEntry=object)
    stub("homeassistant.core", HomeAssistant=Hass)
    stub("homeassistant.helpers")
    stub("homeassistant.helpers.storage", Store=Store)

    root = Path(__file__).resolve().parents[1]
    sys.path.insert(0, str(root))
    try:
        with patch.dict(sys.modules, modules):
            integration = importlib.import_module("custom_components.recipe_book")
            views = importlib.import_module("custom_components.recipe_book.views")
    finally:
        sys.path.pop(0)
    return integration, views


integration, views = load_integration()


class RecipeRegressionTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.hass = Hass()
        self.storage = views.RecipeStorage(self.hass, Path(self.temp.name))
        self.hass.data["recipe_book"] = {"storage": self.storage}
        self.recipe = await self.storage.create_recipe(
            "Zupa", "Obiady", "Notatka", 0, [("image/jpeg", b"\xff\xd8\xfftest")]
        )

    async def test_patch_persists_category_after_reload(self):
        response = await views.RecipeItemView().patch(
            Request(self.hass, {"category": "  Moje   zupy  "}), self.recipe["id"]
        )
        self.assertEqual(response.status, 200)
        self.assertEqual(response.payload["recipe"]["category"], "Moje zupy")
        self.assertEqual(response.payload["recipe"]["note"], "Notatka")
        reloaded = views.RecipeStorage(self.hass, Path(self.temp.name))
        await reloaded.async_load()
        data = await reloaded.list_recipes(category="Moje zupy")
        self.assertEqual(data["recipes"][0]["id"], self.recipe["id"])
        self.assertIn("Moje zupy", data["categories"])
        self.assertEqual((await reloaded.list_recipes(category="Obiady"))["recipes"], [])

    async def test_save_failure_rolls_back_both_lists(self):
        self.hass.fail_save = True
        with self.assertRaises(OSError):
            await self.storage.update_recipe(self.recipe["id"], category="Nowa")
        data = await self.storage.list_recipes()
        self.assertNotIn("Nowa", data["categories"])
        self.assertEqual(data["recipes"][0]["category"], "Obiady")

    async def test_invalid_category_or_cover_does_not_change_storage(self):
        for body in ({"category": " "}, {"category": 123}, {"category": None},
                     {"category": "Nowa", "cover_index": 99}):
            response = await views.RecipeItemView().patch(Request(self.hass, body), self.recipe["id"])
            self.assertEqual(response.status, 400)
        data = await self.storage.list_recipes()
        self.assertEqual(data["recipes"][0]["category"], "Obiady")
        self.assertNotIn("Nowa", data["categories"])

    async def test_note_only_does_not_change_category(self):
        response = await views.RecipeItemView().patch(
            Request(self.hass, {"note": "Nowa notatka"}), self.recipe["id"]
        )
        self.assertEqual(response.payload["recipe"]["category"], "Obiady")
        self.assertEqual(response.payload["recipe"]["note"], "Nowa notatka")

    async def test_list_response_not_cached(self):
        response = await views.RecipeCollectionView().get(Request(self.hass))
        self.assertEqual(response.headers["Cache-Control"], "no-store")

    async def test_add_category_failure_does_not_leave_phantom_category(self):
        self.hass.fail_save = True
        response = await views.RecipeItemView().patch(Request(self.hass, {"category": "Nowa"}), "categories")
        self.assertEqual(response.status, 500)
        self.assertNotIn("Nowa", (await self.storage.list_recipes())["categories"])

    def test_module_url_uses_content_hash(self):
        path = Path(integration.__file__).parent / "www" / "recipe-book-panel.js"
        version = hashlib.sha256(path.read_bytes()).hexdigest()[:16]
        self.assertEqual(integration._panel_module_url("/panel.js"), f"/panel.js?v={version}")

    async def test_registered_panel_name_matches_module_version(self):
        self.hass.data["recipe_book"]["http_registered"] = True
        with patch.object(integration.frontend, "async_register_built_in_panel", create=True) as register:
            self.assertTrue(await integration.async_setup_entry(self.hass, object()))
        custom = register.call_args.kwargs["config"]["_panel_custom"]
        version = custom["module_url"].split("?v=")[1]
        self.assertEqual(custom["name"], f"recipe-book-panel-{version}")

    async def test_real_thumbnail_cached_and_original_unchanged(self):
        try:
            from PIL import Image
        except ImportError:
            self.skipTest("Pillow not installed")
        original = Path(self.temp.name) / "large.jpg"
        Image.new("RGB", (2400, 1800), "blue").save(original)
        original_bytes = original.read_bytes()
        thumb = await self.storage.ensure_thumb(original.name)
        self.assertNotEqual(thumb, original)
        with Image.open(thumb) as image:
            self.assertEqual(image.format, "JPEG")
            self.assertEqual(image.size, (480, 360))
        modified = thumb.stat().st_mtime_ns
        self.assertEqual(await self.storage.ensure_thumb(original.name), thumb)
        self.assertEqual(thumb.stat().st_mtime_ns, modified)
        self.assertEqual(original.read_bytes(), original_bytes)
        preview = await self.storage.ensure_thumb(original.name, max_side=1200)
        self.assertNotEqual(preview, thumb)
        with Image.open(preview) as image:
            self.assertEqual(image.size, (1200, 900))


if __name__ == "__main__":
    unittest.main()
