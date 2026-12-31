"""Dense bi-encoder using Alibaba-NLP/gte-base-en-v1.5 (768-dim)."""

import threading
import torch
from sentence_transformers import SentenceTransformer

MODEL_NAME = "Alibaba-NLP/gte-base-en-v1.5"
VECTOR_DIM = 768
BATCH_SIZE = 16

_model_lock = threading.Lock()
_model = None


def get_model() -> SentenceTransformer:
    global _model
    if _model is None:
        with _model_lock:
            if _model is None:
                device = "cuda" if torch.cuda.is_available() else "cpu"
                _model = SentenceTransformer(
                    MODEL_NAME,
                    device=device,
                    trust_remote_code=True,
                )
    return _model

def encode_chunks(
    chunks: list[tuple[str, str]],
) -> list[tuple[str, str, list[float]]]:
    """
    Takes (doc_id, chunk_text) tuples.
    Returns (doc_id, chunk_text, embedding) tuples with L2-normalized embeddings.
    """
    if not chunks:
        return []

    model = get_model()
    doc_ids = [doc_id for doc_id, _ in chunks]
    texts = [chunk_text for _, chunk_text in chunks]

    embeddings = model.encode(
        texts,
        normalize_embeddings=True,
        show_progress_bar=False,
        batch_size=BATCH_SIZE,
        convert_to_numpy=True,
    )
    return [
        (doc_ids[i], texts[i], embeddings[i].tolist())
        for i in range(len(chunks))
    ]
