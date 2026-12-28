// What only DataMY's page does: the category rail, the steps, and the chart of the rows.
import { pick, spread, ticks } from "./chart.js";
export { splitLead as shape } from "./markdown.js";

// `read_to` is the newest period in the rows that were read.
export const details = (source) => [
  source.agency,
  source.frequency && `${source.frequency} data`,
  source.read_to && `read up to ${source.read_to}`,
  source.old_copy && "older copy",
];

let kit;
let steps = [];
let drawn = null;

export function setup(tools) {
  kit = tools;
}

/** The categories are radio buttons of the question form, so the chosen one is sent as its filter. */
export function meta({ stats, facets }) {
  const { $, el, count } = kit;
  const option = (value, label) => el("label", {},
    el("input", { type: "radio", name: "category", value, defaultChecked: !value, className: "hush" }), el("span", {}, label));
  const inputs = [option("", `All ${count(stats.documents)} datasets`), ...(facets.category ?? []).map((name) => option(name, name))];
  for (const { firstChild } of inputs) firstChild.setAttribute("form", "ask");
  $("topics").append(...inputs);
  $("topics").hidden = inputs.length < 2;
}

export function asked() {
  [steps, drawn] = [[], null];
  kit.$("steps").hidden = true;
  kit.$("chart").hidden = true;
}

export const reset = asked;

export function changed(state, { done }) {
  const { $, el } = kit;
  if (state.step && state.step !== steps.at(-1)) steps.push(state.step);
  $("steps").hidden = steps.length === 0;
  $("steps").querySelector("ol").replaceChildren(...steps.map((step, i) =>
    el("li", { className: done || i < steps.length - 1 ? "" : "now" }, step)));
  // Small tables fit beside the answer. Wide ones need the main column.
  const wide = state.tables.some((t) => t.columns.length > 3);
  if (wide) $("wide").append($("tables"));
  else $("steps").after($("tables"));
  if (!state.text || !state.tables.length || drawn === state.text) return;
  drawn = state.text;
  const best = pick(state.tables, state.text);
  if (!best) return;
  const { table, chart } = best;
  $("chart").replaceChildren(el("figcaption", {}, el("strong", {}, chart.title || table.title), chart.title ? ` ${table.title}` : ""),
    ...(chart.kind === "line" ? lines(chart) : [bars(chart)]));
  $("chart").hidden = false;
}

const format = (v) => v.toLocaleString("en-GB", { maximumFractionDigits: 2 });
function svg(tag, attributes = {}, ...children) {
  const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  node.append(...children);
  return node;
}

function bars({ title, items }) {
  const { el } = kit;
  const [low, high] = [Math.min(0, ...items.map((x) => x.value)), Math.max(0, ...items.map((x) => x.value))];
  const share = (v) => ((v - low) / (high - low || 1)) * 100;
  return el("div", { className: "bars", role: "img", ariaLabel: `${title}: ${items.map((x) => `${x.label} ${format(x.value)}`).join(", ")}` },
    ...items.map(({ label, value }) => el("div", { className: "row" },
      el("span", { className: "label" }, label),
      svg("svg", { width: "100%", height: 18, "aria-hidden": "true" },
        svg("rect", { x: `${share(Math.min(0, value))}%`, width: `${Math.max(share(Math.max(0, value)) - share(Math.min(0, value)), 0.4)}%`, height: 18, rx: 3 })),
      el("span", { className: "value" }, format(value)))));
}

function lines({ series }) {
  const { el } = kit;
  const narrow = innerWidth < 640;
  const [W, H, left, right, top, bottom] = narrow ? [360, 260, 44, 88, 12, 26] : [760, 330, 52, 136, 14, 28];
  const time = (p) => Date.parse(p.date);
  const points = series.flatMap((s) => s.points);
  const [from, to] = [Math.min(...points.map(time)), Math.max(...points.map(time))];
  const marks = ticks(Math.min(...points.map((p) => p.value)), Math.max(...points.map((p) => p.value)));
  const x = (t) => left + ((t - from) / (to - from || 1)) * (W - left - right);
  const y = (v) => H - bottom - ((v - marks[0]) / (marks.at(-1) - marks[0])) * (H - top - bottom);
  const text = (content, attributes) => svg("text", attributes, String(content));

  const grid = marks.flatMap((v) => [
    svg("line", { x1: left, x2: W - right, y1: y(v), y2: y(v), class: "grid" }),
    text(format(v), { x: left - 8, y: y(v) + 4, "text-anchor": "end", class: "tick" }),
  ]);
  const longest = series.reduce((a, b) => (b.points.length > a.points.length ? b : a)).points;
  const every = Math.max(1, Math.ceil(longest.length / (narrow ? 2 : 5)));
  const years = (to - from) / 31_557_600_000;
  const short = (p) => new Date(time(p)).toLocaleDateString("en-GB", { timeZone: "UTC", ...(years > 4 ? { year: "numeric" } : { month: "short", year: "numeric" }) });
  const dates = longest.filter((_, i) => i % every === 0 && x(time(longest[i])) < W - right - 30)
    
    .map((p) => text(short(p), { x: x(time(p)), y: H - 6, "text-anchor": x(time(p)) < left + 24 ? "start" : "middle", class: "tick" }));

  const ends = spread(series.map((s) => y(s.points.at(-1).value)), 34);
  const drawn = series.flatMap((s, i) => {
    const last = s.points.at(-1);
    return [
      svg("path", { d: s.points.map((p, j) => `${j ? "L" : "M"}${x(time(p)).toFixed(1)} ${y(p.value).toFixed(1)}`).join(""), class: `line s${i}` }),
      svg("circle", { cx: x(time(last)), cy: y(last.value), r: 4, class: `dot s${i}` }),
      text(clip(s.name, narrow ? 9 : 15), { x: x(time(last)) + 10, y: ends[i], class: "name" }),
      text(format(last.value), { x: x(time(last)) + 10, y: ends[i] + 16, class: "end" }),
    ];
  });

  const cross = svg("line", { y1: top, y2: H - bottom, class: "cross", visibility: "hidden" });
  const about = `${series.map((s) => `${s.name}: from ${format(s.points[0].value)} in ${s.points[0].label} to ${format(s.points.at(-1).value)} in ${s.points.at(-1).label}`).join(". ")}.`;
  const picture = svg("svg", { viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": about }, ...grid, ...dates, cross, ...drawn);
  const hint = "Point at the chart to read a date.";
  const reading = el("p", { className: "reading" }, hint);
  picture.addEventListener("pointermove", ({ clientX }) => {
    const box = picture.getBoundingClientRect();
    const at = ((clientX - box.left) / box.width) * W;
    const near = longest.reduce((a, b) => (Math.abs(x(time(b)) - at) < Math.abs(x(time(a)) - at) ? b : a));
    for (const side of ["x1", "x2"]) cross.setAttribute(side, x(time(near)));
    cross.setAttribute("visibility", "visible");
    const values = series.map((s) => [s.name, s.points.find((p) => p.date === near.date)]).filter(([, p]) => p);
    reading.textContent = `${near.label}: ${values.map(([name, p]) => `${name} ${format(p.value)}`).join(", ")}`;
  });
  picture.addEventListener("pointerleave", () => {
    cross.setAttribute("visibility", "hidden");
    reading.textContent = hint;
  });
  return [picture, reading];
}
const clip = (name, most) => (name.length > most ? `${name.slice(0, most - 1).trimEnd()}…` : name);
