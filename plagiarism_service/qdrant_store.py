"""Qdrant vector store client configured for Alibaba-NLP/gte-base-en-v1.5 (768-dim)."""

import os
import uuid
import threading

from qdrant_client import QdrantClient
from qdrant_client.models import (
    Distance,
    FieldCondition,
    Filter,
    MatchValue,
    PointStruct,
    VectorParams,
)

QDRANT_URL = os.getenv("QDRANT_URL", "http://localhost:6333")
QDRANT_API_KEY = os.getenv("QDRANT_API_KEY", None)
VECTOR_DIM = 768  # Matches Alibaba-NLP/gte-base-en-v1.5 output dimension

_client = None
_collection_lock = threading.Lock()

def get_client() -> QdrantClient:
    global _client
    if _client is None:
        _client = QdrantClient(url=QDRANT_URL, api_key=QDRANT_API_KEY, timeout=60)
    return _client


def ensure_collection(workspace_id: str) -> None:
    client = get_client()
    with _collection_lock:
        collections = [c.name for c in client.get_collections().collections]
        if workspace_id not in collections:
            client.create_collection(
                collection_name=workspace_id,
                vectors_config=VectorParams(
                    size=VECTOR_DIM,
                    distance=Distance.COSINE,
                ),
            )


def upsert_chunks(
    workspace_id: str,
    encoded_chunks: list[tuple[str, str, list[float]]],
) -> None:
    """Stores (doc_id, chunk_text, embedding) points in Qdrant."""
    if not encoded_chunks:
        return
    client = get_client()
    ensure_collection(workspace_id)
    points = [
        PointStruct(
            id=str(uuid.uuid4()),
            vector=embedding,
            payload={
                "doc_id": doc_id,
                "chunk_text": chunk_text,
            },
        )
        for doc_id, chunk_text, embedding in encoded_chunks
    ]
    client.upsert(collection_name=workspace_id, points=points)


def search(
    workspace_id: str,
    query_embedding: list[float],
    top_k: int = 1000,
) -> list[tuple[str, float]]:
    """
    Finds the top_k most similar chunks in the workspace and returns
    (doc_id, score) pairs. Document-level aggregation happens in retriever.py.
    """
    client = get_client()
    results = client.query_points(
        collection_name=workspace_id,
        query=query_embedding,
        limit=top_k,
        with_payload=True,
    ).points
    return [(hit.payload["doc_id"], hit.score) for hit in results]


def is_document_indexed(workspace_id: str, doc_id: str) -> bool:
    """Returns True if this document already has chunks stored in Qdrant."""
    client = get_client()
    collections = [c.name for c in client.get_collections().collections]
    if workspace_id not in collections:
        return False
    results, _ = client.scroll(
        collection_name=workspace_id,
        scroll_filter=Filter(
            must=[
                FieldCondition(
                    key="doc_id",
                    match=MatchValue(value=doc_id),
                )
            ]
        ),
        limit=1,
    )
    return len(results) > 0


def delete_document(workspace_id: str, doc_id: str) -> None:
    """Deletes all chunks belonging to a specific document."""
    client = get_client()
    client.delete(
        collection_name=workspace_id,
        points_selector=Filter(
            must=[
                FieldCondition(
                    key="doc_id",
                    match=MatchValue(value=doc_id),
                )
            ]
        ),
    )


def delete_collection(workspace_id: str) -> None:
    """Deletes an entire workspace/submission collection if it exists."""
    client = get_client()
    with _collection_lock:
        collections = [c.name for c in client.get_collections().collections]
        if workspace_id in collections:
            client.delete_collection(collection_name=workspace_id)


def list_collections() -> list[str]:
    """Returns all existing Qdrant collection names."""
    client = get_client()
    return [c.name for c in client.get_collections().collections]
