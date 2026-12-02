#!/usr/bin/env python3
"""
Generador incremental de índices de búsqueda en /sistemsearch/.
Crea:
  - sistemsearch/asig_<id>.js  (1 por asignatura)
  - sistemsearch/ley_<id>.js   (1 por ley)
  - sistemsearch/manifest.js   (catálogo + alias automáticos de leyes/asignaturas)

Solo usa biblioteca estándar de Python. No modifica ningún .md original.
Uso:
  python scripts/generar_busqueda.py          # Incremental (por defecto)
  python scripts/generar_busqueda.py --force  # Regenera todos los shards
"""

import argparse
import hashlib
import json
import re
import unicodedata
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT_DIR = ROOT / "sistemsearch"
APUNTES_CONFIG_PATH = ROOT / "apuntes_config.js"
LEYES_CONFIG_PATH = ROOT / "leyes" / "leyes_config.js"

SHARD_VERSION = 1

# Siglas y alias conocidos para leyes frecuentes (el resto se infiere dinámicamente)
KNOWN_LAW_ALIASES = {
    "codigo-penal": ["cp", "codigo penal", "cod penal"],
    "codigo-civil": ["cc", "codigo civil", "cod civil"],
    "ley-de-enjuiciamiento-penal": ["lecrim", "lecr", "lecr.", "enjuiciamiento criminal", "enjuiciamiento penal"],
    "ley-de-enjuiciamiento-civil": ["lec", "enjuiciamiento civil"],
    "ley-organica-del-poder-judicial": ["lopj", "poder judicial"],
    "ley-organica-5-2000-lorpm": ["lorpm", "responsabilidad penal menor", "ley del menor", "5/2000"],
    "ley-organica-5-1995-lotj": ["lotj", "tribunal del jurado", "jurado", "5/1995"],
    "ley-15-2015-ljv": ["ljv", "jurisdiccion voluntaria", "15/2015"],
    "ley-20-2011-del-registro-civil": ["lrc", "registro civil", "20/2011"],
    "constitucion-espanola": ["ce", "constitucion", "constitucion espanola"],
    "trlgdcu-defensa-de-los-consumidores-y-usuarios": ["trlgdcu", "lgdcu", "consumidores", "consumidores y usuarios"],
    "ley-de-contratos-de-credito-al-consumo": ["lccc", "credito al consumo", "16/2011"],
    "ley-general-tributaria": ["lgt", "tributaria", "58/2003"],
    "estatuto-general-de-la-abogacia": ["egae", "abogacia", "estatuto abogacia"],
    "ley-de-propiedad-horizontal": ["lph", "propiedad horizontal"],
    "ley-hipotecaria": ["lh", "hipotecaria"],
}

_JS_TOKEN_RE = re.compile(
    r'("(?:\\.|[^"\\])*")'
    r"|('(?:\\.|[^'\\])*')"
    r"|(/\*[\s\S]*?\*/)"
    r"|(//[^\n]*)"
)
_JS_KEY_RE = re.compile(
    r'("(?:\\.|[^"\\])*")|([{,]\s*)([A-Za-z_$][A-Za-z0-9_$]*)(\s*:)'
)
_JS_TRAILING_COMMA_RE = re.compile(
    r'("(?:\\.|[^"\\])*")|,\s*([}\]])'
)


def normalizar(text: str) -> str:
    nfkd = unicodedata.normalize("NFD", text or "")
    return "".join(ch for ch in nfkd if unicodedata.category(ch) != "Mn").lower().strip()


def sha256_short(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()[:16]


def parse_js_literal(raw_js: str, open_char: str, close_char: str):
    """Extrae y parsea un array u objeto literal JS (ignora inicializaciones tipo `|| {};`)."""
    cleaned_raw = re.sub(r"\|\|\s*\{\s*\}\s*;?", "", raw_js)
    cleaned_raw = re.sub(r"\|\|\s*\[\s*\]\s*;?", "", cleaned_raw)

    start = cleaned_raw.find(open_char)
    end = cleaned_raw.rfind(close_char)
    if start == -1 or end == -1 or end <= start:
        raise ValueError(f"No se encontró literal JS delimitado por {open_char}...{close_char}")
    snippet = cleaned_raw[start : end + 1]

    # 1. Quitar comentarios y normalizar comillas simples a dobles
    def _clean_tokens(m: re.Match) -> str:
        if m.group(1):
            return m.group(1)
        if m.group(2):
            inner = m.group(2)[1:-1].replace("\\'", "'")
            return json.dumps(inner, ensure_ascii=False)
        return ""

    no_comments = _JS_TOKEN_RE.sub(_clean_tokens, snippet)

    # 2. Entrecomillar claves sin comillas fuera de strings
    def _quote_keys(m: re.Match) -> str:
        if m.group(1):
            return m.group(1)
        return f'{m.group(2)}"{m.group(3)}"{m.group(4)}'

    quoted = _JS_KEY_RE.sub(_quote_keys, no_comments)

    # 3. Quitar comas finales antes de } o ]
    def _strip_trailing_comma(m: re.Match) -> str:
        if m.group(1):
            return m.group(1)
        return m.group(2)

    valid_json = _JS_TRAILING_COMMA_RE.sub(_strip_trailing_comma, quoted)
    return json.loads(valid_json)


def load_existing_shard(path: Path):
    if not path.exists():
        return None
    try:
        raw = path.read_text(encoding="utf-8")
        data = parse_js_literal(raw, "{", "}")
        if isinstance(data, dict) and data.get("v") == SHARD_VERSION:
            return data
    except Exception:
        return None
    return None


def write_shard_if_changed(path: Path, key: str, payload: dict, force: bool = False) -> bool:
    header = "// Generado automáticamente por scripts/generar_busqueda.py. No editar a mano.\n"
    body = (
        "window.SISTEMSEARCH_SHARDS = window.SISTEMSEARCH_SHARDS || {};\n"
        f"window.SISTEMSEARCH_SHARDS[{json.dumps(key, ensure_ascii=False)}] = "
        f"{json.dumps(payload, ensure_ascii=False, separators=(',', ':'))};\n"
    )
    content = header + body
    if not force and path.exists():
        try:
            if path.read_text(encoding="utf-8") == content:
                return False
        except Exception:
            pass
    path.write_text(content, encoding="utf-8")
    return True


def clean_markdown_text(text: str) -> str:
    """Limpia sintaxis Markdown superficial preservando párrafos legibles."""
    text = re.sub(r"<!--[\s\S]*?-->", "", text)
    # Enlaces markdown [texto](url) -> texto
    text = re.sub(r"\[([^\]]+)\]\([^)]+\)", r"\1", text)
    # Quitar negritas/cursivas/código inline redundantes
    text = re.sub(r"[`*_~]+", "", text)
    # Normalizar saltos y espacios
    lines = [re.sub(r"[ \t]+", " ", ln).strip() for ln in text.splitlines()]
    cleaned = "\n".join(lines)
    cleaned = re.sub(r"\n{3,}", "\n\n", cleaned).strip()
    return cleaned


def chunk_apunte_markdown(raw_md: str, asig: dict, tema: dict, rel_file: str) -> list:
    """Trocea un tema en epígrafes con la misma lógica semántica del visor."""
    lineas = raw_md.splitlines()
    current_h = "Introducción general"
    current_sub = ""
    block = []
    docs = []
    chunk_idx = 0

    def push_chunk():
        nonlocal chunk_idx, block
        raw_block = "\n".join(block).strip()
        block = []
        if not raw_block or len(raw_block) < 25:
            return
        cleaned = clean_markdown_text(raw_block)
        if len(cleaned) < 25:
            return
        full_heading = f"{current_h} › {current_sub}" if current_sub else current_h
        docs.append(
            {
                "id": f"n:{asig['id']}:{tema['id']}:{chunk_idx}",
                "k": "n",
                "gid": asig["id"],
                "gname": asig["asignatura"],
                "tid": tema["id"],
                "t": tema["titulo"],
                "h": full_heading,
                "f": rel_file,
                "txt": cleaned,
            }
        )
        chunk_idx += 1

    for line in lineas:
        trimmed = line.strip()
        if re.match(r"^#{1,3}\s+", trimmed):
            push_chunk()
            current_h = re.sub(r"^#{1,3}\s+", "", trimmed).replace("**", "").strip()
            current_sub = ""
        elif (
            re.match(r"^\*\*[^*]{4,110}\*\*$", trimmed)
            and len("\n".join(block).strip()) > 180
        ):
            push_chunk()
            current_sub = trimmed.strip("*").strip()
        else:
            block.append(line)

    push_chunk()
    return docs


def extract_article_number(titulo: str, art_id: str) -> str:
    """Extrae el identificador numérico/bis/ter del artículo para citas directas."""
    m = re.match(
        r"^\s*Art[ií]culo\s+(\d+(?:\s*(?:bis|ter|qu[aá]ter|quinquies|sexies|septies|octies|nonies|decies)(?:\s+[a-z]\b)?)?)",
        titulo or "",
        flags=re.IGNORECASE,
    )
    if m:
        return re.sub(r"\s+", " ", normalizar(m.group(1)))
    m_id = re.match(r"^art-(\d+(?:-(?:bis|ter|quater|quinquies|sexies|septies|octies|nonies|decies))?)$", art_id or "", flags=re.IGNORECASE)
    if m_id:
        return m_id.group(1).replace("-", " ").lower()
    return ""


def derive_law_aliases(ley: dict) -> list:
    aliases = set()
    ley_id = ley.get("id", "")
    nombre = ley.get("nombre", "")

    for known in KNOWN_LAW_ALIASES.get(ley_id, []):
        aliases.add(normalizar(known))

    aliases.add(normalizar(ley_id))
    aliases.add(normalizar(ley_id.replace("-", " ")))
    aliases.add(normalizar(nombre))

    # Siglas en mayúsculas presentes en el nombre (ej. LJV, LORPM, LOTJ, TRLGDCU, LGT)
    for acr in re.findall(r"\b[A-Z]{2,10}\b", nombre):
        aliases.add(acr.lower())

    # Números de ley tipo 15/2015, 5/2000
    for num in re.findall(r"\b\d+/\d{4}\b", nombre):
        aliases.add(num)

    # Acrónimo inicial de palabras significativas del nombre
    skip = {"de", "del", "la", "las", "el", "los", "y", "e", "en", "para", "por", "sobre", "al"}
    words = [w for w in re.findall(r"[a-zA-ZáéíóúñÁÉÍÓÚÑ]+", nombre) if normalizar(w) not in skip]
    if 2 <= len(words) <= 6:
        init_acr = "".join(normalizar(w)[0] for w in words)
        if len(init_acr) >= 2:
            aliases.add(init_acr)

    return sorted(a for a in aliases if len(a) >= 2)


def derive_asig_aliases(asig: dict) -> list:
    aliases = {
        normalizar(asig["id"]),
        normalizar(asig["asignatura"]),
    }
    sin_derecho = re.sub(r"^derecho\s+", "", normalizar(asig["asignatura"])).strip()
    if sin_derecho:
        aliases.add(sin_derecho)
    return sorted(a for a in aliases if len(a) >= 2)


def build_asig_shard(asig: dict, force: bool = False) -> tuple:
    asig_id = asig["id"]
    shard_key = f"asig:{asig_id}"
    shard_path = OUT_DIR / f"asig_{asig_id}.js"

    existing = None if force else load_existing_shard(shard_path)
    old_hashes = existing.get("hashes", {}) if existing else {}
    old_docs_by_key = {}
    if existing:
        for d in existing.get("docs", []):
            old_docs_by_key.setdefault(f"{d.get('tid')}::{d.get('f')}", []).append(d)

    new_hashes = {}
    new_docs = []
    reparsed = 0
    reused = 0

    for tema in asig.get("temas", []):
        rel_file = (tema.get("archivo") or "").lstrip("./")
        titulo = tema.get("titulo") or ""
        # Saltar marcadores de temas aún no redactados
        if not rel_file or "enproceso.md" in rel_file.lower() or "/pendiente/" in titulo.lower():
            continue

        md_path = ROOT / rel_file
        if not md_path.exists():
            continue

        md_bytes = md_path.read_bytes()
        meta_sig = json.dumps([asig["asignatura"], tema["id"], titulo, rel_file], ensure_ascii=False).encode("utf-8")
        entry_key = f"{tema['id']}::{rel_file}"
        entry_hash = sha256_short(md_bytes + b"\x00" + meta_sig)
        new_hashes[entry_key] = entry_hash

        if not force and old_hashes.get(entry_key) == entry_hash and entry_key in old_docs_by_key:
            new_docs.extend(old_docs_by_key[entry_key])
            reused += 1
        else:
            raw_md = md_bytes.decode("utf-8", errors="replace")
            docs = chunk_apunte_markdown(raw_md, asig, tema, rel_file)
            new_docs.extend(docs)
            reparsed += 1

    payload = {
        "v": SHARD_VERSION,
        "kind": "asig",
        "id": asig_id,
        "name": asig["asignatura"],
        "hashes": new_hashes,
        "docs": new_docs,
    }
    written = write_shard_if_changed(shard_path, shard_key, payload, force=force)
    meta = {
        "id": asig_id,
        "key": shard_key,
        "name": asig["asignatura"],
        "script": f"sistemsearch/{shard_path.name}",
        "aliases": derive_asig_aliases(asig),
        "count": len(new_docs),
    }
    return meta, written, reparsed, reused


def build_law_shard(ley: dict, force: bool = False) -> tuple:
    ley_id = ley["id"]
    ley_nombre = ley["nombre"]
    indice_script = ley.get("indiceScript") or ""
    indice_path = ROOT / indice_script
    if not indice_path.exists():
        return None, False, 0, 0

    indice_data = parse_js_literal(indice_path.read_text(encoding="utf-8"), "{", "}")
    articulos = indice_data.get("articulos", [])

    shard_key = f"ley:{ley_id}"
    shard_path = OUT_DIR / f"ley_{ley_id}.js"

    existing = None if force else load_existing_shard(shard_path)
    old_hashes = existing.get("hashes", {}) if existing else {}
    old_docs_by_key = {}
    if existing:
        for d in existing.get("docs", []):
            old_docs_by_key[f"{d.get('aid')}::{d.get('f')}"] = d

    new_hashes = {}
    new_docs = []
    reparsed = 0
    reused = 0

    for art in articulos:
        rel_file = (art.get("archivo") or "").lstrip("./")
        art_id = art.get("id") or ""
        if not rel_file or not art_id:
            continue

        md_path = ROOT / rel_file
        if not md_path.exists():
            continue

        titulo = (art.get("titulo") or "").strip()
        crumb_parts = [
            art.get("libro") or "",
            art.get("tituloNorma") or "",
            art.get("capitulo") or "",
            art.get("seccion") or "",
        ]
        crumb = " › ".join(p.strip() for p in crumb_parts if p and p.strip())
        derogado = 1 if art.get("derogado") else 0
        historial = 1 if art.get("historial") else 0

        md_bytes = md_path.read_bytes()
        meta_sig = json.dumps(
            [ley_nombre, art_id, titulo, crumb, derogado, historial],
            ensure_ascii=False,
        ).encode("utf-8")
        entry_key = f"{art_id}::{rel_file}"
        entry_hash = sha256_short(md_bytes + b"\x00" + meta_sig)
        new_hashes[entry_key] = entry_hash

        if not force and old_hashes.get(entry_key) == entry_hash and entry_key in old_docs_by_key:
            new_docs.append(old_docs_by_key[entry_key])
            reused += 1
        else:
            raw_md = md_bytes.decode("utf-8", errors="replace")
            # Solo indexar texto vigente (el historial completo sigue intacto en el .md real)
            vigente_raw = raw_md.split("<!-- HISTORIAL_BOE -->")[0]
            # Quitar encabezado # redundante de la primera línea si coincide con el título
            vigente_sin_h = re.sub(r"^\s*#+\s+[^\n]*\n*", "", vigente_raw, count=1)
            cleaned = clean_markdown_text(vigente_sin_h)

            doc = {
                "id": f"l:{ley_id}:{art_id}",
                "k": "l",
                "gid": ley_id,
                "gname": ley_nombre,
                "aid": art_id,
                "num": extract_article_number(titulo, art_id),
                "t": titulo,
                "h": crumb,
                "f": rel_file,
                "der": derogado,
                "hist": historial,
                "txt": cleaned,
            }
            new_docs.append(doc)
            reparsed += 1

    payload = {
        "v": SHARD_VERSION,
        "kind": "ley",
        "id": ley_id,
        "name": ley_nombre,
        "hashes": new_hashes,
        "docs": new_docs,
    }
    written = write_shard_if_changed(shard_path, shard_key, payload, force=force)
    meta = {
        "id": ley_id,
        "key": shard_key,
        "name": ley_nombre,
        "script": f"sistemsearch/{shard_path.name}",
        "aliases": derive_law_aliases(ley),
        "count": len(new_docs),
    }
    return meta, written, reparsed, reused


def main():
    parser = argparse.ArgumentParser(description="Genera índices de búsqueda incrementales en /sistemsearch/")
    parser.add_argument("--force", action="store_true", help="Fuerza la regeneración completa de todos los shards")
    args = parser.parse_args()

    OUT_DIR.mkdir(parents=True, exist_ok=True)

    apuntes_config = parse_js_literal(APUNTES_CONFIG_PATH.read_text(encoding="utf-8"), "[", "]")
    leyes_config = parse_js_literal(LEYES_CONFIG_PATH.read_text(encoding="utf-8"), "[", "]")

    expected_files = {"manifest.js", "engine.js"}
    asig_metas = []
    ley_metas = []
    total_written = 0
    total_reparsed = 0
    total_reused = 0

    for asig in apuntes_config:
        meta, written, reparsed, reused = build_asig_shard(asig, force=args.force)
        asig_metas.append(meta)
        expected_files.add(Path(meta["script"]).name)
        total_written += int(written)
        total_reparsed += reparsed
        total_reused += reused

    for ley in leyes_config:
        meta, written, reparsed, reused = build_law_shard(ley, force=args.force)
        if not meta:
            continue
        ley_metas.append(meta)
        expected_files.add(Path(meta["script"]).name)
        total_written += int(written)
        total_reparsed += reparsed
        total_reused += reused

    # Eliminar shards huérfanos si se borró alguna asignatura o ley
    for existing_file in OUT_DIR.glob("*.js"):
        if existing_file.name not in expected_files and (
            existing_file.name.startswith("asig_") or existing_file.name.startswith("ley_")
        ):
            existing_file.unlink()
            print(f"[sistemsearch] Eliminado shard huérfano: {existing_file.name}")

    manifest_payload = {
        "v": SHARD_VERSION,
        "asignaturas": asig_metas,
        "leyes": ley_metas,
        "totalNotes": sum(a["count"] for a in asig_metas),
        "totalLaws": sum(l["count"] for l in ley_metas),
    }

    manifest_path = OUT_DIR / "manifest.js"
    manifest_content = (
        "// Catálogo generado automáticamente por scripts/generar_busqueda.py. No editar a mano.\n"
        f"window.SISTEMSEARCH_MANIFEST = {json.dumps(manifest_payload, ensure_ascii=False, indent=2)};\n"
    )

    manifest_written = False
    if args.force or not manifest_path.exists() or manifest_path.read_text(encoding="utf-8") != manifest_content:
        manifest_path.write_text(manifest_content, encoding="utf-8")
        manifest_written = True

    print(
        f"[sistemsearch] Listo ({datetime.now(timezone.utc).strftime('%Y-%m-%d %H:%M UTC')}): "
        f"{len(asig_metas)} asignaturas ({manifest_payload['totalNotes']} epígrafes), "
        f"{len(ley_metas)} leyes ({manifest_payload['totalLaws']} artículos). "
        f"Re-parseados: {total_reparsed} | Reutilizados: {total_reused} | "
        f"Shards escritos: {total_written} | manifest.js actualizado: {manifest_written}"
    )


if __name__ == "__main__":
    main()
