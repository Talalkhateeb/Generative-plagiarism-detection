"""Structure-aware chunking and sentence splitting."""

import re

from pipeline.cleaner import clean_text

# Structure-aware chunking targets (words)
MIN_WORDS = 220
MAX_WORDS = 320
FALLBACK_WINDOW = 280
FALLBACK_OVERLAP = 40

# Common academic section titles (case-insensitive)
_SECTION_TITLES = (
    r"abstract|introduction|background|related work|literature review|"
    r"method|methods|methodology|approach|proposed method|system overview|"
    r"data|dataset|datasets|corpus|experimental setup|experiments|"
    r"evaluation|results|findings|analysis|discussion|limitations|"
    r"conclusion|conclusions|future work|acknowledgments|acknowledgements|"
    r"references|bibliography|appendix"
)

_ROMAN_HEADING_RE = re.compile(
    r"^(?:[IVXLC]+(?:\.[0-9]+)?)\.\s+[A-Z][^\n]{1,80}$"
)
_DECIMAL_HEADING_RE = re.compile(
    r"^(?:\d+(?:\.\d+)*\.?)\s+[A-Z][^\n]{1,80}$"
)
_SECTION_TITLE_RE = re.compile(
    rf"^(?:{_SECTION_TITLES})\s*:?$",
    flags=re.IGNORECASE,
)

# Abbreviations that should not trigger a sentence split
_ABBREVIATIONS = {
    "e.g.",
    "i.e.",
    "et al.",
    "al.",
    "fig.",
    "eq.",
    "sec.",
    "ref.",
    "dr.",
    "prof.",
    "mr.",
    "mrs.",
    "ms.",
    "vs.",
    "etc.",
    "no.",
    "vol.",
    "pp.",
    "cf.",
    "approx.",
}

_SENTENCE_SPLIT_RE = re.compile(r"(?<=[.!?])\s+(?=[A-Z0-9\"'(\[])")


def _word_count(text: str) -> int:
    return len(text.split())


def _is_title_case_heading(line: str) -> bool:
    """Short title-case line without terminal sentence punctuation."""
    if line.endswith((".", "!", "?", ";", ",")):
        return False
    words = line.split()
    if not (1 <= len(words) <= 10):
        return False
    # Ignore lines that look like pure math/numbers/URLs
    alpha_words = [w for w in words if any(c.isalpha() for c in w)]
    if not alpha_words:
        return False
    small_words = {"a", "an", "the", "of", "in", "on", "for", "and", "or", "to", "with", "via", "by", "at"}
    cap_count = sum(
        1
        for i, w in enumerate(alpha_words)
        if w[0].isupper() or (i > 0 and w.lower() in small_words)
    )
    return cap_count == len(alpha_words)


def is_heading(line: str) -> bool:
    """Detects heading boundaries via regex matching Team JLP §4.2.1."""
    stripped = line.strip()
    if not stripped or len(stripped) > 100:
        return False
    if _SECTION_TITLE_RE.match(stripped):
        return True
    if _ROMAN_HEADING_RE.match(stripped):
        return True
    if _DECIMAL_HEADING_RE.match(stripped):
        return True
    return _is_title_case_heading(stripped)


def split_sentences(text: str) -> list[str]:
    """
    Splits text into individual sentences (span size = 1).
    Protects common academic abbreviations and filters empty fragments.
    """
    if not text or not text.strip():
        return []

    # Normalize internal newlines inside prose paragraphs into spaces
    normalized = re.sub(r"\s+", " ", text).strip()
    raw_parts = _SENTENCE_SPLIT_RE.split(normalized)

    sentences: list[str] = []
    for part in raw_parts:
        candidate = part.strip()
        if not candidate:
            continue
        if sentences:
            prev_last = sentences[-1].split()[-1].lower()
            if prev_last in _ABBREVIATIONS or sentences[-1].lower().endswith("et al."):
                sentences[-1] = f"{sentences[-1]} {candidate}"
                continue
        sentences.append(candidate)

    return sentences


def _split_into_blocks(text: str) -> list[tuple[bool, str]]:
    """
    Splits text into (is_heading, block_text) tuples using blank lines,
    while also isolating standalone heading lines inside PDF text.
    """
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    raw_paragraphs = re.split(r"\n\s*\n+", text)

    blocks: list[tuple[bool, str]] = []
    for para in raw_paragraphs:
        para = para.strip()
        if not para:
            continue
        lines = [ln.strip() for ln in para.splitlines() if ln.strip()]
        if not lines:
            continue

        # Peel off heading lines embedded with single newlines (common in PDFs)
        buffer: list[str] = []
        for ln in lines:
            if is_heading(ln):
                if buffer:
                    blocks.append((False, " ".join(buffer)))
                    buffer = []
                blocks.append((True, ln))
            else:
                buffer.append(ln)
        if buffer:
            blocks.append((False, " ".join(buffer)))

    return blocks


def _sliding_window_words(text: str) -> list[str]:
    """Fallback overlapping word window (280 words, 40-word overlap)."""
    words = text.split()
    if len(words) <= MAX_WORDS:
        return [text] if text.strip() else []

    step = FALLBACK_WINDOW - FALLBACK_OVERLAP
    chunks: list[str] = []
    for i in range(0, len(words) - FALLBACK_WINDOW + 1, step):
        chunk = " ".join(words[i : i + FALLBACK_WINDOW]).strip()
        if chunk:
            chunks.append(chunk)

    tail = " ".join(words[-FALLBACK_WINDOW:]).strip()
    if tail and (not chunks or tail != chunks[-1]):
        chunks.append(tail)

    return chunks


def _split_oversized_block(block_text: str) -> list[str]:
    """
    Splits a block exceeding MAX_WORDS at sentence boundaries first,
    then falls back to a 280-word sliding window with 40-word overlap
    if a single sentence is still longer than MAX_WORDS.
    """
    sentences = split_sentences(block_text)
    if not sentences:
        return _sliding_window_words(block_text)

    chunks: list[str] = []
    current: list[str] = []
    current_words = 0

    for sent in sentences:
        sent_words = _word_count(sent)
        if sent_words > MAX_WORDS:
            if current:
                chunks.append(" ".join(current))
                current = []
                current_words = 0
            chunks.extend(_sliding_window_words(sent))
            continue

        if current and current_words + sent_words > MAX_WORDS:
            chunks.append(" ".join(current))
            current = [sent]
            current_words = sent_words
        else:
            current.append(sent)
            current_words += sent_words

    if current:
        chunks.append(" ".join(current))

    return chunks


def chunk_document(doc_id: str, text: str) -> list[tuple[str, str]]:
    """
    Cleans text with clean_text(), then applies Team JLP's structure-aware
    chunking (target 220-320 words, respecting headings and paragraphs).

    Returns list of (doc_id, chunk_text) tuples.
    """
    cleaned = clean_text(text)
    if not cleaned:
        return []

    blocks = _split_into_blocks(cleaned)
    if not blocks:
        return [(doc_id, cleaned)]

    chunks: list[tuple[str, str]] = []
    current_parts: list[str] = []
    current_words = 0

    def flush() -> None:
        nonlocal current_parts, current_words
        if current_parts:
            merged = "\n".join(current_parts).strip()
            if merged:
                chunks.append((doc_id, merged))
            current_parts = []
            current_words = 0

    for block_is_heading, block_text in blocks:
        block_words = _word_count(block_text)

        # New heading marks a section boundary: flush previous section if non-empty
        if block_is_heading:
            flush()
            current_parts = [block_text]
            current_words = block_words
            continue

        # Block alone exceeds MAX_WORDS -> flush current and split on sentences/window
        if block_words > MAX_WORDS:
            if current_parts and current_words >= MIN_WORDS:
                flush()
            # Preserve a dangling heading prefix with the first split chunk if present
            heading_prefix = ""
            if len(current_parts) == 1 and is_heading(current_parts[0]):
                heading_prefix = current_parts[0]
                current_parts = []
                current_words = 0
            else:
                flush()

            sub_chunks = _split_oversized_block(block_text)
            for idx, sub in enumerate(sub_chunks):
                if idx == 0 and heading_prefix:
                    chunks.append((doc_id, f"{heading_prefix}\n{sub}"))
                else:
                    chunks.append((doc_id, sub))
            continue

        # Merging stays within MAX_WORDS
        if current_words + block_words <= MAX_WORDS:
            current_parts.append(block_text)
            current_words += block_words
        else:
            flush()
            current_parts = [block_text]
            current_words = block_words

    flush()
    return chunks if chunks else [(doc_id, cleaned)]
