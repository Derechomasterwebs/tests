#!/usr/bin/env python3
import json
import os
import re
import time
from pathlib import Path
import requests

NPOINT_URL = "https://api.npoint.io/64da14c944c3dab9a8f0"
BASE_DIR = Path(__file__).resolve().parent.parent
COLD_JS_PATH = BASE_DIR / "comunity" / "user.js"

# Retención de seguridad en npoint: 4 horas (14400 s).
# Todo dato ya consolidado en user.js hace más de 4h se purga del bin caliente.
RETENTION_SECONDS = 4 * 3600
MAX_HISTORY = 15
MAX_SEARCHES = 10
MAX_OPS_PER_USER = 50


def load_cold_db(js_path: Path) -> dict:
    """Lee el archivo comunity/user.js existente y extrae el JSON de window.TM_COLD_USERS."""
    if not js_path.exists():
        return {"version": 1, "users": {}, "_consolidated_ops": {}}

    raw = js_path.read_text(encoding="utf-8")
    match = re.search(r"window\.TM_COLD_USERS\s*=\s*(\{.*\})\s*;?\s*$", raw, re.DOTALL)
    if not match:
        return {"version": 1, "users": {}, "_consolidated_ops": {}}

    try:
        data = json.loads(match.group(1))
        data.setdefault("version", 1)
        data.setdefault("users", {})
        data.setdefault("_consolidated_ops", {})
        return data
    except json.JSONDecodeError:
        # Backup de seguridad si el archivo estuviera corrupto
        backup = js_path.with_suffix(f".bak.{int(time.time())}.js")
        js_path.rename(backup)
        return {"version": 1, "users": {}, "_consolidated_ops": {}}


def save_cold_db(js_path: Path, db: dict) -> None:
    """Escribe el archivo estático comunity/user.js minificado para Cloudflare."""
    js_path.parent.mkdir(parents=True, exist_ok=True)
    payload = json.dumps(db, ensure_ascii=False, separators=(",", ":"))
    content = (
        f"// Generado automaticamente por sync_users.py - {time.strftime('%Y-%m-%d %H:%M:%S')}\n"
        f"window.TM_COLD_USERS={payload};\n"
    )
    tmp_path = js_path.with_suffix(".tmp")
    tmp_path.write_text(content, encoding="utf-8")
    tmp_path.replace(js_path)


def merge_user_records(cold_user: dict | None, hot_user: dict) -> dict:
    """Fusiona de forma idempotente el registro frío y el registro caliente de un usuario."""
    if not cold_user:
        merged = json.loads(json.dumps(hot_user))
        merged["ops"] = list(dict.fromkeys(merged.get("ops", [])))[-MAX_OPS_PER_USER:]
        return merged

    cold_ts = cold_user.get("updatedAt", 0)
    hot_ts = hot_user.get("updatedAt", 0)
    newer = hot_user if hot_ts >= cold_ts else cold_user
    older = cold_user if newer is hot_user else hot_user

    # 1. Historial deduplicado por URL
    hist_map = {}
    for item in older.get("core", {}).get("history", []) + newer.get("core", {}).get("history", []):
        url = item.get("url")
        if not url:
            continue
        if url not in hist_map or item.get("ts", 0) > hist_map[url].get("ts", 0):
            hist_map[url] = item

    merged_history = sorted(hist_map.values(), key=lambda x: x.get("ts", 0), reverse=True)[:MAX_HISTORY]

    # 2. Búsquedas deduplicadas
    merged_searches = list(dict.fromkeys(
        newer.get("core", {}).get("searches", []) + older.get("core", {}).get("searches", [])
    ))[:MAX_SEARCHES]

    # 3. Plugins (fusión por clave de plugin; para tests_v1 fusionamos diccionario de fallos)
    merged_plugins = {**older.get("plugins", {}), **newer.get("plugins", {})}
    if "tests_v1" in older.get("plugins", {}) and "tests_v1" in newer.get("plugins", {}):
        old_t = older["plugins"]["tests_v1"]
        new_t = newer["plugins"]["tests_v1"]
        merged_failed = {**old_t.get("failed", {}), **new_t.get("failed", {})}
        merged_plugins["tests_v1"] = {
            **new_t,
            "totalExams": max(old_t.get("totalExams", 0), new_t.get("totalExams", 0)),
            "totalAnswered": max(old_t.get("totalAnswered", 0), new_t.get("totalAnswered", 0)),
            "totalOk": max(old_t.get("totalOk", 0), new_t.get("totalOk", 0)),
            "totalFail": max(old_t.get("totalFail", 0), new_t.get("totalFail", 0)),
            "failed": merged_failed,
        }

    # 4. Unión de códigos de operación (opIds)
    merged_ops = list(dict.fromkeys(
        older.get("ops", []) + newer.get("ops", [])
    ))[-MAX_OPS_PER_USER:]

    return {
        "pinHash": newer.get("pinHash", cold_user.get("pinHash")),
        "updatedAt": max(cold_ts, hot_ts),
        "ops": merged_ops,
        "core": {
            "bookmark": newer.get("core", {}).get("bookmark") or older.get("core", {}).get("bookmark"),
            "history": merged_history,
            "searches": merged_searches,
            "notes": newer.get("core", {}).get("notes", older.get("core", {}).get("notes", "")),
        },
        "plugins": merged_plugins,
    }


def run_sync():
    now = int(time.time())
    print(f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] Iniciando sincronizacion de usuarios...")

    # 1. Leer buzón caliente de npoint.io
    resp = requests.get(NPOINT_URL, timeout=15)
    resp.raise_for_status()
    hot_db = resp.json()
    if not isinstance(hot_db, dict):
        hot_db = {"version": 1, "users": {}}
    hot_users = hot_db.get("users", {})

    # 2. Leer archivo frío actual (comunity/user.js)
    cold_db = load_cold_db(COLD_JS_PATH)
    cold_users = cold_db["users"]
    consolidated_ops: dict = cold_db.get("_consolidated_ops", {})

    # 3. Consolidar usuarios y registrar el timestamp en que cada opId entró al archivo frío
    for alias, h_user in hot_users.items():
        if not isinstance(h_user, dict) or "pinHash" not in h_user:
            continue
        cold_users[alias] = merge_user_records(cold_users.get(alias), h_user)
        for op_id in h_user.get("ops", []):
            consolidated_ops.setdefault(op_id, now)

    # 4. Purga diferida del bin caliente:
    # Solo eliminamos del bin de npoint a los usuarios cuyos cambios YA llevan >= 4h en user.js
    surviving_hot_users = {}
    for alias, h_user in hot_users.items():
        ops = h_user.get("ops", [])
        # Si tiene alguna operación que aún NO lleva 4h consolidada en user.js, sobrevive en npoint
        has_recent_ops = any(
            (now - consolidated_ops.get(op_id, now)) < RETENTION_SECONDS
            for op_id in ops
        )
        # Fallback si un registro antiguo no tenía opIds: miramos updatedAt (en ms)
        if not ops:
            updated_sec = (h_user.get("updatedAt", 0)) / 1000
            has_recent_ops = (now - updated_sec) < RETENTION_SECONDS

        if has_recent_ops:
            surviving_hot_users[alias] = h_user
        else:
            print(f"  -> Purgando '{alias}' del bin caliente (ya consolidado hace >4h).")

    # Limpiar diccionario de opIds viejos (> 24h) para que user.js no crezca indefinidamente
    cold_db["_consolidated_ops"] = {
        op_id: ts for op_id, ts in consolidated_ops.items()
        if (now - ts) < 86400
    }

    # 5. Guardar archivo frío en disco (comunity/user.js)
    save_cold_db(COLD_JS_PATH, cold_db)
    print(f"  -> Guardado {COLD_JS_PATH} ({len(cold_users)} usuarios totales).")

    # 6. Actualizar npoint.io solo si hubo cambios/purgas
    if len(surviving_hot_users) != len(hot_users):
        new_hot_payload = {
            "version": 1,
            "users": surviving_hot_users,
        }
        post_resp = requests.post(NPOINT_URL, json=new_hot_payload, timeout=15)
        post_resp.raise_for_status()
        print(f"  -> Bin caliente actualizado ({len(surviving_hot_users)} usuarios activos retenidos).")
    else:
        print("  -> Sin purgas pendientes en el bin caliente en este ciclo.")


if __name__ == "__main__":
    run_sync()
