const DEFAULT_CATEGORIES = [
  "Ciasta i desery",
  "Obiady",
  "Zupy",
  "Sałatki",
  "Przetwory",
  "Pieczywo",
  "Inne",
];
const moduleRevision = new URL(import.meta.url).searchParams.get("v") || "";
const PANEL_REVISION = /^[a-f0-9]{16}$/.test(moduleRevision) ? moduleRevision : "";
const PANEL_NAME = PANEL_REVISION
  ? `recipe-book-panel-${PANEL_REVISION}`
  : "recipe-book-panel";

class RecipeBookPanel extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._hass = null;
    this._recipes = [];
    this._categories = [...DEFAULT_CATEGORIES];
    this._search = "";
    this._category = "Wszystkie";
    this._loading = false;
    this._error = "";
    this._modalOpen = false;
    this._selectedRecipe = null;
    this._detailImageIndex = 0;
    this._noteDraft = "";
    this._noteOpen = false;
    this._menuOpen = false;
    this._categoryPickerOpen = false;
    this._savingNote = false;
    this._savingCategory = false;
    this._submitting = false;
    this._submitError = "";
    this._selectedFiles = [];
    this._coverIndex = 0;
    this._highQuality = false;
    this._draftTitle = "";
    this._draftCategory = "Ciasta i desery";
    this._draftNote = "";
    this._newCategory = "";
    this._searchDebounce = null;
    this._listAbort = null;
    this._mediaAbort = null;
    this._mediaObserver = null;
    this._mediaUrls = new Set();
    this._mediaSession = null;
    this._mediaCache = new Map();
    this._mediaCacheBytes = 0;
    this._mediaPending = new Map();
    this._initialized = false;

    this._zoomScale = 1;
    this._zoomX = 0;
    this._zoomY = 0;
    this._pointers = new Map();
    this._pinchStartDist = 0;
    this._pinchStartScale = 1;
    this._panStart = null;
    this._lastTapTime = 0;
  }

  connectedCallback() {
    if (this._initialized && this._hass) {
      this._fetchRecipes();
    }
  }

  disconnectedCallback() {
    this._clearMedia();
    this._mediaSession?.abort();
    this._mediaSession = null;
    this._mediaCache.clear();
    this._mediaCacheBytes = 0;
    this._mediaPending.clear();
    this._listAbort?.abort();
    this._listAbort = null;
    clearTimeout(this._searchDebounce);
  }

  set hass(hass) {
    this._hass = hass;
    if (!this._initialized) {
      this._initialized = true;
      this._render();
      this._fetchRecipes();
    }
  }

  _authHeaders() {
    const headers = {};
    const token = this._hass?.auth?.data?.access_token;
    if (token) headers.Authorization = `Bearer ${token}`;
    return headers;
  }

  _fetchMedia(src, options = {}) {
    if (typeof this._hass?.fetchWithAuth === "function") {
      return this._hass.fetchWithAuth(src, options);
    }
    return fetch(src, {
      ...options,
      headers: { ...this._authHeaders(), ...options.headers },
      credentials: "same-origin",
    });
  }

  _thumbUrl(src, size = 480) {
    if (!src) return "";
    const url = new URL(src, window.location.origin);
    url.searchParams.set("thumb", "1");
    if (size === 1200) url.searchParams.set("size", "1200");
    return url.pathname + url.search;
  }

  _detailImages() {
    const images = (this._selectedRecipe?.images || []).map((img, idx) => ({
      ...img, index: Number.isInteger(img.index) ? img.index : idx,
    }));
    const coverIndex = this._selectedRecipe?.cover_index ?? 0;
    // Display the cover first without changing the indexes expected by the API.
    return images.sort((a, b) => Number(b.index === coverIndex) - Number(a.index === coverIndex));
  }

  async _getMediaBlob(src) {
    if (!src?.startsWith("/api/recipe_book/media/")) throw new Error("Nieprawidłowy adres zdjęcia.");
    if (this._mediaCache.has(src)) {
      const cached = this._mediaCache.get(src);
      this._mediaCache.delete(src);
      this._mediaCache.set(src, cached);
      return cached;
    }
    if (this._mediaPending.has(src)) return this._mediaPending.get(src);
    const session = this._mediaSession ?? (this._mediaSession = new AbortController());
    const pending = (async () => {
      const resp = await this._fetchMedia(src, { signal: session.signal });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const blob = await resp.blob();
      if (session.signal.aborted) throw new Error("Anulowano pobieranie zdjęcia.");
      const limit = 32 * 1024 * 1024;
      if (blob.size <= limit) {
        while (this._mediaCache.size && (this._mediaCache.size >= 160 || this._mediaCacheBytes + blob.size > limit)) {
          const oldest = this._mediaCache.keys().next().value;
          this._mediaCacheBytes -= this._mediaCache.get(oldest).size;
          this._mediaCache.delete(oldest);
        }
        this._mediaCache.set(src, blob);
        this._mediaCacheBytes += blob.size;
      }
      return blob;
    })();
    this._mediaPending.set(src, pending);
    try { return await pending; }
    finally {
      if (this._mediaPending.get(src) === pending) this._mediaPending.delete(src);
    }
  }

  _mergeCategories(incoming) {
    const merged = [...this._categories];
    for (const c of incoming || []) {
      if (typeof c === "string" && c.trim() && !merged.includes(c.trim())) {
        merged.push(c.trim());
      }
    }
    this._categories = merged;
  }

  async _fetchRecipes() {
    if (!this._hass) return;
    this._loading = true;
    this._error = "";
    this._render();

    const params = new URLSearchParams();
    if (this._search.trim()) params.set("q", this._search.trim());
    if (this._category && this._category !== "Wszystkie") {
      params.set("category", this._category);
    }

    if (this._listAbort) {
      try { this._listAbort.abort(); } catch (_) {}
    }
    const controller = new AbortController();
    this._listAbort = controller;

    try {
      params.set("_ts", String(Date.now()));
      const resp = await fetch(`/api/recipe_book/recipes?${params.toString()}`, {
        headers: this._authHeaders(),
        credentials: "same-origin",
        cache: "no-store",
        signal: controller.signal,
      });
      if (!resp.ok) throw new Error((await resp.text()) || `Błąd HTTP ${resp.status}`);
      const data = await resp.json();
      if (this._listAbort !== controller) return;
      this._recipes = Array.isArray(data.recipes) ? data.recipes : [];
      if (Array.isArray(data.categories) && data.categories.length) {
        this._mergeCategories(data.categories);
      }
      for (const r of this._recipes) {
        if (r?.category) this._mergeCategories([r.category]);
      }
    } catch (err) {
      if (err?.name === "AbortError" || this._listAbort !== controller) return;
      this._error = `Nie udało się pobrać przepisów: ${err.message || err}`;
    } finally {
      if (this._listAbort === controller) {
        this._listAbort = null;
        this._loading = false;
        this._render();
      }
    }
  }

  _clearDraftFiles() {
    for (const item of this._selectedFiles) {
      if (item?.url) URL.revokeObjectURL(item.url);
    }
    this._selectedFiles = [];
    this._coverIndex = 0;
  }

  _openAddModal() {
    this._clearDraftFiles();
    this._draftTitle = "";
    this._draftCategory = this._categories[0] || "Inne";
    this._draftNote = "";
    this._newCategory = "";
    this._submitError = "";
    this._modalOpen = true;
    this._render();
  }

  _closeAddModal() {
    this._clearDraftFiles();
    this._submitError = "";
    this._modalOpen = false;
    this._render();
  }

  _handleFilesAdded(fileList) {
    this._submitError = "";
    const incoming = Array.from(fileList || []);
    if (!incoming.length) return;
    const maxBytes = 15 * 1024 * 1024;
    const next = [...this._selectedFiles];
    for (const file of incoming) {
      if (file.size > maxBytes) {
        this._submitError = `Plik „${file.name}” jest za duży (maks. 15 MB).`;
        continue;
      }
      next.push({ file, url: URL.createObjectURL(file) });
    }
    this._selectedFiles = next;
    if (this._coverIndex >= this._selectedFiles.length) this._coverIndex = 0;
    this._render();
  }

  _removeDraftFile(index) {
    const item = this._selectedFiles[index];
    if (item?.url) URL.revokeObjectURL(item.url);
    this._selectedFiles.splice(index, 1);
    if (this._coverIndex >= this._selectedFiles.length) this._coverIndex = 0;
    else if (index < this._coverIndex) this._coverIndex -= 1;
    this._render();
  }

  async _prepareUploadFile(file, highQuality) {
    if (!file || highQuality) return file;
    const type = (file.type || "").toLowerCase();
    if (type.includes("heic") || type.includes("heif")) return file;

    const maxSide = 1920;
    const quality = 0.82;
    try {
      let bitmap = null;
      let width = 0;
      let height = 0;

      if (typeof createImageBitmap === "function") {
        bitmap = await createImageBitmap(file);
        width = bitmap.width;
        height = bitmap.height;
      } else {
        const url = URL.createObjectURL(file);
        try {
          const img = await new Promise((resolve, reject) => {
            const el = new Image();
            el.onload = () => resolve(el);
            el.onerror = reject;
            el.src = url;
          });
          bitmap = img;
          width = img.naturalWidth || img.width;
          height = img.naturalHeight || img.height;
        } finally {
          URL.revokeObjectURL(url);
        }
      }

      if (!width || !height) return file;
      const scale = Math.min(1, maxSide / Math.max(width, height));
      const targetW = Math.max(1, Math.round(width * scale));
      const targetH = Math.max(1, Math.round(height * scale));

      const canvas = document.createElement("canvas");
      canvas.width = targetW;
      canvas.height = targetH;
      const ctx = canvas.getContext("2d");
      if (!ctx) return file;
      ctx.drawImage(bitmap, 0, 0, targetW, targetH);
      if (typeof bitmap.close === "function") bitmap.close();

      const blob = await new Promise((resolve) =>
        canvas.toBlob(resolve, "image/jpeg", quality)
      );
      if (!blob || blob.size >= file.size) return file;
      return new File([blob], "recipe.jpg", { type: "image/jpeg" });
    } catch (_) {
      return file;
    }
  }

  async _submitRecipe(e) {
    e.preventDefault();
    if (this._submitting) return;

    const root = this.shadowRoot;
    const title = (root.querySelector("#recipe-title")?.value ?? this._draftTitle).trim();
    const category = (root.querySelector("#recipe-category")?.value ?? this._draftCategory) || "Inne";
    const note = root.querySelector("#recipe-note")?.value ?? this._draftNote;

    if (!title) {
      this._submitError = "Wpisz nazwę przepisu.";
      this._render();
      return;
    }
    if (!this._selectedFiles.length) {
      this._submitError = "Wybierz co najmniej jedno zdjęcie.";
      this._render();
      return;
    }

    this._submitting = true;
    this._submitError = "";
    this._render();

    const preparedFiles = await Promise.all(
      this._selectedFiles.map((item) =>
        this._prepareUploadFile(item.file, this._highQuality)
      )
    );

    const formData = new FormData();
    formData.append("title", title);
    formData.append("category", category);
    formData.append("note", note);
    formData.append("cover_index", String(this._coverIndex));
    preparedFiles.forEach((file, idx) => {
      const ext = file.type === "image/png" ? "png" : "jpg";
      formData.append("image", file, `recipe_${idx}.${ext}`);
    });

    try {
      const resp = await fetch("/api/recipe_book/recipes", {
        method: "POST",
        headers: this._authHeaders(),
        credentials: "same-origin",
        body: formData,
      });
      if (!resp.ok) {
        let msg = `Błąd zapisu kategorii/przepisu (${resp.status})`;
        try {
          const data = await resp.json();
          if (data?.message) msg = data.message;
        } catch (_) {}
        throw new Error(msg);
      }
      this._closeAddModal();
      await this._fetchRecipes();
    } catch (err) {
      this._submitError = err.message || "Nie udało się zapisać przepisu.";
    } finally {
      this._submitting = false;
      this._render();
    }
  }

  async _addCustomCategory() {
    const input = this.shadowRoot?.querySelector("#new-category-input");
    const name = (input?.value ?? this._newCategory).trim().replace(/\s+/g, " ").slice(0, 60);
    if (!name) return;

    try {
      const resp = await fetch("/api/recipe_book/recipes/categories", {
        method: "PATCH",
        headers: { ...this._authHeaders(), "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ category: name }),
      });
      if (!resp.ok) throw new Error(`Błąd HTTP ${resp.status}`);
      const data = await resp.json();
      if (!Array.isArray(data.categories) || !data.categories.includes(name)) {
        throw new Error("Serwer nie potwierdził dodania kategorii.");
      }
      this._mergeCategories(data.categories);
    } catch (err) {
      this._submitError = `Nie udało się dodać kategorii: ${err.message || err}`;
      this._render();
      return;
    }

    this._submitError = "";
    this._draftCategory = name;
    this._newCategory = "";
    this._render();
  }

  async _patchRecipe(recipeId, payload) {
    const resp = await fetch(`/api/recipe_book/recipes/${recipeId}`, {
      method: "PATCH",
      headers: { ...this._authHeaders(), "Content-Type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify(payload),
    });
    if (!resp.ok) {
      let msg = `Błąd zapisu (${resp.status})`;
      try {
        const errData = await resp.json();
        if (errData?.message) msg = errData.message;
      } catch (_) {}
      throw new Error(msg);
    }
    const data = await resp.json();
    const updated = data?.recipe;
    if (!updated || updated.id !== recipeId) throw new Error("Serwer nie potwierdził zapisu przepisu.");
    this._mergeCategories([updated.category]);
    if (this._selectedRecipe?.id === recipeId) {
      this._selectedRecipe = updated;
      if ("note" in payload) this._noteDraft = updated.note || "";
    }
    this._recipes = this._recipes.map((r) => (r.id === updated.id ? updated : r));
    this._render();
    if ("category" in payload && updated.category !== payload.category.trim().replace(/\s+/g, " ").slice(0, 60)) {
      throw new Error("Serwer nie zapisał wybranej kategorii. Sprawdź wersję integracji.");
    }
  }

  async _saveNote() {
    if (!this._selectedRecipe || this._savingNote) return;
    const textarea = this.shadowRoot?.querySelector("#detail-note");
    const note = textarea ? textarea.value : this._noteDraft;
    this._savingNote = true;
    this._render();
    try {
      await this._patchRecipe(this._selectedRecipe.id, { note });
    } catch (err) {
      this._error = `Nie udało się zapisać komentarza: ${err.message || err}`;
      this._render();
    } finally {
      this._savingNote = false;
      this._render();
    }
  }

  async _changeRecipeCategory(category) {
    if (!this._selectedRecipe || !category || this._savingCategory) return;
    this._savingCategory = true;
    this._error = "";
    this._render();
    try {
      await this._patchRecipe(this._selectedRecipe.id, { category });
      this._categoryPickerOpen = false;
      this._menuOpen = false;
      await this._fetchRecipes();
    } catch (err) {
      this._error = `Nie udało się zmienić kategorii: ${err.message || err}`;
    } finally {
      this._savingCategory = false;
      this._render();
    }
  }

  async _setCover(index) {
    if (!this._selectedRecipe) return;
    this._menuOpen = false;
    this._categoryPickerOpen = false;
    try {
      await this._patchRecipe(this._selectedRecipe.id, { cover_index: index });
    } catch (err) {
      this._error = `Nie udało się zmienić zdjęcia głównego: ${err.message || err}`;
      this._render();
    }
  }

  async _uploadDetailImages(files, replaceIndex = null) {
    const recipe = this._selectedRecipe;
    const list = Array.from(files || []);
    if (!recipe || !list.length) return;
    this._menuOpen = false;
    this._categoryPickerOpen = false;

    const prepared = await Promise.all(
      list.map((f) => this._prepareUploadFile(f, this._highQuality))
    );

    const formData = new FormData();
    if (replaceIndex !== null) {
      formData.append("action", "replace");
      formData.append("replace_index", String(replaceIndex));
      formData.append("image", prepared[0], "replace.jpg");
    } else {
      formData.append("action", "add");
      prepared.forEach((f, idx) => formData.append("image", f, `extra_${idx}.jpg`));
    }

    const resp = await fetch(`/api/recipe_book/recipes/${recipe.id}`, {
      method: "PATCH",
      headers: this._authHeaders(),
      credentials: "same-origin",
      body: formData,
    });
    if (!resp.ok) {
      let msg = `Błąd zapisu zdjęcia (${resp.status})`;
      try {
        const data = await resp.json();
        if (data?.message) msg = data.message;
      } catch (_) {}
      this._error = msg;
      this._render();
      return;
    }

    const data = await resp.json();
    if (data?.recipe) {
      this._selectedRecipe = data.recipe;
      this._recipes = this._recipes.map((r) => (r.id === data.recipe.id ? data.recipe : r));
      this._resetZoom();
      this._render();
    }
  }

  async _downloadCurrentImage(recipe, imageUrl, index) {
    if (!imageUrl) return;
    this._menuOpen = false;
    this._categoryPickerOpen = false;
    const safeTitle =
      String(recipe?.title || "przepis")
        .toLowerCase()
        .replace(/[^a-z0-9ąćęłńóśźż_-]+/gi, "_")
        .replace(/^_+|_+$/g, "") || "przepis";
    const extMatch = imageUrl.match(/\.(jpg|jpeg|png|webp|heic)(?:\?|$)/i);
    const ext = extMatch ? extMatch[1].toLowerCase() : "jpg";
    const filename = `${safeTitle}_${index + 1}.${ext}`;

    try {
      const resp = await this._fetchMedia(imageUrl);
      if (!resp.ok) throw new Error(`Błąd HTTP ${resp.status}`);
      const blob = await resp.blob();
      const blobUrl = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = blobUrl;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(blobUrl), 1500);
    } catch (err) {
      this._error = `Nie udało się pobrać zdjęcia: ${err.message || err}`;
      this._render();
    }
  }

  async _deleteRecipe(recipe) {
    if (!recipe?.id) return;
    this._menuOpen = false;
    this._categoryPickerOpen = false;
    if (!window.confirm(`Usunąć przepis „${recipe.title}” wraz ze zdjęciami?`)) return;

    try {
      const resp = await fetch(`/api/recipe_book/recipes/${recipe.id}`, {
        method: "DELETE",
        headers: this._authHeaders(),
        credentials: "same-origin",
      });
      if (!resp.ok) throw new Error(`Błąd usuwania (${resp.status})`);
      this._selectedRecipe = null;
      await this._fetchRecipes();
    } catch (err) {
      this._error = `Nie udało się usunąć przepisu: ${err.message || err}`;
      this._render();
    }
  }

  _resetZoom() {
    this._zoomScale = 1;
    this._zoomX = 0;
    this._zoomY = 0;
    this._pointers.clear();
    this._pinchStartDist = 0;
    this._panStart = null;
    this._applyZoomTransform();
  }

  _clampZoom() {
    this._zoomScale = Math.min(5, Math.max(1, this._zoomScale));
    if (this._zoomScale === 1) {
      this._zoomX = 0;
      this._zoomY = 0;
      return;
    }
    const stage = this.shadowRoot?.querySelector("#zoom-stage");
    const maxX = stage ? (stage.clientWidth * (this._zoomScale - 1)) / 2 : 300;
    const maxY = stage ? (stage.clientHeight * (this._zoomScale - 1)) / 2 : 300;
    this._zoomX = Math.min(maxX, Math.max(-maxX, this._zoomX));
    this._zoomY = Math.min(maxY, Math.max(-maxY, this._zoomY));
  }

  _applyZoomTransform() {
    const stage = this.shadowRoot?.querySelector("#zoom-stage");
    const img = this.shadowRoot?.querySelector("#zoom-img");
    const badge = this.shadowRoot?.querySelector("#zoom-badge");
    if (stage) {
      stage.style.touchAction = this._zoomScale > 1 ? "none" : "pan-y";
    }
    if (img) {
      img.style.transform = `translate3d(${this._zoomX}px, ${this._zoomY}px, 0) scale(${this._zoomScale})`;
      if (this._zoomScale > 1) this._loadZoomOriginal(img);
    }
    if (badge) badge.textContent = `${Math.round(this._zoomScale * 100)}%`;
  }

  _distance(a, b) {
    return Math.hypot(b.x - a.x, b.y - a.y);
  }

  _clearMedia() {
    this._mediaObserver?.disconnect();
    this._mediaObserver = null;
    this._mediaAbort?.abort();
    this._mediaAbort = null;
    for (const url of this._mediaUrls) URL.revokeObjectURL(url);
    this._mediaUrls.clear();
  }

  _showMediaBlob(img, blob) {
    const previous = img.dataset.blobUrl;
    const url = URL.createObjectURL(blob);
    this._mediaUrls.add(url);
    img.dataset.blobUrl = url;
    img.src = url;
    if (previous) {
      URL.revokeObjectURL(previous);
      this._mediaUrls.delete(previous);
    }
  }

  async _loadZoomOriginal(img) {
    const src = img.dataset.originalSrc;
    const controller = this._mediaAbort;
    if (!src || !controller || img.dataset.fullRequested) return;
    img.dataset.fullRequested = "1";
    try {
      const blob = await this._getMediaBlob(src);
      if (controller.signal.aborted || !img.isConnected) return;
      // Do not let a slower thumbnail response overwrite the original.
      img.dataset.fullLoaded = "1";
      this._showMediaBlob(img, blob);
    } catch (_) {
      if (!controller.signal.aborted && img.isConnected) {
        delete img.dataset.fullRequested;
        // Keep the preview visible if downloading the original fails.
      }
    }
  }

  _bindMediaImages() {
    const controller = new AbortController();
    this._mediaAbort = controller;
    const load = async (img) => {
      if (controller.signal.aborted || !img.isConnected) return;
      const src = img.dataset.mediaSrc;
      if (!src?.startsWith("/api/recipe_book/media/")) return;
      try {
        // Show the already loaded card thumbnail while the 1200px preview arrives.
        if (img.dataset.originalSrc) {
          const cached = this._mediaCache.get(this._thumbUrl(img.dataset.originalSrc));
          if (cached) this._showMediaBlob(img, cached);
        }
        const blob = await this._getMediaBlob(src);
        if (controller.signal.aborted || !img.isConnected || img.dataset.fullLoaded) return;
        this._showMediaBlob(img, blob);
      } catch (err) {
        if (!controller.signal.aborted && img.isConnected && !img.dataset.blobUrl) {
          img.alt = `${img.alt} (nie udało się pobrać zdjęcia)`;
        }
      }
    };
    if (typeof IntersectionObserver !== "undefined") {
      this._mediaObserver = new IntersectionObserver((entries, observer) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          observer.unobserve(entry.target);
          load(entry.target);
        }
      }, { rootMargin: "300px" });
    }
    for (const img of this.shadowRoot.querySelectorAll("img[data-media-src]")) {
      if (img.dataset.lazy === "1" && this._mediaObserver) this._mediaObserver.observe(img);
      else load(img);
    }
  }

  _bindZoomEvents() {
    const stage = this.shadowRoot?.querySelector("#zoom-stage");
    if (!stage) return;

    stage.addEventListener("pointerdown", (e) => {
      const now = Date.now();
      const isDoubleTap = this._pointers.size === 0 && now - this._lastTapTime < 280;
      this._lastTapTime = now;

      if (isDoubleTap) {
        e.preventDefault();
        this._zoomScale = this._zoomScale > 1 ? 1 : 2.5;
        this._clampZoom();
        this._applyZoomTransform();
        this._lastTapTime = 0;
        return;
      }

      if (this._zoomScale <= 1 && e.pointerType === "touch") {
        // Przy 1x pozwól na natywne przewijanie całej karty palcem w pionie
        this._pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
        return;
      }

      stage.setPointerCapture?.(e.pointerId);
      this._pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

      if (this._pointers.size === 2) {
        const [p1, p2] = [...this._pointers.values()];
        this._pinchStartDist = Math.max(1, this._distance(p1, p2));
        this._pinchStartScale = this._zoomScale;
        this._panStart = null;
      } else if (this._pointers.size === 1 && this._zoomScale > 1) {
        this._panStart = { x: e.clientX, y: e.clientY, originX: this._zoomX, originY: this._zoomY };
      }
    });

    stage.addEventListener("pointermove", (e) => {
      if (!this._pointers.has(e.pointerId)) return;
      this._pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

      if (this._pointers.size === 2) {
        e.preventDefault();
        stage.style.touchAction = "none";
        const [p1, p2] = [...this._pointers.values()];
        this._zoomScale = this._pinchStartScale * (Math.max(1, this._distance(p1, p2)) / Math.max(1, this._pinchStartDist || this._distance(p1, p2)));
        if (!this._pinchStartDist) {
          this._pinchStartDist = Math.max(1, this._distance(p1, p2));
          this._pinchStartScale = this._zoomScale;
        }
        this._clampZoom();
        this._applyZoomTransform();
      } else if (this._pointers.size === 1 && this._panStart && this._zoomScale > 1) {
        e.preventDefault();
        this._zoomX = this._panStart.originX + (e.clientX - this._panStart.x);
        this._zoomY = this._panStart.originY + (e.clientY - this._panStart.y);
        this._clampZoom();
        this._applyZoomTransform();
      }
    });

    const releasePointer = (e) => {
      this._pointers.delete(e.pointerId);
      if (this._pointers.size < 2) this._pinchStartDist = 0;
      if (this._pointers.size === 0) this._panStart = null;
    };

    stage.addEventListener("pointerup", releasePointer);
    stage.addEventListener("pointercancel", releasePointer);
    stage.addEventListener("wheel", (e) => {
      e.preventDefault();
      this._zoomScale += e.deltaY < 0 ? 0.35 : -0.35;
      this._clampZoom();
      this._applyZoomTransform();
    }, { passive: false });
  }

  _escapeHtml(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  _formatRichText(raw) {
    const lines = String(raw || "").replace(/\r\n/g, "\n").split("\n");
    const out = [];
    let inList = false;

    const inlineFmt = (s) =>
      this._escapeHtml(s)
        .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
        .replace(/\*(.+?)\*/g, "<em>$1</em>");

    const closeList = () => {
      if (inList) {
        out.push("</ul>");
        inList = false;
      }
    };

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) {
        closeList();
        out.push('<div class="fmt-gap"></div>');
        continue;
      }
      if (/^###\s+/.test(trimmed)) {
        closeList();
        out.push(`<h4>${inlineFmt(trimmed.replace(/^###\s+/, ""))}</h4>`);
      } else if (/^##?\s+/.test(trimmed)) {
        closeList();
        out.push(`<h3>${inlineFmt(trimmed.replace(/^##?\s+/, ""))}</h3>`);
      } else if (/^[-*•]\s+/.test(trimmed)) {
        if (!inList) {
          out.push("<ul>");
          inList = true;
        }
        out.push(`<li>${inlineFmt(trimmed.replace(/^[-*•]\s+/, ""))}</li>`);
      } else {
        closeList();
        out.push(`<p>${inlineFmt(line)}</p>`);
      }
    }
    closeList();
    return out.join("");
  }

  _render() {
    this._clearMedia();
    const categoriesForFilter = ["Wszystkie", ...this._categories];
    const detailImages = this._detailImages();
    const activeImg = detailImages.find((img) => img.index === this._detailImageIndex) || detailImages[0] || null;
    const activeImageUrl = activeImg?.url || this._selectedRecipe?.image_url || "";
    const hasNote = Boolean((this._selectedRecipe?.note || "").trim());

    this.shadowRoot.innerHTML = `
      <style>
        :host { display: block; min-height: 100%; background: var(--primary-background-color, #f5f5f5); color: var(--primary-text-color, #212121); font-family: var(--paper-font-body1_-_font-family, Roboto, sans-serif); box-sizing: border-box; }
        .wrap { max-width: 1280px; margin: 0 auto; padding: 10px; }
        .header { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-bottom: 10px; }
        h1 { margin: 0; font-size: 1.35rem; font-weight: 600; }
        .version { font-size: 0.7rem; font-weight: 400; color: var(--secondary-text-color); margin-left: 6px; }
        .btn { display: inline-flex; align-items: center; justify-content: center; gap: 6px; min-height: 40px; padding: 0 12px; border: none; border-radius: 10px; font-size: 0.9rem; font-weight: 500; cursor: pointer; background: var(--primary-color, #03a9f4); color: var(--text-primary-color, #fff); }
        .btn:disabled { opacity: 0.6; cursor: not-allowed; }
        .btn-sm { min-height: 34px; padding: 0 10px; font-size: 0.82rem; border-radius: 8px; }
        .btn-icon { min-width: 36px; width: 36px; height: 36px; padding: 0; border-radius: 999px; font-size: 1rem; }
        .btn-secondary { background: var(--secondary-background-color, #e0e0e0); color: var(--primary-text-color, #212121); }
        .btn-danger { background: var(--error-color, #db4437); color: #fff; }
        .toolbar { display: grid; grid-template-columns: 1fr 200px; gap: 8px; margin-bottom: 12px; }
        @media (max-width: 700px) { .toolbar { grid-template-columns: 1fr; } }
        input, select, textarea { width: 100%; padding: 9px 11px; border-radius: 10px; border: 1px solid var(--divider-color, rgba(0,0,0,0.16)); background: var(--card-background-color, #fff); color: var(--primary-text-color, #212121); font-size: 0.95rem; box-sizing: border-box; font-family: inherit; }
        textarea { min-height: 120px; resize: vertical; line-height: 1.45; }
        .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(175px, 1fr)); gap: 10px; }
        @media (max-width: 520px) { .grid { grid-template-columns: repeat(2, 1fr); gap: 8px; } }
        .card { background: var(--card-background-color, #fff); border-radius: 12px; overflow: hidden; box-shadow: var(--ha-card-box-shadow, 0 2px 6px rgba(0,0,0,0.08)); cursor: pointer; display: flex; flex-direction: column; }
        .card img { width: 100%; aspect-ratio: 4 / 3; object-fit: cover; display: block; background: var(--secondary-background-color, #eee); }
        .card-body { padding: 8px 10px; display: flex; align-items: flex-start; justify-content: space-between; gap: 6px; }
        .card-title { font-weight: 600; font-size: 0.92rem; line-height: 1.25; word-break: break-word; }
        .card-cat { font-size: 0.78rem; color: var(--secondary-text-color, #666); margin-top: 2px; }
        .info-pill { flex: 0 0 24px; height: 24px; border-radius: 999px; border: 1px solid var(--primary-color, #03a9f4); background: rgba(3,169,244,0.14); color: var(--primary-color, #03a9f4); font-weight: 700; font-size: 0.82rem; cursor: pointer; display: inline-flex; align-items: center; justify-content: center; }
        .status, .error { padding: 12px 14px; border-radius: 10px; margin-bottom: 10px; font-size: 0.9rem; }
        .status { background: var(--card-background-color, #fff); color: var(--secondary-text-color, #666); }
        .error { background: rgba(219, 68, 55, 0.14); color: var(--error-color, #db4437); }
        .backdrop { position: fixed; inset: 0; background: rgba(0,0,0,0.72); z-index: 999; display: flex; align-items: center; justify-content: center; padding: 6px; }
        .modal { width: 100%; max-width: 560px; max-height: 95vh; overflow-y: auto; -webkit-overflow-scrolling: touch; background: var(--card-background-color, #fff); color: var(--primary-text-color, #212121); border-radius: 14px; padding: 12px; box-sizing: border-box; }
        .modal-full { max-width: 1000px; padding: 10px; }
        .modal-header { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 8px; position: relative; }
        .modal-title { margin: 0; font-size: 1.1rem; font-weight: 600; line-height: 1.2; }
        .header-actions { display: flex; align-items: center; gap: 6px; }
        .gear-menu { position: absolute; right: 0; top: 44px; z-index: 20; min-width: 220px; background: var(--card-background-color, #fff); border: 1px solid var(--divider-color, rgba(0,0,0,0.16)); border-radius: 12px; box-shadow: 0 8px 24px rgba(0,0,0,0.28); padding: 6px; display: flex; flex-direction: column; gap: 4px; }
        .gear-item { width: 100%; text-align: left; background: transparent; color: var(--primary-text-color, #212121); border: none; border-radius: 8px; padding: 10px 12px; font-size: 0.9rem; cursor: pointer; }
        .gear-item:hover { background: var(--secondary-background-color, rgba(0,0,0,0.06)); }
        .gear-item.danger { color: var(--error-color, #db4437); }
        .gear-cat-box { padding: 6px; border-top: 1px solid var(--divider-color, rgba(0,0,0,0.12)); margin-top: 2px; }
        .zoom-stage { position: relative; width: 100%; height: min(74vh, 660px); overflow: hidden; border-radius: 10px; background: #0d0d0d; touch-action: pan-y; user-select: none; -webkit-user-select: none; }
        .zoom-img { width: 100%; height: 100%; object-fit: contain; transform-origin: center center; will-change: transform; pointer-events: none; }
        .zoom-overlay { position: absolute; left: 8px; right: 8px; bottom: 8px; display: flex; align-items: center; justify-content: space-between; pointer-events: none; }
        .zoom-badge { pointer-events: auto; background: rgba(0,0,0,0.65); color: #fff; font-size: 0.78rem; padding: 4px 8px; border-radius: 999px; }
        .zoom-controls { pointer-events: auto; display: flex; gap: 4px; }
        .thumbs { display: flex; gap: 6px; overflow-x: auto; margin-top: 8px; padding-bottom: 2px; }
        .thumb { position: relative; flex: 0 0 76px; border-radius: 8px; overflow: hidden; border: 2px solid transparent; cursor: pointer; }
        .thumb.active { border-color: var(--primary-color, #03a9f4); }
        .thumb img { width: 76px; height: 56px; object-fit: cover; display: block; }
        .cover-badge { position: absolute; top: 3px; left: 3px; background: var(--primary-color, #03a9f4); color: #fff; font-size: 0.68rem; padding: 1px 5px; border-radius: 5px; }
        .note-box { margin-top: 10px; padding: 10px 12px; border-radius: 10px; background: var(--secondary-background-color, rgba(0,0,0,0.05)); }
        .note-formatted { font-size: 0.94rem; line-height: 1.5; margin-bottom: 10px; }
        .note-formatted p { margin: 0 0 6px; }
        .note-formatted h3, .note-formatted h4 { margin: 10px 0 4px; }
        .note-formatted ul { margin: 4px 0 8px; padding-left: 20px; }
        .note-formatted li { margin-bottom: 3px; }
        .fmt-gap { height: 8px; }
        .field { margin-bottom: 12px; }
        .field label { display: block; font-size: 0.88rem; font-weight: 500; margin-bottom: 5px; }
        .photo-actions { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
        .draft-grid { display: flex; gap: 8px; overflow-x: auto; margin-top: 8px; }
        .draft-item { position: relative; flex: 0 0 104px; border-radius: 8px; overflow: hidden; border: 2px solid transparent; }
        .draft-item.cover { border-color: var(--primary-color, #03a9f4); }
        .draft-item img { width: 104px; height: 78px; object-fit: cover; display: block; }
        .draft-actions { display: flex; gap: 4px; padding: 4px; background: rgba(0,0,0,0.65); }
        .modal-footer { display: flex; justify-content: flex-end; gap: 8px; margin-top: 10px; }
        .hidden-input { display: none; }
      </style>

      <div class="wrap">
        <div class="header">
          <h1>Moje przepisy <small class="version" title="Wersja panelu ${PANEL_REVISION}">v1.7.1</small></h1>
          <button class="btn" id="btn-add" type="button">+ Dodaj</button>
        </div>

        <div class="toolbar">
          <input id="search-input" type="search" placeholder="Szukaj po nazwie lub komentarzu..." value="${this._escapeHtml(this._search)}" />
          <select id="category-filter">
            ${categoriesForFilter.map((cat) => `<option value="${this._escapeHtml(cat)}" ${cat === this._category ? "selected" : ""}>${this._escapeHtml(cat)}</option>`).join("")}
          </select>
        </div>

        ${this._error ? `<div class="error">${this._escapeHtml(this._error)}</div>` : ""}
        ${
          this._loading
            ? `<div class="status">Ładowanie...</div>`
            : this._recipes.length === 0
              ? `<div class="status">Brak przepisów.</div>`
              : `<div class="grid">
                  ${this._recipes.map((r) => {
                    const rHasNote = Boolean((r.note || "").trim());
                    return `
                      <article class="card" data-id="${this._escapeHtml(r.id)}">
                        <img data-media-src="${this._escapeHtml(this._thumbUrl(r.image_url))}" data-lazy="1" alt="${this._escapeHtml(r.title)}" decoding="async" />
                        <div class="card-body">
                          <div>
                            <div class="card-title">${this._escapeHtml(r.title)}</div>
                            <div class="card-cat">${this._escapeHtml(r.category)}${(r.images?.length || 0) > 1 ? ` · ${r.images.length}` : ""}</div>
                          </div>
                          ${rHasNote ? `<button type="button" class="info-pill card-info" data-id="${this._escapeHtml(r.id)}" title="Pokaż komentarz">i</button>` : ""}
                        </div>
                      </article>
                    `;
                  }).join("")}
                </div>`
        }
      </div>

      ${this._modalOpen ? `
        <div class="backdrop" id="add-backdrop">
          <form class="modal" id="add-form">
            <div class="modal-header">
              <h2 class="modal-title">Dodaj przepis</h2>
              <button type="button" class="btn btn-sm btn-secondary" id="close-add">Zamknij</button>
            </div>
            ${this._submitError ? `<div class="error">${this._escapeHtml(this._submitError)}</div>` : ""}
            <div class="field">
              <label for="recipe-title">Nazwa</label>
              <input id="recipe-title" type="text" required maxlength="160" value="${this._escapeHtml(this._draftTitle)}" placeholder="np. Sernik babci" />
            </div>
            <div class="field">
              <label for="recipe-category">Kategoria</label>
              <select id="recipe-category">
                ${this._categories.map((cat) => `<option value="${this._escapeHtml(cat)}" ${cat === this._draftCategory ? "selected" : ""}>${this._escapeHtml(cat)}</option>`).join("")}
              </select>
              <div style="display:flex;gap:6px;margin-top:6px;">
                <input id="new-category-input" type="text" maxlength="60" value="${this._escapeHtml(this._newCategory)}" placeholder="Nowa kategoria..." />
                <button type="button" class="btn btn-sm btn-secondary" id="btn-add-category">+ Dodaj</button>
              </div>
            </div>
            <div class="field">
              <label>Zdjęcia</label>
              <div class="photo-actions">
                <button type="button" class="btn btn-secondary" id="btn-camera">+ Aparat</button>
                <button type="button" class="btn btn-secondary" id="btn-gallery">+ Galeria</button>
              </div>
              <input id="input-camera" class="hidden-input" type="file" accept="image/*" capture="environment" />
              <input id="input-gallery" class="hidden-input" type="file" accept="image/*" multiple />
              ${this._selectedFiles.length ? `
                <div class="draft-grid">
                  ${this._selectedFiles.map((item, idx) => `
                    <div class="draft-item ${idx === this._coverIndex ? "cover" : ""}">
                      ${idx === this._coverIndex ? `<span class="cover-badge">Główne</span>` : ""}
                      <img src="${item.url}" alt="Zdjęcie ${idx + 1}" />
                      <div class="draft-actions">
                        <button type="button" class="btn btn-sm btn-secondary draft-cover" data-idx="${idx}">Główne</button>
                        <button type="button" class="btn btn-sm btn-danger draft-remove" data-idx="${idx}">×</button>
                      </div>
                    </div>
                  `).join("")}
                </div>
              ` : ""}
            </div>
            <div class="field">
              <label style="display:flex;align-items:center;gap:8px;cursor:pointer;">
                <input id="recipe-hq" type="checkbox" style="width:auto;" ${this._highQuality ? "checked" : ""} />
                <span>Wyższa jakość (bez kompresji)</span>
              </label>
            </div>
            <div class="field">
              <label for="recipe-note">Komentarz / przepis tekstowy (wspiera **pogrubienie**, listy - , nagłówki #)</label>
              <textarea id="recipe-note" maxlength="2000" placeholder="Wklej lub wpisz komentarz / przepis...">${this._escapeHtml(this._draftNote)}</textarea>
            </div>
            <div class="modal-footer">
              <button type="button" class="btn btn-secondary" id="cancel-add">Anuluj</button>
              <button type="submit" class="btn" ${this._submitting ? "disabled" : ""}>${this._submitting ? "Zapisywanie..." : "Zapisz"}</button>
            </div>
          </form>
        </div>
      ` : ""}

      ${this._selectedRecipe ? `
        <div class="backdrop" id="detail-backdrop">
          <div class="modal modal-full">
            <div class="modal-header">
              <h2 class="modal-title">${this._escapeHtml(this._selectedRecipe.title)}</h2>
              <div class="header-actions">
                ${hasNote ? `<button type="button" class="info-pill" id="btn-toggle-note" title="Komentarz">i</button>` : `<button type="button" class="btn btn-sm btn-secondary" id="btn-toggle-note">Notatka</button>`}
                <button type="button" class="btn btn-secondary btn-icon" id="btn-gear" title="Opcje">⚙</button>
                <button type="button" class="btn btn-sm btn-secondary" id="close-detail">✕</button>
              </div>
              ${this._menuOpen ? `
                <div class="gear-menu" id="gear-menu">
                  <button type="button" class="gear-item" id="menu-add-photo">+ Dodaj zdjęcie</button>
                  <button type="button" class="gear-item" id="menu-replace-photo">Podmień to zdjęcie</button>
                  ${activeImg && !activeImg.is_cover ? `<button type="button" class="gear-item" id="menu-set-cover">Ustaw jako główne</button>` : ""}
                  <button type="button" class="gear-item" id="menu-download">Pobierz zdjęcie</button>
                  <button type="button" class="gear-item" id="menu-change-category">Zmień kategorię (${this._escapeHtml(this._selectedRecipe.category || "Inne")})</button>
                  ${this._categoryPickerOpen ? `
                    <div class="gear-cat-box">
                      <select id="detail-category" ${this._savingCategory ? "disabled" : ""}>
                        ${this._categories.map((cat) => `<option value="${this._escapeHtml(cat)}" ${cat === this._selectedRecipe.category ? "selected" : ""}>${this._escapeHtml(cat)}</option>`).join("")}
                      </select>
                      ${this._savingCategory ? `<div class="status">Zapisywanie...</div>` : ""}
                    </div>
                  ` : ""}
                  <button type="button" class="gear-item danger" id="menu-delete">Usuń przepis</button>
                </div>
              ` : ""}
              <input id="detail-input-add" class="hidden-input" type="file" accept="image/*" multiple />
              <input id="detail-input-replace" class="hidden-input" type="file" accept="image/*" />
            </div>

            ${this._error ? `<div class="error">${this._escapeHtml(this._error)}</div>` : ""}
            <div class="zoom-stage" id="zoom-stage">
              <img class="zoom-img" id="zoom-img" data-media-src="${this._escapeHtml(this._thumbUrl(activeImageUrl, 1200))}" data-original-src="${this._escapeHtml(activeImageUrl)}" alt="${this._escapeHtml(this._selectedRecipe.title)}" decoding="async" />
              <div class="zoom-overlay">
                <span class="zoom-badge" id="zoom-badge">100%</span>
                <div class="zoom-controls">
                  <button type="button" class="btn btn-sm btn-secondary" id="zoom-out">-</button>
                  <button type="button" class="btn btn-sm btn-secondary" id="zoom-reset">1x</button>
                  <button type="button" class="btn btn-sm btn-secondary" id="zoom-in">+</button>
                </div>
              </div>
            </div>

            ${detailImages.length > 1 ? `
              <div class="thumbs">
                ${detailImages.map((img, idx) => `
                  <div class="thumb ${img.index === this._detailImageIndex ? "active" : ""}" data-idx="${img.index}">
                    ${img.is_cover ? `<span class="cover-badge">Główne</span>` : ""}
                    <img data-media-src="${this._escapeHtml(this._thumbUrl(img.url))}" data-lazy="1" alt="Miniatura ${idx + 1}" />
                  </div>
                `).join("")}
              </div>
            ` : ""}

            ${this._noteOpen ? `
              <div class="note-box">
                ${hasNote ? `<div class="note-formatted">${this._formatRichText(this._selectedRecipe.note)}</div>` : ""}
                <textarea id="detail-note" maxlength="2000" placeholder="Wklej lub wpisz komentarz / przepis (**pogrubienie**, - lista, # nagłówek)...">${this._escapeHtml(this._noteDraft)}</textarea>
                <div class="modal-footer">
                  <button type="button" class="btn btn-sm" id="btn-save-note" ${this._savingNote ? "disabled" : ""}>${this._savingNote ? "Zapisywanie..." : "Zapisz komentarz"}</button>
                </div>
              </div>
            ` : ""}
          </div>
        </div>
      ` : ""}
    `;
    this._bindEvents();
    this._bindZoomEvents();
    this._bindMediaImages();
    this._applyZoomTransform();
  }

  _bindEvents() {
    const root = this.shadowRoot;
    root.querySelector("#btn-add")?.addEventListener("click", () => this._openAddModal());
    root.querySelector("#search-input")?.addEventListener("input", (e) => {
      this._search = e.target.value;
      clearTimeout(this._searchDebounce);
      this._searchDebounce = setTimeout(() => this._fetchRecipes(), 320);
    });
    root.querySelector("#category-filter")?.addEventListener("change", (e) => {
      this._category = e.target.value;
      this._fetchRecipes();
    });

    const openRecipe = (id, openNote = false) => {
      const found = this._recipes.find((r) => r.id === id);
      if (!found) return;
      this._selectedRecipe = found;
      this._detailImageIndex = found.cover_index || 0;
      this._noteDraft = found.note || "";
      this._noteOpen = openNote;
      this._menuOpen = false;
      this._categoryPickerOpen = false;
      this._resetZoom();
      this._render();
    };

    root.querySelectorAll(".card").forEach((card) => {
      card.addEventListener("click", () => openRecipe(card.getAttribute("data-id"), false));
    });
    root.querySelectorAll(".card-info").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        openRecipe(btn.getAttribute("data-id"), true);
      });
    });

    root.querySelector("#recipe-title")?.addEventListener("input", (e) => { this._draftTitle = e.target.value; });
    root.querySelector("#recipe-category")?.addEventListener("change", (e) => { this._draftCategory = e.target.value; });
    root.querySelector("#recipe-note")?.addEventListener("input", (e) => { this._draftNote = e.target.value; });
    root.querySelector("#new-category-input")?.addEventListener("input", (e) => { this._newCategory = e.target.value; });
    root.querySelector("#btn-add-category")?.addEventListener("click", () => this._addCustomCategory());
    root.querySelector("#recipe-hq")?.addEventListener("change", (e) => { this._highQuality = Boolean(e.target.checked); });
    root.querySelector("#add-form")?.addEventListener("submit", (e) => this._submitRecipe(e));
    root.querySelector("#close-add")?.addEventListener("click", () => this._closeAddModal());
    root.querySelector("#cancel-add")?.addEventListener("click", () => this._closeAddModal());
    root.querySelector("#add-backdrop")?.addEventListener("click", (e) => {
      if (e.target === e.currentTarget) this._closeAddModal();
    });

    const camBtn = root.querySelector("#btn-camera");
    const camInp = root.querySelector("#input-camera");
    camBtn?.addEventListener("click", () => camInp?.click());
    camInp?.addEventListener("change", (e) => { this._handleFilesAdded(e.target.files); e.target.value = ""; });

    const galBtn = root.querySelector("#btn-gallery");
    const galInp = root.querySelector("#input-gallery");
    galBtn?.addEventListener("click", () => galInp?.click());
    galInp?.addEventListener("change", (e) => { this._handleFilesAdded(e.target.files); e.target.value = ""; });

    root.querySelectorAll(".draft-cover").forEach((btn) => {
      btn.addEventListener("click", () => { this._coverIndex = Number(btn.getAttribute("data-idx") || 0); this._render(); });
    });
    root.querySelectorAll(".draft-remove").forEach((btn) => {
      btn.addEventListener("click", () => { this._removeDraftFile(Number(btn.getAttribute("data-idx") || 0)); });
    });

    const closeDetail = () => { this._selectedRecipe = null; this._menuOpen = false; this._categoryPickerOpen = false; this._render(); };
    root.querySelector("#close-detail")?.addEventListener("click", closeDetail);
    root.querySelector("#detail-backdrop")?.addEventListener("click", (e) => {
      if (e.target === e.currentTarget) closeDetail();
    });

    root.querySelector("#btn-toggle-note")?.addEventListener("click", () => {
      this._noteOpen = !this._noteOpen;
      this._menuOpen = false;
      this._categoryPickerOpen = false;
      this._render();
    });
    root.querySelector("#btn-gear")?.addEventListener("click", (e) => {
      e.stopPropagation();
      this._menuOpen = !this._menuOpen;
      if (!this._menuOpen) this._categoryPickerOpen = false;
      this._render();
    });

    const addInp = root.querySelector("#detail-input-add");
    const repInp = root.querySelector("#detail-input-replace");
    root.querySelector("#menu-add-photo")?.addEventListener("click", () => addInp?.click());
    root.querySelector("#menu-replace-photo")?.addEventListener("click", () => repInp?.click());
    addInp?.addEventListener("change", async (e) => { await this._uploadDetailImages(e.target.files, null); e.target.value = ""; });
    repInp?.addEventListener("change", async (e) => { await this._uploadDetailImages(e.target.files, this._detailImageIndex); e.target.value = ""; });

    root.querySelector("#menu-set-cover")?.addEventListener("click", () => this._setCover(this._detailImageIndex));
    root.querySelector("#menu-download")?.addEventListener("click", () => {
      const detailImages = this._detailImages();
      const activeImg = detailImages.find((img) => img.index === this._detailImageIndex) || detailImages[0] || null;
      this._downloadCurrentImage(this._selectedRecipe, activeImg?.url || this._selectedRecipe?.image_url, this._detailImageIndex);
    });
    root.querySelector("#menu-change-category")?.addEventListener("click", () => {
      this._categoryPickerOpen = !this._categoryPickerOpen;
      this._render();
    });
    root.querySelector("#menu-delete")?.addEventListener("click", () => this._deleteRecipe(this._selectedRecipe));

    root.querySelector("#detail-category")?.addEventListener("change", (e) => this._changeRecipeCategory(e.target.value));
    root.querySelector("#detail-note")?.addEventListener("input", (e) => { this._noteDraft = e.target.value; });
    root.querySelector("#btn-save-note")?.addEventListener("click", () => this._saveNote());

    root.querySelectorAll(".thumb").forEach((thumb) => {
      thumb.addEventListener("click", () => {
        this._detailImageIndex = Number(thumb.getAttribute("data-idx") || 0);
        this._resetZoom();
        this._render();
      });
    });

    root.querySelector("#zoom-in")?.addEventListener("click", () => { this._zoomScale += 0.5; this._clampZoom(); this._applyZoomTransform(); });
    root.querySelector("#zoom-out")?.addEventListener("click", () => { this._zoomScale -= 0.5; this._clampZoom(); this._applyZoomTransform(); });
    root.querySelector("#zoom-reset")?.addEventListener("click", () => this._resetZoom());
  }
}

if (!customElements.get(PANEL_NAME)) {
  customElements.define(PANEL_NAME, RecipeBookPanel);
}
