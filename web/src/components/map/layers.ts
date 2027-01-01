/** The link layers of the map. Each has its own colour and its own line style, so colour is never the only cue. */
export type Layer = "cites" | "shared" | "similar";
export type Relation = "cites" | "cited_by" | "shared" | "similar";

export const RELATIONS: Relation[] = ["cites", "cited_by", "shared", "similar"];

export const LAYERS: { id: Layer; label: string; short?: string; help: string; color: string; dash?: string }[] = [
  { id: "cites", label: "Citations", help: "An arrow points from a paper to the work it cites.", color: "var(--pen)" },
  { id: "shared", label: "Shared references", short: "Shared refs", help: "Both papers cite at least two of the same works.", color: "var(--amber)", dash: "7 4" },
  { id: "similar", label: "Similar meaning", short: "Similar", help: "The two abstracts are about nearly the same thing.", color: "var(--verd)", dash: "2 4" },
];

export const layerOf = (r: Relation): Layer => (r === "cited_by" ? "cites" : r);
export const styleOf = (r: Relation) => LAYERS.find((l) => l.id === layerOf(r))!;

export const RELATION_TITLE: Record<Relation, string> = {
  cites: "It builds on",
  cited_by: "Builds on it",
  shared: "Shares its references",
  similar: "Closest in meaning",
};

export function relationText(r: Relation, value: number): string {
  if (r === "cites") return "cited by this paper";
  if (r === "cited_by") return "cites this paper";
  if (r === "shared") return `${value} references in common`;
  return `similarity ${value.toFixed(2)}`;
}
