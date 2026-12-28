"""The catalogue source: what is indexed about each dataset, and which datasets are left out."""
import io
import json
import tarfile

import httpx
import pytest

from app import sources
from app.embeddings import HashEmbedder
from app.ingest import update
from app.sources import ARCHIVE, code_labels, column, describe, fetch_documents, period, to_document
from app.store import MemoryStore


def field(name, title, about):
    return {"name": name, "title_en": title, "title_ms": title, "description_en": about, "description_ms": about}


def meta(title, category="Prices", **over):
    """A metadata file as data.gov.my publishes it, cut down to the parts that matter here."""
    return {
        "title_en": title, "title_ms": f"{title} (BM)", "description_en": f"{title}.", "exclude_openapi": False,
        "manual_trigger": "2025-10-22 12:37:14.610183", "data_as_of": "2026-11", "last_updated": "2026-12-22 09:44",
        "next_update": "2027-01-19 13:00", "frequency": "MONTHLY", "geography": ["NATIONAL"], "demography": [],
        "dataset_begin": 2010, "dataset_end": 2026, "data_source": ["DOSM"],
        "site_category": [{"site": "opendosm", "category_en": "Other", "subcategory_en": "Other"},
                          {"site": "datagovmy", "category_en": category, "subcategory_en": "Consumer Prices"}],
        "fields": [field("date", "Date", "[Date] The date in YYYY-MM-DD format, with DD set to 01"),
                   field("index", "Index", "[Float] Index value, with base 2010 = 100")],
        "translations_en": {"date": "Date", "y1": "Index"}, **over}


CPI = meta("Monthly CPI by Division (2-digit)", description_en="National-level CPI for 13 main groups.", fields=[
    field("date", "Date", "[Date] The date in YYYY-MM-DD format, with DD set to 01 as the data is at monthly frequency"),
    field("division", "Division", "[String] 2-digit code from 01-13 or 'overall', to be matched using the 'division' column in the "
                                  "[MCOICOP Lookup](https://open.dosm.gov.my/data-catalogue/mcoicop)."),
    field("index", "Index", "[Float] Index value, with base 2010 = 100")],
    translations_en={"date": "Date", "overall": "Overall", "01": "Food & Beverages", "02": "Alcoholic Beverages & Tobacco",
                     "03": "Clothing & Footwear"})
STATES = meta("Population Table: States", "Demography", exclude_openapi=True, data_as_of="2026", frequency="YEARLY",
              geography=["STATE"], fields=[
    field("date", "Date", "[Date] The date in YYYY-MM-DD format, with MM-DD set to 01-01 as this is annual data"),
    field("state", "State", "[Categorical] One of 16 states"),
    field("sex", "Sex", "[Categorical] Either both sexes ('both'), male ('male') or female ('female')"),
    field("population", "Population ('000)", "[Float] Thousands of people ('000 people)")],
    description_en="Population at state level from 1970 to 2026, by sex, age group and ethnic group. The preview table shows "
                   "data for the latest year only, but you may download the data in full.")
REMITTANCE = meta("SDG 10-C-1: Remittance Costs as a % of the Amount Remitted", "Statistical Indicators", frequency="ANNUAL",
                  data_as_of="2024")
CATALOGUE = {"cpi_headline": CPI, "population_state": STATES, "sdg_10-c-1": REMITTANCE,
             "cpi_3d": meta("Monthly CPI by Group (3-digit)", exclude_openapi=True),
             "population_district": meta("Population Table: Administrative Districts", "Demography")}
#: What the live API answered on 2026-12-23. The rest of the catalogue answers 404 with this body.
LIVE = {"population_state": [{"sex": "overall_sex", "date": "2023-01-01", "state": "Johor", "population": 4100.9}],
        "population_district": [], "cpi_headline": [{"date": "2026-11-01", "division": "overall", "index": 138.4}],
        "sdg_10-c-1": [{"date": "2024-01-01", "value": 2.96}]}
#: It has no columns at all, so sorting by date is refused.
NO_ROWS = {"status_code": 400, "details": ["`date` used in `sort` filter is an invalid column value. Valid columns: []"]}
MISSING = {"status_code": 404, "details": ["The data catalogue (cpi_3d) requested does not exist."]}


def archive(catalogue):
    out = io.BytesIO()
    files = {f"datagovmy-meta-main/data-catalogue/{k}.json": v for k, v in catalogue.items()}
    files["datagovmy-meta-main/data-catalogue/openapi/porpel_population.json"] = {"not": "a dataset"}
    files["datagovmy-meta-main/dashboards/gdp.json"] = {"not": "a dataset"}
    with tarfile.open(fileobj=out, mode="w:gz") as tar:
        for name, body in files.items():
            data = json.dumps(body).encode()
            info = tarfile.TarInfo(name)
            info.size = len(data)
            tar.addfile(info, io.BytesIO(data))
    return out.getvalue()


def client(catalogue=CATALOGUE, live=LIVE, asked=None):
    def answer(request):
        if str(request.url) == ARCHIVE:
            return httpx.Response(200, content=archive(catalogue))
        dataset_id = request.url.params["id"]
        if asked is not None:
            asked.append(request.url)
        if dataset_id not in live:
            return httpx.Response(404, json=MISSING)
        return httpx.Response(200, json=live[dataset_id]) if live[dataset_id] else httpx.Response(400, json=NO_ROWS)
    return httpx.Client(transport=httpx.MockTransport(answer))


def fetch(**kw):
    return {d.id: d for d in fetch_documents(client(**kw), sleep=lambda s: None)}


def test_datasets_the_api_cannot_serve_are_left_out():
    docs = fetch()
    assert sorted(docs) == ["cpi_headline", "population_state", "sdg_10-c-1"]
    assert "population_district" in sources.KNOWN_EMPTY  # listed as available, but the API holds no rows


def test_only_doubtful_datasets_are_asked_about_and_politely():
    asked, pauses = [], []
    list(fetch_documents(client(asked=asked), sleep=pauses.append))
    assert [u.params["id"] for u in asked] == ["cpi_3d", "population_district", "population_state"]
    assert all(u.params["limit"] == "1" and u.params["sort"] == "-date" for u in asked)
    assert pauses == [15.0] * 3


def test_check_all_asks_about_every_dataset_and_names_new_gaps(caplog):
    asked = []
    live = {k: v for k, v in LIVE.items() if k != "sdg_10-c-1"}
    docs = list(fetch_documents(client(live=live, asked=asked), check_all=True, sleep=lambda s: None))
    assert len(asked) == len(CATALOGUE) and "sdg_10-c-1" not in [d.id for d in docs]
    assert "no rows for sdg_10-c-1" in caplog.text


def test_an_old_copy_is_marked_and_described_by_its_own_rows():
    doc = fetch()["population_state"]
    assert doc.metadata["old_copy"] is True and doc.metadata["data_to"] == "2023"
    about = {c["name"]: c["about"] for c in doc.metadata["columns"]}
    assert about["sex"] == "such as 'overall_sex'"  # the description says 'both', which finds nothing in this copy
    assert "2026" not in json.dumps(doc.metadata) and "2026" not in doc.text
    assert doc.metadata["about"] == "Population at state level, by sex, age group and ethnic group."


def test_metadata_gives_the_model_columns_units_and_code_names():
    doc = fetch()["cpi_headline"]
    assert doc.metadata == {
        "dataset_id": "cpi_headline", "category": "Prices", "agency": "DOSM", "frequency": "monthly",
        "geography": "national", "about": "National-level CPI for 13 main groups.", "data_to": "November 2026",
        "columns": [
            {"name": "date", "title": "Date", "about": "date"},
            {"name": "division", "title": "Division", "about": "2-digit code from 01-13 or 'overall', to be matched using the "
                                                               "'division' column in the MCOICOP Lookup."},
            {"name": "index", "title": "Index", "about": "Index value, with base 2010 = 100"}],
        "codes": {"01": "Food & Beverages", "02": "Alcoholic Beverages & Tobacco", "03": "Clothing & Footwear"}}
    assert doc.url == "https://data.gov.my/data-catalogue/cpi_headline"
    assert doc.text.splitlines()[:3] == ["Monthly CPI by Division (2-digit) | Prices", "National-level CPI for 13 main groups.",
                                         "Monthly CPI by Division (2-digit) (BM)"]


@pytest.mark.parametrize("about, expected", [
    ("[Integer, RM] Median gross monthly household income", "RM: Median gross monthly household income"),
    ("[Float, '000] Persons employed", "thousands: Persons employed"),
    ("[Float] The number (in thousands) of unemployed individuals. This figure also counts others.",
     "The number (in thousands) of unemployed individuals"),
    ("[Float] Year-on-year inflation, i.e. the percentage change in the CPI since 12 months ago",
     "Year-on-year inflation, i.e. the percentage change in the CPI since 12 months ago"),
    ("[Float] Month-on-month inflation, i.e. The percentage change in the CPI from the previous month",
     "Month-on-month inflation, i.e. The percentage change in the CPI from the previous month"),
    ("The number of addicts recorded for the year.", "The number of addicts recorded for the year."),
])
def test_column_descriptions_keep_their_unit(about, expected):
    assert column(field("x", "X", about))["about"] == expected


def test_a_date_column_is_known_by_its_format_when_it_has_no_tag():
    homestay = meta("Homestay Experience", frequency="YEARLY", fields=[
        field("negeri", "State", "Name of the state."),
        field("tarikh", "Date", "Reporting month in YYYY-MM-DD format, with the day set to 01.")])
    doc = to_document("pengalaman_homestay", homestay)
    assert doc.metadata["columns"][1] == {"name": "tarikh", "title": "Date", "about": "date"}
    assert doc.metadata["frequency"] == "monthly"  # or January 2026 would be shown as "2026"
    released = field("release_date", "Release", "[Timestamp] Date and time of release in YYYY-MM-DD HH:MM:SS format.")
    assert column(released)["about"] != "date"


def test_long_descriptions_are_cut_between_words():
    text = column(field("x", "X", "[Float] " + "word " * 80))["about"]
    assert len(text) <= 123 and text.endswith("word...")


@pytest.mark.parametrize("as_of, frequency, expected", [
    ("2026-Q3", "quarterly", "Q3 2026"), ("2026-07-01", "quarterly", "Q3 2026"), ("2026-11", "monthly", "November 2026"),
    ("2026-12-22 23:59", "daily", "December 2026"), ("2025", "yearly", "2025"), ("2023-01-01", "yearly", "2023"),
    ("", "yearly", ""),
])
def test_period(as_of, frequency, expected):
    assert period(as_of, frequency) == expected


def test_year_ranges_and_preview_notes_go_but_other_years_stay():
    assert describe("CPI inflation, from 1961 to the present.") == "CPI inflation."
    assert describe("GDP at constant 2015 prices. The table provides a preview of the latest year's data only.") == \
        "GDP at constant 2015 prices."


def test_chart_labels_are_not_mistaken_for_codes():
    assert code_labels({"x": "Date", "male": "Male", "13-15": "13-15", "20": "< 20", "65": "65+"}) == {}


def test_nothing_changes_in_the_index_when_only_the_timestamps_do():
    store = MemoryStore()
    options = dict(embedder=HashEmbedder(64), store=store, sleep=lambda s: None)
    first = update(client(), **options)
    later = {k: {**m, "last_updated": "2026-12-29 09:00", "next_update": "2027-02-19", "manual_trigger": "x"}
             for k, m in CATALOGUE.items()}
    second = update(client(later), **options)
    assert first == {"documents": 3, "chunks": 3, "embedded": 3, "deleted": 0}
    assert second["embedded"] == 0 and second["deleted"] == 0


def test_a_dataset_that_leaves_the_catalogue_leaves_the_index():
    store = MemoryStore()
    options = dict(embedder=HashEmbedder(64), store=store, sleep=lambda s: None)
    update(client(), **options)
    update(client({k: v for k, v in CATALOGUE.items() if k != "cpi_headline"}), **options)
    assert store.document_ids() == {"population_state", "sdg_10-c-1"}


@pytest.mark.parametrize("reply", [httpx.Response(404), httpx.Response(200, content=archive({}))])
def test_a_broken_download_fails_the_run_and_changes_nothing(reply):
    store = MemoryStore()
    update(client(), HashEmbedder(64), store, sleep=lambda s: None)
    broken = httpx.Client(transport=httpx.MockTransport(lambda request: reply))
    with pytest.raises(RuntimeError, match="catalogue download"):
        update(broken, HashEmbedder(64), store, sleep=lambda s: None)
    assert len(store.document_ids()) == 3


def test_an_api_fault_during_the_check_fails_the_run_instead_of_dropping_the_dataset():
    def answer(request):
        return httpx.Response(200, content=archive(CATALOGUE)) if str(request.url) == ARCHIVE else httpx.Response(400)
    with pytest.raises(RuntimeError, match="HTTP 400 for cpi_3d"):
        list(fetch_documents(httpx.Client(transport=httpx.MockTransport(answer)), sleep=lambda s: None))


def test_a_stray_file_is_left_out_and_reported(caplog):
    docs = fetch(catalogue={"cpi": CPI, "cpi copy": CPI})
    assert list(docs) == ["cpi"]
    assert "left out 'cpi copy'" in caplog.text


def test_many_ids_the_worker_would_refuse_stop_the_run():
    with pytest.raises(RuntimeError, match="6 dataset ids, such as 'BAD 0'"):
        fetch(catalogue={"cpi": CPI, **{f"BAD {i}": CPI for i in range(6)}})


def test_row_columns_missing_from_the_metadata_are_kept():
    doc = to_document("fuelprice", meta("Fuel"), {"date": "2023-01-05", "diesel_budi": 2.1})
    assert [c["name"] for c in doc.metadata["columns"]] == ["date", "diesel_budi"]
