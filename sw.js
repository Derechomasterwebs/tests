const CACHE_NAME = 'testmaster-offline-v7';
const META_CACHE = 'testmaster-meta-v7';
const MANIFEST_SCRIPT_URL = '/offline-manifest.js';
const AUDIO_REGEX = /\.(mp3|wav|ogg|m4a|aac)(\?.*)?$/i;

const EXTERNAL_ASSETS = [
  'https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/katex.min.css',
  'https://cdn.jsdelivr.net/npm/marked/marked.min.js',
  'https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/katex.min.js',
  'https://cdn.jsdelivr.net/npm/marked-katex-extension@5.1.2/lib/index.umd.js'
];

const ALLOWED_CDN_ORIGINS = new Set([
  'https://cdn.jsdelivr.net'
]);

// Marca temporal hasta la cual se pausa la descarga masiva para dar prioridad a los clics del usuario
let pauseSyncUntil = 0;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchRemoteManifest() {
  try {
    const res = await fetch(`${MANIFEST_SCRIPT_URL}?t=${Date.now()}`, { cache: 'no-store' });
    if (!res.ok) return null;
    const rawText = await res.text();
    const jsonText = rawText
      .replace(/^\s*(?:self|window)\.OFFLINE_MANIFEST\s*=\s*/, '')
      .replace(/;\s*$/, '');
    return JSON.parse(jsonText);
  } catch (err) {
    console.error('[SW] Error leyendo offline-manifest.js:', err);
    return null;
  }
}

async function broadcastToClients(payload) {
  const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  clients.forEach((client) => client.postMessage(payload));
}

async function getCacheStats(remoteFiles) {
  if (!remoteFiles) return { cached: 0, total: 0, percent: 0 };
  const cache = await caches.open(CACHE_NAME);
  const keys = await cache.keys();
  const cachedPathSet = new Set(
    keys
      .map((req) => {
        try {
          return new URL(req.url).pathname.replace(/^\/+/, '');
        } catch (_) {
          return '';
        }
      })
      .filter(Boolean)
  );

  const allPaths = Object.keys(remoteFiles);
  const total = allPaths.length;
  let cached = 0;
  for (const p of allPaths) {
    if (cachedPathSet.has(p.replace(/^\/+/, ''))) {
      cached++;
    }
  }
  const percent = total > 0 ? Math.min(100, Math.round((cached / total) * 100)) : 0;
  return { cached, total, percent };
}

async function fetchAndCacheInBatches(cache, paths, totalManifestFiles, alreadyCachedCount, batchSize = 6) {
  let newlyCached = 0;

  for (let i = 0; i < paths.length; i += batchSize) {
    // Si el usuario acaba de navegar o cargar un tema, cedemos el paso inmediatamente
    while (Date.now() < pauseSyncUntil) {
      await sleep(300);
    }

    const batch = paths.slice(i, i + batchSize);
    await Promise.all(
      batch.map(async (relPath) => {
        const url = '/' + relPath.replace(/^\/+/, '');
        try {
          const response = await fetch(url, { priority: 'low' });
          if (response && response.ok) {
            await cache.put(url, response.clone());
            newlyCached++;
          }
        } catch (_) {}
      })
    );

    const currentCached = Math.min(totalManifestFiles, alreadyCachedCount + newlyCached);
    const percent = totalManifestFiles > 0
      ? Math.min(100, Math.round((currentCached / totalManifestFiles) * 100))
      : 100;

    if (newlyCached % 30 === 0 || i + batchSize >= paths.length) {
      await broadcastToClients({
        type: 'TM_SYNC_PROGRESS',
        cached: currentCached,
        total: totalManifestFiles,
        percent
      });
    }

    // Respiro de 120ms entre lotes para dejar libre el hilo del SW y las conexiones HTTP
    await sleep(120);
  }
}

async function precacheExternalAssets(cache) {
  await Promise.all(
    EXTERNAL_ASSETS.map(async (cdnUrl) => {
      try {
        const existing = await cache.match(cdnUrl);
        if (existing) return;
        let response = await fetch(cdnUrl, { mode: 'cors' }).catch(() => null);
        if (!response || !response.ok) {
          response = await fetch(new Request(cdnUrl, { mode: 'no-cors' }));
        }
        if (response) {
          await cache.put(cdnUrl, response.clone());
        }
      } catch (_) {}
    })
  );
}

async function getStoredManifest() {
  const metaCache = await caches.open(META_CACHE);
  const res = await metaCache.match('/stored-manifest-state');
  return res ? await res.json() : null;
}

async function saveStoredManifest(manifestObj) {
  const metaCache = await caches.open(META_CACHE);
  await metaCache.put(
    '/stored-manifest-state',
    new Response(JSON.stringify(manifestObj), {
      headers: { 'Content-Type': 'application/json' }
    })
  );
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      try {
        await precacheExternalAssets(cache);
        const coreFiles = [
          'index.html',
          'apuntes.html',
          'leyes.html',
          'test.html',
          'darkmode.js',
          'apuntes_config.js',
          'config.js',
          'leyes/leyes_config.js',
          'js/app-pwa.js'
        ];
        await Promise.all(
          coreFiles.map(async (f) => {
            const r = await fetch('/' + f).catch(() => null);
            if (r && r.ok) await cache.put('/' + f, r);
          })
        );
      } catch (_) {}
      await self.skipWaiting();
    })()
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((k) => k !== CACHE_NAME && k !== META_CACHE)
          .map((k) => caches.delete(k))
      );
      await self.clients.claim();
      await syncPortalFiles(false);
    })()
  );
});

let isSyncing = false;

async function syncPortalFiles(notifyChanges = true) {
  if (isSyncing) return { status: 'busy' };
  if (!self.navigator.onLine) {
    await broadcastToClients({ type: 'TM_SYNC_OFFLINE' });
    return { status: 'offline' };
  }

  isSyncing = true;
  try {
    const remoteManifest = await fetchRemoteManifest();
    if (!remoteManifest || !remoteManifest.files) {
      await broadcastToClients({ type: 'TM_SYNC_ERROR' });
      return { status: 'error' };
    }

    const localManifest = await getStoredManifest();
    const cache = await caches.open(CACHE_NAME);
    const cacheKeys = await cache.keys();
    const existingUrls = new Set(
      cacheKeys.map((r) => {
        try {
          return new URL(r.url).pathname;
        } catch (_) {
          return '';
        }
      })
    );

    await precacheExternalAssets(cache);

    const remoteFiles = remoteManifest.files || {};
    const localFiles = localManifest ? localManifest.files || {} : {};
    const totalManifestFiles = Object.keys(remoteFiles).length;

    const toDownload = [];
    const changedStudyItems = [];

    for (const [path, info] of Object.entries(remoteFiles)) {
      const cleanUrl = '/' + path.replace(/^\/+/, '');
      const localInfo = localFiles[path];
      const isMissingInCache = !existingUrls.has(cleanUrl);

      if (!localInfo || localInfo.hash !== info.hash || isMissingInCache) {
        toDownload.push(path);
        if (localManifest && (!localInfo || localInfo.hash !== info.hash) && info.url && (info.type === 'apuntes' || info.type === 'leyes')) {
          changedStudyItems.push({
            path,
            type: info.type,
            label: info.label || path.split('/').pop().replace('.md', ''),
            url: info.url
          });
        }
      }
    }

    for (const oldPath of Object.keys(localFiles)) {
      if (!remoteFiles[oldPath]) {
        await cache.delete('/' + oldPath.replace(/^\/+/, ''));
      }
    }

    const alreadyCachedCount = Math.max(0, totalManifestFiles - toDownload.length);

    if (toDownload.length > 0) {
      await fetchAndCacheInBatches(cache, toDownload, totalManifestFiles, alreadyCachedCount, 6);
      await saveStoredManifest(remoteManifest);
    } else if (!localManifest) {
      await saveStoredManifest(remoteManifest);
    }

    if (notifyChanges && changedStudyItems.length > 0 && self.Notification && Notification.permission === 'granted') {
      const hasLeyes = changedStudyItems.some((i) => i.type === 'leyes');
      const hasApuntes = changedStudyItems.some((i) => i.type === 'apuntes');

      let title = 'Actualización en TestMaster';
      if (hasLeyes && hasApuntes) title = 'Apuntes y Leyes actualizados';
      else if (hasLeyes) title = 'Legislación (BOE) actualizada';
      else if (hasApuntes) title = 'Nuevos cambios en Apuntes';

      const firstItem = changedStudyItems[0];
      const names = changedStudyItems
        .slice(0, 2)
        .map((i) => i.label)
        .join(' · ');
      const extra = changedStudyItems.length > 2 ? ` (+${changedStudyItems.length - 2} más)` : '';

      await self.registration.showNotification(title, {
        body: `${names}${extra}\nPulsa para abrir directamente.`,
        icon: '/icons/android/launchericon-192x192.png',
        badge: '/icons/android/launchericon-192x192.png',
        tag: 'testmaster-content-update',
        data: {
          url: firstItem.url
        }
      });
    }

    const finalStats = await getCacheStats(remoteFiles);
    const syncTimestamp = new Date().toISOString();

    await broadcastToClients({
      type: 'TM_SYNC_DONE',
      timestamp: syncTimestamp,
      updatedCount: toDownload.length,
      cached: finalStats.cached,
      total: finalStats.total,
      percent: finalStats.percent
    });

    return { status: 'ok', timestamp: syncTimestamp };
  } catch (err) {
    console.error('[SW] Error en syncPortalFiles:', err);
    await broadcastToClients({ type: 'TM_SYNC_ERROR' });
    return { status: 'error' };
  } finally {
    isSyncing = false;
  }
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  const isSameOrigin = url.origin === self.location.origin;
  const isAllowedCdn = ALLOWED_CDN_ORIGINS.has(url.origin);

  if (!isSameOrigin && !isAllowedCdn) return;

  if (isSameOrigin) {
    if (AUDIO_REGEX.test(url.pathname)) return;
    if (url.pathname === MANIFEST_SCRIPT_URL) return;
  }

  // Si el usuario navega o pide un documento mientras sincroniza, pausamos el bucle 2.5s
  if (isSameOrigin && (req.mode === 'navigate' || url.pathname.endsWith('.md') || url.pathname.endsWith('.js'))) {
    if (isSyncing) {
      pauseSyncUntil = Date.now() + 2500;
    }
  }

  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE_NAME);

      if (isSameOrigin && req.mode === 'navigate') {
        const cleanPath = url.pathname === '/' ? '/index.html' : url.pathname;
        const cachedPage = await cache.match(cleanPath, { ignoreSearch: true });
        if (cachedPage) return cachedPage;
      }

      const cached =
        (await cache.match(req, { ignoreSearch: isSameOrigin })) ||
        (await cache.match(req.url)) ||
        (isSameOrigin && url.pathname.endsWith('.html')
          ? await cache.match(url.pathname, { ignoreSearch: true })
          : null);

      if (cached) return cached;

      try {
        const netRes = await fetch(req);
        if (netRes && (netRes.ok || netRes.type === 'opaque')) {
          cache.put(req, netRes.clone());
        }
        return netRes;
      } catch (e) {
        if (isSameOrigin && req.mode === 'navigate') {
          const fallback = await cache.match('/index.html');
          if (fallback) return fallback;
        }
        throw e;
      }
    })()
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'TM_CHECK_UPDATES') {
    event.waitUntil(syncPortalFiles(true));
  }
});

self.addEventListener('periodicsync', (event) => {
  if (event.tag === 'testmaster-bg-sync') {
    event.waitUntil(syncPortalFiles(true));
  }
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = (event.notification.data && event.notification.data.url) || '/index.html';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
      for (const client of clientList) {
        if ('focus' in client) {
          client.navigate(targetUrl);
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
    })
  );
});
