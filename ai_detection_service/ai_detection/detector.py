import json
import os
import threading

import torch
from huggingface_hub import hf_hub_download, snapshot_download
from peft import PeftModel
from transformers import AutoModelForSequenceClassification, AutoTokenizer

from ai_detection.preprocess import clean_text, score_windows

BASE_MODEL = os.getenv("AI_BASE_MODEL", "Qwen/Qwen2.5-1.5B")
ADAPTER_REPO = os.getenv("AI_ADAPTER_REPO", "farah040/ai-detector")
ADAPTER_SUBFOLDER = os.getenv("AI_ADAPTER_SUBFOLDER", "final")
BATCH_SIZE = int(os.getenv("AI_BATCH_SIZE", "16"))
MAX_LENGTH = 512

_lock = threading.Lock()
_tokenizer = None
_model = None
_threshold = None
_device = None


def _get_hf_token() -> str | None:
    return os.getenv("HF_TOKEN") or None


def _load_model() -> None:
    global _tokenizer, _model, _threshold, _device
    if _model is not None:
        return

    with _lock:
        if _model is not None:
            return

        token = _get_hf_token()
        _device = "cuda" if torch.cuda.is_available() else "cpu"
        dtype = torch.float16 if _device == "cuda" else torch.float32

        # Load threshold from final_threshold.json in the HF repo (or env override)
        env_thr = os.getenv("AI_THRESHOLD")
        if env_thr is not None:
            _threshold = float(env_thr)
        else:
            thr_path = hf_hub_download(
                repo_id=ADAPTER_REPO,
                filename="final_threshold.json",
                token=token,
            )
            with open(thr_path, "r", encoding="utf-8") as f:
                _threshold = float(json.load(f)["threshold"])

        _tokenizer = AutoTokenizer.from_pretrained(BASE_MODEL, token=token)
        base = AutoModelForSequenceClassification.from_pretrained(
            BASE_MODEL,
            num_labels=2,
            torch_dtype=dtype,
            token=token,
        )
        base.config.pad_token_id = _tokenizer.pad_token_id

        adapter_root = snapshot_download(
            repo_id=ADAPTER_REPO,
            allow_patterns=[f"{ADAPTER_SUBFOLDER}/*"],
            token=token,
        )
        adapter_path = os.path.join(adapter_root, ADAPTER_SUBFOLDER)

        _model = PeftModel.from_pretrained(base, adapter_path).to(_device)
        _model.eval()


def _score_batch(texts: list[str]) -> list[float]:
    ids_all = _tokenizer(texts, truncation=True, max_length=MAX_LENGTH)["input_ids"]
    order = sorted(range(len(ids_all)), key=lambda i: len(ids_all[i]))
    probs = [0.0] * len(texts)

    with torch.no_grad():
        for start in range(0, len(order), BATCH_SIZE):
            idx = order[start : start + BATCH_SIZE]
            batch_ids = [ids_all[i] for i in idx]
            max_len = max(len(x) for x in batch_ids)

            input_ids = torch.full(
                (len(batch_ids), max_len),
                _tokenizer.pad_token_id,
                dtype=torch.long,
            )
            attention_mask = torch.zeros((len(batch_ids), max_len), dtype=torch.long)
            for row, seq in enumerate(batch_ids):
                input_ids[row, : len(seq)] = torch.tensor(seq, dtype=torch.long)
                attention_mask[row, : len(seq)] = 1

            input_ids = input_ids.to(_device)
            attention_mask = attention_mask.to(_device)

            if _device == "cuda":
                with torch.autocast("cuda", dtype=torch.float16):
                    logits = _model(
                        input_ids=input_ids, attention_mask=attention_mask
                    ).logits.float()
            else:
                logits = _model(
                    input_ids=input_ids, attention_mask=attention_mask
                ).logits.float()

            batch_probs = torch.softmax(logits, dim=-1)[:, 1].cpu().tolist()
            for orig_i, prob in zip(idx, batch_probs):
                probs[orig_i] = prob

    return probs


def analyze_text(text: str) -> dict:
    """Return {'ai_result': bool | None, 'ai_segments': [...]} matching Django callback schema."""
    _load_model()

    cleaned = clean_text(text)
    windows = score_windows(cleaned)
    if not windows:
        return {"ai_result": None, "ai_segments": []}

    probs = _score_batch(windows)
    mean_prob = sum(probs) / len(probs)

    segments = [
        {
            "text": window,
            "ai_probability": round(prob * 100, 1),  # 0-100 scale for frontend
            "is_ai": bool(prob >= _threshold),
            "words": len(window.split()),
        }
        for window, prob in zip(windows, probs)
    ]

    return {
        "ai_result": bool(mean_prob >= _threshold),
        "ai_segments": segments,
    }