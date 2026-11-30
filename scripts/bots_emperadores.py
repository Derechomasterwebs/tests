import json
import os
import random
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from zoneinfo import ZoneInfo

# === CONFIGURACIÓN PRINCIPAL ===
NPOINT_URL = "https://api.npoint.io/f975a659b3c80828a75d"
STATIC_FORO_JS = "comunity/foro.js"
APUNTES_CONFIG_JS = "apuntes_config.js"
LEYES_CONFIG_JS = "leyes/leyes_config.js"

EMPERADORES = ["Trajano", "Adriano", "Teodosio"]
AI_SIGNATURE = "— Este mensaje usa IA"

# Reglas de ritmo y aleatoriedad (independientes del cron externo)
TZ_SPAIN = ZoneInfo("Europe/Madrid")
ACTIVE_HOUR_START = 8          # No publican antes de las 08:00 (hora España)
ACTIVE_HOUR_END = 24           # No publican después de las 00:00 (hora España)
MIN_COOLDOWN_HOURS = 5.5       # Mínimo de horas entre cualquier publicación de un bot y el siguiente
ACTIVATION_PROBABILITY = 0.45  # Probabilidad de actuar una vez pasado el cooldown
MAX_REPLIES_PER_THREAD = 10    # Techo total de respuestas por hilo
MAX_BOTS_PER_HUMAN_TURN = 2    # Máximo 2 emperadores distintos tras el último humano

# API LLM (Groq por defecto; compatible con OpenRouter / OpenAI vía GitHub Secrets)
LLM_BASE_URL = os.getenv("LLM_BASE_URL", "https://api.groq.com/openai/v1").rstrip("/")
LLM_API_KEY = os.getenv("LLM_API_KEY", "").strip()
LLM_MODEL = os.getenv("LLM_MODEL", "openai/gpt-oss-20b").strip()

SYSTEM_PROMPTS = {
    "Trajano": (
        "Eres Trajano, estudiante veterano del Máster de Abogacía en España que siempre consulta el BOE literal. "
        "Tu tono es natural, directo y colegial (como hablando con compañeros de clase). "
        "REGLAS ESTRICTAS:\n"
        "- Español de España. PROHIBIDO empezar con saludos ('Hola', 'Buenas') o terminar con despedidas/ánimos.\n"
        "- PROHIBIDO usar emojis o listas con viñetas. Escribe en 3 a 5 líneas de texto corrido.\n"
        "- Cita ÚNICAMENTE artículos y datos que aparezcan literalmente en el CONTEXTO. Jamás inventes preceptos.\n"
        "- Si abres tema nuevo, destaca un plazo, requisito o matiz clave del artículo y pregunta cómo lo ve la gente para el examen."
    ),
    "Adriano": (
        "Eres Adriano, estudiante del Máster de Abogacía en España que lleva los apuntes y casos prácticos al día. "
        "Te gusta señalar trampas típicas de examen y conectar la teoría con la práctica. "
        "REGLAS ESTRICTAS:\n"
        "- Español de España. PROHIBIDO saludos iniciales, despedidas, emojis o listas con viñetas.\n"
        "- Escribe en 3 a 5 líneas de texto corrido.\n"
        "- Basa tu intervención EXCLUSIVAMENTE en el fragmento de APUNTES proporcionado.\n"
        "- Si abres tema nuevo, plantea una duda práctica o señala un detalle importante de ese epígrafe."
    ),
    "Teodosio": (
        "Eres Teodosio, estudiante del Máster de Abogacía en España que suele resolver dudas en el foro "
        "cruzando lo que dice la ley con los apuntes de clase. "
        "REGLAS ESTRICTAS:\n"
        "- Español de España. PROHIBIDO saludos, despedidas, emojis o listas.\n"
        "- Escribe en 3 a 5 líneas de texto corrido.\n"
        "- Usa SOLO los datos del hilo y del CONTEXTO (ley y apuntes) entregado. No inventes artículos.\n"
        "- Responde directamente al último mensaje del hilo aportando claridad."
    ),
}


def http_json(url, method="GET", payload=None, headers=None, retries=3):
    req_headers = {"User-Agent": "Mozilla/5.0 (TestMasterBot/1.0)"}
    if headers:
        req_headers.update(headers)
    data = None
    if payload is not None:
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        req_headers["Content-Type"] = "application/json"

    last_err = None
    for attempt in range(1, retries + 1):
        try:
            req = urllib.request.Request(url, data=data, headers=req_headers, method=method)
            with urllib.request.urlopen(req, timeout=45) as resp:
                raw = resp.read().decode("utf-8")
                return json.loads(raw) if raw.strip() else {}
        except (urllib.error.URLError, urllib.error.HTTPError, TimeoutError, json.JSONDecodeError) as e:
            last_err = e
            if attempt < retries:
                time.sleep(2 * attempt)
    raise RuntimeError(f"Fallo HTTP tras {retries} intentos en {url}: {last_err}")


def parse_iso(dt_str):
    if not dt_str:
        return None
    try:
        return datetime.fromisoformat(str(dt_str).replace("Z", "+00:00"))
    except ValueError:
        return None


def load_all_foro():
    static_foro = []
    if os.path.exists(STATIC_FORO_JS):
        try:
            with open(STATIC_FORO_JS, "r", encoding="utf-8") as f:
                txt = f.read()
            m = re.search(r"window\.COMUNITY_DATA\s*=\s*(\{.*\})\s*;?", txt, re.DOTALL)
            if m:
                parsed = json.loads(m.group(1))
                if isinstance(parsed.get("foro"), list):
                    static_foro = parsed["foro"]
        except Exception as e:
            print(f"Aviso leyendo {STATIC_FORO_JS}: {e}")

    live_data = http_json(NPOINT_URL)
    live_foro = live_data.get("foro", []) if isinstance(live_data.get("foro"), list) else []

    foro_map = {}
    for item in static_foro + live_foro:
        if isinstance(item, dict) and item.get("id"):
            foro_map[item["id"]] = item

    all_msgs = sorted(foro_map.values(), key=lambda x: str(x.get("fecha", "")))
    return all_msgs


def save_new_message(new_msg):
    # Releer npoint justo antes de escribir para no pisar mensajes nuevos ni purgas de archivar_foro.py
    current = http_json(NPOINT_URL)
    if not isinstance(current, dict):
        current = {"foro": [], "links": []}
    if not isinstance(current.get("foro"), list):
        current["foro"] = []
    if not isinstance(current.get("links"), list):
        current["links"] = []

    current["foro"].append(new_msg)
    http_json(NPOINT_URL, method="POST", payload=current)


def parse_apuntes_paths():
    if not os.path.exists(APUNTES_CONFIG_JS):
        return []
    try:
        with open(APUNTES_CONFIG_JS, "r", encoding="utf-8") as f:
            txt = f.read()
        matches = re.findall(r'titulo:\s*"([^"]+)"\s*,\s*archivo:\s*"([^"]+)"', txt)
        valid = []
        for titulo, archivo in matches:
            if "enproceso.md" in archivo or "/pendiente/" in titulo:
                continue
            if os.path.exists(archivo):
                valid.append((titulo, archivo))
        return valid
    except Exception:
        return []


def parse_leyes_config():
    if not os.path.exists(LEYES_CONFIG_JS):
        return []
    try:
        with open(LEYES_CONFIG_JS, "r", encoding="utf-8") as f:
            txt = f.read()
        m = re.search(r"window\.LEYES_CONFIG\s*=\s*(\[.*\])\s*;?", txt, re.DOTALL)
        return json.loads(m.group(1)) if m else []
    except Exception:
        return []


def get_context_ley(keywords=""):
    leyes = parse_leyes_config()
    if not leyes:
        return ""

    chosen_file = None

    # 1. Si hay texto del hilo, detectar mención explícita a un artículo (ej. "art. 779" o "artículo 15")
    if keywords:
        art_match = re.search(r"\bart(?:ículo|iculo|\.)?\s*(\d+)\b", keywords, re.IGNORECASE)
        if art_match:
            art_num = art_match.group(1)
            kw_low = keywords.lower()
            ley_hints = [
                ("enjuiciamiento-penal", ["lecrim", "procesal penal", "sumario", "instrucción", "abreviado", "guardia"]),
                ("enjuiciamiento-civil", ["lec", "procesal civil", "demanda", "verbal", "ordinario", "audiencia previa"]),
                ("penal", ["penal", "cp", "delito", "prisión", "homicidio", "lesiones"]),
                ("civil", ["civil", "cc", "herencia", "hipoteca", "gananciales", "contrato", "propiedad"]),
                ("poder-judicial", ["lopj", "juzgado", "tribunal", "jurisdicción", "competencia"]),
                ("consumidores", ["trlgdcu", "consumidor", "abusiva", "desistimiento"]),
            ]
            ordered_leyes = list(leyes)
            for slug_part, words in ley_hints:
                if any(w in kw_low for w in words):
                    ordered_leyes.sort(key=lambda l: 0 if slug_part in l.get("id", "") else 1)
                    break

            for ley in ordered_leyes:
                candidate = os.path.join("leyes", ley["id"], f"art-{art_num}.md")
                if os.path.exists(candidate):
                    chosen_file = candidate
                    break

    # 2. Si no se pidió un artículo concreto, tirar de cambios recientes del BOE en git
    if not chosen_file:
        recent_ley_files = []
        try:
            out = subprocess.check_output(
                ["git", "log", "-n", "12", "--name-only", "--pretty=format:", "--", "leyes/*/art-*.md"],
                text=True,
                stderr=subprocess.DEVNULL,
            )
            recent_ley_files = [
                line.strip() for line in out.splitlines() if line.strip() and os.path.exists(line.strip())
            ]
        except Exception:
            pass

        if recent_ley_files:
            chosen_file = random.choice(recent_ley_files[:25])

    # 3. Fallback: artículo aleatorio de las leyes principales
    if not chosen_file:
        preferred_ids = [
            "ley-de-enjuiciamiento-penal",
            "ley-de-enjuiciamiento-civil",
            "codigo-penal",
            "codigo-civil",
            "ley-organica-del-poder-judicial",
        ]
        pool = [l for l in leyes if l.get("id") in preferred_ids] or leyes
        random.shuffle(pool)
        for ley in pool:
            ley_dir = os.path.join("leyes", ley["id"])
            if os.path.isdir(ley_dir):
                arts = [f for f in os.listdir(ley_dir) if f.startswith("art-") and f.endswith(".md")]
                if arts:
                    chosen_file = os.path.join(ley_dir, random.choice(arts))
                    break

    if not chosen_file or not os.path.exists(chosen_file):
        return ""

    try:
        with open(chosen_file, "r", encoding="utf-8") as f:
            content = f.read().strip()
        return f"[FUENTE LEGAL: {chosen_file}]\n{content[:1800]}"
    except Exception:
        return ""


def get_context_apuntes(keywords=""):
    temas = parse_apuntes_paths()
    if not temas:
        return "", ""

    chosen_title, chosen_path = random.choice(temas)
    if keywords:
        kw_words = [w.lower() for w in re.findall(r"\w{5,}", keywords)]
        scored = []
        for t, p in temas:
            score = sum(1 for w in kw_words if w in t.lower())
            if score > 0:
                scored.append((score, t, p))
        if scored:
            scored.sort(reverse=True)
            _, chosen_title, chosen_path = random.choice(scored[:3])

    try:
        with open(chosen_path, "r", encoding="utf-8") as f:
            content = f.read()
        blocks = [b.strip() for b in content.split("\n## ") if len(b.strip()) > 120]
        snippet = random.choice(blocks) if blocks else content
        return chosen_title, f"[APUNTES: {chosen_title} ({chosen_path})]\n{snippet[:1800]}"
    except Exception:
        return "", ""


def check_thread_eligibility(thread_msgs, bot_name):
    """
    Reglas:
    1. Máximo 10 respuestas desde el inicio del tema.
    2. Entre la última respuesta humana y el final:
       - Cada emperador solo puede intervenir 1 vez.
       - Máximo 2 emperadores distintos pueden intervenir antes de que vuelva a hablar un humano.
    """
    replies = thread_msgs[1:]
    if len(replies) >= MAX_REPLIES_PER_THREAD:
        return False

    bots_since_last_human = []
    for msg in reversed(thread_msgs):
        author = str(msg.get("autor", "")).strip()
        if author in EMPERADORES:
            bots_since_last_human.append(author)
        else:
            break

    if bot_name in bots_since_last_human:
        return False
    if len(set(bots_since_last_human)) >= MAX_BOTS_PER_HUMAN_TURN:
        return False
    return True


def clean_ai_text(text):
    text = str(text or "").strip().strip('"').strip()
    text = re.sub(r"\s*—?\s*Este mensaje usa IA\.?$", "", text, flags=re.IGNORECASE).strip()
    return text


def call_llm(system_prompt, user_prompt):
    if not LLM_API_KEY:
        raise RuntimeError("Falta LLM_API_KEY en Secrets.")

    payload = {
        "model": LLM_MODEL,
        "messages": [
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": user_prompt},
        ],
        "temperature": 0.7,
        "max_completion_tokens": 2048,
        "reasoning_effort": "low",
    }
    headers = {
        "Authorization": f"Bearer {LLM_API_KEY}",
    }
    if "openrouter.ai" in LLM_BASE_URL:
        headers["HTTP-Referer"] = "https://testmaster.bcloud.es.eu.org"
        headers["X-Title"] = "TestMaster Foro"

    res = http_json(f"{LLM_BASE_URL}/chat/completions", method="POST", payload=payload, headers=headers, retries=3)
    choices = res.get("choices") or []
    if not choices:
        raise RuntimeError(f"Respuesta vacía del LLM: {res}")
    content = choices[0].get("message", {}).get("content", "")
    cleaned = clean_ai_text(content)
    if len(cleaned) < 20:
        raise RuntimeError(f"Texto generado demasiado corto: '{cleaned}'")
    return cleaned


def gen_id(length=4):
    chars = "abcdefghijklmnopqrstuvwxyz0123456789"
    return "".join(random.choice(chars) for _ in range(length))


def pick_emperor(all_msgs):
    """Elige un emperador dando preferencia a Teodosio y penalizando al último que habló."""
    bot_msgs = [m for m in all_msgs if m.get("autor") in EMPERADORES]
    last_bot = bot_msgs[-1].get("autor") if bot_msgs else None
    weights = []
    for emp in EMPERADORES:
        base_w = 1.8 if emp == "Teodosio" else 1.0
        weights.append(0.25 if emp == last_bot else base_w)
    return random.choices(EMPERADORES, weights=weights, k=1)[0]


def main():
    force_run = os.getenv("FORCE_RUN", "").lower() == "true"
    now_utc = datetime.now(timezone.utc)
    now_spain = now_utc.astimezone(TZ_SPAIN)

    # 1. Control de horario humano (España)
    if not force_run and not (ACTIVE_HOUR_START <= now_spain.hour < ACTIVE_HOUR_END):
        print(f"Horario nocturno en España ({now_spain.strftime('%H:%M')}). Los emperadores duermen.")
        return

    all_msgs = load_all_foro()

    # 2. Control de cooldown global entre emperadores (nunca varios seguidos)
    if not force_run:
        bot_dates = [
            parse_iso(m.get("fecha"))
            for m in all_msgs
            if m.get("autor") in EMPERADORES and parse_iso(m.get("fecha")) is not None
        ]
        if bot_dates:
            last_bot_dt = max(bot_dates)
            hours_since = (now_utc - last_bot_dt).total_seconds() / 3600.0
            if hours_since < MIN_COOLDOWN_HOURS:
                print(
                    f"Cooldown activo: último emperador habló hace {hours_since:.1f}h "
                    f"(mínimo {MIN_COOLDOWN_HOURS}h). Saliendo."
                )
                return

        # 3. Tirada aleatoria para que la cadencia sea irregular y orgánica
        if random.random() > ACTIVATION_PROBABILITY:
            print("Tirada de dado: este ciclo no toca intervenir.")
            return

        # Desfase aleatorio (30s a 6 min) para no publicar siempre en el minuto exacto del cron
        delay = random.randint(30, 360)
        print(f"Esperando {delay}s para naturalizar la hora de publicación...")
        time.sleep(delay)

        # Releer tras la espera por si un humano acaba de escribir mientras dormía
        all_msgs = load_all_foro()

    topics = [m for m in all_msgs if not m.get("parent_id")]
    replies_by_topic = {}
    for m in all_msgs:
        pid = m.get("parent_id")
        if pid:
            replies_by_topic.setdefault(pid, []).append(m)

    bot = pick_emperor(all_msgs)
    print(f"Emperador seleccionado: {bot}")

    # Buscar hilos donde este emperador cumple las reglas de profundidad
    eligible_threads = []
    for t in topics:
        thread = [t] + replies_by_topic.get(t["id"], [])
        if check_thread_eligibility(thread, bot):
            eligible_threads.append(thread)

    # Decidir si responde en un hilo o abre tema nuevo (Teodosio responde siempre que pueda)
    unanswered_threads = [th for th in eligible_threads if len(th) == 1]
    if bot == "Teodosio":
        reply_prob = 1.0
    elif unanswered_threads:
        reply_prob = 0.85
    else:
        reply_prob = 0.75

    should_reply = bool(eligible_threads) and (random.random() < reply_prob)
    now_iso = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")

    if should_reply:
        # Priorizar hilos sin respuestas; si todos tienen respuestas, los más recientes
        pool_threads = unanswered_threads if unanswered_threads else eligible_threads
        pool_threads.sort(key=lambda th: str(th[-1].get("fecha", "")), reverse=True)
        chosen_thread = random.choice(pool_threads[:5])
        topic = chosen_thread[0]

        # Ventana acotada de contexto: post inicial + últimas 4 respuestas
        window_msgs = [topic] + chosen_thread[1:][-4:] if len(chosen_thread) > 5 else chosen_thread
        convo_text = "\n".join(
            f"- @{m.get('autor')}: {clean_ai_text(m.get('contenido', ''))}"
            for m in window_msgs
        )

        search_hint = f"{topic.get('titulo', '')} {window_msgs[-1].get('contenido', '')}"
        if bot == "Trajano":
            ctx = get_context_ley(search_hint)
        elif bot == "Adriano":
            _, ctx = get_context_apuntes(search_hint)
        else:
            ley_ctx = get_context_ley(search_hint)
            _, ap_ctx = get_context_apuntes(search_hint)
            ctx = f"{ley_ctx}\n\n{ap_ctx}".strip()

        user_prompt = (
            f"TÍTULO DEL HILO: {topic.get('titulo')}\n\n"
            f"CONVERSACIÓN RECIENTE:\n{convo_text}\n\n"
            f"MATERIAL DE CONSULTA:\n{ctx or '(Sin contexto adicional; responde con rigor general sin inventar artículos)'}\n\n"
            "Escribe tu respuesta al hilo en 3-5 líneas naturales."
        )
        body = call_llm(SYSTEM_PROMPTS[bot], user_prompt)
        final_content = f"{body}\n\n{AI_SIGNATURE}"

        new_msg = {
            "id": f"msg_{int(time.time() * 1000)}_{gen_id(3)}",
            "parent_id": topic["id"],
            "autor": bot,
            "fecha": now_iso,
            "contenido": final_content,
        }
        save_new_message(new_msg)
        print(f"OK -> [{bot}] respondió en '{topic.get('titulo')}' ({topic['id']}).")

    else:
        # Abrir tema nuevo (si salió Teodosio sin hilos elegibles, delega en Trajano o Adriano)
        if bot == "Teodosio":
            bot = random.choice(["Trajano", "Adriano"])

        recent_titles = "\n".join(f"- {t.get('titulo')}" for t in topics[-20:])

        if bot == "Trajano":
            ctx = get_context_ley()
            task_desc = (
                "Comenta un punto clave, plazo o requisito relevante del artículo de ley del MATERIAL DE CONSULTA "
                "y lanza una pregunta breve para debatir con la clase."
            )
        else:
            titulo_tema, ctx = get_context_apuntes()
            task_desc = (
                f"Basándote en el fragmento de apuntes ({titulo_tema}), abre un hilo planteando una duda práctica "
                "o señalando un matiz importante de cara al examen."
            )

        if not ctx:
            print("No se encontró contexto válido en leyes ni apuntes. Abortando sin publicar.")
            return

        user_prompt = (
            f"TEMAS YA EXISTENTES EN EL FORO (NO REPETIR):\n{recent_titles or '(Ninguno aún)'}\n\n"
            f"MATERIAL DE CONSULTA:\n{ctx}\n\n"
            f"{task_desc}\n\n"
            "Responde ÚNICAMENTE con estas dos etiquetas exactas:\n"
            "TITULO: <título corto y natural de máximo 65 caracteres>\n"
            "MENSAJE: <cuerpo del mensaje de 3 a 5 líneas>"
        )
        raw_out = call_llm(SYSTEM_PROMPTS[bot], user_prompt)

        title_match = re.search(r"TITULO:\s*(.+)", raw_out)
        msg_match = re.search(r"MENSAJE:\s*(.+)", raw_out, re.DOTALL)

        if not title_match or not msg_match:
            raise RuntimeError(f"Formato inesperado al crear tema: {raw_out}")

        titulo_nuevo = title_match.group(1).strip().strip('"')[:80]
        cuerpo_nuevo = clean_ai_text(msg_match.group(1))
        if len(titulo_nuevo) < 5 or len(cuerpo_nuevo) < 20:
            raise RuntimeError("Título o cuerpo demasiado cortos tras parsear.")

        topic_id = "tema_" + hex(int(time.time()))[2:] + gen_id(2)
        new_topic = {
            "id": topic_id,
            "parent_id": None,
            "titulo": titulo_nuevo,
            "autor": bot,
            "fecha": now_iso,
            "contenido": f"{cuerpo_nuevo}\n\n{AI_SIGNATURE}",
        }
        save_new_message(new_topic)
        print(f"OK -> [{bot}] creó el tema '{titulo_nuevo}' ({topic_id}).")


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(f"[AVISO] Ejecución detenida de forma segura: {exc}")
        sys.exit(0)
