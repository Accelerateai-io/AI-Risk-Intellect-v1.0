"""HTTP service for the Node backend (ingestion + risk extraction)."""

from __future__ import annotations

import base64
import logging
import os

from app.env_bootstrap import bootstrap_env

bootstrap_env()


def _configure_terminal_logging() -> None:
    """Show extraction progress in the Python terminal.

    The airisk logger has no handler of its own, and uvicorn does not attach
    one, so INFO lines were dropped while a job ran for minutes.
    """
    log = logging.getLogger("airisk")
    log.setLevel(logging.INFO)
    if not any(isinstance(handler, logging.StreamHandler) for handler in log.handlers):
        handler = logging.StreamHandler()
        handler.setFormatter(
            logging.Formatter("%(asctime)s [py] %(levelname)s %(message)s")
        )
        log.addHandler(handler)
    log.propagate = False


_configure_terminal_logging()

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from app.extraction.extract_utils import (
    _is_stub_object,
    extract_with_auto_chunking,
    get_current_model_name,
    load_risk_schema,
    reported_model,
)
from app.llm.model_config import get_model_config, set_model
from app.llm.model_invoke import invoke_bedrock_model, test_bedrock_model
from app.ingestion.errors import SkipIngest
from app.ingestion.filters import has_no_ai_signal
from app.etl.file_access import read_allowed_etl_file
from app.etl.pipeline import prepare_etl_import
from app.ingestion.pipeline import (
    prepare_html_ingest,
    prepare_pdf_ingest,
    prepare_raw_ingest,
)

app = FastAPI(title="AI Risk Intelligence Python", version="1.0.0")


@app.exception_handler(Exception)
async def unhandled_error(_request: Request, exc: Exception) -> JSONResponse:
    return JSONResponse(status_code=500, content=_error_payload(type(exc).__name__, str(exc)))


class RawIngestBody(BaseModel):
    url: str = ""
    title: str = ""
    raw_text: str = ""


class PdfIngestBody(BaseModel):
    url: str = ""
    title: str = ""
    pdf_base64: str = Field(default="")
    skip_ai_check: bool = True


class HtmlIngestBody(BaseModel):
    url: str = ""
    title: str = ""
    html: str = ""
    skip_ai_check: bool = True


class ExtractRiskBody(BaseModel):
    url: str = ""
    title: str = ""
    text: str = ""
    modelId: str | None = None


class SetLlmModelBody(BaseModel):
    modelId: str = Field(min_length=1)


class InvokeLlmModelBody(BaseModel):
    modelId: str = Field(min_length=1)
    prompt: str = Field(min_length=1, max_length=16_000)
    maxTokens: int | None = Field(default=None, ge=16, le=4096)
    temperature: float | None = Field(default=None, ge=0, le=1)


class EtlImportBody(BaseModel):
    filename: str = Field(min_length=1)
    file_base64: str = Field(default="")
    file_path: str = Field(default="")


def _error_payload(error: str, message: str) -> dict[str, object]:
    return {"ok": False, "error": error, "message": message}


def _ai_relevance_gate_enabled() -> bool:
    """Conservative zero-AI-signal gate (B-4). On by default; disable with 0."""
    return os.getenv("AI_RELEVANCE_GATE", "1").strip().lower() not in (
        "0",
        "false",
        "no",
        "off",
    )


def _ai_relevance_llm_precheck_enabled() -> bool:
    """Optional LLM relevance pre-check (B-4). Off by default; enable with 1."""
    return os.getenv("AI_RELEVANCE_LLM_PRECHECK", "0").strip().lower() in (
        "1",
        "true",
        "yes",
        "on",
    )


def _llm_says_ai_relevant(text: str, title: str, url: str) -> bool:
    """Ask the configured model whether the page is about an AI risk.

    Fail-open: any error (or a non-"NO" answer) is treated as relevant so the
    pre-check can only *confirm* a skip the deterministic gate already proposed,
    never drop content on its own.
    """
    try:
        from app.llm.bedrock_llm import get_bedrock_client

        client = get_bedrock_client()
        prompt = (
            "Answer with a single word, YES or NO. Is the following web page "
            "primarily about artificial intelligence, machine learning, or an "
            "AI system / model (its risks, safety, or failures)?\n\n"
            f"TITLE: {title}\nURL: {url}\n\nCONTENT:\n{(text or '')[:4000]}"
        )
        answer, _model, _usage = client.generate_text(
            "You are a precise binary classifier.",
            [{"text": prompt}],
            max_tokens=4,
            temperature=0.0,
        )
        return not answer.strip().upper().startswith("NO")
    except Exception as exc:  # pragma: no cover - fail-open
        logging.getLogger("airisk").warning(
            "AI relevance pre-check failed (%s); assuming relevant", exc
        )
        return True


def _no_ai_risk_payload() -> dict[str, object]:
    return _json_safe(
        {
            "ok": False,
            "error": "NoAiRisk",
            "message": "content has no AI-relevant risk",
            "source_flag": "no_ai_risk",
            "metrics": {"word_count": 0, "tokens_generated": 0, "duration_ms": 1},
        }
    )


def _json_safe(value: object) -> object:
    if isinstance(value, dict):
        return {str(key): _json_safe(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [_json_safe(item) for item in value]
    if isinstance(value, (str, int, float, bool)) or value is None:
        return value
    item = getattr(value, "item", None)
    if callable(item):
        try:
            return _json_safe(item())
        except Exception:
            return str(value)
    return str(value)


@app.get("/health")
def health() -> dict[str, bool]:
    return {"ok": True}


@app.post("/ingest/raw")
def ingest_raw(body: RawIngestBody) -> dict[str, object]:
    try:
        result = prepare_raw_ingest(body.raw_text, url=body.url, title=body.title)
        return {"ok": True, **result}
    except SkipIngest as exc:
        return _error_payload("SkipIngest", str(exc))
    except Exception as exc:
        return _error_payload(type(exc).__name__, str(exc))


@app.post("/ingest/html")
def ingest_html(body: HtmlIngestBody) -> dict[str, object]:
    try:
        result = prepare_html_ingest(
            body.html,
            url=body.url,
            title=body.title,
            skip_ai_check=body.skip_ai_check,
        )
        return {"ok": True, **result}
    except SkipIngest as exc:
        return _error_payload("SkipIngest", str(exc))
    except Exception as exc:
        return _error_payload(type(exc).__name__, str(exc))


@app.post("/ingest/pdf")
def ingest_pdf(body: PdfIngestBody) -> dict[str, object]:
    try:
        pdf_bytes = base64.b64decode(body.pdf_base64 or "")
    except Exception as exc:
        return _error_payload("InvalidBase64", str(exc))

    try:
        result = prepare_pdf_ingest(
            pdf_bytes,
            url=body.url,
            title=body.title,
            skip_ai_check=body.skip_ai_check,
        )
        return {"ok": True, **result}
    except SkipIngest as exc:
        return _error_payload("SkipIngest", str(exc))
    except Exception as exc:
        return _error_payload(type(exc).__name__, str(exc))


@app.get("/config/llm-model")
def get_llm_model_config() -> dict[str, object]:
    return {"ok": True, **get_model_config()}


@app.put("/config/llm-model")
def put_llm_model_config(body: SetLlmModelBody) -> dict[str, object]:
    try:
        config = set_model(body.modelId)
        return {"ok": True, **config}
    except ValueError as exc:
        return _error_payload("InvalidModel", str(exc))


@app.post("/config/llm-model/test")
def post_llm_model_test(body: SetLlmModelBody) -> dict[str, object]:
    result = test_bedrock_model(body.modelId)
    return {"ok": result.get("success", False), **result}


@app.post("/config/llm-model/invoke")
def post_llm_model_invoke(body: InvokeLlmModelBody) -> dict[str, object]:
    result = invoke_bedrock_model(
        model_id=body.modelId,
        prompt=body.prompt,
        max_tokens=body.maxTokens,
        temperature=body.temperature,
    )
    return {"ok": result.get("success", False), **result}


def _load_etl_file_bytes(body: EtlImportBody) -> bytes:
    if body.file_path.strip():
        return read_allowed_etl_file(body.file_path)
    try:
        return base64.b64decode(body.file_base64 or "")
    except Exception as exc:
        raise ValueError(f"Invalid base64 file payload: {exc}") from exc


@app.post("/etl/import")
def etl_import(body: EtlImportBody) -> dict[str, object]:
    try:
        file_bytes = _load_etl_file_bytes(body)
    except ValueError as exc:
        return _error_payload("InvalidFile", str(exc))

    if not file_bytes:
        return _error_payload("EmptyFile", "uploaded file is empty")

    try:
        result = prepare_etl_import(
            file_bytes,
            body.filename,
        )
        return {"ok": True, **result}
    except ValueError as exc:
        return _error_payload("InvalidFile", str(exc))
    except Exception as exc:
        return _error_payload(type(exc).__name__, str(exc))


class AssessRiskBody(BaseModel):
    text: str = ""
    record: dict = Field(default_factory=dict)
    modelId: str | None = None
    catalogCandidates: list = Field(default_factory=list)
    hints: dict = Field(default_factory=dict)


@app.post("/extract/assess")
def assess_risk(body: AssessRiskBody) -> dict[str, object]:
    """Nine-check assessor. The worker calls this after facts-only extraction."""
    if not (body.text or "").strip() or not isinstance(body.record, dict):
        return _error_payload("EmptyAssessment", "record and text are required")
    try:
        if body.modelId and body.modelId.strip():
            set_model(body.modelId.strip())
        from app.llm.bedrock_llm import get_bedrock_client
        from app.verification.llm_verifier import run_verifier

        client = get_bedrock_client()
        assessment = run_verifier(
            body.record,
            body.text,
            generate_text=client.generate_text,
            model_id=(body.modelId or "").strip() or None,
            cache_source=client._cache_enabled(),
            catalog_candidates=body.catalogCandidates,
            hints=body.hints,
        )
        return _json_safe({"ok": True, "assessment": assessment})
    except Exception as exc:
        return _error_payload(type(exc).__name__, str(exc))


@app.post("/extract/risk")
def extract_risk(body: ExtractRiskBody) -> dict[str, object]:
    if not (body.text or "").strip():
        return _error_payload("EmptyText", "no text to extract")

    # B-4: skip pages with no AI-relevant risk so no junk risks row is created.
    # The deterministic gate fires only when the content carries zero AI signal
    # at all; the optional LLM pre-check (behind AI_RELEVANCE_LLM_PRECHECK) can
    # confirm the skip but never drops content on its own (it is fail-open).
    # With AIRI_PICKER=v9 our picker has already decided the page carries an AI risk
    # (or held it as NONE for a person), so this keyword gate must not drop it.
    our_picker_decides = os.getenv("AIRI_PICKER", "").strip().lower() == "v9"
    if not our_picker_decides and _ai_relevance_gate_enabled() and has_no_ai_signal(
        body.text, title=body.title or "", url=body.url or ""
    ):
        if not (
            _ai_relevance_llm_precheck_enabled()
            and _llm_says_ai_relevant(body.text, body.title or "", body.url or "")
        ):
            return _no_ai_risk_payload()

    try:
        if body.modelId and body.modelId.strip():
            set_model(body.modelId.strip())

        schema = load_risk_schema()
        obj, source_flag, metrics = extract_with_auto_chunking(
            body.text,
            schema,
            title=body.title,
            source_url=body.url,
        )
        if _is_stub_object(obj) or source_flag == "stub":
            return _json_safe(
                {
                    "ok": False,
                    "error": "StubExtraction",
                    "message": "LLM returned stub/fallback extraction",
                    "source_flag": "stub",
                    "object": obj,
                    "metrics": metrics,
                }
            )

        return _json_safe(
            {
                "ok": True,
                "object": obj,
                "source_flag": source_flag,
                "model": reported_model(obj),
                "metrics": metrics,
            }
        )
    except Exception as exc:
        return _error_payload(type(exc).__name__, str(exc))


def run() -> None:
    import uvicorn

    port = int(os.environ.get("PYTHON_PORT", "5006"))
    host = os.environ.get("PYTHON_HOST", "localhost")
    reload = os.environ.get("PYTHON_RELOAD", "0") == "1"
    uvicorn.run(
        "app.server:app",
        host=host,
        port=port,
        reload=reload,
        reload_dirs=[os.path.dirname(os.path.dirname(__file__))] if reload else None,
    )
