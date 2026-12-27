// The data.gov.my Open API: checked queries in, plain rows out. https://developer.data.gov.my/request-query
import { dateColumn, type Dataset } from "./catalogue";

const API = "https://api.data.gov.my/data-catalogue/";
/** Enough for a year of weekly figures when each week also has a row for its change. */
export const MAX_ROWS = 150;
const DEFAULT_ROWS = 20;
const MAX_BYTES = 256 * 1024;
const TIMEOUT_MS = 20_000;
const LONGEST_WAIT_S = 15;
const CACHE_MS = 60 * 60 * 1000;
const CACHE_SIZE = 30;

export type Row = Record<string, unknown>;

/** A query the API would refuse. The message tells the model what to change. */
export class BadQuery extends Error {}
/** The API did not deliver. `outage` means that data.gov.my itself is at fault, not the question. */
export class SourceError extends Error {
  /** The dataset's real columns, when the API named them. */
  constructor(message: string, readonly outage = false, readonly columns: string[] = []) {
    super(message);
  }
}

// --- periods --------------------------------------------------------------------------------
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const iso = (year: number, month: number, day: number) => new Date(Date.UTC(year, month - 1, day)).toISOString().slice(0, 10);

/** The API writes a period as its first day. "2026-07-01" becomes "Q3 2026", "July 2026" or "2026". */
export function showPeriod(value: string, frequency = ""): string {
  const [, year, month, day] = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value) ?? [];
  if (!year || day !== "01") return value;
  if (frequency === "yearly" && month === "01") return year;
  if (frequency === "quarterly" && Number(month) % 3 === 1) return `Q${(Number(month) + 2) / 3} ${year}`;
  if (frequency === "monthly") return `${MONTHS[Number(month) - 1]} ${year}`;
  return value;
}

/** The first and last day of a period, in any of the forms that showPeriod writes, or null. */
export function readPeriod(text: string): [string, string] | null {
  const value = text.trim();
  const span = (year: number, month: number, months: number): [string, string] => [iso(year, month, 1), iso(year, month + months, 0)];
  let m = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/.exec(value);
  if (m) {
    const [year, month, day] = [Number(m[1]), Number(m[2] ?? 1), Number(m[3] ?? 1)];
    if (month < 1 || month > 12 || iso(year, month, day) !== `${m[1]}-${m[2] ?? "01"}-${m[3] ?? "01"}`) return null;
    return m[3] ? [value, value] : span(year, month, m[2] ? 1 : 12);
  }
  m = /^Q([1-4])[ -](\d{4})$/i.exec(value) ?? null;
  if (m) return span(Number(m[2]), Number(m[1]) * 3 - 2, 3);
  m = /^([a-z]{3,9}) (\d{4})$/i.exec(value);
  const month = m ? MONTHS.findIndex((name) => name.toLowerCase().startsWith(m[1]!.toLowerCase())) : -1;
  return month < 0 ? null : span(Number(m![2]), month + 1, 1);
}

// --- queries --------------------------------------------------------------------------------
export interface Query {
  url: string;
  limit: number;
  /** Columns to show, or none for all. The API ignores names it does not know, so all columns are fetched and
   *  these are picked, and checked, afterwards. */
  columns: string[];
  /** Columns the rows were narrowed by, so that a query without rows can be explained. */
  narrowedBy: string[];
  /** The first date that was asked for, or "". */
  since: string;
}
/** The day some days before a date such as 2026-01-01. */
export const daysBefore = (date: string, days: number) => new Date(Date.parse(date) - days * 86_400_000).toISOString().slice(0, 10);
const PARAMETERS = ["dataset_id", "filters", "date_from", "date_to", "sort_by", "descending", "columns", "limit"];
const given = (value: unknown) => value !== undefined && value !== null && value !== "";

/** Turns the model's arguments into an API address, or throws a BadQuery that says what is wrong. */
export function buildQuery(dataset: Dataset, args: Record<string, unknown>): Query {
  const unknown = Object.keys(args).filter((key) => !PARAMETERS.includes(key));
  if (unknown.length) throw new BadQuery(`There is no parameter "${unknown[0]}". The parameters are ${PARAMETERS.join(", ")}.`);
  const column = columnFinder(dataset);
  const date = dateColumn(dataset);
  const filters: [string, string][] = [];
  let [from, to, since] = ["", "", ""];

  for (const [name, value] of Object.entries(readFilters(args.filters))) {
    const col = column(name);
    if (!["string", "number", "boolean"].includes(typeof value)) {
      throw new BadQuery(`Give one value for ${col}. To compare several, leave ${col} out of filters and pick the rows yourself.`);
    }
    const text = codeFor(dataset, String(value).trim());
    if (col === date) [from, to] = period(col, text);
    else if (/[@,]/.test(text)) throw new BadQuery(`The API cannot filter on "${text}" because of its comma or @. Leave ${col} out of filters.`);
    else filters.push([col, text]);
  }
  if (given(args.date_from) || given(args.date_to)) {
    if (!date) throw new BadQuery("This dataset has no date column, so leave out date_from and date_to.");
    if (given(args.date_from)) {
      [from] = period("date_from", String(args.date_from));
      since = from;
      // A weekly figure holds for the days after it, so the one in force on a day can be six days older.
      if (dataset.frequency?.toLowerCase() === "weekly") from = daysBefore(from, 6);
    }
    if (given(args.date_to)) [, to] = period("date_to", String(args.date_to));
  }
  if (from && to && from > to) throw new BadQuery(`date_from (${from}) is after date_to (${to}).`);

  const sortBy = given(args.sort_by) ? column(String(args.sort_by)) : date;
  const sign = args.descending === false || args.descending === "false" ? "" : "-";
  // Old rows on top read like the latest figures. So the newest period comes first, unless the model sorts by
  // date itself or ranks everything since a date.
  const newestFirst = date && (given(args.sort_by) ? sortBy !== date && !from : true);
  const sort = [newestFirst && `-${date}`, given(args.sort_by) && `${sign}${sortBy}`].filter(Boolean).join(",");
  // Rows come newest first, so a small limit would cut off the start that was asked for.
  const limit = since && !given(args.sort_by) ? Math.max(readLimit(args.limit), MAX_ROWS) : readLimit(args.limit);

  const params = new URLSearchParams({ id: dataset.dataset_id, limit: String(limit) });
  // ifilter ignores upper and lower case but takes a single condition.
  if (filters.length) params.set(filters.length === 1 ? "ifilter" : "filter", filters.map(([col, value]) => `${value}@${col}`).join(","));
  if (from) params.set("date_start", `${from}@${date}`);
  if (to) params.set("date_end", `${to}@${date}`);
  if (sort) params.set("sort", sort);
  const filtered = filters.map(([col]) => col);
  const chosen = readColumns(args.columns);
  return {
    url: `${API}?${params}`,
    limit,
    columns: chosen.length ? [...new Set([date, ...filtered, sortBy, ...chosen])].filter((c) => c !== undefined) : [],
    narrowedBy: [...filtered, ...(from || to ? [date!] : [])],
    since,
  };
}

/** The newest rows of some columns, to show which values exist. */
export function sampleQuery(dataset: Dataset, columns: string[]): Query {
  const date = dateColumn(dataset);
  const params = new URLSearchParams({ id: dataset.dataset_id, limit: String(MAX_ROWS) });
  if (date) params.set("sort", `-${date}`);
  params.set("include", [...new Set([...(date ? [date] : []), ...columns])].join(","));
  return { url: `${API}?${params}`, limit: MAX_ROWS, columns: [], narrowedBy: [], since: "" };
}

/** Rows are shown as "01 Food & Beverages", while the API knows only "01". */
function codeFor({ codes = {} }: Dataset, value: string): string {
  const asked = value.toLowerCase();
  return Object.keys(codes).find((code) => [codes[code]!, `${code} ${codes[code]}`].some((name) => name.toLowerCase() === asked)) ?? value;
}

function columnFinder({ columns }: Dataset) {
  const names = columns.map((c) => c.name).filter((name) => !name.startsWith("<"));
  const open = names.length < columns.length; // "<currency_code>" stands for many columns
  return (asked: string): string => {
    const name = names.find((n) => n.toLowerCase() === asked.trim().toLowerCase());
    if (name) return name;
    if (open && /^\w{1,40}$/.test(asked)) return asked;
    throw new BadQuery(`There is no column "${asked}". The columns are ${names.join(", ")}.`);
  };
}

function readFilters(value: unknown): Record<string, unknown> {
  if (!given(value)) return {};
  let filters = value;
  if (typeof value === "string") {
    try {
      filters = JSON.parse(value);
    } catch {
      filters = null;
    }
  }
  if (!filters || typeof filters !== "object" || Array.isArray(filters)) {
    throw new BadQuery('filters must be an object of columns and values, such as {"state": "Selangor"}.');
  }
  return filters as Record<string, unknown>;
}

const readColumns = (value: unknown): string[] =>
  (Array.isArray(value) ? value.map(String) : given(value) ? String(value).split(",") : []).map((name) => name.trim()).filter(Boolean);

function readLimit(value: unknown): number {
  if (!given(value)) return DEFAULT_ROWS;
  const limit = Number(value);
  if (!Number.isInteger(limit) || limit < 1) throw new BadQuery(`limit must be a whole number from 1 to ${MAX_ROWS}.`);
  return Math.min(limit, MAX_ROWS);
}

function period(name: string, text: string): [string, string] {
  const found = readPeriod(text);
  if (!found) throw new BadQuery(`${name} must be a date such as 2026-07-01, not "${text}". Leave it out to get the newest rows first.`);
  return found;
}

// --- requests -------------------------------------------------------------------------------
/** The API allows few requests a minute, so rows are kept for an hour while this Worker instance lives. */
export const cache = new Map<string, { at: number; rows: Row[] }>();

export interface Limits {
  signal: AbortSignal;
  /** Called before each request. Throws when this question has used up its requests. */
  count(): void;
  /** Milliseconds left for reading data. */
  timeLeft(): number;
}

export async function fetchRows({ url, limit }: Query, limits: Limits): Promise<Row[]> {
  const kept = cache.get(url);
  if (kept && Date.now() - kept.at < CACHE_MS) return kept.rows;
  let resp = await request(url, limits);
  if (resp.status === 429) {
    const wait = Number(resp.headers.get("retry-after") ?? NaN);
    if (!(wait <= LONGEST_WAIT_S) || wait * 1000 > limits.timeLeft()) throw busy();
    await new Promise((done) => setTimeout(done, wait * 1000));
    resp = await request(url, limits);
  }
  if (resp.status === 429) throw busy();
  // A dataset without rows has no columns either, so the API refuses to sort it.
  if (resp.status === 404 || (resp.status === 400 && resp.text.includes("Valid columns: []"))) throw new SourceError("The API does not serve this dataset. Choose another one.");
  if (resp.status >= 500 || resp.status < 200) throw silent();
  let body: unknown;
  try {
    body = JSON.parse(resp.text);
  } catch {
    body = null;
  }
  if (resp.status !== 200 || !Array.isArray(body)) {
    const details = String((body as { details?: unknown } | null)?.details ?? `HTTP ${resp.status}`);
    const columns = /Valid columns: \[(.+?)\]/.exec(details)?.[1]!.match(/(?<=')[^',][^']*(?=')/g);
    throw new SourceError(`The API refused the query: ${details.slice(0, 600)}`, false, columns ?? []);
  }
  const rows = body.filter((row): row is Row => !!row && typeof row === "object").slice(0, limit);
  if (cache.size >= CACHE_SIZE) cache.delete(cache.keys().next().value!);
  cache.set(url, { at: Date.now(), rows });
  return rows;
}

const busy = () => new SourceError("data.gov.my is getting too many requests, so these rows cannot be read now. Use the rows you already have, or say that the data could not be read.", true);
const silent = () => new SourceError("data.gov.my did not answer. Try once more. If that fails too, use the rows you already have, or say that the data could not be read.", true);

async function request(url: string, { signal, count, timeLeft }: Limits): Promise<{ status: number; headers: Headers; text: string }> {
  if (signal.aborted) throw silent();
  count();
  const control = new AbortController();
  const stop = () => control.abort();
  signal.addEventListener("abort", stop);
  const timer = setTimeout(stop, Math.max(1, Math.min(TIMEOUT_MS, timeLeft())));
  const stopped = new Promise<never>((_, reject) => control.signal.addEventListener("abort", () => reject(silent())));
  try {
    return await Promise.race([stopped, (async () => {
      // A redirect could lead anywhere, so it is not followed.
      const resp = await fetch(url, { headers: { accept: "application/json", "user-agent": "datamy/1.0" }, redirect: "manual", signal: control.signal });
      return { status: resp.status, headers: resp.headers, text: await readText(resp) };
    })()]);
  } catch (error) {
    if (error instanceof SourceError) throw error;
    console.error("data.gov.my request failed", String(error));
    throw silent();
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
  }
}

async function readText(resp: Response): Promise<string> {
  const decoder = new TextDecoder();
  let [text, size] = ["", 0];
  for await (const part of (resp.body ?? []) as AsyncIterable<Uint8Array>) {
    size += part.byteLength;
    if (size > MAX_BYTES) throw new SourceError("That answer is too large. Ask for a smaller limit.");
    text += decoder.decode(part, { stream: true });
  }
  return text + decoder.decode();
}

// --- rows as people and models read them ------------------------------------------------------
export type Cell = string | number;
export interface Table {
  columns: { name: string; title: string }[];
  rows: Cell[][];
  /** The oldest and newest period in the rows, as people write them. */
  oldest?: string;
  newest?: string;
  /** The date of each row as the API writes it, for a chart. Empty without a date column. */
  dates: string[];
  /** The newest date as the API writes it, for comparing. Empty without a date column. */
  lastDate: string;
}

/** 0.1 + 0.2 is stored as 0.30000000000000004. Ten digits are more than any published figure has. */
export const tidy = (value: number): number => (Number.isInteger(value) ? value : Number(value.toPrecision(10)));

/** The dataset with the columns it really has. For a few datasets the catalogue names others. */
export function withColumns(dataset: Dataset, names: Iterable<string>): Dataset {
  const present = new Set(names);
  const known = dataset.columns.filter((c) => present.delete(c.name));
  return { ...dataset, columns: [...known, ...[...present].map((name) => ({ name, title: name, about: "" }))] };
}

export const columnsOf = (rows: Row[]): Set<string> => new Set(rows.flatMap(Object.keys));

/** All columns, or those in `chosen` plus every text column whose value differs between the rows. Without
 *  that, one state's rate can pass for the national one. */
export function toTable(dataset: Dataset, rows: Row[], chosen: string[] = []): Table {
  const date = dateColumn(dataset);
  const differs = (name: string) => rows.some((row) => typeof row[name] === "string") && rows.some((row) => row[name] !== rows[0]![name]);
  const columns = withColumns(dataset, columnsOf(rows)).columns
    .filter((c) => !chosen.length || chosen.includes(c.name) || differs(c.name)).map(({ name, title }) => ({ name, title }));
  columns.sort((a, b) => Number(b.name === date) - Number(a.name === date));
  const cell = (name: string, value: unknown): Cell => {
    if (typeof value === "number") return tidy(value);
    if (typeof value !== "string") return value === null || value === undefined ? "" : JSON.stringify(value);
    if (name === date) return showPeriod(value, dataset.frequency);
    const label = dataset.codes?.[value];
    return label ? `${value} ${label}` : value;
  };
  const dates = date ? rows.map((row) => row[date]).filter((v): v is string => typeof v === "string").sort() : [];
  return {
    columns,
    rows: rows.map((row) => columns.map(({ name }) => cell(name, row[name]))),
    dates: date ? rows.map((row) => String(row[date] ?? "")) : [],
    lastDate: dates.at(-1) ?? "",
    ...(dates.length ? { oldest: showPeriod(dates[0]!, dataset.frequency), newest: showPeriod(dates.at(-1)!, dataset.frequency) } : {}),
  };
}

const MAX_TRENDS = 8;

/** How each figure moved from the oldest to the newest row, in words. Rows come newest first, and a model that
 *  reads them from the top says that a price fell when it rose. So the direction is worked out here. */
export function trends({ columns, rows, dates }: Table): string[] {
  if (new Set(dates).size < 2) return [];
  const order = rows.map((row, i) => ({ row, date: dates[i]! })).sort((a, b) => a.date.localeCompare(b.date));
  const texts = columns.map((_, i) => i).slice(1).filter((i) => rows.some((row) => typeof row[i] === "string" && row[i] !== ""));
  const kinds = texts.filter((i) => rows.some((row) => row[i] !== rows[0]![i]));
  const groups = new Map<string, typeof order>();
  for (const one of order) {
    const key = kinds.map((i) => one.row[i]).join(", ");
    groups.set(key, [...(groups.get(key) ?? []), one]);
  }
  const lines: string[] = [];
  for (const [name, all] of groups) {
    if (new Set(all.map((one) => one.date)).size !== all.length) return []; // rows of one date that nothing tells apart
    columns.forEach((column, i) => {
      if (i === 0 || texts.includes(i)) return;
      const points = all.filter(({ row }) => typeof row[i] === "number").map(({ row }) => ({ value: row[i] as number, when: row[0] }));
      if (points.length < 2) return;
      const [first, last] = [points[0]!, points.at(-1)!];
      const by = tidy(Math.abs(last.value - first.value));
      const [high, low] = [points.reduce((a, b) => (b.value > a.value ? b : a)), points.reduce((a, b) => (b.value < a.value ? b : a))];
      const moved = by === 0 ? `is the same, ${last.value}, in ${first.when} and ${last.when}`
        : `${last.value > first.value ? "ROSE" : "FELL"} by ${by}, from ${first.value} (${first.when}) to ${last.value} (${last.when})`;
      lines.push(`${column.name}${name && ` for ${name}`} ${moved}. Highest ${high.value} (${high.when}), lowest ${low.value} (${low.when}).`);
    });
  }
  return lines.length > MAX_TRENDS ? [] : lines;
}

/** The figures with decimals in a text that are neither in the rows nor the difference or percentage change of
 *  two of them. Whole numbers are left out, as they are mostly dates and counts. */
export function unreadFigures(text: string, tables: Table[]): string[] {
  const figures = new Set((text.replace(/\[[\d,\s\u2013-]+\]/g, "").match(/\d[\d,]*\.\d+/g) ?? []));
  if (!figures.size) return [];
  const columns = tables.flatMap(({ columns: names, rows }) => names.map((_, i) => [...new Set(rows.map((row) => row[i]).filter((v) => typeof v === "number"))]));
  const inText = tables.map(({ rows }) => rows.map((row) => row.filter((v) => typeof v === "string").join(" ")).join(" ")).join(" ");
  return [...figures].filter((figure) => {
    const value = Number(figure.replace(/,/g, ""));
    const half = 0.5 / 10 ** (figure.length - figure.indexOf(".") - 1) + 1e-9;
    const near = (n: number) => Math.abs(Math.abs(n) - value) <= half;
    if (inText.includes(figure) || columns.some((values) => values.some(near))) return false;
    return !columns.some((values) => values.some((a) => values.some((b) => near(a - b) || (b !== 0 && near(((a - b) / b) * 100)))));
  });
}

const csvCell = (cell: Cell) => (/[",\n]/.test(String(cell)) ? `"${String(cell).replace(/"/g, '""').replace(/\s+/g, " ")}"` : String(cell));

/** Whole rows only, up to a size. `left` is how many did not fit. */
export function toCsv({ columns, rows }: Table, maxChars: number): { text: string; left: number } {
  const lines = [columns.map((c) => c.name).join(",")];
  let size = lines[0]!.length;
  for (const row of rows) {
    const line = row.map(csvCell).join(",");
    size += line.length + 1;
    if (size > maxChars && lines.length > 1) break;
    lines.push(line);
  }
  return { text: lines.join("\n"), left: rows.length - (lines.length - 1) };
}
