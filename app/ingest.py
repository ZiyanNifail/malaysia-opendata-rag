"""Ingestion command: `python -m app.ingest [--check-all]` indexes the data.gov.my catalogue."""
from __future__ import annotations

import argparse
import logging

import httpx

from .config import get_settings
from .embeddings import Embedder, build_embedder
from .pipeline import run_ingest
from .sources import chunk_dataset, fetch_documents, make_client
from .store import PgStore, Store

log = logging.getLogger("app.ingest")


def update(client: httpx.Client, embedder: Embedder, store: Store, **options) -> dict:
    """Every run reads the whole catalogue, so datasets that are gone from it are removed. The list is complete
    before anything is saved: a source that fails halfway changes nothing."""
    return run_ingest(list(fetch_documents(client, **options)), chunk_dataset, embedder, store, prune=True)


def main() -> None:
    parser = argparse.ArgumentParser(description="Index the data.gov.my catalogue.")
    parser.add_argument("--check-all", action="store_true",
                        help="ask the API about every dataset, not only the doubtful ones (nearly two hours)")
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    logging.getLogger("httpx").setLevel(logging.WARNING)  # it logs request addresses, which hold the account id
    s = get_settings()
    with make_client() as client, PgStore(s.database_url, "datagovmy_catalogue") as store:
        stats = update(client, build_embedder(s), store, check_all=args.check_all)
    log.info("done: %s", stats)


if __name__ == "__main__":
    main()
