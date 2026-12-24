import { beforeAll, describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { database, insertChunk, unit } from "./helpers";

const T = "datagovmy_catalogue";
let db: PGlite;

beforeAll(async () => {
  db = await database();
  for (let i = 0; i < 60; i++) {
    const id = `set_${i}`;
    await insertChunk(db, T, id, id, `Dataset ${i} | Prices`, { dataset_id: id, category: i % 20 === 0 ? "Labour Markets" : "Prices" }, unit(i));
  }
});
const one = async (sql: string, args: unknown[] = []) => (await db.query<any>(sql, args)).rows[0].v;
const search = async (axis: number, count: number, filter: object, text = "") =>
  (await db.query<any>(`select * from ${T}_search(query_embedding => $1, query_text => $2, match_count => $3, filter => $4)`,
    [JSON.stringify(unit(axis)), text, count, JSON.stringify(filter)])).rows;

describe("search function", () => {
  it("returns the closest dataset first, scored by cosine similarity", async () => {
    const rows = await search(7, 3, {});
    expect(rows[0]).toMatchObject({ id: "set_7", content: "Dataset 7 | Prices", metadata: { dataset_id: "set_7" } });
    expect(rows[0].score).toBeCloseTo(1, 3);
  });

  it("returns every dataset of a category, however far it is from the question", async () => {
    expect((await search(7, 10, { category: "Labour Markets" })).map((r) => r.id).sort()).toEqual(["set_0", "set_20", "set_40"]);
  });

  it("caps the number of rows", async () => {
    expect(await search(1, 10_000, {})).toHaveLength(50);
  });
});

describe("looking up one dataset", () => {
  it("returns its metadata, or null when it is not in the index", async () => {
    expect(await one(`select ${T}_get($1) v`, ["set_20"])).toEqual({ dataset_id: "set_20", category: "Labour Markets" });
    expect(await one(`select ${T}_get($1) v`, ["nope"])).toBeNull();
  });
});

describe("facets and stats", () => {
  it("summarise the table", async () => {
    expect(await one(`select ${T}_facets() v`)).toEqual({ category: ["Labour Markets", "Prices"] });
    expect(await one(`select ${T}_stats() v`)).toMatchObject({ chunks: 60, documents: 60 });
  });

  it("work on an empty table", async () => {
    const empty = await database();
    expect((await empty.query<any>(`select ${T}_facets() f`)).rows[0].f).toEqual({ category: [] });
    expect((await empty.query<any>(`select ${T}_stats() s`)).rows[0].s).toEqual({ chunks: 0, documents: 0, updated_at: null });
  });
});

describe("the public key", () => {
  const as = async (role: string, sql: string) => {
    await db.exec(`set role ${role}`);
    try { return await db.query<any>(sql); } finally { await db.exec("reset role"); }
  };

  it("can run the read functions and nothing else", async () => {
    expect((await as("anon", `select ${T}_stats() s`)).rows[0].s.chunks).toBe(60);
    expect((await as("anon", `select ${T}_get('set_1') m`)).rows[0].m.dataset_id).toBe("set_1");
    await expect(as("anon", `select * from rag.${T}`)).rejects.toThrow(/permission denied/);
    await expect(as("anon", `delete from rag.${T}`)).rejects.toThrow(/permission denied/);
  });

  it("is separate from the ingestion role, which can write", async () => {
    await as("rag_ingest", `update rag.${T} set content = 'changed' where id = 'set_1'`);
    expect((await db.query<any>(`select content from rag.${T} where id = 'set_1'`)).rows[0].content).toBe("changed");
  });
});

describe("words shared with the question", () => {
  beforeAll(async () => {
    db = await database();
    // All equally far from the question, so only the words can decide.
    for (const [i, id] of ["cpi_annual", "cpi_core", "cpi_headline_inflation", "exchangerates", "fuelprice"].entries()) {
      await insertChunk(db, T, id, id, id === "fuelprice" ? "Price of petrol | Prices" : "Monthly rate | Prices", { dataset_id: id, category: "Prices" }, unit(i));
    }
  });
  const first = async (text: string) => (await search(100, 1, {}, text))[0];

  it("lift a dataset, also when only its id has the word", async () => {
    expect((await first("What is the headline rate?")).id).toBe("cpi_headline_inflation");
    expect((await first("petrol")).id).toBe("fuelprice");
  });

  it("count more the rarer they are", async () => {
    expect((await first("monthly rate of petrol prices")).id).toBe("fuelprice");
  });

  it("do not change the score, which stays the similarity", async () => {
    expect((await first("petrol")).score).toBeCloseTo(0, 3);
  });

  it("leave the order alone when nothing is shared", async () => {
    expect((await search(3, 1, {}, "zebra")).map((r) => r.id)).toEqual(["exchangerates"]);
    expect((await search(3, 1, {}, "")).map((r) => r.id)).toEqual(["exchangerates"]);
  });
});
