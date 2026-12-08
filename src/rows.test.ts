import { expect, test } from "bun:test";
import { archivedBy } from "./archive.ts";
import { listRows } from "./rows.ts";
import { sessionKey, type Session } from "./session.ts";
import type { DashStore } from "./store.ts";

const HOUR = 3600_000;
const NOW = 1_800_000_000_000;

const session = (id: string, over: Partial<Session> = {}): Session => ({
  machine: "here", harness: "claude", key: sessionKey("here", "claude", id), id, title: id, cwd: "/src", status: "done",
  prompted: true, detail: "", updatedAt: NOW - HOUR, model: "", archived: false, stoppable: false, ...over,
});

// The store's row questions over a fixed list: nothing stopping, no failing source.
function rows(sessions: Session[], marks: Parameters<typeof listRows>[1] = {}) {
  const store = {
    state: { marks: { here: {} }, sources: {} },
    rows: () => sessions,
    archivedBy: (s: Session, now: number, keep: boolean) => archivedBy(s, {}, now, (keep ? 120 : 24) * HOUR),
    stale: () => false,
    stopping: () => false,
    stopFailed: () => undefined,
  } as unknown as DashStore;
  return Object.fromEntries(listRows(store, marks, NOW, true).map((r) => [r.id, r]));
}

test("each row carries its section, why it is archived, and whether it is listed", () => {
  const r = rows([
    session("working", { status: "working" }),
    session("old", { updatedAt: NOW - 30 * HOUR }),
    session("kept", { updatedAt: NOW - 30 * HOUR }),
    session("gone", { archived: true }),
    session("draft", { status: "idle", prompted: false }),
    session("empty-outcome", { status: "done", prompted: false }),
  ], { [sessionKey("here", "claude", "kept")]: { tags: ["keep"] } });
  expect([r.working!.section, r.working!.archived, r.working!.spins]).toEqual(["working", false, true]);
  expect([r.old!.section, r.old!.archivedBy]).toEqual(["archived", "age"]);
  expect([r.kept!.section, r.kept!.archivedBy]).toEqual(["finished", undefined]);
  expect(r.gone!.archivedBy).toBe("harness");
  expect([r.draft!.hidden, r["empty-outcome"]!.hidden, r.old!.hidden]).toEqual([true, true, false]);
});

test("order runs Working, Needs input, Finished with failed first, then Archived", () => {
  const r = rows([
    session("done-new", { updatedAt: NOW - 1000 }),
    session("failed-old", { status: "failed", detail: "boom\nmore", updatedAt: NOW - 5000 }),
    session("needs", { status: "needs" }),
    session("work-new", { status: "working", updatedAt: NOW - 1000 }),
    session("work-old", { status: "working", updatedAt: NOW - 9000 }),
    session("archived", { archived: true }),
  ]);
  const ordered = Object.values(r).sort((a, b) => a.order - b.order).map((x) => x.id);
  expect(ordered).toEqual(["work-old", "work-new", "needs", "failed-old", "done-new", "archived"]);
  expect([r["failed-old"]!.gutter, r["failed-old"]!.note, r.needs!.gutter]).toEqual(["×", "boom", "!"]);
});

test("the badge is the label or first tag, and the title drops what the badge says", () => {
  const key = sessionKey("here", "claude", "t");
  const r = rows([session("t", { title: "taxproc-1970 rate validation" })], { [key]: { tags: ["keep", "TAXPROC-1970"] } });
  expect([r.t!.badge, r.t!.displayTitle, r.t!.tags]).toEqual(["TAXPROC-1970", "rate validation", ["keep", "TAXPROC-1970"]]);
});
