# DataMY: ask Malaysian official statistics

Ask a question about Malaysia in English or Malay. DataMY finds the right official dataset on data.gov.my, reads its rows live and answers with the figures, showing the rows it used and a link to the dataset.

**Live:** https://datamy.nifail-rag.workers.dev

Questions to try:

- What was Malaysia's headline inflation rate in the latest month, and how does it compare with a year ago?
- Which state had the highest unemployment rate in the latest data?
- How has the RON95 petrol price changed over the past year?
- Berapakah jumlah penduduk Selangor mengikut data terkini?

This is a demo and not an official government service.

## How it works

```mermaid
flowchart LR
    subgraph weekly [GitHub Actions, weekly, Python]
        A[data.gov.my catalogue] --> B[One description per dataset] --> C[Embed with bge-m3]
    end
    C --> D[(Postgres with pgvector)]
    subgraph worker [Cloudflare Worker, TypeScript]
        U[Page] --> S[Find datasets] --> M[Hosted language model] --> U
        M <--> Q[Read rows]
    end
    S <--> D
    Q <--> L[data.gov.my Open API, live]
```

- **The index holds descriptions, not figures.** For each dataset it stores what the data is about, its columns with their units and possible values, and the names of numeric codes. The figures are read from the API when you ask.
- **The first search is made in code** with your own words. The ten closest datasets, by meaning and by shared words, go to the model, which picks one, or searches again with other words. If nothing is close enough, the page says so and no model is called.
- **The model asks, the code checks.** Columns, dates, limits and filters are checked before a query is sent, and only datasets in the index can be read. A mistake goes back to the model with what is allowed.
- **A category you choose always holds.** It is applied in the search and checked again for every dataset the model asks for.
- **The newest date comes from the rows.** The catalogue's own dates are sometimes ahead of what the API serves, so the page never shows them.
- **No figure without data.** If the model answers before it has read any rows, it is sent back once to read them. If it still has none, only a plain statement that there is no data is shown.
- **Limits per question:** eight steps, three tables, eight requests to data.gov.my and two minutes. When time runs short, the model answers from the rows it has. Rows are kept for an hour in the memory of a running Worker, because the API allows only four requests a minute.
- **Answers** come from low-cost hosted models on Cloudflare Workers AI.
- **Charts are drawn from the rows, not by the model.** The page picks lines for several dates and bars for one, using the columns whose figures the answer quotes. When the rows fit neither, there is only the table.

### Datasets the API cannot serve

Some datasets on data.gov.my are marked as not available through the API. In December 2026 there were 47 of them: 43 were missing from the API and four still had an older copy. Each weekly run asks the API about these and leaves out the missing ones. The older copies stay, marked as such, because one can be the only source for a question: population by state ends in 2023 there. `population_district` is listed as available but has no rows, so it is left out too.

Checking every dataset takes nearly two hours at four requests a minute, so a normal run does not do it. Start the workflow with "check_all" to do so. The log names any other dataset without rows, to add to `KNOWN_EMPTY` in `app/sources.py`.

## Data source and licence

- [data.gov.my](https://data.gov.my/data-catalogue), Malaysia's official open data portal, through its [Open API](https://developer.data.gov.my). No key is needed.
- Data and information are subject to the Malaysian Government Open Data Terms of Use 1.0, and every answer based on data says so.
- Dataset descriptions come from the portal's public [metadata repository](https://github.com/data-gov-my/datagovmy-meta), which is MIT licensed.

## Set it up yourself

You need a [Supabase](https://supabase.com) project, a [Cloudflare](https://dash.cloudflare.com) account and Node 24.

1. **Database.** Run `db/schema.sql` in the Supabase SQL editor. It creates the table, the read functions the site uses, a daily count of questions, and a role named `rag_ingest` that can write to this table only. Give that role a login and a password of your own:
   `alter role rag_ingest login password '...';`
2. **Index.** Add these repository secrets on GitHub, then run the workflow "Update the index" from the Actions tab. It also runs every Sunday at 02:00 UTC, and takes about 15 minutes because of the API's rate limit. GitHub pauses scheduled workflows in a public repository after 60 days without a commit; the Actions tab then shows a button to turn them on again.
   - `DATABASE_URL`: the session pooler connection string (port 5432) for `rag_ingest`, in the form `postgresql://rag_ingest.<project-ref>:<password>@<pooler host>:5432/postgres`
   - `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN`: the token needs the permissions "Workers AI: Read" and, to deploy from GitHub, "Workers Scripts: Edit" and "Account Settings: Read"
   - `CLOUDFLARE_AI_TOKEN`: optional, a second token with only "Workers AI: Read". The workflow then uses it instead, so that a job that installs Python packages cannot deploy
3. **Site.** Put your project's address in `SUPABASE_URL` in `worker/wrangler.jsonc`, then:

   ```bash
   cd worker
   npm ci
   npx wrangler secret put SUPABASE_KEY   # the publishable key, not the secret one
   npm run deploy
   ```

   After this first time, a merge into `main` that changes `worker/` puts the site live by itself. Pull requests get no public preview, because an old version would stay reachable on its link.

To run it on your own machine, copy `.env.example` to `.env` for ingestion and `worker/.dev.vars.example` to `worker/.dev.vars` for the site:

```bash
pip install -r requirements.txt
python -m app.ingest
cd worker && npm run dev   # uses your Cloudflare account for the models
```

Every run reads the whole catalogue, so a dataset that is withdrawn also leaves the index. If the catalogue or the API fails, the run stops before it changes anything.

Python packages are pinned with their hashes. To change or update them, edit `requirements.in`, then run:

```bash
uv pip compile --universal --python-version 3.12 --generate-hashes --upgrade requirements.in -o requirements.txt
uv pip compile --universal --python-version 3.12 --generate-hashes --upgrade requirements-dev.in -o requirements-dev.txt
```

## Limits

Each visitor can ask five questions a minute and 10 a day, and the site answers 30 questions a day in total. The numbers are in `worker/wrangler.jsonc` and `daily` in `worker/src/index.ts`. A day starts at midnight UTC, when the free allowance of Workers AI does. The database counts the questions under a keyed hash of the visitor's address that changes every day, and does not store the address.

## Tests

```bash
pip install -r requirements-dev.txt && pytest -q
cd worker && npm ci && npm run check && npm test
```

Both run offline. The Worker tests play whole questions through with a scripted model and a pretend API, and apply `db/schema.sql` to an in-memory Postgres. Set `TEST_DATABASE_URL` to an empty Postgres with pgvector to test the Python storage code against a real one, as CI does.

## Limits

- Answers are written by a small language model. It can pick a dataset that does not fit, misread a column or get a sum wrong. The rows it read are shown so you can check them.
- The API allows four requests a minute, and all visitors share that. On a busy day some questions will fail with a message to try again.
- A question gets at most three tables of up to 150 rows, so comparisons across many datasets or long daily series do not fit.
- It answers from data.gov.my only. Statistics published elsewhere are not covered.
- For a few datasets the catalogue names columns that the rows do not have. The real ones are used once the first rows are read.

## Licence

MIT for the code. The fonts in `worker/public/fonts` have their own licence, included there. The data is subject to the terms named above.
