// What a list row shows, decided once per session: the dashboard list, `watch` and `ls` all read
// it from here, and a program reading `watch` only renders the fields.
import { isUnprompted, type Session } from "./session.ts";
import type { DashStore } from "./store.ts";
import { badgeOf, KEEP_TAG, titleBeside, type Mark } from "./tags.ts";
import { colors, statusColor } from "./theme.ts";

export type Section = "working" | "needs" | "finished" | "archived";
/** In display order. */
export const SECTIONS: readonly { id: Section; label: string }[] = [
  { id: "working", label: "Working" },
  { id: "needs", label: "Needs input" },
  { id: "finished", label: "Finished" },
  { id: "archived", label: "Archived" },
];

export const sectionOf = (s: Pick<Session, "status">, archived: boolean): Section =>
  archived ? "archived" : s.status === "needs" ? "needs" : s.status === "working" ? "working" : "finished";

/**
 * `timedOut` false: a machine's archive marks may still be coming (they arrive with its Claude
 * record, usually after its other rows), and its rows stay hidden until then, or every archived
 * session would show in Finished for a moment.
 */
export function rowOf(store: DashStore, s: Session, mark: Mark | undefined, now: number, timedOut = true) {
  const archivedBy = store.archivedBy(s, now, !!mark?.tags.includes(KEEP_TAG));
  const stale = store.stale(s);
  const stopping = store.stopping(s);
  const stopFailed = store.stopFailed(s);
  // Red while its stop is running, and for as long as a failed stop leaves it running.
  const ending = stopping || stopFailed !== undefined;
  const st = s.status;
  const badge = badgeOf(mark);
  const statusText = stopping ? (s.stoppable ? "stopping…" : "archiving…") : stopFailed !== undefined ? `still running · stop failed: ${stopFailed}` : st === "failed" || st === "interrupted" ? st : "";
  return {
    section: sectionOf(s, !!archivedBy),
    /** Why it is in Archived: the harness's own archive, a dashboard mark, or its age. */
    archivedBy,
    /** Not listed: a draft never prompted, or a row whose machine's archive marks are not in yet. */
    hidden: isUnprompted(s) || (!timedOut && store.state.marks[s.machine] === undefined),
    /** Last known from a source that is failing now. */
    stale,
    stopFailed,
    badge,
    displayTitle: titleBeside(s.title, badge),
    /** The gutter cell; empty with `spins` means a spinner, empty without means nothing to say. */
    gutter: stopping ? "" : stopFailed !== undefined ? "×" : st === "working" ? (stale ? "⠿" : "") : st === "needs" ? "!" : st === "failed" ? "×" : st === "interrupted" ? "-" : "",
    spins: stopping || (st === "working" && !stale),
    /** Next to the gutter: what else is running. */
    also: s.background?.kind === "agent" ? "⑂" : s.background?.kind === "shell" ? "$" : "",
    /** The status line beside the title. */
    note: ((ending ? statusText : s.detail || statusText) ?? "").split("\n")[0]!,
    /** Of the gutter and the note. Dim: archived, or stale. */
    color: ending ? colors.error : archivedBy || stale ? colors.dim : statusColor(st),
  };
}
export type Row = ReturnType<typeof rowOf>;

// The section each session is in and when it got there: now if we watched it move, else its
// updatedAt when first seen. Outlives list remounts.
const entered = new Map<string, { section: Section; at: number }>();

/** Records section changes. `complete`: every source answered, so a row not in `rows` is gone. */
export function stampEntered(rows: Iterable<{ s: Session; section: Section }>, complete: boolean) {
  const seen = new Set<string>();
  for (const { s, section } of rows) {
    seen.add(s.key);
    const was = entered.get(s.key);
    if (was?.section !== section) entered.set(s.key, { section, at: was ? Date.now() : s.updatedAt });
  }
  if (complete) for (const k of entered.keys()) if (!seen.has(k)) entered.delete(k);
}

const since = (s: Session) => entered.get(s.key)?.at ?? s.updatedAt;
const oldestFirst = (a: Session, b: Session) => since(a) - since(b) || a.key.localeCompare(b.key);
const newestFirst = (a: Session, b: Session) => oldestFirst(b, a);
/**
 * Rows are ordered by when they entered their section, so updates never shuffle rows within one.
 * Working has its newest at the bottom, next to Needs input; Needs input and Finished are stacks,
 * with failed turns (the finished rows that want a look) heading Finished.
 */
export const sectionSorts: Record<Section, (a: Session, b: Session) => number> = {
  working: oldestFirst,
  needs: newestFirst,
  finished: (a, b) => Number(b.status === "failed") - Number(a.status === "failed") || newestFirst(a, b),
  archived: (a, b) => b.updatedAt - a.updatedAt || a.key.localeCompare(b.key),
};

/** Every session with its row fields, its tags, and `order`: its place in the list, top to bottom. */
export function listRows(store: DashStore, marks: Record<string, Mark>, now: number, timedOut: boolean) {
  const rows = store.rows().map((s) => ({ s, row: rowOf(store, s, marks[s.key], now, timedOut) }));
  stampEntered(rows.filter((r) => !r.row.hidden).map((r) => ({ s: r.s, section: r.row.section })), timedOut || Object.values(store.state.sources).every((src) => src.loaded));
  const at = (section: Section) => SECTIONS.findIndex((x) => x.id === section);
  const order = new Map(
    rows
      .slice()
      .sort((a, b) => at(a.row.section) - at(b.row.section) || sectionSorts[a.row.section](a.s, b.s))
      .map((r, i) => [r.s.key, i]),
  );
  return rows.map(({ s, row }) => ({ ...s, ...row, archived: !!row.archivedBy, order: order.get(s.key)!, ...(marks[s.key] ?? { tags: [] as string[] }) }));
}
