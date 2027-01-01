"use client";

/** Ready-made open problems for the whole collection, browsed by field and area. */
import { keepPreviousData, useInfiniteQuery } from "@tanstack/react-query";
import clsx from "clsx";
import { Search } from "lucide-react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useEffect, useMemo, useState } from "react";
import { GapCardView, useGapTypes } from "@/components/gap";
import { Container } from "@/components/shell";
import { Button, EmptyState, ErrorState, Input, Label, LinkButton, ListSkeleton, PageHeader, Select } from "@/components/ui";
import { api } from "@/lib/api";
import { fmtInt, plural } from "@/lib/format";
import type { GapBrowse } from "@/lib/types";

const PAGE = 20;
const KEYS = ["field", "area", "type", "novelty", "confidence", "beginner", "q"] as const;

function GapsPage() {
  const router = useRouter();
  const sp = useSearchParams();
  const types = useGapTypes();
  const f = Object.fromEntries(KEYS.map((k) => [k, sp.get(k) ?? ""])) as Record<(typeof KEYS)[number], string>;
  const [text, setText] = useState(f.q);
  useEffect(() => setText(f.q), [f.q]);
  const filtered = KEYS.some((k) => f[k]);

  const set = (patch: Partial<Record<(typeof KEYS)[number], string>>) => {
    const next = new URLSearchParams();
    for (const [k, v] of Object.entries({ ...f, ...patch })) if (v) next.set(k, v);
    router.replace(`/gaps${next.size ? `?${next}` : ""}`, { scroll: false });
  };

  const res = useInfiniteQuery({
    queryKey: ["gap-browse", ...KEYS.map((k) => f[k])],
    queryFn: ({ pageParam, signal }) =>
      api.get<GapBrowse>("/gaps", { ...Object.fromEntries(Object.entries(f).filter(([, v]) => v)), offset: pageParam, limit: PAGE }, signal),
    initialPageParam: 0,
    getNextPageParam: (last, pages) => (pages.length * PAGE < last.total ? pages.length * PAGE : undefined),
    placeholderData: keepPreviousData,
    staleTime: 5 * 60_000,
  });
  const first = res.data?.pages[0];
  const items = res.data?.pages.flatMap((p) => p.items) ?? [];
  const areas = useMemo(() => (first?.areas ?? []).filter((a) => !f.field || a.field === f.field), [first, f.field]);

  return (
    <Container>
      <PageHeader title="Open problems"
        lead="Problems nobody seems to have solved yet, found across the whole collection. Each one quotes the papers behind it and says why it might not be a real gap." />
      {res.isError ? (
        <ErrorState error={res.error} onRetry={() => res.refetch()} />
      ) : !first ? (
        <ListSkeleton rows={4} />
      ) : !first.total_all ? (
        <EmptyState title="No ready-made problems yet" action={<LinkButton href="/" variant="primary">Choose a topic</LinkButton>}>
          This collection was built without them. You can still find the open problems of any topic: choose one and open its “Open problems” step.
        </EmptyState>
      ) : (
        <div className="grid gap-8 lg:grid-cols-[17rem_minmax(0,1fr)] lg:gap-10">
          <aside className="lg:sticky lg:top-24 lg:self-start">
            <form className="relative" role="search" onSubmit={(e) => { e.preventDefault(); set({ q: text.trim() }); }}>
              <label htmlFor="gq" className="sr-only">Search open problems</label>
              <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-faint" aria-hidden />
              <Input id="gq" value={text} onChange={(e) => setText(e.target.value)} placeholder="Search problems" className="pl-9" />
            </form>
            <details className="group mt-3 lg:hidden">
              <summary className="cursor-pointer rounded-[8px] border border-line-strong bg-surface px-3 py-2 text-sm font-medium text-ink">Filters{filtered ? " (on)" : ""}</summary>
              <div className="mt-3"><Filters f={f} set={set} data={first} areas={areas} types={types} /></div>
            </details>
            <div className="mt-5 hidden lg:block"><Filters f={f} set={set} data={first} areas={areas} types={types} idPrefix="d-" /></div>
          </aside>
          <section aria-live="polite" className={clsx("min-w-0 transition-opacity", res.isPlaceholderData && "opacity-60")}>
            <h2 className="sr-only">Problems found</h2>
            <div className="mb-4 flex flex-wrap items-baseline justify-between gap-2">
              <p className="text-ink-2"><span className="font-semibold text-ink">{plural(first.total, "problem")}</span>{filtered ? ` of ${fmtInt(first.total_all)}` : ""}, best supported first</p>
              {filtered ? <button onClick={() => set(Object.fromEntries(KEYS.map((k) => [k, ""])))} className="text-sm font-medium text-pen underline underline-offset-2">Clear filters</button> : null}
            </div>
            {items.length ? (
              <div className="space-y-5">
                {items.map(({ card, area_id, area_name }) => (
                  <div key={card.id}>
                    <p className="mb-1.5 text-sm text-muted">
                      {area_id == null ? <>Between <span className="font-medium text-ink-2">{area_name}</span></> : (
                        <>In <Link href={`/areas/${area_id}`} className="font-medium text-ink-2 hover:text-pen hover:underline">{area_name}</Link></>
                      )}
                    </p>
                    <GapCardView card={card} planHref={`/plan?gap=${card.id}`} />
                  </div>
                ))}
              </div>
            ) : (
              <EmptyState title="Nothing matches these filters" action={<Button onClick={() => set(Object.fromEntries(KEYS.map((k) => [k, ""])))}>Clear filters</Button>}>
                Try fewer filters or another area.
              </EmptyState>
            )}
            {res.hasNextPage ? <div className="mt-8 flex justify-center"><Button onClick={() => res.fetchNextPage()} loading={res.isFetchingNextPage}>Show more problems</Button></div> : null}
          </section>
        </div>
      )}
    </Container>
  );
}

function Filters({ f, set, data, areas, types, idPrefix = "" }: {
  f: Record<string, string>;
  set: (p: Record<string, string>) => void;
  data: GapBrowse;
  areas: GapBrowse["areas"];
  types: Record<string, { label: string; help: string }>;
  idPrefix?: string;
}) {
  const id = (k: string) => `${idPrefix}${k}`;
  return (
    <div className="space-y-4">
      {data.fields.length > 1 ? (
        <div>
          <Label htmlFor={id("field")}>Field</Label>
          <Select id={id("field")} value={f.field} onChange={(e) => set({ field: e.target.value, area: "" })}>
            <option value="">All fields</option>
            {data.fields.map((x) => <option key={x.name} value={x.name}>{x.name} ({x.n})</option>)}
          </Select>
        </div>
      ) : null}
      <div>
        <Label htmlFor={id("area")}>Research area</Label>
        <Select id={id("area")} value={f.area} onChange={(e) => set({ area: e.target.value })}>
          <option value="">All areas</option>
          {areas.map((a) => <option key={a.id} value={a.id}>{a.name} ({a.n})</option>)}
        </Select>
      </div>
      <div>
        <Label htmlFor={id("type")}>Kind of problem</Label>
        <Select id={id("type")} value={f.type} onChange={(e) => set({ type: e.target.value })}>
          <option value="">Any kind</option>
          {Object.entries(data.types).map(([t, n]) => <option key={t} value={t}>{types[t]?.label ?? t.replace(/_/g, " ")} ({n})</option>)}
        </Select>
        {f.type && types[f.type] ? <p className="mt-1.5 text-sm text-muted">{types[f.type].help}</p> : null}
      </div>
      <div>
        <Label htmlFor={id("nov")}>Novelty check</Label>
        <Select id={id("nov")} value={f.novelty} onChange={(e) => set({ novelty: e.target.value })}>
          <option value="">Any result</option>
          <option value="novel">Nothing similar found</option>
          <option value="partially_explored">Partly explored</option>
        </Select>
      </div>
      <div>
        <Label htmlFor={id("conf")}>Evidence</Label>
        <Select id={id("conf")} value={f.confidence} onChange={(e) => set({ confidence: e.target.value })}>
          <option value="">Any confidence</option>
          <option value="medium">Medium or high confidence</option>
          <option value="high">High confidence only</option>
        </Select>
      </div>
      <label className="flex min-h-9 cursor-pointer items-center gap-2.5 text-[0.9375rem] text-ink-2">
        <input type="checkbox" checked={f.beginner === "true"} onChange={(e) => set({ beginner: e.target.checked ? "true" : "" })} className="size-4 accent-[var(--pen)]" />
        Good first projects only
      </label>
    </div>
  );
}

export default function Page() {
  return (
    <Suspense fallback={null}>
      <GapsPage />
    </Suspense>
  );
}
