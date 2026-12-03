const CORE_CACHE = 'testmaster-core-v6';
const CONTENT_CACHE = 'testmaster-content-v6';
const META_CACHE = 'testmaster-meta-v6';
const ACTIVE_CACHES = new Set([CORE_CACHE, CONTENT_CACHE, META_CACHE]);

const ORIGIN = self.location.origin;
const MANIFEST_SCRIPT_URL = '/offline-manifest.js';
const AUDIO_REGEX = /\.(mp3|wav|ogg|m4a|aac|vtt)(\?.*)?$/i;

// Historial local de notificaciones (solo apuntes y leyes, retención 30 días)
const NOTIF_HISTORY_KEY = '/notif-history';
const NOTIF_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const NOTIF_MAX_ENTRIES = 200;

// Concurrencia adaptativa: suave mientras navegas, máxima al minimizar/cerrar
const ACTIVE_CONCURRENCY = 4;
const TURBO_CONCURRENCY = 20;
const ACTIVE_ITEM_DELAY_MS = 40;
const NAV_YIELD_MS = 2500;
const PROGRESS_THROTTLE_MS = 350;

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
  'https://cdn.jsdelivr.net/npm/marked-katex-extension@5.1.2/lib/index.umd.js',
  'https://cdn.jsdelivr.net/npm/minisearch@7.1.0/dist/umd/index.min.js'
];

const CDN_PREFIX = 'https://cdn.jsdelivr.net/';

// Instancias cacheadas en RAM para evitar reabrir CacheStorage o crear microtasks innecesarias
let coreCacheInst = null;
let contentCacheInst = null;
let metaCacheInst = null;
let coreCachePromise = null;
let contentCachePromise = null;
let metaCachePromise = null;

// Estado en RAM
let hasOfflineCache = null;
let isSyncing = false;
let turboMode = false;
let pauseSyncUntil = 0;
let lastProgressBroadcast = 0;

// Sistema de despertar inmediato para escalar de 4 a 20 workers en 0 ms
let wakeResolvers = [];

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function wakeWorkers() {
  if (wakeResolvers.length === 0) return;
  const list = wakeResolvers;
  wakeResolvers = [];
  for (let i = 0; i < list.length; i++) {
    list[i]();
  }
}

function waitForWake(ms) {
  return new Promise((resolve) => {
    const entry = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      const idx = wakeResolvers.indexOf(entry);
      if (idx !== -1) wakeResolvers.splice(idx, 1);
      resolve();
    }, ms);
    wakeResolvers.push(entry);
  });
}

function getCoreCache() {
  if (coreCacheInst) return Promise.resolve(coreCacheInst);
  if (!coreCachePromise) {
    coreCachePromise = caches.open(CORE_CACHE).then((c) => (coreCacheInst = c));
  }
  return coreCachePromise;
}

function getContentCache() {
  if (contentCacheInst) return Promise.resolve(contentCacheInst);
  if (!contentCachePromise) {
    contentCachePromise = caches.open(CONTENT_CACHE).then((c) => (contentCacheInst = c));
  }
  return contentCachePromise;
}

function getMetaCache() {
  if (metaCacheInst) return Promise.resolve(metaCacheInst);
  if (!metaCachePromise) {
    metaCachePromise = caches.open(META_CACHE).then((c) => (metaCacheInst = c));
  }
  return metaCachePromise;
}

function toCanonicalKey(relPath) {
  const clean = relPath.charCodeAt(0) === 47 ? relPath : '/' + relPath.replace(/^\/+/, '');
  const u = new URL(clean, ORIGIN);
  return u.origin + u.pathname;
}

function isMarkdownPath(pathname) {
  const len = pathname.length;
  return len > 3 && pathname.charCodeAt(len - 3) === 46 && pathname.slice(len - 2).toLowerCase() === 'md';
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
  const meta = metaCacheInst || (await getMetaCache());
  const res = await meta.match('/sync-state');
  return res ? await res.json() : null;
}

async function saveSyncState(stateObj) {
  const meta = metaCacheInst || (await getMetaCache());
  await meta.put(
    '/sync-state',
    new Response(JSON.stringify(stateObj), {
      headers: { 'Content-Type': 'application/json' }
    })
  );
}

async function getNotifHistory() {
  try {
    const meta = metaCacheInst || (await getMetaCache());
    const res = await meta.match(NOTIF_HISTORY_KEY);
    if (!res) return [];
    const list = await res.json();
    if (!Array.isArray(list)) return [];
    const cutoff = Date.now() - NOTIF_RETENTION_MS;
    const pruned = list.filter((it) => it && typeof it.timestamp === 'number' && it.timestamp >= cutoff);
    if (pruned.length !== list.length) {
      await saveNotifHistory(pruned);
    }
    return pruned;
  } catch (_) {
    return [];
  }
}

async function saveNotifHistory(items) {
  const meta = metaCacheInst || (await getMetaCache());
  await meta.put(
    NOTIF_HISTORY_KEY,
    new Response(JSON.stringify(items), {
      headers: { 'Content-Type': 'application/json' }
    })
  );
}

async function appendNotifHistory(studyItems, nowMs) {
  if (!studyItems || studyItems.length === 0) return null;
  const existing = await getNotifHistory();
  const cutoff = nowMs - NOTIF_RETENTION_MS;

  const newEntries = studyItems
    .filter((i) => i && i.url && (i.type === 'apuntes' || i.type === 'leyes'))
    .map((i) => ({
      path: i.path,
      type: i.type,
      label: i.label,
      url: i.url,
      isNew: Boolean(i.isNew),
      timestamp: nowMs
    }));

  if (newEntries.length === 0) return existing;

  const merged = newEntries
    .concat(existing)
    .filter((it) => it && it.timestamp >= cutoff)
    .slice(0, NOTIF_MAX_ENTRIES);

  await saveNotifHistory(merged);
  return merged;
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

async function refreshTurboFromClients() {
  try {
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const hasVisibleWindow = clients.some((c) => c.visibilityState === 'visible');
    const shouldTurbo = !hasVisibleWindow;
    if (shouldTurbo !== turboMode) {
      turboMode = shouldTurbo;
      if (turboMode) {
        pauseSyncUntil = 0;
        wakeWorkers();
      }
    }
  } catch (_) {}
}

function broadcastToClients(payload) {
  return self.clients
    .matchAll({ type: 'window', includeUncontrolled: true })
    .then((clients) => {
      for (let i = 0; i < clients.length; i++) {
        clients[i].postMessage(payload);
      }
    })
    .catch(() => {});
}

function emitProgressThrottled(currentCached, total, force = false) {
  const now = Date.now();
  if (!force && now - lastProgressBroadcast < PROGRESS_THROTTLE_MS) return;
  lastProgressBroadcast = now;
  const clamped = Math.min(total, currentCached);
  const percent = total > 0 ? Math.floor((clamped / total) * 100) : 100;
  broadcastToClients({
    type: 'TM_SYNC_PROGRESS',
    cached: clamped,
    total,
    percent
  });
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

async function isNetworkReachable() {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 3500);
  try {
    const res = await fetch(`${ORIGIN}/robots.txt?ping=${Date.now()}`, {
      cache: 'no-store',
      signal: ctrl.signal
    });
    return res.ok;
  } catch (_) {
    return false;
  } finally {
    clearTimeout(timer);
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
    if (self.navigator.onLine) {
      console.warn('[SW] No se pudo leer offline-manifest.js:', err);
    }
    return null;
  }
}

async function precacheExternalAssets() {
  const coreCache = coreCacheInst || (await getCoreCache());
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

// Pool de workers deslizante con escalado instantáneo 4 <-> 20 hilos
async function downloadWithAdaptivePool(items, totalManifestFiles, initialCachedCount) {
  if (items.length === 0) return { downloaded: 0, failed: [] };

  const coreCache = coreCacheInst || (await getCoreCache());
  const contentCache = contentCacheInst || (await getContentCache());

  let cursor = 0;
  let downloaded = 0;
  const failed = [];
  const workerCount = Math.min(TURBO_CONCURRENCY, items.length);

  async function worker(workerId) {
    while (true) {
      if (!turboMode) {
        if (workerId >= ACTIVE_CONCURRENCY) {
          await waitForWake(500);
          if (cursor >= items.length) return;
          continue;
        }
        while (!turboMode && Date.now() < pauseSyncUntil) {
          await waitForWake(250);
        }
      }

      const idx = cursor++;
      if (idx >= items.length) {
        wakeWorkers();
        return;
      }

      const item = items[idx];
      const key = toCanonicalKey(item.path);
      const targetCache = isMarkdownPath(item.path) ? contentCache : coreCache;

      let ok = false;
      try {
        const response = await fetch(key, {
          cache: 'no-store',
          priority: turboMode ? 'high' : 'low'
        });
        if (response && response.status === 200) {
          await targetCache.put(key, response);
          ok = true;
        }
      } catch (_) {}

      if (ok) {
        downloaded++;
        emitProgressThrottled(initialCachedCount + downloaded, totalManifestFiles, false);
      } else {
        failed.push(item);
      }

      if (!turboMode && ACTIVE_ITEM_DELAY_MS > 0 && cursor < items.length) {
        await waitForWake(ACTIVE_ITEM_DELAY_MS);
      }
    }
  }

  const workers = new Array(workerCount);
  for (let w = 0; w < workerCount; w++) {
    workers[w] = worker(w);
  }
  await Promise.all(workers);

  emitProgressThrottled(initialCachedCount + downloaded, totalManifestFiles, true);
  return { downloaded, failed };
}

// Instalación y activación instantáneas (< 10 ms)
self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys.filter((k) => !ACTIVE_CACHES.has(k)).map((k) => caches.delete(k))
      );
      await initOfflineFlag();
      await self.clients.claim();
    })()
  );
});

async function syncPortalFiles(notifyChanges = true, force = false) {
  if (isSyncing) return { status: 'busy' };

  isSyncing = true;
  try {
    await refreshTurboFromClients();
    let state = await getSyncState();
    const wasCompletedBefore = Boolean(state && state.completed);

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

    // Vía ultrarrápida (~20 ms): si ya está al 100% y el HEAD no cambió, salir sin descargar nada
    const headSig = await getManifestHeadSignature();
    if (!force && state.completed && headSig && state.headSig === headSig) {
      const syncTimestamp = new Date().toISOString();
      broadcastToClients({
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
      const isNetworkDown = headSig === null && !(await isNetworkReachable());
      broadcastToClients({
        type: isNetworkDown ? 'TM_SYNC_OFFLINE' : 'TM_SYNC_ERROR'
      });
      return { status: isNetworkDown ? 'offline' : 'error' };
    }

    await precacheExternalAssets();

    const remoteFiles = remoteManifest.files || {};
    const localFiles = state.files || {};
    const allPaths = Object.keys(remoteFiles);

    const [coreKeys, contentKeys] = await Promise.all([
      (coreCacheInst || (await getCoreCache())).keys(),
      (contentCacheInst || (await getContentCache())).keys()
    ]);
    const existingKeys = new Set();
    for (let i = 0; i < coreKeys.length; i++) existingKeys.add(coreKeys[i].url);
    for (let i = 0; i < contentKeys.length; i++) existingKeys.add(contentKeys[i].url);

    const coreToDownload = [];
    const contentToDownload = [];
    const changedStudyItems = [];
    let eligibleTotal = 0;

    for (let i = 0; i < allPaths.length; i++) {
      const path = allPaths[i];
      const normalized = path.charCodeAt(0) === 47 ? path : '/' + path.replace(/^\/+/, '');
      if (shouldBypassPath(normalized)) continue;

      eligibleTotal++;
      const info = remoteFiles[path];
      const localInfo = localFiles[path];
      const canonical = toCanonicalKey(path);
      const isHashChanged = Boolean(localInfo && localInfo.hash !== info.hash);
      const isMissing = !localInfo || !existingKeys.has(canonical);

      if (isMissing || isHashChanged) {
        const entry = { path };
        if (isMarkdownPath(path)) {
          contentToDownload.push(entry);
        } else {
          coreToDownload.push(entry);
        }

        if (
          wasCompletedBefore &&
          (isHashChanged || !localInfo) &&
          info.url &&
          (info.type === 'apuntes' || info.type === 'leyes')
        ) {
          changedStudyItems.push({
            path,
            type: info.type,
            label: info.label || path.split('/').pop().replace('.md', ''),
            url: info.url,
            isNew: !localInfo
          });
        }
      }
    }

    // Limpiar en paralelo los archivos eliminados del repositorio
    const coreCache = coreCacheInst || (await getCoreCache());
    const contentCache = contentCacheInst || (await getContentCache());
    const deletions = [];
    for (const oldPath of Object.keys(localFiles)) {
      if (!remoteFiles[oldPath]) {
        const key = toCanonicalKey(oldPath);
        const target = isMarkdownPath(oldPath) ? contentCache : coreCache;
        deletions.push(target.delete(key));
      }
    }
    if (deletions.length > 0) {
      await Promise.all(deletions);
    }

    const totalToDownload = coreToDownload.length + contentToDownload.length;
    let currentCached = Math.max(0, eligibleTotal - totalToDownload);
    let allFailed = [];

    // Fase 1: núcleo primero (HTML, JS, CSS, iconos)
    if (coreToDownload.length > 0) {
      const rCore = await downloadWithAdaptivePool(coreToDownload, eligibleTotal, currentCached);
      currentCached += rCore.downloaded;
      if (rCore.failed.length > 0) allFailed = allFailed.concat(rCore.failed);
    }

    // Fase 2: archivos Markdown (apuntes y BOE)
    if (contentToDownload.length > 0) {
      const rContent = await downloadWithAdaptivePool(contentToDownload, eligibleTotal, currentCached);
      currentCached += rContent.downloaded;
      if (rContent.failed.length > 0) allFailed = allFailed.concat(rContent.failed);
    }

    // Reintento rápido único si hubo algún fallo puntual de red
    if (allFailed.length > 0 && allFailed.length <= 60) {
      const rRetry = await downloadWithAdaptivePool(allFailed, eligibleTotal, currentCached);
      currentCached += rRetry.downloaded;
      allFailed = rRetry.failed;
    }

    const completedNow = allFailed.length === 0 && currentCached >= eligibleTotal;
    const finalPct = eligibleTotal > 0
      ? Math.floor((currentCached / eligibleTotal) * 100)
      : 100;
    const failedPaths = new Set(allFailed.map((file) => file.path));
    const syncedFiles = { ...remoteFiles };
    for (const path of failedPaths) {
      if (localFiles[path]) {
        syncedFiles[path] = localFiles[path];
      } else {
        delete syncedFiles[path];
      }
    }

    await saveSyncState({
      enabled: true,
      completed: completedNow,
      headSig: completedNow ? headSig : null,
      totalFiles: eligibleTotal,
      cachedCount: Math.min(eligibleTotal, currentCached),
      files: syncedFiles
    });

    if (!completedNow && !(await isNetworkReachable())) {
      broadcastToClients({ type: 'TM_SYNC_OFFLINE', percent: finalPct });
      return { status: 'offline' };
    }

    const nowMs = Date.now();
    const syncTimestamp = new Date(nowMs).toISOString();

    // Guardar en historial local (30 días) solo cambios de apuntes y leyes descargados con éxito
    const deliveredStudyItems = changedStudyItems.filter((item) => !failedPaths.has(item.path));

    if (deliveredStudyItems.length > 0) {
      const updatedHistory = await appendNotifHistory(deliveredStudyItems, nowMs);
      if (updatedHistory) {
        broadcastToClients({ type: 'TM_NOTIF_HISTORY', items: updatedHistory });
      }
    }

    // Notificaciones nativas del sistema
    if (notifyChanges && self.Notification && Notification.permission === 'granted') {
      if (!wasCompletedBefore && completedNow) {
        await self.registration.showNotification('bcloud portal listo sin conexión', {
          body: `Descarga completada al 100% (${eligibleTotal} archivos). Ya puedes estudiar en modo avión.`,
          icon: '/icons/android/launchericon-192x192.png',
          badge: '/icons/android/launchericon-192x192.png',
          tag: 'testmaster-offline-ready',
          data: { url: '/index.html' }
        });
      } else if (deliveredStudyItems.length > 0) {
        const hasLeyes = deliveredStudyItems.some((i) => i.type === 'leyes');
        const hasApuntes = deliveredStudyItems.some((i) => i.type === 'apuntes');

        let title = 'Actualización en bcloud portal';
        if (hasLeyes && hasApuntes) title = 'Apuntes y Leyes actualizados';
        else if (hasLeyes) title = 'Legislación (BOE) actualizada';
        else if (hasApuntes) title = 'Nuevos cambios en Apuntes';

        const firstItem = deliveredStudyItems[0];
        const names = deliveredStudyItems
          .slice(0, 2)
          .map((i) => i.label)
          .join(' · ');
        const extra = deliveredStudyItems.length > 2 ? ` (+${deliveredStudyItems.length - 2} más)` : '';

        await self.registration.showNotification(title, {
          body: `${names}${extra}\nPulsa para abrir directamente.`,
          icon: '/icons/android/launchericon-192x192.png',
          badge: '/icons/android/launchericon-192x192.png',
          tag: 'testmaster-content-update',
          data: { url: firstItem.url }
        });
      }
    }

    broadcastToClients({
      type: 'TM_SYNC_DONE',
      timestamp: syncTimestamp,
      updatedCount: totalToDownload - allFailed.length,
      cached: Math.min(eligibleTotal, currentCached),
      total: eligibleTotal,
      percent: finalPct
    });

    return { status: 'ok', timestamp: syncTimestamp };
  } catch (err) {
    console.error('[SW] Error en syncPortalFiles:', err);
    const networkReachable = await isNetworkReachable();
    broadcastToClients({
      type: networkReachable ? 'TM_SYNC_ERROR' : 'TM_SYNC_OFFLINE'
    });
    return { status: networkReachable ? 'error' : 'offline' };
  } finally {
    isSyncing = false;
  }
}

async function handleCachedFetch(req, cleanPath, isSameOrigin) {
  const enabled = await initOfflineFlag();
  if (!enabled) {
    return fetch(req);
  }

  let targetCache;
  let exactKey;

  if (isSameOrigin) {
    exactKey = ORIGIN + cleanPath;
    targetCache = isMarkdownPath(cleanPath)
      ? contentCacheInst || (await getContentCache())
      : coreCacheInst || (await getCoreCache());
  } else {
    exactKey = req.url;
    targetCache = coreCacheInst || (await getCoreCache());
  }

  const cached = await targetCache.match(exactKey);
  if (cached) return cached;

  try {
    let netRes;
    try {
      netRes = await fetch(req);
    } catch (firstErr) {
      await sleep(600);
      netRes = await fetch(req);
    }
    if (netRes && (netRes.status === 200 || netRes.type === 'opaque')) {
      targetCache.put(exactKey, netRes.clone()).catch(() => {});
    }
    return netRes;
  } catch (err) {
    if (isSameOrigin && req.mode === 'navigate') {
      const core = coreCacheInst || (await getCoreCache());
      const fallback = await core.match(ORIGIN + '/index.html');
      if (fallback) return fallback;
    }
    throw err;
  }
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  if (hasOfflineCache === false && self.navigator.onLine) return;

  const rawUrl = req.url;
  const isSameOrigin = rawUrl.startsWith(ORIGIN) && (rawUrl.length === ORIGIN.length || rawUrl.charCodeAt(ORIGIN.length) === 47);
  const isAllowedCdn = !isSameOrigin && rawUrl.startsWith(CDN_PREFIX);

  if (!isSameOrigin && !isAllowedCdn) return;

  let cleanPath = '';
  if (isSameOrigin) {
    const qIdx = rawUrl.indexOf('?', ORIGIN.length);
    const hIdx = rawUrl.indexOf('#', ORIGIN.length);
    let endIdx = rawUrl.length;
    if (qIdx !== -1 && qIdx < endIdx) endIdx = qIdx;
    if (hIdx !== -1 && hIdx < endIdx) endIdx = hIdx;
    cleanPath = rawUrl.slice(ORIGIN.length, endIdx) || '/';
    if (cleanPath === '/') cleanPath = '/index.html';

    if (shouldBypassPath(cleanPath)) return;
  }

  if (isSyncing && !turboMode) {
    pauseSyncUntil = Date.now() + NAV_YIELD_MS;
  }

  event.respondWith(handleCachedFetch(req, cleanPath, isSameOrigin));
});

self.addEventListener('message', (event) => {
  const data = event.data;
  if (!data) return;

  if (data.type === 'TM_CHECK_UPDATES') {
    if (typeof data.turbo === 'boolean') {
      turboMode = data.turbo;
      if (turboMode) {
        pauseSyncUntil = 0;
        wakeWorkers();
      }
    }
    event.waitUntil(syncPortalFiles(true, Boolean(data.force)));
  } else if (data.type === 'TM_SET_TURBO') {
    turboMode = Boolean(data.enabled);
    if (turboMode) {
      pauseSyncUntil = 0;
      wakeWorkers();
      if (data.ensureSync && !isSyncing) {
        event.waitUntil(syncPortalFiles(true, false));
      }
    }
  } else if (data.type === 'TM_GET_NOTIF_HISTORY') {
    event.waitUntil(
      getNotifHistory().then((items) => {
        if (event.source) {
          event.source.postMessage({ type: 'TM_NOTIF_HISTORY', items });
        } else {
          broadcastToClients({ type: 'TM_NOTIF_HISTORY', items });
        }
      })
    );
  } else if (data.type === 'TM_CLEAR_NOTIF_HISTORY') {
    event.waitUntil(
      saveNotifHistory([]).then(() => {
        broadcastToClients({ type: 'TM_NOTIF_HISTORY', items: [] });
      })
    );
  }
});

self.addEventListener('periodicsync', (event) => {
  if (event.tag === 'testmaster-bg-sync') {
    turboMode = true;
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
