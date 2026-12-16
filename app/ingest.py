"""Ingestion CLI: `python -m app.ingest` embeds the whole data.gov.my catalogue (one API call)."""
from __future__ import annotations

import logging

from .config import get_settings
from .embeddings import build_embedder
from .pipeline import run_ingest
from .sources import chunk_catalogue_entry, fetch_documents
from .store import build_store


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    s = get_settings()
    stats = run_ingest(fetch_documents(), chunk_catalogue_entry, build_embedder(s),
                       build_store(s, ("category", "dataset_id")))
    logging.info("done: %s", stats)


if __name__ == "__main__":
    main()
