from collections import Counter, defaultdict
from math import log1p
from pathlib import Path
from threading import Lock
import re

from fastembed import TextEmbedding
import numpy as np

MIN_SEMANTIC_SCORE = 0.36
MIN_KEYWORD_SCORE = 1.0
SHORTLIST_SIZE = 5
PASSAGE_LIMIT = 3
RRF_K = 60
BM25_K1 = 1.2
BM25_B = 0.75

STOP_WORDS = frozenset("""
    a about after all am an and any are as at be been before but by can could did do
    does doing for from get have how i if in into is it its me more my no not of on
    or our s so some t than that the their them then there these they this those to
    up us was we were what when where which who why will with would you your
    anything back item items kind many order orders policy policies please send something thanks thank
""".split())


def terms(text):
    return [term for term in re.findall(r"\d+(?:\.\d+)?|[a-z]{2,}", text.lower()) if term not in STOP_WORDS]


def bm25_postings(passages):
    counts = [Counter(terms(passage)) for passage in passages]
    lengths = [sum(words.values()) for words in counts]
    average_length = sum(lengths) / len(lengths) or 1
    document_frequency = Counter(term for words in counts for term in words)
    idf = {
        term: log1p((len(counts) - frequency + 0.5) / (frequency + 0.5))
        for term, frequency in document_frequency.items()
    }
    postings = defaultdict(list)
    for index, words in enumerate(counts):
        length_factor = BM25_K1 * (1 - BM25_B + BM25_B * lengths[index] / average_length)
        for term, frequency in words.items():
            weight = idf[term] * frequency * (BM25_K1 + 1) / (frequency + length_factor)
            postings[term].append((index, weight))
    return postings


class PolicyIndex:
    def __init__(self, directory):
        self.sections = []
        for file in sorted(Path(directory).glob("*.md")):
            title, *body = file.read_text(encoding="utf-8").strip().splitlines()
            for heading, text in re.findall(r"^## ([^\n]+)\n(.*?)(?=^## |\Z)", "\n".join(body), re.M | re.S):
                self.sections.append({
                    "source": file.name,
                    "heading": heading,
                    "text": text.strip(),
                    "title": title.removeprefix("# "),
                })
        if not self.sections:
            raise ValueError("No policy sections found")

        # One embedding session shared by every call, so serialize access to it.
        self.lock = Lock()
        self.model = TextEmbedding(model_name="sentence-transformers/all-MiniLM-L6-v2", threads=2)
        passages = [f"{row['title']} - {row['heading']}: {row['text']}" for row in self.sections]
        self.embeddings = np.stack(list(self.model.embed(passages)))
        self.postings = bm25_postings(passages)

        # MIN_SEMANTIC_SCORE reads a dot product as a cosine similarity, which only
        # holds for unit-length vectors. Fail loudly here rather than silently
        # mis-thresholding every search if the model ever stops normalizing.
        norms = np.linalg.norm(self.embeddings, axis=1)
        if not np.allclose(norms, 1.0, atol=1e-3):
            raise ValueError(f"Embeddings are not normalized (norms {norms.min():.3f}-{norms.max():.3f})")

    def search(self, query):
        with self.lock:
            embedding = next(self.model.embed([query]))
        similarities = self.embeddings @ embedding
        semantic = [
            index for index in np.argsort(-similarities, kind="stable")[:SHORTLIST_SIZE]
            if similarities[index] >= MIN_SEMANTIC_SCORE
        ]

        keyword_scores = defaultdict(float)
        for term in dict.fromkeys(terms(query)):
            for index, score in self.postings.get(term, ()):
                keyword_scores[index] += score
        keyword = [
            index for index in sorted(keyword_scores, key=keyword_scores.get, reverse=True)[:SHORTLIST_SIZE]
            if keyword_scores[index] >= MIN_KEYWORD_SCORE
        ]

        fused = defaultdict(float)
        for ranking in (keyword, semantic):
            for rank, index in enumerate(ranking, start=1):
                fused[index] += 1 / (RRF_K + rank)
        best = sorted(fused, key=fused.get, reverse=True)[:PASSAGE_LIMIT]
        return [self.sections[index] for index in best]
