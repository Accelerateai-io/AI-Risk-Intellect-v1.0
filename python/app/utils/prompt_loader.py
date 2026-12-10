"""Load active system prompt (static file; DB PromptVersion optional later).

Reads the prompt file directly so callers (Bedrock/OpenAI backends, the
synthesis and verifier passes) never import the local HuggingFace backend,
which pulls in torch at import time.
"""

from __future__ import annotations

from pathlib import Path

_PROMPT_PATH = Path(__file__).resolve().parent.parent / "llm" / "system_prompt.txt"
_RISK_PROMPT_PATH = (
    Path(__file__).resolve().parent.parent / "llm" / "risk_extraction_prompt.txt"
)


_TAXONOMY_RENDER = Path(__file__).resolve().parents[3] / "taxonomy" / "render.py"


def taxonomy_text() -> str:
    """Domain and category definitions from the shared taxonomy file (AI-Q taxonomy v2)."""
    import importlib.util

    spec = importlib.util.spec_from_file_location("airi_taxonomy_render", _TAXONOMY_RENDER)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)  # type: ignore[union-attr]
    return mod.render_all()


def get_active_prompt() -> str:
    """Risk extraction reads risk_extraction_prompt.txt when that file exists."""
    path = _RISK_PROMPT_PATH if _RISK_PROMPT_PATH.is_file() else _PROMPT_PATH
    text = path.read_text(encoding="utf-8")
    if "{{TAXONOMY}}" in text:
        text = text.replace("{{TAXONOMY}}", taxonomy_text())
    return text


def get_few_shot_block() -> str:
    """Few-shot examples from gold feedback samples (disabled by default)."""
    import os

    if os.getenv("ENABLE_FEW_SHOT", "false").lower() not in ("1", "true", "yes"):
        return ""
    return ""
