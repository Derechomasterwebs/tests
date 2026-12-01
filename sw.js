const CORE_CACHE = 'testmaster-core-v6';
const CONTENT_CACHE = 'testmaster-content-v6';
const META_CACHE = 'testmaster-meta-v6';
const ACTIVE_CACHES = new Set([CORE_CACHE, CONTENT_CACHE, META_CACHE]);

const MANIFEST_SCRIPT_URL = '/offline-manifest.js';
const AUDIO_REGEX = /\.(mp3|wav|ogg|m4a|aac|vtt)(\?.*)?$/i;

const BYPASS_PREFIXES = [
  '/comunity/',
  '/comunidad/',
  '/scripts/',
  '/store/',
  '/audio/',
  '/audios/'
];

const BYPASS_EXACT_PATHS = new Set([
  '/offline-manifest.js',
  '/sw.js',
  '/manifest.json',
  '/js/user-sync.js',
  '/notas-publicas.js',
  '/robots.txt',
  '/sitemap.xml'
]);

const EXTERNAL_ASSETS = [
  'https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/katex.min.css',
  'https://cdn.jsdelivr.net/npm/marked/marked.min.js',
  'https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/katex.min.js',
  'https://cdn.jsdelivr.net/npm/marked-katex-extension@5.1.2/lib/index.umd.js'
];

const ALLOWED_CDN_ORIGINS = new Set(['https://cdn.jsdelivr.net']);

// Handles cacheados en memoria para no reabrir CacheStorage en cada petición
let coreCachePromise = null;
let contentCachePromise = null;
let metaCachePromise = null;

// Estado en RAM: null = sin comprobar, false = visitante web normal (bypass total), true = app offline activa
let hasOfflineCache = null;
let isSyncing = false;
let pauseSyncUntil = 0;

function getCoreCache() {
  if (!coreCachePromise) coreCachePromise = caches.open(CORE_CACHE);
  return coreCachePromise;
}

function getContentCache() {
  if (!contentCachePromise) contentCachePromise = caches.open(CONTENT_CACHE);
  return contentCachePromise;
}

function getMetaCache() {
  if (!metaCachePromise) metaCachePromise = caches.open(META_CACHE);
  return metaCachePromise;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Clave canónica idéntica a url.origin + url.pathname (evita ignoreSearch: true -> búsqueda O(1))
function toCanonicalKey(relPath) {
  const clean = '/' + relPath.replace(/^\/+/, '');
  const u = new URL(clean, self.location.origin);
  return u.origin + u.pathname;
}

function isMarkdownPath(pathname) {
  return pathname.toLowerCase().endsWith('.md');
}

function shouldBypassPath(pathname) {
  if (BYPASS_EXACT_PATHS.has(pathname)) return true;
  if (AUDIO_REGEX.test(pathname)) return true;
  for (let i = 0; i < BYPASS_PREFIXES.length; i++) {
    if (pathname.startsWith(BYPASS_PREFIXES[i])) return true;
  }
  return false;
}

async function getSyncState() {
  const meta = await getMetaCache();
  const res = await meta.match('/sync-state');
  return res ? await res.json() : null;
}

async function saveSyncState(stateObj) {
  const meta = await getMetaCache();
  await meta.put(
    '/sync-state',
    new Response(JSON.stringify(stateObj), {
      headers: { 'Content-Type': 'application/json' }
    })
  );
}

async function initOfflineFlag() {
  if (hasOfflineCache !== null) return hasOfflineCache;
  try {
    const state = await getSyncState();
    hasOfflineCache = Boolean(state && state.enabled);
  } catch (_) {
    hasOfflineCache = false;
  }
  return hasOfflineCache;
}

async function broadcastToClients(payload) {
  const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  for (const client of clients) {
    client.postMessage(payload);
  }
}

async function getManifestHeadSignature() {
  try {
    const res = await fetch(`${MANIFEST_SCRIPT_URL}?h=${Date.now()}`, {
      method: 'HEAD',
      cache: 'no-store'
    });
    if (!res.ok) return null;
    const sig = [
      res.headers.get('etag'),
      res.headers.get('last-modified'),
      res.headers.get('content-length')
    ]
      .filter(Boolean)
      .join('|');
    return sig || null;
  } catch (_) {
    return null;
  }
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

async function precacheExternalAssets() {
  const coreCache = await getCoreCache();
  await Promise.all(
    EXTERNAL_ASSETS.map(async (cdnUrl) => {
      try {
        const exists = await coreCache.match(cdnUrl);
        if (exists) return;
        let res = await fetch(cdnUrl, { mode: 'cors' }).catch(() => null);
        if (!res || !res.ok) {
          res = await fetch(new Request(cdnUrl, { mode: 'no-cors' }));
        }
        if (res) {
          await coreCache.put(cdnUrl, res);
        }
      } catch (_) {}
    })
  );
}

async function downloadPathsCooperatively(items, totalManifestFiles, initialCachedCount, batchSize, delayMs) {
  const coreCache = await getCoreCache();
  const contentCache = await getContentCache();
  let newlyCached = 0;

  for (let i = 0; i < items.length; i += batchSize) {
    // Ceder el paso inmediatamente si el usuario navega o abre un tema
    while (Date.now() < pauseSyncUntil) {
      await sleep(300);
    }

    const batch = items.slice(i, i + batchSize);
    await Promise.all(
      batch.map(async ({ path, isUpdate }) => {
        const key = toCanonicalKey(path);
        const targetCache = isMarkdownPath(path) ? contentCache : coreCache;
        try {
          const fetchOpts = isUpdate
            ? { cache: 'no-store', priority: 'low' }
            : { priority: 'low' };
          const response = await fetch(key, fetchOpts);
          if (response && response.ok) {
            await targetCache.put(key, response);
            newlyCached++;
          }
        } catch (_) {}
      })
    );

    const currentCached = Math.min(totalManifestFiles, initialCachedCount + newlyCached);
    const percent = totalManifestFiles > 0
      ? Math.min(100, Math.round((currentCached / totalManifestFiles) * 100))
      : 100;

    if (newlyCached % 40 === 0 || i + batchSize >= items.length) {
      await broadcastToClients({
        type: 'TM_SYNC_PROGRESS',
        cached: currentCached,
        total: totalManifestFiles,
        percent
      });
    }

    if (delayMs > 0 && i + batchSize < items.length) {
      await sleep(delayMs);
    }
  }

  return newlyCached;
}

// Instalación y activación INSTANTÁNEAS (< 10 ms): NUNCA descargan archivos aquí
self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((k) => !ACTIVE_CACHES.has(k))
          .map((k) => caches.delete(k))
      );
      await initOfflineFlag();
      await self.clients.claim();
    })()
  );
});

async function syncPortalFiles(notifyChanges = true, force = false) {
  if (isSyncing) return { status: 'busy' };
  if (!self.navigator.onLine) {
    await broadcastToClients({ type: 'TM_SYNC_OFFLINE' });
    return { status: 'offline' };
  }

  isSyncing = true;
  try {
    let state = await getSyncState();

    // Activar bandera offline la primera vez que la app instalada pide sincronizar
    if (!state || !state.enabled) {
      state = {
        enabled: true,
        completed: false,
        headSig: null,
        totalFiles: 0,
        cachedCount: 0,
        files: {}
      };
      await saveSyncState(state);
      hasOfflineCache = true;
    } else {
      hasOfflineCache = true;
    }

    // Vía ultrarrápida (~20 ms): si ya está al 100% y el HEAD de offline-manifest.js no cambió, salir ya
    const headSig = await getManifestHeadSignature();
    if (!force && state.completed && headSig && state.headSig === headSig) {
      const syncTimestamp = new Date().toISOString();
      await broadcastToClients({
        type: 'TM_SYNC_DONE',
        timestamp: syncTimestamp,
        updatedCount: 0,
        cached: state.cachedCount,
        total: state.totalFiles,
        percent: 100
      });
      return { status: 'unchanged' };
    }

    const remoteManifest = await fetchRemoteManifest();
    if (!remoteManifest || !remoteManifest.files) {
      await broadcastToClients({ type: 'TM_SYNC_ERROR' });
      return { status: 'error' };
    }

    await precacheExternalAssets();

    const remoteFiles = remoteManifest.files || {};
    const localFiles = state.files || {};
    const allPaths = Object.keys(remoteFiles);
    const totalManifestFiles = allPaths.length;

    // Solo inspeccionamos CacheStorage si la descarga anterior quedó a medias (reemplaza el escaneo en cada ciclo)
    let existingKeys = null;
    if (!state.completed) {
      const [coreKeys, contentKeys] = await Promise.all([
        (await getCoreCache()).keys(),
        (await getContentCache()).keys()
      ]);
      existingKeys = new Set();
      for (const r of coreKeys) existingKeys.add(r.url);
      for (const r of contentKeys) existingKeys.add(r.url);
    }

    const coreToDownload = [];
    const contentToDownload = [];
    const changedStudyItems = [];

    for (const path of allPaths) {
      const info = remoteFiles[path];
      if (shouldBypassPath('/' + path.replace(/^\/+/, ''))) continue;

      const localInfo = localFiles[path];
      const canonical = toCanonicalKey(path);
      const isHashChanged = Boolean(localInfo && localInfo.hash !== info.hash);
      const isMissing = existingKeys ? !existingKeys.has(canonical) : !localInfo;

      if (isMissing || isHashChanged) {
        const entry = { path, isUpdate: isHashChanged };
        if (isMarkdownPath(path)) {
          contentToDownload.push(entry);
        } else {
          coreToDownload.push(entry);
        }

        if (
          state.completed &&
          (isHashChanged || !localInfo) &&
          info.url &&
          (info.type === 'apuntes' || info.type === 'leyes')
        ) {
          changedStudyItems.push({
            path,
            type: info.type,
            label: info.label || path.split('/').pop().replace('.md', ''),
            url: info.url
          });
        }
      }
    }

    // Limpiar archivos eliminados del repositorio
    const coreCache = await getCoreCache();
    const contentCache = await getContentCache();
    for (const oldPath of Object.keys(localFiles)) {
      if (!remoteFiles[oldPath]) {
        const key = toCanonicalKey(oldPath);
        const target = isMarkdownPath(oldPath) ? contentCache : coreCache;
        await target.delete(key);
      }
    }

    const totalToDownload = coreToDownload.length + contentToDownload.length;
    let currentBase = Math.max(0, totalManifestFiles - totalToDownload);

    // Fase 1: bajar núcleo (HTML, JS, CSS, iconos) primero para que la app responda offline en ~1 segundo
    if (coreToDownload.length > 0) {
      const doneCore = await downloadPathsCooperatively(
        coreToDownload,
        totalManifestFiles,
        currentBase,
        6,
        50
      );
      currentBase += doneCore;
    }

    // Fase 2: bajar los Markdown en segundo plano muy suave (lotes de 4, pausa de 150 ms)
    if (contentToDownload.length > 0) {
      const doneContent = await downloadPathsCooperatively(
        contentToDownload,
        totalManifestFiles,
        currentBase,
        4,
        150
      );
      currentBase += doneContent;
    }

    const completedNow = currentBase >= totalManifestFiles;
    await saveSyncState({
      enabled: true,
      completed: completedNow,
      headSig: completedNow ? headSig : null,
      totalFiles: totalManifestFiles,
      cachedCount: currentBase,
      files: remoteFiles
    });

    if (
      notifyChanges &&
      changedStudyItems.length > 0 &&
      self.Notification &&
      Notification.permission === 'granted'
    ) {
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
        data: { url: firstItem.url }
      });
    }

    const finalPct = totalManifestFiles > 0
      ? Math.min(100, Math.round((currentBase / totalManifestFiles) * 100))
      : 100;
    const syncTimestamp = new Date().toISOString();

    await broadcastToClients({
      type: 'TM_SYNC_DONE',
      timestamp: syncTimestamp,
      updatedCount: totalToDownload,
      cached: currentBase,
      total: totalManifestFiles,
      percent: finalPct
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

async function handleCachedFetch(req, url, isSameOrigin) {
  const enabled = await initOfflineFlag();
  if (!enabled) {
    return fetch(req);
  }

  let targetCache;
  let exactKey;

  if (isSameOrigin) {
    const cleanPath = url.pathname === '/' ? '/index.html' : url.pathname;
    exactKey = url.origin + cleanPath;
    targetCache = isMarkdownPath(cleanPath) ? await getContentCache() : await getCoreCache();
  } else {
    exactKey = req.url;
    targetCache = await getCoreCache();
  }

  // Búsqueda exacta O(1) sin ignoreSearch
  const cached = await targetCache.match(exactKey);
  if (cached) return cached;

  try {
    const netRes = await fetch(req);
    if (netRes && (netRes.ok || netRes.type === 'opaque')) {
      // Guardar en segundo plano sin retrasar la respuesta al navegador
      targetCache.put(exactKey, netRes.clone()).catch(() => {});
    }
    return netRes;
  } catch (err) {
    if (isSameOrigin && req.mode === 'navigate') {
      const fallback = await (await getCoreCache()).match(self.location.origin + '/index.html');
      if (fallback) return fallback;
    }
    throw err;
  }
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  // Visitante web normal sin modo offline activado -> bypass síncrono con 0 ms de sobrecarga
  if (hasOfflineCache === false && self.navigator.onLine) return;

  const url = new URL(req.url);
  const isSameOrigin = url.origin === self.location.origin;
  const isAllowedCdn = ALLOWED_CDN_ORIGINS.has(url.origin);

  if (!isSameOrigin && !isAllowedCdn) return;
  if (isSameOrigin && shouldBypassPath(url.pathname)) return;

  // Prioridad absoluta al usuario si la sincronización sigue en marcha
  if (isSyncing) {
    pauseSyncUntil = Date.now() + 3000;
  }

  event.respondWith(handleCachedFetch(req, url, isSameOrigin));
});

self.addEventListener('message', (event) => {
  if (!event.data) return;
  if (event.data.type === 'TM_CHECK_UPDATES') {
    event.waitUntil(syncPortalFiles(true, Boolean(event.data.force)));
  }
});

self.addEventListener('periodicsync', (event) => {
  if (event.tag === 'testmaster-bg-sync') {
    event.waitUntil(syncPortalFiles(true, false));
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
