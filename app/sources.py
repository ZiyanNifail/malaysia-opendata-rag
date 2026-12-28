"""The data.gov.my catalogue: what each dataset holds, and whether the Open API can serve it.

data.gov.my publishes the description behind every dataset page, column by column, as one JSON file per
dataset in https://github.com/data-gov-my/datagovmy-meta. Its list of ids is the same as the API's own
catalogue (`id=datasets`), which has no columns or units. One download fetches all of it.

The figures are not indexed: the Worker reads them live from https://api.data.gov.my.

Licence of the data: Malaysian Government Open Data Terms of Use 1.0. The metadata files are MIT licensed.
"""
from __future__ import annotations

import calendar
import io
import json
import logging
import re
import tarfile
import time
from collections.abc import Callable, Iterator

import httpx

from .chunking import clean
from .http import request_with_retry
from .pipeline import Document
from .store import Chunk

log = logging.getLogger("app.sources")
API = "https://api.data.gov.my/data-catalogue/"
ARCHIVE = "https://codeload.github.com/data-gov-my/datagovmy-meta/tar.gz/refs/heads/main"
PAGE = "https://data.gov.my/data-catalogue/"
API_PAUSE = 15.0  # the API allows 4 requests a minute
#: Datasets the API holds no rows for although data.gov.my lists them as available. `--check-all` looks for more.
KNOWN_EMPTY = frozenset({"population_district"})
#: Files with an odd name are left out. More than this many means that the ids changed, so the run stops
#: instead of removing those datasets from the index.
MAX_REFUSED = 5

_FILE = re.compile(r"^[^/]+/data-catalogue/([^/]+)\.json$")
_ID = re.compile(r"^[a-z0-9]+(?:[_-][a-z0-9]+)*$")
_TYPE = re.compile(r"^\s*\[([^\]]+)\]\s*")
_LINK = re.compile(r"\[([^\]]+)\]\(https?://[^)\s]+\)")
# The years in a description are those of the download on the website. The API's copy can stop earlier, so
# the only dates shown to visitors are the ones in the rows that were read.
_YEARS = re.compile(r",?\s+from \d{4} to (?:\d{4}|the present(?: day)?)\b")
_PREVIEW = re.compile(r"[^.]*\bpreview\b[^.]*\.")
_NEXT_SENTENCE = re.compile(r"(?<=[a-z0-9)%'])(?<!\bi\.e)(?<!\be\.g)\.\s+(?=[A-Z])")
_CODE = re.compile(r"^\d{1,5}$")
_AS_OF = re.compile(r"^(\d{4})(?:-(?:Q([1-4])|(\d{2})))?")
FREQUENCIES = {"ANNUAL": "yearly"}


def make_client(transport: httpx.BaseTransport | None = None) -> httpx.Client:
    return httpx.Client(headers={"User-Agent": "rag-ingest/1.0"}, timeout=60, follow_redirects=True, transport=transport)


def fetch_metadata(client: httpx.Client) -> dict[str, dict]:
    """Every dataset's metadata file, by dataset id."""
    resp = request_with_retry(client, "GET", ARCHIVE)
    if resp.is_error:
        raise RuntimeError(f"The catalogue download failed with HTTP {resp.status_code}")
    found = {}
    with tarfile.open(fileobj=io.BytesIO(resp.content), mode="r:gz") as archive:
        for member in archive:
            match = _FILE.match(member.name)
            if match and member.isfile():
                found[match[1]] = json.load(archive.extractfile(member))
    if not found:
        raise RuntimeError("The catalogue download holds no datasets. Its layout may have changed.")
    return found


def newest_row(client: httpx.Client, dataset_id: str, meta: dict) -> dict | None:
    """The newest row the API has for a dataset, or None when it cannot serve it."""
    date = next((f["name"] for f in meta["fields"] if _is_date(f)), None)
    params = {"id": dataset_id, "limit": 1, **({"sort": f"-{date}"} if date else {})}
    resp = request_with_retry(client, "GET", API, params=params)
    # A dataset without rows has no columns either, so the API refuses to sort it.
    if resp.status_code == 404 or (resp.status_code == 400 and "Valid columns: []" in resp.text):
        return None
    if resp.is_error:
        raise RuntimeError(f"data.gov.my answered HTTP {resp.status_code} for {dataset_id}")
    rows = resp.json()
    return rows[0] if rows else None


def fetch_documents(client: httpx.Client, *, check_all: bool = False,
                    sleep: Callable[[float], None] = time.sleep) -> Iterator[Document]:
    """Yield one document for each dataset the API can serve.

    Asking the API about all of them takes nearly two hours at its rate limit, so a normal run asks only
    about the doubtful ones. Those marked `exclude_openapi` are no longer updated in the API: most are gone,
    but for a few it still returns an old copy, sometimes the only source for a question."""
    catalogue = fetch_metadata(client)
    refused = sorted(i for i in catalogue if not _ID.match(i))
    if len(refused) > MAX_REFUSED:
        raise RuntimeError(f"{len(refused)} dataset ids, such as {refused[0]!r}, are ones the Worker would refuse to query. "
                           "The way data.gov.my writes them may have changed.")
    for dataset_id in refused:  # a stray file, such as "hies_state copy.json"
        log.warning("left out %r: the Worker would refuse to query that id", dataset_id)
        del catalogue[dataset_id]
    skipped, old_copies = [], []
    for dataset_id, meta in sorted(catalogue.items()):
        row, excluded = None, meta["exclude_openapi"]
        if check_all or excluded or dataset_id in KNOWN_EMPTY:
            row = newest_row(client, dataset_id, meta)
            sleep(API_PAUSE)
            if row is None:
                skipped.append(dataset_id)
                if not excluded and dataset_id not in KNOWN_EMPTY:
                    log.warning("the API has no rows for %s: add it to KNOWN_EMPTY", dataset_id)
                continue
        if excluded:
            old_copies.append(dataset_id)
        yield to_document(dataset_id, meta, old_row=row if excluded else None)
    log.info("the catalogue has %d datasets", len(catalogue))
    log.info("%d have no rows in the API and were left out: %s", len(skipped), ", ".join(skipped))
    log.info("%d are old copies: %s", len(old_copies), ", ".join(old_copies))


def to_document(dataset_id: str, meta: dict, old_row: dict | None = None) -> Document:
    """`old_row` is a row of the old copy the API still serves of a dataset it no longer updates."""
    place = next(c for c in meta["site_category"] if c["site"] == "datagovmy")
    title = clean(meta["title_en"])
    columns = [column(f) for f in meta["fields"]]
    frequency = FREQUENCIES.get(meta["frequency"], meta["frequency"].lower())
    if frequency == "yearly" and any(_is_date(f) and "reporting month" in f["description_en"].lower() for f in meta["fields"]):
        frequency = "monthly"  # updated once a year, with a row for each month
    newest = meta["data_as_of"]
    if old_row is not None:
        columns = columns_of_row(columns, old_row)
        newest = str(old_row.get("date", ""))
    details = {
        "dataset_id": dataset_id,
        "category": place["category_en"],
        "agency": ", ".join(meta["data_source"]),
        "frequency": frequency,
        "geography": ", ".join(meta["geography"]).lower(),
        "about": describe(meta["description_en"]),
        "columns": columns,
        "codes": code_labels(meta["translations_en"]),
        "data_to": period(newest, frequency),
        "old_copy": old_row is not None,
    }
    text = "\n".join(filter(None, [
        f"{title} | {place['category_en']}",
        details["about"],
        clean(meta["title_ms"]),
        ", ".join(filter(None, [place["subcategory_en"], frequency, details["geography"]])),
        "Columns: " + ", ".join(c["title"] for c in columns),
    ]))
    return Document(id=dataset_id, title=title, url=PAGE + dataset_id, text=text,
                    metadata={k: v for k, v in details.items() if v})


def describe(text: str) -> str:
    return clean(_YEARS.sub("", _PREVIEW.sub("", _LINK.sub(r"\1", text))))


def column(field: dict) -> dict:
    """A column's name, title and a short explanation with its unit or the values it can hold."""
    if _is_date(field):
        return {"name": field["name"], "title": clean(field["title_en"]), "about": "date"}
    about = _LINK.sub(r"\1", field["description_en"])
    kind = _TYPE.match(about)
    kind_of, _, unit = (kind[1] if kind else "").partition(",")
    about = clean(_TYPE.sub("", about))
    if kind_of.lower() in ("float", "integer", "numeric"):
        about = shorten(_NEXT_SENTENCE.split(about)[0], 120)
        unit = unit.strip().replace("'000", "thousands")
        about = f"{unit}: {about}" if unit else about
    else:
        about = shorten(about, 260)  # this is where the values for totals are named, such as "overall"
    return {"name": field["name"], "title": clean(field["title_en"]), "about": about}


def shorten(text: str, length: int) -> str:
    return text if len(text) <= length else text[:length].rsplit(" ", 1)[0] + "..."


def columns_of_row(columns: list[dict], row: dict) -> list[dict]:
    """The columns an old copy really has. Labels were different at the time, such as "overall_sex" where the
    description now says "both", so the values in the row replace the description."""
    known = {c["name"]: c for c in columns}
    out = []
    for name, value in row.items():
        col = known.get(name, {"name": name, "title": name, "about": ""})
        if isinstance(value, str) and col["about"] != "date":
            col = {**col, "about": f"such as '{value}'"}
        out.append(col)
    return out


def period(as_of: str, frequency: str) -> str:
    """How far a dataset goes, to the month at most: a day would change at every run and re-embed the text."""
    match = _AS_OF.match(as_of)
    if not match:
        return ""
    year, quarter, month = match.groups()
    if frequency == "yearly" or not (quarter or month):
        return year
    if frequency == "quarterly" and month:
        quarter = (int(month) + 2) // 3
    return f"Q{quarter} {year}" if quarter else f"{calendar.month_name[int(month)]} {year}"


def code_labels(translations: dict[str, str]) -> dict[str, str]:
    """What numeric codes such as division "01" stand for. Other keys label the website's charts, and do not
    always match the values in the rows."""
    codes = {k: v for k, v in translations.items() if _CODE.match(k)}
    return codes if len(codes) >= 3 else {}


def _is_date(field: dict) -> bool:
    about = field["description_en"]
    kind = _TYPE.match(about)
    # Some date columns have no [Date] tag. Without a date the newest rows could not be found.
    return field["name"] == "date" or bool(kind and kind[1].lower() == "date") or "YYYY-MM-DD format" in about


def chunk_dataset(doc: Document) -> list[Chunk]:
    return [Chunk(doc.id, doc.text, {**doc.metadata, "title": doc.title, "url": doc.url})]
