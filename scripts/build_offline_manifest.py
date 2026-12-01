import os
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

def main():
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
            files_map[rel_path] = {
                'hash': sha256_file(full_path),
                'type': classify_file(rel_path)
            }

    manifest = {
        'total_files': len(files_map),
        'files': files_map
    }

    js_payload = "self.OFFLINE_MANIFEST = " + json.dumps(manifest, ensure_ascii=False, indent=2) + ";\n"

    with open('offline-manifest.js', 'w', encoding='utf-8') as f:
        f.write(js_payload)

    print(f"Manifiesto JS actualizado: {len(files_map)} archivos indexados.")

if __name__ == '__main__':
    main()
