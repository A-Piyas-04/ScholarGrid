"use client";

import { useSearchParams } from "next/navigation";
import { Suspense } from "react";
import type { Level } from "@/components/map/AtlasMap";
import { MapExplorer } from "@/components/map/MapExplorer";

function MapPage() {
  const sp = useSearchParams();
  const paper = sp.get("paper");
  const area = Number(sp.get("area") ?? NaN);
  const initial: Level | undefined = paper ? { kind: "paper", id: paper } : Number.isInteger(area) && area >= 0 ? { kind: "area", id: area } : undefined;
  return (
    <>
      <h1 className="sr-only">Research map</h1>
      <MapExplorer key={`${paper}|${area}`} initial={initial} className="h-[calc(100dvh-4rem)]" />
    </>
  );
}

export default function Page() {
  return (
    <Suspense fallback={null}>
      <MapPage />
    </Suspense>
  );
}
