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
    window.navigator.standalone === true ||
    document.referrer.includes('android-app://');

  const isWindows = /Windows NT/i.test(navigator.userAgent);
  const isAndroid = /Android/i.test(navigator.userAgent);
  const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) && !window.MSStream;

  let deferredInstallPrompt = null;

  async function initServiceWorker() {
    if (!('serviceWorker' in navigator)) return null;

    try {
      const registration = await navigator.serviceWorker.register('/sw.js', { scope: '/' });

      if ('periodicSync' in registration) {
        try {
          const status = await navigator.permissions.query({ name: 'periodic-background-sync' });
          if (status.state === 'granted') {
            await registration.periodicSync.register('testmaster-bg-sync', {
              minInterval: 30 * 60 * 1000
            });
          }
        } catch (_) {}
      }

      return registration;
    } catch (err) {
      console.warn('[TestMaster PWA] Error registrando SW:', err);
      return null;
    }
  }

  function mountDiscreetStatusBadge() {
    const style = document.createElement('style');
    style.textContent = `
      #tm-pwa-status {
        position: fixed;
        top: 8px;
        left: 50%;
        transform: translateX(-50%);
        z-index: 9990;
        font-family: system-ui, -apple-system, sans-serif;
        font-size: 11px;
        line-height: 1.2;
        color: #555;
        background: rgba(255, 255, 255, 0.9);
        backdrop-filter: blur(6px);
        padding: 4px 10px;
        border-radius: 999px;
        border: 1px solid rgba(0, 0, 0, 0.09);
        box-shadow: 0 2px 6px rgba(0, 0, 0, 0.05);
        opacity: 0.85;
        transition: opacity 0.2s ease;
        user-select: none;
        cursor: pointer;
        white-space: nowrap;
      }
      #tm-pwa-status:hover {
        opacity: 1;
      }
      @media print {
        #tm-pwa-status { display: none !important; }
      }
    `;
    document.head.appendChild(style);

    const badge = document.createElement('div');
    badge.id = 'tm-pwa-status';
    badge.title = 'Clic para comprobar actualizaciones de apuntes y leyes ahora';

    const savedTime = localStorage.getItem('tm_last_sync_str');
    const savedPct = localStorage.getItem('tm_last_sync_pct');
    if (savedTime && savedPct) {
      badge.textContent = `App · ${savedPct}% offline · Act. ${savedTime}`;
    } else {
      badge.textContent = 'App · Comprobando caché...';
    }

    badge.addEventListener('click', () => {
      badge.textContent = 'App · Sincronizando...';
      triggerUpdateCheck();
    });

    document.body.appendChild(badge);
    return badge;
  }

  function formatSyncDate(isoString) {
    const d = isoString ? new Date(isoString) : new Date();
    const dia = String(d.getDate()).padStart(2, '0');
    const mes = String(d.getMonth() + 1).padStart(2, '0');
    const hora = String(d.getHours()).padStart(2, '0');
    const min = String(d.getMinutes()).padStart(2, '0');
    return `${dia}/${mes} ${hora}:${min}`;
  }

  async function triggerUpdateCheck() {
    if (!('serviceWorker' in navigator)) return;
    try {
      const reg = await navigator.serviceWorker.ready;
      const target = navigator.serviceWorker.controller || reg.active;
      if (target) {
        target.postMessage({ type: 'TM_CHECK_UPDATES' });
      }
    } catch (_) {}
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

  window.addEventListener('DOMContentLoaded', async () => {
    await initServiceWorker();

    if (isStandalone) {
      const badge = mountDiscreetStatusBadge();

      if ('Notification' in window && Notification.permission === 'default') {
        Notification.requestPermission();
      }

      if ('serviceWorker' in navigator) {
        navigator.serviceWorker.addEventListener('message', (event) => {
          const data = event.data;
          if (!data) return;

          if (data.type === 'TM_SYNC_PROGRESS') {
            badge.textContent = `App · Descargando ${data.percent}% (${data.cached}/${data.total})`;
          } else if (data.type === 'TM_SYNC_DONE') {
            const formatted = formatSyncDate(data.timestamp);
            const pct = typeof data.percent === 'number' ? data.percent : 100;
            localStorage.setItem('tm_last_sync_str', formatted);
            localStorage.setItem('tm_last_sync_pct', String(pct));
            const suffix = data.updatedCount > 0 ? ` · +${data.updatedCount}` : '';
            badge.textContent = `App · ${pct}% offline (${data.cached}/${data.total}) · Act. ${formatted}${suffix}`;
          } else if (data.type === 'TM_SYNC_OFFLINE') {
            const saved = localStorage.getItem('tm_last_sync_str');
            const pct = localStorage.getItem('tm_last_sync_pct') || '0';
            badge.textContent = saved
              ? `App · Modo avión (${pct}% disponible · Act. ${saved})`
              : 'App · Sin conexión';
          } else if (data.type === 'TM_SYNC_ERROR') {
            badge.textContent = 'App · Error al sincronizar (clic para reintentar)';
          }
        });
      }

      setTimeout(triggerUpdateCheck, 1200);
      setInterval(triggerUpdateCheck, 60 * 1000);
    } else {
      mountInstallButton();
    }
  });
})();
