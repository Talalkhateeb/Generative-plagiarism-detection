# Guide for AI Model Partner

Django dispatches to **two separate endpoints** depending on what the user enabled on the submission:

- `AI_MODEL_URL` → **`POST /analyze`** (plagiarism detection)
- `AI_DETECT_URL` → **`POST /detect-ai`** (AI-generated text detection)

Both endpoints POST their result back to `result_callback_url` (`http://localhost:8000/api/results/callback/`).

---

## 1. Plagiarism Endpoint — `POST /analyze`

### What you receive from Django (JSON)

```json
{
  "pipeline": "plagiarism",
  "submission_id": 5,
  "document_id": 1,
  "document_name": "thesis.pdf",
  "document_url": "http://127.0.0.1:9000/veritas/documents/1/uuid.pdf?token=...",
  "sources": [
    {
      "source_id": 1,
      "source_name": "paper1.pdf",
      "source_url": "http://127.0.0.1:9000/veritas/sources/1/uuid.pdf?token=..."
    }
  ],
  "result_callback_url": "http://localhost:8000/api/results/callback/"
}
```

### What you POST back (to `result_callback_url`)

```json
{
  "pipeline": "plagiarism",
  "submission_id": 5,
  "document_id": 1,
  "plagiarism_score": 23.5,
  "original_percentage": 76.5,
  "matched_sources": [
    { "source_name": "paper1.pdf", "match_percentage": 15.0 },
    { "source_name": "paper2.pdf", "match_percentage": 8.5 }
  ],
  "highlighted_paragraphs": [
    {
      "text": "The fundamental principles of quantum mechanics...",
      "highlight": true,
      "source": "paper1.pdf",
      "match_percentage": 15.0
    }
  ]
}
```

---

## 2. AI Detection Endpoint — `POST /detect-ai`

### What you receive from Django (JSON)

```json
{
  "pipeline": "ai",
  "submission_id": 5,
  "document_id": 1,
  "document_name": "thesis.pdf",
  "document_url": "http://127.0.0.1:9000/veritas/documents/1/uuid.pdf?token=...",
  "result_callback_url": "http://localhost:8000/api/results/callback/"
}
```

### What you POST back (to `result_callback_url`)

```json
{
  "pipeline": "ai",
  "submission_id": 5,
  "document_id": 1,
  "ai_result": true,
  "ai_segments": [
    {
      "text": "The fundamental principles of quantum mechanics...",
      "ai_probability": 78.4,
      "is_ai": true,
      "words": 12
    }
  ]
}
```

---

## Error Reporting (either endpoint)

```json
{
  "pipeline": "plagiarism",
  "submission_id": 5,
  "document_id": 1,
  "error": "Reason the analysis failed"
}
```

---

## FastAPI Endpoint Template

```python
from fastapi import FastAPI
from pydantic import BaseModel
import requests

app = FastAPI()


class PlagiarismRequest(BaseModel):
    pipeline: str = "plagiarism"
    submission_id: int
    document_id: int
    document_name: str
    document_url: str
    sources: list
    result_callback_url: str


class AIDetectRequest(BaseModel):
    pipeline: str = "ai"
    submission_id: int
    document_id: int
    document_name: str
    document_url: str
    result_callback_url: str


@app.post("/analyze")
async def analyze(req: PlagiarismRequest):
    doc_bytes = requests.get(req.document_url).content
    sources = [
        {"name": src["source_name"], "bytes": requests.get(src["source_url"]).content}
        for src in req.sources
    ]

    result = plagiarism_model.analyze(doc_bytes, sources)

    requests.post(req.result_callback_url, json={
        "pipeline": "plagiarism",
        "submission_id": req.submission_id,
        "document_id": req.document_id,
        "plagiarism_score": result["score"],
        "original_percentage": 100 - result["score"],
        "matched_sources": result["matched_sources"],
        "highlighted_paragraphs": result["paragraphs"],
    })
    return {"status": "processing"}


@app.post("/detect-ai")
async def detect_ai(req: AIDetectRequest):
    doc_bytes = requests.get(req.document_url).content

    result = ai_detector.analyze(doc_bytes)

    requests.post(req.result_callback_url, json={
        "pipeline": "ai",
        "submission_id": req.submission_id,
        "document_id": req.document_id,
        "ai_result": result["ai_result"],              # bool or None
        "ai_segments": result.get("ai_segments", []),  # list of {text, ai_probability, is_ai, words}
    })
    return {"status": "processing"}
```

_(Note: `source_name` in `matched_sources` must match the uploaded filename exactly. Presigned URLs expire after 2 hours.)_
