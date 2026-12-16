"""data.gov.my Open API (https://developer.data.gov.my).

The catalogue of datasets is itself a dataset (`id=datasets`). It is embedded for retrieval; the
agent then queries individual datasets live through the same API, so numbers are always current.

Licence: Malaysian Government Open Data Terms of Use 1.0. Commercial use is allowed; the source
must be cited and this statement included: "Data and information are subject to the Malaysian
Government Open Data Terms of Use 1.0". The API allows 4 requests per minute, so live queries are
cached and each question may make only a few of them.
"""
from __future__ import annotations

import logging
import re
import time
from collections.abc import Iterator

import httpx

from .pipeline import Document
from .store import Chunk

log = logging.getLogger(__name__)
API = "https://api.data.gov.my/data-catalogue"
CATALOGUE_ID = "datasets"
TERMS_STATEMENT = "Data and information are subject to the Malaysian Government Open Data Terms of Use 1.0"
MAX_ROWS = 100
_ID = re.compile(r"^[a-z0-9_]{2,80}$")
_COL = re.compile(r"^[A-Za-z0-9_]{1,64}$")
_DATE = re.compile(r"^\d{4}-\d{2}-\d{2}$")


class DataGovMyError(Exception):
    pass


CACHE_SECONDS = 3600
_cache: dict[tuple, tuple[float, list[dict]]] = {}


def dataset_url(dataset_id: str) -> str:
    """Live API view of the dataset (dataset pages on data.gov.my use different slugs than API ids)."""
    return f"{API}?id={dataset_id}&limit=10"


def make_client(timeout: float = 30) -> httpx.Client:
    return httpx.Client(headers={"User-Agent": "datamy-agent/1.0"}, timeout=timeout, follow_redirects=True)


def fetch_catalogue(client: httpx.Client) -> list[dict]:
    resp = client.get(API, params={"id": CATALOGUE_ID})
    resp.raise_for_status()
    rows = resp.json()
    if not isinstance(rows, list):
        raise DataGovMyError(f"unexpected catalogue response: {str(rows)[:200]}")
    return rows


def catalogue_to_document(row: dict) -> Document | None:
    ds_id = str(row.get("id", "")).strip()
    title = (row.get("title_en") or row.get("title") or "").strip()
    if not _ID.match(ds_id) or not title:
        return None
    meta = {
        "dataset_id": ds_id,
        "category": row.get("category_en") or "",
        "subcategory": row.get("subcategory_en") or "",
        "source": row.get("source") or "",
        "frequency": row.get("frequency") or "",
        "geography": row.get("geography") or "",
        "coverage": f"{row.get('dataset_begin') or '?'} to {row.get('dataset_end') or 'present'}",
    }
    lines = [f"Dataset: {title}", f"Category: {meta['category']} > {meta['subcategory']}",
             f"Source agency: {meta['source']}", f"Frequency: {meta['frequency']}",
             f"Geography: {meta['geography']}", f"Demography: {row.get('demography') or ''}",
             f"Coverage: {meta['coverage']}", f"Dataset id: {ds_id}"]
    if row.get("description_en"):
        lines.insert(1, f"Description: {row['description_en']}")
    return Document(id=ds_id, title=title, url=dataset_url(ds_id), text="\n".join(lines), metadata=meta)


def fetch_documents(client: httpx.Client | None = None) -> Iterator[Document]:
    own = client is None
    client = client or make_client()
    try:
        rows = fetch_catalogue(client)
        log.info("catalogue has %d datasets", len(rows))
        for row in rows:
            doc = catalogue_to_document(row)
            if doc:
                yield doc
    finally:
        if own:
            client.close()


def chunk_catalogue_entry(doc: Document) -> list[Chunk]:
    return [Chunk(doc.id, doc.text, {**doc.metadata, "title": doc.title, "url": doc.url})]


def query_dataset(client: httpx.Client, dataset_id: str, filters: dict | None = None,
                  contains: dict | None = None, date_column: str | None = None, date_start: str | None = None,
                  date_end: str | None = None, sort: str | None = None, columns: list[str] | None = None,
                  limit: int = 20) -> list[dict]:
    """Query one dataset live. Inputs come from the model, so every value is validated first."""
    if not _ID.match(dataset_id or ""):
        raise DataGovMyError("dataset_id must look like 'cpi_headline' (lowercase letters, digits, _)")
    params: dict[str, str | int] = {"id": dataset_id, "limit": max(1, min(int(limit or 20), MAX_ROWS))}

    def pairs(d: dict | None, single: bool = False) -> str | None:
        if not d:
            return None
        if single and len(d) > 1:
            raise DataGovMyError("only one 'contains' condition is supported per query")
        out = []
        for col, val in d.items():
            if not _COL.match(str(col)) or any(ch in str(val) for ch in "@,"):
                raise DataGovMyError(f"invalid filter {col!r}={val!r}")
            out.append(f"{val}@{col}")
        return ",".join(out)

    if (f := pairs(filters)):
        # ifilter (case-insensitive) takes one condition; several go through filter (case-sensitive)
        params["ifilter" if len(filters) == 1 else "filter"] = f
    if (c := pairs(contains, single=True)):
        params["icontains"] = c
    if date_start or date_end:
        if not date_column or not _COL.match(date_column):
            raise DataGovMyError("date_column is required with date_start/date_end")
        for key, val in (("date_start", date_start), ("date_end", date_end)):
            if val:
                if not _DATE.match(val):
                    raise DataGovMyError(f"{key} must be YYYY-MM-DD")
                params[key] = f"{val}@{date_column}"
    if sort:
        if not all(_COL.match(s.lstrip("-")) for s in sort.split(",")):
            raise DataGovMyError("sort must be column names, '-' prefix for descending")
        params["sort"] = sort
    if columns:
        if not all(_COL.match(c) for c in columns):
            raise DataGovMyError("invalid column name")
        params["include"] = ",".join(columns)
    key = tuple(sorted(params.items()))
    if key in _cache and time.time() - _cache[key][0] < CACHE_SECONDS:
        return _cache[key][1]
    resp = client.get(API, params=params)
    if resp.status_code == 429:
        raise DataGovMyError("data.gov.my rate limit reached; try again in a minute")
    if resp.status_code >= 400:
        raise DataGovMyError(f"data.gov.my returned {resp.status_code}: {resp.text[:200]}")
    data = resp.json()
    if not isinstance(data, list):
        raise DataGovMyError(f"unexpected response: {str(data)[:200]}")
    rows = data[: params["limit"]]
    _cache[key] = (time.time(), rows)
    return rows
