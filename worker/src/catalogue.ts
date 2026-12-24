// The index: what each data.gov.my dataset holds. app/sources.py writes these fields.
import { relevant, rpc, vectorText } from "./core/db";
import { embedTexts } from "./core/embed";
import type { Env, Filters, Hit } from "./core/types";

export const TABLE = "datagovmy_catalogue";
/** Datasets less similar to the question than this are not offered. Related texts score about 0.5 to 0.85. */
export const RELEVANCE_FLOOR = 0.4;
const RESULTS = 10;

export interface Column {
  name: string;
  title: string;
  /** "date", or the unit and meaning of a figure, or the values a text column can hold. */
  about: string;
}
export interface Dataset {
  dataset_id: string;
  title: string;
  url: string;
  category: string;
  agency?: string;
  frequency?: string;
  geography?: string;
  about?: string;
  columns: Column[];
  /** Names of numeric codes used in the rows, such as "01": "Food & Beverages". */
  codes?: Record<string, string>;
  /** How far the data goes according to the catalogue, which is sometimes wrong. It helps the model choose a
   *  dataset and is never shown: the page takes the newest date from the rows. */
  data_to?: string;
  /** The API stopped updating this dataset and still serves the rows it had. */
  old_copy?: boolean;
}

export async function searchCatalogue(env: Env, query: string, filters: Filters): Promise<Hit[]> {
  const [vector] = await embedTexts(env, [query]);
  return relevant(await rpc<Hit[]>(env, `${TABLE}_search`, { query_embedding: vectorText(vector!), query_text: query, match_count: RESULTS, filter: filters }), RELEVANCE_FLOOR);
}

export const getDataset = (env: Env, id: string) => rpc<Dataset | null>(env, `${TABLE}_get`, { dataset_id: id });

/** The column that says which period a row is for. */
export const dateColumn = ({ columns }: Dataset): string | undefined =>
  (columns.find((c) => c.name === "date") ?? columns.find((c) => c.about === "date"))?.name;

const listCodes = (codes: Record<string, string>) => Object.entries(codes).sort().map(([code, name]) => `${code} ${name}`).join(", ");

/** What the model reads about datasets. Code lists that several datasets share are written once. */
export function describe(datasets: { ref: number; dataset: Dataset }[]): string {
  const codesSeen = new Map<string, number>();
  return datasets.map(({ ref, dataset: d }) => {
    const codes = listCodes(d.codes ?? {});
    const same = codesSeen.get(codes);
    if (codes && !same) codesSeen.set(codes, ref);
    return [
      `[${ref}] ${d.dataset_id}: ${d.title}`,
      d.about !== d.title && d.about,
      [d.frequency, d.geography, d.data_to && `listed up to ${d.data_to}`].filter(Boolean).join("; "),
      d.old_copy && "Old copy that is no longer updated: use it only if no other dataset fits.",
      ...d.columns.map((c) => (c.about === "date" ? `- ${c.name}` : `- ${c.name}: ${[c.title, c.about].filter(Boolean).join(". ")}`)),
      codes && (same ? `Codes: as in [${same}]` : `Codes: ${codes}`),
    ].filter(Boolean).join("\n");
  }).join("\n\n");
}
