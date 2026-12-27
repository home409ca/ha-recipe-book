const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

test('panel regressions', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'recipe-panel-test-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const modulePath = path.join(tmp, 'recipe-panel.mjs');
  fs.copyFileSync(path.join(__dirname, '../custom_components/recipe_book/www/recipe-book-panel.js'), modulePath);
  const registry = new Map();
  global.customElements = { get: (name) => registry.get(name), define: (name, value) => registry.set(name, value) };
  global.HTMLElement = class { attachShadow() { this.shadowRoot = {}; } };
  global.window = { location: { origin: 'https://ha.example' } };
  const revision = '0123456789abcdef';
  await import(`${pathToFileURL(modulePath).href}?v=${revision}`);
  const Panel = registry.get(`recipe-book-panel-${revision}`);
  assert.ok(Panel, 'versioned element registered');
  const newPanel = () => {
    const panel = new Panel();
    panel._render = () => {};
    panel._hass = {};
    return panel;
  };

  await t.test('server response is authoritative, no optimistic category', async () => {
    const panel = newPanel();
    const original = { id: 'a', category: 'Obiady' };
    panel._recipes = [original];
    panel._selectedRecipe = original;
    global.fetch = async (url, opts) => {
      assert.equal(opts.method, 'PATCH');
      assert.equal(JSON.parse(opts.body).category, 'Zupy');
      return { ok: true, json: async () => ({ recipe: original }) };
    };
    await assert.rejects(panel._patchRecipe('a', { category: 'Zupy' }), /nie zapisał/);
    assert.equal(panel._selectedRecipe.category, 'Obiady');
    global.fetch = async () => ({ ok: true, json: async () => ({ recipe: { id: 'a', category: 'Zupy' } }) });
    await panel._patchRecipe('a', { category: 'Zupy' });
    assert.equal(panel._selectedRecipe.category, 'Zupy');
    assert.equal(panel._recipes[0].category, 'Zupy');
  });

  await t.test('authenticated media, shared cache, and full quality only on zoom', async () => {
    const panel = newPanel();
    const calls = [];
    panel._hass = { fetchWithAuth: async (src) => {
      calls.push(src);
      return { ok: true, blob: async () => new Blob(['image'], { type: 'image/jpeg' }) };
    } };
    const original = '/api/recipe_book/media/a.jpg';
    const thumb = panel._thumbUrl(original, 1200);
    assert.match(thumb, /thumb=1&size=1200$/);
    const img = { isConnected: true, dataset: { mediaSrc: thumb, originalSrc: original }, style: {}, alt: 'recipe' };
    panel.shadowRoot.querySelectorAll = () => [img];
    panel.shadowRoot.querySelector = (selector) => selector === '#zoom-img' ? img : null;
    panel._bindMediaImages();
    await new Promise(setImmediate);
    assert.deepEqual(calls, [thumb]);
    assert.match(img.src, /^blob:/);
    await Promise.all([panel._getMediaBlob(thumb), panel._getMediaBlob(thumb)]);
    assert.deepEqual(calls, [thumb], 'cached preview reused');
    panel._zoomScale = 2;
    panel._applyZoomTransform();
    await new Promise(setImmediate);
    assert.deepEqual(calls, [thumb, original]);
    assert.equal(img.dataset.fullLoaded, '1');
    panel._applyZoomTransform();
    assert.equal(calls.length, 2);
    panel.disconnectedCallback();
    assert.equal(panel._mediaCache.size, 0);
  });

  await t.test('cover first, API indexes preserved', () => {
    const panel = newPanel();
    panel._selectedRecipe = { cover_index: 2, images: [
      { index: 0, url: 'a', is_cover: false }, { index: 1, url: 'b', is_cover: false },
      { index: 2, url: 'c', is_cover: true },
    ] };
    assert.deepEqual(panel._detailImages().map((img) => img.index), [2, 0, 1]);
    assert.deepEqual(panel._selectedRecipe.images.map((img) => img.index), [0, 1, 2]);
  });

  await t.test('new JS revision has a different element name', async () => {
    const next = 'fedcba9876543210';
    await import(`${pathToFileURL(modulePath).href}?v=${next}`);
    assert.ok(registry.get(`recipe-book-panel-${next}`));
    assert.notEqual(registry.get(`recipe-book-panel-${next}`), Panel);
  });
});
