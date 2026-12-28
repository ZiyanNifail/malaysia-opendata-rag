-- DataMY database objects. Safe to run more than once.
-- Tables sit in schema "rag", which the Supabase REST API does not expose. The Worker reads through the
-- functions at the bottom with a publishable key; it cannot write, or read the tables directly.
create schema if not exists extensions;
create extension if not exists vector with schema extensions;
create schema if not exists rag;

do $$ begin create role rag_ingest nologin; exception when duplicate_object then null; end $$;
grant usage on schema rag, extensions to rag_ingest;

-- One row describes one dataset on data.gov.my. The figures themselves are read live from its API.
create table if not exists rag.datagovmy_catalogue (
  id text primary key,
  doc_id text not null,
  content text not null,
  metadata jsonb not null default '{}'::jsonb,
  content_hash text not null,
  -- Half precision: 2 bytes a dimension. No HNSW index: at this size an exact search is fast, never
  -- misses rows when filters are used, and needs no index memory.
  embedding extensions.halfvec(1024) not null,
  updated_at timestamptz not null default now()
);
create index if not exists datagovmy_catalogue_doc_idx on rag.datagovmy_catalogue (doc_id);

alter table rag.datagovmy_catalogue enable row level security;
drop policy if exists ingest_all on rag.datagovmy_catalogue;
create policy ingest_all on rag.datagovmy_catalogue to rag_ingest using (true) with check (true);
grant select, insert, update, delete on rag.datagovmy_catalogue to rag_ingest;

-- An earlier version took no query_text. Both together would make a call ambiguous.
drop function if exists public.datagovmy_catalogue_search(text, int, jsonb);

-- Ranks by meaning plus shared words. The descriptions are so short that meaning alone puts exchange rates
-- before the inflation rate. A word counts more the fewer datasets have it, and ids count as words, because
-- only the id "cpi_headline_inflation" says "headline". `score` stays the plain cosine similarity.
create or replace function public.datagovmy_catalogue_search(
  query_embedding text, query_text text default '', match_count int default 6, filter jsonb default '{}'::jsonb)
returns table (id text, content text, metadata jsonb, score double precision)
language sql stable security definer set search_path = rag, extensions, pg_temp as $$
  -- Read once here: written into the query below, the vector would be parsed again for every dataset.
  with question as materialized (
    select query_embedding::halfvec(1024) as embedding, tsvector_to_array(to_tsvector('english', query_text)) as words
  ), found as materialized (
    select c.id, w.lexeme
    from rag.datagovmy_catalogue c, unnest(to_tsvector('english', translate(c.id, '_-', '  ') || ' ' || c.content)) w
    where w.lexeme = any ((select q.words from question q)::text[])
  ), weights as materialized (
    select f.lexeme, ln((select count(*) from rag.datagovmy_catalogue)::float8 / count(*)) as weight
    from found f group by f.lexeme
  ), shared as (
    select f.id, sum(w.weight) / nullif((select sum(weight) from weights), 0) as share
    from found f join weights w using (lexeme) group by f.id
  )
  select d.id, d.content, d.metadata, 1 - d.distance as score
  from (
    select c.*, c.embedding <=> (select q.embedding from question q) as distance
    from rag.datagovmy_catalogue c where c.metadata @> filter
  ) d left join shared s on s.id = d.id
  order by d.distance - 0.3 * coalesce(s.share, 0), d.id
  limit least(greatest(match_count, 1), 50)
$$;

-- What is known about one dataset, or null when it is not in the index.
create or replace function public.datagovmy_catalogue_get(dataset_id text)
returns jsonb language sql stable security definer set search_path = rag, pg_temp as $$
  select c.metadata from rag.datagovmy_catalogue c where c.id = dataset_id
$$;

create or replace function public.datagovmy_catalogue_facets()
returns jsonb language sql stable security definer set search_path = rag, pg_temp as $$
  select jsonb_build_object(
    'category', (select coalesce(jsonb_agg(distinct metadata->>'category'), '[]') from rag.datagovmy_catalogue where metadata ? 'category'))
$$;

create or replace function public.datagovmy_catalogue_stats()
returns jsonb language sql stable security definer set search_path = rag, pg_temp as $$
  select jsonb_build_object('chunks', count(*), 'documents', count(distinct doc_id), 'updated_at', max(updated_at))
  from rag.datagovmy_catalogue
$$;

do $$ declare f text; begin
  foreach f in array array['datagovmy_catalogue_search(text, text, int, jsonb)', 'datagovmy_catalogue_get(text)',
                           'datagovmy_catalogue_facets()', 'datagovmy_catalogue_stats()'] loop
    execute format('revoke all on function public.%s from public', f);
    execute format('grant execute on function public.%s to anon, authenticated, service_role', f);
  end loop;
end $$;

-- How many questions were asked today. This part is identical in all five RAG repos, which can share a database.
-- The Worker counts a question before it is answered. A day runs from midnight to midnight UTC, like the free
-- allowance of Workers AI. `visitor` is a keyed hash that changes every day, never an address; '' is the whole site.
create table if not exists rag.questions_asked (
  site text not null,
  day date not null,
  visitor text not null,
  asked int not null,
  primary key (site, day, visitor)
);
alter table rag.questions_asked enable row level security;

-- Counts one question and returns 'ok', or returns which limit is used up: 'visitor' or 'site'.
create or replace function public.rag_count_question(site text, visitor text, visitor_limit int, site_limit int)
returns text language plpgsql security definer set search_path = rag, pg_temp as $$
#variable_conflict use_column
declare
  today constant date := (now() at time zone 'utc')::date;
  total int;
begin
  if coalesce($1, '') = '' or coalesce($2, '') = '' then raise exception 'site and visitor are required'; end if;
  -- One statement each, so that questions sent at the same moment cannot slip past a limit together.
  insert into questions_asked as q values ($1, today, $2, 1)
    on conflict (site, day, visitor) do update set asked = q.asked + 1 where q.asked < $3;
  if not found then return 'visitor'; end if;
  insert into questions_asked as q values ($1, today, '', 1)
    on conflict (site, day, visitor) do update set asked = q.asked + 1 where q.asked < $4
    returning q.asked into total;
  if not found then return 'site'; end if;
  if total = 1 then delete from questions_asked q where q.site = $1 and q.day < today; end if;
  return 'ok';
end $$;
revoke all on function public.rag_count_question(text, text, int, int) from public;
grant execute on function public.rag_count_question(text, text, int, int) to anon, authenticated, service_role;
