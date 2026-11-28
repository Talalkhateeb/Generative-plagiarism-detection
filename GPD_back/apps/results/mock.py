import random

SAMPLE = ("Recent advances in semantic retrieval demonstrate that dense encoders "
          "outperform lexical baselines on long academic documents.")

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
            highlighted_paragraphs=[
                {"text": SAMPLE, "highlight": True, "source": m["source_name"],
                 "match_percentage": m["match_percentage"]} for m in matches[:2]],
        )
    else:
        data.update(plagiarism_score=0.0, matched_sources=[], highlighted_paragraphs=[])

    if submission.run_ai:
        segs = [{"text": SAMPLE, "ai_probability": round(rng.uniform(10, 99), 1),
                 "words": len(SAMPLE.split())} for _ in range(4)]
        for s in segs:
            s["is_ai"] = s["ai_probability"] >= 50
        data.update(ai_score=round(sum(s["ai_probability"] for s in segs) / len(segs), 1),
                    ai_segments=segs)
    return data