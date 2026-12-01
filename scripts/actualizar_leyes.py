import argparse
import hashlib
import json
import re
import time
import unicodedata
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET
from datetime import datetime, timezone
from pathlib import Path
from bs4 import BeautifulSoup

BASE_DIR = Path(__file__).resolve().parent.parent
LEYES_DIR = BASE_DIR / "leyes"
LISTA_FILE = LEYES_DIR / "lista_leyes.txt"
CONFIG_JS_FILE = LEYES_DIR / "leyes_config.js"

MARCADOR_HISTORIAL = "<!-- HISTORIAL_BOE -->"
CABECERA_HISTORIAL = "## 📜 Historial de redacciones anteriores"
API_BASE = "https://www.boe.es/datosabiertos/api/legislacion-consolidada/id"

HEADERS_BASE = {
    "User-Agent": "Mozilla/5.0 (compatible; EstudioJuridicoMBC/1.0; +https://github.com)"
}

ORDINAL_LATINO = (
    r"(?:bis|ter|qu[aá]ter|quinquies|sexies|septies|octies|"
    r"novies|decies|undecies|duodecies|terdecies|quaterdecies)"
)

PATRON_ARTICULO_INICIO = re.compile(r"^(?:art[íi]culos?|arts?\.?)\b", re.IGNORECASE)

PATRON_DEROGADO = re.compile(
    r"\b(?:derogad[oa]s?|suprimid[oa]s?|sin\s+contenido|anulad[oa]s?|"
    r"declarad[oa]s?\s+inconstitucional(?:es)?|dejado\s+sin\s+efecto)\b",
    re.IGNORECASE,
)

PALABRAS_NOTA_MOD = (
    "modifica",
    "añade",
    "redacción",
    "deroga",
    "suprime",
    "renumera",
    "anula",
    "inconstitucional",
    "corrección de errores",
)


# ---------------------------------------------------------------------------
# Utilidades de texto, slugs y detección de casos especiales del BOE
# ---------------------------------------------------------------------------


def slugify(texto: str) -> str:
    texto = unicodedata.normalize("NFKD", texto).encode("ascii", "ignore").decode("ascii")
    texto = re.sub(r"[^a-zA-Z0-9]+", "-", texto.lower()).strip("-")
    return texto or "ley"


def slug_articulo(encabezado: str) -> str:
    """
    Convierte 'Artículo 588 bis a. Principios rectores.' en 'art-588-bis-a',
    soportando ordinales latinos, letras encadenadas y subnúmeros (ej. '20 bis 1').
    """
    m = re.search(
        rf"(?:art[íi]culo|art\.?)\s+"
        rf"(\d+(?:\s+{ORDINAL_LATINO}(?:\s+(?:[a-z]|\d+)(?=\s*[\.\-\–\—\:\(\[]|\s*$))?|"
        rf"\s+[a-z](?=\s*[\.\-\–\—\:\(\[]|\s*$))?)",
        encabezado,
        re.IGNORECASE,
    )
    if m:
        return f"art-{slugify(m.group(1))}"
    limpio = encabezado.strip().rstrip(".")
    return slugify(limpio)[:50]


def extraer_numeros_agrupados(titulo: str) -> list[int]:
    """
    Detecta bloques agrupados en plural:
    - 'Artículos 617 a 639. (Derogados)' / 'Arts. 617 al 639'
    - 'Artículos 10 y 11. (Derogados)'
    - 'Artículos 10, 11 y 12. (Sin contenido)'
    - 'Artículos 10 a 12 y 15.'
    """
    m = re.match(
        r"^(?:art[íi]culos|arts\.?)\s+([\d\s,yal]+?)"
        r"(?=\s*(?:[\.\(\[\-\–\—\:]|derogad|suprimid|sin\s+contenido|anulad)|\s*$)",
        titulo,
        re.IGNORECASE,
    )
    if not m:
        return []

    expr = m.group(1).strip()
    if not re.search(r"\b(?:a|al|y)\b|,", expr, re.IGNORECASE):
        return []

    numeros: list[int] = []
    partes = re.split(r"\s*,\s*|\s+y\s+", expr, flags=re.IGNORECASE)
    for parte in partes:
        parte = parte.strip()
        if not parte:
            continue
        rango = re.fullmatch(r"(\d+)\s+(?:a|al)\s+(\d+)", parte, re.IGNORECASE)
        if rango:
            ini, fin = int(rango.group(1)), int(rango.group(2))
            if ini <= fin and (fin - ini) <= 300:
                numeros.extend(range(ini, fin + 1))
            else:
                return []
        elif parte.isdigit():
            numeros.append(int(parte))
        else:
            return []

    return numeros if len(numeros) > 1 else []


def es_articulo_derogado(titulo: str, cuerpo: str) -> bool:
    if PATRON_DEROGADO.search(titulo):
        return True
    if len(cuerpo) <= 120 and PATRON_DEROGADO.search(cuerpo):
        return True
    return False


def texto_derogado_por_defecto(titulo: str) -> str:
    m = re.search(r"\(([^)]+)\)", titulo)
    if m and PATRON_DEROGADO.search(m.group(1)):
        return f"({m.group(1).strip()})"
    return "(Derogado)"


def extraer_id_boe(texto: str) -> str | None:
    m = re.search(r"\b(BOE-[A-Z]-\d{4}-\d{1,6})\b", texto, re.IGNORECASE)
    return m.group(1).upper() if m else None


def resolver_id_boe(url: str, prev_cat: dict | None = None) -> str | None:
    """
    Obtiene el identificador BOE-A-... tanto desde URLs clásicas (?id=BOE-A-...)
    como desde enlaces ELI (/eli/es/.../con), reutilizando el ID cacheado si existe.
    """
    id_directo = extraer_id_boe(url)
    if id_directo:
        return id_directo

    if prev_cat and prev_cat.get("idBoe"):
        id_cache = extraer_id_boe(prev_cat["idBoe"])
        if id_cache:
            return id_cache

    if "/eli/" in url.lower():
        try:
            req = urllib.request.Request(url, headers=HEADERS_BASE)
            with urllib.request.urlopen(req, timeout=20) as resp:
                id_redir = extraer_id_boe(resp.geturl())
                if id_redir:
                    return id_redir
                inicio_html = resp.read(25000).decode("utf-8", errors="replace")
                return extraer_id_boe(inicio_html)
        except Exception:
            return None

    return None


def tabla_a_markdown(filas: list[list[str]]) -> str:
    filas_limpias = [
        [c.replace("|", "\\|").strip() for c in fila]
        for fila in filas
        if any(c.strip() for c in fila)
    ]
    if not filas_limpias:
        return ""
    num_cols = max(len(f) for f in filas_limpias)
    normalizadas = [f + [""] * (num_cols - len(f)) for f in filas_limpias]

    lineas = [
        "| " + " | ".join(normalizadas[0]) + " |",
        "| " + " | ".join(["---"] * num_cols) + " |",
    ]
    for fila in normalizadas[1:]:
        lineas.append("| " + " | ".join(fila) + " |")
    return "\n".join(lineas)


def actualizar_jerarquia_por_texto(jerarquia: dict[str, str], texto: str) -> None:
    """Clasifica un encabezado por su texto cuando las clases CSS no son estándar."""
    t = texto.strip()
    if not t:
        return
    if re.match(r"^LIBRO\b", t, re.IGNORECASE):
        jerarquia["libro"] = t
        jerarquia["titulo"] = ""
        jerarquia["capitulo"] = ""
        jerarquia["seccion"] = ""
    elif re.match(r"^T[ÍI]TULO\b", t, re.IGNORECASE):
        jerarquia["titulo"] = t
        jerarquia["capitulo"] = ""
        jerarquia["seccion"] = ""
    elif re.match(r"^CAP[ÍI]TULO\b", t, re.IGNORECASE):
        jerarquia["capitulo"] = t
        jerarquia["seccion"] = ""
    elif re.match(r"^SECCI[ÓO]N\b", t, re.IGNORECASE):
        jerarquia["seccion"] = t


def deduplicar_slugs(articulos: list[dict]) -> list[dict]:
    vistos: dict[str, int] = {}
    for art in articulos:
        base = art["slug"]
        if base in vistos:
            vistos[base] += 1
            art["slug"] = f"{base}-{vistos[base]}"
        else:
            vistos[base] = 1
    return articulos


def construir_entradas_articulo(
    titulo: str,
    cuerpo_sin_titulo: str,
    jerarquia: dict[str, str],
    nota_mod: str,
) -> list[dict]:
    """Construye uno o varios diccionarios de artículo (expandiendo rangos/pares agrupados)."""
    resultados: list[dict] = []

    nums_agrupados = extraer_numeros_agrupados(titulo)
    if nums_agrupados:
        texto_bloque = cuerpo_sin_titulo or texto_derogado_por_defecto(titulo)
        derogado = es_articulo_derogado(titulo, texto_bloque)
        for num in nums_agrupados:
            tit_ind = f"Artículo {num}."
            resultados.append({
                "slug": f"art-{num}",
                "titulo": tit_ind,
                "markdown": f"# {tit_ind}\n\n{texto_bloque}",
                "libro": jerarquia["libro"],
                "tituloNorma": jerarquia["titulo"],
                "capitulo": jerarquia["capitulo"],
                "seccion": jerarquia["seccion"],
                "notaMod": nota_mod,
                "derogado": derogado,
            })
        return resultados

    if not cuerpo_sin_titulo:
        if PATRON_DEROGADO.search(titulo):
            cuerpo_sin_titulo = texto_derogado_por_defecto(titulo)
        else:
            return []

    cuerpo_md = f"# {titulo}\n\n{cuerpo_sin_titulo}".strip()
    if len(cuerpo_md) <= len(titulo) + 4:
        return []

    resultados.append({
        "slug": slug_articulo(titulo),
        "titulo": titulo,
        "markdown": cuerpo_md,
        "libro": jerarquia["libro"],
        "tituloNorma": jerarquia["titulo"],
        "capitulo": jerarquia["capitulo"],
        "seccion": jerarquia["seccion"],
        "notaMod": nota_mod,
        "derogado": es_articulo_derogado(titulo, cuerpo_sin_titulo),
    })
    return resultados


# ---------------------------------------------------------------------------
# Capa HTTP y llamadas a la API de Legislación Consolidada del BOE
# ---------------------------------------------------------------------------


def http_get(
    url: str, accept: str | None = None, timeout: int = 35, reintentos: int = 2
) -> str:
    headers = dict(HEADERS_BASE)
    if accept:
        headers["Accept"] = accept

    ultimo_error: Exception | None = None
    for intento in range(reintentos):
        try:
            req = urllib.request.Request(url, headers=headers)
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                charset = resp.headers.get_content_charset() or "utf-8"
                return resp.read().decode(charset, errors="replace")
        except urllib.error.HTTPError as exc:
            if 400 <= exc.code < 500 and exc.code != 429:
                raise
            ultimo_error = exc
        except Exception as exc:
            ultimo_error = exc

        if intento < reintentos - 1:
            time.sleep(2.0 * (intento + 1))

    raise ultimo_error  # type: ignore[misc]


def consultar_metadatos_api(id_boe: str) -> dict | None:
    """Consulta /id/{id}/metadatos en JSON para detectar cambios sin descargar la ley entera."""
    url = f"{API_BASE}/{id_boe}/metadatos"
    try:
        raw = http_get(url, accept="application/json", timeout=20)
        payload = json.loads(raw)
        if str(payload.get("status", {}).get("code")) != "200":
            return None
        data = payload.get("data") or {}
        if isinstance(data, dict) and isinstance(data.get("metadatos"), dict):
            return data["metadatos"]
        return data if isinstance(data, dict) else None
    except Exception:
        return None


def descargar_texto_api(id_boe: str) -> str:
    url = f"{API_BASE}/{id_boe}/texto"
    return http_get(url, accept="application/xml", timeout=45)


def descargar_html(url: str) -> str:
    return http_get(url, accept="text/html,application/xhtml+xml", timeout=35)


# ---------------------------------------------------------------------------
# Parser PRINCIPAL: XML de la API de Legislación Consolidada
# ---------------------------------------------------------------------------


def tag_local(el: ET.Element) -> str:
    return el.tag.split("}")[-1].lower() if isinstance(el.tag, str) else ""


def limpiar_texto_xml(el: ET.Element) -> str:
    partes: list[str] = []

    def recorrer(nodo: ET.Element) -> None:
        if tag_local(nodo) == "br":
            partes.append(" ")
        if nodo.text:
            partes.append(nodo.text)
        for hijo in nodo:
            recorrer(hijo)
            if hijo.tail:
                partes.append(hijo.tail)

    recorrer(el)
    return " ".join("".join(partes).split())


def tabla_xml_a_markdown(table_el: ET.Element) -> str:
    filas: list[list[str]] = []
    for tr in table_el.iter():
        if tag_local(tr) != "tr":
            continue
        celdas = [
            limpiar_texto_xml(td)
            for td in tr
            if tag_local(td) in ("th", "td")
        ]
        if celdas:
            filas.append(celdas)
    return tabla_a_markdown(filas)


def seleccionar_version_vigente(
    bloque_el: ET.Element, hoy_aaaammdd: str
) -> tuple[ET.Element | None, str]:
    """
    Devuelve la <version> vigente a fecha de hoy y, si existiera una versión
    futura publicada en vacatio legis, su fecha_vigencia más próxima.
    """
    versiones = [el for el in bloque_el if tag_local(el) == "version"]
    if not versiones:
        return None, ""

    vigentes: list[tuple[str, int, ET.Element]] = []
    futuras: list[tuple[str, int, ET.Element]] = []

    for idx, ver in enumerate(versiones):
        f_vig = (ver.attrib.get("fecha_vigencia") or "").strip()
        f_pub = (ver.attrib.get("fecha_publicacion") or "").strip()
        if len(f_vig) == 8 and f_vig.isdigit() and f_vig > hoy_aaaammdd:
            futuras.append((f_vig, idx, ver))
        else:
            clave = f_vig or f_pub or ""
            vigentes.append((clave, idx, ver))

    proxima_vigencia = min((f for f, _, _ in futuras), default="")

    if vigentes:
        vigentes.sort(key=lambda item: (item[0], item[1]))
        return vigentes[-1][2], proxima_vigencia

    futuras.sort(key=lambda item: (item[0], item[1]))
    return futuras[0][2], proxima_vigencia


def actualizar_jerarquia_xml(
    jerarquia: dict[str, str], version_el: ET.Element, titulo_bloque: str
) -> None:
    p_elems = [el for el in version_el.iter() if tag_local(el) == "p"]

    def buscar_por_clase(patron: str) -> list[str]:
        rx = re.compile(patron, re.IGNORECASE)
        return [
            limpiar_texto_xml(p)
            for p in p_elems
            if rx.search(p.attrib.get("class", "")) and limpiar_texto_xml(p)
        ]

    libro_partes = buscar_por_clase(r"\blibro(?:_num|_tit)?\b")
    tit_num = buscar_por_clase(r"\btitulo_num\b")
    tit_nom = buscar_por_clase(r"\btitulo_tit\b")
    cap_num = buscar_por_clase(r"\bcapitulo_num\b")
    cap_nom = buscar_por_clase(r"\bcapitulo_tit\b")
    sec_partes = buscar_por_clase(r"\bseccion(?:_num|_tit)?\b")

    actualizado = False

    if libro_partes:
        jerarquia["libro"] = " — ".join(libro_partes)
        jerarquia["titulo"] = ""
        jerarquia["capitulo"] = ""
        jerarquia["seccion"] = ""
        actualizado = True

    if tit_num or tit_nom:
        jerarquia["titulo"] = " — ".join(tit_num + tit_nom)
        jerarquia["capitulo"] = ""
        jerarquia["seccion"] = ""
        actualizado = True

    if cap_num or cap_nom:
        jerarquia["capitulo"] = " — ".join(cap_num + cap_nom)
        jerarquia["seccion"] = ""
        actualizado = True

    if sec_partes:
        jerarquia["seccion"] = " — ".join(sec_partes)
        actualizado = True

    if not actualizado:
        textos = [limpiar_texto_xml(p) for p in p_elems if limpiar_texto_xml(p)]
        combinado = " — ".join(textos) if textos else titulo_bloque
        actualizar_jerarquia_por_texto(jerarquia, combinado)


def extraer_nota_mod_xml(version_el: ET.Element) -> str:
    notas: list[str] = []
    for child in version_el:
        if tag_local(child) == "blockquote":
            for p in child.iter():
                if tag_local(p) == "p":
                    txt = limpiar_texto_xml(p)
                    if txt:
                        notas.append(txt)
            if not notas:
                txt_bq = limpiar_texto_xml(child)
                if txt_bq:
                    notas.append(txt_bq)

    for nota in notas:
        if any(k in nota.lower() for k in PALABRAS_NOTA_MOD):
            return nota
    if notas:
        return notas[0]

    id_norma = (version_el.attrib.get("id_norma") or "").strip()
    f_vig = (version_el.attrib.get("fecha_vigencia") or "").strip()
    if id_norma and f_vig and len(f_vig) == 8:
        fecha_fmt = f"{f_vig[:4]}-{f_vig[4:6]}-{f_vig[6:]}"
        return f"Ref. {id_norma} (vigencia {fecha_fmt})"
    return ""


def extraer_articulos_api_xml(xml_str: str, hoy_aaaammdd: str) -> tuple[list[dict], str]:
    """
    Parsea /datosabiertos/api/legislacion-consolidada/id/{id}/texto.
    Devuelve (lista_articulos, proxima_vigencia_global).
    """
    root = ET.fromstring(xml_str)
    status_code = root.findtext("./status/code")
    if status_code and status_code.strip() != "200":
        raise RuntimeError(f"API BOE devolvió status {status_code}")

    texto_node = root.find("./data/texto")
    if texto_node is None:
        return [], ""

    articulos: list[dict] = []
    proxima_vigencia_ley = ""
    jerarquia = {"libro": "", "titulo": "", "capitulo": "", "seccion": ""}

    for bloque in texto_node:
        if tag_local(bloque) != "bloque":
            continue

        fecha_cad = (bloque.attrib.get("fecha_caducidad") or "").strip()
        if len(fecha_cad) == 8 and fecha_cad.isdigit() and fecha_cad <= hoy_aaaammdd:
            continue

        tipo = (bloque.attrib.get("tipo") or "").strip().lower()
        titulo_attr = " ".join((bloque.attrib.get("titulo") or "").split())

        version_el, prox_vig = seleccionar_version_vigente(bloque, hoy_aaaammdd)
        if prox_vig and (not proxima_vigencia_ley or prox_vig < proxima_vigencia_ley):
            proxima_vigencia_ley = prox_vig
        if version_el is None:
            continue

        if tipo == "encabezado":
            actualizar_jerarquia_xml(jerarquia, version_el, titulo_attr)
            continue

        if tipo not in ("precepto", "parte_dispositiva", ""):
            continue

        titulo_el = None
        for child in version_el:
            if tag_local(child) == "p" and re.search(
                r"\barticulo\b", child.attrib.get("class", ""), re.IGNORECASE
            ):
                titulo_el = child
                break

        titulo = limpiar_texto_xml(titulo_el) if titulo_el is not None else titulo_attr
        if not PATRON_ARTICULO_INICIO.match(titulo):
            continue

        nota_mod = extraer_nota_mod_xml(version_el)

        parrafos_md: list[str] = []
        for child in version_el:
            if child is titulo_el:
                continue
            tag = tag_local(child)

            if tag == "blockquote":
                continue

            if tag == "table":
                md_tabla = tabla_xml_a_markdown(child)
                if md_tabla:
                    parrafos_md.append(md_tabla)
                    parrafos_md.append("")
                continue

            if tag in ("ul", "ol"):
                for li in child.iter():
                    if tag_local(li) == "li":
                        txt_li = limpiar_texto_xml(li)
                        if txt_li:
                            parrafos_md.append(f"- {txt_li}")
                parrafos_md.append("")
                continue

            if tag == "p":
                clases = child.attrib.get("class", "").lower().split()
                if any(c in ("pie_unico", "nota", "nota_pie", "linksubir") for c in clases):
                    continue
                txt = limpiar_texto_xml(child)
                if txt:
                    parrafos_md.append(txt)
                    parrafos_md.append("")

        cuerpo_sin_titulo = "\n".join(parrafos_md).strip()
        articulos.extend(
            construir_entradas_articulo(titulo, cuerpo_sin_titulo, jerarquia, nota_mod)
        )

    return deduplicar_slugs(articulos), proxima_vigencia_ley


# ---------------------------------------------------------------------------
# Parser RESPALDO (Fallback): HTML consolidado de boe.es
# ---------------------------------------------------------------------------


def limpiar_texto_html(el) -> str:
    return " ".join(el.get_text(" ", strip=True).split())


def tabla_html_a_markdown(table_el) -> str:
    filas: list[list[str]] = []
    for tr in table_el.find_all("tr"):
        celdas = [limpiar_texto_html(td) for td in tr.find_all(["th", "td"], recursive=False)]
        if celdas:
            filas.append(celdas)
    return tabla_a_markdown(filas)


def extraer_articulos_boe_html(html: str) -> list[dict]:
    """
    Parser HTML consolidado mejorado (usado como respaldo automático si la API
    no tiene la norma consolidada o sufre un fallo temporal).
    """
    soup = BeautifulSoup(html, "html.parser")
    articulos: list[dict] = []
    jerarquia = {"libro": "", "titulo": "", "capitulo": "", "seccion": ""}

    for bloque in soup.select("div.bloque"):
        libros = bloque.find_all(
            ["h3", "h4", "p"], class_=re.compile(r"\blibro(?:_num|_tit)?\b", re.I)
        )
        if libros:
            jerarquia["libro"] = " — ".join(
                limpiar_texto_html(x) for x in libros if limpiar_texto_html(x)
            )
            jerarquia["titulo"] = ""
            jerarquia["capitulo"] = ""
            jerarquia["seccion"] = ""

        tit_num = bloque.find(["h3", "h4"], class_=re.compile(r"titulo_num", re.I))
        tit_nom = bloque.find(["h3", "h4"], class_=re.compile(r"titulo_tit", re.I))
        if tit_num or tit_nom:
            partes = [limpiar_texto_html(x) for x in (tit_num, tit_nom) if x]
            jerarquia["titulo"] = " — ".join(partes)
            jerarquia["capitulo"] = ""
            jerarquia["seccion"] = ""

        cap_num = bloque.find(["h3", "h4"], class_=re.compile(r"capitulo_num", re.I))
        cap_nom = bloque.find(["h3", "h4"], class_=re.compile(r"capitulo_tit", re.I))
        if cap_num or cap_nom:
            partes = [limpiar_texto_html(x) for x in (cap_num, cap_nom) if x]
            jerarquia["capitulo"] = " — ".join(partes)
            jerarquia["seccion"] = ""

        secciones = bloque.find_all(
            ["h3", "h4", "h5"], class_=re.compile(r"\bseccion(?:_num|_tit)?\b", re.I)
        )
        if secciones:
            jerarquia["seccion"] = " — ".join(
                limpiar_texto_html(x) for x in secciones if limpiar_texto_html(x)
            )

        titulo_el = bloque.find(
            ["h6", "h5", "h4", "h3", "p"], class_=re.compile(r"\barticulo\b", re.I)
        )
        if not titulo_el:
            titulo_el = bloque.find(["h6", "h5", "h4", "h3"])
        if not titulo_el:
            continue

        titulo = limpiar_texto_html(titulo_el)
        if not PATRON_ARTICULO_INICIO.match(titulo):
            if not (libros or tit_num or tit_nom or cap_num or cap_nom or secciones):
                actualizar_jerarquia_por_texto(jerarquia, titulo)
            continue

        nota_mod = ""
        for pie in bloque.select("p.pie_unico, p.nota, p.nota_pie, blockquote p"):
            txt_pie = limpiar_texto_html(pie)
            if txt_pie and any(k in txt_pie.lower() for k in PALABRAS_NOTA_MOD):
                nota_mod = txt_pie
                break

        for ruido in bloque.select(
            ".notas, .bloque-notas, a.jurisprudencia, span.referencia, form, .linksubir"
        ):
            ruido.decompose()

        parrafos_md: list[str] = []
        for hijo in bloque.find_all(["p", "li", "blockquote", "table"], recursive=True):
            if hijo is titulo_el:
                continue
            if hijo.find_parent("table") is not None:
                continue
            if hijo.name == "p" and hijo.find_parent(["li", "blockquote"]):
                continue

            clases = hijo.get("class") or []
            if any(c in ("pie_unico", "nota", "nota_pie", "articulo") for c in clases):
                continue

            if hijo.name == "table":
                md_tabla = tabla_html_a_markdown(hijo)
                if md_tabla:
                    parrafos_md.append(md_tabla)
                    parrafos_md.append("")
                continue

            texto = limpiar_texto_html(hijo)
            if not texto:
                continue

            if hijo.name == "li":
                parrafos_md.append(f"- {texto}")
            elif hijo.name == "blockquote":
                if (
                    any(k in texto.lower() for k in PALABRAS_NOTA_MOD)
                    and "ref. boe-" in texto.lower()
                ):
                    continue
                parrafos_md.append(f"> {texto}")
            else:
                parrafos_md.append(texto)
            parrafos_md.append("")

        cuerpo_sin_titulo = "\n".join(parrafos_md).strip()
        articulos.extend(
            construir_entradas_articulo(titulo, cuerpo_sin_titulo, jerarquia, nota_mod)
        )

    return deduplicar_slugs(articulos)


# ---------------------------------------------------------------------------
# Persistencia en Markdown con historial y gestión de huérfanos derogados
# ---------------------------------------------------------------------------


def normalizar_hash(texto: str) -> str:
    limpio = re.sub(r"\s+", " ", texto).strip()
    return hashlib.sha256(limpio.encode("utf-8")).hexdigest()


def guardar_articulo_con_historial(
    ruta_md: Path, nuevo_md: str, fecha_hoy: str, nota_mod: str = ""
) -> tuple[bool, bool]:
    if not ruta_md.exists():
        ruta_md.write_text(nuevo_md + "\n", encoding="utf-8")
        return True, False

    contenido_actual = ruta_md.read_text(encoding="utf-8")
    if MARCADOR_HISTORIAL in contenido_actual:
        vigente_anterior, historial_previo = contenido_actual.split(MARCADOR_HISTORIAL, 1)
        vigente_anterior = vigente_anterior.strip()
        historial_previo = historial_previo.strip()
    else:
        vigente_anterior = contenido_actual.strip()
        historial_previo = ""

    if normalizar_hash(vigente_anterior) == normalizar_hash(nuevo_md):
        return False, bool(historial_previo)

    detalle_boe = f" — Nota BOE: {nota_mod}" if nota_mod else ""
    entrada_historial = (
        f"### Anterior (redacción derogada/modificada aprox. el {fecha_hoy}{detalle_boe})\n\n"
        f"{vigente_anterior}"
    )

    if historial_previo:
        cuerpo_previo = historial_previo
        if cuerpo_previo.startswith(CABECERA_HISTORIAL):
            cuerpo_previo = cuerpo_previo[len(CABECERA_HISTORIAL):].strip()
        nuevo_historial = (
            f"{CABECERA_HISTORIAL}\n\n{entrada_historial}\n\n---\n\n{cuerpo_previo}"
        )
    else:
        nuevo_historial = f"{CABECERA_HISTORIAL}\n\n{entrada_historial}"

    final_md = f"{nuevo_md}\n\n{MARCADOR_HISTORIAL}\n\n{nuevo_historial}\n"
    ruta_md.write_text(final_md, encoding="utf-8")
    return True, True


def cargar_indice_previo(indice_js_path: Path) -> dict[str, dict]:
    if not indice_js_path.exists():
        return {}
    try:
        txt = indice_js_path.read_text(encoding="utf-8")
        m = re.search(
            r"window\.INDICES_LEYES\[[^\]]+\]\s*=\s*(\{.*\})\s*;?", txt, re.DOTALL
        )
        if not m:
            return {}
        data = json.loads(m.group(1))
        return {item["id"]: item for item in data.get("articulos", []) if "id" in item}
    except Exception:
        return {}


def marcar_huerfanos_derogados(
    carpeta_ley: Path,
    ley_slug: str,
    slugs_actuales: set[str],
    fecha_hoy: str,
    indice_previo: dict[str, dict],
) -> tuple[int, list[dict]]:
    """
    Si un artículo existía en disco pero desapareció del texto consolidado:
    1) Lo marca como derogado y archiva su redacción vigente en el historial.
    2) Devuelve su entrada para mantenerlo accesible en indice-{ley}.js.
    """
    nuevos_derogados = 0
    entradas_huerfanos: list[dict] = []

    for ruta_md in sorted(carpeta_ley.glob("*.md")):
        slug = ruta_md.stem
        if slug in slugs_actuales:
            continue

        contenido = ruta_md.read_text(encoding="utf-8")
        vigente = contenido.split(MARCADOR_HISTORIAL, 1)[0].strip()
        tiene_hist = MARCADOR_HISTORIAL in contenido

        primera_linea = vigente.splitlines()[0].strip() if vigente else ""
        titulo_limpio = (
            primera_linea.lstrip("#").strip() if primera_linea.startswith("#") else slug
        )

        if not PATRON_DEROGADO.search(vigente):
            titulo_md = primera_linea if primera_linea.startswith("#") else f"# {slug}"
            nuevo_md = f"{titulo_md}\n\n(Derogado / suprimido del texto consolidado BOE)"
            cambio, tiene_hist = guardar_articulo_con_historial(
                ruta_md,
                nuevo_md,
                fecha_hoy,
                "Suprimido del texto consolidado del BOE",
            )
            if cambio:
                nuevos_derogados += 1

        prev = indice_previo.get(slug, {})
        entradas_huerfanos.append({
            "id": slug,
            "titulo": prev.get("titulo") or titulo_limpio,
            "archivo": f"leyes/{ley_slug}/{ruta_md.name}",
            "historial": tiene_hist,
            "libro": prev.get("libro", ""),
            "tituloNorma": prev.get("tituloNorma", ""),
            "capitulo": prev.get("capitulo", ""),
            "seccion": prev.get("seccion", ""),
            "derogado": True,
        })

    return nuevos_derogados, entradas_huerfanos


# ---------------------------------------------------------------------------
# Lectura de configuración y orquestación principal
# ---------------------------------------------------------------------------


def cargar_catalogo_previo() -> dict[str, dict]:
    if not CONFIG_JS_FILE.exists():
        return {}
    try:
        txt = CONFIG_JS_FILE.read_text(encoding="utf-8")
        m = re.search(r"window\.LEYES_CONFIG\s*=\s*(\[.*\])\s*;?", txt, re.DOTALL)
        if not m:
            return {}
        return {item["id"]: item for item in json.loads(m.group(1)) if "id" in item}
    except Exception:
        return {}


def leer_lista_leyes() -> list[tuple[str, str]]:
    if not LISTA_FILE.exists():
        raise FileNotFoundError(f"No existe {LISTA_FILE}")

    leyes = []
    for linea in LISTA_FILE.read_text(encoding="utf-8").splitlines():
        linea = linea.strip()
        if not linea or linea.startswith("#") or "|" not in linea:
            continue
        nombre, url = [p.strip() for p in linea.split("|", 1)]
        if nombre and url:
            leyes.append((nombre, url))
    return leyes


def obtener_articulos_ley(
    nombre: str,
    url: str,
    id_boe: str | None,
    hoy_aaaammdd: str,
    total_previo: int,
    vigencia_agotada: bool,
    solo_html: bool,
) -> tuple[list[dict], str, str]:
    """
    Intenta primero la API de Legislación Consolidada (XML).
    Si falla, devuelve 404, o produce una caída anómala de artículos (>50%),
    contrasta automáticamente con el parser HTML.
    Devuelve (articulos, fuente, proxima_vigencia_ley).
    """
    articulos_api: list[dict] = []
    proxima_vigencia = ""

    if id_boe and not solo_html:
        try:
            xml_str = descargar_texto_api(id_boe)
            articulos_api, proxima_vigencia = extraer_articulos_api_xml(
                xml_str, hoy_aaaammdd
            )

            caida_anomala = (
                total_previo >= 10
                and not vigencia_agotada
                and len(articulos_api) < int(total_previo * 0.5)
            )
            if articulos_api and not caida_anomala:
                return articulos_api, "api", proxima_vigencia

            motivo = (
                f"caída anómala ({len(articulos_api)} vs {total_previo} previos)"
                if caida_anomala
                else "0 artículos en XML"
            )
            print(f"   -> [CONTRASTE] API devolvió {motivo}. Contrastando con HTML...")
        except urllib.error.HTTPError as exc:
            print(
                f"   -> [AVISO] API devolvió HTTP {exc.code} para {id_boe}. Usando respaldo HTML..."
            )
        except Exception as exc:
            print(
                f"   -> [AVISO] Error en API para {nombre}: {exc}. Usando respaldo HTML..."
            )

    html = descargar_html(url)
    articulos_html = extraer_articulos_boe_html(html)

    if articulos_api and len(articulos_api) >= len(articulos_html):
        return articulos_api, "api", proxima_vigencia
    return articulos_html, "html", ""


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Actualizador de leyes consolidadas del BOE."
    )
    parser.add_argument(
        "--forzar",
        action="store_true",
        help="Ignora fecha_actualizacion de la API y re-descarga todas las leyes.",
    )
    parser.add_argument(
        "--solo-html",
        action="store_true",
        help="Omite la API del BOE y usa únicamente el escaneo web HTML.",
    )
    args = parser.parse_args()

    leyes = leer_lista_leyes()
    ahora = datetime.now(timezone.utc)
    fecha_hoy = ahora.strftime("%Y-%m-%d")
    hoy_aaaammdd = ahora.strftime("%Y%m%d")

    catalogo_previo = cargar_catalogo_previo()
    catalogo: list[dict] = []

    for idx, (nombre, url) in enumerate(leyes):
        ley_slug = slugify(nombre)
        carpeta_ley = LEYES_DIR / ley_slug
        carpeta_ley.mkdir(parents=True, exist_ok=True)
        indice_js_path = carpeta_ley / f"indice-{ley_slug}.js"

        prev_cat = catalogo_previo.get(ley_slug)
        id_boe = resolver_id_boe(url, prev_cat)

        meta = (
            consultar_metadatos_api(id_boe)
            if (id_boe and not args.solo_html)
            else None
        )
        fecha_act_boe = (meta or {}).get("fecha_actualizacion", "")
        vigencia_agotada = (meta or {}).get("vigencia_agotada", "") == "S"
        estatus_derogacion = (meta or {}).get("estatus_derogacion", "") == "S"

        if estatus_derogacion or vigencia_agotada:
            print(
                f"[{idx + 1}/{len(leyes)}] [AVISO] {nombre} figura como derogada/vigencia agotada en BOE."
            )

        prox_vig_previa = (prev_cat or {}).get("proximaVigenciaBoe", "")
        vence_hoy_reforma = bool(prox_vig_previa and prox_vig_previa <= hoy_aaaammdd)

        puede_saltar = (
            not args.forzar
            and not args.solo_html
            and bool(fecha_act_boe)
            and prev_cat is not None
            and prev_cat.get("fechaActualizacionBoe") == fecha_act_boe
            and not vence_hoy_reforma
            and indice_js_path.exists()
            and any(carpeta_ley.glob("*.md"))
        )

        if puede_saltar:
            print(
                f"[{idx + 1}/{len(leyes)}] {nombre}: sin cambios en BOE ({fecha_act_boe})."
            )
            catalogo.append(prev_cat)
            if idx < len(leyes) - 1:
                time.sleep(0.25)
            continue

        print(f"[{idx + 1}/{len(leyes)}] Actualizando {nombre}...")
        try:
            total_previo = int((prev_cat or {}).get("totalArticulos", 0))
            articulos, fuente, proxima_vigencia = obtener_articulos_ley(
                nombre=nombre,
                url=url,
                id_boe=id_boe,
                hoy_aaaammdd=hoy_aaaammdd,
                total_previo=total_previo,
                vigencia_agotada=vigencia_agotada,
                solo_html=args.solo_html,
            )
        except Exception as exc:
            print(
                f"   -> [ERROR] Fallo obteniendo {nombre}: {exc}. Se conserva versión anterior."
            )
            if prev_cat:
                catalogo.append(prev_cat)
            continue

        if not articulos:
            print(
                f"   -> [AVISO] 0 artículos detectados para {nombre}. Se conserva versión anterior."
            )
            if prev_cat:
                catalogo.append(prev_cat)
            continue

        print(f"   -> {len(articulos)} artículos detectados (fuente: {fuente.upper()}).")

        indice_previo = cargar_indice_previo(indice_js_path)
        indice_articulos: list[dict] = []
        modificados = 0

        for art in articulos:
            nombre_archivo = f"{art['slug']}.md"
            ruta_md = carpeta_ley / nombre_archivo
            cambio, tiene_hist = guardar_articulo_con_historial(
                ruta_md, art["markdown"], fecha_hoy, art["notaMod"]
            )
            if cambio:
                modificados += 1

            indice_articulos.append({
                "id": art["slug"],
                "titulo": art["titulo"],
                "archivo": f"leyes/{ley_slug}/{nombre_archivo}",
                "historial": tiene_hist,
                "libro": art["libro"],
                "tituloNorma": art["tituloNorma"],
                "capitulo": art["capitulo"],
                "seccion": art["seccion"],
                "derogado": art["derogado"],
            })

        slugs_actuales = {art["slug"] for art in articulos}
        huerfanos, entradas_huerfanos = marcar_huerfanos_derogados(
            carpeta_ley, ley_slug, slugs_actuales, fecha_hoy, indice_previo
        )
        indice_articulos.extend(entradas_huerfanos)

        indice_payload = {
            "id": ley_slug,
            "idBoe": id_boe or "",
            "nombre": nombre,
            "urlBoe": url,
            "actualizado": fecha_hoy,
            "fechaActualizacionBoe": fecha_act_boe,
            "vigenciaAgotada": vigencia_agotada,
            "fuente": fuente,
            "articulos": indice_articulos,
        }
        indice_js_path.write_text(
            "// Generado automáticamente desde BOE. No editar a mano.\n"
            f"window.INDICES_LEYES = window.INDICES_LEYES || {{}};\n"
            f"window.INDICES_LEYES[{json.dumps(ley_slug)}] = {json.dumps(indice_payload, ensure_ascii=False, indent=2)};\n",
            encoding="utf-8",
        )

        extra_huerf = (
            f" | {huerfanos} huérfanos marcados como derogados" if huerfanos else ""
        )
        extra_prox = f" | próx. vigencia: {proxima_vigencia}" if proxima_vigencia else ""
        print(f"   -> {modificados} artículos nuevos/modificados{extra_huerf}{extra_prox}.")

        item_catalogo = {
            "id": ley_slug,
            "idBoe": id_boe or "",
            "nombre": nombre,
            "urlBoe": url,
            "indiceScript": f"leyes/{ley_slug}/indice-{ley_slug}.js",
            "totalArticulos": len(indice_articulos),
            "actualizado": fecha_hoy,
            "fechaActualizacionBoe": fecha_act_boe,
            "vigenciaAgotada": vigencia_agotada,
            "fuente": fuente,
        }
        if proxima_vigencia:
            item_catalogo["proximaVigenciaBoe"] = proxima_vigencia

        catalogo.append(item_catalogo)

        if idx < len(leyes) - 1:
            time.sleep(1.5)

    CONFIG_JS_FILE.write_text(
        "// Catálogo ligero de leyes generado automáticamente. No editar a mano.\n"
        f"window.LEYES_CONFIG = {json.dumps(catalogo, ensure_ascii=False, indent=2)};\n",
        encoding="utf-8",
    )
    print(f"Catálogo actualizado en {CONFIG_JS_FILE} con {len(catalogo)} leyes.")


if __name__ == "__main__":
    main()
