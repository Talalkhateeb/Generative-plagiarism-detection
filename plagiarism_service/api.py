import logging
import os
import shutil
import tempfile
import threading
import time
import traceback
from pathlib import Path

import requests
from fastapi import BackgroundTasks, FastAPI
from pydantic import BaseModel

from pipeline.chunker import split_sentences
from pipeline.cleaner import clean_text
from pipeline.encoder import encode_chunks
from pipeline.extractor import extract_text_from_bytes
from pipeline.reranker import rerank
from qdrant_store import delete_collection, is_document_indexed, list_collections, upsert_chunks
from retriever import clear_bm25_cache, retrieve_with_spans

logger = logging.getLogger(__name__)
app = FastAPI()

SOURCE_CACHE_DIR = Path(tempfile.gettempdir()) / "gpdetect_source_cache"
SUBMISSION_CACHE_TTL_SECONDS = int(os.getenv("SUBMISSION_CACHE_TTL_SECONDS", "7200"))
_SWEEP_INTERVAL_SECONDS = 600
_cache_lock = threading.Lock()
_last_sweep_at = 0.0
_submission_seen: dict[str, float] = {}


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


def _read_cached_source(workspace_id: str, doc_id: str) -> str | None:
    path = SOURCE_CACHE_DIR / workspace_id / f"{doc_id}.txt"
    try:
        if path.exists():
            return path.read_text(encoding="utf-8")
    except OSError:
        return None
    return None


def _write_cached_source(workspace_id: str, doc_id: str, text: str) -> None:
    ws_dir = SOURCE_CACHE_DIR / workspace_id
    try:
        ws_dir.mkdir(parents=True, exist_ok=True)
        target = ws_dir / f"{doc_id}.txt"
        tmp = ws_dir / f"{doc_id}.{os.getpid()}.{threading.get_ident()}.tmp"
        tmp.write_text(text, encoding="utf-8")
        os.replace(tmp, target)
    except OSError as exc:
        logger.warning(f"Failed caching source {workspace_id}/{doc_id}: {exc}")


def _cleanup_workspace(workspace_id: str) -> None:
    try:
        delete_collection(workspace_id)
    except Exception as exc:
        logger.warning(f"Failed deleting Qdrant collection {workspace_id}: {exc}")
    clear_bm25_cache(workspace_id)
    shutil.rmtree(SOURCE_CACHE_DIR / workspace_id, ignore_errors=True)
    with _cache_lock:
        _submission_seen.pop(workspace_id, None)


def _maybe_sweep_expired() -> None:
    global _last_sweep_at
    now = time.time()
    with _cache_lock:
        if now - _last_sweep_at < _SWEEP_INTERVAL_SECONDS:
            return
        _last_sweep_at = now
        expired = [
            ws_id for ws_id, ts in _submission_seen.items()
            if now - ts > SUBMISSION_CACHE_TTL_SECONDS
        ]
    # Also pick up orphaned cache dirs from before a restart
    if SOURCE_CACHE_DIR.exists():
        for entry in SOURCE_CACHE_DIR.iterdir():
            if entry.is_dir() and entry.name.startswith("submission_"):
                try:
                    if now - entry.stat().st_mtime > SUBMISSION_CACHE_TTL_SECONDS:
                        if entry.name not in expired:
                            expired.append(entry.name)
                except OSError:
                    pass
    for ws_id in expired:
        _cleanup_workspace(ws_id)
    # Track any orphaned Qdrant submission collections not yet in memory
    try:
        for col in list_collections():
            if col.startswith("submission_"):
                with _cache_lock:
                    _submission_seen.setdefault(col, now)
    except Exception:
        pass

@app.get("/health")
async def health():
    return {"status": "ok"}

# Matches the frontend slider default (used only for the initial DB summary;
# the workspace UI recalculates scores and sources live from all sentences).
INITIAL_THRESHOLD = float(os.getenv("INITIAL_THRESHOLD", "50.0"))


class SourceItem(BaseModel):
    source_id: int
    source_name: str
    source_url: str


class AnalyzeRequest(BaseModel):
    pipeline: str = "plagiarism"
    submission_id: int
    document_id: int
    document_name: str
    document_url: str
    sources: list[SourceItem]
    result_callback_url: str


def run_analysis(req: AnalyzeRequest) -> None:
    try:
        workspace_id = f"submission_{req.submission_id}"
        with _cache_lock:
            _submission_seen[workspace_id] = time.time()
        _maybe_sweep_expired()
        source_name_by_id = {str(s.source_id): s.source_name for s in req.sources}

        # Step 1: download and extract suspicious document
        doc_resp = requests.get(req.document_url, timeout=30)
        doc_resp.raise_for_status()
        doc_text = extract_text_from_bytes(doc_resp.content, req.document_name)

        # Step 2: reuse temp-cached source text if already indexed; otherwise download & index
        source_texts: dict[str, str] = {}
        for src in req.sources:
            doc_id = str(src.source_id)
            indexed = is_document_indexed(workspace_id, doc_id)
            cached_text = _read_cached_source(workspace_id, doc_id) if indexed else None
            if cached_text is not None:
                source_texts[doc_id] = cached_text
                continue
            src_resp = requests.get(src.source_url, timeout=30)
            src_resp.raise_for_status()
            src_text = extract_text_from_bytes(src_resp.content, src.source_name)
            source_texts[doc_id] = src_text
            _write_cached_source(workspace_id, doc_id, src_text)
            if indexed:
                continue
            cleaned_src = clean_text(src_text)
            chunks = [(doc_id, sent) for sent in split_sentences(cleaned_src)]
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
        highlighted_raw = retrieval["highlighted_sentences"]

        # Step 4: cross-encoder reranker for final candidate ordering
        if results and os.getenv("USE_RERANKER", "1") == "1":
            results = rerank(results, doc_text, source_texts)

        # Step 5: initial DB summary at INITIAL_THRESHOLD + return all sentences for live slider
        summary_counts: dict[str, int] = {}
        for item in highlighted_raw:
            if item["match_percentage"] >= INITIAL_THRESHOLD:
                doc_id = item["doc_id"]
                summary_counts[doc_id] = summary_counts.get(doc_id, 0) + 1

        if total_sentences > 0:
            plagiarism_score = round(
                (sum(summary_counts.values()) / total_sentences) * 100, 1
            )
            plagiarism_score = min(100.0, max(0.0, plagiarism_score))
            original_percentage = round(max(0.0, 100.0 - plagiarism_score), 1)
        else:
            plagiarism_score = 0.0
            original_percentage = 100.0

        matched_sources = [
            {
                "source_id": int(doc_id),
                "source_name": source_name_by_id.get(doc_id, doc_id),
                "match_percentage": round(
                    (summary_counts.get(doc_id, 0) / total_sentences) * 100, 1
                )
                if total_sentences > 0
                else 0.0,
            }
            for doc_id, _score in results
        ]
        highlighted_paragraphs = [
            {
                "text": item["text"],
                "highlight": True,
                "source": source_name_by_id.get(item["doc_id"], item["doc_id"]),
                "match_percentage": item["match_percentage"],
            }
            for item in highlighted_raw
        ]

        # Step 6: POST result back to Django (with retries + status check)
        _post_callback(
            req.result_callback_url,
            {
                "pipeline": "plagiarism",
                "submission_id": req.submission_id,
                "document_id": req.document_id,
                "plagiarism_score": plagiarism_score,
                "original_percentage": original_percentage,
                "matched_sources": matched_sources,
                "highlighted_paragraphs": highlighted_paragraphs,
            },
        )
    except Exception as exc:
        traceback.print_exc()
        _post_callback(
            req.result_callback_url,
            {
                "pipeline": "plagiarism",
                "submission_id": req.submission_id,
                "document_id": req.document_id,
                "error": str(exc),
            },
        )


@app.post("/analyze")
async def analyze(req: AnalyzeRequest, background_tasks: BackgroundTasks):
    background_tasks.add_task(run_analysis, req)
    return {"status": "processing"}


@app.delete("/submissions/{submission_id}")
async def cleanup_submission(submission_id: int):
    _cleanup_workspace(f"submission_{submission_id}")
    return {"status": "cleaned", "submission_id": submission_id}
