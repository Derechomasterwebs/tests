#!/usr/bin/env python3
"""
Recuperador incremental de historial desde la API del BOE.

Solo descarga y escribe el historial de redacciones anteriores en aquellos
artículos (o leyes nuevas) que todavía NO tienen bloque <!-- HISTORIAL_BOE -->,
dejando intactos los archivos que ya cuentan con historial reconstruido.
"""

from __future__ import annotations

import argparse
import os
import sys
import time
import xml.etree.ElementTree as ET
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import actualizar_leyes as boe


def fmt_fecha(aaaammdd: str) -> str:
    if len(aaaammdd) == 8 and aaaammdd.isdigit():
        return f"{aaaammdd[:4]}-{aaaammdd[4:6]}-{aaaammdd[6:]}"
    return aaaammdd


def extraer_md_version(version_el: ET.Element, titulo_fallback: str) -> tuple[str, str, str]:
    """Extrae (slug, titulo, cuerpo_md_sin_historial) de una <version> concreta."""
    titulo_el = None
    for child in version_el:
        if boe.tag_local(child) == "p" and "articulo" in (child.attrib.get("class", "").lower().split()):
            titulo_el = child
            break

    titulo = boe.limpiar_texto_xml(titulo_el) if titulo_el is not None else titulo_fallback
    if not boe.PATRON_ARTICULO_INICIO.match(titulo):
        return "", "", ""

    parrafos_md: list[str] = []

    for child in version_el:
        if child is titulo_el:
            continue
        tag = boe.tag_local(child)
        if tag == "blockquote":
            continue
        if tag == "table":
            md_t = boe.tabla_xml_a_markdown(child)
            if md_t:
                parrafos_md.extend([md_t, ""])
            continue
        if tag in ("ul", "ol"):
            for li in child.iter():
                if boe.tag_local(li) == "li":
                    txt_li = boe.limpiar_texto_xml(li)
                    if txt_li:
                        parrafos_md.append(f"- {txt_li}")
            parrafos_md.append("")
            continue
        if tag == "p":
            clases = child.attrib.get("class", "").lower().split()
            if any(c in ("pie_unico", "nota", "nota_pie", "linksubir") for c in clases):
                continue
            txt = boe.limpiar_texto_xml(child)
            if txt:
                parrafos_md.extend([txt, ""])

    cuerpo = "\n".join(parrafos_md).strip()
    if not cuerpo and boe.PATRON_DEROGADO.search(titulo):
        cuerpo = boe.texto_derogado_por_defecto(titulo)

    if not cuerpo:
        return "", "", ""

    slug = boe.slug_articulo(titulo)
    md_completo = f"# {titulo}\n\n{cuerpo}".strip()
    return slug, titulo, md_completo


def main() -> int:
    parser = argparse.ArgumentParser(description="Recuperador incremental de historial BOE")
    parser.add_argument("--ley", help="Filtrar por slug de ley concreta (ej. lgt, cp, lec)", default="")
    parser.add_argument("--dry-run", action="store_true", help="Simula sin modificar archivos")
    args = parser.parse_args()

    dry_run = args.dry_run or (os.environ.get("DRY_RUN", "false").lower() == "true")
    filtro_ley = args.ley.strip().lower()
    hoy_aaaammdd = datetime.now(timezone.utc).strftime("%Y%m%d")
    catalogo = boe.cargar_catalogo_previo()

    total_articulos_nuevos = 0
    total_versiones_nuevas = 0
    leyes_consultadas = 0

    for ley_slug, meta in catalogo.items():
        if filtro_ley and ley_slug.lower() != filtro_ley:
            continue

        id_boe = meta.get("idBoe")
        nombre = meta.get("nombre", ley_slug)
        carpeta_ley = boe.LEYES_DIR / ley_slug
        if not id_boe or not carpeta_ley.exists():
            continue

        # Comprobación rápida previa en disco: si todos los .md con 'HIST' ya existen
        # o queremos evitar descargar XML innecesarios cuando no hay artículos sin historial,
        # solo descargamos el XML si la ley es nueva (0 archivos con historial) o hay huecos.
        archivos_md = list(carpeta_ley.glob("*.md"))
        con_historial = sum(
            1 for p in archivos_md if boe.MARCADOR_HISTORIAL in p.read_text(encoding="utf-8")
        )

        # Si ya tiene historial reconstruido y no se forzó una ley específica,
        # igualmente comprobamos solo si no tiene NINGÚN historial aún (ley recién añadida)
        # o si el usuario pidió revisar esa ley concreta.
        if con_historial > 0 and not filtro_ley:
            print(f"[SKIP] {nombre} ({ley_slug}): ya tiene {con_historial} artículos con historial.")
            continue

        leyes_consultadas += 1
        print(f"Descargando historial XML de {nombre} ({id_boe})...")
        xml_str = boe.descargar_texto_api(id_boe)
        root = ET.fromstring(xml_str)
        texto_node = root.find("./data/texto")
        if texto_node is None:
            continue

        historial_por_slug: dict[str, list[str]] = {}
        vistos_bloques: dict[str, int] = {}

        for bloque in texto_node:
            if boe.tag_local(bloque) != "bloque":
                continue
            tipo = (bloque.attrib.get("tipo") or "").strip().lower()
            if tipo not in ("precepto", "parte_dispositiva", ""):
                continue

            titulo_attr = " ".join((bloque.attrib.get("titulo") or "").split())
            versiones = [el for el in bloque if boe.tag_local(el) == "version"]
            if len(versiones) <= 1:
                continue

            pasadas_y_vigente = []
            for idx, ver in enumerate(versiones):
                f_vig = (ver.attrib.get("fecha_vigencia") or "").strip()
                f_pub = (ver.attrib.get("fecha_publicacion") or "").strip()
                if len(f_vig) == 8 and f_vig.isdigit() and f_vig > hoy_aaaammdd:
                    continue
                pasadas_y_vigente.append((f_vig or f_pub or "", idx, ver))

            if len(pasadas_y_vigente) <= 1:
                continue

            pasadas_y_vigente.sort(key=lambda item: (item[0], item[1]))
            versiones_anteriores = pasadas_y_vigente[:-1]

            _, _, ver_actual = pasadas_y_vigente[-1]
            slug_base, _, _ = extraer_md_version(ver_actual, titulo_attr)
            if not slug_base:
                continue

            if slug_base in vistos_bloques:
                vistos_bloques[slug_base] += 1
                slug_final = f"{slug_base}-{vistos_bloques[slug_base]}"
            else:
                vistos_bloques[slug_base] = 1
                slug_final = slug_base

            entradas_md: list[str] = []
            hashes_vistos: set[str] = set()

            for i in range(len(versiones_anteriores) - 1, -1, -1):
                f_ini, _, ver_ant = versiones_anteriores[i]
                f_fin = pasadas_y_vigente[i + 1][0]
                _, _, md_ant = extraer_md_version(ver_ant, titulo_attr)
                if not md_ant:
                    continue

                h = boe.normalizar_hash(md_ant)
                if h in hashes_vistos:
                    continue
                hashes_vistos.add(h)

                id_norma_ant = (ver_ant.attrib.get("id_norma") or "").strip()
                nota_ant = boe.extraer_nota_mod_xml(ver_ant)
                info_extra = []
                if f_ini:
                    info_extra.append(f"en vigor desde {fmt_fecha(f_ini)}")
                if id_norma_ant:
                    info_extra.append(f"redacción {id_norma_ant}")
                if nota_ant and not nota_ant.startswith("Ref. BOE-"):
                    info_extra.append(nota_ant)

                sufijo_nota = f" — {' | '.join(info_extra)}" if info_extra else ""
                fecha_cierre = fmt_fecha(f_fin) if f_fin else "reforma anterior"

                entradas_md.append(
                    f"### Anterior (vigente hasta el {fecha_cierre}{sufijo_nota})\n\n{md_ant}"
                )

            if entradas_md:
                historial_por_slug[slug_final] = entradas_md

        arts_ley = 0
        vers_ley = 0
        for slug, entradas in historial_por_slug.items():
            ruta_md = carpeta_ley / f"{slug}.md"
            if not ruta_md.exists():
                continue

            contenido_actual = ruta_md.read_text(encoding="utf-8")
            # Solo añadimos lo que falte: si el artículo YA tiene historial, no lo tocamos
            if boe.MARCADOR_HISTORIAL in contenido_actual:
                continue

            vigente_local = contenido_actual.strip()
            h_vig = boe.normalizar_hash(vigente_local)
            entradas_filtradas = [
                e for e in entradas
                if boe.normalizar_hash("\n".join(e.splitlines()[1:]).strip()) != h_vig
            ]
            if not entradas_filtradas:
                continue

            arts_ley += 1
            vers_ley += len(entradas_filtradas)

            if not dry_run:
                cuerpo_hist = "\n\n---\n\n".join(entradas_filtradas)
                nuevo_md = (
                    f"{vigente_local}\n\n"
                    f"{boe.MARCADOR_HISTORIAL}\n\n"
                    f"{boe.CABECERA_HISTORIAL}\n\n"
                    f"{cuerpo_hist}\n"
                )
                ruta_md.write_text(nuevo_md, encoding="utf-8")

        total_articulos_nuevos += arts_ley
        total_versiones_nuevas += vers_ley
        print(f"   -> {arts_ley} artículos nuevos con historial ({vers_ley} redacciones añadida(s)).")
        time.sleep(1.0)

    modo = "SIMULACIÓN" if dry_run else "INCREMENTAL"
    print(
        f"\nResumen [{modo}]: {leyes_consultadas} ley(es) procesada(s) | "
        f"{total_articulos_nuevos} artículos completados | "
        f"{total_versiones_nuevas} versiones históricas añadidas."
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
