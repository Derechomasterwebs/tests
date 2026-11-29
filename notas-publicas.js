(function () {
  "use strict";

  const NPOINT_URL = "https://api.npoint.io/5ba2e564baff1104efab";
  const CACHE_KEY = "mbc_notas_publicas_cache_v1";
  const MAX_HISTORIAL = 15;
  const FETCH_TIMEOUT_MS = 5000;

  let estadoRemoto = null;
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
    if (typeof marked !== "undefined" && typeof marked.parse === "function") {
      try {
        return marked.parse(limpio);
      } catch {
        // Fallback a texto plano seguro
      }
    }
    return limpio.replace(/\n/g, "<br>");
  }

  function formatearFechaCorta(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    return d.toLocaleString("es-ES", {
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  }

  function leerCacheLocal() {
    try {
      const raw = localStorage.getItem(CACHE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  function guardarCacheLocal(data) {
    try {
      localStorage.setItem(CACHE_KEY, JSON.stringify(data));
    } catch {
      // Silencioso si está lleno o bloqueado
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
    if (!forzarRed && estadoRemoto) return estadoRemoto;
    if (!forzarRed && cargaEnCurso) return cargaEnCurso;

    const tarea = (async () => {
      try {
        const res = await fetchConTimeout(NPOINT_URL, { cache: "no-store" });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = await res.json();
        if (!json || typeof json !== "object" || Array.isArray(json)) {
          throw new Error("Formato inválido");
        }
        estadoRemoto = json;
        guardarCacheLocal(json);
        return estadoRemoto;
      } catch {
        const cache = leerCacheLocal();
        if (cache) {
          estadoRemoto = estadoRemoto || cache;
          return estadoRemoto;
        }
        return null;
      } finally {
        cargaEnCurso = null;
      }
    })();

    if (!forzarRed) cargaEnCurso = tarea;
    return tarea;
  }

  async function guardarNotaEnClave(clave, nuevoContenido) {
    const resActual = await fetchConTimeout(NPOINT_URL, { cache: "no-store" });
    if (!resActual.ok) throw new Error(`HTTP ${resActual.status}`);
    const actual = await resActual.json();
    if (!actual || typeof actual !== "object" || Array.isArray(actual)) {
      throw new Error("JSON raíz no válido");
    }

    const ahoraIso = new Date().toISOString();
    const previo = actual[clave];
    const historialPrevio = Array.isArray(previo?.historial)
      ? previo.historial.filter((h) => h && typeof h.fecha === "string" && typeof h.contenido === "string")
      : [];

    const textoLimpio = String(nuevoContenido ?? "");
    const historialActualizado = [...historialPrevio];

    if (previo && typeof previo.contenido === "string" && previo.contenido !== textoLimpio) {
      historialActualizado.push({
        fecha: previo.fecha || ahoraIso,
        contenido: previo.contenido,
      });
    }

    while (historialActualizado.length > MAX_HISTORIAL) {
      historialActualizado.shift();
    }

    actual[clave] = {
      fecha: ahoraIso,
      contenido: textoLimpio,
      historial: historialActualizado,
    };

    const resPost = await fetchConTimeout(NPOINT_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(actual),
    });
    if (!resPost.ok) throw new Error(`Error al guardar (${resPost.status})`);

    estadoRemoto = actual;
    guardarCacheLocal(actual);
    return actual[clave];
  }

  function construirHtmlBloqueNota(clave, entrada, esCompacto = false) {
    const tieneNota = entrada && typeof entrada.contenido === "string" && entrada.contenido.trim().length > 0;
    const fechaTxt = entrada?.fecha ? formatearFechaCorta(entrada.fecha) : "";
    const historial = Array.isArray(entrada?.historial) ? [...entrada.historial].reverse() : [];

    const cuerpoNotaHtml = tieneNota
      ? `<div class="mbc-np-rendered">${renderMarkdownSeguro(entrada.contenido)}</div>`
      : `<div class="mbc-np-empty">Sin notas públicas todavía en este apartado.</div>`;

    const historialHtml =
      historial.length > 0
        ? `<details class="mbc-np-hist">
             <summary>🕒 Historial (${historial.length})</summary>
             <div class="mbc-np-hist-list">
               ${historial
                 .map(
                   (h) => `
                   <div class="mbc-np-hist-item">
                     <div class="mbc-np-hist-date">${escaparHtml(formatearFechaCorta(h.fecha))}</div>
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
          <span class="mbc-np-title">📝 Notas públicas (Markdown)</span>
          <span class="mbc-np-meta">${fechaTxt ? `Act: ${escaparHtml(fechaTxt)}` : "Sin guardar"}</span>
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

  function enlazarEventosCaja(cajaEl, clave, onActualizado) {
    const viewEl = cajaEl.querySelector(".mbc-np-view");
    const editorEl = cajaEl.querySelector(".mbc-np-editor");
    const textareaEl = cajaEl.querySelector(".mbc-np-textarea");
    const editBtn = cajaEl.querySelector(".mbc-np-edit");
    const saveBtn = cajaEl.querySelector(".mbc-np-save");
    const cancelBtn = cajaEl.querySelector(".mbc-np-cancel");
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
  }

  function inyectarEstilos() {
    if (document.getElementById("mbc-notas-publicas-css")) return;
    const style = document.createElement("style");
    style.id = "mbc-notas-publicas-css";
    style.textContent = `
      .mbc-np-box {
        margin-top: 16px;
        padding: 12px 14px;
        border: 1px solid var(--border, #dee2e6);
        border-radius: 7px;
        background: var(--bg, #f8f9fa);
        color: var(--text, #212529);
        font-size: 13.5px;
      }
      .mbc-np-top {
        display: flex;
        justify-content: space-between;
        align-items: center;
        gap: 8px;
        margin-bottom: 8px;
        font-size: 12px;
      }
      .mbc-np-title {
        font-weight: 700;
      }
      .mbc-np-meta {
        opacity: 0.7;
        font-size: 11.5px;
      }
      .mbc-np-empty {
        opacity: 0.7;
        font-size: 12.5px;
        font-style: italic;
      }
      .mbc-np-rendered p, .mbc-np-rendered li {
        font-size: 13.5px;
        line-height: 1.5;
        margin-bottom: 0.5em;
        text-align: left;
      }
      .mbc-np-textarea {
        width: 100%;
        padding: 8px 10px;
        border: 1px solid var(--border, #ced4da);
        border-radius: 5px;
        background: var(--surface, #fff);
        color: var(--text, #212529);
        font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
        font-size: 12.5px;
        resize: vertical;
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
        border: 1px solid var(--border, #ced4da);
        border-radius: 5px;
        background: var(--surface, #fff);
        color: var(--text, #212529);
        cursor: pointer;
      }
      .mbc-np-btn.primary {
        background: var(--accent, #0d6efd);
        border-color: var(--accent, #0d6efd);
        color: #fff;
        font-weight: 600;
      }
      .mbc-np-status {
        font-size: 11.5px;
        opacity: 0.75;
      }
      .mbc-np-hist {
        margin-top: 10px;
        border-top: 1px dashed var(--border, #dee2e6);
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
        border-radius: 5px;
        background: var(--surface, #fff);
        border: 1px solid var(--border, #e5e7eb);
      }
      .mbc-np-hist-date {
        font-size: 11px;
        opacity: 0.65;
        margin-bottom: 4px;
      }
      .mbc-np-hist-body p {
        font-size: 12.5px;
        margin-bottom: 0.35em;
      }

      /* Panel minimizable en apuntes.html */
      #mbc-np-dock-apuntes {
        position: fixed;
        bottom: 42px;
        right: 16px;
        z-index: 185;
        width: min(370px, calc(100vw - 24px));
        background: var(--surface, #fff);
        color: var(--text, #212529);
        border: 1px solid var(--border, #dee2e6);
        border-radius: 8px;
        box-shadow: 0 8px 24px rgba(0, 0, 0, 0.15);
        overflow: hidden;
      }
      #mbc-np-dock-apuntes.minimized {
        width: auto;
      }
      .mbc-np-dock-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        padding: 7px 12px;
        background: var(--bg, #f1f5f9);
        border-bottom: 1px solid var(--border, #dee2e6);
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
        border-radius: 4px;
      }
      .mbc-np-dock-toggle:hover {
        background: rgba(128, 128, 128, 0.15);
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

    const datos = await cargarDatos(false);
    if (!datos) return;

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

    toggleBtn.addEventListener("click", () => {
      setMinimizado(!panelApuntesMin);
      if (!panelApuntesMin) pintarTemaActual();
    });

    function pintarTemaActual() {
      const clave = obtenerClaveApuntesActual();
      if (!clave) {
        bodyEl.innerHTML = `<div class="mbc-np-empty">Selecciona un tema para ver o añadir notas públicas.</div>`;
        return;
      }
      const entrada = estadoRemoto?.[clave] || null;
      bodyEl.innerHTML = construirHtmlBloqueNota(clave, entrada, false);
      const caja = bodyEl.querySelector(".mbc-np-box");
      if (caja) {
        enlazarEventosCaja(caja, clave, (nuevaEntrada) => {
          if (estadoRemoto) estadoRemoto[clave] = nuevaEntrada;
          pintarTemaActual();
        });
      }
    }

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

      const datos = await cargarDatos(false);
      if (!datos) return;

      const params = new URLSearchParams(window.location.search);
      const leyId = params.get("ley");
      if (!leyId) return;

      cards.forEach((card) => {
        const artId = card.id.replace(/^card-/, "");
        if (!artId) return;
        const clave = `leyes.html?ley=${encodeURIComponent(leyId)}&art=${encodeURIComponent(artId)}`;
        const entrada = estadoRemoto?.[clave] || null;

        const existente = card.querySelector(".mbc-np-box");
        const nuevoHtml = construirHtmlBloqueNota(clave, entrada, true);

        if (existente) {
          const temp = document.createElement("div");
          temp.innerHTML = nuevoHtml;
          const reemplazo = temp.firstElementChild;
          existente.replaceWith(reemplazo);
          enlazarEventosCaja(reemplazo, clave, (nuevaEntrada) => {
            if (estadoRemoto) estadoRemoto[clave] = nuevaEntrada;
            sincronizarTarjetasArticulos();
          });
        } else {
          const temp = document.createElement("div");
          temp.innerHTML = nuevoHtml;
          const caja = temp.firstElementChild;
          card.appendChild(caja);
          enlazarEventosCaja(caja, clave, (nuevaEntrada) => {
            if (estadoRemoto) estadoRemoto[clave] = nuevaEntrada;
            sincronizarTarjetasArticulos();
          });
        }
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
