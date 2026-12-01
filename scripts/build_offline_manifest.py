import os
import re
import json
import hashlib

ALLOWED_EXTENSIONS = {'.html', '.js', '.css', '.json', '.md', '.svg', '.png', '.webp', '.ico'}

EXCLUDE_DIRS = {
    '.git', '.github', 'scripts', 'store', 'audio', 'audios', 'mp3',
    'comunity', 'comunidad', 'node_modules', '__pycache__'
}

EXCLUDE_FILES = {
    'offline-manifest.json', 'offline-manifest.js', 'manifest.json',
    'sw.js', 'robots.txt', 'sitemap.xml', 'CNAME', 'README.md', 'LICENSE'
}

def sha256_file(filepath):
    h = hashlib.sha256()
    with open(filepath, 'rb') as f:
        for chunk in iter(lambda: f.read(8192), b''):
            h.update(chunk)
    return h.hexdigest()[:16]

def classify_file(rel_path):
    lower = rel_path.lower()
    if '/leyes/' in f'/{lower}' or '/boe/' in f'/{lower}':
        return 'leyes'
    if lower.startswith('apuntes/') and lower.endswith('.md'):
        return 'apuntes'
    return 'core'

def load_public_metadata():
    """
    Cruza apuntes_config.js y leyes/leyes_config.js + indice-*.js para mapear
    cada ruta .md a su título público y URL exacta del visor.
    """
    meta_map = {}

    # 1. Apuntes desde apuntes_config.js
    if os.path.exists('apuntes_config.js'):
        try:
            with open('apuntes_config.js', 'r', encoding='utf-8') as f:
                content = f.read()
            asig_blocks = re.finditer(
                r'asignatura:\s*"([^"]+)"\s*,\s*id:\s*"([^"]+)"\s*,\s*temas:\s*\[(.*?)\]',
                content,
                re.DOTALL
            )
            for block in asig_blocks:
                asig_nombre = block.group(1)
                asig_id = block.group(2)
                temas_raw = block.group(3)
                tema_items = re.finditer(
                    r'\{\s*id:\s*"([^"]+)"\s*,\s*titulo:\s*"([^"]+)"\s*,\s*archivo:\s*"([^"]+)"\s*\}',
                    temas_raw
                )
                for t in tema_items:
                    tema_id, tema_titulo, archivo = t.group(1), t.group(2), t.group(3)
                    if archivo == 'apuntes/enproceso.md' or '/pendiente/' in tema_titulo:
                        continue
                    asig_corta = re.sub(r'^Derecho\s+', '', asig_nombre, flags=re.IGNORECASE)
                    meta_map[archivo] = {
                        'label': f"{asig_corta}: {tema_titulo}",
                        'url': f"/apuntes.html?asig={asig_id}&tema={tema_id}"
                    }
        except Exception as e:
            print(f"Aviso leyendo apuntes_config.js: {e}")

    # 2. Leyes desde leyes/leyes_config.js y sus indice-*.js
    leyes_cfg_path = os.path.join('leyes', 'leyes_config.js')
    if os.path.exists(leyes_cfg_path):
        try:
            with open(leyes_cfg_path, 'r', encoding='utf-8') as f:
                raw_cfg = f.read()
            json_str = re.sub(r'^.*?window\.LEYES_CONFIG\s*=\s*', '', raw_cfg, flags=re.DOTALL)
            json_str = re.sub(r';\s*$', '', json_str)
            leyes_list = json.loads(json_str)

            for ley in leyes_list:
                ley_id = ley.get('id', '')
                ley_nombre = ley.get('nombre', ley_id)
                indice_rel = ley.get('indiceScript', '')
                if not indice_rel or not os.path.exists(indice_rel):
                    continue

                with open(indice_rel, 'r', encoding='utf-8') as fi:
                    raw_idx = fi.read()
                idx_json_str = re.sub(
                    r'^.*?window\.INDICES_LEYES\[[^\]]+\]\s*=\s*',
                    '',
                    raw_idx,
                    flags=re.DOTALL
                )
                idx_json_str = re.sub(r';\s*$', '', idx_json_str)
                indice_data = json.loads(idx_json_str)

                for art in indice_data.get('articulos', []):
                    art_id = art.get('id', '')
                    art_titulo = art.get('titulo', art_id)
                    archivo = art.get('archivo', '')
                    if archivo and art_id:
                        # Ej: "Ley 15/2015 LJV · Artículo 14. Iniciación del expediente."
                        art_corto = art_titulo.split('.')[0].strip() if '.' in art_titulo else art_titulo
                        meta_map[archivo] = {
                            'label': f"{ley_nombre} ({art_corto})",
                            'url': f"/leyes.html?ley={ley_id}&art={art_id}"
                        }
        except Exception as e:
            print(f"Aviso leyendo indices de leyes: {e}")

    return meta_map

def main():
    public_meta = load_public_metadata()
    files_map = {}

    for root, dirs, files in os.walk('.'):
        dirs[:] = sorted([d for d in dirs if d not in EXCLUDE_DIRS and not d.startswith('.')])
        for filename in sorted(files):
            if filename in EXCLUDE_FILES or filename.startswith('.'):
                continue
            ext = os.path.splitext(filename)[1].lower()
            if ext not in ALLOWED_EXTENSIONS:
                continue

            full_path = os.path.join(root, filename)
            rel_path = os.path.relpath(full_path, '.').replace('\\', '/')

            entry = {
                'hash': sha256_file(full_path),
                'type': classify_file(rel_path)
            }
            if rel_path in public_meta:
                entry['label'] = public_meta[rel_path]['label']
                entry['url'] = public_meta[rel_path]['url']

            files_map[rel_path] = entry

    manifest = {
        'total_files': len(files_map),
        'files': files_map
    }

    js_payload = "self.OFFLINE_MANIFEST = " + json.dumps(manifest, ensure_ascii=False, indent=2) + ";\n"

    with open('offline-manifest.js', 'w', encoding='utf-8') as f:
        f.write(js_payload)

    print(f"Manifiesto JS actualizado: {len(files_map)} archivos indexados ({len(public_meta)} con enlace directo).")

if __name__ == '__main__':
    main()
