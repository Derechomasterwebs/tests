/**
 * Motor global unificado de búsqueda (Apuntes + Leyes del BOE) para search.html y AI.html.
 * Carga dinámicamente sistemsearch/manifest.js y todos los shards asig_*.js / ley_*.js en paralelo.
 */
(function (global) {
  "use strict";

  const CURRENT_SCRIPT = document.currentScript;
  const BASE_URL = (() => {
    if (CURRENT_SCRIPT && CURRENT_SCRIPT.src) {
      return CURRENT_SCRIPT.src.replace(/\/[^/?#]+(?:[?#].*)?$/, "/");
    }
    return new URL("sistemsearch/", global.location.href).href;
  })();

  const SITE_ROOT = new URL("../", BASE_URL).href;

  // Solo stopwords gramaticales (NO excluimos "codigo", "civil", "penal", "ley" ni "derecho")
  const STOPWORDS_ES = new Set([
    "el", "la", "los", "las", "un", "una", "unos", "unas", "lo", "al", "del",
    "de", "en", "con", "por", "para", "sin", "sobre", "tras", "entre", "hasta",
    "que", "cual", "cuales", "quien", "quienes", "como", "cuando", "donde",
    "es", "son", "era", "fue", "ser", "esta", "estan", "hay", "tiene", "tienen",
    "se", "su", "sus", "le", "les", "me", "te", "nos", "os", "mi", "tu",
    "y", "o", "ni", "pero", "sino", "mas", "muy", "ya", "no", "si", "ante", "bajo",
    "articulo", "art", "arts", "establece", "dice", "regula", "significa",
    "segun", "explica", "dime", "puedo"
  ]);

  const ORDINALES_ART = "bis|ter|quater|quinquies|sexies|septies|octies|nonies|decies";

  let initPromise = null;
  let miniSearch = null;
  let manifestData = null;
  const docsById = new Map();
  const lawArticlesByNum = new Map(); // num -> array de docs de leyes (acceso O(1) para citas)
  const lawAliasEntries = [];         // [{ alias, id }] ordenados de más largo a más corto
  const asigAliasEntries = [];
  const realMarkdownCache = new Map();
  let vocabularyCount = 0;

  function normalizar(str) {
    return (str || "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase();
  }

  function escapeHtml(str) {
    return (str || "").replace(/[&<>"']/g, (m) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;"
    }[m]));
  }

  function escapeRegex(str) {
    return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  function loadScriptOnce(url) {
    return new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = url;
      s.async = true;
      s.onload = () => resolve(true);
      s.onerror = () => reject(new Error(`No se pudo cargar ${url}`));
      document.head.appendChild(s);
    });
  }

  function nextFrameYield() {
    return new Promise((resolve) => setTimeout(resolve, 0));
  }

  function prepareAliases(manifest) {
    lawAliasEntries.length = 0;
    asigAliasEntries.length = 0;

    (manifest.leyes || []).forEach((l) => {
      const aliases = new Set([normalizar(l.id), normalizar(l.name), ...(l.aliases || []).map(normalizar)]);
      aliases.forEach((a) => {
        if (a && a.length >= 2) lawAliasEntries.push({ alias: a, id: l.id });
      });
    });
    lawAliasEntries.sort((a, b) => b.alias.length - a.alias.length);

    (manifest.asignaturas || []).forEach((a) => {
      const aliases = new Set([normalizar(a.id), normalizar(a.name), ...(a.aliases || []).map(normalizar)]);
      aliases.forEach((al) => {
        if (al && al.length >= 2) asigAliasEntries.push({ alias: al, id: a.id });
      });
    });
    asigAliasEntries.sort((a, b) => b.alias.length - a.alias.length);
  }

  function resolveFilterIds(rawFilter, entries) {
    const norm = normalizar(rawFilter);
    const exact = new Set();
    const partial = new Set();
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      if (e.alias === norm || e.id === norm) exact.add(e.id);
      else if (e.alias.includes(norm) || e.id.includes(norm)) partial.add(e.id);
    }
    return exact.size > 0 ? exact : partial;
  }

  function detectLegalCitation(normQuery) {
    const detectedLawIds = new Set();
    for (let i = 0; i < lawAliasEntries.length; i++) {
      const { alias, id } = lawAliasEntries[i];
      const rx = new RegExp(`(?:^|\\W)${escapeRegex(alias)}(?:$|\\W)`, "i");
      if (rx.test(normQuery)) {
        detectedLawIds.add(id);
      }
    }

    const explicitRx = new RegExp(
      `\\b(?:art(?:iculo|\\.)?)\\s*(\\d+(?:\\s+(?:${ORDINALES_ART})(?:\\s+[a-z])?)?)\\b`,
      "i"
    );
    const anyNumRx = new RegExp(
      `\\b(\\d{1,4}(?:\\s+(?:${ORDINALES_ART})(?:\\s+[a-z])?)?)\\b`,
      "i"
    );

    const mExplicit = normQuery.match(explicitRx);
    if (mExplicit) {
      return {
        artNum: mExplicit[1].replace(/\s+/g, " ").trim(),
        explicitArt: true,
        lawIds: detectedLawIds
      };
    }

    const mNum = normQuery.match(anyNumRx);
    if (mNum) {
      return {
        artNum: mNum[1].replace(/\s+/g, " ").trim(),
        explicitArt: false,
        lawIds: detectedLawIds
      };
    }

    return {
      artNum: "",
      explicitArt: false,
      lawIds: detectedLawIds
    };
  }

  function parseQuery(input) {
    let q = input || "";
    let filterAsigRaw = null;
    let filterLeyRaw = null;

    const asigMatch = q.match(/\basig:([a-z0-9áéíóúñ_-]+)/i);
    if (asigMatch) {
      filterAsigRaw = normalizar(asigMatch[1]);
      q = q.replace(asigMatch[0], " ");
    }

    const leyMatch = q.match(/\bley:([a-z0-9áéíóúñ_-]+)/i);
    if (leyMatch) {
      filterLeyRaw = normalizar(leyMatch[1]);
      q = q.replace(leyMatch[0], " ");
    }

    const exactPhrases = [];
    const quoteRegex = /"([^"]+)"/g;
    let m;
    while ((m = quoteRegex.exec(q)) !== null) {
      if (m[1].trim()) exactPhrases.push(normalizar(m[1].trim()));
    }
    q = q.replace(quoteRegex, " ");

    const negativeTerms = [];
    const notRegex = /(?:^|\s)-([a-z0-9áéíóúñü]+)/gi;
    while ((m = notRegex.exec(q)) !== null) {
      if (m[1].trim()) negativeTerms.push(normalizar(m[1].trim()));
    }
    q = q.replace(notRegex, " ");

    const cleanQueryText = q.replace(/\s+/g, " ").trim();
    const normQuery = normalizar([cleanQueryText, ...exactPhrases].join(" "));
    const citation = detectLegalCitation(normQuery);

    const cleanTerms = normalizar(cleanQueryText)
      .split(/\s+/)
      .map((t) => t.replace(/[^a-z0-9]/g, ""))
      .filter((t) => t && (/^\d+$/.test(t) || (t.length >= 2 && !STOPWORDS_ES.has(t))));

    return {
      filterAsigIds: filterAsigRaw ? resolveFilterIds(filterAsigRaw, asigAliasEntries) : null,
      filterLeyIds: filterLeyRaw ? resolveFilterIds(filterLeyRaw, lawAliasEntries) : null,
      exactPhrases,
      negativeTerms,
      cleanTerms,
      cleanQueryText,
      citation
    };
  }

  function expandLegalQuery(q) {
    const norm = normalizar(q);
    let extra = "";
    if (/\bplazos?\b/.test(norm)) {
      extra += " prescripcion caducidad duracion anos meses dias habiles";
    }
    if (/\brequisitos?\b/.test(norm)) {
      extra += " elementos presupuestos condiciones";
    }
    return (q + extra).trim();
  }

  async function init(options = {}) {
    if (initPromise) return initPromise;

    const onProgress = typeof options.onProgress === "function" ? options.onProgress : () => {};

    initPromise = (async () => {
      const t0 = performance.now();

      if (typeof global.MiniSearch === "undefined") {
        throw new Error("MiniSearch no está cargado en la página.");
      }

      onProgress("Cargando catálogo de búsqueda...");
      if (!global.SISTEMSEARCH_MANIFEST) {
        await loadScriptOnce(new URL("manifest.js", BASE_URL).href);
      }
      manifestData = global.SISTEMSEARCH_MANIFEST;
      if (!manifestData) {
        throw new Error("No se encontró window.SISTEMSEARCH_MANIFEST.");
      }

      prepareAliases(manifestData);

      const allEntries = [
        ...(manifestData.asignaturas || []).map((x) => ({ ...x, kind: "asig" })),
        ...(manifestData.leyes || []).map((x) => ({ ...x, kind: "ley" }))
      ];

      onProgress(`Cargando ${allEntries.length} índices (apuntes y leyes)...`);
      global.SISTEMSEARCH_SHARDS = global.SISTEMSEARCH_SHARDS || {};

      await Promise.all(
        allEntries.map((entry) => {
          if (global.SISTEMSEARCH_SHARDS[entry.key]) return Promise.resolve(true);
          const url = new URL(entry.script, SITE_ROOT).href;
          return loadScriptOnce(url).catch((err) => {
            console.warn("[SistemSearch]", err.message);
            return false;
          });
        })
      );

      // Construir mapa de etiquetas/alias por grupo
      const aliasByGroup = new Map();
      (manifestData.asignaturas || []).forEach((a) => aliasByGroup.set(a.id, (a.aliases || []).join(" ")));
      (manifestData.leyes || []).forEach((l) => aliasByGroup.set(l.id, (l.aliases || []).join(" ")));

      const vocabSet = new Set();
      miniSearch = new global.MiniSearch({
        fields: ["title", "heading", "tags", "text"],
        storeFields: ["id"],
        processTerm: (term) => {
          const clean = normalizar(term).replace(/[^a-z0-9]/g, "");
          if (!clean) return null;
          if (!/^\d+$/.test(clean) && (clean.length < 2 || STOPWORDS_ES.has(clean))) return null;
          vocabSet.add(clean);
          return clean;
        },
        searchOptions: {
          boost: { title: 3.2, heading: 2.4, tags: 2.0, text: 1.0 },
          fuzzy: (term) => (/^\d+$/.test(term) || term.length < 5 ? false : 0.16),
          prefix: (term) => !/^\d+$/.test(term) && term.length >= 4,
          combineWith: "OR"
        }
      });

      docsById.clear();
      lawArticlesByNum.clear();

      const indexBatch = [];
      let notesCount = 0;
      let lawsCount = 0;

      for (let i = 0; i < allEntries.length; i++) {
        const entry = allEntries[i];
        const shard = global.SISTEMSEARCH_SHARDS[entry.key];
        if (!shard || !Array.isArray(shard.docs)) continue;

        const groupTags = aliasByGroup.get(entry.id) || entry.name;

        for (let j = 0; j < shard.docs.length; j++) {
          const raw = shard.docs[j];
          const isLaw = raw.k === "l";
          if (isLaw) lawsCount++;
          else notesCount++;

          const doc = {
            id: raw.id,
            kind: isLaw ? "law" : "note",
            groupId: raw.gid,
            groupName: raw.gname,
            temaId: raw.tid || "",
            artId: raw.aid || "",
            artNum: raw.num || "",
            title: raw.t || "",
            heading: raw.h || "",
            archivo: raw.f || "",
            derogado: Boolean(raw.der),
            historial: Boolean(raw.hist),
            text: raw.txt || "",
            url: isLaw
              ? `leyes.html?ley=${encodeURIComponent(raw.gid)}&art=${encodeURIComponent(raw.aid)}`
              : `apuntes.html?asig=${encodeURIComponent(raw.gid)}&tema=${encodeURIComponent(raw.tid)}`,
            normFull: normalizar(`${raw.t || ""}\n${raw.h || ""}\n${raw.txt || ""}`),
            normTags: normalizar(`${raw.gname || ""} ${groupTags}`)
          };

          docsById.set(doc.id, doc);

          if (isLaw && doc.artNum) {
            if (!lawArticlesByNum.has(doc.artNum)) {
              lawArticlesByNum.set(doc.artNum, []);
            }
            lawArticlesByNum.get(doc.artNum).push(doc);
            // También indexar por número base (ej. "42 bis a" -> "42") para búsquedas como "42 ljv"
            const baseNum = doc.artNum.split(" ")[0];
            if (baseNum && baseNum !== doc.artNum) {
              if (!lawArticlesByNum.has(baseNum)) lawArticlesByNum.set(baseNum, []);
              lawArticlesByNum.get(baseNum).push(doc);
            }
          }

          indexBatch.push({
            id: doc.id,
            title: doc.title,
            heading: doc.heading,
            tags: groupTags,
            text: doc.text
          });
        }
      }

      // Indexar en lotes para no congelar el hilo principal en móviles
      const CHUNK_SIZE = 1500;
      for (let start = 0; start < indexBatch.length; start += CHUNK_SIZE) {
        miniSearch.addAll(indexBatch.slice(start, start + CHUNK_SIZE));
        const done = Math.min(indexBatch.length, start + CHUNK_SIZE);
        onProgress(`Indexando documentos (${done}/${indexBatch.length})...`);
        if (done < indexBatch.length) {
          await nextFrameYield();
        }
      }

      vocabularyCount = vocabSet.size;
      const elapsedMs = performance.now() - t0;

      return {
        notesCount,
        lawsCount,
        totalDocs: docsById.size,
        vocabularyCount,
        asignaturasCount: (manifestData.asignaturas || []).length,
        leyesCount: (manifestData.leyes || []).length,
        elapsedMs,
        manifest: manifestData
      };
    })();

    return initPromise;
  }

  function passesFilters(doc, parsed, scope) {
    if (scope === "notes" && doc.kind !== "note") return false;
    if (scope === "laws" && doc.kind !== "law") return false;

    if (parsed.filterAsigIds) {
      if (doc.kind !== "note" || !parsed.filterAsigIds.has(doc.groupId)) return false;
    }
    if (parsed.filterLeyIds) {
      if (doc.kind !== "law" || !parsed.filterLeyIds.has(doc.groupId)) return false;
    }
    if (parsed.negativeTerms.some((neg) => doc.normFull.includes(neg) || doc.normTags.includes(neg))) {
      return false;
    }
    if (parsed.exactPhrases.length > 0 && !parsed.exactPhrases.every((p) => doc.normFull.includes(p))) {
      return false;
    }
    return true;
  }

  function search(rawInput, options = {}) {
    const t0 = performance.now();
    const scope = options.scope || "all"; // "all" | "notes" | "laws"
    const limit = typeof options.limit === "number" ? options.limit : 60;

    if (!miniSearch || !rawInput || rawInput.trim().length < 2) {
      return { results: [], total: 0, elapsedMs: 0, parsed: null, highlightTerms: [] };
    }

    const parsed = parseQuery(rawInput.trim());
    const queryBase = [parsed.cleanQueryText, ...parsed.exactPhrases].join(" ").trim();
    if (!queryBase) {
      return { results: [], total: 0, elapsedMs: 0, parsed, highlightTerms: [] };
    }

    const expandedQuery = expandLegalQuery(queryBase);
    const { citation } = parsed;
    const requestedNumbers = parsed.cleanTerms.filter((t) => /^\d+$/.test(t));

    // 1. Búsqueda BM25 unificada sobre apuntes + leyes
    const rawHits = miniSearch.search(expandedQuery, {
      filter: (res) => {
        const doc = docsById.get(res.id);
        return doc ? passesFilters(doc, parsed, scope) : false;
      }
    });

    const scoredMap = new Map();
    const nonNumericTerms = parsed.cleanTerms.filter((t) => !/^\d+$/.test(t));

    for (let i = 0; i < rawHits.length; i++) {
      const hit = rawHits[i];
      const doc = docsById.get(hit.id);
      if (!doc) continue;

      let score = hit.score;

      // Bonus por cobertura de todos los términos de la consulta
      if (parsed.cleanTerms.length > 1) {
        let matched = 0;
        for (let t = 0; t < parsed.cleanTerms.length; t++) {
          const term = parsed.cleanTerms[t];
          if (doc.normFull.includes(term) || doc.normTags.includes(term)) matched++;
        }
        const ratio = matched / parsed.cleanTerms.length;
        score *= 0.65 + ratio * 0.7;
      }

      // Bonus si se nombró explícitamente una ley en la consulta (ej. "prescripcion codigo penal")
      if (citation.lawIds.size > 0 && doc.kind === "law" && citation.lawIds.has(doc.groupId)) {
        score *= 1.45;
      }

      // Penalizar artículos derogados salvo coincidencia exacta de cita
      if (doc.kind === "law" && doc.derogado) {
        const exactMatchDerog = citation.artNum && doc.artNum === citation.artNum;
        if (!exactMatchDerog) score *= 0.35;
      }

      scoredMap.set(doc.id, { doc, score, exactCitation: false });
    }

    // 2. Inyección y refuerzo determinista de citas legales directas (ej. "138 cp", "art 1258 cc", "42 bis ljv")
    if (citation.artNum && scope !== "notes") {
      const candidates = lawArticlesByNum.get(citation.artNum) || [];
      for (let i = 0; i < candidates.length; i++) {
        const doc = candidates[i];
        if (!passesFilters(doc, parsed, scope)) continue;

        const isExactNum = doc.artNum === citation.artNum;
        const matchesLaw = citation.lawIds.size > 0 && citation.lawIds.has(doc.groupId);

        let boost = 0;
        if (matchesLaw && isExactNum) boost = 1000;
        else if (matchesLaw) boost = 450;
        else if (citation.explicitArt && isExactNum) boost = 220;
        else if (isExactNum && nonNumericTerms.length === 0) boost = 180;
        else if (isExactNum) boost = 45;

        if (boost > 0) {
          if (doc.derogado && !matchesLaw) boost *= 0.4;
          const prev = scoredMap.get(doc.id);
          if (prev) {
            prev.score += boost;
            prev.exactCitation = matchesLaw && isExactNum;
          } else {
            scoredMap.set(doc.id, { doc, score: boost, exactCitation: matchesLaw && isExactNum });
          }
        }
      }
    }

    // 3. Si el usuario buscó un número concreto sin especificar ley, priorizar docs que contengan ese número exacto
    let allScored = Array.from(scoredMap.values());
    if (requestedNumbers.length > 0 && !citation.lawIds.size) {
      for (let i = 0; i < allScored.length; i++) {
        const item = allScored[i];
        const hasExactNum = requestedNumbers.some((n) => new RegExp(`\\b${n}\\b`).test(item.doc.normFull));
        if (hasExactNum) item.score *= 1.35;
      }
    }

    allScored.sort((a, b) => b.score - a.score);

    const highlightTerms = [
      ...(citation.artNum ? [citation.artNum] : []),
      ...requestedNumbers,
      ...parsed.exactPhrases,
      ...nonNumericTerms.sort((a, b) => b.length - a.length),
      ...(expandedQuery !== queryBase ? ["prescripcion", "caducidad", "anos", "meses", "dias"] : [])
    ];

    const elapsedMs = performance.now() - t0;

    return {
      results: allScored.slice(0, limit),
      total: allScored.length,
      elapsedMs,
      parsed,
      highlightTerms
    };
  }

  /**
   * Recupera el archivo .md original real (desde CacheStorage offline o red) sin alterar su contenido.
   * Pensado para que AI.html (o cualquier vista de detalle) acceda tanto a la redacción vigente
   * como al bloque <!-- HISTORIAL_BOE --> completo.
   */
  async function fetchRealMarkdown(docOrPath, options = {}) {
    const relPath = typeof docOrPath === "string" ? docOrPath : docOrPath && docOrPath.archivo;
    if (!relPath) return { raw: "", vigente: "", historial: "", archivo: "" };

    if (!realMarkdownCache.has(relPath)) {
      const url = new URL(relPath, SITE_ROOT).href;
      const res = await fetch(url);
      if (!res.ok) return { raw: "", vigente: "", historial: "", archivo: relPath };
      const raw = await res.text();
      const parts = raw.split("<!-- HISTORIAL_BOE -->");
      realMarkdownCache.set(relPath, {
        raw,
        vigente: (parts[0] || "").trim(),
        historial: (parts[1] || "").trim(),
        archivo: relPath
      });
    }

    const entry = realMarkdownCache.get(relPath);
    if (options.incluirHistorial === false) {
      return { ...entry, raw: entry.vigente, historial: "" };
    }
    return entry;
  }

  function formatSnippet(rawText, highlightTerms, maxLen = 880) {
    let textoLimpio = (rawText || "").trim();

    if (textoLimpio.length > maxLen) {
      const normTxt = normalizar(textoLimpio);
      let bestIdx = -1;

      for (let i = 0; i < highlightTerms.length; i++) {
        const t = highlightTerms[i];
        if (!t) continue;
        const safe = escapeRegex(t);
        const rx = /^\d+$/.test(t) ? new RegExp(`\\b${safe}\\b`) : new RegExp(safe);
        const m = normTxt.match(rx);
        if (m) {
          bestIdx = m.index;
          break;
        }
      }

      let start = 0;
      if (bestIdx > 180) {
        const prevBreak = textoLimpio.lastIndexOf("\n", bestIdx - 60);
        start = prevBreak !== -1 ? prevBreak + 1 : Math.max(0, bestIdx - 140);
      }
      let end = Math.min(textoLimpio.length, start + maxLen);
      const nextBreak = textoLimpio.indexOf("\n", end - 40);
      if (nextBreak !== -1 && nextBreak < end + 90) end = nextBreak;

      textoLimpio =
        (start > 0 ? "[...] " : "") +
        textoLimpio.substring(start, end).trim() +
        (end < (rawText || "").trim().length ? " [...]" : "");
    }

    let safeHtml = escapeHtml(textoLimpio);

    const uniqueSorted = [...new Set(highlightTerms)]
      .filter((t) => t && t.length >= 2)
      .sort((a, b) => b.length - a.length);

    const accentMap = {
      a: "[aáàä]",
      e: "[eéèë]",
      i: "[iíìï]",
      o: "[oóòö]",
      u: "[uúùü]",
      n: "[nñ]"
    };

    for (let i = 0; i < uniqueSorted.length; i++) {
      const term = uniqueSorted[i];
      const pattern = escapeRegex(term).replace(/[aeioun]/gi, (ch) => accentMap[ch.toLowerCase()] || ch);
      const rx = /^\d+$/.test(term)
        ? new RegExp(`(?<![<\\w])(${pattern})(?![>\\w])`, "gi")
        : new RegExp(`(?![^<]*>)(${pattern})`, "gi");
      safeHtml = safeHtml.replace(rx, "<mark>$1</mark>");
    }

    return safeHtml;
  }

  global.SistemSearch = {
    init,
    search,
    fetchRealMarkdown,
    formatSnippet,
    normalizar,
    escapeHtml,
    getManifest: () => manifestData,
    getDoc: (id) => docsById.get(id) || null
  };
})(window);
