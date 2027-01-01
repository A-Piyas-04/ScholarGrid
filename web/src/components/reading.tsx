"use client";

import Link from "next/link";
import { paperHref, plural } from "@/lib/format";
import type { ReadingItem } from "@/lib/types";
import { SavePaperButton } from "./paper";
import { Tag } from "./ui";

const STEPS: { id: string; title: string; note: string }[] = [
  { id: "survey", title: "Start with a survey", note: "Overviews that map the whole topic and its vocabulary." },
  { id: "foundation", title: "Read the foundations", note: "Older papers that many papers here build on. Read them oldest first." },
  { id: "recent", title: "Catch up on key recent work", note: "The most-cited papers of the last two years." },
  { id: "frontier", title: "Look at the frontier", note: "The newest central papers, often listing open problems." },
];

const LEVEL: Record<string, string> = { intro: "Introductory", intermediate: "Intermediate", advanced: "Advanced" };

/** One paper to read, with the reason to read it. Papers outside the collection open at their source. */
export function ReadingItemRow({ it, topic }: { it: ReadingItem; topic?: string }) {
  const title = "serif text-[1.125rem] leading-snug text-ink hover:text-pen hover:underline decoration-1 underline-offset-[3px]";
  const record = it.in_corpus
    ? undefined
    : { paper_id: it.paper_id, title: it.title, url: it.url, date: it.year ? `${it.year}` : "", cited_by_count: it.cited_by_count };
  return (
    <li className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 py-4">
      <div className="min-w-0">
        {it.in_corpus || !it.url ? (
          it.in_corpus ? <Link href={paperHref(it.paper_id)} className={title}>{it.title}</Link> : <span className="serif text-[1.125rem] leading-snug text-ink">{it.title}</span>
        ) : (
          <a href={it.url} target="_blank" rel="noopener noreferrer" className={title}>{it.title}</a>
        )}
        <p className="mt-0.5 flex flex-wrap items-center gap-x-3 text-sm text-muted">
          {it.year ? <span>{it.year}</span> : null}
          {it.cited_by_count ? <span className="tabular">{plural(it.cited_by_count, "citation")}</span> : null}
          {!it.in_corpus ? <span>outside the collection</span> : null}
          {it.level ? <Tag tone="outline">{LEVEL[it.level] ?? it.level}</Tag> : null}
        </p>
        <p className="mt-1.5 max-w-[70ch] text-[0.9375rem] text-ink-2">{it.why_read || it.reason}</p>
        {it.what_you_learn ? <p className="mt-0.5 max-w-[70ch] text-[0.9375rem] text-muted">You&apos;ll learn: {it.what_you_learn}</p> : null}
        {it.why_read && it.reason ? <p className="mt-0.5 max-w-[70ch] text-sm text-muted">{it.reason}</p> : null}
      </div>
      <SavePaperButton paperId={it.paper_id} topic={topic} record={record} source="reading_path" compact />
    </li>
  );
}

export function ReadingPath({ items, topic }: { items: ReadingItem[]; topic?: string }) {
  const groups = STEPS.map((s) => ({ ...s, items: items.filter((i) => i.step === s.id) })).filter((g) => g.items.length);
  return (
    <div className="space-y-10">
      {groups.map((g) => (
        <section key={g.id} aria-labelledby={`step-${g.id}`}>
          <h3 id={`step-${g.id}`} className="serif text-[1.5rem] text-ink">{g.title}</h3>
          <p className="mt-0.5 text-[0.9375rem] text-muted">{g.note}</p>
          <ol className="mt-3 divide-y divide-line border-y border-line">
            {g.items.map((it) => <ReadingItemRow key={it.paper_id} it={it} topic={topic} />)}
          </ol>
        </section>
      ))}
    </div>
  );
}
