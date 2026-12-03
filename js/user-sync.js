(() => {
  'use strict';

  const CONFIG = {
    NPOINT_URL: 'https://api.npoint.io/64da14c944c3dab9a8f0',
    COLD_FILE_URL: '/comunity/user.js',
    SALT: 'TestMaster_Jedi_Salt_2026_eu_org',
    STORAGE_SESSION_KEY: 'tm_user_session',
    STORAGE_CACHE_KEY: 'tm_user_cache',
    STORAGE_DIRTY_KEY: 'tm_user_dirty',
    DEBOUNCE_MS: 1000,
    HOT_CACHE_TTL_MS: 5000,
    ROUTE_POLL_MS: 1500,
    HEARTBEAT_MS: 15000,
    MAX_HISTORY: 15,
    MAX_SEARCHES: 10,
    MAX_OPS: 50
  };

  let state = {
    db: { version: 1, users: {} },
    currentUser: null, // { alias, pinHash }
    syncTimer: null,
    isSyncing: false,
    hasPendingPush: false,
    lastHotFetchAt: 0,
    lastHotUsers: null,
    lastTrackedUrl: '',
    lastTrackedTitle: ''
  };

  // --- UTILIDADES CRYPTO Y OPERACIONES ---
  async function hashPin(pin) {
    const enc = new TextEncoder().encode(CONFIG.SALT + ':' + String(pin).trim());
    const buf = await crypto.subtle.digest('SHA-256', enc);
    return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
  }

  function generateRandomPin() {
    const arr = new Uint32Array(1);
    crypto.getRandomValues(arr);
    return String(100000 + (arr[0] % 900000));
  }

  function normalizeAlias(alias) {
    return String(alias || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '');
  }

  function makeOpId() {
    return `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  }

  function setDirty(flag) {
    state.hasPendingPush = flag;
    try {
      if (flag) localStorage.setItem(CONFIG.STORAGE_DIRTY_KEY, '1');
      else localStorage.removeItem(CONFIG.STORAGE_DIRTY_KEY);
    } catch {}
  }

  function wasDirtyFromPreviousPage() {
    try {
      return localStorage.getItem(CONFIG.STORAGE_DIRTY_KEY) === '1';
    } catch {
      return false;
    }
  }

  // --- SINCRONIZACIÓN IDEMPOTENTE (COLD FILE + NPOINT HOT BIN) ---
  async function loadColdStore() {
    return new Promise((resolve) => {
      const script = document.createElement('script');
      script.src = `${CONFIG.COLD_FILE_URL}?t=${Math.floor(Date.now() / 3600000)}`; // Cache 1h
      script.async = true;
      script.onload = () => resolve(window.TM_COLD_USERS || { users: {} });
      script.onerror = () => resolve({ users: {} });
      document.head.appendChild(script);
    });
  }

  async function fetchHotBin(forceFresh = true) {
    const now = Date.now();
    if (!forceFresh && state.lastHotUsers && (now - state.lastHotFetchAt) < CONFIG.HOT_CACHE_TTL_MS) {
      return { version: 1, users: structuredClone(state.lastHotUsers) };
    }
    try {
      const res = await fetch(CONFIG.NPOINT_URL, { cache: 'no-store' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = await res.json();
      const normalized = data && data.users ? data : { version: 1, users: {} };
      state.lastHotUsers = structuredClone(normalized.users);
      state.lastHotFetchAt = Date.now();
      return normalized;
    } catch (e) {
      console.warn('[TestMasterUser] Error leyendo npoint, usando caché local:', e);
      try {
        return JSON.parse(localStorage.getItem(CONFIG.STORAGE_CACHE_KEY)) || { version: 1, users: {} };
      } catch {
        return { version: 1, users: {} };
      }
    }
  }

  function mergeUserRecord(coldUser, hotUser) {
    if (!coldUser) return structuredClone(hotUser);
    if (!hotUser) return structuredClone(coldUser);

    const newer = (hotUser.updatedAt || 0) >= (coldUser.updatedAt || 0) ? hotUser : coldUser;
    const older = newer === hotUser ? coldUser : hotUser;

    // Fusión de historial deduplicando por URL (gana el timestamp más reciente)
    const histMap = new Map();
    [...(older.core?.history || []), ...(newer.core?.history || [])].forEach(item => {
      if (!item?.url) return;
      const prev = histMap.get(item.url);
      if (!prev || (item.ts || 0) > (prev.ts || 0)) histMap.set(item.url, item);
    });
    const mergedHistory = Array.from(histMap.values())
      .sort((a, b) => (b.ts || 0) - (a.ts || 0))
      .slice(0, CONFIG.MAX_HISTORY);

    // Fusión de plugins (para tests_v1 combinamos también el mapa de fallos y máximos)
    const mergedPlugins = { ...(older.plugins || {}), ...(newer.plugins || {}) };
    if (older.plugins?.tests_v1 && newer.plugins?.tests_v1) {
      const oldT = older.plugins.tests_v1;
      const newT = newer.plugins.tests_v1;
      mergedPlugins.tests_v1 = {
        ...newT,
        totalExams: Math.max(oldT.totalExams || 0, newT.totalExams || 0),
        totalAnswered: Math.max(oldT.totalAnswered || 0, newT.totalAnswered || 0),
        totalOk: Math.max(oldT.totalOk || 0, newT.totalOk || 0),
        totalFail: Math.max(oldT.totalFail || 0, newT.totalFail || 0),
        failed: { ...(oldT.failed || {}), ...(newT.failed || {}) }
      };
    }

    // Unión de opIds ejecutados para deduplicación en el ciclo de 4+4h
    const mergedOps = Array.from(new Set([...(older.ops || []), ...(newer.ops || [])])).slice(-CONFIG.MAX_OPS);

    return {
      pinHash: newer.pinHash || coldUser.pinHash,
      updatedAt: Math.max(coldUser.updatedAt || 0, hotUser.updatedAt || 0),
      ops: mergedOps,
      core: {
        bookmark: newer.core?.bookmark || older.core?.bookmark || null,
        history: mergedHistory,
        searches: Array.from(new Set([...(newer.core?.searches || []), ...(older.core?.searches || [])])).slice(0, CONFIG.MAX_SEARCHES),
        notes: newer.core?.notes ?? older.core?.notes ?? ''
      },
      plugins: mergedPlugins
    };
  }

  function mergeDatabases(cold, hot) {
    const merged = { version: 1, users: {} };
    const allAliases = new Set([
      ...Object.keys(cold.users || {}),
      ...Object.keys(hot.users || {})
    ]);

    for (const alias of allAliases) {
      merged.users[alias] = mergeUserRecord(cold.users?.[alias], hot.users?.[alias]);
    }
    return merged;
  }

  async function syncPull() {
    const hadPendingFromPrevPage = wasDirtyFromPreviousPage();
    let localCache = { version: 1, users: {} };
    if (hadPendingFromPrevPage) {
      try {
        localCache = JSON.parse(localStorage.getItem(CONFIG.STORAGE_CACHE_KEY)) || localCache;
      } catch {}
    }

    const [cold, hot] = await Promise.all([loadColdStore(), fetchHotBin(true)]);
    const remoteMerged = mergeDatabases(cold, hot);
    state.db = hadPendingFromPrevPage ? mergeDatabases(remoteMerged, localCache) : remoteMerged;

    localStorage.setItem(CONFIG.STORAGE_CACHE_KEY, JSON.stringify(state.db));
    restoreSession();
    emit('tm:user-ready', getPublicProfile());

    if (hadPendingFromPrevPage && state.currentUser) {
      flushPush({ immediate: true });
    }
  }

  async function flushPush({ useKeepalive = false, immediate = false } = {}) {
    if (!state.currentUser) return;
    clearTimeout(state.syncTimer);
    state.syncTimer = null;

    if (state.isSyncing && !useKeepalive) {
      setDirty(true);
      return;
    }

    state.isSyncing = true;
    setDirty(false);
    updateBadgeStatus('syncing');

    try {
      const myAlias = state.currentUser.alias;
      const myRecord = state.db.users[myAlias];
      if (!myRecord) return;

      myRecord.ops = [...(myRecord.ops || []), makeOpId()].slice(-CONFIG.MAX_OPS);
      myRecord.updatedAt = Date.now();

      const latestHot = await fetchHotBin(!useKeepalive && !immediate);
      latestHot.users = latestHot.users || {};
      latestHot.users[myAlias] = mergeUserRecord(latestHot.users[myAlias], myRecord);

      state.db = mergeDatabases(state.db, latestHot);
      state.lastHotUsers = structuredClone(latestHot.users);
      state.lastHotFetchAt = Date.now();
      localStorage.setItem(CONFIG.STORAGE_CACHE_KEY, JSON.stringify(state.db));

      const payloadStr = JSON.stringify({
        version: 1,
        users: latestHot.users
      });

      const res = await fetch(CONFIG.NPOINT_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: payloadStr,
        keepalive: useKeepalive
      });

      if (!res.ok) throw new Error('HTTP ' + res.status);
      updateBadgeStatus('ok');
    } catch (e) {
      console.error('[TestMasterUser] Error guardando en npoint:', e);
      setDirty(true);
      updateBadgeStatus('error');
    } finally {
      state.isSyncing = false;
      if (state.hasPendingPush && !useKeepalive) {
        schedulePush({ immediate: true });
      }
    }
  }

  function schedulePush({ immediate = false } = {}) {
    if (!state.currentUser) return;
    localStorage.setItem(CONFIG.STORAGE_CACHE_KEY, JSON.stringify(state.db));
    setDirty(true);
    clearTimeout(state.syncTimer);

    if (immediate) {
      flushPush({ immediate: true });
      return;
    }

    state.syncTimer = setTimeout(() => {
      flushPush();
    }, CONFIG.DEBOUNCE_MS);
  }

  // --- GESTIÓN DE SESIÓN Y DATOS ---
  function restoreSession() {
    try {
      const saved = JSON.parse(localStorage.getItem(CONFIG.STORAGE_SESSION_KEY));
      if (!saved?.alias || !saved?.pinHash) return;
      const record = state.db.users[saved.alias];
      if (record && record.pinHash === saved.pinHash) {
        state.currentUser = saved;
        recordVisit();
      } else {
        localStorage.removeItem(CONFIG.STORAGE_SESSION_KEY);
      }
    } catch {}
    renderUI();
  }

  async function register(rawAlias) {
    const alias = normalizeAlias(rawAlias);
    if (alias.length < 3) throw new Error('El alias debe tener al menos 3 letras o números.');
    if (state.db.users[alias]) throw new Error('Ese alias ya existe. Si es tuyo, entra con tu PIN.');

    const plainPin = generateRandomPin();
    const pinHash = await hashPin(plainPin);

    state.db.users[alias] = {
      pinHash,
      updatedAt: Date.now(),
      ops: [makeOpId()],
      core: {
        bookmark: null,
        history: [],
        searches: [],
        notes: ''
      },
      plugins: {}
    };

    state.currentUser = { alias, pinHash };
    localStorage.setItem(CONFIG.STORAGE_SESSION_KEY, JSON.stringify(state.currentUser));
    recordVisit(true);
    renderUI();
    emit('tm:user-updated', getPublicProfile());
    return { alias, plainPin };
  }

  async function login(rawAlias, plainPin) {
    const alias = normalizeAlias(rawAlias);
    const record = state.db.users[alias];
    if (!record) throw new Error('Usuario no encontrado.');
    const pinHash = await hashPin(plainPin);
    if (record.pinHash !== pinHash) throw new Error('PIN incorrecto.');

    state.currentUser = { alias, pinHash };
    localStorage.setItem(CONFIG.STORAGE_SESSION_KEY, JSON.stringify(state.currentUser));
    recordVisit(true);
    renderUI();
    emit('tm:user-updated', getPublicProfile());
    return true;
  }

  function logout() {
    clearTimeout(state.syncTimer);
    setDirty(false);
    state.currentUser = null;
    state.lastTrackedUrl = '';
    state.lastTrackedTitle = '';
    localStorage.removeItem(CONFIG.STORAGE_SESSION_KEY);
    renderUI();
    emit('tm:user-updated', null);
  }

  function getUserRecord() {
    if (!state.currentUser) return null;
    return state.db.users[state.currentUser.alias] || null;
  }

  function recordVisit(immediate = false) {
    const rec = getUserRecord();
    if (!rec) return;
    const url = location.pathname + location.search;
    const title = document.title || url;

    state.lastTrackedUrl = url;
    state.lastTrackedTitle = title;

    rec.core.history = [
      { url, title, ts: Date.now() },
      ...(rec.core.history || []).filter(item => item.url !== url)
    ].slice(0, CONFIG.MAX_HISTORY);
    rec.updatedAt = Date.now();
    schedulePush({ immediate });
  }

  // --- DETECCIÓN AUTOMÁTICA DE CAMBIO DE TEMA / PESTAÑA SIN RECARGAR (SPA) ---
  function checkRouteOrTitleChange() {
    if (!state.currentUser) return;
    const currentUrl = location.pathname + location.search;
    const currentTitle = document.title || currentUrl;

    if (currentUrl !== state.lastTrackedUrl || currentTitle !== state.lastTrackedTitle) {
      recordVisit(false);
    }
  }

  function startRouteWatcher() {
    // 1. Interceptar pushState / replaceState de tu SPA (puntes.html?asig=...&tema=...)
    const origPush = history.pushState;
    const origReplace = history.replaceState;

    history.pushState = function (...args) {
      const res = origPush.apply(this, args);
      setTimeout(checkRouteOrTitleChange, 150);
      return res;
    };

    history.replaceState = function (...args) {
      const res = origReplace.apply(this, args);
      setTimeout(checkRouteOrTitleChange, 150);
      return res;
    };

    window.addEventListener('popstate', () => setTimeout(checkRouteOrTitleChange, 150));
    window.addEventListener('hashchange', () => setTimeout(checkRouteOrTitleChange, 150));

    // 2. Vigilar cambios de URL o título cada 1.5s sin tocar red ni DOM si no cambió nada
    setInterval(checkRouteOrTitleChange, CONFIG.ROUTE_POLL_MS);

    // 3. Latido de seguridad cada 15s por si quedó algo pendiente en cola
    setInterval(() => {
      if (state.currentUser && state.hasPendingPush && !state.isSyncing) {
        flushPush({ immediate: true });
      }
    }, CONFIG.HEARTBEAT_MS);
  }

  function saveBookmark(customNote = '') {
    const rec = getUserRecord();
    if (!rec) return null;
    rec.core.bookmark = {
      url: location.pathname + location.search,
      title: document.title || location.pathname,
      scroll: Math.round(window.scrollY),
      note: customNote,
      savedAt: Date.now()
    };
    rec.updatedAt = Date.now();
    schedulePush({ immediate: true });
    renderUI();
    return rec.core.bookmark;
  }

  function logSearch(query) {
    const rec = getUserRecord();
    const q = String(query || '').trim();
    if (!rec || !q) return;
    rec.core.searches = [q, ...(rec.core.searches || []).filter(x => x !== q)].slice(0, CONFIG.MAX_SEARCHES);
    rec.updatedAt = Date.now();
    schedulePush();
  }

  // --- API PARA PLUGINS EXTERNOS ---
  function getPublicProfile() {
    const rec = getUserRecord();
    if (!rec) return null;
    return {
      alias: state.currentUser.alias,
      core: structuredClone(rec.core),
      plugins: structuredClone(rec.plugins || {})
    };
  }

  function getPluginData(pluginId, defaultValue = {}) {
    const rec = getUserRecord();
    if (!rec) return defaultValue;
    return rec.plugins?.[pluginId] ?? defaultValue;
  }

  function setPluginData(pluginId, data) {
    const rec = getUserRecord();
    if (!rec) return false;
    if (!rec.plugins) rec.plugins = {};
    rec.plugins[pluginId] = data;
    rec.updatedAt = Date.now();
    schedulePush({ immediate: true });
    emit('tm:plugin-updated', { pluginId, data });
    return true;
  }

  function emit(name, detail) {
    window.dispatchEvent(new CustomEvent(name, { detail }));
  }

  // --- INTERFAZ FLOTANTE MÍNIMA (SHADOW DOM PARA NO CHOCAR CON TUS CSS) ---
  let shadowRoot = null;

  function injectUI() {
    const host = document.createElement('div');
    host.id = 'tm-user-host';
    const headerActions =
      /\/(?:apuntes|leyes)\.html$/.test(window.location.pathname) &&
      document.querySelector('.header-actions');
    if (headerActions) {
      host.dataset.reader = 'true';
      headerActions.appendChild(host);
    } else {
      document.body.appendChild(host);
    }
    shadowRoot = host.attachShadow({ mode: 'open' });

    shadowRoot.innerHTML = `
      <style>
        :host { all: initial; font-family: system-ui, -apple-system, sans-serif; }
        :host([data-reader]) { display: inline-flex; flex: 0 0 auto; }
        .pill {
          position: fixed; bottom: 14px; left: 14px; z-index: 9998;
          background: rgba(15, 23, 42, 0.88); color: #f8fafc;
          border: 1px solid rgba(148, 163, 184, 0.25); backdrop-filter: blur(8px);
          padding: 6px 12px; border-radius: 999px; font-size: 12px;
          cursor: pointer; display: flex; align-items: center; gap: 6px;
          box-shadow: 0 4px 12px rgba(0,0,0,0.25); transition: transform .15s;
        }
        :host([data-reader]) .pill {
          position: static; bottom: auto; left: auto; z-index: auto;
        }
        .pill:hover { transform: translateY(-1px); border-color: #38bdf8; }
        .dot { width: 7px; height: 7px; border-radius: 50%; background: #64748b; }
        .dot.ok { background: #22c55e; }
        .dot.syncing { background: #eab308; }
        .dot.error { background: #ef4444; }
        .backdrop {
          display: none; position: fixed; inset: 0; z-index: 9999;
          background: rgba(2, 6, 23, 0.65); backdrop-filter: blur(3px);
          align-items: center; justify-content: center;
        }
        .backdrop.open { display: flex; }
        .modal {
          background: #0f172a; color: #f1f5f9; width: 92%; max-width: 380px;
          border-radius: 14px; border: 1px solid #1e293b; padding: 18px;
          box-shadow: 0 20px 40px rgba(0,0,0,0.5); font-size: 13px;
        }
        h3 { margin: 0 0 10px; font-size: 15px; display: flex; justify-content: space-between; }
        input {
          width: 100%; box-sizing: border-box; padding: 8px 10px; margin: 6px 0 10px;
          border-radius: 8px; border: 1px solid #334155; background: #1e293b; color: #fff;
        }
        button {
          padding: 8px 12px; border-radius: 8px; border: none; cursor: pointer;
          font-weight: 600; font-size: 12px; background: #2563eb; color: #fff;
        }
        button.sec { background: #334155; color: #e2e8f0; }
        button.danger { background: #991b1b; }
        .row { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 8px; }
        .box { background: #1e293b; padding: 10px; border-radius: 8px; margin: 10px 0; }
        .pin-alert { background: #064e3b; border: 1px solid #10b981; padding: 10px; border-radius: 8px; margin: 10px 0; }
        .muted { color: #94a3b8; font-size: 11px; }
        a { color: #38bdf8; text-decoration: none; }
        ul { margin: 6px 0 0; padding-left: 16px; }
        li { margin-bottom: 4px; }
      </style>
      <button class="pill" id="tm-pill"><span class="dot" id="tm-dot"></span><span id="tm-label">Sync</span></button>
      <div class="backdrop" id="tm-backdrop">
        <div class="modal" id="tm-modal"></div>
      </div>
    `;

    shadowRoot.getElementById('tm-pill').onclick = () => openModal();
    shadowRoot.getElementById('tm-backdrop').onclick = (e) => {
      if (e.target.id === 'tm-backdrop') closeModal();
    };
  }

  function updateBadgeStatus(status) {
    const dot = shadowRoot?.getElementById('tm-dot');
    if (dot) dot.className = 'dot ' + status;
  }

  function renderUI() {
    if (!shadowRoot) return;
    const label = shadowRoot.getElementById('tm-label');
    const dot = shadowRoot.getElementById('tm-dot');
    if (state.currentUser) {
      label.textContent = `@${state.currentUser.alias}`;
      dot.className = 'dot ok';
    } else {
      label.textContent = 'Perfil';
      dot.className = 'dot';
    }
  }

  function openModal(newPinInfo = null) {
    const backdrop = shadowRoot.getElementById('tm-backdrop');
    const modal = shadowRoot.getElementById('tm-modal');
    backdrop.classList.add('open');

    if (!state.currentUser) {
      modal.innerHTML = `
        <h3><span>Identidad rápida (Sin datos)</span><button class="sec" id="tm-close">✕</button></h3>
        <p class="muted">Crea un alias anónimo y el sistema te dará un PIN de 6 dígitos (cifrado con SHA-256) para sincronizar dónde te quedaste y tus tests.</p>
        <input id="tm-alias" placeholder="Tu alias (ej. manuel, hugo...)" maxlength="20" />
        <input id="tm-pin" type="password" inputmode="numeric" maxlength="6" placeholder="PIN de 6 dígitos (solo si ya tienes cuenta)" />
        <div id="tm-err" style="color:#f87171;font-size:12px;"></div>
        <div class="row">
          <button id="tm-login">Entrar con PIN</button>
          <button class="sec" id="tm-reg">Crear alias y generar PIN</button>
        </div>
      `;
      modal.querySelector('#tm-close').onclick = closeModal;
      modal.querySelector('#tm-login').onclick = async () => {
        try {
          await login(modal.querySelector('#tm-alias').value, modal.querySelector('#tm-pin').value);
          openModal();
        } catch (e) { modal.querySelector('#tm-err').textContent = e.message; }
      };
      modal.querySelector('#tm-reg').onclick = async () => {
        try {
          const info = await register(modal.querySelector('#tm-alias').value);
          openModal(info);
        } catch (e) { modal.querySelector('#tm-err').textContent = e.message; }
      };
      return;
    }

    const rec = getUserRecord();
    const bm = rec?.core?.bookmark;
    const hist = (rec?.core?.history || []).slice(0, 5);

    modal.innerHTML = `
      <h3><span>👤 @${state.currentUser.alias}</span><button class="sec" id="tm-close">✕</button></h3>
      ${newPinInfo ? `
        <div class="pin-alert">
          <strong>¡Guarda tu PIN de 6 dígitos!</strong><br>
          Tu clave es: <code style="font-size:16px;font-weight:bold;">${newPinInfo.plainPin}</code><br>
          <span class="muted">No se puede recuperar porque solo guardamos su hash SHA-256.</span>
        </div>
      ` : ''}
      <div class="box">
        <strong>📍 Punto guardado:</strong><br>
        ${bm ? `<a href="${bm.url}" id="tm-go-bm">${bm.title}</a> <span class="muted">(scroll ${bm.scroll}px)</span>` : '<span class="muted">Aún no has marcado ningún tema.</span>'}
        <div class="row">
          <button id="tm-save-bm">Marcar aquí donde me quedé</button>
        </div>
      </div>
      <div class="box">
        <strong>🕒 Últimos temas vistos:</strong>
        <ul>${hist.map(h => `<li><a href="${h.url}">${h.title}</a></li>`).join('') || '<li class="muted">Sin historial</li>'}</ul>
      </div>
      <div class="row" style="justify-content:space-between;">
        <button class="danger" id="tm-logout">Cerrar sesión</button>
      </div>
    `;

    modal.querySelector('#tm-close').onclick = closeModal;
    modal.querySelector('#tm-save-bm').onclick = () => {
      saveBookmark();
      openModal();
    };
    const goBm = modal.querySelector('#tm-go-bm');
    if (goBm && bm && (location.pathname + location.search) === bm.url) {
      goBm.onclick = (e) => {
        e.preventDefault();
        window.scrollTo({ top: bm.scroll, behavior: 'smooth' });
        closeModal();
      };
    }
    modal.querySelector('#tm-logout').onclick = () => {
      logout();
      openModal();
    };
  }

  function closeModal() {
    shadowRoot.getElementById('tm-backdrop').classList.remove('open');
  }

  // --- FLUSH AL SALIR DE PÁGINA / CAMBIAR PESTAÑA ---
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden' && state.hasPendingPush) {
      flushPush({ useKeepalive: true });
    }
  });

  window.addEventListener('pagehide', () => {
    if (state.hasPendingPush) {
      flushPush({ useKeepalive: true });
    }
  });

  // --- EXPOSICIÓN GLOBAL PARA PLUGINS ---
  window.TestMasterUser = {
    getProfile: getPublicProfile,
    getPluginData,
    setPluginData,
    logSearch,
    saveBookmark,
    syncNow: syncPull
  };

  // --- ARRANQUE ---
  function initAll() {
    injectUI();
    startRouteWatcher();
    syncPull();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initAll);
  } else {
    initAll();
  }
})();
