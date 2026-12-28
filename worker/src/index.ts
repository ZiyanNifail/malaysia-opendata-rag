import { answer, cardFields, PERSONA } from "./agent";
import { type Dataset, searchCatalogue, TABLE } from "./catalogue";
import { handle } from "./core/ask";
import { rpc } from "./core/db";
import type { AppSpec, Env, Stats } from "./core/types";

export const spec: AppSpec = {
  persona: PERSONA,
  filters: ["category"],
  daily: { name: "datamy", visitor: 10, site: 30 },
  answer,
  retrieve: searchCatalogue,
  card: ({ metadata }) => cardFields(metadata as unknown as Dataset),
  facets: (env) => rpc<Record<string, string[]>>(env, `${TABLE}_facets`, {}),
  stats: (env) => rpc<Stats>(env, `${TABLE}_stats`, {}),
};

export default {
  fetch: (request, env, ctx) => handle(spec, request, env, ctx),
} satisfies ExportedHandler<Env>;
