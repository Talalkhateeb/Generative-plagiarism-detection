import threading
import torch
from sentence_transformers import CrossEncoder
from transformers import AutoTokenizer

from pipeline.cleaner import clean_text

RERANKER_NAME = "BAAI/bge-reranker-v2-m3"
QUERY_CHUNK_SIZE = 512   # tokens per query chunk for reranking
SOURCE_TRUNC = 1000      # tokens to take from source doc for reranking
RERANK_TOP_K = 150       # how many fused candidates to rerank
RERANK_BATCH_SIZE = 32   # cross-encoder batch size
BETA = 0.7               # weight for reranker score; (1 - BETA) for fusion score

# Lazy-loaded singletons guarded by locks so concurrent docs don't double-load
_tokenizer_lock = threading.Lock()
_encoder_lock = threading.Lock()
_reranker_tokenizer = None
_cross_encoder = None


def get_tokenizer():
    global _reranker_tokenizer
    if _reranker_tokenizer is None:
        with _tokenizer_lock:
            if _reranker_tokenizer is None:
                _reranker_tokenizer = AutoTokenizer.from_pretrained(RERANKER_NAME)
    return _reranker_tokenizer


def get_cross_encoder() -> CrossEncoder:
    global _cross_encoder
    if _cross_encoder is None:
        with _encoder_lock:
            if _cross_encoder is None:
                device = "cuda" if torch.cuda.is_available() else "cpu"
                _cross_encoder = CrossEncoder(
                    RERANKER_NAME, device=device, max_length=1600
                )
    return _cross_encoder


def chunk_query_for_reranking(query_text: str) -> list[str]:
    """
    Splits a query document into 512-token chunks using the reranker tokenizer.
    These shorter chunks are in-distribution for the cross-encoder.
    """
    tokenizer = get_tokenizer()
    token_ids = tokenizer.encode(query_text, add_special_tokens=False)
    chunks = []
    for i in range(0, len(token_ids), QUERY_CHUNK_SIZE):
        chunk_ids = token_ids[i : i + QUERY_CHUNK_SIZE]
        chunk_text = tokenizer.decode(chunk_ids, skip_special_tokens=True)
        if chunk_text.strip():
            chunks.append(chunk_text)
    return chunks


def truncate_source_for_reranking(source_text: str) -> str:
    """
    Takes the first SOURCE_TRUNC tokens of a source document.
    For academic papers this reliably covers the abstract + start of introduction.
    """
    tokenizer = get_tokenizer()
    token_ids = tokenizer.encode(source_text, add_special_tokens=False)
    truncated = token_ids[:SOURCE_TRUNC]
    return tokenizer.decode(truncated, skip_special_tokens=True)


def min_max_normalize(scores: dict) -> dict:
    if not scores:
        return scores
    lo, hi = min(scores.values()), max(scores.values())
    if hi == lo:
        return {k: 1.0 for k in scores}
    return {k: (v - lo) / (hi - lo) for k, v in scores.items()}


def rerank(
    fused_results: list[tuple[str, float]],
    query_text: str,
    source_texts: dict[str, str],
    top_k: int = RERANK_TOP_K,
    batch_size: int = RERANK_BATCH_SIZE,
    beta: float = BETA,
) -> list[tuple[str, float]]:
    """
    Reranks the top RERANK_TOP_K fused candidates, then blends the reranker
    score with the original fusion score using beta blending.
    Both scores are min-max normalized within the top-k window before blending.
    Tail (ranks top_k+1 onward) is kept in fusion order unchanged.
    """
    if not fused_results:
        return []

    query_text = clean_text(query_text)
    to_rerank = fused_results[:top_k]
    tail = fused_results[top_k:]

    query_chunks = chunk_query_for_reranking(query_text)
    if not query_chunks:
        return fused_results

    cross_encoder = get_cross_encoder()

    # Pre-truncate candidate sources once instead of once per query chunk
    truncated_sources = {
        doc_id: truncate_source_for_reranking(
            clean_text(source_texts.get(doc_id, ""))
        )
        for doc_id, _ in to_rerank
    }

    all_pairs = []
    pair_index = []  # tracks (chunk_idx, doc_idx) for each pair
    for c_idx, q_chunk in enumerate(query_chunks):
        for d_idx, (doc_id, _) in enumerate(to_rerank):
            all_pairs.append((q_chunk, truncated_sources[doc_id]))
            pair_index.append((c_idx, d_idx))

    all_scores = []
    for i in range(0, len(all_pairs), batch_size):
        batch_scores = cross_encoder.predict(
            all_pairs[i : i + batch_size],
            show_progress_bar=False,
        )
        all_scores.extend(
            batch_scores.tolist()
            if hasattr(batch_scores, "tolist")
            else batch_scores
        )

    # Aggregate: max reranker score over query chunks per source document
    n_docs = len(to_rerank)
    doc_max = [-float("inf")] * n_docs
    for score, (_c_idx, d_idx) in zip(all_scores, pair_index):
        if score > doc_max[d_idx]:
            doc_max[d_idx] = score

    raw_reranker = {
        doc_id: doc_max[d_idx] for d_idx, (doc_id, _) in enumerate(to_rerank)
    }
    original_scores = {doc_id: score for doc_id, score in to_rerank}

    reranker_norm = min_max_normalize(raw_reranker)
    original_norm = min_max_normalize(original_scores)

    blended = {
        doc_id: beta * reranker_norm[doc_id] + (1 - beta) * original_norm[doc_id]
        for doc_id in reranker_norm
    }

    reranked_top = sorted(blended.items(), key=lambda x: x[1], reverse=True)
    return reranked_top + tail
