import json
import os
import re
import time
from datetime import datetime, timezone, timedelta
from urllib.error import HTTPError, URLError
import urllib.request

NPOINT_URL = "https://api.npoint.io/f975a659b3c80828a75d"
OUTPUT_JS = "comunity/foro.js"
RETENTION_HOURS = 4
REQUEST_TIMEOUT_SECONDS = 30
MAX_REQUEST_ATTEMPTS = 3


def open_npoint(req):
    for attempt in range(MAX_REQUEST_ATTEMPTS):
        try:
            return urllib.request.urlopen(req, timeout=REQUEST_TIMEOUT_SECONDS)
        except HTTPError as error:
            if error.code not in (408, 429) and error.code < 500:
                raise
            last_error = error
        except (URLError, TimeoutError, ConnectionError) as error:
            last_error = error

        if attempt + 1 == MAX_REQUEST_ATTEMPTS:
            raise last_error
        time.sleep(2**attempt)


def fetch_npoint():
    req = urllib.request.Request(NPOINT_URL, headers={"User-Agent": "Mozilla/5.0"})
    with open_npoint(req) as resp:
        return json.loads(resp.read().decode("utf-8"))


def post_npoint(payload):
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        NPOINT_URL,
        data=data,
        headers={"Content-Type": "application/json", "User-Agent": "Mozilla/5.0"},
        method="POST",
    )
    with open_npoint(req) as resp:
        return resp.read()


def load_existing_static():
    if not os.path.exists(OUTPUT_JS):
        return {"foro": [], "links": []}
    with open(OUTPUT_JS, "r", encoding="utf-8") as f:
        content = f.read()
    match = re.search(r"window\.COMUNITY_DATA\s*=\s*(\{.*\})\s*;?", content, re.DOTALL)
    if not match:
        return {"foro": [], "links": []}
    try:
        return json.loads(match.group(1))
    except json.JSONDecodeError:
        return {"foro": [], "links": []}


def parse_iso(dt_str):
    if not dt_str:
        return datetime.now(timezone.utc)
    return datetime.fromisoformat(dt_str.replace("Z", "+00:00"))


def main():
    live = fetch_npoint()
    static = load_existing_static()

    live_foro = live.get("foro", []) if isinstance(live.get("foro"), list) else []
    live_links = live.get("links", []) if isinstance(live.get("links"), list) else []

    # 1. Consolidar todo en comunity/foro.js (deduplicando)
    foro_map = {m["id"]: m for m in static.get("foro", []) if "id" in m}
    for m in live_foro:
        if "id" in m:
            foro_map[m["id"]] = m

    links_map = {l["code"]: l for l in static.get("links", []) if "code" in l}
    for l in live_links:
        if "code" in l:
            links_map[l["code"]] = l

    merged_foro = sorted(foro_map.values(), key=lambda x: x.get("fecha", ""))
    merged_links = sorted(links_map.values(), key=lambda x: x.get("fecha", ""))

    os.makedirs(os.path.dirname(OUTPUT_JS), exist_ok=True)
    with open(OUTPUT_JS, "w", encoding="utf-8") as f:
        f.write("window.COMUNITY_DATA = ")
        json.dump({"foro": merged_foro, "links": merged_links}, f, ensure_ascii=False, indent=2)
        f.write(";\n")

    # 2. Filtrar el bin dejando solo lo que tenga menos de 4 horas
    cutoff = datetime.now(timezone.utc) - timedelta(hours=RETENTION_HOURS)
    kept_foro = [m for m in live_foro if parse_iso(m.get("fecha")) > cutoff]
    kept_links = [l for l in live_links if parse_iso(l.get("fecha")) > cutoff]

    if len(kept_foro) != len(live_foro) or len(kept_links) != len(live_links):
        post_npoint({"foro": kept_foro, "links": kept_links})
        print(f"Bin purgado: foro {len(live_foro)}->{len(kept_foro)}, links {len(live_links)}->{len(kept_links)}")
    else:
        print("Nada que purgar en el bin (< 4h).")


if __name__ == "__main__":
    main()
