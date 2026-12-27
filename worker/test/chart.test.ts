import { describe, expect, it } from "vitest";
import { pick, plan, spread, ticks } from "../public/chart.js";

const table = (columns: string[], rows: unknown[][], dates: string[] = []) => ({ columns, chart: { rows, dates } });
const DATES = ["2026-12-01", "2026-11-01", "2026-10-01"];

describe("choosing a chart", () => {
  it("draws the quoted columns of alike size over time, oldest first", () => {
    const fuel = table(["Date", "RON95", "BUDI95", "Diesel"], [["Dec", 3.37, 1.99, 4.22], ["Nov", 3.5, 1.99, 4.4], ["Oct", 4.67, 1.99, 4.9]], DATES);
    const chart: any = plan(fuel, "RON95 is RM3.37, from RM4.67 [1]. BUDI95 stays at RM1.99.");
    expect([chart.kind, chart.series.map((s: any) => s.name)]).toEqual(["line", ["RON95", "BUDI95"]]);
    expect(chart.series[0].points.map((p: any) => p.label)).toEqual(["Oct", "Nov", "Dec"]);
  });

  it("does not put columns of different size on one axis", () => {
    const cpi = table(["Date", "Index", "Yearly change"], [["Dec", 135.1, 1.6], ["Nov", 134.9, 1.4], ["Oct", 134.8, 1.3]], DATES);
    expect((plan(cpi, "Inflation was 1.6%, with the index at 135.1 and 1.4% before") as any).series.map((s: any) => s.name)).toEqual(["Yearly change"]);
  });

  it("draws a line for each of a few groups, and nothing for many", () => {
    const rows = (names: string[]) => names.flatMap((n) => DATES.map((d, i) => [d, n, i]));
    const dates = (n: number) => Array.from({ length: n }, () => DATES).flat();
    expect((plan(table(["Date", "State", "Rate"], rows(["Johor", "Kedah"]), dates(2)), "") as any).series.map((s: any) => s.name)).toEqual(["Johor", "Kedah"]);
    expect(plan(table(["Date", "State", "Rate"], rows(["A", "B", "C", "D"]), dates(4)), "")).toBeNull();
  });

  it("does not mix a figure with its change when both are rows of one column", () => {
    const rows = DATES.flatMap((d, i) => [[d, "level", [3.37, 3.47, 4.67][i]], [d, "change_weekly", [0, -0.25, -0.1][i]]]);
    const fuel = table(["Date", "Chart Type", "RON95"], rows, DATES.flatMap((d) => [d, d]));
    const names = (text: string) => (plan(fuel, text) as any).series.map((s: any) => s.name);
    expect(names("RON95 fell from RM4.67 to RM3.37 [1].")).toEqual(["level"]);
    expect(names("No figure is quoted.")).toEqual(["level"]);
    expect(names("It fell 0.25 and then 0.1 [1].")).toEqual(["change_weekly"]);
  });

  it("draws the table that the answer quotes most, or else the longest", () => {
    const short = table(["Date", "RON95"], [["Dec", 3.37], ["Nov", 3.5], ["Oct", 4.67]], DATES);
    const long = table(["Date", "RON95"], [["Dec", 3.37], ["Nov", 3.5], ["Oct", 4.67], ["Sep", 4.02]], [...DATES, "2026-09-01"]);
    const none = table(["Date", "RON95"], [["Dec", 3.37]], DATES.slice(0, 1));
    expect(pick([none, short, long], "3.37")!.table).toBe(long);
    expect(pick([long, { ...table(["Date", "Diesel"], [["Dec", 4.22], ["Nov", 4.4], ["Oct", 4.9]], DATES), url: "another dataset" }], "4.22 to 4.9")!.chart.title).toBe("Diesel");
    expect(pick([none], "3.37")).toBeNull();
  });

  it("draws no line that leaves out dates that were read", () => {
    const now = table(["Date", "RON95"], [["Dec 2026", 3.37]], ["2026-12-24"]);
    const lastYear = table(["Date", "RON95"], [["25 Dec", 2.56], ["18 Dec", 2.62], ["11 Dec", 2.64]], ["2025-12-25", "2025-12-18", "2025-12-11"]);
    const year = table(["Date", "RON95"], [["Dec 2026", 3.37], ["Oct 2026", 4.67], ["Dec 2025", 2.64]], ["2026-12-24", "2026-10-08", "2025-12-11"]);
    const text = "It rose from RM2.56 to RM3.37 [1].";
    expect(pick([now, lastYear], text)).toBeNull();
    expect(pick([now, lastYear, year], text)!.table).toBe(year);
    expect(pick([{ ...now, url: "another dataset" }, lastYear], text)!.table).toBe(lastYear);
  });

  it("compares states in one period with bars of the quoted column, largest first", () => {
    const states = table(["Date", "State", "Labour force", "Rate"], [["Q3", "Johor", 1900.5, 2.4], ["Q3", "Sabah", 2190.4, 5.8], ["Q3", "Perlis", 120, 2.8]], ["2026-07-01", "2026-07-01", "2026-07-01"]);
    expect(plan(states, "Sabah had the highest rate, 5.8% [1].")).toEqual({
      kind: "bar", title: "Rate", items: [{ label: "Sabah", value: 5.8 }, { label: "Perlis", value: 2.8 }, { label: "Johor", value: 2.4 }] });
    expect(plan(states, "No figure is quoted [2].")).toBeNull();
  });

  it("draws nothing for a few rows, for words, or for two rows of one date", () => {
    expect(plan(table(["Date", "Rate"], [["Dec", 1], ["Nov", 2]], DATES.slice(1)), "1")).toBeNull();
    expect(plan(table(["Name", "Place"], [["a", "x"], ["b", "y"], ["c", "z"]]), "")).toBeNull();
    expect(plan(table(["Date", "Rate"], [["Dec", 1], ["Dec", 2], ["Nov", 3], ["Oct", 4]], [DATES[0]!, ...DATES]), "")).toBeNull();
    expect(plan({ columns: ["Rate"] } as any, "")).toBeNull();
  });
});

describe("geometry", () => {
  it("covers the range with round steps", () => {
    expect(ticks(1.99, 4.67)).toEqual([1, 2, 3, 4, 5]);
    expect(ticks(0, 0.3)).toEqual([0, 0.1, 0.2, 0.3]);
    for (const [low, high] of [[5, 5], [0, 0], [-3, 2]]) {
      const marks = ticks(low!, high!);
      expect(marks.length > 1 && marks[0]! <= low! && marks.at(-1)! >= high!).toBe(true);
    }
  });

  it("moves labels apart in their own order", () => {
    expect(spread([50, 10, 12], 20)).toEqual([50, 10, 30]);
  });
});
