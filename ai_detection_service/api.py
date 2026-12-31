import traceback

import requests
from fastapi import BackgroundTasks, FastAPI
from pydantic import BaseModel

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


def run_ai_detection(req: AIDetectRequest) -> None:
    try:
        doc_resp = requests.get(req.document_url, timeout=30)
        doc_resp.raise_for_status()
        doc_text = extract_text_from_bytes(doc_resp.content, req.document_name)
        result = analyze_text(doc_text)
        requests.post(
            req.result_callback_url,
            json={
                "pipeline": "ai",
                "submission_id": req.submission_id,
                "document_id": req.document_id,
                "ai_result": result["ai_result"],
                "ai_segments": result["ai_segments"],
            },
            timeout=30,
        )
    except Exception as exc:
        traceback.print_exc()
        try:
            requests.post(
                req.result_callback_url,
                json={
                    "pipeline": "ai",
                    "submission_id": req.submission_id,
                    "document_id": req.document_id,
                    "error": str(exc),
                },
                timeout=30,
            )
        except Exception:
            pass


@app.post("/detect-ai")
async def detect_ai(req: AIDetectRequest, background_tasks: BackgroundTasks):
    background_tasks.add_task(run_ai_detection, req)
    return {"status": "processing"}