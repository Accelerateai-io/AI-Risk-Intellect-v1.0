"""Renders the shared taxonomy (taxonomy_v2.json, copied word for word from Asad's
"AI-Q Risk Taxonomy: Source of Truth (v2)") into prompt text. Every AIRI step that needs
domain or category definitions reads them from here, so the wording cannot drift again."""
import json
from pathlib import Path

TAXONOMY_PATH = Path(__file__).resolve().parent / "taxonomy_v2.json"


def load() -> dict:
    return json.loads(TAXONOMY_PATH.read_text(encoding="utf-8"))


def domain_names() -> list:
    return [d["name"] for d in load()["domains"]]


def render_domains(t: dict | None = None) -> str:
    t = t or load()
    out = ["THE SEVEN RISK DOMAINS (MIT AI Risk Repository). Use the exact name as written."]
    for d in t["domains"]:
        out += [f'{d["n"]}. "{d["name"]}": {d["definition"]}',
                f'   Test: {d["test"]}',
                f'   Includes: {d["includes"]}',
                f'   Excludes: {d["excludes"]}']
    return "\n".join(out)


def render_tiebreaks(t: dict | None = None) -> str:
    t = t or load()
    out = ["DOMAIN TIE-BREAK RULES. When two domains both seem to fit, apply the first matching rule. Decide by intent, target or cause, never by a keyword."]
    for r in t["tiebreaks"]:
        if r["choose"] == "Open decision":
            out.append(f'- {r["close_call"]}: open decision. {r["rule"]}')
        else:
            out.append(f'- {r["close_call"]}: choose {r["choose"]}, not {r["not"]}. {r["rule"]}')
    out.append(t["tiebreak_fallback"])
    return "\n".join(out)


def render_categories(t: dict | None = None) -> str:
    t = t or load()
    out = ["RISK CATEGORY (one of three; set by where the risk comes from and who has to fix it). There are no secondary categories."]
    for c in t["categories"]:
        out += [f'- "{c["stored"]}": {c["definition"]}. Test: {c["test"]}',
                f'   Includes: {c["includes"]}. Excludes: {c["excludes"]}.']
    out.append("Tagging rules:")
    out += [f"{i}. {r}" for i, r in enumerate(t["category_rules"], 1)]
    return "\n".join(out)


def render_all() -> str:
    t = load()
    return "\n\n".join(["Classify by the harm the source reports, not by keywords. One label per layer.",
                        render_domains(t), render_tiebreaks(t), render_categories(t)])


if __name__ == "__main__":
    print(render_all())
