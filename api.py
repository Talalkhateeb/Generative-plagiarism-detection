import os

import requests
import traceback
from fastapi import BackgroundTasks, FastAPI
from pydantic import BaseModel

from pipeline.chunker import chunk_document
from pipeline.encoder import encode_chunks
from pipeline.extractor import extract_text_from_bytes
from pipeline.reranker import rerank
from qdrant_store import is_document_indexed, upsert_chunks
from retriever import retrieve_with_spans

from ai_detection.detector import analyze_text

app = FastAPI()


class SourceItem(BaseModel):
    source_id: int
    source_name: str
    source_url: str


class AnalyzeRequest(BaseModel):
    submission_id: int
    document_id: int
    document_name: str
    document_url: str
    sources: list[SourceItem]
    result_callback_url: str


def run_analysis(req: AnalyzeRequest) -> None:
    workspace_id = f"submission_{req.submission_id}"
    source_name_by_id = {str(s.source_id): s.source_name for s in req.sources}

    # Step 1: download and extract suspicious document
    doc_bytes = requests.get(req.document_url, timeout=30).content
    doc_text = extract_text_from_bytes(doc_bytes, req.document_name)

    # Step 2: download each source; index into Qdrant only if not already indexed
    source_texts: dict[str, str] = {}
    for src in req.sources:
        doc_id = str(src.source_id)
        src_bytes = requests.get(src.source_url, timeout=30).content
        src_text = extract_text_from_bytes(src_bytes, src.source_name)
        source_texts[doc_id] = src_text
        if is_document_indexed(workspace_id, doc_id):
            continue
        chunks = chunk_document(doc_id=doc_id, text=src_text)
        encoded = encode_chunks(chunks)
        upsert_chunks(workspace_id, encoded)

    # Step 3: span-based hybrid retrieval (span=1, bm25s + gte-base, RRF K=1, CombSUM)
    retrieval = retrieve_with_spans(
        workspace_id=workspace_id,
        query_text=doc_text,
        source_texts=source_texts,
        top_k=None,
    )
    results = retrieval["results"]
    total_sentences = retrieval["total_sentences"]
    matched_counts = retrieval["matched_counts"]
    highlighted_raw = retrieval["highlighted_sentences"]

    # Step 4: cross-encoder reranker for final candidate ordering
    if results and os.getenv("USE_RERANKER", "1") == "1":
        results = rerank(results, doc_text, source_texts)

    # Step 5: compute matched-sentence percentages & highlighted_paragraphs
    if total_sentences > 0:
        plagiarism_score = round(
            (len(highlighted_raw) / total_sentences) * 100, 1
        )
        plagiarism_score = min(100.0, max(0.0, plagiarism_score))
        original_percentage = round(max(0.0, 100.0 - plagiarism_score), 1)
    else:
        plagiarism_score = 0.0
        original_percentage = 100.0

    matched_sources = [
        {
            "source_name": source_name_by_id.get(doc_id, doc_id),
            "match_percentage": round(
                (matched_counts.get(doc_id, 0) / total_sentences) * 100, 1
            )
            if total_sentences > 0
            else 0.0,
        }
        for doc_id, _score in results
    ]

    highlighted_paragraphs = [
        {
            "text": item["text"],
            "source": source_name_by_id.get(item["doc_id"], item["doc_id"]),
            "match_percentage": item["match_percentage"],
        }
        for item in highlighted_raw
    ]

    # Step 6: POST result back to Django
    requests.post(
        req.result_callback_url,
        json={
            "submission_id": req.submission_id,
            "document_id": req.document_id,
            "plagiarism_score": plagiarism_score,
            "original_percentage": original_percentage,
            "matched_sources": matched_sources,
            "highlighted_paragraphs": highlighted_paragraphs,
        },
        timeout=30,
    )


@app.post("/analyze")
async def analyze(req: AnalyzeRequest, background_tasks: BackgroundTasks):
    background_tasks.add_task(run_analysis, req)
    return {"status": "processing"}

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