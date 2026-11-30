/**
 * Plugin de Foro (estilo chat) + Acortador de Enlaces con pantalla intermedia
 * Funciona íntegramente sobre index.html mediante parámetros query (?foro=, ?l=, ?acortador)
 */
(function () {
  const NPOINT_URL = "https://api.npoint.io/f975a659b3c80828a75d";
  const STATIC_DATA_SRC = "comunity/foro.js";

  // 1. Detección real de usuario (compatible con user-sync.js, localStorage y la píldora @usuario)
  function getCurrentUser() {
    if (window.UserSync) {
      if (typeof window.UserSync.getUser === "function") {
        const u = window.UserSync.getUser();
        if (u) return typeof u === "object" ? (u.username || u.user || u.name || u.id) : String(u);
      }
      if (window.UserSync.currentUser) {
        const u = window.UserSync.currentUser;
        return typeof u === "object" ? (u.username || u.user || u.name) : String(u);
      }
    }

    // Buscar en localStorage cualquier clave usada por user-sync.js
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key) continue;
      if (/user|sync|auth|perfil|cuenta|session/i.test(key)) {
        const val = localStorage.getItem(key);
        if (!val) continue;
        try {
          const parsed = JSON.parse(val);
          if (typeof parsed === "string" && parsed.trim() && parsed.length < 40) {
            return parsed.replace(/^@/, "").trim();
          }
          if (parsed && typeof parsed === "object") {
            const candidate = parsed.username || parsed.user || parsed.usuario || parsed.nombre || parsed.name;
            if (candidate && typeof candidate === "string") {
              return candidate.replace(/^@/, "").trim();
            }
          }
        } catch {
          if (val.trim().length > 1 && val.trim().length < 40 && !val.includes("{")) {
            return val.replace(/^@/, "").trim();
          }
        }
      }
    }

    // Respaldo: leer "@usuario" SOLO fuera del contenedor del foro/portada para evitar falsos positivos
    if (document.body) {
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode())) {
        const parent = node.parentElement;
        if (parent && parent.closest("#cp-main-view, #cp-home-topics, #cp-right-pill, .container")) {
          continue;
        }
        const match = node.nodeValue && node.nodeValue.match(/^\s*@([a-zA-Z0-9_.-]+)\s*$/);
        if (match && match[1]) {
          return match[1];
        }
      }
    }

    return null;
  }

  function escapeHTML(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function linkify(text) {
    const safe = escapeHTML(text);
    const urlRegex = /(https?:\/\/[^\s<]+)/g;
    return safe.replace(urlRegex, (url) => {
      return `<a href="${url}" target="_blank" rel="ugc nofollow noopener noreferrer" style="color:inherit;text-decoration:underline;word-break:break-all;">${url}</a>`;
    });
  }

  function formatTime(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    return d.toLocaleDateString("es-ES", { day: "2-digit", month: "short" }) + " " +
           d.toLocaleTimeString("es-ES", { hour: "2-digit", minute: "2-digit" });
  }

  function genId(len = 6) {
    return Math.random().toString(36).substring(2, 2 + len);
  }

  // 2. Carga combinada: comunity/foro.js (archivado) + npoint (tiempo real)
  async function loadCommunityData() {
    let staticForo = [];
    let staticLinks = [];

    if (!window.COMUNITY_DATA) {
      await new Promise((resolve) => {
        const s = document.createElement("script");
        s.src = STATIC_DATA_SRC + "?v=" + Math.floor(Date.now() / 600000);
        s.onload = resolve;
        s.onerror = resolve;
        document.head.appendChild(s);
      });
    }
    if (window.COMUNITY_DATA) {
      staticForo = Array.isArray(window.COMUNITY_DATA.foro) ? window.COMUNITY_DATA.foro : [];
      staticLinks = Array.isArray(window.COMUNITY_DATA.links) ? window.COMUNITY_DATA.links : [];
    }

    let liveForo = [];
    let liveLinks = [];
    try {
      const res = await fetch(NPOINT_URL, { cache: "no-store" });
      if (res.ok) {
        const data = await res.json();
        liveForo = Array.isArray(data.foro) ? data.foro : [];
        liveLinks = Array.isArray(data.links) ? data.links : [];
      }
    } catch (e) {
      console.warn("No se pudo conectar al bin en vivo:", e);
    }

    const foroMap = new Map();
    [...staticForo, ...liveForo].forEach((m) => {
      if (m && m.id) foroMap.set(m.id, m);
    });

    const linksMap = new Map();
    [...staticLinks, ...liveLinks].forEach((l) => {
      if (l && l.code) linksMap.set(l.code, l);
    });

    return {
      allForo: Array.from(foroMap.values()).sort((a, b) => new Date(a.fecha) - new Date(b.fecha)),
      allLinks: Array.from(linksMap.values()),
      liveRaw: { foro: liveForo, links: liveLinks }
    };
  }

  async function pushToBin(type, newItem) {
    const res = await fetch(NPOINT_URL, { cache: "no-store" });
    const current = res.ok ? await res.json() : { foro: [], links: [] };
    if (!Array.isArray(current.foro)) current.foro = [];
    if (!Array.isArray(current.links)) current.links = [];

    current[type].push(newItem);

    const putRes = await fetch(NPOINT_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(current)
    });
    if (!putRes.ok) throw new Error("Error guardando en npoint");
    return current;
  }

  // 3. Estilos integrados con las variables de index.html y darkmode.js
  function injectStyles() {
    if (document.getElementById("comunity-plugin-styles")) return;
    const style = document.createElement("style");
    style.id = "comunity-plugin-styles";
    style.textContent = `
      #cp-right-pill {
        position: fixed;
        bottom: 16px;
        right: 16px;
        z-index: 9999;
        background: #18181b;
        color: #ffffff;
        padding: 8px 14px;
        border-radius: 999px;
        box-shadow: 0 4px 14px rgba(0,0,0,0.22);
        display: inline-flex;
        align-items: center;
        gap: 10px;
        font-size: 0.85rem;
        font-weight: 600;
        border: 1px solid rgba(255,255,255,0.12);
      }
      #cp-right-pill a {
        color: #ffffff;
        text-decoration: none;
        display: inline-flex;
        align-items: center;
        gap: 5px;
        opacity: 0.92;
        transition: opacity 0.15s, transform 0.15s;
      }
      #cp-right-pill a:hover {
        opacity: 1;
        transform: translateY(-1px);
      }
      #cp-right-pill .cp-sep {
        width: 1px;
        height: 14px;
        background: rgba(255,255,255,0.25);
      }

      .cp-container {
        width: 100%;
        max-width: 860px;
        margin: 0 auto 40px;
        box-sizing: border-box;
      }
      .cp-card {
        background: var(--surface, #ffffff);
        color: var(--text, #212529);
        border: 1px solid var(--border, #dee2e6);
        border-radius: 10px;
        box-shadow: 0 2px 12px rgba(0,0,0,0.05);
        overflow: hidden;
      }
      .cp-header {
        padding: 16px 20px;
        border-bottom: 1px solid var(--border, #dee2e6);
        display: flex;
        justify-content: space-between;
        align-items: center;
        gap: 12px;
        flex-wrap: wrap;
      }
      .cp-btn {
        background: var(--accent, #0d6efd);
        color: #fff !important;
        border: none;
        padding: 8px 14px;
        border-radius: 8px;
        font-size: 0.9rem;
        font-weight: 500;
        cursor: pointer;
        text-decoration: none;
        display: inline-flex;
        align-items: center;
        gap: 6px;
      }
      .cp-btn:hover { opacity: 0.92; }
      .cp-btn-sec {
        background: transparent;
        color: inherit !important;
        border: 1px solid var(--border, #dee2e6);
      }
      .cp-btn-sec:hover { background: rgba(148,163,184,0.12); }

      /* Lista de temas */
      .cp-topic-row {
        display: flex;
        justify-content: space-between;
        align-items: center;
        padding: 14px 20px;
        border-bottom: 1px solid var(--border, #dee2e6);
        text-decoration: none;
        color: inherit;
        transition: background .15s;
      }
      .cp-topic-row:last-child { border-bottom: none; }
      .cp-topic-row:hover { background: rgba(13,110,253,0.04); }
      .cp-topic-title { font-weight: 600; font-size: 1rem; margin-bottom: 3px; }
      .cp-topic-meta { font-size: 0.8rem; color: var(--muted, #6c757d); }

      /* Vista Chat (Hilo) */
      .cp-chat-box {
        padding: 20px;
        max-height: 60vh;
        overflow-y: auto;
        display: flex;
        flex-direction: column;
        gap: 12px;
        background: rgba(148,163,184,0.06);
      }
      .cp-msg {
        max-width: 78%;
        padding: 10px 14px;
        border-radius: 14px;
        font-size: 0.94rem;
        line-height: 1.45;
        position: relative;
        box-shadow: 0 1px 3px rgba(0,0,0,0.06);
        background: var(--surface, #fff);
        border: 1px solid var(--border, #dee2e6);
        align-self: flex-start;
        border-bottom-left-radius: 4px;
      }
      .cp-msg.mine {
        align-self: flex-end;
        background: var(--accent, #0d6efd);
        color: #fff;
        border-color: var(--accent, #0d6efd);
        border-bottom-left-radius: 14px;
        border-bottom-right-radius: 4px;
      }
      .cp-msg-author {
        font-size: 0.75rem;
        font-weight: 700;
        margin-bottom: 4px;
        opacity: 0.85;
      }
      .cp-msg-time {
        font-size: 0.7rem;
        opacity: 0.7;
        text-align: right;
        margin-top: 4px;
      }
      .cp-chat-input {
        display: flex;
        gap: 10px;
        padding: 14px 20px;
        border-top: 1px solid var(--border, #dee2e6);
      }
      .cp-input {
        flex: 1;
        padding: 10px 14px;
        border-radius: 8px;
        border: 1px solid var(--border, #dee2e6);
        background: transparent;
        color: inherit;
        font-family: inherit;
        font-size: 0.95rem;
      }
      .cp-readonly-banner {
        padding: 12px 20px;
        text-align: center;
        font-size: 0.88rem;
        color: var(--muted, #6c757d);
        border-top: 1px solid var(--border, #dee2e6);
      }
    `;
    document.head.appendChild(style);
  }

  // 4. Crear la píldora negra flotante en la esquina inferior derecha
  function createRightPill() {
    if (document.getElementById("cp-right-pill") || !document.body) return;
    const pill = document.createElement("div");
    pill.id = "cp-right-pill";
    pill.innerHTML = `
      <a href="?foro=" title="Foro de la clase">💬 Foro</a>
      <span class="cp-sep"></span>
      <a href="?acortador" title="Acortar enlace">🔗 Link</a>
    `;
    document.body.appendChild(pill);
  }

  // 5. Montar la vista ocultando solo .container y respetando <footer> y píldoras fixed
  function mountViewContainer(container) {
    const existing = document.getElementById("cp-main-view");
    if (existing) existing.remove();
    container.id = "cp-main-view";

    const isFooter = (el) =>
      el.tagName === "FOOTER" ||
      /footer/i.test(el.className || "") ||
      /derechos reservados/i.test(el.textContent || "");

    const homeContainer = document.querySelector(".container");
    if (homeContainer) {
      homeContainer.style.display = "none";
      homeContainer.insertAdjacentElement("afterend", container);
      return;
    }

    // Respaldo si cambiara la estructura de index.html
    const footer = Array.from(document.body.children).find(isFooter);
    Array.from(document.body.children).forEach((child) => {
      if (
        isFooter(child) ||
        child.tagName === "SCRIPT" ||
        child.tagName === "STYLE" ||
        child.id === "cp-right-pill" ||
        child.id === "cp-main-view"
      ) {
        return;
      }
      if (window.getComputedStyle(child).position === "fixed") return;
      child.style.display = "none";
    });

    if (footer) {
      document.body.insertBefore(container, footer);
    } else {
      document.body.appendChild(container);
    }
  }

  // 6. Renderizar bloque "Últimos temas" debajo de "Últimas modificaciones" en portada
  function renderHomeLatestTopics(allForo, attempt = 0) {
    const topics = allForo.filter((m) => !m.parent_id).slice(-5).reverse();
    if (!topics.length || document.getElementById("cp-home-topics")) return;

    const headings = Array.from(document.querySelectorAll("*")).filter(
      (el) => el.children.length === 0 && /últimas modificaciones/i.test(el.textContent)
    );
    const modBlock = headings[0]?.closest("section, div[class]");

    // Esperar un instante si index_cambios.js (defer) aún está pintando "Últimas modificaciones"
    if (!modBlock && attempt < 5) {
      setTimeout(() => renderHomeLatestTopics(allForo, attempt + 1), 250);
      return;
    }

    const block = document.createElement("div");
    block.id = "cp-home-topics";
    if (modBlock) {
      block.className = modBlock.className;
      block.style.marginTop = "16px";
    } else {
      block.style.cssText = "background:var(--surface,#fff);padding:18px 20px;border-radius:8px;box-shadow:0 1px 3px rgba(0,0,0,0.06);margin-top:20px;";
    }

    const rowsHTML = topics.map((t) => {
      const repliesCount = allForo.filter((m) => m.parent_id === t.id).length;
      return `
        <a href="?foro=${encodeURIComponent(t.id)}" style="display:flex;justify-content:space-between;align-items:center;padding:8px 0;text-decoration:none;color:inherit;border-bottom:1px solid rgba(148,163,184,0.15);">
          <span>💬 <strong>${escapeHTML(t.titulo)}</strong> <small style="opacity:.65;">(@${escapeHTML(t.autor)} · ${repliesCount} resp.)</small></span>
          <span style="font-size:.8rem;opacity:.65;">${formatTime(t.fecha)}</span>
        </a>
      `;
    }).join("");

    block.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
        <span style="font-size:0.78rem;font-weight:700;letter-spacing:.05em;opacity:.7;text-transform:uppercase;">💬 Últimos temas del foro</span>
        <a href="?foro=" style="font-size:0.82rem;color:var(--accent,#0d6efd);text-decoration:none;">Ver todos →</a>
      </div>
      <div>${rowsHTML}</div>
    `;

    if (modBlock) {
      modBlock.insertAdjacentElement("afterend", block);
    } else {
      const homeContainer = document.querySelector(".container");
      if (homeContainer) homeContainer.appendChild(block);
    }
  }

  // 7. Vistas dinámicas en index.html (?foro=, ?foro=ID, ?acortador, ?l=CODE)
  async function handleRoutes() {
    const params = new URLSearchParams(window.location.search);
    const hasForo = params.has("foro");
    const foroId = params.get("foro");
    const hasAcortador = params.has("acortador");
    const shortCode = params.get("l") || params.get("s");

    const data = await loadCommunityData();

    if (!hasForo && !hasAcortador && !shortCode) {
      renderHomeLatestTopics(data.allForo);
      return;
    }

    const container = document.createElement("div");
    container.className = "cp-container";

    // A) RUTA DE REDIRECCIÓN EXTERNA (?l=CODIGO)
    if (shortCode) {
      const entry = data.allLinks.find((l) => l.code === shortCode);
      if (!entry) {
        container.innerHTML = `
          <div class="cp-card" style="padding:32px;text-align:center;">
            <h2>Enlace no encontrado</h2>
            <p style="opacity:.75;margin:12px 0 20px;">El enlace abreviado <code>?l=${escapeHTML(shortCode)}</code> no existe o ha caducado.</p>
            <a href="./" class="cp-btn">Volver al portal</a>
          </div>`;
      } else {
        container.innerHTML = `
          <div class="cp-card" style="padding:32px;text-align:center;">
            <div style="font-size:2.2rem;margin-bottom:8px;">⚠️</div>
            <h2>Vas a salir hacia un sitio externo</h2>
            <p style="opacity:.8;margin:10px 0;">¿Estás seguro de que quieres continuar hacia la siguiente dirección?</p>
            <div style="padding:12px;background:rgba(148,163,184,0.12);border-radius:8px;word-break:break-all;font-family:monospace;margin:16px 0;">
              ${escapeHTML(entry.url)}
            </div>
            <div style="display:flex;gap:12px;justify-content:center;margin-top:20px;flex-wrap:wrap;">
              <a href="./" class="cp-btn cp-btn-sec">← Volver a index</a>
              <a href="${escapeHTML(entry.url)}" rel="noopener noreferrer" class="cp-btn">Seguir al enlace →</a>
            </div>
          </div>`;
      }
      mountViewContainer(container);
      return;
    }

    // B) RUTA DE ACORTADOR DE ENLACES (?acortador)
    if (hasAcortador) {
      const user = getCurrentUser();
      container.innerHTML = `
        <div class="cp-card">
          <div class="cp-header">
            <h2 style="margin:0;font-size:1.2rem;">🔗 Acortador de enlaces del portal</h2>
            <a href="./" class="cp-btn cp-btn-sec">← Volver</a>
          </div>
          <div style="padding:24px;">
            ${!user ? `<p style="opacity:.8;">Debes iniciar sesión en el portal para crear enlaces abreviados.</p>` : `
              <form id="cp-short-form" style="display:flex;gap:10px;flex-wrap:wrap;">
                <input type="url" id="cp-short-url" class="cp-input" placeholder="https://ejemplo.com/documento-largo..." required>
                <button type="submit" class="cp-btn">Acortar enlace</button>
              </form>
              <div id="cp-short-result" style="margin-top:16px;"></div>
            `}
          </div>
        </div>`;
      mountViewContainer(container);

      const form = document.getElementById("cp-short-form");
      if (form) {
        form.addEventListener("submit", async (e) => {
          e.preventDefault();
          const urlVal = document.getElementById("cp-short-url").value.trim();
          const code = genId(5);
          const btn = form.querySelector("button");
          btn.disabled = true;
          btn.textContent = "Guardando...";
          try {
            await pushToBin("links", {
              code,
              url: urlVal,
              autor: user,
              fecha: new Date().toISOString()
            });
            const shortUrl = `${window.location.origin}/?l=${code}`;
            document.getElementById("cp-short-result").innerHTML = `
              <div style="padding:14px;border-radius:8px;background:rgba(13,110,253,0.08);border:1px solid rgba(13,110,253,0.25);">
                <strong>Enlace listo:</strong><br>
                <a href="${shortUrl}" style="color:var(--accent,#0d6efd);font-weight:600;word-break:break-all;">${shortUrl}</a>
              </div>`;
            form.reset();
          } catch {
            alert("No se pudo guardar el enlace en este momento.");
          } finally {
            btn.disabled = false;
            btn.textContent = "Acortar enlace";
          }
        });
      }
      return;
    }

    // C) RUTA DE HILO CONCRETO (?foro=ID_TEMA) -> Estilo Chat
    if (foroId) {
      const topic = data.allForo.find((m) => m.id === foroId && !m.parent_id);
      if (!topic) {
        container.innerHTML = `
          <div class="cp-card" style="padding:32px;text-align:center;">
            <h2>Tema no encontrado</h2>
            <a href="?foro=" class="cp-btn" style="margin-top:12px;">Volver al foro</a>
          </div>`;
        mountViewContainer(container);
        return;
      }

      document.title = `${topic.titulo} · Foro`;
      const messages = [topic, ...data.allForo.filter((m) => m.parent_id === foroId)];
      const user = getCurrentUser();

      const renderMessages = (list) => list.map((m) => {
        const isMine = user && m.autor.toLowerCase() === user.toLowerCase();
        return `
          <div class="cp-msg ${isMine ? "mine" : ""}">
            <div class="cp-msg-author">@${escapeHTML(m.autor)}</div>
            <div>${linkify(m.contenido)}</div>
            <div class="cp-msg-time">${formatTime(m.fecha)}</div>
          </div>`;
      }).join("");

      container.innerHTML = `
        <div class="cp-card">
          <div class="cp-header">
            <div>
              <div style="font-size:.78rem;opacity:.7;">Hilo de conversación</div>
              <h2 style="margin:2px 0 0;font-size:1.15rem;">${escapeHTML(topic.titulo)}</h2>
            </div>
            <div style="display:flex;gap:8px;">
              <button id="cp-copy-link" class="cp-btn cp-btn-sec" title="Copiar enlace directo">🔗 Copiar enlace</button>
              <a href="?foro=" class="cp-btn cp-btn-sec">← Temas</a>
            </div>
          </div>
          <div class="cp-chat-box" id="cp-chat-box">${renderMessages(messages)}</div>
          ${user ? `
            <form class="cp-chat-input" id="cp-reply-form">
              <input type="text" id="cp-reply-text" class="cp-input" placeholder="Escribe un mensaje en el hilo..." required autocomplete="off">
              <button type="submit" class="cp-btn">Enviar</button>
            </form>
          ` : `
            <div class="cp-readonly-banner">🔒 Modo lectura: inicia sesión desde el botón inferior izquierdo para participar en el chat.</div>
          `}
        </div>`;

      mountViewContainer(container);

      const chatBox = document.getElementById("cp-chat-box");
      chatBox.scrollTop = chatBox.scrollHeight;

      document.getElementById("cp-copy-link")?.addEventListener("click", (e) => {
        navigator.clipboard.writeText(window.location.href);
        e.target.textContent = "✅ Copiado";
        setTimeout(() => (e.target.textContent = "🔗 Copiar enlace"), 1800);
      });

      document.getElementById("cp-reply-form")?.addEventListener("submit", async (e) => {
        e.preventDefault();
        const input = document.getElementById("cp-reply-text");
        const text = input.value.trim();
        if (!text) return;

        const newMsg = {
          id: "msg_" + Date.now() + "_" + genId(3),
          parent_id: foroId,
          autor: user,
          fecha: new Date().toISOString(),
          contenido: text
        };

        input.disabled = true;
        try {
          await pushToBin("foro", newMsg);
          chatBox.insertAdjacentHTML("beforeend", renderMessages([newMsg]));
          chatBox.scrollTop = chatBox.scrollHeight;
          input.value = "";
        } catch {
          alert("Error al enviar el mensaje.");
        } finally {
          input.disabled = false;
          input.focus();
        }
      });
      return;
    }

    // D) RUTA PRINCIPAL DEL FORO (?foro=) -> Listado + Crear tema
    document.title = "Foro de la Comunidad";
    const user = getCurrentUser();
    const topics = data.allForo.filter((m) => !m.parent_id).reverse();

    const topicsHTML = topics.length
      ? topics.map((t) => {
          const count = data.allForo.filter((m) => m.parent_id === t.id).length;
          return `
            <a class="cp-topic-row" href="?foro=${encodeURIComponent(t.id)}">
              <div>
                <div class="cp-topic-title">${escapeHTML(t.titulo)}</div>
                <div class="cp-topic-meta">Iniciado por @${escapeHTML(t.autor)} · ${formatTime(t.fecha)}</div>
              </div>
              <span style="font-size:.85rem;opacity:.8;white-space:nowrap;">💬 ${count}</span>
            </a>`;
        }).join("")
      : `<div style="padding:32px;text-align:center;opacity:.7;">Aún no hay temas abiertos. ¡Sé el primero en abrir uno!</div>`;

    container.innerHTML = `
      <div class="cp-card">
        <div class="cp-header">
          <h2 style="margin:0;font-size:1.2rem;">💬 Foro de la Comunidad</h2>
          <div style="display:flex;gap:8px;">
            ${user ? `<button id="cp-toggle-new" class="cp-btn">+ Crear tema</button>` : ""}
            <a href="./" class="cp-btn cp-btn-sec">← Portal</a>
          </div>
        </div>
        ${user ? `
          <form id="cp-new-topic-form" style="display:none;padding:20px;border-bottom:1px solid var(--border,#dee2e6);background:rgba(13,110,253,0.03);">
            <input type="text" id="cp-topic-title" class="cp-input" style="width:100%;margin-bottom:10px;box-sizing:border-box;" placeholder="Título del tema..." required>
            <textarea id="cp-topic-body" class="cp-input" style="width:100%;min-height:80px;margin-bottom:10px;box-sizing:border-box;" placeholder="Escribe el primer mensaje (puedes pegar enlaces)..." required></textarea>
            <button type="submit" class="cp-btn">Publicar tema</button>
          </form>
        ` : `
          <div class="cp-readonly-banner">👀 Estás navegando como invitado. Inicia sesión abajo a la izquierda para crear temas o responder.</div>
        `}
        <div>${topicsHTML}</div>
      </div>`;

    mountViewContainer(container);

    document.getElementById("cp-toggle-new")?.addEventListener("click", () => {
      const f = document.getElementById("cp-new-topic-form");
      f.style.display = f.style.display === "none" ? "block" : "none";
    });

    document.getElementById("cp-new-topic-form")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const titulo = document.getElementById("cp-topic-title").value.trim();
      const contenido = document.getElementById("cp-topic-body").value.trim();
      if (!titulo || !contenido) return;

      const id = "tema_" + Date.now().toString(36);
      const btn = e.target.querySelector("button");
      btn.disabled = true;
      btn.textContent = "Publicando...";
      try {
        await pushToBin("foro", {
          id,
          parent_id: null,
          titulo,
          autor: user,
          fecha: new Date().toISOString(),
          contenido
        });
        window.location.search = `?foro=${id}`;
      } catch {
        alert("No se pudo publicar el tema.");
        btn.disabled = false;
        btn.textContent = "Publicar tema";
      }
    });
  }

  // 8. Re-evaluar si el usuario inicia o cierra sesión en vivo desde la píldora de user-sync.js
  function watchSessionChanges() {
    let lastUser = getCurrentUser();
    setInterval(() => {
      const nowUser = getCurrentUser();
      if (nowUser !== lastUser) {
        lastUser = nowUser;
        const params = new URLSearchParams(window.location.search);
        if (params.has("foro") || params.has("acortador")) {
          handleRoutes();
        }
      }
    }, 800);
  }

  function initPlugin() {
    injectStyles();
    createRightPill();
    handleRoutes();
    watchSessionChanges();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initPlugin);
  } else {
    initPlugin();
  }
})();
