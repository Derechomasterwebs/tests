import json
import re
import urllib.request
from datetime import datetime
from pathlib import Path

NPOINT_URL = "https://api.npoint.io/5ba2e564baff1104efab"
SALIDA_JS = Path("notas.js")
TIMEOUT_SEG = 15


def parsear_fecha(iso_str: str) -> float:
    if not iso_str or not isinstance(iso_str, str):
        return 0.0
    try:
        normalizada = iso_str.replace("Z", "+00:00")
        dt = datetime.fromisoformat(normalizada)
        if dt.tzinfo is None:
            return dt.timestamp()
        return dt.timestamp()
    except ValueError:
        return 0.0


def descargar_bin(url: str) -> dict:
    req = urllib.request.Request(
        url,
        headers={"Accept": "application/json", "User-Agent": "MBC-Notas-Archiver/1.0"},
        method="GET",
    )
    with urllib.request.urlopen(req, timeout=TIMEOUT_SEG) as resp:
        raw = resp.read().decode("utf-8").strip()
        if not raw:
            return {}
        data = json.loads(raw)
        return data if isinstance(data, dict) else {}


def vaciar_bin(url: str) -> None:
    payload = json.dumps({}).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=payload,
        headers={
            "Content-Type": "application/json",
            "User-Agent": "MBC-Notas-Archiver/1.0",
        },
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=TIMEOUT_SEG) as resp:
        if resp.status not in (200, 201, 204):
            raise RuntimeError(f"Error al vaciar el bin: HTTP {resp.status}")


def cargar_notas_js_previas(ruta_js: Path) -> dict:
    if not ruta_js.exists():
        return {}
    texto = ruta_js.read_text(encoding="utf-8").strip()
    match = re.search(r"window\.NOTAS_ARCHIVADAS\s*=\s*(\{.*\})\s*;?\s*$", texto, re.DOTALL)
    if not match:
        return {}
    try:
        data = json.loads(match.group(1))
        return data if isinstance(data, dict) else {}
    except json.JSONDecodeError:
        return {}


def normalizar_item_hist(item: dict) -> dict | None:
    if not isinstance(item, dict):
        return None
    fecha = item.get("fecha")
    contenido = item.get("contenido")
    if not isinstance(fecha, str) or not isinstance(contenido, str):
        return None
    return {"fecha": fecha, "contenido": contenido}


def fusionar_entradas(base: dict | None, entrante: dict | None) -> dict | None:
    candidatos = []

    for fuente in (base, entrante):
        if not isinstance(fuente, dict):
            continue
        f_actual = fuente.get("fecha")
        c_actual = fuente.get("contenido")
        if isinstance(f_actual, str) and isinstance(c_actual, str):
            candidatos.append({"fecha": f_actual, "contenido": c_actual})

        hist = fuente.get("historial")
        if isinstance(hist, list):
            for h in hist:
                limpio = normalizar_item_hist(h)
                if limpio:
                    candidatos.append(limpio)

    if not candidatos:
        return None

    # Deduplicar por clave (fecha, contenido) manteniendo la primera aparición
    vistos = set()
    unicos = []
    for item in candidatos:
        clave_dedup = (item["fecha"], item["contenido"])
        if clave_dedup not in vistos:
            vistos.add(clave_dedup)
            unicos.append(item)

    # Ordenar de más antigua a más reciente según fecha/hora
    unicos.sort(key=lambda x: (parsear_fecha(x["fecha"]), x["fecha"]))

    ultima = unicos[-1]
    anteriores = unicos[:-1]

    return {
        "fecha": ultima["fecha"],
        "contenido": ultima["contenido"],
        "historial": anteriores,
    }


def main() -> None:
    archivadas = cargar_notas_js_previas(SALIDA_JS)
    bin_actual = descargar_bin(NPOINT_URL)

    if not bin_actual:
        print("El bin está vacío; no hay novedades que archivar.")
        if not SALIDA_JS.exists():
            SALIDA_JS.write_text(
                "// Archivo generado automáticamente. No editar a mano.\nwindow.NOTAS_ARCHIVADAS = {};\n",
                encoding="utf-8",
            )
        return

    todas_las_claves = sorted(set(archivadas.keys()) | set(bin_actual.keys()))
    resultado = {}

    for clave in todas_las_claves:
        fusionada = fusionar_entradas(archivadas.get(clave), bin_actual.get(clave))
        if fusionada is not None:
            resultado[clave] = fusionada

    contenido_js = (
        "// Archivo generado automáticamente por archivar_notas.py. No editar a mano.\n"
        f"window.NOTAS_ARCHIVADAS = {json.dumps(resultado, ensure_ascii=False, indent=2)};\n"
    )
    SALIDA_JS.write_text(contenido_js, encoding="utf-8")
    vaciar_bin(NPOINT_URL)
    print(f"Archivadas {len(resultado)} rutas en {SALIDA_JS} y bin vaciado correctamente.")


if __name__ == "__main__":
    main()
