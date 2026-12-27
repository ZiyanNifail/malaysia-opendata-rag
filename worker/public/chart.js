// Decides whether the rows behind an answer make a chart, and works out its geometry. No drawing here.

const LINES = 3;
const isNumber = (v) => typeof v === "number" && Number.isFinite(v);
const unique = (values) => new Set(values).size;

/** The ways an answer may write a number: 3.37, 2,190.4 or 5.80. */
const written = (v) => [String(v), v.toFixed(1), v.toFixed(2), v.toLocaleString("en-GB"), v.toLocaleString("en-GB", { minimumFractionDigits: 1 })];

/** How many of a column's values the answer quotes. That tells which of many columns the answer is about. */
function quoted(values, text) {
  const numbers = new Set(text.replace(/\[[\d,\s\u2013-]+\]/g, "").match(/\d[\d,]*(?:\.\d+)?/g) ?? []);
  return new Set(values.filter(isNumber).filter((v) => written(Math.abs(v)).some((form) => numbers.has(form)))).size;
}

/** Some datasets list a figure and its change as rows of one column ("level" and "change_weekly", "abs" and
 *  "growth_yoy"). They are not the same measure, so only the one the answer quotes more is kept. */
function measure(names, hits) {
  const changes = names.filter((name) => /^(change|growth)/i.test(String(name)));
  const levels = names.filter((name) => !changes.includes(name));
  if (!changes.length || !levels.length) return names;
  const most = (group) => Math.max(...group.map(hits));
  return most(changes) > most(levels) ? changes : levels;
}

/** Whether a line reaches from the first to the last date that was read of its dataset. Two reads may hold only
 *  the ends of a year, or one end and a few weeks. A line of those weeks would tell another story than the answer. */
function covers({ table, chart }, tables) {
  if (chart.kind !== "line") return true;
  const read = tables.filter((t) => t.url === table.url).flatMap((t) => t.chart?.dates ?? []).sort();
  const drawn = chart.series.flatMap(({ points }) => points.map((p) => p.date)).sort();
  return drawn[0] <= read[0] && drawn.at(-1) >= read.at(-1);
}

/** The chart for an answer that read several tables: the table it quotes most, then the longest, then the first. */
export function pick(tables, text) {
  return tables.map((table) => ({ table, chart: plan(table, text) })).filter((one) => one.chart && covers(one, tables))
    .map((one) => {
      const { rows } = one.table.chart;
      return { ...one, hits: quoted(rows.flat(), text), rows: rows.length };
    })
    .sort((a, b) => b.hits - a.hits || b.rows - a.rows)[0] ?? null;
}

/** What to draw for one table: lines over time, bars to compare, or null when a chart would not help.
 *  `chart` holds every row that was read and the date of each. */
export function plan({ columns, chart }, text) {
  const { rows = [], dates = [] } = chart ?? {};
  if (rows.length < 3) return null;
  const at = (c) => rows.map((row) => row[c]);
  const all = columns.map((name, i) => ({ name, i })).slice(dates.length ? 1 : 0);
  const numeric = all.filter(({ i }) => at(i).some(isNumber) && at(i).every((v) => isNumber(v) || v === "" || v === null));
  const kinds = all.filter((c) => !numeric.includes(c) && unique(at(c.i)) > 1);
  if (!numeric.length || kinds.length > 1) return null;
  const ranked = numeric.map((c) => ({ ...c, hits: quoted(at(c.i), text) })).sort((a, b) => b.hits - a.hits || a.i - b.i);
  const [main] = ranked;
  const periods = unique(dates);

  if (periods >= 3) {
    const point = (row, i, c) => ({ date: dates[i], label: String(row[0]), value: row[c] });
    const line = (name, c, keep = () => true) => ({
      name, points: rows.map((row, i) => (keep(row) && isNumber(row[c]) ? point(row, i, c) : null)).filter(Boolean)
        .sort((a, b) => a.date.localeCompare(b.date)),
    });
    let series;
    if (kinds.length) {
      const names = measure([...new Set(at(kinds[0].i))], (name) => quoted(rows.filter((row) => row[kinds[0].i] === name).map((row) => row[main.i]), text));
      if (names.length > LINES) return null;
      series = names.map((name) => line(String(name), main.i, (row) => row[kinds[0].i] === name));
    } else {
      // Columns share one axis only if their sizes are alike. A price and its yearly change are not.
      const size = (c) => Math.max(...at(c.i).filter(isNumber).map(Math.abs));
      const alike = ranked.filter((c) => c === main || (c.hits > 0 && size(c) > 0 && Math.max(size(c) / size(main), size(main) / size(c)) <= 4));
      series = alike.slice(0, LINES).map((c) => line(c.name, c.i));
    }
    series = series.filter(({ points }) => points.length >= 3);
    if (!series.length || series.some(({ points }) => unique(points.map((p) => p.date)) !== points.length)) return null;
    return { kind: "line", title: kinds.length ? main.name : series.length === 1 ? series[0].name : "", series };
  }
  if (periods > 1 || kinds.length !== 1 || (numeric.length > 1 && !main.hits)) return null;
  const items = rows.filter((row) => isNumber(row[main.i])).map((row) => ({ label: String(row[kinds[0].i]), value: row[main.i] }))
    .sort((a, b) => b.value - a.value);
  if (items.length < 3 || items.length > 20 || unique(items.map((x) => x.label)) !== items.length) return null;
  return { kind: "bar", title: main.name, items };
}

/** Round numbers that cover a range, about four steps apart. */
export function ticks(low, high) {
  if (low === high) [low, high] = [low - Math.abs(low || 1) * 0.1, high + Math.abs(high || 1) * 0.1];
  const rough = (high - low) / 4;
  const power = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 2.5, 5, 10].find((m) => m * power >= rough * 0.999) * power;
  const [from, to] = [Math.floor(low / step + 1e-9), Math.ceil(high / step - 1e-9)];
  return Array.from({ length: to - from + 1 }, (_, i) => Number(((from + i) * step).toPrecision(12)));
}

/** Moves labels apart so that none overlaps, keeping their order. */
export function spread(places, gap) {
  const order = places.map((y, i) => ({ y, i })).sort((a, b) => a.y - b.y);
  for (let i = 1; i < order.length; i++) order[i].y = Math.max(order[i].y, order[i - 1].y + gap);
  return order.sort((a, b) => a.i - b.i).map(({ y }) => y);
}
