"use client";

/** A topic's learning roadmap: numbered stages in reading order, each with a few papers and a way to mark it done. */
import clsx from "clsx";
import { ArrowRight, Check, ChevronDown } from "lucide-react";
import { useState } from "react";
import { MonthlyBars } from "@/components/charts";
import { ReadingItemRow } from "@/components/reading";
import { Button, Tag } from "@/components/ui";
import { plural } from "@/lib/format";
import { useLocalStorage } from "@/lib/hooks";
import type { Roadmap, RoadmapStage, Subtopic, Workspace } from "@/lib/types";

const KIND: Record<string, string> = { prepare: "Before you start", foundations: "Foundations", subtopic: "Sub-topic", frontier: "Frontier", problems: "Open problems" };

function SubtopicFacts({ sub }: { sub: Subtopic }) {
  const facets = Object.entries(sub.top_facets ?? {}).filter(([, v]) => v.length);
  return (
    <div className="mt-4 space-y-6 rounded-[10px] bg-surface-2 p-4 md:p-5">
      {sub.key_concepts.length ? (
        <section>
          <h4 className="text-sm font-semibold text-ink">Terms to know</h4>
          <dl className="mt-2 grid gap-x-8 gap-y-3 sm:grid-cols-2">
            {sub.key_concepts.map((c) => (
              <div key={c.term}>
                <dt className="font-medium text-ink">{c.term}</dt>
                <dd className="text-[0.9375rem] text-ink-2">{c.meaning}</dd>
              </div>
            ))}
          </dl>
        </section>
      ) : null}
      {facets.length ? (
        <section>
          <h4 className="text-sm font-semibold text-ink">Common in these papers</h4>
          <dl className="mt-2 grid gap-x-8 gap-y-2 sm:grid-cols-2">
            {facets.slice(0, 4).map(([k, vals]) => (
              <div key={k}>
                <dt className="text-sm capitalize text-muted">{k}s</dt>
                <dd className="text-[0.9375rem] text-ink-2">{vals.map((v) => `${v[0]} (${v[1]})`).join(", ")}</dd>
              </div>
            ))}
          </dl>
        </section>
      ) : null}
      <section>
        <MonthlyBars series={sub.monthly} label="Papers per month" />
        <p className="mt-1 text-sm text-muted">{Math.round(sub.recent_share * 100)}% of these papers are from the last 12 months.</p>
      </section>
    </div>
  );
}

function Stage({ stage, n, last, done, onDone, sub, topic, onOpen }: {
  stage: RoadmapStage;
  n: number;
  last: boolean;
  done: boolean;
  onDone: () => void;
  sub?: Subtopic;
  topic: string;
  onOpen: (tab: "papers" | "problems", subtopic?: number) => void;
}) {
  const [more, setMore] = useState(false);
  return (
    <li id={stage.id} className="grid scroll-mt-36 grid-cols-[2.5rem_minmax(0,1fr)] gap-x-3 md:grid-cols-[3rem_minmax(0,1fr)] md:gap-x-5">
      <div className="flex flex-col items-center" aria-hidden>
        <span className={clsx("serif flex size-9 shrink-0 items-center justify-center rounded-full border text-lg tabular md:size-10",
          done ? "border-verd bg-verd text-surface" : stage.kind === "subtopic" ? "border-line-strong bg-surface text-ink" : "border-ink bg-surface text-ink")}>
          {done ? <Check className="size-5" /> : n}
        </span>
        {!last ? <span className={clsx("mt-1 w-px flex-1", done ? "bg-verd/50" : "bg-line-strong")} /> : null}
      </div>
      <section aria-labelledby={`${stage.id}-t`} className={clsx("min-w-0", last ? "pb-2" : "pb-12")}>
        <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
          <div className="min-w-0">
            <p className="text-sm text-muted">
              {KIND[stage.kind]}
              {stage.n_papers ? `, ${plural(stage.n_papers, "paper")}` : ""}
            </p>
            <h3 id={`${stage.id}-t`} className="serif text-[1.5rem] leading-tight text-ink md:text-[1.75rem]">{stage.title}</h3>
          </div>
          {stage.kind !== "problems" ? (
            <button type="button" aria-pressed={done} onClick={onDone}
                    className={clsx("inline-flex h-9 shrink-0 items-center gap-1.5 rounded-[7px] border px-3 text-sm font-medium",
                      done ? "border-verd/40 bg-verd-soft text-verd" : "border-line-strong bg-surface text-ink-2 hover:border-verd hover:text-verd")}>
              <Check className="size-4" aria-hidden /> {done ? "Done" : "Mark as done"}
            </button>
          ) : null}
        </div>
        {stage.purpose ? <p className="mt-2 max-w-[68ch] text-[1.0625rem] leading-relaxed text-ink-2">{stage.purpose}</p> : null}
        {stage.builds_on.length ? (
          <p className="mt-2 max-w-[68ch] text-[0.9375rem] text-muted">
            Builds on{" "}
            {stage.builds_on.map((b, k) => (
              <span key={b.id}>
                {k ? " and " : ""}
                <a href={`#subtopic-${b.id}`} className="text-pen underline decoration-pen/30 underline-offset-2 hover:decoration-pen">{b.name}</a> ({plural(b.n, "citation")})
              </span>
            ))}
            .
          </p>
        ) : null}
        {stage.entry ? (
          <p className="mt-3 max-w-[68ch] border-l-2 border-verd pl-3 text-[0.9375rem] text-ink-2">
            <span className="font-semibold text-verd">Where to start: </span>{stage.entry}
          </p>
        ) : null}
        {stage.topics.length ? (
          <div className="mt-3 flex flex-wrap items-center gap-1.5">
            <span className="mr-1 text-sm text-muted">{stage.kind === "prepare" ? "Know these:" : stage.kind === "problems" ? "Most stated in:" : "Inside it:"}</span>
            {stage.topics.map((t) => <Tag key={t} tone="plain">{t}</Tag>)}
          </div>
        ) : null}
        {stage.papers.length ? (
          <ol className="mt-4 divide-y divide-line border-y border-line">
            {stage.papers.map((p) => <ReadingItemRow key={p.paper_id} it={p} topic={topic} />)}
          </ol>
        ) : null}
        {stage.kind === "subtopic" ? (
          <div className="mt-3 flex flex-wrap gap-x-5 gap-y-1 text-sm font-medium">
            <button type="button" onClick={() => onOpen("papers", stage.subtopic ?? undefined)} className="inline-flex h-9 items-center text-pen hover:underline">All {plural(stage.n_papers, "paper")}</button>
            {sub ? (
              <button type="button" onClick={() => setMore((m) => !m)} aria-expanded={more} className="inline-flex h-9 items-center gap-1 text-pen hover:underline">
                {more ? "Hide" : "Show"} key terms and activity <ChevronDown className={clsx("size-4 transition-transform", more && "rotate-180")} aria-hidden />
              </button>
            ) : null}
            {stage.n_open_problems ? <span className="inline-flex h-9 items-center font-normal text-muted">{plural(stage.n_open_problems, "open problem")} stated by authors</span> : null}
          </div>
        ) : null}
        {more && sub ? <SubtopicFacts sub={sub} /> : null}
        {stage.kind === "problems" ? (
          <Button variant="primary" size="lg" className="mt-5" onClick={() => onOpen("problems")}>
            See open problems <ArrowRight className="size-4" aria-hidden />
          </Button>
        ) : null}
      </section>
    </li>
  );
}

export function RoadmapView({ road, ws, onOpen }: { road: Roadmap; ws: Workspace; onOpen: (tab: "papers" | "problems", subtopic?: number) => void }) {
  const [done, setDone] = useLocalStorage<string[]>(`sg-road:${road.query.toLowerCase()}`, []);
  // Sub-topics get new numbers when a topic is rebuilt, so progress is remembered by title.
  const steps = road.stages.filter((s) => s.kind !== "problems");
  const isDone = (s: RoadmapStage) => done.includes(s.title);
  const nDone = steps.filter(isDone).length;
  const next = steps.find((s) => !isDone(s));
  const subs = new Map(ws.subtopics.map((s) => [s.id, s]));
  return (
    <div className="grid gap-10 lg:grid-cols-[minmax(0,1fr)_17rem]">
      <div className="min-w-0">
        <p className="mb-8 max-w-[68ch] text-[1.0625rem] text-ink-2">
          Work through this from top to bottom.{" "}
          {road.order_basis === "citations"
            ? "Sub-topics that the others cite most come first, so each step prepares you for the next."
            : "There are too few citations between these sub-topics to order them by, so the oldest work comes first."}
        </p>
        <ol>
          {road.stages.map((s, i) => (
            <Stage key={s.id} stage={s} n={i + 1} last={i === road.stages.length - 1} done={isDone(s)} topic={road.query} onOpen={onOpen}
                   sub={s.subtopic != null ? subs.get(s.subtopic) : undefined}
                   onDone={() => setDone(isDone(s) ? done.filter((t) => t !== s.title) : [...done, s.title])} />
          ))}
        </ol>
      </div>
      <aside className="order-first lg:order-none lg:sticky lg:top-36 lg:self-start">
        <div className="rounded-[10px] border border-line bg-surface p-4">
          <p className="text-sm font-semibold text-ink">{nDone ? `${nDone} of ${steps.length} steps done` : `${steps.length} steps`}</p>
          <div className="mt-2 h-1.5 rounded-full bg-surface-2" role="progressbar" aria-label="Roadmap progress" aria-valuemin={0} aria-valuemax={steps.length} aria-valuenow={nDone}>
            <div className="h-1.5 rounded-full bg-verd transition-[width]" style={{ width: `${(nDone / Math.max(1, steps.length)) * 100}%` }} />
          </div>
          {next && nDone ? <p className="mt-3 text-sm text-muted">Next: <a href={`#${next.id}`} className="font-medium text-pen hover:underline">{next.title}</a></p> : null}
          <ol className="mt-3 hidden space-y-0.5 border-t border-line pt-3 lg:block">
            {road.stages.map((s, i) => (
              <li key={s.id}>
                <a href={`#${s.id}`} className="flex gap-2 rounded-[6px] px-1.5 py-1 text-sm text-ink-2 hover:bg-surface-2 hover:text-pen">
                  <span className={clsx("w-4 shrink-0 text-right tabular", isDone(s) ? "text-verd" : "text-muted")}>{isDone(s) ? "✓" : i + 1}</span>
                  <span className="min-w-0">{s.title}</span>
                </a>
              </li>
            ))}
          </ol>
        </div>
      </aside>
    </div>
  );
}
