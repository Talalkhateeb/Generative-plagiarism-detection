import logging
import time
import traceback

import requests
from fastapi import BackgroundTasks, FastAPI
from pydantic import BaseModel

logger = logging.getLogger(__name__)

from ai_detection.detector import analyze_text
from extractor import extract_text_from_bytes

app = FastAPI()

@app.get("/health")
async def health():
    return {"status": "ok"}

class AIDetectRequest(BaseModel):
    pipeline: str = "ai"
    submission_id: int
    document_id: int
    document_name: str
    document_url: str
    result_callback_url: str


def _post_callback(url: str, payload: dict, retries: int = 3) -> None:
    delays = (2, 5)
    for attempt in range(retries):
        try:
            resp = requests.post(url, json=payload, timeout=30)
            resp.raise_for_status()
            return
        except Exception as exc:
            logger.error(
                f"Callback POST failed (attempt {attempt + 1}/{retries}) for "
                f"submission={payload.get('submission_id')} doc={payload.get('document_id')}: {exc}"
            )
            if attempt < retries - 1:
                time.sleep(delays[attempt] if attempt < len(delays) else delays[-1])


def run_ai_detection(req: AIDetectRequest) -> None:
    try:
        doc_resp = requests.get(req.document_url, timeout=30)
        doc_resp.raise_for_status()
        doc_text = extract_text_from_bytes(doc_resp.content, req.document_name)
        result = analyze_text(doc_text)
        _post_callback(
            req.result_callback_url,
            {
                "pipeline": "ai",
                "submission_id": req.submission_id,
                "document_id": req.document_id,
                "ai_result": result["ai_result"],
                "ai_segments": result["ai_segments"],
            },
        )
    except Exception as exc:
        traceback.print_exc()
        _post_callback(
            req.result_callback_url,
            {
                "pipeline": "ai",
                "submission_id": req.submission_id,
                "document_id": req.document_id,
                "error": str(exc),
            },
        )


@app.post("/detect-ai")
async def detect_ai(req: AIDetectRequest, background_tasks: BackgroundTasks):
    background_tasks.add_task(run_ai_detection, req)
    return {"status": "processing"}