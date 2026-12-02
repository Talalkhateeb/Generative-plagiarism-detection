import random

SAMPLE = ("Recent advances in semantic retrieval demonstrate that dense encoders "
          "outperform lexical baselines on long academic documents.")

PARAGRAPHS = [
    "Introduction. This report studies how neural models support academic text analysis.",
    SAMPLE,
    "The methodology section describes the dataset, preprocessing and evaluation protocol.",
    "Results show consistent improvements across all benchmarks, with statistically significant gains.",
    "We discuss limitations, including domain shift and the cost of training large encoders.",
    "In conclusion, the proposed approach is practical and generalises well to new corpora.",
]


def build_mock_result(submission, document, sources):
    rng = random.Random(f"{submission.id}-{document.id}")  # deterministic per doc
    data = {"submission_id": submission.id, "document_id": document.id}

    if submission.run_plagiarism:
        matches = sorted(
            ({"source_name": s.name, "match_percentage": round(rng.uniform(2, 40), 1)}
             for s in sources),
            key=lambda m: m["match_percentage"], reverse=True)
        data.update(
            plagiarism_score=matches[0]["match_percentage"] if matches else 0.0,
            matched_sources=matches,
            # ALL paragraphs of the document; matched ones carry highlight/source/match
            highlighted_paragraphs=[
                ({"text": t, "highlight": True, "source": matches[i % len(matches)]["source_name"],
                  "match_percentage": round(rng.uniform(15, 95), 1)}
                 if matches and i in (1, 3) else {"text": t, "highlight": False})
                for i, t in enumerate(PARAGRAPHS)],
        )
    else:
        data.update(plagiarism_score=0.0, matched_sources=[], highlighted_paragraphs=[])

    if submission.run_ai:
        segs = [{"text": t, "ai_probability": round(rng.uniform(5, 99), 1),
                 "words": len(t.split())} for t in PARAGRAPHS]
        for s in segs:
            s["is_ai"] = s["ai_probability"] >= 50
        score = round(sum(s["ai_probability"] for s in segs) / len(segs), 1)
        data.update(ai_score=score, ai_result=score >= 50, ai_segments=segs)
    return data