"""HTTP entrypoint: `uvicorn app.main:app`."""
from .agent import get_engine
from .web import create_app

BRANDING = {
    "title": "DataMY Agent",
    "tagline": "Ask questions about Malaysia in plain English or Malay. The agent finds the right official "
               "dataset on data.gov.my, queries it live and shows its sources.",
    "accent": "#0b4ea2",
    "examples": [
        "What was Malaysia's headline inflation rate in the latest month, and how does it compare with a year ago?",
        "Which state had the highest unemployment rate in the latest data?",
        "How has the RON95 petrol price changed over the past year?",
        "Berapakah jumlah penduduk Selangor mengikut data terkini?",
    ],
    "filters": [{"key": "category", "label": "Category", "options": "/api/options/category"}],
    "meta_fields": ["dataset_id", "source", "frequency"],
    "stream": False,
    "footer": "Data: <a href='https://data.gov.my/data-catalogue'>data.gov.my</a> Open API. Data and information "
              "are subject to the Malaysian Government Open Data Terms of Use 1.0. Not an official government "
              "service.",
}

app = create_app(lambda: get_engine(), BRANDING, allowed_filters=("category",))


@app.get("/api/options/category")
def category_options() -> list[str]:
    return get_engine().store.distinct("category")
