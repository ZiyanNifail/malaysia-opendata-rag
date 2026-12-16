import json
from types import SimpleNamespace as NS

import httpx
import pytest
from fastapi.testclient import TestClient

from app import agent as agent_mod
from app import sources
from app.agent import MAX_QUERIES, DataAgent
from app.embeddings import HashEmbedder
from app.llm import ClaudeLLM, EchoLLM
from app.pipeline import run_ingest
from app.sources import DataGovMyError, chunk_catalogue_entry, fetch_documents, query_dataset
from app.store import MemoryStore

CATALOGUE = [
    {"id": "cpi_headline", "title_en": "Consumer Price Index (CPI)", "category_en": "Prices",
     "subcategory_en": "Consumer Prices", "source": "DOSM", "frequency": "MONTHLY", "geography": "NATIONAL",
     "demography": "", "dataset_begin": 2010, "dataset_end": None},
    {"id": "lfs_state", "title_en": "Labour Force Survey by State", "category_en": "Labour",
     "subcategory_en": "Unemployment", "source": "DOSM", "frequency": "QUARTERLY", "geography": "STATE",
     "demography": "", "dataset_begin": 2015, "dataset_end": 2026},
    {"id": "BAD ID!", "title_en": "Broken row"},
]
CPI_ROWS = [{"date": "2026-10-01", "division": "overall", "index": 134.2},
            {"date": "2025-10-01", "division": "overall", "index": 131.6}]


def api(request: httpx.Request) -> httpx.Response:
    ds = request.url.params["id"]
    if ds == "datasets":
        return httpx.Response(200, json=CATALOGUE)
    if ds == "cpi_headline":
        return httpx.Response(200, json=CPI_ROWS)
    return httpx.Response(404, json={"status": 404})


@pytest.fixture(autouse=True)
def clear_cache():
    sources._cache.clear()


def http():
    return httpx.Client(transport=httpx.MockTransport(api))


def test_catalogue_documents_skip_bad_ids():
    docs = list(fetch_documents(http()))
    assert [d.id for d in docs] == ["cpi_headline", "lfs_state"]
    assert "Source agency: DOSM" in docs[0].text and docs[0].metadata["coverage"] == "2010 to present"
    assert docs[0].url == "https://api.data.gov.my/data-catalogue?id=cpi_headline&limit=10"


def test_query_params_and_validation():
    seen = []
    client = httpx.Client(transport=httpx.MockTransport(lambda r: (seen.append(r.url.params), httpx.Response(200, json=CPI_ROWS))[1]))
    rows = query_dataset(client, "cpi_headline", {"division": "overall"}, None, "date", "2025-01-01", None, "-date",
                         ["date", "index"], 500)
    p = seen[0]
    assert rows == CPI_ROWS and p["ifilter"] == "overall@division" and p["date_start"] == "2025-01-01@date"
    assert p["sort"] == "-date" and p["include"] == "date,index" and p["limit"] == "100"
    query_dataset(client, "cpi_headline", {"division": "overall", "state": "Johor"})
    assert seen[1]["filter"] == "overall@division,Johor@state"
    query_dataset(client, "cpi_headline", {"division": "overall", "state": "Johor"})  # cached: no new request
    assert len(seen) == 2
    for bad in [dict(dataset_id="../etc"), dict(dataset_id="cpi", filters={"a@b": "x"}),
                dict(dataset_id="cpi", filters={"a": "x,y"}), dict(dataset_id="cpi", date_start="2025-01-01"),
                dict(dataset_id="cpi", date_column="date", date_start="01/01/2025"), dict(dataset_id="cpi", sort="date;drop"),
                dict(dataset_id="cpi", contains={"a": "x", "b": "y"})]:
        with pytest.raises(DataGovMyError):
            query_dataset(client, **bad)


def make_agent(llm):
    store = MemoryStore()
    run_ingest(fetch_documents(http()), chunk_catalogue_entry, HashEmbedder(256), store)
    return DataAgent(HashEmbedder(256), store, llm, top_k=2, http_client=http())


def block(**kw):
    return NS(**kw)


class FakeAPI:
    """Scripted stand-in for client.beta.messages: first a search, then a query, then the answer."""

    def __init__(self, script):
        self.script, self.calls = list(script), []

    def create(self, **params):
        self.calls.append(params)
        return self.script.pop(0)


class FakeClaude(ClaudeLLM):
    def __init__(self, script):  # skip the real client
        self.fake = FakeAPI(script)
        self.model, self.effort, self.max_tokens, self.fallbacks = "claude-sonnet-5-5", "medium", 1000, "default"

    def _api(self):
        return self.fake


def tool_use(id_, name, inp):
    return block(type="tool_use", id=id_, name=name, input=inp)


def test_agent_loop_searches_queries_and_cites():
    script = [
        NS(stop_reason="tool_use", content=[block(type="thinking", thinking=""),
                                            tool_use("t1", "search_catalogue", {"query": "consumer price index"})]),
        NS(stop_reason="tool_use", content=[tool_use("t2", "query_dataset",
                                                     {"dataset_id": "cpi_headline", "sort": "-date", "limit": 2})]),
        NS(stop_reason="end_turn", content=[block(type="text", text="CPI was 134.2 in Oct 2026, up 2.0% from 131.6 [1].")]),
    ]
    llm = FakeClaude(script)
    ans = make_agent(llm).answer("What is the latest inflation rate?")
    assert "134.2" in ans.answer
    assert [s["dataset_id"] for s in ans.sources] == ["cpi_headline"] and ans.sources[0]["id"] == 1
    calls = llm.fake.calls
    assert len(calls) == 3 and calls[0]["tools"][0]["name"] == "search_catalogue"
    assert calls[0]["betas"] == ["server-side-fallback-2026-07-01"] and calls[0]["fallbacks"] == "default"
    # assistant turns (incl. thinking blocks) are passed back unchanged, tool results reference the call ids
    msgs = calls[2]["messages"]
    assert msgs[1]["content"][0].type == "thinking"
    result = msgs[4]["content"][0]
    assert result["tool_use_id"] == "t2" and json.loads(result["content"])["rows"] == CPI_ROWS


def test_query_budget_and_errors_go_back_to_the_model():
    script = [NS(stop_reason="tool_use", content=[tool_use(f"q{i}", "query_dataset", {"dataset_id": "cpi_headline", "limit": i + 1})
                                                  for i in range(MAX_QUERIES + 1)] + [tool_use("bad", "query_dataset", {"dataset_id": "nope!"})]),
              NS(stop_reason="end_turn", content=[block(type="text", text="Done [1].")])]
    llm = FakeClaude(script)
    make_agent(llm).answer("cpi")
    results = llm.fake.calls[1]["messages"][2]["content"]
    errors = [r for r in results if r.get("is_error")]
    assert len(results) == MAX_QUERIES + 2 and len(errors) == 2
    assert "budget" in errors[0]["content"]


def test_refusal_and_step_limit():
    llm = FakeClaude([NS(stop_reason="refusal", content=[])])
    assert "can't help" in make_agent(llm).answer("something").answer
    looping = [NS(stop_reason="tool_use", content=[tool_use(f"s{i}", "search_catalogue", {"query": "x"})]) for i in range(7)]
    llm = FakeClaude(looping + [NS(stop_reason="end_turn", content=[block(type="text", text="Best effort.")])])
    assert make_agent(llm).answer("loop").answer == "Best effort."
    assert llm.fake.calls[-1]["tool_choice"] == {"type": "none"}
    assert llm.fake.calls[-1]["messages"][-2]["content"][-1]["type"] == "text"


def test_offline_mode_and_api(monkeypatch):
    agent = make_agent(EchoLLM())
    ans = agent.answer("unemployment by state")
    assert "lfs_state" in ans.answer and ans.sources
    from app import main
    monkeypatch.setattr(main, "get_engine", lambda: agent)
    monkeypatch.setattr(agent_mod, "get_engine", lambda: agent)
    client = TestClient(main.app)
    page = client.get("/").text
    assert "Open Data Terms of Use 1.0" in page and "DataMY Agent" in page
    assert client.get("/api/options/category").json() == ["Labour", "Prices"]
    r = client.post("/api/ask", json={"question": "consumer prices", "filters": {"category": "Prices"}}).json()
    assert r["sources"][0]["dataset_id"] == "cpi_headline"
