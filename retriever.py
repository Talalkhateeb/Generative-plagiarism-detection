"""Span-based hybrid retrieval with bm25s (Lucene), RRF (K=1), and CombSUM."""

from collections import defaultdict
import hashlib

import bm25s

from pipeline.chunker import split_sentences
from pipeline.cleaner import clean_text
from pipeline.encoder import encode_chunks
from qdrant_store import search

AGGREGATION_METHODS = ("max",)
RRF_K = 1                          # Smoothing constant selected by Team JLP
TOP_K_PER_SPAN = 1000              # Candidate depth per sentence span
SENTENCE_MATCH_THRESHOLD = 0.72    # Cosine similarity threshold for 8c / highlights

# Cached BM25s indexes keyed by workspace_id -> (signature, doc_ids, bm25_index)
_bm25_cache: dict[str, tuple[str, list[str], bm25s.BM25]] = {}


def aggregate_chunk_scores(
    chunk_results: list[tuple[str, float]],
    method: str = "max",
) -> dict[str, float]:
    """Collapses chunk-level (doc_id, score) pairs into one score per document."""
    if method not in AGGREGATION_METHODS:
        raise ValueError(
            f"Unknown aggregation method '{method}'. Choose from: {AGGREGATION_METHODS}"
        )
    scores: dict[str, list[float]] = defaultdict(list)
    for doc_id, score in chunk_results:
        scores[doc_id].append(score)
    return {doc_id: max(s) for doc_id, s in scores.items()}


def _compute_corpus_signature(doc_ids: list[str], texts: list[str]) -> str:
    hasher = hashlib.sha256()
    for doc_id, text in zip(doc_ids, texts):
        hasher.update(doc_id.encode("utf-8"))
        hasher.update(b"\0")
        hasher.update(str(len(text)).encode("utf-8"))
        hasher.update(b"\0")
        hasher.update(text[:256].encode("utf-8", errors="ignore"))
        hasher.update(b"\1")
    return hasher.hexdigest()


def build_or_get_bm25_index(
    workspace_id: str,
    clean_sources: dict[str, str],
) -> tuple[list[str], bm25s.BM25]:
    """
    Builds a Lucene-style bm25s index over full cleaned source documents once
    per workspace/corpus snapshot and caches it for reuse across all spans
    and subsequent requests.
    """
    doc_ids = sorted(clean_sources.keys())
    corpus = [clean_sources[doc_id] for doc_id in doc_ids]
    signature = _compute_corpus_signature(doc_ids, corpus)

    cached = _bm25_cache.get(workspace_id)
    if cached is not None and cached[0] == signature:
        return cached[1], cached[2]

    corpus_tokens = bm25s.tokenize(corpus, stopwords="en", show_progress=False)
    index = bm25s.BM25(method="lucene")
    index.index(corpus_tokens, show_progress=False)

    _bm25_cache[workspace_id] = (signature, doc_ids, index)
    return doc_ids, index


def clear_bm25_cache(workspace_id: str | None = None) -> None:
    """Clears cached bm25s index for a workspace (or all workspaces)."""
    if workspace_id is None:
        _bm25_cache.clear()
    else:
        _bm25_cache.pop(workspace_id, None)


def _search_bm25(
    index: bm25s.BM25,
    doc_ids: list[str],
    query_sentence: str,
    top_k: int,
) -> list[tuple[str, float]]:
    """Returns (doc_id, score) pairs sorted descending (positive scores only)."""
    if not doc_ids or not query_sentence.strip():
        return []

    query_tokens = bm25s.tokenize(
        query_sentence, stopwords="en", show_progress=False
    )
    # If every token in a very short sentence was removed as a stopword, skip BM25
    if len(query_tokens.ids) == 0 or len(query_tokens.ids[0]) == 0:
        return []

    k = min(top_k, len(doc_ids))
    results, scores = index.retrieve(query_tokens, k=k, show_progress=False)

    ranked: list[tuple[str, float]] = []
    for doc_idx, score in zip(results[0], scores[0]):
        score_f = float(score)
        if score_f > 0.0:
            ranked.append((doc_ids[int(doc_idx)], score_f))
    return ranked


def rrf_fuse_rankings(
    sparse_ranked: list[tuple[str, float]],
    dense_ranked: list[tuple[str, float]],
    rrf_k: int = RRF_K,
) -> dict[str, float]:
    """
    Reciprocal Rank Fusion (Team JLP §4.3.2):
        R_fused(d | z) = 1 / (K + rank_sparse(d | z)) + 1 / (K + rank_dense(d | z))
    Uses 1-based rank positions; documents missing from a list contribute 0.
    """
    fused: dict[str, float] = defaultdict(float)

    for rank, (doc_id, _score) in enumerate(sparse_ranked, start=1):
        fused[doc_id] += 1.0 / (rrf_k + rank)

    for rank, (doc_id, _score) in enumerate(dense_ranked, start=1):
        fused[doc_id] += 1.0 / (rrf_k + rank)

    return dict(fused)


def retrieve_with_spans(
    workspace_id: str,
    query_text: str,
    source_texts: dict[str, str] | None = None,
    top_k: int | None = None,
    top_k_per_span: int = TOP_K_PER_SPAN,
    rrf_k: int = RRF_K,
    sentence_match_threshold: float = SENTENCE_MATCH_THRESHOLD,
) -> dict:
    """
    Full Team JLP span-based hybrid retrieval pipeline (span size = 1):
    1. Clean query document and split into individual sentences.
    2. Batch-encode all sentences once with gte-base-en-v1.5.
    3. Build/reuse bm25s (Lucene) index over full cleaned source documents.
    4. For each sentence span:
       - Dense search over Qdrant chunks + max-pool to doc level.
       - BM25 search over full source documents.
       - Fuse sparse & dense rankings with RRF (K = 1).
       - Record best dense match for 8c percentages & highlighted_paragraphs.
    5. Aggregate span-level RRF scores with CombSUM (raw scores).

    Returns dict with:
        - "results": list[(doc_id, combsum_score)] sorted descending
        - "total_sentences": int
        - "matched_counts": dict[doc_id, int]
        - "highlighted_sentences": list[{"text", "doc_id", "match_percentage"}]
    """
    cleaned_query = clean_text(query_text)
    sentences = split_sentences(cleaned_query)

    if not sentences:
        return {
            "results": [],
            "total_sentences": 0,
            "matched_counts": {},
            "highlighted_sentences": [],
        }

    # Batch-encode every sentence span in one call
    encoded_spans = encode_chunks(
        [(f"span_{i}", sent) for i, sent in enumerate(sentences)]
    )

    bm25_doc_ids: list[str] = []
    bm25_index: bm25s.BM25 | None = None
    if source_texts:
        clean_sources = {k: clean_text(v) for k, v in source_texts.items()}
        bm25_doc_ids, bm25_index = build_or_get_bm25_index(
            workspace_id, clean_sources
        )

    combsum_scores: dict[str, float] = defaultdict(float)
    matched_counts: dict[str, int] = defaultdict(int)
    highlighted_sentences: list[dict] = []

    for sent, (_span_id, _sent_text, sent_embedding) in zip(
        sentences, encoded_spans
    ):
        chunk_results = search(
            workspace_id, sent_embedding, top_k=top_k_per_span
        )
        dense_doc_scores = aggregate_chunk_scores(chunk_results, method="max")
        dense_ranked = sorted(
            dense_doc_scores.items(), key=lambda x: x[1], reverse=True
        )[:top_k_per_span]

        sparse_ranked: list[tuple[str, float]] = []
        if bm25_index is not None:
            sparse_ranked = _search_bm25(
                bm25_index, bm25_doc_ids, sent, top_k=top_k_per_span
            )

        # Per-span RRF (K = 1) summed via raw CombSUM (option 6a)
        span_fused = rrf_fuse_rankings(
            sparse_ranked, dense_ranked, rrf_k=rrf_k
        )
        for doc_id, score in span_fused.items():
            combsum_scores[doc_id] += score

        # Track matched sentences for 8c percentages & highlighted_paragraphs (#9)
        if dense_ranked:
            best_doc_id, best_sim = dense_ranked[0]
            if best_sim >= sentence_match_threshold:
                matched_counts[best_doc_id] += 1
                highlighted_sentences.append(
                    {
                        "text": sent,
                        "doc_id": best_doc_id,
                        "match_percentage": round(
                            max(0.0, min(1.0, best_sim)) * 100, 1
                        ),
                    }
                )

    ranked = sorted(combsum_scores.items(), key=lambda x: x[1], reverse=True)
    if top_k is not None:
        ranked = ranked[:top_k]

    return {
        "results": ranked,
        "total_sentences": len(sentences),
        "matched_counts": dict(matched_counts),
        "highlighted_sentences": highlighted_sentences,
    }


def retrieve(
    workspace_id: str,
    query_text: str,
    top_k: int | None = None,
    source_texts: dict[str, str] | None = None,
) -> list[tuple[str, float]]:
    """Backward-compatible wrapper returning sorted (doc_id, combsum_score) pairs."""
    return retrieve_with_spans(
        workspace_id=workspace_id,
        query_text=query_text,
        source_texts=source_texts,
        top_k=top_k,
    )["results"]
