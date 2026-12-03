(function () {
  function injectDynamicManifest() {
    const origin = window.location.origin;
    const manifestData = {
      name: 'bcloud portal',
      short_name: 'bcloud portal',
      description: 'Apuntes jurídicos, leyes consolidadas del BOE y simulador de tests offline.',
      start_url: origin + '/index.html',
      scope: origin + '/',
      display: 'standalone',
      background_color: '#ffffff',
      theme_color: '#111111',
      orientation: 'any',
      icons: [
        {
          src: origin + '/icons/android/launchericon-192x192.png',
          sizes: '192x192',
          type: 'image/png',
          purpose: 'any maskable'
        },
        {
          src: origin + '/icons/android/launchericon-512x512.png',
          sizes: '512x512',
          type: 'image/png',
          purpose: 'any maskable'
        },
        {
          src: origin + '/icons/windows/Square150x150Logo.scale-100.png',
          sizes: '150x150',
          type: 'image/png'
        },
        {
          src: origin + '/icons/windows/Square44x44Logo.targetsize-256.png',
          sizes: '256x256',
          type: 'image/png'
        },
        {
          src: origin + '/icons/ios/1024.png',
          sizes: '1024x1024',
          type: 'image/png'
        }
      ]
    };

    const blob = new Blob([JSON.stringify(manifestData)], { type: 'application/manifest+json' });
    const manifestUrl = URL.createObjectURL(blob);

    let link = document.querySelector('link[rel="manifest"]');
    if (!link) {
      link = document.createElement('link');
      link.rel = 'manifest';
      document.head.appendChild(link);
    }
    link.href = manifestUrl;
  }

  injectDynamicManifest();

  const isStoreApp = window.__BCLOUD_STORE_APP__ === true;
  const isStandalone =
    isStoreApp ||
    window.matchMedia('(display-mode: standalone)').matches ||
    window.matchMedia('(display-mode: window-controls-overlay)').matches ||
    window.navigator.standalone === true ||
    document.referrer.includes('android-app://') ||
    typeof window.Windows !== 'undefined';

  const isIndexPage =
    window.location.pathname === '/' ||
    window.location.pathname === '/index.html' ||
    window.location.pathname.endsWith('/index.html');

  const isWindows = /Windows NT/i.test(navigator.userAgent);
  const isAndroid = /Android/i.test(navigator.userAgent);
  const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) && !window.MSStream;

  const SYNC_COOLDOWN_MS = 10 * 60 * 1000; // 10 minutos entre comprobaciones automáticas
  const TWO_DAYS_MS = 2 * 24 * 60 * 60 * 1000;
  const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

  let deferredInstallPrompt = null;
  let realOnline = navigator.onLine;
  let pingInFlight = null;
  let badgeApi = null;
  let notifCenterApi = null;

  async function waitForServiceWorkerActivation(registration) {
    const worker = registration.installing || registration.waiting;
    if (!worker || worker.state === 'activated') return;

    await new Promise((resolve, reject) => {
      const onStateChange = () => {
        if (worker.state === 'activated') {
          worker.removeEventListener('statechange', onStateChange);
          resolve();
        } else if (worker.state === 'redundant') {
          worker.removeEventListener('statechange', onStateChange);
          reject(new Error('La actualización del Service Worker fue descartada'));
        }
      };

      worker.addEventListener('statechange', onStateChange);
      onStateChange();
    });
  }

  async function initServiceWorker() {
    if (!('serviceWorker' in navigator)) return null;
    try {
      const registrationOptions = { scope: '/' };
      if (isStoreApp) registrationOptions.updateViaCache = 'none';
      const registration = await navigator.serviceWorker.register('/sw.js', registrationOptions);

      if (isStoreApp) {
        try {
          await registration.update();
          await waitForServiceWorkerActivation(registration);
        } catch (err) {
          console.warn('[TestMaster PWA] No se pudo comprobar la versión más reciente del SW:', err);
        }
      }

      if (isStandalone) {
        if (navigator.storage && navigator.storage.persist) {
          navigator.storage.persist().catch(() => {});
        }

        if ('periodicSync' in registration) {
          try {
            const status = await navigator.permissions.query({ name: 'periodic-background-sync' });
            if (status.state === 'granted') {
              await registration.periodicSync.register('testmaster-bg-sync', {
                minInterval: 2 * 60 * 60 * 1000
              });
            }
          } catch (_) {}
        }
      }

      return registration;
    } catch (err) {
      console.warn('[TestMaster PWA] Error registrando SW:', err);
      return null;
    }
  }

  async function postToSw(payload) {
    if (!('serviceWorker' in navigator)) return;
    try {
      const reg = await navigator.serviceWorker.ready;
      const target = navigator.serviceWorker.controller || reg.active;
      if (target) target.postMessage(payload);
    } catch (_) {}
  }

  function formatSyncDate(isoString) {
    const d = isoString ? new Date(isoString) : new Date();
    const dia = String(d.getDate()).padStart(2, '0');
    const mes = String(d.getMonth() + 1).padStart(2, '0');
    const hora = String(d.getHours()).padStart(2, '0');
    const min = String(d.getMinutes()).padStart(2, '0');
    return `${dia}/${mes} ${hora}:${min}`;
  }

  function formatRelativeTime(ts) {
    const diffMs = Date.now() - ts;
    const min = Math.floor(diffMs / 60000);
    if (min < 1) return 'ahora';
    if (min < 60) return `hace ${min} min`;
    const hrs = Math.floor(min / 60);
    if (hrs < 24) return `hace ${hrs} h`;
    const days = Math.floor(hrs / 24);
    if (days === 1) return 'ayer';
    if (days < 7) return `hace ${days} días`;
    return formatSyncDate(new Date(ts).toISOString());
  }

  function formatOfflineBadge() {
    const saved = localStorage.getItem('tm_last_sync_str');
    const pct = localStorage.getItem('tm_last_sync_pct') || '0';
    return saved
      ? `App · Modo avión (${pct}% · Act. ${saved})`
      : pct !== '0'
        ? `App · Sin conexión (${pct}%)`
        : 'App · Sin conexión';
  }

  // Ping real contra el servidor (HEAD sin caché; sw.js ignora HEAD y /offline-manifest.js)
  function checkRealConnectivity() {
    if (pingInFlight) return pingInFlight;

    pingInFlight = (async () => {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 3500);
      try {
        const res = await fetch(`/offline-manifest.js?ping=${Date.now()}`, {
          method: 'HEAD',
          cache: 'no-store',
          signal: ctrl.signal
        });
        clearTimeout(timer);
        return res.ok;
      } catch (_) {
        clearTimeout(timer);
        return false;
      } finally {
        pingInFlight = null;
      }
    })();

    return pingInFlight;
  }

  function setSwTurboMode(enabled, ensureSync = false) {
    if (!('serviceWorker' in navigator)) return;
    const target = navigator.serviceWorker.controller;
    if (target) {
      target.postMessage({ type: 'TM_SET_TURBO', enabled, ensureSync });
    }
  }

  async function triggerUpdateCheck(force = false, bypassCooldown = false) {
    if (!isStandalone || !('serviceWorker' in navigator)) return;
    if (!force && !bypassCooldown && document.hidden) return;
    if (!force && !realOnline) return;

    const savedPct = localStorage.getItem('tm_last_sync_pct');
    const lastCheck = Number(sessionStorage.getItem('tm_last_check_ts') || '0');
    const now = Date.now();

    if (!force && !bypassCooldown && savedPct === '100' && now - lastCheck < SYNC_COOLDOWN_MS) {
      return;
    }

    sessionStorage.setItem('tm_last_check_ts', String(now));
    await postToSw({ type: 'TM_CHECK_UPDATES', force, turbo: document.hidden });
  }

  async function verifyAndRecoverNetwork(triggerSyncOnRecover = true) {
    if (!isStandalone || document.hidden) return realOnline;

    const isUp = await checkRealConnectivity();
    const wasOffline = !realOnline;
    realOnline = isUp;

    if (!isUp) {
      if (!wasOffline && badgeApi) {
        badgeApi.setState(formatOfflineBadge(), 'offline', false, 4000);
      }
      return false;
    }

    if (wasOffline) {
      if (badgeApi) {
        const saved = localStorage.getItem('tm_last_sync_str');
        const pct = localStorage.getItem('tm_last_sync_pct') || '100';
        badgeApi.setState(
          saved ? `App · Conectado (${pct}% · Act. ${saved})` : 'App · Conectado',
          'normal',
          false,
          2800
        );
      }
      if (triggerSyncOnRecover) {
        triggerUpdateCheck(isStoreApp, true);
      }
    }
    return true;
  }

  function isPageDark() {
    try {
      const bg = getComputedStyle(document.body).backgroundColor || '';
      const m = bg.match(/\d+/g);
      if (m && m.length >= 3) {
        const r = Number(m[0]);
        const g = Number(m[1]);
        const b = Number(m[2]);
        const a = m.length >= 4 ? Number(m[3]) : 1;
        if (a > 0) {
          return (0.299 * r + 0.587 * g + 0.114 * b) < 128;
        }
      }
    } catch (_) {}
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
  }

  function mountDiscreetStatusBadge() {
    const style = document.createElement('style');
    style.textContent = `
      #tm-pwa-status {
        position: fixed;
        top: 6px;
        left: 50%;
        transform: translate(-50%, -140%);
        opacity: 0;
        pointer-events: none;
        z-index: 9990;
        font-family: system-ui, -apple-system, sans-serif;
        font-size: 11px;
        line-height: 1.2;
        color: #555;
        background: rgba(255, 255, 255, 0.94);
        backdrop-filter: blur(8px);
        padding: 4px 11px;
        border-radius: 999px;
        border: 1px solid rgba(0, 0, 0, 0.12);
        box-shadow: 0 3px 10px rgba(0, 0, 0, 0.12);
        transition: transform 0.22s ease, opacity 0.22s ease;
        user-select: none;
        cursor: pointer;
        white-space: nowrap;
      }
      #tm-pwa-status.tm-visible {
        transform: translate(-50%, 0);
        opacity: 0.92;
        pointer-events: auto;
      }
      #tm-pwa-status.tm-visible:hover {
        opacity: 1;
      }
      #tm-pwa-status.tm-offline {
        background: rgba(254, 243, 199, 0.95);
        color: #92400e;
        border-color: rgba(217, 119, 6, 0.3);
      }
      #tm-pwa-status.tm-error {
        background: rgba(254, 226, 226, 0.95);
        color: #991b1b;
        border-color: rgba(220, 38, 38, 0.3);
      }
      @media print {
        #tm-pwa-status { display: none !important; }
      }
    `;
    document.head.appendChild(style);

    const badge = document.createElement('div');
    badge.id = 'tm-pwa-status';
    badge.title = 'Clic para comprobar actualizaciones de apuntes y leyes ahora';

    let pinnedMode = false;
    let hideTimer = null;
    let hoverZoneActive = false;
    let hoveringBadge = false;

    function scheduleHide(delayMs) {
      if (hideTimer) clearTimeout(hideTimer);
      if (pinnedMode || hoverZoneActive || hoveringBadge) return;
      hideTimer = setTimeout(() => {
        if (!pinnedMode && !hoverZoneActive && !hoveringBadge) {
          badge.classList.remove('tm-visible');
        }
      }, delayMs);
    }

    function setState(text, mode = 'normal', pin = false, holdMs = 3000, silent = false) {
      const wasPinned = pinnedMode;
      pinnedMode = pin;
      badge.textContent = text;
      badge.classList.remove('tm-offline', 'tm-error');
      if (mode === 'offline') badge.classList.add('tm-offline');
      if (mode === 'error') badge.classList.add('tm-error');

      if (silent && !wasPinned && !pin && !hoverZoneActive && !hoveringBadge) {
        return;
      }

      if (hideTimer) clearTimeout(hideTimer);
      badge.classList.add('tm-visible');
      if (!pin) {
        scheduleHide(holdMs);
      }
    }

    badge.addEventListener('mouseenter', () => {
      hoveringBadge = true;
      if (hideTimer) clearTimeout(hideTimer);
      badge.classList.add('tm-visible');
    });

    badge.addEventListener('mouseleave', () => {
      hoveringBadge = false;
      scheduleHide(500);
    });

    document.addEventListener(
      'mousemove',
      (e) => {
        if (e.clientY <= 28) {
          if (!hoverZoneActive) {
            hoverZoneActive = true;
            if (hideTimer) clearTimeout(hideTimer);
            badge.classList.add('tm-visible');
          }
        } else if (hoverZoneActive && e.clientY > 44) {
          hoverZoneActive = false;
          scheduleHide(500);
        }
      },
      { passive: true }
    );

    const savedTime = localStorage.getItem('tm_last_sync_str');
    const savedPct = localStorage.getItem('tm_last_sync_pct');
    if (!navigator.onLine) {
      setState(formatOfflineBadge(), 'offline', false, 4000);
    } else if (savedTime && savedPct) {
      setState(`App · ${savedPct}% offline · Act. ${savedTime}`, 'normal', false, 2200);
    } else {
      setState('App · Preparando offline...', 'normal', true);
    }

    badge.addEventListener('click', async () => {
      if ('Notification' in window && Notification.permission === 'default') {
        Notification.requestPermission();
      }
      setState('App · Comprobando conexión...', 'normal', true);
      const ok = await checkRealConnectivity();
      realOnline = ok;
      if (!ok) {
        setState(formatOfflineBadge(), 'offline', false, 4000);
        return;
      }
      setState('App · Comprobando cambios...', 'normal', true);
      triggerUpdateCheck(true, true);
    });

    document.body.appendChild(badge);
    return { badge, setState };
  }

  // Historial de notificaciones de apuntes y leyes (solo en index.html y modo App)
  function mountNotificationCenter() {
    const style = document.createElement('style');
    style.textContent = `
      #tm-notif-wrap {
        position: fixed;
        top: 16px;
        left: 16px;
        z-index: 9985;
        font-family: system-ui, -apple-system, sans-serif;
      }
      #tm-notif-btn {
        position: relative;
        width: 38px;
        height: 38px;
        border-radius: 50%;
        border: 1px solid rgba(15, 23, 42, 0.14);
        background: rgba(255, 255, 255, 0.9);
        color: #1e293b;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        cursor: pointer;
        backdrop-filter: blur(8px);
        box-shadow: 0 2px 8px rgba(0, 0, 0, 0.12);
        transition: transform 0.15s ease, background 0.2s ease, border-color 0.2s ease;
        padding: 0;
      }
      #tm-notif-btn:hover {
        transform: scale(1.05);
      }
      #tm-notif-wrap.tm-dark #tm-notif-btn {
        background: rgba(20, 29, 46, 0.85);
        color: #e2e8f0;
        border-color: rgba(255, 255, 255, 0.14);
      }
      #tm-notif-badge {
        position: absolute;
        top: -3px;
        right: -3px;
        min-width: 17px;
        height: 17px;
        padding: 0 4px;
        border-radius: 999px;
        background: #2563eb;
        color: #ffffff;
        font-size: 10px;
        font-weight: 700;
        line-height: 17px;
        text-align: center;
        box-shadow: 0 1px 4px rgba(0, 0, 0, 0.35);
        display: none;
      }
      #tm-notif-panel {
        position: absolute;
        top: 46px;
        left: 0;
        width: min(340px, calc(100vw - 32px));
        max-height: 70vh;
        display: none;
        flex-direction: column;
        border-radius: 12px;
        background: rgba(255, 255, 255, 0.97);
        color: #0f172a;
        border: 1px solid rgba(15, 23, 42, 0.12);
        box-shadow: 0 12px 32px rgba(0, 0, 0, 0.22);
        backdrop-filter: blur(12px);
        overflow: hidden;
      }
      #tm-notif-wrap.tm-dark #tm-notif-panel {
        background: rgba(17, 25, 40, 0.96);
        color: #e2e8f0;
        border-color: rgba(255, 255, 255, 0.12);
        box-shadow: 0 12px 36px rgba(0, 0, 0, 0.5);
      }
      #tm-notif-panel.tm-open {
        display: flex;
      }
      .tm-notif-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 10px 13px;
        border-bottom: 1px solid rgba(148, 163, 184, 0.2);
        font-size: 12px;
        font-weight: 700;
      }
      .tm-notif-head-actions {
        display: flex;
        gap: 8px;
      }
      .tm-notif-action {
        background: none;
        border: none;
        padding: 2px 4px;
        font-size: 11px;
        color: #3b82f6;
        cursor: pointer;
        border-radius: 4px;
      }
      .tm-notif-action:hover {
        text-decoration: underline;
      }
      .tm-notif-body {
        overflow-y: auto;
        padding: 6px;
      }
      .tm-notif-empty {
        padding: 18px 12px;
        text-align: center;
        font-size: 12px;
        opacity: 0.7;
      }
      .tm-notif-item {
        display: flex;
        flex-direction: column;
        gap: 3px;
        padding: 8px 10px;
        border-radius: 8px;
        text-decoration: none;
        color: inherit;
        transition: background 0.15s ease;
      }
      .tm-notif-item:hover {
        background: rgba(59, 130, 246, 0.12);
      }
      .tm-notif-item.tm-unread {
        background: rgba(59, 130, 246, 0.08);
      }
      .tm-notif-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
      }
      .tm-notif-tag {
        font-size: 10px;
        font-weight: 700;
        padding: 1px 6px;
        border-radius: 999px;
        text-transform: uppercase;
        letter-spacing: 0.02em;
      }
      .tm-tag-leyes {
        background: rgba(245, 158, 11, 0.18);
        color: #d97706;
      }
      #tm-notif-wrap.tm-dark .tm-tag-leyes {
        color: #fbbf24;
      }
      .tm-tag-apuntes {
        background: rgba(59, 130, 246, 0.18);
        color: #2563eb;
      }
      #tm-notif-wrap.tm-dark .tm-tag-apuntes {
        color: #60a5fa;
      }
      .tm-notif-time {
        font-size: 10px;
        opacity: 0.65;
        white-space: nowrap;
      }
      .tm-notif-label {
        font-size: 12px;
        font-weight: 500;
        line-height: 1.3;
        word-break: break-word;
      }
      .tm-notif-older-toggle {
        width: 100%;
        margin-top: 4px;
        padding: 7px 10px;
        background: rgba(148, 163, 184, 0.12);
        border: none;
        border-radius: 8px;
        color: inherit;
        font-size: 11px;
        font-weight: 600;
        cursor: pointer;
        text-align: center;
      }
      .tm-notif-older-toggle:hover {
        background: rgba(148, 163, 184, 0.22);
      }
      .tm-notif-older-list {
        display: none;
        margin-top: 4px;
        padding-top: 4px;
        border-top: 1px dashed rgba(148, 163, 184, 0.25);
      }
      .tm-notif-older-list.tm-show {
        display: block;
      }
      @media print {
        #tm-notif-wrap { display: none !important; }
      }
    `;
    document.head.appendChild(style);

    const wrap = document.createElement('div');
    wrap.id = 'tm-notif-wrap';

    const btn = document.createElement('button');
    btn.id = 'tm-notif-btn';
    btn.type = 'button';
    btn.title = 'Novedades en apuntes y leyes del BOE';
    btn.setAttribute('aria-label', 'Historial de cambios en apuntes y leyes');
    btn.innerHTML =
      '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
      '<path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"></path>' +
      '<path d="M13.73 21a2 2 0 0 1-3.46 0"></path>' +
      '</svg>';

    const unreadBadge = document.createElement('span');
    unreadBadge.id = 'tm-notif-badge';
    btn.appendChild(unreadBadge);

    const panel = document.createElement('div');
    panel.id = 'tm-notif-panel';

    const head = document.createElement('div');
    head.className = 'tm-notif-head';
    const titleSpan = document.createElement('span');
    titleSpan.textContent = 'Actualizaciones (30 días)';
    const actions = document.createElement('div');
    actions.className = 'tm-notif-head-actions';

    const clearBtn = document.createElement('button');
    clearBtn.type = 'button';
    clearBtn.className = 'tm-notif-action';
    clearBtn.textContent = 'Limpiar';
    clearBtn.addEventListener('click', () => {
      postToSw({ type: 'TM_CLEAR_NOTIF_HISTORY' });
    });

    actions.appendChild(clearBtn);
    head.appendChild(titleSpan);
    head.appendChild(actions);

    const body = document.createElement('div');
    body.className = 'tm-notif-body';

    panel.appendChild(head);
    panel.appendChild(body);
    wrap.appendChild(btn);
    wrap.appendChild(panel);
    document.body.appendChild(wrap);

    let currentItems = [];
    let isOpen = false;
    let lastReadBeforeOpen = Number(localStorage.getItem('tm_notif_last_read') || '0');

    function syncTheme() {
      wrap.classList.toggle('tm-dark', isPageDark());
    }
    syncTheme();

    const themeObserver = new MutationObserver(syncTheme);
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'data-theme', 'style']
    });
    themeObserver.observe(document.body, {
      attributes: true,
      attributeFilter: ['class', 'data-theme', 'style']
    });

    function buildEntryElement(item, unreadCutoff) {
      const a = document.createElement('a');
      a.className = 'tm-notif-item';
      if (item.timestamp > unreadCutoff) {
        a.classList.add('tm-unread');
      }
      a.href = typeof item.url === 'string' && item.url.startsWith('/') ? item.url : '/index.html';

      const row = document.createElement('div');
      row.className = 'tm-notif-row';

      const tag = document.createElement('span');
      const isLey = item.type === 'leyes';
      tag.className = `tm-notif-tag ${isLey ? 'tm-tag-leyes' : 'tm-tag-apuntes'}`;
      tag.textContent = `${isLey ? 'BOE' : 'Apuntes'} · ${item.isNew ? 'Nuevo' : 'Act.'}`;

      const time = document.createElement('span');
      time.className = 'tm-notif-time';
      time.textContent = formatRelativeTime(item.timestamp);
      time.title = formatSyncDate(new Date(item.timestamp).toISOString());

      row.appendChild(tag);
      row.appendChild(time);

      const label = document.createElement('div');
      label.className = 'tm-notif-label';
      label.textContent = item.label || 'Documento actualizado';

      a.appendChild(row);
      a.appendChild(label);
      return a;
    }

    function updateUnreadBadge() {
      const lastRead = Number(localStorage.getItem('tm_notif_last_read') || '0');
      const unreadCount = currentItems.filter((it) => it.timestamp > lastRead).length;
      if (unreadCount > 0 && !isOpen) {
        unreadBadge.textContent = unreadCount > 9 ? '9+' : String(unreadCount);
        unreadBadge.style.display = 'inline-block';
      } else {
        unreadBadge.style.display = 'none';
      }
    }

    function render(items) {
      const now = Date.now();
      currentItems = Array.isArray(items)
        ? items.filter((it) => it && typeof it.timestamp === 'number' && now - it.timestamp <= THIRTY_DAYS_MS)
        : [];

      updateUnreadBadge();
      clearBtn.style.display = currentItems.length > 0 ? 'inline-block' : 'none';

      body.textContent = '';
      if (currentItems.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'tm-notif-empty';
        empty.textContent = 'Sin cambios recientes en apuntes ni leyes en los últimos 30 días.';
        body.appendChild(empty);
        return;
      }

      const recent = [];
      const older = [];
      for (let i = 0; i < currentItems.length; i++) {
        const it = currentItems[i];
        if (now - it.timestamp <= TWO_DAYS_MS) {
          recent.push(it);
        } else {
          older.push(it);
        }
      }

      const cutoff = isOpen ? lastReadBeforeOpen : Number(localStorage.getItem('tm_notif_last_read') || '0');

      if (recent.length > 0) {
        for (let i = 0; i < recent.length; i++) {
          body.appendChild(buildEntryElement(recent[i], cutoff));
        }
      } else {
        const emptyRecent = document.createElement('div');
        emptyRecent.className = 'tm-notif-empty';
        emptyRecent.textContent = 'Sin novedades en las últimas 48 horas.';
        body.appendChild(emptyRecent);
      }

      if (older.length > 0) {
        const olderBtn = document.createElement('button');
        olderBtn.type = 'button';
        olderBtn.className = 'tm-notif-older-toggle';
        olderBtn.textContent = `Ver antiguas (${older.length})`;

        const olderList = document.createElement('div');
        olderList.className = 'tm-notif-older-list';
        for (let i = 0; i < older.length; i++) {
          olderList.appendChild(buildEntryElement(older[i], cutoff));
        }

        olderBtn.addEventListener('click', () => {
          const showing = olderList.classList.toggle('tm-show');
          olderBtn.textContent = showing
            ? `Ocultar antiguas (${older.length})`
            : `Ver antiguas (${older.length})`;
        });

        body.appendChild(olderBtn);
        body.appendChild(olderList);
      }
    }

    function togglePanel(forceState) {
      isOpen = typeof forceState === 'boolean' ? forceState : !isOpen;
      panel.classList.toggle('tm-open', isOpen);
      if (isOpen) {
        syncTheme();
        lastReadBeforeOpen = Number(localStorage.getItem('tm_notif_last_read') || '0');
        localStorage.setItem('tm_notif_last_read', String(Date.now()));
        render(currentItems);
      } else {
        updateUnreadBadge();
      }
    }

    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      togglePanel();
    });

    document.addEventListener('click', (e) => {
      if (isOpen && !wrap.contains(e.target)) {
        togglePanel(false);
      }
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && isOpen) {
        togglePanel(false);
      }
    });

    render([]);
    return { setItems: render };
  }

  function mountInstallButton() {
    if (isStandalone) return;
    if (!isWindows && !isAndroid && !isIOS) return;

    const isReaderPage = /\/(?:apuntes|leyes)\.html$/.test(window.location.pathname);
    const headerActions = isReaderPage && document.querySelector('.header-actions');
    const btn = document.createElement('button');
    btn.id = 'tm-install-app-btn';
    btn.type = 'button';
    btn.textContent = isWindows ? '⬇ Instalar App Windows' : '⬇ Instalar App';

    Object.assign(btn.style, {
      position: headerActions ? 'static' : 'fixed',
      bottom: headerActions ? 'auto' : '54px',
      left: headerActions ? 'auto' : '14px',
      zIndex: headerActions ? 'auto' : '9995',
      flexShrink: '0',
      whiteSpace: 'nowrap',
      background: '#111111',
      color: '#ffffff',
      border: '1px solid rgba(255,255,255,0.18)',
      borderRadius: '20px',
      padding: '7px 14px',
      fontSize: '12px',
      fontWeight: '600',
      fontFamily: 'system-ui, -apple-system, sans-serif',
      cursor: 'pointer',
      boxShadow: '0 3px 10px rgba(0,0,0,0.2)',
      display: isWindows || isIOS ? 'inline-flex' : 'none',
      alignItems: 'center',
      gap: '6px'
    });

    btn.addEventListener('click', async () => {
      if (deferredInstallPrompt) {
        deferredInstallPrompt.prompt();
        const choice = await deferredInstallPrompt.userChoice;
        if (choice.outcome === 'accepted') {
          btn.remove();
        }
        deferredInstallPrompt = null;
      } else if (isIOS) {
        alert('En Safari (iPhone/iPad): pulsa el botón Compartir (cuadrado con flecha) y selecciona "Añadir a pantalla de inicio".');
      } else if (isWindows) {
        window.open('ms-windows-store://pdp/?ProductId=9N15PBTH7GD5', '_blank');
      }
    });

    (headerActions || document.body).appendChild(btn);

    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      deferredInstallPrompt = e;
      btn.style.display = 'inline-flex';
    });

    window.addEventListener('appinstalled', () => {
      btn.remove();
      deferredInstallPrompt = null;
    });
  }

  // Montar interfaz ligera sin bloquear la carga inicial
  window.addEventListener('DOMContentLoaded', () => {
    if (isStandalone) {
      badgeApi = mountDiscreetStatusBadge();
      if (isIndexPage) {
        notifCenterApi = mountNotificationCenter();
      }

      const { badge, setState } = badgeApi;
      let reconnectTimer = null;

      if ('serviceWorker' in navigator) {
        navigator.serviceWorker.addEventListener('message', (event) => {
          const data = event.data;
          if (!data) return;

          if (data.type === 'TM_NOTIF_HISTORY') {
            if (notifCenterApi) notifCenterApi.setItems(data.items);
          } else if (data.type === 'TM_SYNC_PROGRESS') {
            setState(
              `App · Descargando ${data.percent}% (${data.cached}/${data.total})`,
              'normal',
              true
            );
            badge.title = `${data.cached} de ${data.total} archivos guardados en local`;
          } else if (data.type === 'TM_SYNC_DONE') {
            realOnline = true;
            const formatted = formatSyncDate(data.timestamp);
            const pct = typeof data.percent === 'number' ? data.percent : 100;
            localStorage.setItem('tm_last_sync_str', formatted);
            localStorage.setItem('tm_last_sync_pct', String(pct));
            const hasUpdates = data.updatedCount > 0;
            const suffix = hasUpdates ? ` (+${data.updatedCount})` : '';
            setState(
              `App · ${pct}% offline · Act. ${formatted}${suffix}`,
              'normal',
              false,
              3000,
              !hasUpdates
            );
            badge.title = `${data.cached}/${data.total} archivos listos sin conexión. Clic para buscar cambios.`;
          } else if (data.type === 'TM_SYNC_OFFLINE') {
            realOnline = false;
            if (typeof data.percent === 'number') {
              localStorage.setItem('tm_last_sync_pct', String(data.percent));
            }
            setState(formatOfflineBadge(), 'offline', false, 4000);
          } else if (data.type === 'TM_SYNC_ERROR') {
            verifyAndRecoverNetwork(false).then((isUp) => {
              if (isUp) {
                setState('App · Error al sincronizar (clic para reintentar)', 'error', true);
              }
            });
          }
        });
      }

      window.addEventListener('offline', () => {
        if (reconnectTimer) clearTimeout(reconnectTimer);
        realOnline = false;
        setState(formatOfflineBadge(), 'offline', false, 4000);
      });

      window.addEventListener('online', () => {
        if (reconnectTimer) clearTimeout(reconnectTimer);
        setState('App · Reconectando...', 'normal', true);
        reconnectTimer = setTimeout(() => {
          verifyAndRecoverNetwork(true);
        }, 1800);
      });

      setInterval(() => {
        if (!document.hidden && !realOnline) {
          verifyAndRecoverNetwork(true);
        }
      }, 20000);

      setInterval(() => {
        if (!document.hidden && realOnline) {
          verifyAndRecoverNetwork(false);
        }
      }, 60000);

      document.addEventListener('visibilitychange', () => {
        const pending = localStorage.getItem('tm_last_sync_pct') !== '100';
        setSwTurboMode(document.hidden, document.hidden && pending && realOnline);
        if (!document.hidden) {
          verifyAndRecoverNetwork(true);
        }
      });

      window.addEventListener('pagehide', () => {
        const pending = localStorage.getItem('tm_last_sync_pct') !== '100';
        setSwTurboMode(true, pending && realOnline);
      });

      if ('Notification' in window && Notification.permission === 'default') {
        document.addEventListener(
          'click',
          () => {
            if (Notification.permission === 'default') Notification.requestPermission();
          },
          { once: true }
        );
      }
    } else {
      mountInstallButton();
    }
  });

  // Registrar el SW únicamente después de que la página haya terminado de cargar por completo
  window.addEventListener('load', () => {
    setTimeout(async () => {
      await initServiceWorker();
      if (isStandalone) {
        if (isIndexPage) {
          postToSw({ type: 'TM_GET_NOTIF_HISTORY' });
        }
        if (isStoreApp) {
          triggerUpdateCheck(true, true);
        } else {
          const isUp = await verifyAndRecoverNetwork(false);
          if (isUp) {
            setTimeout(() => triggerUpdateCheck(false, false), 1500);
          }
        }
        setInterval(() => {
          if (realOnline) triggerUpdateCheck(false, false);
        }, SYNC_COOLDOWN_MS);
      }
    }, isStandalone ? 200 : 1200);
  });
})();
