"""Text cleaning transformations applied symmetrically to corpus and queries."""

import re


def clean_text(text: str) -> str:
    """
    Transformations applied:
    - Display math ($$...$$) fully removed — token-heavy, no retrieval value.
    - Inline math ($...$) replaced with <equation> — preserves sentence structure
      while avoiding LaTeX noise.
    - Footnotes (\\footnote{...}) fully removed — meta-commentary, not retrieval signal.
    """
    text = re.sub(r"\$\$.*?\$\$", " ", text, flags=re.DOTALL)
    text = re.sub(r"\$[^\$\n]{1,300}\$", " <equation> ", text)
    text = re.sub(r"\\footnote\{[^{}]*(?:\{[^{}]*\}[^{}]*)?\}", " ", text)
    text = re.sub(r"[ \t]{2,}", " ", text)
    text = re.sub(r"\n{3,}", "\n\n", text)
    return text.strip()
