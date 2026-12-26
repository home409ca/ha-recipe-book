const DEFAULT_CATEGORIES = [
  "Ciasta i desery",
  "Obiady",
  "Zupy",
  "Sałatki",
  "Przetwory",
  "Pieczywo",
  "Inne",
];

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
    this._savingNote = false;
    this._submitting = false;
    this._highQuality = false;
    this._draftTitle = "";
    this._draftCategory = "Ciasta i desery";
    this._draftNote = "";
    this._newCategory = "";
    this._submitError = "";
    this._selectedFiles = [];
    this._coverIndex = 0;
    this._searchDebounce = null;
    this._initialized = false;

    // Stan powiększania i przesuwania
    this._zoomScale = 1;
    this._zoomX = 0;
    this._zoomY = 0;
    this._pointers = new Map();
    this._pinchStartDist = 0;
    this._pinchStartScale = 1;
    this._panStart = null;
    this._lastTapTime = 0;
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

    try {
      const resp = await fetch(`/api/recipe_book/recipes?${params.toString()}`, {
        headers: this._authHeaders(),
        credentials: "same-origin",
      });
      if (!resp.ok) throw new Error((await resp.text()) || `Błąd HTTP ${resp.status}`);
      const data = await resp.json();
      this._recipes = Array.isArray(data.recipes) ? data.recipes : [];
      if (Array.isArray(data.categories) && data.categories.length) {
        this._categories = data.categories;
      }
    } catch (err) {
      this._error = `Nie udało się pobrać przepisów: ${err.message || err}`;
    } finally {
      this._loading = false;
      this._render();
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
    if (this._coverIndex >= this._selectedFiles.length) {
      this._coverIndex = 0;
    }
    this._render();
  }

  _removeDraftFile(index) {
    const item = this._selectedFiles[index];
    if (item?.url) URL.revokeObjectURL(item.url);
    this._selectedFiles.splice(index, 1);
    if (this._coverIndex >= this._selectedFiles.length) {
      this._coverIndex = 0;
    } else if (index < this._coverIndex) {
      this._coverIndex -= 1;
    }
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
    const note = (root.querySelector("#recipe-note")?.value ?? this._draftNote).trim();
    this._draftTitle = title;
    this._draftCategory = category;
    this._draftNote = note;

    if (!title) {
      this._submitError = "Wpisz nazwę przepisu.";
      this._render();
      return;
    }
    if (!this._selectedFiles.length) {
      this._submitError = "Wybierz co najmniej jedno zdjęcie z aparatu lub galerii.";
      this._render();
      return;
    }

    this._submitting = true;
    this._submitError = "";
    this._render();

    const formData = new FormData();
    formData.append("title", title);
    formData.append("category", category);
    formData.append("note", note);
    formData.append("cover_index", String(this._coverIndex));
    const preparedFiles = await Promise.all(
      this._selectedFiles.map((item) =>
        this._prepareUploadFile(item.file, this._highQuality)
      )
    );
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
        let msg = `Błąd zapisu (${resp.status})`;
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

  async _patchRecipe(recipeId, payload) {
    const resp = await fetch(`/api/recipe_book/recipes/${recipeId}`, {
      method: "PATCH",
      headers: {
        ...this._authHeaders(),
        "Content-Type": "application/json",
      },
      credentials: "same-origin",
      body: JSON.stringify(payload),
    });
    if (!resp.ok) throw new Error(`Błąd zapisu (${resp.status})`);
    const data = await resp.json();
    if (data?.recipe) {
      this._selectedRecipe = data.recipe;
      this._noteDraft = data.recipe.note || "";
      this._recipes = this._recipes.map((r) =>
        r.id === data.recipe.id ? data.recipe : r
      );
      this._render();
    }
  }

  async _addCustomCategory() {
    const input = this.shadowRoot?.querySelector("#new-category-input");
    const name = (input?.value ?? this._newCategory).trim();
    if (!name) return;

    try {
      const resp = await fetch("/api/recipe_book/recipes/categories", {
        method: "PATCH",
        headers: {
          ...this._authHeaders(),
          "Content-Type": "application/json",
        },
        credentials: "same-origin",
        body: JSON.stringify({ category: name }),
      });
      if (resp.ok) {
        const data = await resp.json();
        if (Array.isArray(data.categories)) {
          this._categories = data.categories;
        }
      } else if (!this._categories.includes(name)) {
        this._categories = [...this._categories, name];
      }
    } catch (_) {
      if (!this._categories.includes(name)) {
        this._categories = [...this._categories, name];
      }
    }

    this._draftCategory = name;
    this._newCategory = "";
    this._render();
  }

  async _downloadCurrentImage(recipe, imageUrl, index) {
    if (!imageUrl) return;
    const safeTitle = String(recipe?.title || "przepis")
      .toLowerCase()
      .replace(/[^a-z0-9ąćęłńóśźż_-]+/gi, "_")
      .replace(/^_+|_+$/g, "") || "przepis";
    const extMatch = imageUrl.match(/\.(jpg|jpeg|png|webp|heic)(?:\?|$)/i);
    const ext = extMatch ? extMatch[1].toLowerCase() : "jpg";
    const filename = `${safeTitle}_${index + 1}.${ext}`;

    try {
      const resp = await fetch(imageUrl, { credentials: "same-origin" });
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

  async _uploadDetailImages(files, replaceIndex = null) {
    const recipe = this._selectedRecipe;
    const list = Array.from(files || []);
    if (!recipe || !list.length) return;

    const formData = new FormData();
    if (replaceIndex !== null) {
      formData.append("action", "replace");
      formData.append("replace_index", String(replaceIndex));
      formData.append("image", list[0], "replace.jpg");
    } else {
      formData.append("action", "add");
      list.forEach((file, idx) => formData.append("image", file, `extra_${idx}.jpg`));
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
      this._recipes = this._recipes.map((r) =>
        r.id === data.recipe.id ? data.recipe : r
      );
      this._render();
      this._resetZoom();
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

  async _setCover(index) {
    if (!this._selectedRecipe) return;
    try {
      await this._patchRecipe(this._selectedRecipe.id, { cover_index: index });
    } catch (err) {
      this._error = `Nie udało się zmienić zdjęcia głównego: ${err.message || err}`;
      this._render();
    }
  }

  async _deleteRecipe(recipe) {
    if (!recipe?.id) return;
    if (
      !window.confirm(
        `Czy na pewno chcesz usunąć przepis „${recipe.title}” wraz ze wszystkimi zdjęciami?`
      )
    ) {
      return;
    }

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
    const img = this.shadowRoot?.querySelector("#zoom-img");
    const badge = this.shadowRoot?.querySelector("#zoom-badge");
    if (img) {
      img.style.transform = `translate3d(${this._zoomX}px, ${this._zoomY}px, 0) scale(${this._zoomScale})`;
    }
    if (badge) {
      badge.textContent = `${Math.round(this._zoomScale * 100)}%`;
    }
  }

  _distance(a, b) {
    return Math.hypot(b.x - a.x, b.y - a.y);
  }

  _bindZoomEvents() {
    const stage = this.shadowRoot?.querySelector("#zoom-stage");
    if (!stage) return;

    stage.addEventListener("pointerdown", (e) => {
      stage.setPointerCapture?.(e.pointerId);
      this._pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

      const now = Date.now();
      if (this._pointers.size === 1 && now - this._lastTapTime < 280) {
        this._zoomScale = this._zoomScale > 1 ? 1 : 2.5;
        this._clampZoom();
        this._applyZoomTransform();
        this._lastTapTime = 0;
        return;
      }
      this._lastTapTime = now;

      if (this._pointers.size === 2) {
        const [p1, p2] = [...this._pointers.values()];
        this._pinchStartDist = Math.max(1, this._distance(p1, p2));
        this._pinchStartScale = this._zoomScale;
        this._panStart = null;
      } else if (this._pointers.size === 1) {
        this._panStart = {
          x: e.clientX,
          y: e.clientY,
          originX: this._zoomX,
          originY: this._zoomY,
        };
      }
    });

    stage.addEventListener("pointermove", (e) => {
      if (!this._pointers.has(e.pointerId)) return;
      this._pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

      if (this._pointers.size === 2) {
        const [p1, p2] = [...this._pointers.values()];
        const dist = Math.max(1, this._distance(p1, p2));
        this._zoomScale = this._pinchStartScale * (dist / this._pinchStartDist);
        this._clampZoom();
        this._applyZoomTransform();
      } else if (this._pointers.size === 1 && this._panStart && this._zoomScale > 1) {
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

    stage.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        this._zoomScale += e.deltaY < 0 ? 0.35 : -0.35;
        this._clampZoom();
        this._applyZoomTransform();
      },
      { passive: false }
    );
  }

  _escapeHtml(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  _render() {
    const categoriesForFilter = ["Wszystkie", ...this._categories];
    const detailImages = this._selectedRecipe?.images || [];
    const activeImg = detailImages[this._detailImageIndex] || detailImages[0] || null;

    this.shadowRoot.innerHTML = `
      <style>
        :host { display: block; min-height: 100%; background: var(--primary-background-color, #f5f5f5); color: var(--primary-text-color, #212121); font-family: var(--paper-font-body1_-_font-family, Roboto, sans-serif); box-sizing: border-box; }
        .wrap { max-width: 1200px; margin: 0 auto; padding: 16px; }
        .header { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 16px; }
        h1 { margin: 0; font-size: 1.6rem; font-weight: 600; }
        .btn { display: inline-flex; align-items: center; justify-content: center; gap: 8px; min-height: 44px; padding: 0 14px; border: none; border-radius: 10px; font-size: 0.95rem; font-weight: 500; cursor: pointer; background: var(--primary-color, #03a9f4); color: var(--text-primary-color, #fff); }
        .btn:disabled { opacity: 0.6; cursor: not-allowed; }
        .btn-sm { min-height: 34px; padding: 0 10px; font-size: 0.82rem; border-radius: 8px; }
        .btn-secondary { background: var(--secondary-background-color, #e0e0e0); color: var(--primary-text-color, #212121); }
        .btn-danger { background: var(--error-color, #db4437); color: #fff; }
        .toolbar { display: grid; grid-template-columns: 1fr 240px; gap: 12px; margin-bottom: 18px; }
        @media (max-width: 700px) { .toolbar { grid-template-columns: 1fr; } }
        input, select, textarea { width: 100%; padding: 10px 12px; border-radius: 10px; border: 1px solid var(--divider-color, rgba(0,0,0,0.16)); background: var(--card-background-color, #fff); color: var(--primary-text-color, #212121); font-size: 1rem; box-sizing: border-box; font-family: inherit; }
        input, select { min-height: 44px; }
        textarea { min-height: 84px; resize: vertical; }
        .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(170px, 1fr)); gap: 14px; }
        @media (max-width: 480px) { .grid { grid-template-columns: repeat(2, 1fr); gap: 10px; } }
        .card { background: var(--card-background-color, #fff); border-radius: 12px; overflow: hidden; box-shadow: var(--ha-card-box-shadow, 0 2px 6px rgba(0,0,0,0.08)); cursor: pointer; display: flex; flex-direction: column; }
        .card img { width: 100%; aspect-ratio: 4 / 3; object-fit: cover; display: block; background: var(--secondary-background-color, #eee); }
        .card-body { padding: 10px 12px; }
        .card-title { font-weight: 600; font-size: 0.98rem; margin-bottom: 4px; word-break: break-word; }
        .card-cat { font-size: 0.82rem; color: var(--secondary-text-color, #666); }
        .status, .error { padding: 14px 16px; border-radius: 10px; margin-bottom: 14px; }
        .status { background: var(--card-background-color, #fff); color: var(--secondary-text-color, #666); }
        .error { background: rgba(219, 68, 55, 0.14); color: var(--error-color, #db4437); }
        .backdrop { position: fixed; inset: 0; background: rgba(0,0,0,0.65); z-index: 999; display: flex; align-items: center; justify-content: center; padding: 14px; }
        .modal { width: 100%; max-width: 560px; max-height: 92vh; overflow-y: auto; background: var(--card-background-color, #fff); color: var(--primary-text-color, #212121); border-radius: 14px; padding: 18px; box-sizing: border-box; }
        .modal-lg { max-width: 920px; }
        .modal-header { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 14px; }
        .modal-title { margin: 0; font-size: 1.25rem; font-weight: 600; }
        .field { margin-bottom: 14px; }
        .field label { display: block; font-size: 0.9rem; font-weight: 500; margin-bottom: 6px; }
        .photo-actions { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
        .draft-grid, .thumbs { display: flex; gap: 8px; overflow-x: auto; padding-bottom: 4px; margin-top: 10px; }
        .draft-item, .thumb { position: relative; flex: 0 0 104px; border-radius: 8px; overflow: hidden; border: 2px solid transparent; background: var(--secondary-background-color, #eee); }
        .draft-item.cover, .thumb.active { border-color: var(--primary-color, #03a9f4); }
        .draft-item img, .thumb img { width: 104px; height: 78px; object-fit: cover; display: block; }
        .draft-actions { display: flex; gap: 4px; padding: 4px; background: rgba(0,0,0,0.65); }
        .cover-badge { position: absolute; top: 4px; left: 4px; background: var(--primary-color, #03a9f4); color: #fff; font-size: 0.72rem; padding: 2px 6px; border-radius: 6px; }
        .zoom-bar { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 8px; flex-wrap: wrap; }
        .zoom-badge { font-size: 0.85rem; color: var(--secondary-text-color, #888); }
        .zoom-stage { position: relative; width: 100%; height: min(64vh, 520px); overflow: hidden; border-radius: 10px; background: #111; touch-action: none; user-select: none; -webkit-user-select: none; margin-bottom: 8px; }
        .zoom-img { width: 100%; height: 100%; object-fit: contain; transform-origin: center center; will-change: transform; pointer-events: none; }
        .modal-footer { display: flex; justify-content: flex-end; gap: 10px; margin-top: 14px; flex-wrap: wrap; }
        .hidden-input { display: none; }
      </style>
      <div class="wrap">
        <div class="header">
          <h1>Moje przepisy</h1>
          <button class="btn" id="btn-add" type="button">+ Dodaj przepis</button>
        </div>
        <div class="toolbar">
          <input id="search-input" type="search" placeholder="Szukaj po nazwie lub komentarzu..." value="${this._escapeHtml(this._search)}" />
          <select id="category-filter">
            ${categoriesForFilter.map((cat) => `<option value="${this._escapeHtml(cat)}" ${cat === this._category ? "selected" : ""}>${this._escapeHtml(cat)}</option>`).join("")}
          </select>
        </div>
        ${this._error ? `<div class="error">${this._escapeHtml(this._error)}</div>` : ""}
        ${this._loading ? `<div class="status">Ładowanie przepisów...</div>` : this._recipes.length === 0 ? `<div class="status">Brak przepisów spełniających kryteria.</div>` : `<div class="grid">${this._recipes.map((r) => `<article class="card" data-id="${this._escapeHtml(r.id)}"><img src="${this._escapeHtml(r.image_url)}" alt="${this._escapeHtml(r.title)}" loading="lazy" decoding="async" /><div class="card-body"><div class="card-title">${this._escapeHtml(r.title)}</div><div class="card-cat">${this._escapeHtml(r.category)}${(r.images?.length || 0) > 1 ? ` · ${r.images.length} zdj.` : ""}</div></div></article>`).join("")}</div>`}
      </div>

      ${this._modalOpen ? `
        <div class="backdrop" id="add-backdrop">
          <form class="modal" id="add-form">
            <div class="modal-header">
              <h2 class="modal-title">Dodaj przepis</h2>
              <button type="button" class="btn btn-secondary" id="close-add">Zamknij</button>
            </div>
            ${this._submitError ? `<div class="error">${this._escapeHtml(this._submitError)}</div>` : ""}
            <div class="field">
              <label for="recipe-title">Nazwa przepisu</label>
              <input id="recipe-title" type="text" required maxlength="160" placeholder="np. Sernik babci" value="${this._escapeHtml(this._draftTitle)}" />
            </div>
            <div class="field">
              <label for="recipe-category">Kategoria</label>
              <select id="recipe-category">
                ${this._categories.map((cat) => `<option value="${this._escapeHtml(cat)}">${this._escapeHtml(cat)}</option>`).join("")}
              </select>
            </div>
            <div class="field">
              <label style="display:flex;align-items:center;gap:8px;cursor:pointer;">
                <input id="recipe-hq" type="checkbox" style="width:auto;min-height:auto;" ${this._highQuality ? "checked" : ""} />
                <span>Wyższa jakość zdjęcia (bez kompresji — wolniejsze ładowanie)</span>
              </label>
            </div>
            <div class="field">
              <label for="recipe-note">Komentarz / notatka (opcjonalnie)</label>
              <textarea id="recipe-note" maxlength="2000" placeholder="np. Piec 50 min w 170°C, mniej cukru..."></textarea>
            </div>
            <div class="field">
              <label>Zdjęcia przepisu (możesz dodać kilka i wybrać główne)</label>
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
            <div class="modal-footer">
              <button type="button" class="btn btn-secondary" id="cancel-add">Anuluj</button>
              <button type="submit" class="btn" ${this._submitting ? "disabled" : ""}>${this._submitting ? "Zapisywanie..." : "Zapisz"}</button>
            </div>
          </form>
        </div>
      ` : ""}

      ${this._selectedRecipe ? `
        <div class="backdrop" id="detail-backdrop">
          <div class="modal modal-lg">
            <div class="modal-header">
              <div>
                <h2 class="modal-title">${this._escapeHtml(this._selectedRecipe.title)}</h2>
                <div class="card-cat">${this._escapeHtml(this._selectedRecipe.category)}</div>
              </div>
              <button type="button" class="btn btn-secondary" id="close-detail">Zamknij</button>
            </div>

            <div class="zoom-bar">
              <span class="zoom-badge" id="zoom-badge">100%</span>
              <div style="display:flex;gap:6px;flex-wrap:wrap;">
                <button type="button" class="btn btn-sm btn-secondary" id="btn-detail-add-photo">+ Dodaj zdjęcie</button>
                <button type="button" class="btn btn-sm btn-secondary" id="btn-detail-replace-photo">Podmień to zdjęcie</button>
                <input id="detail-input-add" class="hidden-input" type="file" accept="image/*" multiple />
                <input id="detail-input-replace" class="hidden-input" type="file" accept="image/*" />
                ${activeImg && !activeImg.is_cover ? `<button type="button" class="btn btn-sm btn-secondary" id="btn-set-cover">Ustaw jako główne</button>` : ""}
                <button type="button" class="btn btn-sm btn-secondary" id="zoom-out">-</button>
                <button type="button" class="btn btn-sm btn-secondary" id="zoom-reset">Reset</button>
                <button type="button" class="btn btn-sm btn-secondary" id="zoom-in">+</button>
                <button type="button" class="btn btn-sm btn-secondary" id="btn-download-photo">Pobierz</button>
              </div>
            </div>

            <div class="zoom-stage" id="zoom-stage">
              <img class="zoom-img" id="zoom-img" decoding="async" src="${this._escapeHtml(activeImg?.url || this._selectedRecipe.image_url)}" alt="${this._escapeHtml(this._selectedRecipe.title)}" />
            </div>

            ${detailImages.length > 1 ? `
              <div class="thumbs">
                ${detailImages.map((img, idx) => `
                  <div class="thumb ${idx === this._detailImageIndex ? "active" : ""}" data-idx="${idx}">
                    ${img.is_cover ? `<span class="cover-badge">Główne</span>` : ""}
                    <img src="${this._escapeHtml(img.url)}" alt="Miniatura ${idx + 1}" />
                  </div>
                `).join("")}
              </div>
            ` : ""}

            <div class="field" style="margin-top:12px;">
              <label for="detail-note">Komentarz / notatka</label>
              <textarea id="detail-note" maxlength="2000" placeholder="Dopisz własną uwagę do przepisu...">${this._escapeHtml(this._noteDraft)}</textarea>
              <div style="margin-top:8px;display:flex;justify-content:flex-end;">
                <button type="button" class="btn btn-sm" id="btn-save-note" ${this._savingNote ? "disabled" : ""}>${this._savingNote ? "Zapisywanie..." : "Zapisz komentarz"}</button>
              </div>
            </div>

            <div class="modal-footer">
              <button type="button" class="btn btn-danger" id="delete-recipe">Usuń</button>
              <button type="button" class="btn btn-secondary" id="close-detail-bottom">Zamknij</button>
            </div>
          </div>
        </div>
      ` : ""}
    `;
    this._bindEvents();
    this._bindZoomEvents();
  }

  _bindEvents() {
    const root = this.shadowRoot;
    root.querySelector("#btn-add")?.addEventListener("click", () => this._openAddModal());
    root.querySelector("#search-input")?.addEventListener("input", (e) => {
      this._search = e.target.value;
      clearTimeout(this._searchDebounce);
      this._searchDebounce = setTimeout(() => this._fetchRecipes(), 220);
    });
    root.querySelector("#category-filter")?.addEventListener("change", (e) => {
      this._category = e.target.value;
      this._fetchRecipes();
    });

    root.querySelectorAll(".card").forEach((card) => {
      card.addEventListener("click", () => {
        const found = this._recipes.find((r) => r.id === card.getAttribute("data-id"));
        if (found) {
          this._selectedRecipe = found;
          this._detailImageIndex = found.cover_index || 0;
          this._noteDraft = found.note || "";
          this._render();
          this._resetZoom();
        }
      });
    });

    root.querySelector("#recipe-hq")?.addEventListener("change", (e) => {
      this._highQuality = Boolean(e.target.checked);
    });
    root.querySelector("#recipe-title")?.addEventListener("input", (e) => {
      this._draftTitle = e.target.value;
    });
    root.querySelector("#recipe-category")?.addEventListener("change", (e) => {
      this._draftCategory = e.target.value;
    });
    root.querySelector("#recipe-note")?.addEventListener("input", (e) => {
      this._draftNote = e.target.value;
    });
    root.querySelector("#new-category-input")?.addEventListener("input", (e) => {
      this._newCategory = e.target.value;
    });
    root.querySelector("#btn-add-category")?.addEventListener("click", () => {
      this._addCustomCategory();
    });
    root.querySelector("#add-form")?.addEventListener("submit", (e) => this._submitRecipe(e));
    root.querySelector("#close-add")?.addEventListener("click", () => this._closeAddModal());
    root.querySelector("#cancel-add")?.addEventListener("click", () => this._closeAddModal());
    root.querySelector("#add-backdrop")?.addEventListener("click", (e) => {
      if (e.target === e.currentTarget) this._closeAddModal();
    });

    const btnCamera = root.querySelector("#btn-camera");
    const inputCamera = root.querySelector("#input-camera");
    btnCamera?.addEventListener("click", () => inputCamera?.click());
    inputCamera?.addEventListener("change", (e) => {
      this._handleFilesAdded(e.target.files);
      e.target.value = "";
    });

    const btnGallery = root.querySelector("#btn-gallery");
    const inputGallery = root.querySelector("#input-gallery");
    btnGallery?.addEventListener("click", () => inputGallery?.click());
    inputGallery?.addEventListener("change", (e) => {
      this._handleFilesAdded(e.target.files);
      e.target.value = "";
    });

    root.querySelectorAll(".draft-cover").forEach((btn) => {
      btn.addEventListener("click", () => {
        this._coverIndex = Number(btn.getAttribute("data-idx") || 0);
        this._render();
      });
    });

    root.querySelectorAll(".draft-remove").forEach((btn) => {
      btn.addEventListener("click", () => {
        this._removeDraftFile(Number(btn.getAttribute("data-idx") || 0));
      });
    });

    const closeDetail = () => {
      this._selectedRecipe = null;
      this._render();
    };
    root.querySelector("#close-detail")?.addEventListener("click", closeDetail);
    root.querySelector("#close-detail-bottom")?.addEventListener("click", closeDetail);
    root.querySelector("#detail-backdrop")?.addEventListener("click", (e) => {
      if (e.target === e.currentTarget) closeDetail();
    });

    root.querySelectorAll(".thumb").forEach((thumb) => {
      thumb.addEventListener("click", () => {
        this._detailImageIndex = Number(thumb.getAttribute("data-idx") || 0);
        this._render();
        this._resetZoom();
      });
    });

    const detailAddBtn = root.querySelector("#btn-detail-add-photo");
    const detailAddInput = root.querySelector("#detail-input-add");
    detailAddBtn?.addEventListener("click", () => detailAddInput?.click());
    detailAddInput?.addEventListener("change", async (e) => {
      await this._uploadDetailImages(e.target.files, null);
      e.target.value = "";
    });

    const detailReplaceBtn = root.querySelector("#btn-detail-replace-photo");
    const detailReplaceInput = root.querySelector("#detail-input-replace");
    detailReplaceBtn?.addEventListener("click", () => detailReplaceInput?.click());
    detailReplaceInput?.addEventListener("change", async (e) => {
      await this._uploadDetailImages(e.target.files, this._detailImageIndex);
      e.target.value = "";
    });

    root.querySelector("#btn-set-cover")?.addEventListener("click", () => {
      this._setCover(this._detailImageIndex);
    });

    root.querySelector("#detail-note")?.addEventListener("input", (e) => {
      this._noteDraft = e.target.value;
    });
    root.querySelector("#btn-save-note")?.addEventListener("click", () => this._saveNote());

    root.querySelector("#zoom-in")?.addEventListener("click", () => {
      this._zoomScale += 0.5;
      this._clampZoom();
      this._applyZoomTransform();
    });
    root.querySelector("#zoom-out")?.addEventListener("click", () => {
      this._zoomScale -= 0.5;
      this._clampZoom();
      this._applyZoomTransform();
    });
    root.querySelector("#zoom-reset")?.addEventListener("click", () => this._resetZoom());
    root.querySelector("#btn-download-photo")?.addEventListener("click", () => {
      const url = activeImg?.url || this._selectedRecipe?.image_url;
      this._downloadCurrentImage(this._selectedRecipe, url, this._detailImageIndex);
    });

    root.querySelector("#delete-recipe")?.addEventListener("click", () => {
      this._deleteRecipe(this._selectedRecipe);
    });
  }
}

if (!customElements.get("recipe-book-panel")) {
  customElements.define("recipe-book-panel", RecipeBookPanel);
}
