(function () {
  "use strict";

  const NPOINT_URL = "https://api.npoint.io/5ba2e564baff1104efab";
  const CACHE_KEY = "mbc_notas_publicas_cache_v2";
  const MAX_HISTORIAL = 20;
  const FETCH_TIMEOUT_MS = 5000;

  let estadoCombinado = {};
  let cargaEnCurso = null;
  let panelApuntesMin = true;

  function escaparHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function renderMarkdownSeguro(mdTexto) {
    const limpio = escaparHtml(mdTexto || "");
    if (!limpio.trim()) return "";
    if (typeof marked !== "undefined" && typeof marked.parse === "function") {
      try {
        return marked.parse(limpio);
      } catch {
        // Fallback seguro
      }
    }
    return limpio.replace(/\n/g, "<br>");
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

  function combinarEntrada(a, b) {
    const items = [];
    for (const src of [a, b]) {
      if (!src || typeof src !== "object") continue;
      if (typeof src.fecha === "string" && typeof src.contenido === "string") {
        items.push({ fecha: src.fecha, contenido: src.contenido });
      }
      if (Array.isArray(src.historial)) {
        for (const h of src.historial) {
          if (h && typeof h.fecha === "string" && typeof h.contenido === "string") {
            items.push({ fecha: h.fecha, contenido: h.contenido });
          }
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
      // Silencioso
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
        // Si el bin no responde o está caído, seguimos con notas.js + caché local
      }

      estadoCombinado = base;
      cargaEnCurso = null;
      return estadoCombinado;
    })();

    if (!forzarRed) cargaEnCurso = tarea;
    return tarea;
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
      // Continuar con lo que haya en memoria/archivo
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

  function construirHtmlBloqueNota(clave, entrada, esCompacto = false) {
    const tieneNota =
      entrada && typeof entrada.contenido === "string" && entrada.contenido.trim().length > 0;
    const fechaTxt = entrada?.fecha ? formatearFechaHumana(entrada.fecha) : "";
    const historial = Array.isArray(entrada?.historial)
      ? [...entrada.historial].reverse()
      : [];

    const cuerpoNotaHtml = tieneNota
      ? `<div class="mbc-np-rendered">${renderMarkdownSeguro(entrada.contenido)}</div>`
      : `<div class="mbc-np-empty">Sin notas públicas en este apartado todavía.</div>`;

    const historialHtml =
      historial.length > 0
        ? `<details class="mbc-np-hist">
             <summary>🕒 Historial de versiones (${historial.length})</summary>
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

    return `
      <div class="mbc-np-box ${esCompacto ? "compact" : ""}" data-np-clave="${escaparHtml(clave)}">
        <div class="mbc-np-top">
          <div class="mbc-np-title-wrap">
            <span class="mbc-np-pill-tag">Notas públicas</span>
            <span class="mbc-np-meta">${fechaTxt ? `Actualizado · ${escaparHtml(fechaTxt)}` : "Markdown abierto"}</span>
          </div>
          <button type="button" class="mbc-np-icon-btn mbc-np-refresh" title="Actualizar notas">🔄</button>
        </div>
        <div class="mbc-np-view">${cuerpoNotaHtml}</div>
        <div class="mbc-np-editor" style="display:none;">
          <textarea class="mbc-np-textarea" rows="${esCompacto ? 4 : 6}" placeholder="Escribe aquí en Markdown...">${escaparHtml(entrada?.contenido || "")}</textarea>
          <div class="mbc-np-actions">
            <button type="button" class="mbc-np-btn primary mbc-np-save">Guardar</button>
            <button type="button" class="mbc-np-btn mbc-np-cancel">Cancelar</button>
            <span class="mbc-np-status"></span>
          </div>
        </div>
        <div class="mbc-np-footer-bar">
          <button type="button" class="mbc-np-btn mbc-np-edit">${tieneNota ? "✏️ Editar nota" : "➕ Añadir nota"}</button>
          <span class="mbc-np-status"></span>
        </div>
        ${historialHtml}
      </div>
    `;
  }

  function enlazarEventosCaja(cajaEl, clave, onActualizado, onRefrescar) {
    const viewEl = cajaEl.querySelector(".mbc-np-view");
    const editorEl = cajaEl.querySelector(".mbc-np-editor");
    const textareaEl = cajaEl.querySelector(".mbc-np-textarea");
    const editBtn = cajaEl.querySelector(".mbc-np-edit");
    const saveBtn = cajaEl.querySelector(".mbc-np-save");
    const cancelBtn = cajaEl.querySelector(".mbc-np-cancel");
    const refreshBtn = cajaEl.querySelector(".mbc-np-refresh");
    const footerBar = cajaEl.querySelector(".mbc-np-footer-bar");
    const statusBar = editorEl.querySelector(".mbc-np-status");

    editBtn.addEventListener("click", () => {
      viewEl.style.display = "none";
      footerBar.style.display = "none";
      editorEl.style.display = "block";
      textareaEl.focus();
    });

    cancelBtn.addEventListener("click", () => {
      editorEl.style.display = "none";
      viewEl.style.display = "block";
      footerBar.style.display = "flex";
      if (statusBar) statusBar.textContent = "";
    });

    saveBtn.addEventListener("click", async () => {
      saveBtn.disabled = true;
      cancelBtn.disabled = true;
      if (statusBar) statusBar.textContent = "Guardando...";
      try {
        const nuevaEntrada = await guardarNotaEnClave(clave, textareaEl.value);
        if (typeof onActualizado === "function") {
          onActualizado(nuevaEntrada);
        }
      } catch {
        if (statusBar) statusBar.textContent = "No se pudo guardar ahora.";
        saveBtn.disabled = false;
        cancelBtn.disabled = false;
      }
    });

    if (refreshBtn && typeof onRefrescar === "function") {
      refreshBtn.addEventListener("click", async () => {
        refreshBtn.disabled = true;
        await cargarDatos(true);
        await onRefrescar();
        refreshBtn.disabled = false;
      });
    }
  }

  function inyectarEstilos() {
    if (document.getElementById("mbc-notas-publicas-css")) return;
    const style = document.createElement("style");
    style.id = "mbc-notas-publicas-css";
    style.textContent = `
      .mbc-np-box {
        margin-top: 16px;
        padding: 14px 16px;
        border: 1px solid var(--border, #e2e8f0);
        border-radius: 10px;
        background: color-mix(in srgb, var(--surface, #ffffff) 92%, var(--accent, #0d6efd) 8%);
        color: var(--text, #1e293b);
        font-size: 13.5px;
        box-shadow: 0 2px 8px rgba(15, 23, 42, 0.04);
      }
      .mbc-np-top {
        display: flex;
        justify-content: space-between;
        align-items: center;
        gap: 8px;
        margin-bottom: 10px;
      }
      .mbc-np-title-wrap {
        display: flex;
        align-items: center;
        gap: 8px;
        flex-wrap: wrap;
      }
      .mbc-np-pill-tag {
        font-size: 11px;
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
      .mbc-np-icon-btn {
        background: transparent;
        border: 1px solid transparent;
        border-radius: 6px;
        padding: 3px 6px;
        cursor: pointer;
        font-size: 12px;
        opacity: 0.75;
        transition: opacity 0.15s ease, background 0.15s ease;
      }
      .mbc-np-icon-btn:hover {
        opacity: 1;
        background: rgba(128, 128, 128, 0.12);
      }
      .mbc-np-empty {
        opacity: 0.68;
        font-size: 12.5px;
        font-style: italic;
        padding: 2px 0;
      }
      .mbc-np-rendered p, .mbc-np-rendered li {
        font-size: 13.5px;
        line-height: 1.55;
        margin-bottom: 0.55em;
        text-align: left;
      }
      .mbc-np-textarea {
        width: 100%;
        padding: 9px 11px;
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
        box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent, #0d6efd) 16%, transparent);
      }
      .mbc-np-actions, .mbc-np-footer-bar {
        display: flex;
        align-items: center;
        gap: 8px;
        margin-top: 10px;
      }
      .mbc-np-btn {
        padding: 5px 11px;
        font-size: 12px;
        font-weight: 500;
        border: 1px solid var(--border, #cbd5e1);
        border-radius: 6px;
        background: var(--surface, #fff);
        color: var(--text, #1e293b);
        cursor: pointer;
        transition: transform 0.12s ease, border-color 0.15s ease, background 0.15s ease;
      }
      .mbc-np-btn:hover {
        border-color: var(--accent, #0d6efd);
      }
      .mbc-np-btn:active {
        transform: scale(0.98);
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
        margin-top: 12px;
        border-top: 1px solid var(--border, #e2e8f0);
        padding-top: 8px;
      }
      .mbc-np-hist summary {
        cursor: pointer;
        font-size: 12px;
        font-weight: 600;
        opacity: 0.85;
        user-select: none;
      }
      .mbc-np-hist-list {
        margin-top: 8px;
        display: flex;
        flex-direction: column;
        gap: 8px;
      }
      .mbc-np-hist-item {
        padding: 8px 11px;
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
        line-height: 1.45;
        margin-bottom: 0.35em;
      }

      /* Panel flotante minimizable en apuntes.html */
      #mbc-np-dock-apuntes {
        position: fixed;
        bottom: 42px;
        right: 16px;
        z-index: 185;
        width: min(380px, calc(100vw - 24px));
        background: var(--surface, #fff);
        color: var(--text, #1e293b);
        border: 1px solid var(--border, #e2e8f0);
        border-radius: 10px;
        box-shadow: 0 10px 28px rgba(15, 23, 42, 0.16);
        overflow: hidden;
        backdrop-filter: blur(8px);
      }
      #mbc-np-dock-apuntes.minimized {
        width: auto;
      }
      .mbc-np-dock-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        padding: 8px 13px;
        background: color-mix(in srgb, var(--surface, #fff) 85%, var(--accent, #0d6efd) 15%);
        border-bottom: 1px solid var(--border, #e2e8f0);
        font-size: 12.5px;
        font-weight: 600;
      }
      #mbc-np-dock-apuntes.minimized .mbc-np-dock-header {
        border-bottom: none;
      }
      .mbc-np-dock-toggle {
        background: transparent;
        border: none;
        color: inherit;
        cursor: pointer;
        font-size: 12px;
        padding: 2px 6px;
        border-radius: 5px;
      }
      .mbc-np-dock-toggle:hover {
        background: rgba(128, 128, 128, 0.14);
      }
      .mbc-np-dock-body {
        padding: 10px 12px;
        max-height: 55vh;
        overflow-y: auto;
      }
      #mbc-np-dock-apuntes.minimized .mbc-np-dock-body {
        display: none;
      }
      .mbc-np-dock-body .mbc-np-box {
        margin-top: 0;
        border: none;
        background: transparent;
        box-shadow: none;
        padding: 0;
      }

      @media print {
        #mbc-np-dock-apuntes, .mbc-np-box {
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
    dock.className = "minimized";
    dock.innerHTML = `
      <div class="mbc-np-dock-header">
        <span>📝 Notas del tema</span>
        <button type="button" class="mbc-np-dock-toggle" title="Expandir / minimizar">▲</button>
      </div>
      <div class="mbc-np-dock-body"></div>
    `;
    document.body.appendChild(dock);

    const toggleBtn = dock.querySelector(".mbc-np-dock-toggle");
    const bodyEl = dock.querySelector(".mbc-np-dock-body");

    function setMinimizado(min) {
      panelApuntesMin = min;
      dock.classList.toggle("minimized", min);
      toggleBtn.textContent = min ? "▲" : "▼";
    }

    function pintarTemaActual() {
      const clave = obtenerClaveApuntesActual();
      if (!clave) {
        bodyEl.innerHTML = `<div class="mbc-np-empty">Selecciona un tema para ver o añadir notas públicas.</div>`;
        return;
      }
      const entrada = estadoCombinado?.[clave] || null;
      bodyEl.innerHTML = construirHtmlBloqueNota(clave, entrada, false);
      const caja = bodyEl.querySelector(".mbc-np-box");
      if (caja) {
        enlazarEventosCaja(
          caja,
          clave,
          (nuevaEntrada) => {
            estadoCombinado[clave] = nuevaEntrada;
            pintarTemaActual();
          },
          pintarTemaActual
        );
      }
    }

    toggleBtn.addEventListener("click", () => {
      setMinimizado(!panelApuntesMin);
      if (!panelApuntesMin) pintarTemaActual();
    });

    const selTema = document.getElementById("select-tema");
    if (selTema) {
      selTema.addEventListener("change", () => {
        setTimeout(() => {
          if (!panelApuntesMin) pintarTemaActual();
        }, 120);
      });
    }
  }

  function initLeyes() {
    const docShell = document.getElementById("doc-shell");
    if (!docShell) return;

    let timerDebounce = null;

    async function sincronizarTarjetasArticulos() {
      const cards = docShell.querySelectorAll(".art-card[id^='card-']");
      if (cards.length === 0) return;

      await cargarDatos(false);

      const params = new URLSearchParams(window.location.search);
      const leyId = params.get("ley");
      if (!leyId) return;

      cards.forEach((card) => {
        const artId = card.id.replace(/^card-/, "");
        if (!artId) return;
        const clave = `leyes.html?ley=${encodeURIComponent(leyId)}&art=${encodeURIComponent(artId)}`;
        const entrada = estadoCombinado?.[clave] || null;

        const nuevoHtml = construirHtmlBloqueNota(clave, entrada, true);
        const temp = document.createElement("div");
        temp.innerHTML = nuevoHtml;
        const caja = temp.firstElementChild;

        const existente = card.querySelector(".mbc-np-box");
        if (existente) existente.replaceWith(caja);
        else card.appendChild(caja);

        enlazarEventosCaja(
          caja,
          clave,
          (nuevaEntrada) => {
            estadoCombinado[clave] = nuevaEntrada;
            sincronizarTarjetasArticulos();
          },
          sincronizarTarjetasArticulos
        );
      });
    }

    const observer = new MutationObserver(() => {
      if (timerDebounce) clearTimeout(timerDebounce);
      timerDebounce = setTimeout(sincronizarTarjetasArticulos, 180);
    });

    observer.observe(docShell, { childList: true, subtree: true });
    sincronizarTarjetasArticulos();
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
