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

  function getDefaultStats() {
    return {
      totalExams: 0,
      totalAnswered: 0,
      totalOk: 0,
      totalFail: 0,
      lastScore: null,
      // Diccionario compacto: { [qHash]: { a: aHash, t: tema, c: vecesFallada, ts: timestamp } }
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
    // Recortar si supera el máximo manteniendo los más recientes
    const entries = Object.entries(stats.failed || {});
    if (entries.length > MAX_FAILED_HASHES) {
      entries.sort((a, b) => (b[1].ts || 0) - (a[1].ts || 0));
      stats.failed = Object.fromEntries(entries.slice(0, MAX_FAILED_HASHES));
    }
    window.TestMasterUser.setPluginData(PLUGIN_ID, stats);
    refreshStatsButton();
  }

  // --- CAPTURA AUTOMÁTICA DESDE EL DOM DE REVISIÓN ---
  function recordResultsFromReviewContainer(containerId, isTrivial = false) {
    if (!window.TestMasterUser?.getProfile()) return;
    const container = document.getElementById(containerId);
    if (!container) return;

    const items = Array.from(container.querySelectorAll('.review-item'));
    if (items.length === 0) return;

    const stats = getStats();
    let ok = 0;
    let fail = 0;

    items.forEach(item => {
      const isOk = item.classList.contains('ok');
      const isBlank = item.classList.contains('blank');
      if (isBlank) return;

      const pTags = item.querySelectorAll('p');
      if (pTags.length < 2) return;

      // Extraer enunciado quitando el número inicial ("1. ") y el [Tema]
      const strongQ = pTags[0].querySelector('strong');
      const spanTema = pTags[0].querySelector('span');
      const rawPregunta = (strongQ ? strongQ.textContent : pTags[0].textContent).replace(/^\d+\.\s*/, '');
      const tema = spanTema ? spanTema.textContent.replace(/^\[|\]$/g, '').trim() : 'General';

      // Extraer respuesta marcada por el usuario
      const strongAns = pTags[1].querySelector('strong');
      const rawRespuesta = strongAns ? strongAns.textContent : '';

      const qHash = shortHash(rawPregunta);
      const aHash = shortHash(rawRespuesta);

      if (isOk) {
        ok++;
        // Si antes la tenía fallada y ahora la acierta, la borramos de fallos pendientes
        if (stats.failed[qHash]) {
          delete stats.failed[qHash];
        }
      } else {
        fail++;
        const prev = stats.failed[qHash];
        stats.failed[qHash] = {
          a: aHash,
          t: tema.slice(0, 40),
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

  function renderStatsPanel() {
    if (!statsPanel) return;
    const stats = getStats();
    const failedEntries = Object.entries(stats.failed || {});
    const accuracy = stats.totalAnswered > 0
      ? ((stats.totalOk / stats.totalAnswered) * 100).toFixed(1)
      : '0.0';

    // Agrupar fallos por tema
    const byTopic = {};
    failedEntries.forEach(([, info]) => {
      const t = info.t || 'General';
      byTopic[t] = (byTopic[t] || 0) + 1;
    });

    const topicsHtml = Object.entries(byTopic)
      .sort((a, b) => b[1] - a[1])
      .map(([t, cnt]) => `<li><strong>${t}</strong>: ${cnt} fallo(s) pendiente(s)</li>`)
      .join('');

    statsPanel.innerHTML = `
      <div style="font-size: 0.9rem; line-height: 1.6;">
        <strong>Resumen sincronizado:</strong> ${stats.totalExams} test(s) · 
        ✅ ${stats.totalOk} aciertos · ❌ ${stats.totalFail} fallos (${accuracy}% precisión)
        ${stats.lastScore ? `· Última nota: <strong>${stats.lastScore}</strong>` : ''}
      </div>
      ${failedEntries.length > 0 ? `
        <div style="margin-top: 8px; font-size: 0.86rem;">
          <strong>Temas con fallos por limpiar:</strong>
          <ul style="margin: 4px 0 10px; padding-left: 18px;">${topicsHtml}</ul>
          <button type="button" id="btn-launch-failed-exam" class="btn" style="background: var(--danger); padding: 8px 14px; font-size: 0.85rem;">
            🎯 Repasar mis ${failedEntries.length} preguntas falladas
          </button>
        </div>
      ` : `<p style="font-size: 0.85rem; color: var(--neutral); margin: 8px 0 0;">No tienes fallos pendientes registrados.</p>`}
    `;

    const launchBtn = statsPanel.querySelector('#btn-launch-failed-exam');
    if (launchBtn) {
      launchBtn.onclick = () => launchFailedQuestionsExam(new Set(Object.keys(stats.failed)));
    }
  }

  // Carga todos los archivos de CONFIG_TESTS, filtra por los hashes fallados y lanza el examen
  async function launchFailedQuestionsExam(targetHashesSet) {
    const config = window.CONFIG_TESTS;
    if (!config) return alert('No se encontró CONFIG_TESTS.');

    const btn = document.getElementById('btn-launch-failed-exam');
    if (btn) { btn.disabled = true; btn.textContent = 'Buscando preguntas falladas...'; }

    // Interceptar registrarPreguntas temporalmente para capturar lo que carguen los scripts
    const origRegistrar = window.registrarPreguntas;
    const collected = [];
    window.registrarPreguntas = function(preguntas) {
      if (Array.isArray(preguntas)) {
        collected.push(...preguntas.map(q => ({
          ...q,
          tema: (typeof q.tema === 'string' && q.tema.trim())
            ? q.tema.trim()
            : (typeof q.Tema === 'string' && q.Tema.trim())
              ? q.Tema.trim()
              : 'General'
        })));
      }
      if (typeof origRegistrar === 'function') origRegistrar(preguntas);
    };

    try {
      const allFiles = [...new Set(Object.values(config).flat())];
      await Promise.all(allFiles.map(ruta => new Promise((res) => {
        const s = document.createElement('script');
        s.src = ruta.replace(/^\//, '');
        s.onload = () => { s.remove(); res(); };
        s.onerror = () => { s.remove(); res(); };
        document.body.appendChild(s);
      })));

      // Deduplicar preguntas y quedarnos solo con las que coinciden con los hashes fallados
      const seen = new Set();
      const matched = [];
      for (const q of collected) {
        if (!q || typeof q.pregunta !== 'string') continue;
        const h = shortHash(q.pregunta);
        if (targetHashesSet.has(h) && !seen.has(h)) {
          seen.add(h);
          matched.push(q);
        }
      }

      if (matched.length === 0) {
        alert('No se encontraron coincidencias en los archivos actuales.');
        return;
      }

      // Usamos tu propia función launchExam si es accesible o simulamos el inicio
      if (typeof window.launchExam === 'function') {
        window.launchExam(`Repaso de Fallos (${matched.length})`, matched, matched.length);
      } else {
        alert(`Se encontraron ${matched.length} preguntas falladas. Para lanzarlas directo con menos de 10 preguntas, expón window.launchExam = launchExam en tu HTML.`);
      }
    } finally {
      window.registrarPreguntas = origRegistrar;
      if (btn) { btn.disabled = false; btn.textContent = `🎯 Repasar mis ${targetHashesSet.size} preguntas falladas`; }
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
