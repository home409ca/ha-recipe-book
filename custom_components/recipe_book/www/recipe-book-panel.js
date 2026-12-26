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
    this._submitting = false;
    this._submitError = "";
    this._previewUrl = "";
    this._selectedFile = null;
    this._searchDebounce = null;
    this._initialized = false;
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
      if (!resp.ok) throw new Error(await resp.text() || `Błąd HTTP ${resp.status}`);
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

  _revokePreview() {
    if (this._previewUrl) {
      URL.revokeObjectURL(this._previewUrl);
      this._previewUrl = "";
    }
  }

  _openAddModal() {
    this._revokePreview();
    this._selectedFile = null;
    this._submitError = "";
    this._modalOpen = true;
    this._render();
  }

  _closeAddModal() {
    this._revokePreview();
    this._selectedFile = null;
    this._submitError = "";
    this._modalOpen = false;
    this._render();
  }

  _handleFileChange(file) {
    this._revokePreview();
    this._submitError = "";
    if (!file) {
      this._selectedFile = null;
      this._render();
      return;
    }
    if (file.size > 15 * 1024 * 1024) {
      this._selectedFile = null;
      this._submitError = "Zdjęcie jest za duże (maks. 15 MB).";
      this._render();
      return;
    }
    this._selectedFile = file;
    this._previewUrl = URL.createObjectURL(file);
    this._render();
  }

  async _submitRecipe(e) {
    e.preventDefault();
    if (this._submitting) return;

    const root = this.shadowRoot;
    const title = root.querySelector("#recipe-title")?.value.trim() || "";
    const category = root.querySelector("#recipe-category")?.value || "Inne";

    if (!title) {
      this._submitError = "Wpisz nazwę przepisu.";
      this._render();
      return;
    }
    if (!this._selectedFile) {
      this._submitError = "Wybierz zdjęcie z aparatu lub galerii.";
      this._render();
      return;
    }

    this._submitting = true;
    this._submitError = "";
    this._render();

    const formData = new FormData();
    formData.append("title", title);
    formData.append("category", category);
    formData.append("image", this._selectedFile, "recipe.jpg");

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

  async _deleteRecipe(recipe) {
    if (!recipe?.id) return;
    if (!window.confirm(`Czy na pewno chcesz usunąć przepis „${recipe.title}” wraz ze zdjęciem?`)) return;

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

  _escapeHtml(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  _render() {
    const categoriesForFilter = ["Wszystkie", ...this._categories];
    this.shadowRoot.innerHTML = `
      <style>
        :host { display: block; min-height: 100%; background: var(--primary-background-color, #f5f5f5); color: var(--primary-text-color, #212121); font-family: var(--paper-font-body1_-_font-family, Roboto, sans-serif); box-sizing: border-box; }
        .wrap { max-width: 1200px; margin: 0 auto; padding: 16px; }
        .header { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 16px; }
        h1 { margin: 0; font-size: 1.6rem; font-weight: 600; }
        .btn { display: inline-flex; align-items: center; justify-content: center; gap: 8px; min-height: 44px; padding: 0 16px; border: none; border-radius: 10px; font-size: 0.95rem; font-weight: 500; cursor: pointer; background: var(--primary-color, #03a9f4); color: var(--text-primary-color, #fff); }
        .btn:disabled { opacity: 0.6; cursor: not-allowed; }
        .btn-secondary { background: var(--secondary-background-color, #e0e0e0); color: var(--primary-text-color, #212121); }
        .btn-danger { background: var(--error-color, #db4437); color: #fff; }
        .toolbar { display: grid; grid-template-columns: 1fr 240px; gap: 12px; margin-bottom: 18px; }
        @media (max-width: 700px) { .toolbar { grid-template-columns: 1fr; } }
        input, select { width: 100%; min-height: 44px; padding: 10px 12px; border-radius: 10px; border: 1px solid var(--divider-color, rgba(0,0,0,0.16)); background: var(--card-background-color, #fff); color: var(--primary-text-color, #212121); font-size: 1rem; box-sizing: border-box; }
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
        .modal { width: 100%; max-width: 520px; max-height: 92vh; overflow-y: auto; background: var(--card-background-color, #fff); color: var(--primary-text-color, #212121); border-radius: 14px; padding: 18px; box-sizing: border-box; }
        .modal-lg { max-width: 900px; }
        .modal-header { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 14px; }
        .modal-title { margin: 0; font-size: 1.25rem; font-weight: 600; }
        .field { margin-bottom: 14px; }
        .field label { display: block; font-size: 0.9rem; font-weight: 500; margin-bottom: 6px; }
        .photo-actions { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
        .preview { margin-top: 12px; width: 100%; max-height: 260px; object-fit: contain; border-radius: 10px; background: var(--secondary-background-color, #eee); }
        .detail-img { width: 100%; max-height: 70vh; object-fit: contain; border-radius: 10px; background: #111; margin-bottom: 14px; }
        .modal-footer { display: flex; justify-content: flex-end; gap: 10px; margin-top: 14px; }
        .hidden-input { display: none; }
      </style>
      <div class="wrap">
        <div class="header">
          <h1>Moje przepisy</h1>
          <button class="btn" id="btn-add" type="button">+ Dodaj przepis</button>
        </div>
        <div class="toolbar">
          <input id="search-input" type="search" placeholder="Szukaj przepisu po nazwie..." value="${this._escapeHtml(this._search)}" />
          <select id="category-filter">
            ${categoriesForFilter.map((cat) => `<option value="${this._escapeHtml(cat)}" ${cat === this._category ? "selected" : ""}>${this._escapeHtml(cat)}</option>`).join("")}
          </select>
        </div>
        ${this._error ? `<div class="error">${this._escapeHtml(this._error)}</div>` : ""}
        ${this._loading ? `<div class="status">Ładowanie przepisów...</div>` : this._recipes.length === 0 ? `<div class="status">Brak przepisów spełniających kryteria.</div>` : `<div class="grid">${this._recipes.map((r) => `<article class="card" data-id="${this._escapeHtml(r.id)}"><img src="${this._escapeHtml(r.image_url)}" alt="${this._escapeHtml(r.title)}" loading="lazy" /><div class="card-body"><div class="card-title">${this._escapeHtml(r.title)}</div><div class="card-cat">${this._escapeHtml(r.category)}</div></div></article>`).join("")}</div>`}
      </div>
      ${this._modalOpen ? `<div class="backdrop" id="add-backdrop"><form class="modal" id="add-form"><div class="modal-header"><h2 class="modal-title">Dodaj przepis</h2><button type="button" class="btn btn-secondary" id="close-add">Zamknij</button></div>${this._submitError ? `<div class="error">${this._escapeHtml(this._submitError)}</div>` : ""}<div class="field"><label for="recipe-title">Nazwa przepisu</label><input id="recipe-title" type="text" required maxlength="160" placeholder="np. Sernik babci" /></div><div class="field"><label for="recipe-category">Kategoria</label><select id="recipe-category">${this._categories.map((cat) => `<option value="${this._escapeHtml(cat)}">${this._escapeHtml(cat)}</option>`).join("")}</select></div><div class="field"><label>Zdjęcie przepisu</label><div class="photo-actions"><button type="button" class="btn btn-secondary" id="btn-camera">Aparat</button><button type="button" class="btn btn-secondary" id="btn-gallery">Galeria</button></div><input id="input-camera" class="hidden-input" type="file" accept="image/*" capture="environment" /><input id="input-gallery" class="hidden-input" type="file" accept="image/*" />${this._previewUrl ? `<img class="preview" src="${this._previewUrl}" alt="Podgląd przepisu" />` : ""}</div><div class="modal-footer"><button type="button" class="btn btn-secondary" id="cancel-add">Anuluj</button><button type="submit" class="btn" ${this._submitting ? "disabled" : ""}>${this._submitting ? "Zapisywanie..." : "Zapisz"}</button></div></form></div>` : ""}
      ${this._selectedRecipe ? `<div class="backdrop" id="detail-backdrop"><div class="modal modal-lg"><div class="modal-header"><div><h2 class="modal-title">${this._escapeHtml(this._selectedRecipe.title)}</h2><div class="card-cat">${this._escapeHtml(this._selectedRecipe.category)}</div></div><button type="button" class="btn btn-secondary" id="close-detail">Zamknij</button></div><img class="detail-img" src="${this._escapeHtml(this._selectedRecipe.image_url)}" alt="${this._escapeHtml(this._selectedRecipe.title)}" /><div class="modal-footer"><button type="button" class="btn btn-danger" id="delete-recipe">Usuń</button><button type="button" class="btn btn-secondary" id="close-detail-bottom">Zamknij</button></div></div></div>` : ""}
    `;
    this._bindEvents();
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
        if (found) { this._selectedRecipe = found; this._render(); }
      });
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
    inputCamera?.addEventListener("change", (e) => this._handleFileChange(e.target.files?.[0] || null));

    const btnGallery = root.querySelector("#btn-gallery");
    const inputGallery = root.querySelector("#input-gallery");
    btnGallery?.addEventListener("click", () => inputGallery?.click());
    inputGallery?.addEventListener("change", (e) => this._handleFileChange(e.target.files?.[0] || null));

    const closeDetail = () => { this._selectedRecipe = null; this._render(); };
    root.querySelector("#close-detail")?.addEventListener("click", closeDetail);
    root.querySelector("#close-detail-bottom")?.addEventListener("click", closeDetail);
    root.querySelector("#detail-backdrop")?.addEventListener("click", (e) => {
      if (e.target === e.currentTarget) closeDetail();
    });
    root.querySelector("#delete-recipe")?.addEventListener("click", () => this._deleteRecipe(this._selectedRecipe));
  }
}

if (!customElements.get("recipe-book-panel")) {
  customElements.define("recipe-book-panel", RecipeBookPanel);
}
