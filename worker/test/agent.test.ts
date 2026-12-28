import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { asksForDatasets, statesFigures } from "../src/agent";
import type { Dataset } from "../src/catalogue";
import app from "../src/index";
import { details } from "../public/site.js";
import { cache } from "../src/opendata";
import { CPI, LABOUR, LABOUR_ROWS, PEOPLE } from "./fixtures";
import { ask, ctx, events, fakeAi, fakeEnv, route } from "./helpers";

const QUESTION = "Which state had the highest unemployment rate in the latest data?";
const TERMS = "Data and information are subject to the Malaysian Government Open Data Terms of Use 1.0.";

// --- a scripted model -----------------------------------------------------------------------
let ids = 0;
const call = (name: string, args: unknown) => ({ id: `call_${++ids}`, type: "function", function: { name, arguments: typeof args === "string" ? args : JSON.stringify(args) } });
const read = (dataset_id: string, args: object = {}) => call("query_dataset", { dataset_id, ...args });
const use = (...tool_calls: object[]) => ({ choices: [{ message: { content: null, tool_calls }, finish_reason: "tool_calls" }] });
const say = (content: string, finish_reason = "stop") => ({ choices: [{ message: { content }, finish_reason }] });

/** Plays the given turns in order and repeats the last one. Keeps a copy of what the model was sent. */
function script(...turns: (object | (() => unknown))[]) {
  const seen: { messages: any[]; tool_choice: string }[] = [];
  const ai = fakeAi((input) => {
    const turn = turns[Math.min(seen.length, turns.length - 1)]!;
    seen.push(structuredClone(input));
    return typeof turn === "function" ? turn() : turn;
  });
  return { ...ai, seen };
}

const realTimeout = setTimeout; // the tests about time replace it
const realPause = () => new Promise((done) => realTimeout(done, 1));

// --- a pretend index and a pretend data.gov.my --------------------------------------------------
const asHit = (dataset: Dataset, score = 0.7) => ({ id: dataset.dataset_id, content: "", metadata: dataset, score });
interface World {
  search?: (filter: Record<string, string>) => unknown[];
  get?: (id: string) => Dataset | null;
  data?: (url: URL) => Response | Promise<Response>;
  chunks?: number;
}
function world({ search = () => [asHit(LABOUR)], get = () => null, data = () => Response.json(LABOUR_ROWS), chunks = 368 }: World = {}) {
  const net = route({
    "db.test": async (req) => {
      const body: any = await req.json();
      if (req.url.endsWith("_search")) return Response.json(search(body.filter));
      if (req.url.endsWith("_get")) return Response.json(get(body.dataset_id));
      return Response.json({ chunks, documents: chunks, updated_at: null });
    },
    "api.data.gov.my": (req) => data(new URL(req.url)),
  });
  vi.stubGlobal("fetch", net);
  return { reads: () => net.calls.filter((c) => c.url.includes("api.data.gov.my")).map((c) => new URL(c.url)) };
}

async function run(ai: ReturnType<typeof script>, body: object = {}, background = ctx()) {
  const resp = await app.fetch!(ask({ question: QUESTION, ...body }) as never, fakeEnv({ AI: ai }), background);
  const list = await events(resp);
  await Promise.all(background.waiting);
  return { list, of: (type: string) => list.filter((e) => e.type === type), last: list.at(-1) };
}
/** What the tools answered, as the model read it on a turn. */
const toolResults = (turn: { messages: any[] }) => turn.messages.filter((m) => m.role === "tool").map((m) => m.content);

beforeEach(() => {
  cache.clear();
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("a question that goes well", () => {
  it("shows the steps, the rows and the source, and ends with the answer", async () => {
    const { reads } = world({ search: () => [asHit(LABOUR), asHit(CPI, 0.5)] });
    const ai = script(use(read("lfs_qtr_state", { sort_by: "u_rate", descending: true, limit: 16 })), say("Sabah had the highest rate, 5.8% in Q3 2026 [1]."));
    const { list, of } = await run(ai);

    expect(list.map((e) => e.type)).toEqual(["step", "sources", "step", "step", "table", "sources", "step", "text", "done"]);
    expect(of("step").map((e) => e.text)).toEqual(["Looking for a dataset that fits", "Choosing between 2 datasets",
      "Reading Quarterly Principal Labour Force Statistics by State", "Working out the answer"]);
    expect(of("table")).toEqual([{
      type: "table", title: LABOUR.title, url: LABOUR.url, note: "The 3 rows read, newest Q3 2026.",
      columns: ["Date", "State", "Labour Force Size", "Unemployment Rate"],
      rows: [["Q3 2026", "Sabah", 2190.4, 5.8], ["Q3 2026", "Kelantan", 812.3, 3.7], ["Q3 2026", "Selangor", 3905.1, 2.1]],
      chart: { rows: of("table")[0].rows, dates: ["2026-07-01", "2026-07-01", "2026-07-01"] },
    }]);
    const [before, after] = of("sources").map((e) => e.sources);
    expect(before.map((s: any) => [s.id, s.read_to])).toEqual([[1, null], [2, null]]);
    expect(after[0]).toEqual({ id: 1, title: LABOUR.title, url: LABOUR.url, snippet: LABOUR.about, agency: "DOSM", frequency: "quarterly", old_copy: false, read_to: "Q3 2026" });
    expect(of("text")).toEqual([{ type: "text", text: `Sabah had the highest rate, 5.8% in Q3 2026 [1].\n\nSource: data.gov.my [1]. ${TERMS}` }]);
    expect(list.at(-1)).toEqual({ type: "done", stop_reason: "stop" });
    expect(reads().map((u) => u.searchParams.get("sort"))).toEqual(["-date,-u_rate"]);
  });

  it("gives the model the datasets found for the visitor's own words, then compact rows", async () => {
    world();
    const ai = script(use(read("lfs_qtr_state")), say("Sabah, 5.8% [1]."));
    await run(ai);
    const [first, second] = ai.seen;
    expect(first!.messages.map((m) => m.role)).toEqual(["system", "user"]);
    expect(first!.messages[1].content).toContain("[1] lfs_qtr_state: Quarterly Principal Labour Force Statistics by State");
    expect(first!.messages[1].content).toContain("- u_rate: Unemployment Rate. Ratio of unemployed to labour force size");
    expect(first!.messages[1].content).toMatch(new RegExp(`Question: ${QUESTION.replace("?", "\\?")}$`));
    expect(second!.messages.map((m) => m.role)).toEqual(["system", "user", "assistant", "tool"]);
    expect(second!.messages[3].tool_call_id).toBe(second!.messages[2].tool_calls[0].id);
    expect(toolResults(second!)).toEqual(["Rows of [1] lfs_qtr_state: 3, from Q3 2026 to Q3 2026.\ndate,state,lf,u_rate\nQ3 2026,Sabah,2190.4,5.8\nQ3 2026,Kelantan,812.3,3.7\nQ3 2026,Selangor,3905.1,2.1"]);
  });

  it("answers several tool calls in one turn, each with its own result", async () => {
    world({ search: () => [asHit(LABOUR), asHit(CPI)], data: (url) => Response.json(url.searchParams.get("id") === "cpi_headline" ? [{ date: "2026-11-01", division: "overall", index: 138.4 }] : LABOUR_ROWS) });
    const calls = [read("lfs_qtr_state"), read("cpi_headline", { filters: { division: "overall" } })];
    const ai = script(use(...calls), say("Both [1][2]."));
    const { of } = await run(ai);
    expect(ai.seen[1]!.messages.filter((m) => m.role === "tool").map((m) => m.tool_call_id)).toEqual(calls.map((c) => c.id));
    expect(of("table")).toHaveLength(2);
    expect(of("text")[0].text).toContain("Source: data.gov.my [1][2].");
  });

  it("shows 20 rows on the page and says how many were read", async () => {
    const rows = Array.from({ length: 40 }, (_, i) => ({ date: `20${10 + Math.floor(i / 4)}-0${(i % 4) * 3 + 1}-01`.replace("-010-", "-10-"), state: "Sabah", lf: 1, u_rate: 5 })).reverse();
    world({ data: () => Response.json(rows) });
    const { of } = await run(script(use(read("lfs_qtr_state", { limit: 40 })), say("Steady [1].")));
    expect(of("table")[0].rows).toHaveLength(20);
    expect(of("table")[0].chart.rows).toHaveLength(40);
    expect(of("table")[0].note).toBe("First 20 of the 40 rows read, newest Q4 2019.");
  });

  it("tells the model how many rows did not fit and how to get them", async () => {
    const rows = Array.from({ length: 100 }, (_, i) => ({ date: "2026-07-01", state: `State number ${i} with a long name`, lf: 1000.5, u_rate: 3.5 }));
    world({ data: () => Response.json(rows) });
    const ai = script(use(read("lfs_qtr_state", { limit: 100 })), say("Many [1]."));
    await run(ai);
    const [result] = toolResults(ai.seen[1]!);
    const shown = result.split("\n").filter((l: string) => l.startsWith("Q3 2026,")).length;
    expect(result.length).toBeLessThan(4_400);
    expect(result).toContain(`${100 - shown} more rows did not fit here. To see them, use filters`);
  });
});

describe("rows beyond the limit", () => {
  const weekly = [["2026-07-01", "level"], ["2026-07-01", "change"], ["2026-04-01", "level"], ["2026-04-01", "change"]]
    .map(([date, series_type]) => ({ date, series_type, u_rate: 1 }));
  it("tells the model how to reach them", async () => {
    world({ data: () => Response.json(weekly) });
    const ai = script(use(read("lfs_qtr_state", { limit: 4 })), say("Steady [1]."));
    await run(ai);
    expect(toolResults(ai.seen[1]!)[0]).toContain("The limit was reached, so there may be more rows. Rows before Q2 2026 may be missing. " +
      "To reach them, use a limit of 150 or a filter on one series_type (level or change).");
  });
});

describe("the newest date", () => {
  it("comes from the rows even when the catalogue promises more", async () => {
    world({ search: () => [asHit({ ...LABOUR, data_to: "Q4 2026" })], data: () => Response.json([{ date: "2026-04-01", state: "Sabah", u_rate: 5.9 }]) });
    const ai = script(use(read("lfs_qtr_state")), say("Sabah [1]."));
    const { of } = await run(ai);
    expect(of("table")[0].note).toBe("The 1 row read, newest Q2 2026.");
    expect(of("sources").at(-1).sources[0].read_to).toBe("Q2 2026");
    expect(JSON.stringify(of("sources"))).not.toContain("Q4 2026");
  });

  it("is explained when the API serves an older copy", async () => {
    world({ search: () => [asHit(PEOPLE)], data: () => Response.json([{ date: "2023-01-01", sex: "overall_sex", state: "Selangor", population: 7205.3 }]) });
    const ai = script(use(read("population_state")), say("7,205,300 people in 2023 [1]."));
    const { of } = await run(ai, { question: "Berapakah jumlah penduduk Selangor?" });
    expect(toolResults(ai.seen[1]!)[0]).toContain("This is an old copy that ends in 2023.");
    expect(of("table")[0].note).toBe("The 1 row read, newest 2023. This is an older copy. The dataset's page may have newer figures.");
  });
});

describe("mistakes by the model", () => {
  const recovers = async (bad: object, w: World = {}) => {
    const { reads } = world(w);
    const ai = script(use(bad), use(read("lfs_qtr_state")), say("Sabah, 5.8% [1]."));
    const { last } = await run(ai);
    expect(last).toEqual({ type: "done", stop_reason: "stop" });
    return { told: toolResults(ai.seen[1]!)[0] as string, reads: reads(), sent: ai.seen[1]!.messages };
  };

  it("explains a column that does not exist, without asking the API", async () => {
    const { told, reads } = await recovers(read("lfs_qtr_state", { sort_by: "unemployment" }));
    expect(told).toBe('There is no column "unemployment". The columns are date, state, lf, u_rate.');
    expect(reads).toHaveLength(1);
  });

  it("explains broken JSON and does not send it back to the model server", async () => {
    const { told, sent } = await recovers(call("query_dataset", '{"dataset_id": "lfs_'));
    expect(told).toContain("not valid JSON");
    expect(sent[2].tool_calls[0].function.arguments).toBe("{}");
  });

  it("explains a tool that does not exist", async () => {
    expect((await recovers(call("python", { code: "1" }))).told).toContain('There is no tool "python"');
  });

  it("refuses a dataset that is not in the index before anything is requested", async () => {
    const { told, reads } = await recovers(read("made_up_set"));
    expect(told).toBe('There is no dataset "made_up_set" in the index. Choose one of lfs_qtr_state, or search again.');
    expect(reads.map((u) => u.searchParams.get("id"))).toEqual(["lfs_qtr_state"]);
  });

  it("refuses text that is no dataset id", async () => {
    expect((await recovers(read("lfs_qtr_state&id=x"))).told).toContain("There is no dataset");
  });

  it("accepts the number of a dataset, and one it knows that is in the index but was not found", async () => {
    world({ get: (id) => (id === "sdg_10-c-1" ? { ...CPI, dataset_id: id, title: "Remittance costs" } : null) });
    const ai = script(use(read("[1]"), read("sdg_10-c-1")), say("Both [1][2]."));
    const { of } = await run(ai);
    expect(of("table").map((t) => t.title)).toEqual([LABOUR.title, "Remittance costs"]);
    expect(of("sources").at(-1).sources.map((s: any) => s.id)).toEqual([1, 2]);
  });

  it("does not read the same rows twice", async () => {
    const { reads } = world();
    const ai = script(use(read("lfs_qtr_state")), use(read("lfs_qtr_state")), say("Sabah [1]."));
    const { of } = await run(ai);
    expect(toolResults(ai.seen[2]!)[1]).toContain("exactly these rows already");
    expect([reads().length, of("table").length]).toEqual([1, 1]);
  });

  it("sends a figure back once when nothing has been read", async () => {
    world();
    const ai = script(say("Sabah has 7.9% unemployment."), use(read("lfs_qtr_state")), say("Sabah, 5.8% [1]."));
    const { of } = await run(ai);
    expect(ai.seen[1]!.messages.at(-1)).toMatchObject({ role: "user", content: expect.stringContaining("Call query_dataset") });
    expect(of("text")).toHaveLength(1);
    expect(of("text")[0].text).toContain("5.8%");
  });

  it("shows no figure when the model insists on one it did not read", async () => {
    world();
    const { of, last } = await run(script(say("Sabah has 7.9% unemployment.")));
    expect(of("text")).toEqual([]);
    expect(last).toMatchObject({ type: "error", error: { code: "no_data" } });
  });

  it("sends an answer back once when it states a figure that was not read", async () => {
    world();
    const ai = script(use(read("lfs_qtr_state")), say("Sabah, 5.8% [1], up from 3.12%."), say("Sabah, 5.8% [1]."));
    const { of } = await run(ai);
    expect(ai.seen.at(-1)!.messages.at(-1).content).toContain("not in the rows you read: 3.12.");
    expect(of("text").map((e) => e.text.split("\n")[0])).toEqual(["Sabah, 5.8% [1]."]);
  });

  it("does not show a tool call that was written as text", async () => {
    world();
    const { of } = await run(script(say('query_dataset({"dataset_id": "lfs_qtr_state"})'), use(read("lfs_qtr_state")), say("Sabah, 5.8% [1].")));
    expect(of("text").map((e) => e.text.split("\n")[0])).toEqual(["Sabah, 5.8% [1]."]);
  });

  it("does not show a tool call in the model's own markup, even when no reads are left", async () => {
    const leak = '<|tool_call>call:query_dataset{columns:[<|"|>date<|"|>],dataset_id:<|"|>lfs_qtr_state<|"|>,limit:5}<tool_call|>';
    const reads = [1, 2, 3].map((limit) => use(read("lfs_qtr_state", { limit })));
    world();
    const { of } = await run(script(...reads, say(leak), say("Sabah, 5.8% [1].")));
    expect(of("text").map((e) => e.text.split("\n")[0])).toEqual(["Sabah, 5.8% [1]."]);
    world();
    const stubborn = await run(script(...reads, say(leak)));
    expect(stubborn.of("text")).toEqual([]);
    expect(stubborn.last).toMatchObject({ type: "error", error: { code: "no_answer" } });
  });

  it.each(["None of these datasets covers the weather in 2026.", "There is no data on this.", "Tiada data mengenai perkara ini."])(
    "lets %j through, after asking the model once to read", async (text) => {
      world();
      const ai = script(say(text));
      const { of, last } = await run(ai);
      expect(ai.seen).toHaveLength(2);
      expect(of("text")).toEqual([{ type: "text", text }]);
      expect(last.stop_reason).toBe("stop");
    });

  it.each(["Sabah had the highest unemployment rate [1].", "Sabah had the highest unemployment rate.", "There is no data on this [1]."])(
    "does not show %j when nothing was read", async (text) => {
      world();
      const { of, last } = await run(script(say(text)));
      expect(of("text")).toEqual([]);
      expect(last).toMatchObject({ type: "error", error: { code: "no_data" } });
    });

  it("shows an answer without digits once it rests on rows", async () => {
    world();
    const { of } = await run(script(say("Sabah had the highest unemployment rate [1]."), use(read("lfs_qtr_state")), say("Sabah had the highest unemployment rate [1].")));
    expect(of("text")).toHaveLength(1);
  });
});

describe("a dataset whose columns differ from the catalogue", () => {
  // The metadata of cpi_core_inflation names a column "index" that its rows do not have.
  const CORE: Dataset = { ...CPI, dataset_id: "cpi_core_inflation", codes: {} };
  const rows = [{ date: "2026-11-01", division: "overall", inflation_mom: 0.1, inflation_yoy: 1.6 }];

  it("reports the columns that are missing and shows the real ones", async () => {
    world({ search: () => [asHit(CORE)], data: () => Response.json(rows) });
    const ai = script(use(read("cpi_core_inflation", { columns: ["index"] })), use(read("cpi_core_inflation", { sort_by: "inflation_yoy" })), say("Core inflation was 1.6% [1]."));
    const { of, last } = await run(ai);
    expect(of("table")[0].rows).toEqual([["November 2026", "overall", 0.1, 1.6]]);
    expect(toolResults(ai.seen[1]!)[0]).toContain("There is no column index in the rows.");
    expect(toolResults(ai.seen[2]!)[1]).toContain("Rows of [1]"); // the real name is accepted from now on
    expect(last.stop_reason).toBe("stop");
  });

  it("learns them from a refused query", async () => {
    const refused = { status_code: 400, details: ["`index` used in `sort` filter is an invalid column value. Valid columns: ['date', 'division', 'inflation_mom', 'inflation_yoy']"] };
    world({ search: () => [asHit(CORE)], data: (url) => (url.searchParams.get("sort")!.includes("index") ? Response.json(refused, { status: 400 }) : Response.json(rows)) });
    const ai = script(use(read("cpi_core_inflation", { sort_by: "index" })), use(read("cpi_core_inflation", { sort_by: "inflation_yoy", columns: ["inflation_yoy"] })), say("Core inflation was 1.6% [1]."));
    const { of } = await run(ai);
    expect(toolResults(ai.seen[1]!)[0]).toContain("inflation_yoy");
    expect(of("table")[0]).toMatchObject({ columns: ["Date", "inflation_yoy"], rows: [["November 2026", 1.6]] });
  });
});

describe("the visitor's category", () => {
  it("limits the search, and an id from another category is refused", async () => {
    const searched: unknown[] = [];
    const { reads } = world({ search: (filter) => { searched.push(filter); return [asHit(LABOUR)]; }, get: () => CPI });
    const ai = script(use(read("cpi_headline"), call("search_catalogue", { query: "prices" })), use(read("lfs_qtr_state")), say("Sabah [1]."));
    await run(ai, { filters: { category: "Labour Markets" } });
    expect(searched).toEqual([{ category: "Labour Markets" }, { category: "Labour Markets" }]);
    expect(toolResults(ai.seen[1]!)[0]).toContain('cpi_headline is not in the visitor\'s category "Labour Markets"');
    expect(reads().map((u) => u.searchParams.get("id"))).toEqual(["lfs_qtr_state"]);
  });
});

describe("a second search", () => {
  it("adds datasets with the next numbers and describes only the new ones", async () => {
    const found = [[asHit(LABOUR)], [asHit(LABOUR), asHit(CPI)]];
    world({ search: () => found.shift()! });
    const ai = script(use(call("search_catalogue", { query: "consumer prices" })), use(read("cpi_headline")), say("Prices [2]."));
    const { of } = await run(ai);
    const [told] = toolResults(ai.seen[1]!);
    expect(told).toContain("[2] cpi_headline");
    expect(told).not.toContain("lfs_qtr_state");
    expect(of("step").map((e) => e.text)).toContain("Looking for data on consumer prices");
    expect(of("sources").at(-1).sources.map((s: any) => [s.id, s.title])).toEqual([[1, LABOUR.title], [2, CPI.title]]);
  });

  it("does not lose the rows already read when it fails", async () => {
    let embedded = 0;
    world();
    const ai = script(use(read("lfs_qtr_state")), use(call("search_catalogue", { query: "wages" })), say("Sabah, 5.8% [1]."));
    const answerChat = ai.run;
    ai.run = async (id, input) => {
      if ("text" in input && ++embedded > 1) throw new Error("3040: Capacity temporarily exceeded");
      return answerChat(id, input);
    };
    const { of, last } = await run(ai);
    expect(toolResults(ai.seen[2]!)[1]).toContain("The search is not working at the moment");
    expect([of("table").length, of("text").length, last.stop_reason]).toEqual([1, 1, "stop"]);
  });
});

describe("trouble at data.gov.my", () => {
  it("does not count failed and empty reads against the budget", async () => {
    let n = 0;
    const { reads } = world({ data: (url) => {
      n++;
      if (n === 1) return new Response("", { status: 500 });
      if (url.searchParams.get("ifilter") === "Nowhere@state") return Response.json([]);
      return Response.json(LABOUR_ROWS);
    } });
    const ai = script(
      use(read("lfs_qtr_state")), use(read("lfs_qtr_state", { filters: { state: "Nowhere" } })),
      use(read("lfs_qtr_state", { limit: 5 })), use(read("lfs_qtr_state", { limit: 6 })), use(read("lfs_qtr_state", { limit: 7 })), say("Sabah, 5.8% [1]."));
    const { of } = await run(ai);
    expect(of("table")).toHaveLength(3);
    expect(reads()).toHaveLength(6); // five reads and one sample that explains the empty one
    expect(toolResults(ai.seen[2]!)[1]).toBe("No rows match that query. state can be: Sabah, Kelantan, Selangor. The newest rows are for Q3 2026.");
    expect(ai.seen.map((s) => s.tool_choice)).toEqual(["auto", "auto", "auto", "auto", "auto", "none"]);
  });

  const empty = (sample: () => Response) => ({
    search: () => [asHit(PEOPLE)],
    data: (url: URL) => (url.searchParams.has("ifilter") ? Response.json([]) : sample()),
  });
  const askSelangor = use(read("population_state", { filters: { state: "Selangor" } }));

  it("does not take the values of a full sample for all there are", async () => {
    world(empty(() => Response.json(Array.from({ length: 150 }, (_, i) => ({ date: "2023-01-01", state: i < 60 ? "Johor" : "Kedah" })))));
    const ai = script(askSelangor, say("There is no data on this."));
    await run(ai);
    expect(toolResults(ai.seen[1]!)[0]).toBe("No rows match that query. state in the catalogue: such as 'Johor'. state in the newest 150 rows: Johor, Kedah. Other values may exist. The newest rows are for 2023.");
  });

  it("does not call it an outage when only the explanation fails", async () => {
    world(empty(() => new Response("", { status: 500 })));
    const ai = script(askSelangor, say("There is no data on this."));
    const { last } = await run(ai);
    expect(toolResults(ai.seen[1]!)[0]).toBe("No rows match that query.");
    expect(last).toEqual({ type: "done", stop_reason: "stop" });
  });

  it("retries a 429 after the wait it asks for", async () => {
    let n = 0;
    world({ data: () => (++n === 1 ? new Response("", { status: 429, headers: { "retry-after": "1" } }) : Response.json(LABOUR_ROWS)) });
    const { of, last } = await run(script(use(read("lfs_qtr_state")), say("Sabah, 5.8% [1].")));
    expect([n, of("table").length, last.stop_reason]).toEqual([2, 1, "stop"]);
  });

  it("says that the data could not be read, also when the model has explained it", async () => {
    world({ data: () => new Response("", { status: 429 }) });
    const { of, last } = await run(script(use(read("lfs_qtr_state")), say("The data could not be read now.")));
    expect(of("text")).toEqual([{ type: "text", text: "The data could not be read now." }]);
    expect(last).toMatchObject({ type: "error", error: { code: "source_down" } });
  });

  it("moves on when the API does not serve a dataset", async () => {
    world({ search: () => [asHit(CPI), asHit(LABOUR)], data: (url) => (url.searchParams.get("id") === "cpi_headline" ? Response.json({ status_code: 404 }, { status: 404 }) : Response.json(LABOUR_ROWS)) });
    const ai = script(use(read("cpi_headline")), use(read("lfs_qtr_state")), say("Sabah, 5.8% [2]."));
    const { last } = await run(ai);
    expect(toolResults(ai.seen[1]!)[0]).toContain("does not serve this dataset");
    expect(last.stop_reason).toBe("stop");
  });

  it("makes at most eight requests for one question", async () => {
    const { reads } = world({ data: () => new Response("", { status: 500 }) });
    const many = Array.from({ length: 12 }, (_, i) => read("lfs_qtr_state", { limit: i + 1 }));
    await run(script(use(...many), say("It could not be read.")));
    expect(reads()).toHaveLength(8);
  });
});

describe("limits", () => {
  it("stops offering tools after three reads and answers", async () => {
    world();
    const ai = script(use(read("lfs_qtr_state", { limit: 1 }), read("lfs_qtr_state", { limit: 2 }), read("lfs_qtr_state", { limit: 3 }), read("lfs_qtr_state", { limit: 4 })), say("Sabah, 5.8% [1]."));
    const { of } = await run(ai);
    expect(of("table")).toHaveLength(3);
    expect(toolResults(ai.seen[1]!)[3]).toContain("No more reads");
    expect(ai.seen[1]!.tool_choice).toBe("none");
    expect(ai.seen[1]!.messages.at(-1).content).toContain("Answer now with what you have.");
  });

  it("takes eight steps at most, the last one without tools", async () => {
    world();
    const ai = script(use(call("search_catalogue", { query: "x" })));
    const { last } = await run(ai);
    // The first step is the search made in code. A last step without an answer is asked for once more.
    expect(ai.seen.map((s) => s.tool_choice)).toEqual([...Array(6).fill("auto"), "none", "none"]);
    expect(ai.seen[7]!.messages.at(-1).content).not.toContain("Call query_dataset");
    expect(last).toMatchObject({ type: "error", error: { code: "no_data" } });
  });
});

describe("how an answer can end", () => {
  it("reports an answer that was cut off", async () => {
    world();
    const { last, of } = await run(script(use(read("lfs_qtr_state")), say("Sabah had the high", "length")));
    expect(of("text")).toHaveLength(1);
    expect(last).toEqual({ type: "done", stop_reason: "length" });
  });

  it("asks once more when the model writes nothing, then says so", async () => {
    world();
    const ai = script(use(read("lfs_qtr_state")), say(""), say("Sabah, 5.8% [1]."));
    expect((await run(ai)).of("text")).toHaveLength(1);
    expect(ai.seen[2]!.messages.at(-1).content).toContain("Write the answer now");
    cache.clear();
    const { last, of } = await run(script(use(read("lfs_qtr_state")), say("")));
    expect(of("table")).toHaveLength(1);
    expect(last).toMatchObject({ type: "error", error: { code: "no_answer" } });
  });

  it("reports a refusal without showing text", async () => {
    world();
    const { last, of } = await run(script(say("", "content_filter")));
    expect(of("text")).toEqual([]);
    expect(last).toEqual({ type: "done", stop_reason: "content_filter" });
  });

  it("says so when no dataset is relevant, and does not ask the model", async () => {
    world({ search: () => [asHit(LABOUR, 0.31)] });
    const ai = script(say("?"));
    const { list } = await run(ai);
    expect(list).toEqual([{ type: "step", text: "Looking for a dataset that fits" }, { type: "sources", sources: [] }, { type: "done", stop_reason: "no_match" }]);
    expect(ai.seen).toHaveLength(0);
  });

  it("tells an empty index from a question without a match", async () => {
    world({ search: () => [], chunks: 0 });
    expect((await run(script(say("?")))).last).toMatchObject({ type: "error", error: { code: "not_ready" } });
  });

  it("keeps the rows on the page when the model fails afterwards", async () => {
    world();
    const { of, last } = await run(script(use(read("lfs_qtr_state")), () => { throw new Error("3040: Capacity temporarily exceeded"); }));
    expect(of("table")).toHaveLength(1);
    expect(last).toMatchObject({ type: "error", error: { code: "ai_busy" } });
  });

  it("reports the daily allowance", async () => {
    world();
    expect((await run(script(() => { throw new Error("4006: you have used up your daily free allocation"); }))).last).toMatchObject({ error: { code: "quota" } });
  });
});

describe("time", () => {
  const never = () => new Promise<never>(() => {});
  /** Runs a question on a clock that jumps ahead, and reports how long it took. */
  const runFast = async (ai: ReturnType<typeof script>) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const started = Date.now();
    let took = 0;
    const background = ctx();
    const result = run(ai, {}, background).then((r) => { took = Date.now() - started; return r; });
    while (!background.waiting.length) await realPause(); // the visitor is hashed first, in real time
    for (let s = 0; s < 130; s++) await vi.advanceTimersByTimeAsync(1_000);
    return { ...(await result), took };
  };

  it("answers from the rows it has when reading more takes too long", async () => {
    let n = 0;
    world({ data: () => (++n === 1 ? Response.json(LABOUR_ROWS) : never()) });
    const slowReads = [2, 3, 4, 5].map((limit) => use(read("lfs_qtr_state", { limit })));
    const { took, of, last } = await runFast(script(use(read("lfs_qtr_state")), ...slowReads, say("Sabah, 5.8% [1].")));
    expect(of("text")[0].text).toContain("Sabah, 5.8% [1].");
    expect(last).toEqual({ type: "done", stop_reason: "stop" });
    expect(took).toBeLessThan(120_000);
  });

  it("answers from the rows it has when both models stall on a further step", async () => {
    world();
    const ai = script(use(read("lfs_qtr_state")), never, never, say("Sabah, 5.8% [1]."));
    const { last, of } = await runFast(ai);
    expect(ai.seen.map((s) => s.tool_choice)).toEqual(["auto", "auto", "auto", "none"]);
    expect(of("text")[0].text).toContain("Sabah, 5.8% [1].");
    expect(last.stop_reason).toBe("stop");
  });

  it("says that the AI is busy when the models never come back, and keeps the rows", async () => {
    world();
    const { took, last, of } = await runFast(script(use(read("lfs_qtr_state")), never));
    expect(of("table")).toHaveLength(1);
    expect(last).toMatchObject({ type: "error", error: { code: "ai_busy" } });
    expect(took).toBeLessThan(120_000);
  });

  it("gives up when nothing has been read, before the visitor waits for ever", async () => {
    world({ data: never });
    const { took, last } = await runFast(script(...[1, 2, 3, 4, 5, 6].map((limit) => use(read("lfs_qtr_state", { limit })))));
    expect(last).toMatchObject({ type: "error", error: { code: "too_slow" } });
    expect(took).toBeLessThan(121_000);
  });

  it("ends at two minutes even when a search hangs", async () => {
    world();
    const ai = script(say("?"));
    ai.run = never;
    const { took, last } = await runFast(ai);
    expect(last).toMatchObject({ type: "error", error: { code: "too_slow" } });
    expect(took).toBeLessThan(121_000);
  });
});

describe("a visitor who leaves", () => {
  it("ends the work: no further call to the model or the API", async () => {
    let release = (_: unknown) => {};
    const { reads } = world();
    const ai = script(() => new Promise((done) => { release = done; }), say("too late"));
    const background = ctx();
    const resp = await app.fetch!(ask({ question: QUESTION }) as never, fakeEnv({ AI: ai }), background);
    const reader = resp.body!.getReader();
    await reader.read();
    await vi.waitFor(async () => { void reader.read(); expect(ai.seen).toHaveLength(1); });
    await reader.cancel();
    await Promise.all(background.waiting); // ends although the model has not answered yet
    release(use(read("lfs_qtr_state")));
    await new Promise((done) => setTimeout(done, 20));
    expect([ai.seen.length, reads().length]).toEqual([1, 0]);
  });
});

describe("the rest of the app", () => {
  it("answers at once and works in the background", async () => {
    world();
    const background = ctx();
    const resp = await app.fetch!(ask({ question: QUESTION }) as never, fakeEnv({ AI: { run: () => new Promise(() => {}) } }), background);
    expect(resp.headers.get("content-type")).toContain("text/event-stream");
    expect(background.waiting).toHaveLength(1);
    await resp.body!.cancel();
    await Promise.all(background.waiting);
  });

  it("offers the categories of the index", async () => {
    vi.stubGlobal("fetch", route({ "db.test": (req) => Response.json(req.url.endsWith("_facets") ? { category: ["Labour Markets", "Prices"] } : { chunks: 324, documents: 324, updated_at: null }) }));
    const resp = await app.fetch!(new Request("https://app.test/api/meta") as never, fakeEnv(), ctx());
    expect(await resp.json()).toEqual({ stats: { chunks: 324, documents: 324, updated_at: null }, facets: { category: ["Labour Markets", "Prices"] } });
  });

  it("shows on a source card how far the rows go, once they are read", () => {
    const card = { agency: "DOSM", frequency: "yearly", old_copy: true, read_to: null };
    expect(details(card).filter(Boolean)).toEqual(["DOSM", "yearly data", "older copy"]);
    expect(details({ ...card, read_to: "2023" }).filter(Boolean)).toEqual(["DOSM", "yearly data", "read up to 2023", "older copy"]);
  });

  it.each([
    ["Sabah had 5.8%", true], ["RM3.37 a litre", true], ["There were 16 states", true],
    ["Data for 2026 is not available [1].", false], ["1. Search\n2. Read", false], ["Use lfs_qtr_state or sdg_10-c-1", false], ["In Q3 2026", false],
  ])("sees whether %j states figures", (text, expected) => expect(statesFigures(text, "")).toBe(expected));

  it("does not take figures from the question for figures from the model", () => {
    expect(statesFigures("There is no data on RON95 for 13 states.", "RON95 prices in 13 states?")).toBe(false);
  });
});

describe("a question about which datasets there are", () => {
  it.each(["Which datasets cover unemployment?", "What datasets do you have on fuel?", "Are there any crime datasets?", "Which dataset has rainfall by state?",
    "What data do you have on tourism?", "Show me population datasets", "Set data apa yang ada tentang inflasi?", "Senaraikan dataset pengangguran"])("is %j", (q) => expect(asksForDatasets(q)).toBe(true));
  it.each(["What is the latest unemployment rate?", "What does the data say about inflation?", "How has RON95 changed over the past year?", "Which state had the highest rate in the latest data?",
    "Berapakah kadar pengangguran terkini?"])("is not %j", (q) => expect(asksForDatasets(q)).toBe(false));

  it("is answered from the catalogue, without reading rows", async () => {
    const net = world();
    const ai = script(say("One fits:\n\n- **Labour force by state**, quarterly [1]"));
    const { of, last } = await run(ai, { question: "Which datasets cover unemployment?" });
    expect(net.reads()).toEqual([]);
    expect(ai.seen).toHaveLength(1);
    expect(ai.seen[0]).not.toHaveProperty("tools");
    expect(of("text")[0].text).toBe("One fits:\n\n- **Labour force by state**, quarterly [1]");
    expect(last).toMatchObject({ type: "done", stop_reason: "stop" });
  });

  it("shows an error, not raw text, when the model writes a tool call", async () => {
    world();
    const { of, last } = await run(script(say('<|tool_call>call:search_catalogue{}<tool_call|>')), { question: "Which datasets cover unemployment?" });
    expect(of("text")).toEqual([]);
    expect(last).toMatchObject({ type: "error", error: { code: "no_answer" } });
  });
});
