(function () {
  "use strict";

  const NPOINT_URL = "https://api.npoint.io/a9fc9280bf5d74201ed4";
  const CACHE_KEY = "mbc_notas_publicas_cache_v2";
  const MAX_HISTORIAL = 20;
  const FETCH_TIMEOUT_MS = 5000;

  let estadoCombinado = {};
  let cargaEnCurso = null;
  let panelApuntesAbierto = false;
  let ultimaClaveApuntes = null;
  let guardandoEnCurso = false;
  const clavesAbiertas = new Set();

  function escaparHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function sanearHtmlBasico(html) {
    if (!html) return "";
    try {
      const parser = new DOMParser();
      const doc = parser.parseFromString(String(html), "text/html");

      doc
        .querySelectorAll("script, iframe, object, embed, link, meta, style, base, form")
        .forEach((el) => el.remove());

      doc.querySelectorAll("*").forEach((el) => {
        for (const attr of [...el.attributes]) {
          const nombre = attr.name.toLowerCase();
          const valor = attr.value.trim().toLowerCase();
          if (nombre.startsWith("on")) {
            el.removeAttribute(attr.name);
          } else if (
            (nombre === "href" || nombre === "src" || nombre === "xlink:href") &&
            valor.startsWith("javascript:")
          ) {
            el.removeAttribute(attr.name);
          }
        }
      });

      return doc.body.innerHTML;
    } catch {
      return escaparHtml(html).replace(/\n/g, "<br>");
    }
  }

  function renderMarkdownSeguro(mdTexto) {
    const raw = String(mdTexto ?? "");
    if (!raw.trim()) return "";

    if (typeof marked !== "undefined" && typeof marked.parse === "function") {
      try {
        const htmlRenderizado = marked.parse(raw);
        return sanearHtmlBasico(htmlRenderizado);
      } catch {
        // Fallback seguro si marked lanza error
      }
    }

    return escaparHtml(raw).replace(/\n/g, "<br>");
  }

  function parsearTimestamp(iso) {
    if (!iso || typeof iso !== "string") return 0;
    const ms = Date.parse(iso);
    return Number.isNaN(ms) ? 0 : ms;
  }

  function formatearFechaHumana(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    return d.toLocaleString("es-ES", {
      day: "2-digit",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  }

  function limpiarItem(item) {
    if (!item || typeof item !== "object") return null;
    if (typeof item.fecha !== "string" || typeof item.contenido !== "string") return null;
    return { fecha: item.fecha, contenido: item.contenido };
  }

  function combinarEntrada(a, b) {
    const items = [];
    for (const src of [a, b]) {
      if (!src || typeof src !== "object") continue;
      const actualLimpiado = limpiarItem(src);
      if (actualLimpiado) items.push(actualLimpiado);

      if (Array.isArray(src.historial)) {
        for (const h of src.historial) {
          const histLimpiado = limpiarItem(h);
          if (histLimpiado) items.push(histLimpiado);
        }
      }
    }

    if (!items.length) return null;

    const vistos = new Set();
    const unicos = [];
    for (const it of items) {
      const k = `${it.fecha}||${it.contenido}`;
      if (!vistos.has(k)) {
        vistos.add(k);
        unicos.push(it);
      }
    }

    unicos.sort((x, y) => {
      const diff = parsearTimestamp(x.fecha) - parsearTimestamp(y.fecha);
      if (diff !== 0) return diff;
      return String(x.fecha).localeCompare(String(y.fecha));
    });

    const actual = unicos[unicos.length - 1];
    const historial = unicos.slice(0, -1).slice(-MAX_HISTORIAL);

    return {
      fecha: actual.fecha,
      contenido: actual.contenido,
      historial,
    };
  }

  function combinarMapas(mapaA, mapaB) {
    const out = {};
    const claves = new Set([
      ...(mapaA && typeof mapaA === "object" ? Object.keys(mapaA) : []),
      ...(mapaB && typeof mapaB === "object" ? Object.keys(mapaB) : []),
    ]);

    for (const clave of claves) {
      const comb = combinarEntrada(mapaA?.[clave], mapaB?.[clave]);
      if (comb) out[clave] = comb;
    }
    return out;
  }

  function firmaEntrada(entrada) {
    if (!entrada) return "vacio";
    const f = entrada.fecha || "";
    const c = entrada.contenido || "";
    const hLen = Array.isArray(entrada.historial) ? entrada.historial.length : 0;
    return `${f}|${c.length}|${hLen}`;
  }

  function leerCacheLocal() {
    try {
      const raw = localStorage.getItem(CACHE_KEY);
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }

  function guardarCacheLocal(data) {
    try {
      localStorage.setItem(CACHE_KEY, JSON.stringify(data));
    } catch {
      // Silencioso si no hay espacio o está bloqueado
    }
  }

  async function fetchConTimeout(url, options = {}) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
    try {
      return await fetch(url, { ...options, signal: ctrl.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  async function cargarDatos(forzarRed = false) {
    if (!forzarRed && Object.keys(estadoCombinado).length > 0) return estadoCombinado;
    if (!forzarRed && cargaEnCurso) return cargaEnCurso;

    const tarea = (async () => {
      const archivadas =
        window.NOTAS_ARCHIVADAS && typeof window.NOTAS_ARCHIVADAS === "object"
          ? window.NOTAS_ARCHIVADAS
          : {};
      const cacheLocal = leerCacheLocal();
      let base = combinarMapas(archivadas, cacheLocal);

      try {
        const res = await fetchConTimeout(NPOINT_URL, { cache: "no-store" });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const binJson = await res.json();
        if (binJson && typeof binJson === "object" && !Array.isArray(binJson)) {
          base = combinarMapas(base, binJson);
          guardarCacheLocal(base);
        }
      } catch {
        // Continúa con notas archivadas + caché local
      }

      estadoCombinado = base;
      return estadoCombinado;
    })();

    if (!forzarRed) cargaEnCurso = tarea;
    try {
      return await tarea;
    } finally {
      if (cargaEnCurso === tarea) cargaEnCurso = null;
    }
  }

  async function guardarNotaEnClave(clave, nuevoContenido) {
    let binActual = {};
    try {
      const resActual = await fetchConTimeout(NPOINT_URL, { cache: "no-store" });
      if (resActual.ok) {
        const j = await resActual.json();
        if (j && typeof j === "object" && !Array.isArray(j)) binActual = j;
      }
    } catch {
      // Continuar con lo que haya en memoria/caché
    }

    const entradaPrevia = combinarEntrada(estadoCombinado[clave], binActual[clave]);
    const ahoraIso = new Date().toISOString();
    const textoLimpio = String(nuevoContenido ?? "");

    const historialPrevio = Array.isArray(entradaPrevia?.historial)
      ? [...entradaPrevia.historial]
      : [];

    if (
      entradaPrevia &&
      typeof entradaPrevia.contenido === "string" &&
      entradaPrevia.contenido !== textoLimpio
    ) {
      historialPrevio.push({
        fecha: entradaPrevia.fecha || ahoraIso,
        contenido: entradaPrevia.contenido,
      });
    }

    const entradaActualizada = combinarEntrada(
      {
        fecha: ahoraIso,
        contenido: textoLimpio,
        historial: historialPrevio.slice(-MAX_HISTORIAL),
      },
      null
    );

    binActual[clave] = entradaActualizada;

    const resPost = await fetchConTimeout(NPOINT_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(binActual),
    });
    if (!resPost.ok) throw new Error(`Error al guardar (${resPost.status})`);

    estadoCombinado = combinarMapas(estadoCombinado, { [clave]: entradaActualizada });
    guardarCacheLocal(estadoCombinado);
    return entradaActualizada;
  }

  function tieneContenidoUtil(entrada) {
    return Boolean(
      entrada && typeof entrada.contenido === "string" && entrada.contenido.trim().length > 0
    );
  }

  function construirHtmlPanelDesplegado(clave, entrada, empezarEditando = false, historialAbierto = false) {
    const tieneNota = tieneContenidoUtil(entrada);
    const fechaTxt = entrada?.fecha ? formatearFechaHumana(entrada.fecha) : "";
    const historial = Array.isArray(entrada?.historial)
      ? [...entrada.historial].reverse()
      : [];

    const safeSlug = String(clave || "nota").replace(/[^a-zA-Z0-9_-]/g, "_");
    const taId = `mbc-np-ta-${safeSlug}`;
    const firma = firmaEntrada(entrada);

    const historialHtml =
      historial.length > 0
        ? `<details class="mbc-np-hist" data-nosnippet${historialAbierto ? " open" : ""}>
             <summary>🕒 Historial (${historial.length})</summary>
             <div class="mbc-np-hist-list">
               ${historial
                 .map(
                   (h) => `
                   <div class="mbc-np-hist-item">
                     <div class="mbc-np-hist-date">${escaparHtml(formatearFechaHumana(h.fecha))}</div>
                     <div class="mbc-np-hist-body">${renderMarkdownSeguro(h.contenido)}</div>
                   </div>`
                 )
                 .join("")}
             </div>
           </details>`
        : "";

    const mostrarEditor = empezarEditando || !tieneNota;

    return `
      <div class="mbc-np-drawer" data-np-clave="${escaparHtml(clave)}" data-np-firma="${escaparHtml(firma)}" data-nosnippet>
        <div class="mbc-np-top">
          <div class="mbc-np-title-wrap">
            <span class="mbc-np-pill-tag">Notas públicas</span>
            <span class="mbc-np-meta">${fechaTxt ? `Act. ${escaparHtml(fechaTxt)}` : "Nueva nota"}</span>
          </div>
          <div class="mbc-np-top-actions">
            <button type="button" class="mbc-np-icon-btn mbc-np-refresh" title="Actualizar" aria-label="Actualizar notas">🔄</button>
            <button type="button" class="mbc-np-icon-btn mbc-np-collapse" title="Ocultar" aria-label="Ocultar notas">✖</button>
          </div>
        </div>

        <div class="mbc-np-view" style="${mostrarEditor ? "display:none;" : "display:block;"}">
          <div class="mbc-np-rendered">${renderMarkdownSeguro(entrada?.contenido || "")}</div>
          <div class="mbc-np-footer-bar">
            <button type="button" class="mbc-np-btn mbc-np-edit">✏️ Editar</button>
          </div>
        </div>

        <div class="mbc-np-editor" style="${mostrarEditor ? "display:block;" : "display:none;"}">
          <textarea
            id="${escaparHtml(taId)}"
            name="${escaparHtml(taId)}"
            aria-label="Escribir nota pública en Markdown"
            class="mbc-np-textarea"
            rows="5"
            placeholder="Escribe en Markdown..."
          >${escaparHtml(entrada?.contenido || "")}</textarea>
          <div class="mbc-np-actions">
            <button type="button" class="mbc-np-btn primary mbc-np-save">Guardar</button>
            <button type="button" class="mbc-np-btn mbc-np-cancel">Cancelar</button>
            <span class="mbc-np-status" aria-live="polite"></span>
          </div>
        </div>

        ${historialHtml}
      </div>
    `;
  }

  function enlazarEventosDrawer(drawerEl, clave, onActualizado, onCerrar, onRefrescar) {
    const viewEl = drawerEl.querySelector(".mbc-np-view");
    const editorEl = drawerEl.querySelector(".mbc-np-editor");
    const textareaEl = drawerEl.querySelector(".mbc-np-textarea");
    const editBtn = drawerEl.querySelector(".mbc-np-edit");
    const saveBtn = drawerEl.querySelector(".mbc-np-save");
    const cancelBtn = drawerEl.querySelector(".mbc-np-cancel");
    const collapseBtn = drawerEl.querySelector(".mbc-np-collapse");
    const refreshBtn = drawerEl.querySelector(".mbc-np-refresh");
    const statusBar = drawerEl.querySelector(".mbc-np-status");

    if (editBtn && viewEl && editorEl && textareaEl) {
      editBtn.addEventListener("click", () => {
        viewEl.style.display = "none";
        editorEl.style.display = "block";
        textareaEl.focus();
      });
    }

    if (cancelBtn && editorEl && viewEl && textareaEl) {
      cancelBtn.addEventListener("click", () => {
        if (tieneContenidoUtil(estadoCombinado[clave])) {
          textareaEl.value = estadoCombinado[clave]?.contenido || "";
          editorEl.style.display = "none";
          viewEl.style.display = "block";
          if (statusBar) statusBar.textContent = "";
        } else if (typeof onCerrar === "function") {
          onCerrar();
        }
      });
    }

    if (collapseBtn && typeof onCerrar === "function") {
      collapseBtn.addEventListener("click", onCerrar);
    }

    if (saveBtn && textareaEl) {
      saveBtn.addEventListener("click", async () => {
        if (guardandoEnCurso) return;
        guardandoEnCurso = true;
        saveBtn.disabled = true;
        if (cancelBtn) cancelBtn.disabled = true;
        if (statusBar) statusBar.textContent = "Guardando...";
        try {
          const nuevaEntrada = await guardarNotaEnClave(clave, textareaEl.value);
          if (typeof onActualizado === "function") {
            onActualizado(nuevaEntrada);
          }
        } catch {
          if (statusBar) statusBar.textContent = "Error al guardar.";
          saveBtn.disabled = false;
          if (cancelBtn) cancelBtn.disabled = false;
        } finally {
          guardandoEnCurso = false;
        }
      });
    }

    if (refreshBtn && typeof onRefrescar === "function") {
      refreshBtn.addEventListener("click", async () => {
        refreshBtn.disabled = true;
        try {
          await cargarDatos(true);
          await onRefrescar(true);
        } finally {
          refreshBtn.disabled = false;
        }
      });
    }
  }

  function estaEditandoActivo(drawerEl) {
    if (!drawerEl) return false;
    const editorEl = drawerEl.querySelector(".mbc-np-editor");
    if (!editorEl || editorEl.style.display === "none") return false;
    const active = document.activeElement;
    return Boolean(active && drawerEl.contains(active));
  }

  function inyectarEstilos() {
    if (document.getElementById("mbc-notas-publicas-css")) return;
    const style = document.createElement("style");
    style.id = "mbc-notas-publicas-css";
    style.textContent = `
      .mbc-np-trigger-btn {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        font-size: 11.5px;
        font-weight: 600;
        padding: 3px 9px;
        border-radius: 999px;
        border: 1px solid var(--border, #cbd5e1);
        background: var(--surface, #fff);
        color: var(--text, #334155);
        cursor: pointer;
        transition: border-color 0.15s ease, color 0.15s ease, background 0.15s ease;
      }
      .mbc-np-trigger-btn:hover {
        border-color: var(--accent, #0d6efd);
        color: var(--accent, #0d6efd);
      }
      .mbc-np-trigger-btn.has-notes {
        background: color-mix(in srgb, var(--accent, #0d6efd) 12%, transparent);
        border-color: color-mix(in srgb, var(--accent, #0d6efd) 45%, transparent);
        color: var(--accent, #0d6efd);
      }
      .mbc-np-trigger-btn.open {
        background: var(--accent, #0d6efd);
        border-color: var(--accent, #0d6efd);
        color: #fff;
      }

      .mbc-np-drawer {
        margin-top: 12px;
        padding: 13px 15px;
        border: 1px solid var(--border, #e2e8f0);
        border-radius: 10px;
        background: color-mix(in srgb, var(--surface, #ffffff) 93%, var(--accent, #0d6efd) 7%);
        color: var(--text, #1e293b);
        font-size: 13.5px;
      }
      .mbc-np-top {
        display: flex;
        justify-content: space-between;
        align-items: center;
        gap: 8px;
        margin-bottom: 8px;
      }
      .mbc-np-title-wrap {
        display: flex;
        align-items: center;
        gap: 8px;
        flex-wrap: wrap;
      }
      .mbc-np-pill-tag {
        font-size: 10.5px;
        font-weight: 700;
        letter-spacing: 0.3px;
        text-transform: uppercase;
        padding: 2px 8px;
        border-radius: 999px;
        background: color-mix(in srgb, var(--accent, #0d6efd) 14%, transparent);
        color: var(--accent, #0d6efd);
      }
      .mbc-np-meta {
        font-size: 11.5px;
        opacity: 0.72;
      }
      .mbc-np-top-actions {
        display: inline-flex;
        align-items: center;
        gap: 2px;
      }
      .mbc-np-icon-btn {
        background: transparent;
        border: none;
        border-radius: 5px;
        padding: 3px 6px;
        cursor: pointer;
        font-size: 12px;
        opacity: 0.75;
      }
      .mbc-np-icon-btn:hover {
        opacity: 1;
        background: rgba(128, 128, 128, 0.14);
      }
      .mbc-np-rendered p, .mbc-np-rendered li {
        font-size: 13.5px;
        line-height: 1.55;
        margin-bottom: 0.5em;
        text-align: left;
      }
      .mbc-np-textarea {
        width: 100%;
        padding: 8px 10px;
        border: 1px solid var(--border, #cbd5e1);
        border-radius: 7px;
        background: var(--surface, #fff);
        color: var(--text, #1e293b);
        font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
        font-size: 12.5px;
        line-height: 1.45;
        resize: vertical;
        outline: none;
      }
      .mbc-np-textarea:focus {
        border-color: var(--accent, #0d6efd);
      }
      .mbc-np-actions, .mbc-np-footer-bar {
        display: flex;
        align-items: center;
        gap: 8px;
        margin-top: 8px;
      }
      .mbc-np-btn {
        padding: 4px 10px;
        font-size: 12px;
        font-weight: 500;
        border: 1px solid var(--border, #cbd5e1);
        border-radius: 6px;
        background: var(--surface, #fff);
        color: var(--text, #1e293b);
        cursor: pointer;
      }
      .mbc-np-btn:hover {
        border-color: var(--accent, #0d6efd);
      }
      .mbc-np-btn.primary {
        background: var(--accent, #0d6efd);
        border-color: var(--accent, #0d6efd);
        color: #fff;
        font-weight: 600;
      }
      .mbc-np-status {
        font-size: 11.5px;
        opacity: 0.78;
      }
      .mbc-np-hist {
        margin-top: 10px;
        border-top: 1px solid var(--border, #e2e8f0);
        padding-top: 8px;
      }
      .mbc-np-hist summary {
        cursor: pointer;
        font-size: 12px;
        font-weight: 600;
        opacity: 0.85;
      }
      .mbc-np-hist-list {
        margin-top: 8px;
        display: flex;
        flex-direction: column;
        gap: 8px;
      }
      .mbc-np-hist-item {
        padding: 8px 10px;
        border-radius: 7px;
        background: var(--surface, #fff);
        border: 1px solid var(--border, #e2e8f0);
      }
      .mbc-np-hist-date {
        font-size: 11px;
        font-weight: 600;
        opacity: 0.65;
        margin-bottom: 4px;
      }
      .mbc-np-hist-body p {
        font-size: 12.5px;
        margin-bottom: 0.35em;
      }

      /* Dock flotante en apuntes.html */
      #mbc-np-dock-apuntes {
        position: fixed;
        bottom: 42px;
        right: 16px;
        z-index: 185;
        max-width: min(390px, calc(100vw - 24px));
      }
      .mbc-np-dock-pill {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        padding: 6px 12px;
        border-radius: 999px;
        border: 1px solid var(--border, #cbd5e1);
        background: var(--surface, #fff);
        color: var(--text, #1e293b);
        font-size: 12px;
        font-weight: 600;
        cursor: pointer;
        box-shadow: 0 6px 18px rgba(15, 23, 42, 0.14);
      }
      .mbc-np-dock-pill.has-notes {
        border-color: color-mix(in srgb, var(--accent, #0d6efd) 50%, transparent);
        color: var(--accent, #0d6efd);
      }
      .mbc-np-dock-panel {
        display: none;
        margin-bottom: 8px;
        background: var(--surface, #fff);
        border: 1px solid var(--border, #e2e8f0);
        border-radius: 10px;
        box-shadow: 0 10px 28px rgba(15, 23, 42, 0.18);
        max-height: 56vh;
        overflow-y: auto;
      }
      .mbc-np-dock-panel.open {
        display: block;
      }
      .mbc-np-dock-panel .mbc-np-drawer {
        margin-top: 0;
        border: none;
        background: transparent;
      }

      @media print {
        #mbc-np-dock-apuntes, .mbc-np-trigger-btn, .mbc-np-drawer {
          display: none !important;
        }
      }
    `;
    document.head.appendChild(style);
  }

  function obtenerClaveApuntesActual() {
    const params = new URLSearchParams(window.location.search);
    const asig = params.get("asig") || document.getElementById("select-asignatura")?.value;
    const tema = params.get("tema") || document.getElementById("select-tema")?.value;
    if (!asig || !tema) return null;
    return `apuntes.html?asig=${encodeURIComponent(asig)}&tema=${encodeURIComponent(tema)}`;
  }

  async function initApuntes() {
    const docContent = document.getElementById("doc-content");
    if (!docContent) return;

    await cargarDatos(false);

    const dock = document.createElement("div");
    dock.id = "mbc-np-dock-apuntes";
    dock.setAttribute("data-nosnippet", "");
    dock.innerHTML = `
      <div class="mbc-np-dock-panel" aria-hidden="true"></div>
      <button type="button" class="mbc-np-dock-pill">➕ Nota</button>
    `;
    document.body.appendChild(dock);

    const panelEl = dock.querySelector(".mbc-np-dock-panel");
    const pillBtn = dock.querySelector(".mbc-np-dock-pill");

    function sincronizarEstadoApuntes(forzarRender = false) {
      const clave = obtenerClaveApuntesActual();
      if (clave !== ultimaClaveApuntes) {
        panelApuntesAbierto = false;
        ultimaClaveApuntes = clave;
      }

      const entrada = clave ? estadoCombinado?.[clave] : null;
      const hayNota = tieneContenidoUtil(entrada);
      const histCount = Array.isArray(entrada?.historial) ? entrada.historial.length : 0;

      if (!clave) {
        pillBtn.textContent = "📝 Notas";
        pillBtn.classList.remove("has-notes");
        panelEl.classList.remove("open");
        panelEl.setAttribute("aria-hidden", "true");
        panelApuntesAbierto = false;
        panelEl.innerHTML = "";
        return;
      }

      if (hayNota) {
        pillBtn.textContent = histCount > 0 ? `📝 Ver notas (${histCount + 1})` : "📝 Ver notas";
        pillBtn.classList.add("has-notes");
      } else {
        pillBtn.textContent = "➕ Añadir nota";
        pillBtn.classList.remove("has-notes");
      }

      if (panelApuntesAbierto) {
        const drawerActual = panelEl.querySelector(".mbc-np-drawer");
        const firma = firmaEntrada(entrada);
        const mismaClave = drawerActual && drawerActual.getAttribute("data-np-clave") === clave;
        const mismaFirma = drawerActual && drawerActual.getAttribute("data-np-firma") === firma;

        if (!forzarRender && mismaClave && (estaEditandoActivo(drawerActual) || mismaFirma)) {
          return;
        }

        const histAbierto = Boolean(drawerActual?.querySelector("details.mbc-np-hist")?.open);
        panelEl.classList.add("open");
        panelEl.setAttribute("aria-hidden", "false");
        panelEl.innerHTML = construirHtmlPanelDesplegado(clave, entrada, !hayNota, histAbierto);
        const drawer = panelEl.querySelector(".mbc-np-drawer");
        if (drawer) {
          enlazarEventosDrawer(
            drawer,
            clave,
            (nuevaEntrada) => {
              estadoCombinado[clave] = nuevaEntrada;
              sincronizarEstadoApuntes(true);
            },
            () => {
              panelApuntesAbierto = false;
              panelEl.classList.remove("open");
              panelEl.setAttribute("aria-hidden", "true");
              panelEl.innerHTML = "";
            },
            () => sincronizarEstadoApuntes(true)
          );
        }
      } else {
        panelEl.classList.remove("open");
        panelEl.setAttribute("aria-hidden", "true");
        if (panelEl.innerHTML) panelEl.innerHTML = "";
      }
    }

    pillBtn.addEventListener("click", () => {
      if (!obtenerClaveApuntesActual()) return;
      panelApuntesAbierto = !panelApuntesAbierto;
      sincronizarEstadoApuntes(true);
    });

    const selTema = document.getElementById("select-tema");
    const selAsig = document.getElementById("select-asignatura");
    for (const sel of [selTema, selAsig]) {
      if (sel) {
        sel.addEventListener("change", () => {
          panelApuntesAbierto = false;
          requestAnimationFrame(() => sincronizarEstadoApuntes(false));
        });
      }
    }

    let timerDoc = null;
    const obsDoc = new MutationObserver(() => {
      if (timerDoc) clearTimeout(timerDoc);
      timerDoc = setTimeout(() => sincronizarEstadoApuntes(false), 150);
    });
    obsDoc.observe(docContent, { childList: true, subtree: true });

    sincronizarEstadoApuntes(false);
  }

  function initLeyes() {
    const docShell = document.getElementById("doc-shell");
    if (!docShell) return;

    let timerDebounce = null;
    let observer = null;

    async function sincronizarTarjetasArticulos(forzarRender = false) {
      const cards = docShell.querySelectorAll(".art-card[id^='card-']");
      if (cards.length === 0) return;

      const params = new URLSearchParams(window.location.search);
      const leyId = params.get("ley") || document.getElementById("select-ley")?.value;
      if (!leyId) return;

      await cargarDatos(false);

      if (observer) observer.disconnect();
      try {
        for (const card of cards) {
          const artId = card.id.replace(/^card-/, "");
          if (!artId) continue;

          const clave = `leyes.html?ley=${encodeURIComponent(leyId)}&art=${encodeURIComponent(artId)}`;
          const entrada = estadoCombinado?.[clave] || null;
          const hayNota = tieneContenidoUtil(entrada);
          const estaAbierto = clavesAbiertas.has(clave);

          const toolbar = card.querySelector(".art-card-toolbar");
          let triggerBtn = toolbar ? toolbar.querySelector(".mbc-np-trigger-btn") : null;

          const textoBtn = hayNota ? "📝 Ver notas" : "➕ Nota";
          if (!triggerBtn && toolbar) {
            triggerBtn = document.createElement("button");
            triggerBtn.type = "button";
            triggerBtn.className = "mbc-np-trigger-btn";
            triggerBtn.setAttribute("data-nosnippet", "");
            const copyBtn = toolbar.querySelector(".btn-copy-art");
            if (copyBtn) toolbar.insertBefore(triggerBtn, copyBtn);
            else toolbar.appendChild(triggerBtn);
          }

          if (triggerBtn) {
            if (triggerBtn.textContent !== textoBtn) triggerBtn.textContent = textoBtn;
            triggerBtn.classList.toggle("has-notes", hayNota);
            triggerBtn.classList.toggle("open", estaAbierto);
            triggerBtn.onclick = () => {
              if (clavesAbiertas.has(clave)) clavesAbiertas.delete(clave);
              else clavesAbiertas.add(clave);
              sincronizarTarjetasArticulos(false);
            };
          }

          const existenteDrawer = card.querySelector(".mbc-np-drawer");
          if (estaAbierto) {
            const firma = firmaEntrada(entrada);
            const mismaClave =
              existenteDrawer && existenteDrawer.getAttribute("data-np-clave") === clave;
            const mismaFirma =
              existenteDrawer && existenteDrawer.getAttribute("data-np-firma") === firma;

            if (!forzarRender && mismaClave && (estaEditandoActivo(existenteDrawer) || mismaFirma)) {
              continue;
            }

            const histAbierto = Boolean(existenteDrawer?.querySelector("details.mbc-np-hist")?.open);
            const temp = document.createElement("div");
            temp.innerHTML = construirHtmlPanelDesplegado(clave, entrada, !hayNota, histAbierto);
            const nuevoDrawer = temp.firstElementChild;

            if (existenteDrawer) existenteDrawer.replaceWith(nuevoDrawer);
            else card.appendChild(nuevoDrawer);

            enlazarEventosDrawer(
              nuevoDrawer,
              clave,
              (nuevaEntrada) => {
                estadoCombinado[clave] = nuevaEntrada;
                sincronizarTarjetasArticulos(true);
              },
              () => {
                clavesAbiertas.delete(clave);
                sincronizarTarjetasArticulos(false);
              },
              () => sincronizarTarjetasArticulos(true)
            );
          } else if (existenteDrawer) {
            existenteDrawer.remove();
          }
        }
      } finally {
        if (observer) observer.observe(docShell, { childList: true, subtree: true });
      }
    }

    observer = new MutationObserver(() => {
      if (timerDebounce) clearTimeout(timerDebounce);
      timerDebounce = setTimeout(() => sincronizarTarjetasArticulos(false), 180);
    });

    observer.observe(docShell, { childList: true, subtree: true });
    sincronizarTarjetasArticulos(false);
  }

  function arrancar() {
    try {
      inyectarEstilos();
      const ruta = window.location.pathname.toLowerCase();
      if (ruta.endsWith("leyes.html") || document.getElementById("select-ley")) {
        initLeyes();
      } else if (ruta.endsWith("apuntes.html") || document.getElementById("select-tema")) {
        initApuntes();
      }
    } catch {
      // Muere en silencio sin afectar a la página principal
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", arrancar);
  } else {
    arrancar();
  }
})();
