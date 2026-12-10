"""Which models accept sampling settings (temperature, top_p, top_k).

Bedrock rejects these settings for the Claude 5 family ("temperature is deprecated for this model").
Every Bedrock call builds its settings through these helpers, so the rule lives in one place.
BEDROCK_NO_SAMPLING_MODELS (a regular expression) can add more model families without a code change.
"""
import os
import re

_DEFAULT = r"claude-(?:sonnet|opus|haiku)-5|claude-fable"
_SAMPLING_KEYS = ("temperature", "top_p", "top_k", "topP", "topK")


def _pattern() -> "re.Pattern[str]":
    extra = os.getenv("BEDROCK_NO_SAMPLING_MODELS", "").strip()
    return re.compile(f"{_DEFAULT}|{extra}" if extra else _DEFAULT, re.I)


def accepts_sampling(model_id: str | None) -> bool:
    return not _pattern().search(model_id or "")


def inference_config(model_id: str | None, max_tokens: int, temperature: float | None = None) -> dict:
    """Converse API inferenceConfig; temperature is left out for models that reject it."""
    cfg: dict = {"maxTokens": max_tokens}
    if temperature is not None and accepts_sampling(model_id):
        cfg["temperature"] = temperature
    return cfg


def strip_sampling(model_id: str | None, body: dict) -> dict:
    """Invoke API body without sampling settings for models that reject them."""
    if accepts_sampling(model_id):
        return body
    return {k: v for k, v in body.items() if k not in _SAMPLING_KEYS}
