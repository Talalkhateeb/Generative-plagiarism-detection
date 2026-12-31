import math
import re

SPLIT = re.compile(r"(?<=[.!?])\s+(?![a-z])")
MIN_W, MAX_W = 60, 250

QMAP = str.maketrans({
    "\u2018": "'",
    "\u2019": "'",
    "\u201c": '"',
    "\u201d": '"',
    "\u2013": "-",
    "\u2014": "-",
})
WS = re.compile(r"\s+")
PRE = re.compile(
    r'^(?:Sure|Certainly|Of course|Here is|Here\'s|Here are)\b(?:"[^"]*"|[^":]){0,300}:\s*',
    re.I,
)
LAB = re.compile(r"^(?:Title|Abstract)\s*:\s*", re.I)


def clean_text(text: str, min_words: int = 10) -> str:
    """Normalize quotes/dashes and strip common LLM preambles and Title/Abstract labels."""
    s = WS.sub(" ", str(text).translate(QMAP)).strip()
    out = LAB.sub("", PRE.sub("", s)).strip()
    return out if len(out.split()) >= min_words else s


def sentences(text: str) -> list[list[str]]:
    out = []
    for s in SPLIT.split(text):
        w = s.split()
        for i in range(0, len(w), MAX_W):
            out.append(w[i : i + MAX_W])
    return out


def take(sents: list[list[str]], i: int, target: float) -> tuple[list[str], int]:
    win, n = [], 0
    while i < len(sents):
        k = len(sents[i])
        if win and abs(n + k - target) >= abs(n - target):
            break
        win += sents[i]
        n += k
        i += 1
    return win, i


def score_windows(text: str) -> list[str]:
    """Split text into consecutive sentence windows of roughly 60–250 words."""
    if not text or not text.strip():
        return []
    sents = sentences(text)
    total_words = sum(len(s) for s in sents)
    if total_words == 0:
        return []
    n = math.ceil(total_words / MAX_W)
    if n <= 1:
        return [text]

    wins, i = [], 0
    for j in range(n):
        if i >= len(sents):
            break
        if j == n - 1:
            win = [w for s in sents[i:] for w in s]
            i = len(sents)
        else:
            win, i = take(sents, i, total_words / n)
        wins.append(win)

    if len(wins) > 1 and len(wins[-1]) < MIN_W:
        last = wins.pop()
        wins[-1] += last

    return [" ".join(w) for w in wins]