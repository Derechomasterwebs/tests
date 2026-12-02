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

  const isStandalone =
    window.matchMedia('(display-mode: standalone)').matches ||
    window.matchMedia('(display-mode: window-controls-overlay)').matches ||
    window.navigator.standalone === true ||
    document.referrer.includes('android-app://') ||
    typeof window.Windows !== 'undefined';

  const isWindows = /Windows NT/i.test(navigator.userAgent);
  const isAndroid = /Android/i.test(navigator.userAgent);
  const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) && !window.MSStream;

  const SYNC_COOLDOWN_MS = 10 * 60 * 1000; // 10 minutos entre comprobaciones automáticas
  let deferredInstallPrompt = null;
  let realOnline = navigator.onLine;
  let pingInFlight = null;
  let badgeApi = null;

  async function initServiceWorker() {
    if (!('serviceWorker' in navigator)) return null;
    try {
      const registration = await navigator.serviceWorker.register('/sw.js', { scope: '/' });

      if (isStandalone) {
        // Evita que el sistema limpie la caché offline si escasea espacio en disco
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

  function formatSyncDate(isoString) {
    const d = isoString ? new Date(isoString) : new Date();
    const dia = String(d.getDate()).padStart(2, '0');
    const mes = String(d.getMonth() + 1).padStart(2, '0');
    const hora = String(d.getHours()).padStart(2, '0');
    const min = String(d.getMinutes()).padStart(2, '0');
    return `${dia}/${mes} ${hora}:${min}`;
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

    // Si ya está al 100%, evitar comprobar en cada cambio de página dentro del margen de 10 min
    if (!force && !bypassCooldown && savedPct === '100' && now - lastCheck < SYNC_COOLDOWN_MS) {
      return;
    }

    sessionStorage.setItem('tm_last_check_ts', String(now));

    try {
      const reg = await navigator.serviceWorker.ready;
      const target = navigator.serviceWorker.controller || reg.active;
      if (target) {
        target.postMessage({ type: 'TM_CHECK_UPDATES', force, turbo: document.hidden });
      }
    } catch (_) {}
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
        triggerUpdateCheck(false, true);
      }
    }
    return true;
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

    let pinnedMode = false; // true = descarga en curso o error; false = se oculta tras holdMs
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

      // Si es una comprobación silenciosa sin cambios y estaba oculto, no molestar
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

    // Reaparece suavemente al acercar el ratón al borde superior sin tapar controles al estudiar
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

  function mountInstallButton() {
    if (isStandalone) return;
    if (!isWindows && !isAndroid && !isIOS) return;

    const btn = document.createElement('button');
    btn.id = 'tm-install-app-btn';
    btn.type = 'button';
    btn.textContent = isWindows ? '⬇ Instalar App Windows' : '⬇ Instalar App';

    Object.assign(btn.style, {
      position: 'fixed',
      bottom: '54px',
      left: '14px',
      zIndex: '9995',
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

    document.body.appendChild(btn);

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
      const { badge, setState } = badgeApi;
      let reconnectTimer = null;

      if ('serviceWorker' in navigator) {
        navigator.serviceWorker.addEventListener('message', (event) => {
          const data = event.data;
          if (!data) return;

          if (data.type === 'TM_SYNC_PROGRESS') {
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
              !hasUpdates // Si no hubo cambios y estaba oculto, actualiza el texto sin bajar el cartel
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

      // Transiciones de red suaves + ping real periódico anti lie-fi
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

      // Latido real cada 20 s si está sin conexión (recuperación automática) y cada 60 s si está online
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

      // Modo turbo automático al minimizar, cambiar de ventana o cerrar la app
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

      // Pedir permiso de notificaciones solo tras el primer gesto del usuario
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
        const isUp = await verifyAndRecoverNetwork(false);
        if (isUp) {
          setTimeout(() => triggerUpdateCheck(false, false), 1500);
        }
        setInterval(() => {
          if (realOnline) triggerUpdateCheck(false, false);
        }, SYNC_COOLDOWN_MS);
      }
    }, isStandalone ? 200 : 1200);
  });
})();
