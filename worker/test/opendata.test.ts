import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Dataset, describe as describeDatasets } from "../src/catalogue";
import { BadQuery, buildQuery, cache, fetchRows, type Limits, type Query, readPeriod, showPeriod, tidy, toCsv, toTable, trends, unreadFigures } from "../src/opendata";
import { CPI, LABOUR, LABOUR_ROWS, LOOKUP, PEOPLE, RATES } from "./fixtures";
import { route } from "./helpers";

const sent = (dataset = LABOUR, args: Record<string, unknown> = {}) => Object.fromEntries(new URL(buildQuery(dataset, args).url).searchParams);
const refusal = (args: Record<string, unknown>, dataset = LABOUR) => {
  try {
    buildQuery(dataset, args);
  } catch (error) {
    expect(error).toBeInstanceOf(BadQuery);
    return (error as Error).message;
  }
  throw new Error("the query was accepted");
};

describe("periods", () => {
  it.each([
    ["2026-07-01", "quarterly", "Q3 2026"], ["2026-07-01", "monthly", "July 2026"], ["2026-01-01", "yearly", "2026"],
    ["2026-12-17", "weekly", "2026-12-17"], ["2026-02-01", "daily", "2026-02-01"],
    // A date that does not fit the frequency is shown as it is.
    ["2026-08-01", "quarterly", "2026-08-01"], ["2026-07-01", "yearly", "2026-07-01"], ["2026-07-15", "monthly", "2026-07-15"], ["2026", "yearly", "2026"],
  ])("shows %s in %s data as %s", (value, frequency, shown) => expect(showPeriod(value, frequency)).toBe(shown));

  it.each([
    ["2026-07-15", ["2026-07-15", "2026-07-15"]], ["2024-02", ["2024-02-01", "2024-02-29"]], ["2026", ["2026-01-01", "2026-12-31"]],
    ["Q3 2026", ["2026-07-01", "2026-09-30"]], ["November 2026", ["2026-11-01", "2026-11-30"]], ["dec 2025", ["2025-12-01", "2025-12-31"]],
    ["2026-02-30", null], ["2026-13", null], ["2026-00-01", null], ["last year", null], ["Foo 2026", null], ["", null],
  ])("reads %s", (text, expected) => expect(readPeriod(text)).toEqual(expected));
});

describe("building a query", () => {
  it("asks for the newest rows first when nothing else is said", () => {
    expect(buildQuery(LABOUR, {}).url).toBe("https://api.data.gov.my/data-catalogue/?id=lfs_qtr_state&limit=20&sort=-date");
  });

  it("keeps a ranking inside the newest period unless a date range is given", () => {
    expect(sent(LABOUR, { sort_by: "u_rate", descending: true }).sort).toBe("-date,-u_rate");
    expect(sent(LABOUR, { sort_by: "u_rate", descending: false }).sort).toBe("-date,u_rate");
    expect(sent(LABOUR, { sort_by: "u_rate", date_from: "2020-01-01" }).sort).toBe("-u_rate");
    expect(sent(LABOUR, { sort_by: "u_rate", date_to: "2024" }).sort).toBe("-date,-u_rate");
    expect(sent(LABOUR, { sort_by: "u_rate", descending: false, date_to: "2024" }).sort).toBe("-date,u_rate");
    expect(sent(LABOUR, { sort_by: "date", descending: false }).sort).toBe("date");
  });

  it("starts with the oldest rows only when the sort names the date", () => {
    expect(sent(LABOUR, { descending: false }).sort).toBe("-date");
    expect(sent(LABOUR, { descending: false, date_from: "2020" }).sort).toBe("-date");
    expect(sent(LABOUR, { sort_by: "date" }).sort).toBe("-date");
  });

  it("ignores letter case for one filter, and sends several as exact ones", () => {
    expect(sent(LABOUR, { filters: { state: "selangor" } })).toMatchObject({ ifilter: "selangor@state" });
    const two = sent(PEOPLE, { filters: { state: "Selangor", sex: "overall_sex" } });
    expect(two).toMatchObject({ filter: "Selangor@state,overall_sex@sex" });
    expect(two).not.toHaveProperty("ifilter");
  });

  it("accepts filters as JSON text, column names in any case, and the name of a code", () => {
    expect(sent(LABOUR, { filters: '{"State": "Sabah"}' }).ifilter).toBe("Sabah@state");
    expect(sent(CPI, { filters: { division: "food & beverages" } }).ifilter).toBe("01@division");
    expect(sent(CPI, { filters: { division: "01 Food & Beverages" } }).ifilter).toBe("01@division");
  });

  it("turns periods into whole date ranges", () => {
    expect(sent(LABOUR, { date_from: "2025", date_to: "Q3 2026" })).toMatchObject({ date_start: "2025-01-01@date", date_end: "2026-09-30@date" });
    expect(sent(LABOUR, { filters: { date: "Q3 2026" } })).toMatchObject({ date_start: "2026-07-01@date", date_end: "2026-09-30@date" });
  });

  it("adds the date, the filtered and the sorted columns to the chosen ones", () => {
    const columns = (args: object, dataset = LABOUR) => buildQuery(dataset, args as never).columns;
    expect(columns({ columns: ["u_rate"], filters: { state: "Sabah" }, sort_by: "lf" })).toEqual(["date", "state", "lf", "u_rate"]);
    expect(columns({ columns: "state, u_rate" })).toEqual(["date", "state", "u_rate"]);
    expect(columns({})).toEqual([]);
    // The API ignores a column it does not know, so names are checked against the rows instead.
    expect(columns({ columns: ["usd"] }, RATES)).toEqual(["date", "usd"]);
    expect(sent(LABOUR, { columns: ["u_rate"] })).not.toHaveProperty("include");
  });

  it("limits the number of rows", () => {
    expect(sent(LABOUR, { limit: 5_000 }).limit).toBe("150");
    expect(sent(LABOUR, { limit: "16" }).limit).toBe("16");
  });

  it("reads all rows since a date, and the weekly figure in force on it", () => {
    expect(sent(LABOUR, { date_from: "2025-01-01", limit: 5 })).toMatchObject({ limit: "150", date_start: "2025-01-01@date" });
    expect(sent(LABOUR, { date_from: "2025-01-01", limit: 5, sort_by: "u_rate" }).limit).toBe("5");
    expect(sent({ ...LABOUR, frequency: "weekly" }, { date_from: "2025-12-27" }).date_start).toBe("2025-12-21@date");
  });

  it("does without a date where a dataset has none", () => {
    expect(sent(LOOKUP, {})).toEqual({ id: "msic", limit: "20" });
    expect(refusal({ date_from: "2025" }, LOOKUP)).toContain("no date column");
  });

  it("accepts the columns that a placeholder in the catalogue stands for", () => {
    expect(sent(RATES, { sort_by: "usd" }).sort).toBe("-date,-usd");
    expect(refusal({ sort_by: "usd,eur@x" }, RATES)).toContain("no column");
  });

  it.each<[string, Record<string, unknown>, string]>([
    ["an unknown column", { filters: { negeri: "Sabah" } }, 'There is no column "negeri". The columns are date, state, lf, u_rate.'],
    ["a minus sign before a column", { sort_by: "-u_rate" }, 'There is no column "-u_rate"'],
    ["a parameter that does not exist", { order: "desc" }, 'There is no parameter "order"'],
    ["a list as filter value", { filters: { state: ["Sabah", "Perak"] } }, "Give one value for state"],
    ["filters that are not an object", { filters: "Sabah" }, "filters must be an object"],
    ["a value that would add a condition", { filters: { state: "Sabah@state,1@lf" } }, "cannot filter on"],
    ["a date that does not exist", { date_from: "2026-02-31" }, "date_from must be a date such as 2026-07-01"],
    ["a range that ends before it starts", { date_from: "2026", date_to: "2025" }, "date_from (2026-01-01) is after date_to (2025-12-31)."],
    ["a limit of nothing", { limit: 0 }, "limit must be a whole number from 1 to 150"],
    ["a limit in words", { limit: "all" }, "limit must be a whole number"],
  ])("refuses %s and says what is allowed", (_, args, message) => expect(refusal(args)).toContain(message));
});

describe("reading rows", () => {
  const query: Query = { url: "https://api.data.gov.my/data-catalogue/?id=lfs_qtr_state", limit: 20, columns: [], narrowedBy: [] };
  const limits = (over: Partial<Limits> = {}): Limits => ({ signal: new AbortController().signal, count: () => {}, timeLeft: () => 60_000, ...over });
  const api = (...replies: (() => Response | Promise<Response>)[]) => {
    const net = route({ "api.data.gov.my": () => (replies.length > 1 ? replies.shift()! : replies[0]!)() });
    vi.stubGlobal("fetch", net);
    return net;
  };

  beforeEach(() => {
    cache.clear();
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("returns them, and keeps them for the next hour", async () => {
    const net = api(() => Response.json(LABOUR_ROWS));
    expect(await fetchRows(query, limits())).toEqual(LABOUR_ROWS);
    expect(await fetchRows(query, limits())).toEqual(LABOUR_ROWS);
    expect(net.calls).toHaveLength(1);
    expect(net.calls[0]!.redirect).toBe("manual");
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 61 * 60 * 1000 });
    await fetchRows(query, limits());
    expect(net.calls).toHaveLength(2);
  });

  it("waits as long as a 429 asks and tries once more", async () => {
    const net = api(() => new Response("", { status: 429, headers: { "retry-after": "1" } }), () => Response.json(LABOUR_ROWS));
    const started = Date.now();
    expect(await fetchRows(query, limits())).toHaveLength(3);
    expect(Date.now() - started).toBeGreaterThan(900);
    expect(net.calls).toHaveLength(2);
  });

  it.each([["names a long wait", "60", 60_000], ["names no wait", null, 60_000], ["would take longer than there is time", "10", 5_000]])(
    "gives up on a 429 that %s", async (_, after, left) => {
      const net = api(() => new Response("", { status: 429, headers: after ? { "retry-after": after } : {} }));
      await expect(fetchRows(query, limits({ timeLeft: () => left }))).rejects.toMatchObject({ outage: true, message: expect.stringContaining("too many requests") });
      expect(net.calls).toHaveLength(1);
    });

  it.each<[string, () => Response, boolean, string]>([
    ["a dataset it does not serve", () => Response.json({ status_code: 404 }, { status: 404 }), false, "does not serve this dataset"],
    ["a dataset it lists but has no rows for", () => Response.json({ status_code: 400, details: ["`date` used in `sort` filter is an invalid column value. Valid columns: []"] }, { status: 400 }), false, "does not serve this dataset"],
    ["a server fault", () => new Response("<html>", { status: 502 }), true, "did not answer"],
    ["a refused query", () => Response.json({ status_code: 400, details: ["`x` used in `sort` filter is an invalid column value. Valid columns: ['date']"] }, { status: 400 }), false, "Valid columns: ['date']"],
    ["a redirect, which is not followed", () => new Response("", { status: 301, headers: { location: "https://elsewhere.test" } }), false, "HTTP 301"],
    ["an answer that is not JSON", () => new Response("<html>"), false, "HTTP 200"],
    ["an answer that is too large", () => new Response("x".repeat(300 * 1024)), false, "too large"],
  ])("explains %s", async (_, reply, outage, message) => {
    const net = api(reply);
    await expect(fetchRows(query, limits())).rejects.toMatchObject({ outage, message: expect.stringContaining(message) });
    expect(net.calls).toHaveLength(1);
  });

  it("reads the real columns from a refusal", async () => {
    api(() => Response.json({ status_code: 400, details: ["`index` used in `sort` filter is an invalid column value. Valid columns: ['date', 'division', 'inflation_mom', 'inflation_yoy']"] }, { status: 400 }));
    await expect(fetchRows(query, limits())).rejects.toMatchObject({ columns: ["date", "division", "inflation_mom", "inflation_yoy"] });
  });

  it("does not keep a failure", async () => {
    api(() => new Response("", { status: 500 }), () => Response.json(LABOUR_ROWS));
    await expect(fetchRows(query, limits())).rejects.toThrow();
    expect(await fetchRows(query, limits())).toHaveLength(3);
  });

  it("stops waiting for a server that does not answer", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    api(() => new Promise<Response>(() => {}));
    const outcome = expect(fetchRows(query, limits())).rejects.toMatchObject({ outage: true });
    await vi.advanceTimersByTimeAsync(20_000);
    await outcome;
  });

  it("asks for nothing once the visitor has left", async () => {
    const net = api(() => Response.json([]));
    await expect(fetchRows(query, limits({ signal: AbortSignal.abort() }))).rejects.toThrow();
    expect(net.calls).toHaveLength(0);
  });
});

describe("showing rows", () => {
  it("writes periods, tidies floats, names codes and puts the date first", () => {
    const table = toTable(PEOPLE, [{ sex: "overall_sex", date: "2023-01-01", state: "Selangor", population: 7205.299999999999 }]);
    expect(table).toMatchObject({ newest: "2023", oldest: "2023", lastDate: "2023-01-01", rows: [["2023", "overall_sex", "Selangor", 7205.3]] });
    expect(table.columns.map((c) => c.title)).toEqual(["Date", "Sex", "State", "Population ('000)"]);
    expect(toTable(CPI, [{ date: "2026-11-01", division: "01", index: 158.2 }]).rows).toEqual([["November 2026", "01 Food & Beverages", 158.2]]);
  });

  it("takes the newest period from the rows, in whatever order they come", () => {
    const rows = ["2025-07-01", "2026-04-01", "2025-10-01"].map((date) => ({ date, state: "Perak", u_rate: 3 }));
    expect(toTable(LABOUR, rows)).toMatchObject({ oldest: "Q3 2025", newest: "Q2 2026" });
  });

  it("shows only the chosen columns when the rest is the same in every row", () => {
    const rows = LABOUR_ROWS.map((row) => ({ ...row, state: "Sabah" }));
    expect(toTable(LABOUR, rows, ["date", "u_rate"]).rows[0]).toEqual(["Q3 2026", 5.8]);
  });

  it("adds a text column that tells rows apart, so one state cannot pass for the country", () => {
    expect(toTable(LABOUR, LABOUR_ROWS, ["date", "u_rate"]).rows).toEqual([["Q3 2026", "Sabah", 5.8], ["Q3 2026", "Kelantan", 3.7], ["Q3 2026", "Selangor", 2.1]]);
    const fuel = [{ date: "2026-12-17", series_type: null, ron95: 1 }, { date: "2026-12-17", series_type: "level", ron95: 3.37 }, { date: "2026-12-17", series_type: "change_weekly", ron95: -0.05 }];
    expect(toTable({ ...LABOUR, columns: [LABOUR.columns[0]!] }, fuel, ["date", "ron95"]).columns.map((c) => c.name)).toEqual(["date", "series_type", "ron95"]);
  });

  it("shows columns the catalogue does not list, and leaves empty cells empty", () => {
    const table = toTable(LABOUR, [{ date: "2026-07-01", state: null, extra: true }]);
    expect(table.columns.map((c) => c.name)).toEqual(["date", "state", "extra"]);
    expect(table.rows).toEqual([["Q3 2026", "", "true"]]);
  });

  it.each([[0.1 + 0.2, 0.3], [-0.04999999999999982, -0.05], [36_057_300, 36_057_300], [1234567.891, 1234567.891]])("tidies %d", (raw, clean) => expect(tidy(raw)).toBe(clean));

  it("cuts CSV between rows and counts what is left out", () => {
    const table = toTable(LABOUR, LABOUR_ROWS);
    expect(toCsv(table, 1_000)).toEqual({ left: 0, text: "date,state,lf,u_rate\nQ3 2026,Sabah,2190.4,5.8\nQ3 2026,Kelantan,812.3,3.7\nQ3 2026,Selangor,3905.1,2.1" });
    expect(toCsv(table, 60)).toEqual({ left: 2, text: "date,state,lf,u_rate\nQ3 2026,Sabah,2190.4,5.8" });
  });

  it("quotes cells that hold commas or quotes, and keeps them on one line", () => {
    expect(toCsv(toTable(LOOKUP, [{ digits: 2, desc_en: 'Crops, "animals"\nand hunting' }]), 500).text).toBe('digits,desc_en\n2,"Crops, ""animals"" and hunting"');
  });
});

describe("describing datasets to the model", () => {
  it("gives the id, columns, units and codes, and warns about old copies", () => {
    const text = describeDatasets([{ ref: 1, dataset: PEOPLE }, { ref: 2, dataset: CPI }, { ref: 3, dataset: { ...CPI, dataset_id: "cpi_core" } }]);
    expect(text).toContain("[1] population_state: Population Table: States");
    expect(text).toContain("- population: Population ('000). Thousands of people");
    expect(text).toContain("Old copy that is no longer updated");
    expect(text).toContain("Codes: 01 Food & Beverages, 02 Alcoholic Beverages & Tobacco");
    expect(text).toContain("Codes: as in [2]");
  });
});

describe("how figures moved", () => {
  const FUEL = { ...LABOUR, frequency: "WEEKLY", columns: ["date", "series_type", "ron95"].map((name) => ({ name, title: name, about: "" })) } as Dataset;
  const week = (date: string, series_type: string, ron95: number | null) => ({ date, series_type, ron95 });
  it("is worked out from the oldest to the newest row, for each kind of row", () => {
    const rows = [week("2026-12-24", "level", 3.37), week("2026-12-24", "change", 0), week("2026-10-08", "level", 4.67), week("2026-10-08", "change", 0.15),
      week("2025-12-25", "level", 2.56), week("2025-12-25", "change", 0)];
    const lines = trends(toTable(FUEL, rows));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^ron95 for level ROSE by 0\.81, from 2\.56 \(.+\) to 3\.37 \(.+\)\. Highest 4\.67 \(.+\), lowest 2\.56/);
    expect(lines[1]).toMatch(/^ron95 for change is the same, 0, in /);
  });
  it("says that a figure fell, and skips gaps", () => {
    const [line] = trends(toTable(FUEL, [week("2026-03-05", "level", null), week("2026-02-05", "level", 2), week("2026-01-01", "level", 3)]));
    expect(line).toMatch(/^ron95 FELL by 1, from 3 /);
  });
  it("is left out for one date, and for rows of one date that nothing tells apart", () => {
    expect(trends(toTable(FUEL, [week("2026-01-01", "level", 3), week("2026-01-01", "change", 1)]))).toEqual([]);
    expect(trends(toTable(FUEL, [week("2026-02-05", "level", 3), week("2026-01-01", "level", 1), week("2026-01-01", "level", 2)]))).toEqual([]);
  });
});

describe("figures that were not read", () => {
  const table = toTable(LABOUR, [{ date: "2026-07-01", state: "Sabah", lf: 2190.4, u_rate: 5.8 }, { date: "2026-04-01", state: "Sabah", lf: 2150, u_rate: 6.25 }]);
  it("are found among figures from the rows, their differences and changes in percent", () => {
    expect(unreadFigures("5.8% [1], down 0.45 from 6.25, or 6.3 rounded. The labour force is 2,190.4, up 1.9% or 40.4.", [table])).toEqual([]);
    expect(unreadFigures("It was 3.12 a year ago and is 5.8 in Q3 2026 [1].", [table])).toEqual(["3.12"]);
    expect(unreadFigures("Three states, 16 rows, 2026.", [])).toEqual([]);
  });
});
