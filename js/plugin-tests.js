(() => {
  'use strict';

  const PLUGIN_ID = 'tests_v1';
  const MAX_FAILED_HASHES = 120; // Límite para mantener el bin de npoint ultraligero

  // Hash rápido y determinista de 8 chars hex (FNV-1a 32-bit)
  function shortHash(str) {
    const clean = String(str || '').trim().toLowerCase().replace(/\s+/g, ' ');
    let h = 0x811c9dc5;
    for (let i = 0; i < clean.length; i++) {
      h ^= clean.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(16).padStart(8, '0');
  }

  function normalizeText(str) {
    return String(str || '').trim().toLowerCase().replace(/\s+/g, ' ');
  }

  function getDefaultStats() {
    return {
      totalExams: 0,
      totalAnswered: 0,
      totalOk: 0,
      totalFail: 0,
      lastScore: null,
      // { [qHash]: { a: aHash, asig: asignatura, t: tema, c: vecesFallada, ts: timestamp } }
      failed: {}
    };
  }

  function getStats() {
    if (!window.TestMasterUser) return getDefaultStats();
    const raw = window.TestMasterUser.getPluginData(PLUGIN_ID, null);
    return raw && typeof raw === 'object' ? { ...getDefaultStats(), ...raw } : getDefaultStats();
  }

  function saveStats(stats) {
    if (!window.TestMasterUser || !window.TestMasterUser.getProfile()) return;
    const entries = Object.entries(stats.failed || {});
    if (entries.length > MAX_FAILED_HASHES) {
      entries.sort((a, b) => (b[1].ts || 0) - (a[1].ts || 0));
      stats.failed = Object.fromEntries(entries.slice(0, MAX_FAILED_HASHES));
    }
    window.TestMasterUser.setPluginData(PLUGIN_ID, stats);
    refreshStatsButton();
  }

  // --- ÍNDICE BAJO DEMANDA DE LOS ARCHIVOS ORIGINALES DE CONFIG_TESTS ---
  let originalBankPromise = null;
  let originalBankIndex = null; // Map<qHash, { q, asig, tema, norm }>

  async function loadOriginalQuestionsIndex() {
    if (originalBankIndex) return originalBankIndex;
    if (originalBankPromise) return originalBankPromise;

    originalBankPromise = (async () => {
      const config = window.CONFIG_TESTS;
      const index = new Map();
      if (!config || typeof config !== 'object') return index;

      const origRegistrar = window.registrarPreguntas;
      let currentBatch = [];

      window.registrarPreguntas = function(preguntas) {
        if (Array.isArray(preguntas)) {
          currentBatch.push(...preguntas);
        }
        if (typeof origRegistrar === 'function') {
          origRegistrar(preguntas);
        }
      };

      try {
        for (const [asig, files] of Object.entries(config)) {
          if (!Array.isArray(files)) continue;
          for (const ruta of files) {
            currentBatch = [];
            await new Promise((res) => {
              const s = document.createElement('script');
              s.src = ruta.replace(/^\//, '');
              s.onload = () => { s.remove(); res(); };
              s.onerror = () => { s.remove(); res(); };
              document.body.appendChild(s);
            });

            for (const rawQ of currentBatch) {
              if (!rawQ || typeof rawQ.pregunta !== 'string' || !Array.isArray(rawQ.opciones)) continue;
              const tema = (typeof rawQ.tema === 'string' && rawQ.tema.trim())
                ? rawQ.tema.trim()
                : (typeof rawQ.Tema === 'string' && rawQ.Tema.trim())
                  ? rawQ.Tema.trim()
                  : 'General';

              const qObj = { ...rawQ, tema };
              const h = shortHash(rawQ.pregunta);

              if (!index.has(h)) {
                index.set(h, {
                  q: qObj,
                  asig,
                  tema,
                  norm: normalizeText(rawQ.pregunta)
                });
              }
            }
          }
        }
      } finally {
        window.registrarPreguntas = origRegistrar;
      }

      originalBankIndex = index;
      return index;
    })();

    return originalBankPromise;
  }

  // --- CAPTURA AUTOMÁTICA DESDE EL DOM SIN DISPARAR CARGA PESADA ---
  function recordResultsFromReviewContainer(containerId, isTrivial = false) {
    if (!window.TestMasterUser?.getProfile()) return;
    const container = document.getElementById(containerId);
    if (!container) return;

    const items = Array.from(container.querySelectorAll('.review-item'));
    if (items.length === 0) return;

    const stats = getStats();
    let ok = 0;
    let fail = 0;

    // Detectar asignatura activa si viene en la cabecera del test (#label-category)
    const labelCat = document.getElementById('label-category')?.textContent || '';
    const activeAsigFromHeader = !isTrivial
      ? (Object.keys(window.CONFIG_TESTS || {}).find(cat => labelCat.startsWith(cat)) || null)
      : null;

    items.forEach(item => {
      const isOk = item.classList.contains('ok');
      const isBlank = item.classList.contains('blank');
      if (isBlank) return;

      const pTags = item.querySelectorAll('p');
      if (pTags.length < 2) return;

      const strongQ = pTags[0].querySelector('strong');
      const spanTema = pTags[0].querySelector('span');
      const rawPregunta = (strongQ ? strongQ.textContent : pTags[0].textContent).replace(/^\d+\.\s*/, '');
      const domTema = spanTema ? spanTema.textContent.replace(/^\[|\]$/g, '').trim() : 'General';

      const strongAns = pTags[1].querySelector('strong');
      const rawRespuesta = strongAns ? strongAns.textContent : '';

      let qHash = shortHash(rawPregunta);
      let bankEntry = originalBankIndex ? originalBankIndex.get(qHash) : null;

      // Si el índice ya estaba cargado en memoria, aprovechamos también su coincidencia exacta
      if (!bankEntry && originalBankIndex && originalBankIndex.size > 0) {
        const normDom = normalizeText(rawPregunta);
        for (const [h, entry] of originalBankIndex.entries()) {
          if (entry.norm === normDom) {
            qHash = h;
            bankEntry = entry;
            break;
          }
        }
      }

      const aHash = shortHash(rawRespuesta);
      const resolvedAsig = bankEntry?.asig || activeAsigFromHeader || 'Sin clasificar';
      const resolvedTema = bankEntry?.tema || domTema || 'General';

      if (isOk) {
        ok++;
        if (stats.failed[qHash]) {
          delete stats.failed[qHash];
        }
      } else {
        fail++;
        const prev = stats.failed[qHash];
        stats.failed[qHash] = {
          a: aHash,
          asig: resolvedAsig.slice(0, 45),
          t: resolvedTema.slice(0, 45),
          c: (prev?.c || 0) + 1,
          ts: Date.now()
        };
      }
    });

    if (ok + fail === 0) return;

    stats.totalExams += 1;
    stats.totalAnswered += (ok + fail);
    stats.totalOk += ok;
    stats.totalFail += fail;

    if (!isTrivial) {
      const scoreEl = document.getElementById('score-text');
      if (scoreEl) stats.lastScore = scoreEl.textContent.trim();
    }

    saveStats(stats);
  }

  // Observadores para detectar cuándo se muestran los resultados sin tocar tu JS
  function setupResultObservers() {
    const viewResults = document.getElementById('view-results');
    if (viewResults) {
      const obsExam = new MutationObserver(() => {
        if (!viewResults.classList.contains('hide')) {
          recordResultsFromReviewContainer('review-list', false);
        }
      });
      obsExam.observe(viewResults, { attributes: true, attributeFilter: ['class'] });
    }

    const viewTrivialSummary = document.getElementById('view-trivial-summary');
    if (viewTrivialSummary) {
      const obsTrivial = new MutationObserver(() => {
        if (!viewTrivialSummary.classList.contains('hide')) {
          recordResultsFromReviewContainer('trivial-review-list', true);
        }
      });
      obsTrivial.observe(viewTrivialSummary, { attributes: true, attributeFilter: ['class'] });
    }
  }

  // --- INTERFAZ DISCRETA PARA VER STATS Y REPASAR FALLOS ---
  let statsBtn = null;
  let statsPanel = null;
  let isRenderingPanel = false;

  function injectStatsUI() {
    const footerBox = document.querySelector('.trivial-footer-box');
    if (!footerBox) return;

    statsBtn = document.createElement('button');
    statsBtn.type = 'button';
    statsBtn.className = 'btn-trivial-toggle hide';
    statsBtn.style.marginLeft = '8px';
    statsBtn.textContent = '📊 Mis fallos (0)';

    statsPanel = document.createElement('div');
    statsPanel.className = 'trivial-panel hide';
    statsPanel.style.marginTop = '12px';

    const trivialSetup = document.getElementById('trivial-setup');
    footerBox.insertBefore(statsBtn, trivialSetup);
    footerBox.appendChild(statsPanel);

    statsBtn.addEventListener('click', () => {
      const opening = statsPanel.classList.contains('hide');
      statsPanel.classList.toggle('hide', !opening);
      if (opening) renderStatsPanel();
    });
  }

  function refreshStatsButton() {
    if (!statsBtn) return;
    const profile = window.TestMasterUser?.getProfile();
    if (!profile) {
      statsBtn.classList.add('hide');
      statsPanel?.classList.add('hide');
      return;
    }
    const stats = getStats();
    const failCount = Object.keys(stats.failed || {}).length;
    statsBtn.textContent = `📊 Mis fallos (${failCount})`;
    statsBtn.classList.remove('hide');
  }

  async function renderStatsPanel() {
    if (!statsPanel || isRenderingPanel) return;
    isRenderingPanel = true;

    try {
      const stats = getStats();
      const failedEntries = Object.entries(stats.failed || {});
      const accuracy = stats.totalAnswered > 0
        ? ((stats.totalOk / stats.totalAnswered) * 100).toFixed(1)
        : '0.0';

      if (failedEntries.length === 0) {
        statsPanel.innerHTML = `
          <div style="font-size: 0.9rem; line-height: 1.6;">
            <strong>Resumen sincronizado:</strong> ${stats.totalExams} test(s) · 
            ✅ ${stats.totalOk} aciertos · ❌ ${stats.totalFail} fallos (${accuracy}% precisión)
            ${stats.lastScore ? `· Última nota: <strong>${stats.lastScore}</strong>` : ''}
          </div>
          <p style="font-size: 0.85rem; color: var(--neutral); margin: 8px 0 0;">No tienes fallos pendientes registrados.</p>
        `;
        return;
      }

      // Mostrar aviso de carga solo si todavía no tenemos indexados los archivos originales
      if (!originalBankIndex) {
        statsPanel.innerHTML = `
          <div style="font-size: 0.9rem; line-height: 1.6;">
            <strong>Resumen sincronizado:</strong> ${stats.totalExams} test(s) · 
            ✅ ${stats.totalOk} aciertos · ❌ ${stats.totalFail} fallos (${accuracy}% precisión)
            ${stats.lastScore ? `· Última nota: <strong>${stats.lastScore}</strong>` : ''}
          </div>
          <p style="font-size: 0.88rem; color: var(--accent); font-weight: 600; margin: 10px 0 2px;">
            ⏳ Cargando tus errores...
          </p>
        `;
      }

      const bankIndex = await loadOriginalQuestionsIndex();

      // Desglose jerárquico: Asignatura -> Tema -> Hashes[]
      const byAsig = {};
      let needsBackfill = false;

      failedEntries.forEach(([hash, info]) => {
        const bankEntry = bankIndex.get(hash);
        const asig = bankEntry?.asig || info.asig || 'Sin clasificar';
        const tema = bankEntry?.tema || info.t || 'General';

        if (bankEntry && (info.asig !== bankEntry.asig || info.t !== bankEntry.tema)) {
          info.asig = bankEntry.asig;
          info.t = bankEntry.tema;
          needsBackfill = true;
        }

        if (!byAsig[asig]) {
          byAsig[asig] = { total: 0, hashes: [], topics: {} };
        }
        byAsig[asig].total += 1;
        byAsig[asig].hashes.push(hash);
        byAsig[asig].topics[tema] = (byAsig[asig].topics[tema] || 0) + 1;
      });

      if (needsBackfill) {
        saveStats(stats);
      }

      const breakdownHtml = Object.entries(byAsig)
        .sort((a, b) => b[1].total - a[1].total)
        .map(([asig, data]) => {
          const topicsList = Object.entries(data.topics)
            .sort((a, b) => b[1] - a[1])
            .map(([t, cnt]) => `<li>${t}: <strong>${cnt}</strong></li>`)
            .join('');

          return `
            <div style="background: var(--card); border: 1px solid var(--border); border-radius: 8px; padding: 10px 12px; margin-top: 8px;">
              <div style="display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap;">
                <span>📘 <strong>${asig}</strong> (${data.total} fallo${data.total === 1 ? '' : 's'})</span>
                <button type="button" class="btn btn-review-asig" data-asig="${encodeURIComponent(asig)}" style="padding: 5px 10px; font-size: 0.8rem;">
                  Repasar ${asig} (${data.total})
                </button>
              </div>
              <ul style="margin: 6px 0 0; padding-left: 20px; font-size: 0.84rem; color: var(--neutral);">
                ${topicsList}
              </ul>
            </div>
          `;
        })
        .join('');

      statsPanel.innerHTML = `
        <div style="font-size: 0.9rem; line-height: 1.6;">
          <strong>Resumen sincronizado:</strong> ${stats.totalExams} test(s) · 
          ✅ ${stats.totalOk} aciertos · ❌ ${stats.totalFail} fallos (${accuracy}% precisión)
          ${stats.lastScore ? `· Última nota: <strong>${stats.lastScore}</strong>` : ''}
        </div>
        <div style="margin-top: 10px; font-size: 0.86rem;">
          <strong>Desglose de fallos pendientes por asignatura y tema:</strong>
          ${breakdownHtml}
          <div style="margin-top: 12px;">
            <button type="button" id="btn-launch-failed-exam" class="btn" style="background: var(--danger); padding: 8px 14px; font-size: 0.85rem;">
              🎯 Repasar todas mis ${failedEntries.length} preguntas falladas
            </button>
          </div>
        </div>
      `;

      const launchAllBtn = statsPanel.querySelector('#btn-launch-failed-exam');
      if (launchAllBtn) {
        launchAllBtn.onclick = () => launchFailedQuestionsExam(
          new Set(Object.keys(stats.failed)),
          `Repaso de Fallos (${failedEntries.length})`,
          launchAllBtn
        );
      }

      statsPanel.querySelectorAll('.btn-review-asig').forEach(btn => {
        btn.onclick = () => {
          const asigName = decodeURIComponent(btn.dataset.asig || '');
          const hashes = byAsig[asigName]?.hashes || [];
          launchFailedQuestionsExam(
            new Set(hashes),
            `Repaso Fallos · ${asigName} (${hashes.length})`,
            btn
          );
        };
      });
    } finally {
      isRenderingPanel = false;
    }
  }

  // Recupera las preguntas desde el índice original (cargándolo si hiciera falta) y lanza el examen
  async function launchFailedQuestionsExam(targetHashesSet, customTitle, triggerBtn = null) {
    const config = window.CONFIG_TESTS;
    if (!config) return alert('No se encontró CONFIG_TESTS.');

    const origText = triggerBtn ? triggerBtn.textContent : '';
    if (triggerBtn) {
      triggerBtn.disabled = true;
      triggerBtn.textContent = '⏳ Cargando tus errores...';
    }

    try {
      const bankIndex = await loadOriginalQuestionsIndex();
      const matched = [];
      const seen = new Set();

      for (const h of targetHashesSet) {
        const entry = bankIndex.get(h);
        if (entry && !seen.has(h)) {
          seen.add(h);
          matched.push(entry.q);
        }
      }

      if (matched.length === 0) {
        alert('No se encontraron coincidencias en los archivos actuales de preguntas.');
        return;
      }

      if (typeof window.launchExam === 'function') {
        window.launchExam(customTitle || `Repaso de Fallos (${matched.length})`, matched, matched.length);
      } else {
        alert(`Se encontraron ${matched.length} preguntas falladas, pero window.launchExam no está disponible.`);
      }
    } finally {
      if (triggerBtn) {
        triggerBtn.disabled = false;
        triggerBtn.textContent = origText;
      }
    }
  }

  // --- INICIALIZACIÓN ---
  function boot() {
    injectStatsUI();
    setupResultObservers();
    refreshStatsButton();
    window.addEventListener('tm:user-ready', refreshStatsButton);
    window.addEventListener('tm:user-updated', refreshStatsButton);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
