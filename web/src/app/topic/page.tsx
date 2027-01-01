"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import clsx from "clsx";
import { ArrowRight, FolderPlus, RefreshCw } from "lucide-react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useEffect, useMemo, useRef, useState } from "react";
import { GapCardView } from "@/components/gap";
import { Highlighted, SavePaperButton } from "@/components/paper";
import { MapExplorer } from "@/components/map/MapExplorer";
import { RoadmapView } from "@/components/roadmap";
import { Container } from "@/components/shell";
import { Button, Callout, EmptyState, ErrorState, JobProgress, LinkButton, ListSkeleton, Select, Tag } from "@/components/ui";
import { api, ApiError } from "@/lib/api";
import { fmtDate, paperHref, plural } from "@/lib/format";
import { useBuild } from "@/lib/hooks";
import { useProject, useToast } from "@/lib/project";
import type { GapCard, GapsResult, Job, JobStarted, Roadmap, Workspace, WsPaper } from "@/lib/types";

const BUILD_STEPS = [
  "Finding papers…",
  "Grouping into sub-topics…",
  "Writing plain-language summaries…",
  "Summarising the topic…",
  "Building your reading path…",
];
const GAP_STEPS = [
  "Collecting what authors say is still open…",
  "Looking inside each sub-topic…",
  "Writing and checking the cards…",
  "Adding cards from the wider area…",
];

const TABS = [
  { id: "roadmap", label: "Roadmap" },
  { id: "map", label: "Map" },
  { id: "papers", label: "Papers" },
  { id: "problems", label: "Open problems" },
  { id: "plan", label: "Plan" },
] as const;
type TabId = (typeof TABS)[number]["id"];

/** What to do after each section. The roadmap ends with its own button. */
const NEXT: Partial<Record<TabId, { to: TabId; label: string; note: string }>> = {
  map: { to: "papers", label: "Browse the papers", note: "Seen how the papers connect? Read and save the ones that matter to you." },
  papers: { to: "problems", label: "Find open problems", note: "Ready to look for something nobody has solved?" },
  problems: { to: "plan", label: "Plan a first project", note: "Found a problem you like? Turn it into a plan." },
};

function WsPaperRow({ p, topic, terms }: { p: WsPaper; topic: string; terms?: string[] }) {
  const external = !p.in_collection && p.url && !/^\d{4}\./.test(p.paper_id);
  return (
    <li className="grid grid-cols-[1fr_auto] gap-4 py-4">
      <div className="min-w-0">
        {external ? (
          <a href={p.url} target="_blank" rel="noopener noreferrer" className="serif text-[1.0625rem] leading-snug text-ink hover:text-pen">
            {p.title}
          </a>
        ) : (
          <Link href={paperHref(p.paper_id)} className="serif text-[1.0625rem] leading-snug text-ink hover:text-pen">
            {p.title}
          </Link>
        )}
        <p className="mt-0.5 flex flex-wrap gap-x-3 text-sm text-muted">
          <span>{fmtDate(p.date)}</span>
          {p.cited_by_count ? <span className="tabular">{plural(p.cited_by_count, "citation")}</span> : null}
        </p>
        {p.abstract ? (
          <p className="mt-1.5 max-w-[78ch] text-[0.9375rem] leading-relaxed text-ink-2">
            <Highlighted text={p.abstract} terms={terms} />
          </p>
        ) : null}
      </div>
      <SavePaperButton
        paperId={p.paper_id}
        topic={topic}
        compact
        source="topic"
        record={p.in_collection ? undefined : { paper_id: p.paper_id, title: p.title, url: p.url, date: p.date, cited_by_count: p.cited_by_count }}
      />
    </li>
  );
}

function RoadmapTab({ ws, onOpen }: { ws: Workspace; onOpen: (tab: TabId, subtopic?: number) => void }) {
  const road = useQuery({ queryKey: ["roadmap", ws.key], queryFn: () => api.get<Roadmap>(`/topics/${ws.key}/roadmap`), staleTime: Infinity });
  if (road.isError) return <ErrorState error={road.error} title="The roadmap didn't load" onRetry={() => road.refetch()} />;
  if (!road.data) return <ListSkeleton rows={4} />;
  return <RoadmapView road={road.data} ws={ws} onOpen={onOpen} />;
}

// ---------------------------------------------------------------------------
// Open problems
// ---------------------------------------------------------------------------
function useGaps(key: string) {
  return useQuery({
    queryKey: ["gaps", key],
    queryFn: async () => {
      try {
        return await api.get<GapsResult>(`/topics/${key}/gaps`);
      } catch (e) {
        if (e instanceof ApiError && e.status === 404) return null;
        throw e;
      }
    },
  });
}

function ProblemsTab({ ws }: { ws: Workspace }) {
  const qc = useQueryClient();
  const { push } = useToast();
  const gaps = useGaps(ws.key);
  const build = useBuild(() => qc.invalidateQueries({ queryKey: ["gaps", ws.key] }));
  const [recheckId, setRecheckId] = useState<string | null>(null);
  const recheck = useBuild<GapCard>((_, card) => {
    setRecheckId(null);
    if (card) {
      qc.setQueryData<GapsResult | null>(["gaps", ws.key], (old) =>
        old
          ? {
              ...old,
              cards: old.cards.map((c) => (c.id === card.id ? card : c)),
              area_cards: old.area_cards.map((c) => (c.id === card.id ? card : c)),
            }
          : old,
      );
      push({ tone: "ok", text: "Novelty check updated." });
    }
  });

  const startGaps = (refresh = false) =>
    build.start(() => api.post<JobStarted>(`/topics/${ws.key}/gaps`, {}, { refresh: refresh || undefined }));

  if (build.state.phase === "running" || build.state.phase === "starting")
    return <JobProgress job={build.state.phase === "running" ? build.state.job : null} steps={GAP_STEPS} />;
  if (gaps.isLoading) return <ListSkeleton rows={3} />;
  if (gaps.isError) return <ErrorState error={gaps.error} onRetry={() => gaps.refetch()} />;
  const data = gaps.data;
  if (!data)
    return (
      <div className="graph-paper rounded-[14px] border border-line px-6 py-10 md:px-10">
        <h2 className="serif max-w-[30ch] text-[1.875rem] leading-tight text-ink">What is still unsolved in “{ws.query}”?</h2>
        <p className="mt-3 max-w-[64ch] text-ink-2">
          ScholarGrid looks for problems that authors themselves call open, method and problem pairs nobody has tried,
          narrow evaluations and conflicting results. Each card quotes its evidence and is checked against recent papers.
        </p>
        <p className="mt-2 max-w-[64ch] text-sm text-muted">
          This takes about a minute and uses roughly 16 requests of the free AI allowance. Without AI the cards are
          written from templates.
        </p>
        {build.state.phase === "error" ? (
          <Callout tone="error" className="mt-4">
            {build.state.message}
          </Callout>
        ) : null}
        <Button variant="primary" size="lg" className="mt-6" onClick={() => startGaps()}>
          Find open problems
        </Button>
      </div>
    );

  const stats = data.stats ?? {};
  return (
    <div className="space-y-10">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h2 className="serif text-[1.875rem] leading-tight text-ink">{plural(data.cards.length, "open problem")}</h2>
          <p className="mt-1 max-w-[70ch] text-[0.9375rem] text-muted">
            Ranked by evidence, novelty, feasibility, specificity and recency. Treat each as a lead to discuss with a
            supervisor: quiet areas in this collection do not prove that nobody has worked on something.
          </p>
        </div>
        <Button size="sm" onClick={() => startGaps(true)}>
          <RefreshCw className="size-3.5" aria-hidden /> Regenerate
        </Button>
      </div>
      {stats.quota_stopped ? (
        <Callout tone="warn" title="The free AI allowance ran out part-way">
          Some cards use template wording. Regenerate after the daily reset for full cards.
        </Callout>
      ) : null}
      {data.cards.length ? (
        <div className="space-y-5">
          {data.cards.map((c, i) => (
            <GapCardView
              key={c.id}
              card={c}
              topic={ws.query}
              defaultOpen={i === 0}
              planHref={`/plan?ws=${ws.key}&gap=${c.id}`}
              rechecking={recheckId === c.id}
              onRecheck={() => {
                setRecheckId(c.id);
                recheck.start(() => api.post<Job>("/gaps/recheck", { ws_key: ws.key, card: c }));
              }}
            />
          ))}
        </div>
      ) : (
        <EmptyState title="No well-supported open problems here yet">
          The detectors need several papers that state the same problem, or enough extracted facets. Try a broader
          topic, or look at the cards from the wider area below.
        </EmptyState>
      )}
      {data.area_cards.length ? (
        <section>
          <h2 className="serif text-[1.5rem] text-ink">From the wider area</h2>
          <p className="mt-1 text-[0.9375rem] text-muted">Problems already found for the research areas this topic sits in.</p>
          <div className="mt-4 space-y-5">
            {data.area_cards.map((c) => (
              <GapCardView key={c.id} card={c} topic={ws.query} planHref={`/plan?ws=${ws.key}&gap=${c.id}`} />
            ))}
          </div>
        </section>
      ) : null}
      {data.already_explored.length ? (
        <section>
          <h2 className="serif text-[1.5rem] text-ink">Already explored</h2>
          <p className="mt-1 text-[0.9375rem] text-muted">These looked open, but a recent paper seems to address them.</p>
          <div className="mt-4 space-y-5">
            {data.already_explored.map((c) => (
              <GapCardView key={c.id} card={c} topic={ws.query} />
            ))}
          </div>
        </section>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Papers
// ---------------------------------------------------------------------------
function PlanTab({ ws, onOpen }: { ws: Workspace; onOpen: (tab: TabId) => void }) {
  const gaps = useGaps(ws.key);
  if (gaps.isLoading) return <ListSkeleton rows={2} />;
  if (gaps.isError) return <ErrorState error={gaps.error} onRetry={() => gaps.refetch()} />;
  const cards = gaps.data ? [...gaps.data.cards, ...gaps.data.area_cards].slice(0, 8) : [];
  if (!cards.length)
    return (
      <EmptyState title="Choose an open problem first" action={<Button variant="primary" onClick={() => onOpen("problems")}>Go to open problems</Button>}>
        A plan starts from one problem. Find the open problems of this topic, then come back to turn one into a first project.
      </EmptyState>
    );
  return (
    <div className="max-w-[860px]">
      <h2 className="serif text-[1.875rem] leading-tight text-ink">Which problem do you want to plan?</h2>
      <p className="mt-2 max-w-[66ch] text-ink-2">
        You get a starter plan with a research question, baselines, datasets, milestones and risks, which you can edit and show to a supervisor.
      </p>
      <ul className="mt-6 divide-y divide-line border-y border-line">
        {cards.map((c) => (
          <li key={c.id} className="flex flex-col gap-3 py-4 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
            <div className="min-w-0">
              <p className="serif text-[1.125rem] leading-snug text-ink">{c.title}</p>
              <p className="mt-0.5 text-sm text-muted">
                {c.confidence} confidence, {c.feasibility} feasibility{c.beginner_friendly ? ", good first project" : ""}
              </p>
            </div>
            <LinkButton href={`/plan?ws=${ws.key}&gap=${c.id}`} size="sm" className="shrink-0 self-start">Plan this <ArrowRight className="size-4" aria-hidden /></LinkButton>
          </li>
        ))}
      </ul>
    </div>
  );
}

function PapersTab({ ws, topic, initialSub }: { ws: Workspace; topic: string; initialSub: string | null }) {
  const top = ws.subtopics.filter((s) => s.parent === null);
  const [sub, setSub] = useState<string>(initialSub ?? "all");
  const [order, setOrder] = useState<"relevance" | "newest" | "cited">("relevance");
  const [limit, setLimit] = useState(40);
  const papers = useMemo(() => {
    let ps = ws.papers.filter((p) => sub === "all" || String(p.subtopic) === sub || String(p.micro) === sub);
    if (order === "newest") ps = [...ps].sort((a, b) => b.date.localeCompare(a.date));
    if (order === "cited") ps = [...ps].sort((a, b) => b.cited_by_count - a.cited_by_count);
    return ps;
  }, [ws.papers, sub, order]);
  const terms = ws.query.split(/\s+/).filter((w) => w.length > 3);
  return (
    <div>
      <div className="flex flex-wrap items-end gap-3">
        <div className="w-64">
          <label htmlFor="subf" className="mb-1 block text-sm font-semibold">Sub-topic</label>
          <Select id="subf" value={sub} onChange={(e) => setSub(e.target.value)}>
            <option value="all">All sub-topics ({ws.papers.length})</option>
            {top.map((s) => (
              <option key={s.id} value={String(s.id)}>
                {s.name} ({s.size})
              </option>
            ))}
          </Select>
        </div>
        <div className="w-48">
          <label htmlFor="ord" className="mb-1 block text-sm font-semibold">Order</label>
          <Select id="ord" value={order} onChange={(e) => setOrder(e.target.value as typeof order)}>
            <option value="relevance">Best match</option>
            <option value="newest">Newest</option>
            <option value="cited">Most cited</option>
          </Select>
        </div>
        <p className="pb-2 text-sm text-muted">{plural(papers.length, "paper")}</p>
      </div>
      <ul className="mt-2 divide-y divide-line">
        {papers.slice(0, limit).map((p) => (
          <WsPaperRow key={p.paper_id} p={p} topic={topic} terms={terms} />
        ))}
      </ul>
      {papers.length > limit ? (
        <div className="mt-6 flex justify-center">
          <Button onClick={() => setLimit((l) => l + 60)}>Show more papers</Button>
        </div>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------
function TopicView({ query }: { query: string }) {
  const router = useRouter();
  const sp = useSearchParams();
  const asked = sp.get("tab");
  const tab: TabId = TABS.find((t) => t.id === asked)?.id ?? "roadmap";
  const qc = useQueryClient();
  const [key, setKey] = useState<string | null>(null);
  const [fullOverview, setFullOverview] = useState(false);
  const { createProject, activeId, active } = useProject();
  const { push } = useToast();

  const build = useBuild((k) => {
    if (k) {
      setKey(k);
      qc.invalidateQueries({ queryKey: ["topic", k] });
      qc.invalidateQueries({ queryKey: ["recent-topics"] });
    }
  });
  const { start } = build;

  useEffect(() => {
    setKey(null);
    start(() => api.post<JobStarted>("/topics", { query }));
  }, [query, start]);

  const ws = useQuery({
    queryKey: ["topic", key],
    queryFn: () => api.get<Workspace>(`/topics/${key}`),
    enabled: !!key,
    staleTime: Infinity,
  });

  const tabsRef = useRef<HTMLDivElement>(null);
  const setTab = (t: TabId, subtopic?: number) => {
    router.replace(`/topic?q=${encodeURIComponent(query)}&tab=${t}${subtopic != null ? `&sub=${subtopic}` : ""}`, { scroll: false });
    // Coming from far down one section, start the next one at its top.
    const top = tabsRef.current?.getBoundingClientRect().top ?? 0;
    if (top < 70) window.scrollTo({ top: window.scrollY + top - 64 });
  };

  if (build.state.phase === "error")
    return (
      <ErrorState
        error={build.state.message}
        title="This topic couldn't be mapped"
        onRetry={() => start(() => api.post<JobStarted>("/topics", { query }))}
      />
    );
  if (!ws.data) {
    const job = build.state.phase === "running" ? build.state.job : null;
    return (
      <div className="mx-auto max-w-2xl py-6">
        <p className="text-sm text-muted">Mapping the topic</p>
        <h1 className="serif mb-6 mt-1 text-[2.25rem] leading-tight text-ink">{query}</h1>
        {ws.isError ? <ErrorState error={ws.error} /> : <JobProgress job={job} steps={BUILD_STEPS} label="Checking for a saved map…" />}
        <p className="mt-4 text-sm text-muted">
          The first time takes up to a minute while the papers are grouped and described in plain language. After that it opens
          instantly.
        </p>
      </div>
    );
  }

  const w = ws.data;
  const top = w.subtopics.filter((s) => s.parent === null);
  const saveAsProject = async () => {
    const p = await createProject(query.charAt(0).toUpperCase() + query.slice(1), query);
    push({ tone: "ok", text: `Created “${p.title}”. Saved items go there now.`, href: `/projects/${p.id}`, hrefLabel: "Open" });
  };

  return (
    <>
      <header className="mb-8">
        <p className="text-sm text-muted">
          {plural(w.papers.length, "paper")} in {plural(top.length, "sub-topic")}
        </p>
        <h1 className="serif mt-1 text-[2.5rem] leading-[1.08] tracking-[-0.015em] text-ink md:text-[3rem]">{w.query}</h1>
        {w.overview.summary ? (
          <div className="mt-4">
            <p className={clsx("prose-read text-[1.125rem]", !fullOverview && "line-clamp-3")}>{w.overview.summary}</p>
            {fullOverview && w.overview.how_they_relate ? <p className="prose-read mt-2 text-muted">{w.overview.how_they_relate}</p> : null}
            <button onClick={() => setFullOverview((v) => !v)} className="mt-1 text-sm font-medium text-pen underline underline-offset-2" aria-expanded={fullOverview}>
              {fullOverview ? "Show less" : "Read the full overview"}
            </button>
          </div>
        ) : null}
        <div className="mt-5 flex flex-wrap gap-2">
          {!activeId || (active && active.topic_query !== query) ? (
            <Button size="sm" onClick={saveAsProject}>
              <FolderPlus className="size-4" aria-hidden /> Start a project for this topic
            </Button>
          ) : null}
          <Button size="sm" variant="ghost" onClick={() => start(() => api.post<JobStarted>("/topics", { query, refresh: true }))}>
            <RefreshCw className="size-3.5" aria-hidden /> Rebuild
          </Button>
        </div>
        {w.warnings.length ? (
          <div className="mt-4 space-y-2">
            {w.warnings.map((m) => (
              <Callout key={m} tone="warn">{m}</Callout>
            ))}
          </div>
        ) : null}
      </header>

      <div ref={tabsRef} role="tablist" aria-label="Topic sections" className="sticky top-16 z-30 -mx-4 mb-8 flex gap-1 overflow-x-auto border-b border-line bg-paper/95 px-4 backdrop-blur md:mx-0 md:px-0">
        {TABS.map((t, i) => (
          <button
            key={t.id}
            ref={tab === t.id ? revealTab : undefined}
            role="tab"
            aria-selected={tab === t.id}
            onClick={() => setTab(t.id)}
            className={clsx(
              "-mb-px whitespace-nowrap border-b-2 px-3 py-3 text-[0.9375rem] font-semibold transition-colors",
              tab === t.id ? "border-pen text-pen" : "border-transparent text-muted hover:text-ink",
            )}
          >
            <span className={clsx("mr-1.5 font-normal tabular", tab === t.id ? "text-pen" : "text-muted")}>{i + 1}</span>{" "}
            {t.label}
          </button>
        ))}
      </div>

      <div role="tabpanel" aria-label={TABS.find((t) => t.id === tab)!.label}>
        {tab === "roadmap" ? <RoadmapTab ws={w} onOpen={setTab} /> : null}
        {tab === "map" ? (
          <MapExplorer topicKey={w.key} topicName={w.query} className="h-[calc(100dvh-9.5rem)] min-h-[560px] overflow-hidden rounded-[14px] border border-line" />
        ) : null}
        {tab === "papers" ? <PapersTab key={sp.get("sub") ?? "all"} ws={w} topic={query} initialSub={sp.get("sub")} /> : null}
        {tab === "problems" ? <ProblemsTab ws={w} /> : null}
        {tab === "plan" ? <PlanTab ws={w} onOpen={setTab} /> : null}
      </div>
      {NEXT[tab] ? (
        <div className="mt-12 flex flex-wrap items-center justify-between gap-4 border-t border-line pt-6">
          <p className="text-muted">{NEXT[tab].note}</p>
          <Button onClick={() => setTab(NEXT[tab]!.to)}>{NEXT[tab].label} <ArrowRight className="size-4" aria-hidden /></Button>
        </div>
      ) : null}
    </>
  );
}

function TopicPage() {
  const q = (useSearchParams().get("q") ?? "").trim();
  return (
    <Container>
      {q ? (
        <TopicView query={q} />
      ) : (
        <EmptyState title="Which topic?" action={<Link href="/" className="font-medium text-pen underline">Describe a topic</Link>}>
          Open a topic from the start page.
        </EmptyState>
      )}
    </Container>
  );
}

/** On a phone the step tabs scroll sideways; keep the open one in sight. */
function revealTab(el: HTMLButtonElement | null) {
  const bar = el?.parentElement;
  if (el && bar) bar.scrollLeft = el.offsetLeft - (bar.clientWidth - el.offsetWidth) / 2;
}

export default function Page() {
  return (
    <Suspense fallback={null}>
      <TopicPage />
    </Suspense>
  );
}
