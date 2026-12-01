import os
import json
import hashlib
from datetime import datetime, timezone

# Extensiones permitidas para caché offline (audios excluidos explícitamente)
ALLOWED_EXTENSIONS = {'.html', '.js', '.css', '.json', '.md', '.svg', '.png', '.webp', '.ico'}

# Carpetas o archivos que NO queremos descargar en local
EXCLUDE_DIRS = {'.git', '.github', 'scripts', 'audio', 'audios', 'mp3', 'comunity', 'comunidad', 'node_modules'}
EXCLUDE_FILES = {'offline-manifest.json', 'sw.js', 'robots.txt', 'sitemap.xml'}

def sha256_file(filepath):
    h = hashlib.sha256()
    with open(filepath, 'rb') as f:
        for chunk in iter(lambda: f.read(8192), b''):
            h.update(chunk)
    return h.hexdigest()[:16]  # 16 caracteres sobran para detectar cambios

def classify_file(rel_path):
    lower = rel_path.lower()
    if lower.startswith('apuntes/') and lower.endswith('.md'):
        return 'apuntes'
    if lower.startswith('leyes/') or 'boe' in lower:
        return 'leyes'
    return 'core'

def main():
    files_map = {}
    for root, dirs, files in os.walk('.'):
        dirs[:] = [d for d in dirs if d not in EXCLUDE_DIRS and not d.startswith('.')]
        for filename in sorted(files):
            if filename in EXCLUDE_FILES or filename.startswith('.'):
                continue
            ext = os.path.splitext(filename)[1].lower()
            if ext not in ALLOWED_EXTENSIONS:
                continue
            full_path = os.path.join(root, filename)
            rel_path = os.path.relpath(full_path, '.').replace('\\', '/')
            files_map[rel_path] = {
                'hash': sha256_file(full_path),
                'type': classify_file(rel_path)
            }

    manifest = {
        'generated_at': datetime.now(timezone.utc).isoformat(),
        'total_files': len(files_map),
        'files': files_map
    }

    with open('offline-manifest.json', 'w', encoding='utf-8') as f:
        json.dump(manifest, f, ensure_ascii=False, indent=2)
    print(f"Generado offline-manifest.json con {len(files_map)} archivos.")

if __name__ == '__main__':
    main()
