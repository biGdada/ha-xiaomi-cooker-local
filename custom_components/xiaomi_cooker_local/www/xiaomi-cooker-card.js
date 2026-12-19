/**
 * Xiaomi Rice Cooker card for Home Assistant.
 *
 * Registers as `custom:xiaomi-cooker-card` in the Add Card search picker.
 * Talks only to the local xiaomi_cooker_local integration services/entities.
 */

const DOMAIN = "xiaomi_cooker_local";
const TAG = "xiaomi-cooker-card";

const escapeHtml = (value) =>
  String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");

class XiaomiCookerCard extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._config = {};
    this._cookers = [];
    this._cooker = null;
    this._ready = false;
    this._query = "";
    this._results = [];
    this._favorites = [];
    this._favoritesOpen = false;
    this._suggestions = [];
    this._suggestTimer = null;
    this._queryFocused = false;
    this._detail = null;
    this._message = "";
    this._busy = false;
    this._refresh = null;
    this._timerInterval = null;
    this._timerBaseSeconds = null;
    this._timerBaseAt = 0;
    this._timerSourceSig = null;
    this._timerWasRunning = false;
  }

  connectedCallback() {
    this._syncTimerTicker();
  }

  disconnectedCallback() {
    this._stopTimerTicker();
  }

  setConfig(config) {
    if (!config || typeof config !== "object") {
      throw new Error("Invalid configuration for Xiaomi Rice Cooker card");
    }
    this._config = config;
    this._ready = false;
    this.render();
  }

  set hass(hass) {
    this._hass = hass;
    if (!this._ready) {
      this._ready = true;
      hass
        .callWS({ type: `${DOMAIN}/card_config` })
        .then(async (data) => {
          this._cookers = data?.cookers || [];
          this._cooker =
            this._cookers.find((c) => c.device_id === this._config.device_id) ||
            this._cookers[0] ||
            null;
          this._stateSig = null;
          this._renderedSig = null;
          if (!this._cooker) {
            this._message = "No Xiaomi Rice Cooker integration configured.";
          }
          await this.refreshFavorites(false);
          this.render();
        })
        .catch(() => {
          this._cooker = this.fallbackCooker();
          this._stateSig = null;
          this._renderedSig = null;
          if (!this._cooker) {
            this._message = "No Xiaomi Rice Cooker integration configured.";
          }
          this.render();
        });
      return;
    }
    // Refresh whenever any displayed cooker state/sensor changes so controls like
    // Start/Stop stay in sync. Avoid rebuilding while typing to keep focus.
    this._syncTimerSource();
    const sig = this.stateSignature();
    if (sig === this._stateSig) return;
    this._stateSig = sig;
    if (this._queryFocused) {
      this._updateTimerDisplay();
      this._syncTimerTicker();
      return;
    }
    this.render();
  }

  stateSignature() {
    const entities = { ...(this._cooker?.entities || {}) };
    const timerId = this._timerEntityId();
    if (timerId) entities.timer_remaining = timerId;
    return JSON.stringify(
      Object.keys(entities)
        .sort()
        .map((key) => {
          const id = entities[key];
          const state = id ? this._hass?.states?.[id] : null;
          return [key, id, state?.state, state?.attributes];
        })
    );
  }

  getCardSize() {
    return 12;
  }

  fallbackCooker() {
    const ids = Object.keys(this._hass?.states || {});
    if (!ids.length) return null;
    const find = (suffix) => ids.find((id) => id.endsWith(`_${suffix}`)) || null;
    const entities = {
      cook_mode: find("cook_mode") || find("profile"),
      profile: find("profile"),
      status: find("status_name") || find("status"),
      current_action: find("current_action"),
      recipe_id: find("active_recipe_id"),
      current_mode: find("cook_mode_name"),
      timer_remaining: find("timer_remaining") || find("timer_seconds"),
      library: find("recipe_library"),
      translation: find("recipe_translation_status"),
      refreshing: find("recipe_refresh_status"),
      query: find("recipe_query"),
    };
    if (!Object.values(entities).some(Boolean)) return null;
    return {
      device_id: null,
      target_entity: Object.values(entities).find(Boolean),
      name: "Rice Cooker",
      entities,
    };
  }

  get entity() {
    return (key) => this._cooker?.entities?.[key] || null;
  }

  state(key) {
    const id = this.entity(key);
    if (!id || !this._hass?.states?.[id]) return "—";
    return this._hass.states[id].state;
  }

  attribute(key, name) {
    const id = this.entity(key);
    return this._hass?.states?.[id]?.attributes?.[name];
  }

  _timerEntityId() {
    return (
      this._config.timer_remaining_entity ||
      this._config.timer_remaining ||
      this.entity("timer_remaining")
    );
  }

  _syncTimerSource() {
    const id = this._timerEntityId();
    const state = id ? this._hass?.states?.[id]?.state : null;
    const signature = `${id || ""}:${state ?? ""}`;
    if (signature === this._timerSourceSig) return;
    this._timerSourceSig = signature;
    const seconds = Number.parseFloat(state);
    this._timerBaseSeconds = Number.isFinite(seconds)
      ? Math.max(0, Math.round(seconds))
      : null;
    this._timerBaseAt = Date.now();
  }

  _timerSeconds() {
    if (this._timerBaseSeconds === null) return null;
    const elapsed = Math.max(0, Math.floor((Date.now() - this._timerBaseAt) / 1000));
    return Math.max(0, this._timerBaseSeconds - elapsed);
  }

  _timerDisplay() {
    const seconds = this._timerSeconds();
    if (seconds === null) return "—";
    const total = Math.round(seconds);
    const minutes = Math.floor(total / 60);
    const remaining = total % 60;
    return `${String(minutes).padStart(2, "0")}:${String(remaining).padStart(2, "0")}`;
  }

  _updateTimerDisplay() {
    const node = this.shadowRoot?.querySelector?.("[data-timer-remaining]");
    if (node) node.textContent = this._timerDisplay();
  }

  _syncTimerTicker() {
    const running = Boolean(this._hass && this._timerEntityId() && this.isRunning());
    if (running && !this._timerWasRunning) {
      this._timerSourceSig = null;
      this._syncTimerSource();
    }
    this._timerWasRunning = running;
    if (running && !this._timerInterval) {
      this._timerInterval = setInterval(() => this._updateTimerDisplay(), 5000);
      return;
    }
    if (!running) this._stopTimerTicker();
  }

  _stopTimerTicker() {
    if (this._timerInterval) {
      clearInterval(this._timerInterval);
      this._timerInterval = null;
    }
  }

  displayName(recipe) {
    if (!recipe) return "";
    const primary = recipe.name || recipe.name_en || recipe.name_zh || "";
    const zh = recipe.name_zh || "";
    if (zh && primary && zh !== primary) return `${primary} (${zh})`;
    return primary;
  }

  async call(service, data = {}, wantsResponse = false) {
    if (!this._hass || !this._cooker) return null;
    const target = this._cooker.device_id
      ? { device_id: this._cooker.device_id }
      : this._cooker.target_entity
        ? { entity_id: this._cooker.target_entity }
        : {};
    const request = {
      type: "call_service",
      domain: DOMAIN,
      service,
      target,
      service_data: data,
    };
    // Only services that declare response support may set return_response.
    // start / stop / add_favorite do not, and HA rejects those calls otherwise.
    if (wantsResponse) request.return_response = true;
    const result = await this._hass.callWS(request);
    return result?.response ?? null;
  }

  async run(service, data = {}, wantsResponse = false) {
    this._busy = true;
    this._message = "";
    this.render();
    try {
      return await this.call(service, data, wantsResponse);
    } catch (err) {
      this._message = err?.message || String(err);
      return null;
    } finally {
      this._busy = false;
      this.render();
    }
  }

  async search() {
    const query = this._query.trim();
    this._query = "";
    const response = await this.run(
      "search_recipes",
      { query, limit: 20 },
      true
    );
    this._results = response?.recipes || [];
    this._suggestions = [];
    this.render();
  }

  async open(recipe, language = "ha") {
    const response = await this.run("get_recipe", { recipe, language }, true);
    if (response) {
      this._detail = response;
      this._detailLanguage = language;
      this._query = "";
      // Showing one recipe replaces the result list.
      this._results = [];
    }
    this._suggestions = [];
    this.render();
  }

  async toggleRecipeLanguage() {
    if (!this._detail) return;
    const next = this._detailLanguage === "original" ? "ha" : "original";
    const response = await this.run(
      "get_recipe",
      { recipe: this._detail.id, language: next },
      true
    );
    if (!response) return;
    this._detail = response;
    this._detailLanguage = next;
    this._query = "";
    this.render();
  }

  async autocomplete() {
    const query = this._query.trim();
    if (!query) {
      this._suggestions = [];
      this.renderSuggestions();
      return;
    }
    try {
      const response = await this.call("search_recipes", { query, limit: 8 }, true);
      this._suggestions = response?.recipes || [];
    } catch (err) {
      this._suggestions = [];
      this._message = err?.message || String(err);
    }
    this.renderSuggestions();
  }

  renderSuggestions() {
    const list = this.shadowRoot?.querySelector("[data-suggestions]");
    if (!list) return;
    list.innerHTML = this._suggestions
      .map(
        (r) =>
          `<li><button data-suggest="${escapeHtml(r.id)}">${escapeHtml(
            this.displayName(r)
          )}</button></li>`
      )
      .join("");
    list.hidden = this._suggestions.length === 0;
    list.querySelectorAll("[data-suggest]").forEach((btn) => {
      // Keep the search input focused until click fires: a blur would let a
      // hass update rebuild the DOM and detach this button mid-click.
      btn.addEventListener("mousedown", (event) => event.preventDefault());
      btn.addEventListener("click", () => this.open(btn.dataset.suggest));
    });
  }

  async start() {
    if (!this._detail) return;
    const isIdle = this.isIdle();
    if (!isIdle) {
      const name = this.displayName(this._detail);
      const ok = window.confirm(
        `The cooker is already running. Replace the current cook with "${name}"?`
      );
      if (!ok) return;
    }
    await this.run("start_recipe", { recipe: this._detail.id });
  }

  isIdle() {
    const statusState = String(this.state("status") || "").toLowerCase();
    return (
      statusState === "idle" ||
      statusState === "off" ||
      statusState === "—" ||
      statusState === "unknown"
    );
  }

  isRunning() {
    const statusState = String(this.state("status") || "").toLowerCase();
    return (
      statusState === "running" ||
      statusState === "cooking" ||
      statusState === "starting" ||
      statusState === "resuming" ||
      statusState === "cook reservation" ||
      statusState === "delayed start"
    );
  }

  async refreshFavorites(render = true) {
    const response = await this.run("list_favorites", {}, true);
    this._favorites = response?.recipes || [];
    if (render) this.render();
  }

  async showFavorites() {
    this._favoritesOpen = !this._favoritesOpen;
    if (this._favoritesOpen) await this.refreshFavorites(false);
    this.render();
  }

  async toggleFavorite() {
    if (!this._detail) return;
    const service = this._detail.favorite ? "remove_favorite" : "add_favorite";
    await this.run(service, { recipe: this._detail.id });
    this._detail.favorite = !this._detail.favorite;
    if (this._favoritesOpen) await this.refreshFavorites(false);
    this.render();
  }

  async translateRecipe() {
    if (!this._detail) return;
    const language = this._detailLanguage || "ha";
    const result = await this.run(
      "translate_recipe",
      { recipe: this._detail.id },
      true
    );
    if (!result) return;
    const details = [];
    if (result.translated) {
      details.push(`Translated ${result.translated} string(s)`);
    } else if (result.failed) {
      details.push("Translation failed");
    } else {
      details.push("No missing translations");
    }
    if (result.error) details.push(result.error);
    const message = details.join(" · ");
    await this.open(this._detail.id, language);
    this._message = message;
    this.render();
  }

  async removeFavorite(recipeId) {
    await this.run("remove_favorite", { recipe: recipeId });
    this._favorites = this._favorites.filter((r) => String(r.id) !== String(recipeId));
    if (String(this._detail?.id) === String(recipeId)) {
      this._detail.favorite = false;
    }
    this.render();
  }

  async stop() {
    await this.run("stop");
  }

  async startMode() {
    await this.run("start");
  }



  async refresh() {
    // Optimistic local state; the shared sensor keeps other cards in sync.
    this._refresh = { phase: "start", done: 0, total: 0 };
    this.render();
    const result = await this.run("refresh_recipes");
    this._refresh = null;
    if (result) {
      const details = [];
      if (result.error) details.push(result.error);
      if (result.count != null) details.push(`${result.count} recipes loaded`);
      if (result.translation_warning) details.push(result.translation_warning);
      this._message = details.join(" · ");
    }
    this.render();
  }

  render() {
    if (!this.shadowRoot) return;
    this._syncTimerSource();
    this._stateSig = this.stateSignature();
    this._renderedSig = this._stateSig;
    const active = this.shadowRoot.activeElement;
    const restoreQueryFocus =
      active && active.matches?.("[data-query]") ? active.selectionStart : null;
    const cooker = this._cooker;
    const name = this._config.name || cooker?.name || "Rice Cooker";
    const translation = this.state("translation");
    const warning =
      translation && translation !== "ok" && translation !== "OK" ? translation : "";
    const isIdle = this.isIdle();
    const showTimer = this.isRunning();

    const modeEntity = this.entity("cook_mode") || this.entity("profile");
    const modeState = modeEntity ? this._hass?.states?.[modeEntity] : null;
    const modes = modeState?.attributes?.options || [];
    const selectedMode = modeState?.state || "";
    const reportedMode = this.state("current_mode");
    const currentMode = isIdle
      ? (selectedMode && modes.includes(selectedMode)
          ? selectedMode
          : reportedMode && reportedMode !== "—" && modes.includes(reportedMode)
            ? reportedMode
            : selectedMode)
      : (reportedMode && reportedMode !== "—" && modes.includes(reportedMode)
          ? reportedMode
          : selectedMode);



    const sharedPhase = this.state("refreshing");
    const sharedActive = !["—", "idle", "done", "unknown"].includes(sharedPhase);
    const refreshInfo = sharedActive
      ? {
          phase: sharedPhase,
          done: Number(this.attribute("refreshing", "done") || 0),
          total: Number(this.attribute("refreshing", "total") || 0),
        }
      : this._refresh;
    const phaseLabels = {
      start: "Starting refresh",
      search: "Searching Joyami catalogue",
      download: "Downloading recipes",
      merge: "Merging translations",
      translate: "Translating new text",
      translate_priority: "Translating titles and ingredients",
      translate_details: "Translating descriptions and steps",
      done: "Finishing",
    };
    const refreshPercent = refreshInfo?.total
      ? Math.min(100, Math.round((refreshInfo.done / refreshInfo.total) * 100))
      : 0;
    const refreshProgress = refreshInfo
      ? `<div class="refresh-progress">
          <div>${escapeHtml(
            phaseLabels[refreshInfo.phase] || "Refreshing recipes"
          )}${refreshInfo.total ? `: ${refreshInfo.done}/${refreshInfo.total}` : "…"}</div>
          <div class="progress-track ${
            refreshInfo.total ? "" : "indeterminate"
          }"><div class="progress-fill" style="width:${refreshPercent}%"></div></div>
        </div>`
      : "";

    const thumb = (r) =>
      r.image
        ? `<span class="thumb-wrap"><img class="thumb" src="${escapeHtml(r.image)}" alt="" loading="lazy" /><img class="thumb-preview" src="${escapeHtml(r.image)}" alt="" loading="lazy" /></span>`
        : `<span class="thumb-wrap thumb-empty" aria-hidden="true"></span>`;
    const results = this._results.length
      ? `<p class="muted">${this._results.length} recipe(s) found</p>
        <table>
          <thead><tr><th></th><th>ID</th><th>Recipe</th><th>Time</th><th></th></tr></thead>
          <tbody>${this._results
            .map(
              (r) => `<tr>
                <td>${thumb(r)}</td>
                <td>${escapeHtml(r.id)}</td>
                <td>${escapeHtml(this.displayName(r))}</td>
                <td>${escapeHtml(r.duration || "—")}</td>
                <td><button data-open="${escapeHtml(r.id)}">Open</button></td>
              </tr>`
            )
            .join("")}</tbody>
        </table>`
      : `<p class="muted">Search by Chinese or English name, ingredient, or ID.</p>`;

    const favorites = this._favoritesOpen
      ? this._favorites.length
        ? `<p class="muted">${this._favorites.length} saved recipe(s)</p>
          <table>
            <thead><tr><th></th><th>ID</th><th>Recipe</th><th>Time</th><th></th></tr></thead>
            <tbody>${this._favorites
              .map(
                (r) => `<tr>
                  <td>${thumb(r)}</td>
                  <td>${escapeHtml(r.id)}</td>
                  <td>${escapeHtml(this.displayName(r))}</td>
                  <td>${escapeHtml(r.duration || "—")}</td>
                  <td>
                    <button data-open="${escapeHtml(r.id)}">Open</button>
                    <button data-remove-fav="${escapeHtml(r.id)}">Remove</button>
                  </td>
                </tr>`
              )
              .join("")}</tbody>
          </table>`
        : `<p class="muted">No favorites yet. Open a recipe and choose Add to favorites.</p>`
      : "";

    const detail = this._detail
      ? `<div class="detail">
          <div class="detail-header">
            <h3>${escapeHtml(this.displayName(this._detail))}</h3>
            <button data-action="detail-language" ${this._busy ? "disabled" : ""}>${
              this._detailLanguage === "original"
                ? (this._cooker?.language_label || "HA language")
                : "中文"
            }</button>
          </div>
          ${
            this._detail.image
              ? `<img src="${escapeHtml(this._detail.image)}" alt="" />`
              : ""
          }
          ${this._detail.description ? `<p>${escapeHtml(this._detail.description)}</p>` : ""}
          <h4>Ingredients</h4>
          <ul>${(this._detail.ingredients || [])
            .map(
              (i) =>
                `<li>${escapeHtml(i.quantity || "")} ${escapeHtml(i.name || "")}</li>`
            )
            .join("")}</ul>
          <h4>Steps</h4>
          <ol>${(this._detail.steps || [])
            .map((s) => `<li>${escapeHtml(s.content || s)}</li>`)
            .join("")}</ol>
          ${
            this._detail.tips
              ? `<h4>Tips</h4><p>${escapeHtml(this._detail.tips)}</p>`
              : ""
          }
          <div class="actions">
            <button class="primary" data-action="start">Start cooking</button>
            <button data-action="favorite">${
              this._detail.favorite ? "Remove from favorites" : "Add to favorites"
            }</button>
            <button data-action="translate">Translate recipe</button>
          </div>
        </div>`
      : "";

    this.shadowRoot.innerHTML = `
      <style>
        :host { display: block; }
        .card {
          padding: 16px;
          border-radius: var(--ha-card-border-radius, 12px);
          background: var(--ha-card-background, var(--card-background-color, #fff));
          color: var(--primary-text-color);
          box-shadow: var(--ha-card-box-shadow, 0 2px 4px rgba(0,0,0,.12));
        }
        h2 { margin: 0 0 4px; font-size: 1.25rem; }
        h3 { margin: 12px 0 4px; }
        h4 { margin: 12px 0 4px; font-size: .95rem; }
        .detail-header {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
        }
        .detail-header h3 { margin: 0; }
        p, li { line-height: 1.45; }
        .muted { color: var(--secondary-text-color); }
        .grid {
          display: grid;
          grid-template-columns: repeat(auto-fit, minmax(130px, 1fr));
          gap: 8px;
          margin: 12px 0;
        }
        .grid.single { grid-template-columns: 1fr; }
        .grid.status { grid-template-columns: repeat(2, minmax(0, 1fr)); }
        .metric {
          padding: 8px;
          border-radius: 8px;
          background: var(--secondary-background-color);
        }
        .metric span { display: block; font-size: .75rem; color: var(--secondary-text-color); }
        .metric strong { font-size: 1rem; }
        .mode-row { margin: 12px 0; }
        ha-select { width: 100%; }
        .actions { display: flex; flex-wrap: wrap; gap: 8px; margin: 12px 0; }
        button {
          cursor: pointer;
          padding: 7px 12px;
          border: 1px solid var(--primary-color);
          border-radius: 6px;
          background: transparent;
          color: var(--primary-color);
        }
        button.primary { background: var(--primary-color); color: var(--text-primary-color, #fff); }
        button:disabled { opacity: .5; cursor: default; }
        input, select {
          padding: 7px;
          border-radius: 6px;
          border: 1px solid var(--divider-color);
          background: var(--TextField-input-background-color, inherit);
          color: inherit;
        }
        input { min-width: 180px; }
        .suggestions {
          list-style: none;
          margin: 0;
          padding: 4px 0;
          border: 1px solid var(--divider-color);
          border-radius: 6px;
          background: var(--card-background-color, #fff);
          max-height: 240px;
          overflow-y: auto;
        }
        .suggestions button {
          display: block;
          width: 100%;
          padding: 7px 10px;
          border: 0;
          border-radius: 0;
          text-align: left;
          background: transparent;
          color: inherit;
        }
        .suggestions button:hover { background: var(--secondary-background-color); }
        table { width: 100%; border-collapse: collapse; margin-top: 8px; }
        th, td { text-align: left; padding: 5px 6px; border-bottom: 1px solid var(--divider-color); vertical-align: middle; }
        .thumb-wrap { position: relative; display: inline-flex; width: 44px; height: 44px; }
        .thumb, .thumb-empty {
          width: 44px; height: 44px; border-radius: 8px; object-fit: cover;
          background: var(--secondary-background-color);
          display: inline-block;
        }
        .thumb-preview {
          display: none; position: absolute; left: 52px; top: -40px; width: 240px; height: 240px;
          object-fit: cover; border-radius: 10px; z-index: 20;
          box-shadow: 0 8px 24px rgba(0,0,0,.35); border: 1px solid var(--divider-color);
          background: var(--card-background-color, #fff);
        }
        .thumb-wrap:hover .thumb-preview { display: block; }
        .detail img { max-width: 100%; max-height: 260px; border-radius: 8px; }
        .warning {
          margin: 8px 0;
          padding: 8px;
          border-radius: 6px;
          background: var(--error-color, #db4437);
          color: #fff;
        }
        .error { color: var(--error-color); }
        .refresh-progress { margin: 10px 0; font-size: .9rem; }
        .progress-track {
          height: 8px;
          margin-top: 5px;
          border-radius: 4px;
          background: var(--divider-color);
          overflow: hidden;
        }
        .progress-fill {
          height: 100%;
          background: var(--primary-color);
          transition: width .2s ease;
        }
        .progress-track.indeterminate .progress-fill {
          width: 35% !important;
          animation: progress-slide 1.2s linear infinite;
        }
        @keyframes progress-slide {
          from { margin-left: -35%; }
          to { margin-left: 100%; }
        }
      </style>
      <ha-card class="card">
        <h2>${escapeHtml(name)}</h2>
        ${
          warning
            ? `<div class="warning">Translation: ${escapeHtml(warning)}</div>`
            : ""
        }
        ${
          this._message
            ? `<p class="error">${escapeHtml(this._message)}</p>`
            : ""
        }
        ${refreshProgress}
        ${
          cooker
            ? `<div class="grid ${showTimer ? "status" : "single"}">
                <div class="metric"><span>Current action</span><strong>${escapeHtml(
                  this.state("current_action") || this.state("status")
                )}</strong></div>
                ${
                  showTimer
                    ? `<div class="metric"><span>Timer remaining</span><strong data-timer-remaining>${escapeHtml(
                        this._timerDisplay()
                      )}</strong></div>`
                    : ""
                }
              </div>`
            : ""
        }
        ${
          modeEntity
            ? `<div class="mode-row">
                <ha-select
                  id="mode-select"
                  label="Cook mode"
                  ${!isIdle ? "disabled" : ""}
                  fixedMenuPosition
                  naturalMenuWidth
                >
                  ${modes
                    .map(
                      (m) =>
                        `<mwc-list-item value="${escapeHtml(m)}" ${
                          m === currentMode ? "selected activated" : ""
                        }>${escapeHtml(m)}</mwc-list-item>`
                    )
                    .join("")}
                </ha-select>
              </div>`
            : ""
        }
        <div class="actions">
          ${
            isIdle
              ? `<button class="primary" data-action="start-mode" ${
                  this._busy ? "disabled" : ""
                }>Start cooking</button>`
              : `<button class="primary" data-action="stop" ${
                  this._busy ? "disabled" : ""
                }>Stop cooking</button>`
          }
          <button data-action="refresh" ${
            this._busy || refreshInfo ? "disabled" : ""
          }>Refresh recipes</button>
        </div>
        <h3>Recipes</h3>
        <div class="actions">
          <input data-query placeholder="Search recipes… (中文亦可)" value="${escapeHtml(
            this._query
          )}" />
          <button class="primary" data-action="search" ${
            this._busy ? "disabled" : ""
          }>Search</button>
          <button data-action="favorites" ${
            this._busy ? "disabled" : ""
          }>Favorites (${this._favorites.length})</button>
        </div>
        <ul class="suggestions" data-suggestions hidden></ul>
        ${results}
        ${favorites}
        ${detail}
      </ha-card>
    `;

    this.renderSuggestions();
    const queryInput = this.shadowRoot.querySelector("[data-query]");
    queryInput?.addEventListener("focus", () => {
      this._queryFocused = true;
    });
    queryInput?.addEventListener("blur", () => {
      this._queryFocused = false;
      // Defer catch-up render so button/suggestion clicks complete first.
      setTimeout(() => {
        if (!this._queryFocused && this._stateSig !== this._renderedSig) {
          this.render();
        }
      }, 0);
    });
    queryInput?.addEventListener("input", (e) => {
      this._query = e.target.value;
      clearTimeout(this._suggestTimer);
      this._suggestTimer = setTimeout(() => this.autocomplete(), 120);
    });
    const modeSelect = this.shadowRoot.querySelector("#mode-select");
    if (modeSelect) {
      const id = this.entity("cook_mode") || this.entity("profile");
      const current = id ? this._hass?.states?.[id]?.state : null;
      const syncValue = () => {
        if (currentMode) modeSelect.value = currentMode;
      };
      syncValue();
      modeSelect.updateComplete?.then(syncValue);
      setTimeout(syncValue, 0);
      const items = modeSelect.querySelectorAll("mwc-list-item");
      items.forEach((item) => {
        item.addEventListener("click", (e) => {
          e.stopPropagation();
          const option = item.value || item.getAttribute("value");
          if (!id || !option || option === current) return;
          modeSelect.value = option;
          const selectedItem = modeSelect.querySelector("mwc-list-item[selected], mwc-list-item[activated]");
          selectedItem?.removeAttribute("selected");
          selectedItem?.removeAttribute("activated");
          item.setAttribute("selected", "");
          item.setAttribute("activated", "");
          this._hass
            .callService("select", "select_option", {
              entity_id: id,
              option,
            })
            .catch((err) => {
              this._message = err?.message || String(err);
              this.render();
            });
        });
      });
      modeSelect.addEventListener("closed", (e) => e.stopPropagation());
    }
    this.shadowRoot.querySelectorAll("[data-open]").forEach((btn) => {
      btn.addEventListener("click", () => this.open(btn.dataset.open));
    });
    this.shadowRoot.querySelectorAll("[data-remove-fav]").forEach((btn) => {
      btn.addEventListener("click", () => this.removeFavorite(btn.dataset.removeFav));
    });
    this.shadowRoot.querySelectorAll("[data-action]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const action = btn.dataset.action;
        if (action === "search") return this.search();
        if (action === "favorites") return this.showFavorites();
        if (action === "start-mode") return this.startMode();
        if (action === "stop") return this.stop();
        if (action === "refresh") return this.refresh();
        if (action === "start") return this.start();
        if (action === "favorite") return this.toggleFavorite();
        if (action === "translate") return this.translateRecipe();
        if (action === "detail-language") return this.toggleRecipeLanguage();
      });
    });
    if (restoreQueryFocus !== null) {
      const input = this.shadowRoot.querySelector("[data-query]");
      if (input) {
        input.focus();
        input.setSelectionRange(restoreQueryFocus, restoreQueryFocus);
      }
    }
    this._syncTimerTicker();
  }
}

if (!customElements.get(TAG)) {
  customElements.define(TAG, XiaomiCookerCard);
}

window.customCards = window.customCards || [];
if (!window.customCards.some((card) => card.type === TAG)) {
  window.customCards.push({
    type: TAG,
    name: "Xiaomi Rice Cooker",
    description:
      "Local miIO control and runnable Joyami recipes for Xiaomi / Chunmi rice cookers.",
    preview: false,
  });
}
