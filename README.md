# DataMY Agent: agentic RAG over Malaysia's official open data

Ask a question about Malaysia in English or Malay ("Which state had the highest unemployment last quarter?") and an AI agent finds the right official dataset on data.gov.my, queries it live, does the arithmetic and answers with its sources. Built for analysts, journalists, consultants and SMEs who need numbers they can trace back to a government source.

> "How has the RON95 petrol price changed over the past year?" → the agent searches the catalogue, queries the fuel price dataset for the last 12 months sorted by date, and answers with the first and latest prices, the change, and a link to the data.

![stack](https://img.shields.io/badge/FastAPI-Claude%20tool%20use-0b4ea2) ![stack](https://img.shields.io/badge/Supabase-pgvector-3ecf8e) ![license](https://img.shields.io/badge/license-MIT-blue)

## What it shows

| Technique | Where |
|---|---|
| **Agentic RAG with tool use**: Claude decides what to look up, in what order, through a manual tool-use loop | `app/agent.py` → `DataAgent.answer` |
| **Retrieval as a tool**: the dataset catalogue is embedded in pgvector and exposed as `search_catalogue` | `app/agent.py`, `app/sources.py` |
| **Live API as a tool**: `query_dataset` turns the model's filters, date ranges, sorting and column choices into data.gov.my API calls | `app/sources.py` → `query_dataset` |
| **Guardrails on model-written inputs**: every id, column, date and filter is validated before it reaches the API; errors go back to the model so it can correct itself | `app/sources.py`, `DataAgent.run_tool` |
| **Budgets that respect the source**: at most 3 live queries per question, an hour-long response cache, a step cap that forces a final answer | `app/agent.py`, `app/sources.py` |
| **Refusal fallback and refusal handling** (server-side fallbacks), thinking blocks passed back unchanged between turns | `app/agent.py`, `app/llm.py` |
| **Citations by dataset**: each dataset gets a reference number when the agent first sees it; the UI shows the ones cited or queried | `app/agent.py` → `Session` |

## Architecture

```mermaid
flowchart LR
    subgraph Ingestion [GitHub Actions, weekly]
        A[data.gov.my catalogue<br/>id=datasets] --> C[Embeddings API]
        C --> D[(Supabase Postgres<br/>pgvector)]
    end
    subgraph Serving [Render web service]
        U[Browser UI] --> F[FastAPI]
        F --> G[Claude agent loop]
        G -->|search_catalogue| D
        G -->|query_dataset| L[data.gov.my live API<br/>cached 1 h]
        G -->|answer with numbers + refs| U
    end
```

## Tech stack

Python 3.12 · FastAPI · Anthropic Claude with tool use (`claude-sonnet-5-5`, configurable) · Voyage AI embeddings (or OpenAI / Gemini) · Supabase Postgres + pgvector · data.gov.my Open API · Docker · Render · GitHub Actions · pytest

## Data source and licence

- **data.gov.my Open API** (`https://api.data.gov.my/data-catalogue`), Malaysia's official open data portal. No key is needed. The catalogue of datasets is itself available as dataset `datasets`, which is what gets embedded.
- Data and information are subject to the **Malaysian Government Open Data Terms of Use 1.0**. Commercial use is allowed with attribution; every answer names data.gov.my and includes that statement. This project is not an official government service.
- The API allows **4 requests per minute**. The agent caps live queries per question and caches responses for an hour; a busy public deployment will still hit the limit, so treat this as a demo.

## Deploy it (all cloud, free tiers)

1. **Database**: create a free [Supabase](https://supabase.com) project and copy the *transaction pooler* connection string (Project Settings → Database). The app creates the `vector` extension, table and indexes on first run.
2. **Keys**: get an [Anthropic API key](https://console.anthropic.com) and a [Voyage AI](https://www.voyageai.com) key (or use OpenAI / Gemini embeddings, see `.env.example`).
3. **Index the catalogue**: in your GitHub repo add secrets `EMBED_API_KEY` and `DATABASE_URL`, then run **Actions → Ingest data.gov.my catalogue → Run workflow**. It makes one API call and embeds every catalogue entry.
4. **Serve**: on [Render](https://render.com) choose *New → Blueprint*, pick this repo (it reads `render.yaml`), and fill in `ANTHROPIC_API_KEY`, `EMBED_API_KEY` and `DATABASE_URL`.
5. Open the Render URL and ask about Malaysia.

The same Docker image also runs on Railway, Fly.io, Google Cloud Run or Azure Container Apps. One Supabase project can host this table and the MedLabel and RegRadar tables side by side.

## Run locally (optional)

```bash
cp .env.example .env          # fill in keys
pip install -r requirements.txt
python -m app.ingest
uvicorn app.main:app --reload # http://localhost:8000
```

Without a Claude key (`LLM_PROVIDER=echo`) the app runs in offline mode and lists the datasets it would start from, with no live queries.

## API

| Method | Path | Body | Returns |
|---|---|---|---|
| `POST` | `/api/ask` | `{"question": "...", "filters": {"category": "Labour"}}` | `{"answer", "sources": [...]}` |
| `POST` | `/api/ask/stream` | same | SSE events `sources`, `token`, `done` after the agent finishes |
| `GET` | `/api/options/category` | | catalogue categories |
| `GET` | `/api/stats` | | number of catalogue entries indexed |
| `GET` | `/docs` | | interactive OpenAPI docs |

## Example questions

- What was Malaysia's headline inflation rate in the latest month, and how does it compare with a year ago?
- Which state had the highest unemployment rate in the latest data?
- How has the RON95 petrol price changed over the past year?
- Berapakah jumlah penduduk Selangor mengikut data terkini?

## Configuration

All settings are environment variables; see [`.env.example`](.env.example). Key ones: `CLAUDE_MODEL`, `CLAUDE_EFFORT` (default `medium` here, since the agent plans several steps), `CLAUDE_FALLBACKS`, `EMBED_BASE_URL`, `EMBED_MODEL`, `EMBED_DIM`, `DATABASE_URL`, `TOP_K` (catalogue results per search), `RATE_LIMIT_PER_MINUTE`.

## Tests

```bash
pip install -r requirements-dev.txt
pytest -q                     # offline: mocked data.gov.my API and a scripted model
```

The agent tests replay a scripted conversation (search → query → answer) to check tool dispatch, the query budget, error handling, refusals and the step limit without calling any API.

## Project layout

```
app/
  agent.py       tool definitions + agent loop + citation tracking
  sources.py     data.gov.my client: catalogue ingest + validated live queries
  store.py       pgvector / Qdrant / in-memory adapters
  embeddings.py  OpenAI-compatible embeddings client
  llm.py         Claude client (Anthropic SDK)
  web.py, main.py, static/index.html
tests/
```

## Limitations

The agent can pick the wrong dataset or column; every answer lists the datasets it used so you can check. The 4 requests per minute API limit caps how many people can use one deployment at once.

## License

MIT for the code. Data from data.gov.my, subject to the Malaysian Government Open Data Terms of Use 1.0.
