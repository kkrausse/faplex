// Session list across machines and harnesses, modeled on paseo-tui's list: 1-cell status gutter (plus a cell for what runs behind the row),
// sections Working → Needs input → Finished → Archived. Rows are ordered by when they entered their
// section, so live updates change badges (and sections) but never shuffle rows within one. Working
// has its newest at the bottom, so one you just answered lands next to Needs input; Needs input and
// Finished are stacks with their newest on top (failed turns above the rest of Finished). Archived
// keeps the order it had when the list opened.
import { TextAttributes, type MouseEvent, type ScrollBoxRenderable } from "@opentui/core";
import { useKeyboard, useTerminalDimensions } from "@opentui/solid";
import { Index, Match, Show, Switch, batch, createEffect, createMemo, createSignal, on } from "solid-js";
import type { Background, Session, Status } from "./session.ts";
import { DAEMON_START, isUnprompted } from "./session.ts";
import { QUIET } from "./errors.ts";
import { sourceKey, type DashStore } from "./store.ts";
import { colors, harnessShort, providerColor, spinner } from "./theme.ts";
import { age, fit, relTime, shortPath } from "./format.ts";
import { contextCell, subagentCell } from "./metrics.ts";

type Section = "needs" | "finished" | "working" | "archived";
const SECTIONS: { id: Section; label: string }[] = [
  { id: "working", label: "Working" },
  { id: "needs", label: "Needs input" },
  { id: "finished", label: "Finished" },
  { id: "archived", label: "Archived" },
];

// The section each session is in and when it got there: now if we watched it move, else its
// updatedAt when first seen. Outlives list remounts.
const entered = new Map<string, { section: Section; at: number }>();
const HEADER_H = 2;
const TITLE_MAX = 40;
const AGE_W = 3;
const GAP = " ";

const sectionOf = (s: Session, archived: boolean): Section =>
  archived ? "archived" : s.status === "needs" ? "needs" : s.status === "working" ? "working" : "finished";

/** The footer's account of the row's `⑂` / `$`. */
const runningText = (b: Background) =>
  (b.kind === "agent" ? `⑂ ${b.count} subagent${b.count > 1 ? "s" : ""} running` : `$ ${b.count > 1 ? `${b.count} shells` : "shell"} running`) + (b.label ? `: ${b.label}` : "");

export const label = (s: Pick<Session, "machine" | "harness">) => `${s.machine}·${s.harness}`;

type Item = { header: Section; count: number } | { row: Session; section: Section } | { menu: Session } | { newRow: true };
/** The selection key of the "new session" row above the list. */
const NEW = "\0new";

export function SessionList(props: {
  store: DashStore;
  initialSelected?: string;
  flash?: string;
  /** Ignore ⏎ for a moment after mounting: it was typed for the screen before. */
  swallowEnter?: boolean;
  /** False while a session pane is showing; the list then ignores keys. */
  active: () => boolean;
  /** Sessions with a live embedded client. */
  live: () => ReadonlySet<string>;
  /** Unused new chats; kept out of the list. */
  hidden: () => ReadonlySet<string>;
  /** Rows for used new chats their source hasn't reported yet. */
  extra: () => Session[];
  /** The real key of a placeholder row whose session turned up. */
  claimed: (key: string) => string | undefined;
  onOpen: (s: Session) => void;
  /** Open with a new client, closing the live one. */
  onReattach: (s: Session) => void;
  onNew: () => void;
  onQuit: () => void;
}) {
  const { state } = props.store;
  const enterFrom = props.swallowEnter ? Date.now() + 1000 : 0;
  const [selected, setSelected] = createSignal(props.initialSelected ?? "");
  const [filter, setFilter] = createSignal("");
  const [filtering, setFiltering] = createSignal(false);
  // ← on a row opens its actions under it; ⏎ runs one, ←, → or esc closes them.
  const [menu, setMenu] = createSignal<{ key: string; i: number }>();
  const [flash, setFlashRaw] = createSignal(props.flash ?? "");
  let flashTimer: ReturnType<typeof setTimeout> | undefined;
  const setFlash = (m: string) => {
    setFlashRaw(m);
    clearTimeout(flashTimer);
    if (m) flashTimer = setTimeout(() => setFlashRaw(""), 4000);
  };
  if (props.flash) setFlash(props.flash);
  let scroll: ScrollBoxRenderable | undefined;

  const now = Date.now();
  const [timedOut, setTimedOut] = createSignal(false);
  setTimeout(() => setTimedOut(true), 5000);
  // A machine's archive marks come with its Claude loop record, usually after its OpenCode and
  // Codex rows. Until they are here its rows stay off the list, or every archived session would
  // show up in Finished for a moment.
  const marked = (machine: string) => timedOut() || state.marks[machine] !== undefined;
  const all = createMemo(() => [...props.extra(), ...props.store.rows()].filter((s) => !props.hidden().has(s.key) && !isUnprompted(s) && marked(s.machine)));
  const archivedOf = (s: Session) => props.store.archivedOf(s, now);
  // Archived is collapsed unless the user moved into it: ↓ past the last row above it opens it, and
  // moving back up closes it. A selected row that moves there by itself (it aged out, or its host's
  // archive marks came in late) doesn't take the selection along.
  const initial = all().find((s) => s.key === props.initialSelected);
  const [showArchived, setShowArchived] = createSignal(!!initial && archivedOf(initial));
  const select = (s: Session | undefined) => {
    if (!s) return;
    batch(() => {
      setSelected(s.key);
      setShowArchived(archivedOf(s));
    });
  };
  const stopping = (s: Session) => !!state.archiving[s.key] && state.archiving[s.key]!.failed === undefined;
  /** The stop error of an archived session that is still running. */
  const stopFailed = (s: Session) => (s.stoppable ? state.archiving[s.key]?.failed : undefined);
  // Ready once every source answered, or after a few seconds so one slow host can't hold the order.
  const ready = () => timedOut() || Object.values(state.sources).every((s) => s.loaded);

  // Frozen once ready; until then rows sort live.
  const frozen = new Map<string, number>();
  const liveOrder = (a: Session, b: Session) => b.updatedAt - a.updatedAt;
  createEffect(() => {
    if (!ready() || frozen.size) return;
    all().slice().sort(liveOrder).forEach((s, i) => frozen.set(s.key, i));
  });
  const order = (a: Session, b: Session) =>
    frozen.size ? (frozen.get(a.key) ?? -1) - (frozen.get(b.key) ?? -1) || liveOrder(a, b) : liveOrder(a, b);
  /** Records section changes; called from the view so a row is placed the moment it moves. */
  const stamp = () => {
    const seen = new Set<string>();
    for (const s of all()) {
      seen.add(s.key);
      const section = sectionOf(s, archivedOf(s));
      const was = entered.get(s.key);
      if (was?.section !== section) entered.set(s.key, { section, at: was ? Date.now() : s.updatedAt });
    }
    // A host that hasn't answered yet still has its rows coming.
    if (ready()) for (const k of entered.keys()) if (!seen.has(k)) entered.delete(k);
  };
  const since = (s: Session) => entered.get(s.key)?.at ?? s.updatedAt;
  const oldestFirst = (a: Session, b: Session) => since(a) - since(b) || a.key.localeCompare(b.key);
  const newestFirst = (a: Session, b: Session) => oldestFirst(b, a);
  // A failed turn is the one finished row that wants a look, so those head the stack.
  const failedFirst = (a: Session, b: Session) => Number(b.status === "failed") - Number(a.status === "failed") || newestFirst(a, b);
  const sorts: Record<Section, (a: Session, b: Session) => number> = { working: oldestFirst, needs: newestFirst, finished: failedFirst, archived: order };

  const view = createMemo(() => {
    stamp();
    const q = filter().toLowerCase();
    const matched = all().filter(
      (s) => !q || s.title.toLowerCase().includes(q) || s.cwd.toLowerCase().includes(q) || label(s).toLowerCase().includes(q),
    );
    const by = new Map<Section, Session[]>(SECTIONS.map((x) => [x.id, []]));
    for (const s of matched) by.get(sectionOf(s, archivedOf(s)))!.push(s);
    const items: Item[] = [];
    const list: Session[] = [];
    for (const { id } of SECTIONS) {
      const rows = by.get(id)!.sort(sorts[id]);
      if (!rows.length) continue;
      items.push({ header: id, count: rows.length });
      if (id === "archived" && !showArchived() && !q) continue;
      for (const s of rows) {
        items.push({ row: s, section: id }), list.push(s);
        if (menu()?.key === s.key) items.push({ menu: s });
      }
    }
    if (!q) items.unshift({ newRow: true });
    return { items, list, archived: by.get("archived")!, archivedHidden: !showArchived() && !q ? by.get("archived")!.length : 0, stopFailed: by.get("archived")!.filter((s) => stopFailed(s) !== undefined).length };
  });

  // Where the selection was last seen, so a row that leaves the list hands it to the row now there.
  let lastIndex = 0;
  const index = createMemo(() => {
    const i = view().list.findIndex((s) => s.key === selected());
    return i < 0 ? lastIndex : (lastIndex = i);
  });
  const onNewRow = () => selected() === NEW && !filter();
  const current = () => (onNewRow() ? undefined : view().list[index()]);

  createEffect(() => {
    const list = view().list;
    if (!ready() || !list.length || onNewRow() || list.some((s) => s.key === selected())) return;
    const real = props.claimed(selected());
    select(list.find((s) => s.key === real) ?? list[Math.min(index(), list.length - 1)]);
  });
  createEffect(() => {
    let y = 0;
    for (const it of view().items) {
      if ("row" in it ? it.row.key === selected() : "newRow" in it && onNewRow()) break;
      y += "header" in it ? HEADER_H : 1;
    }
    if (!scroll) return;
    const top = scroll.scrollTop, h = scroll.viewport.height;
    if (y < top) scroll.scrollTo(Math.max(0, y - 3));
    else if (y >= top + h - 1) scroll.scrollTo(y - h + 2);
  });

  const move = (d: number) => {
    const { list, archived, archivedHidden } = view();
    if (onNewRow()) return d > 0 && select(list[Math.min(list.length - 1, d - 1)]);
    if (d < 0 && index() === 0 && !filter()) return setSelected(NEW);
    if (d > 0 && archivedHidden && index() >= list.length - 1) select(archived[0]);
    else if (list.length) select(list[Math.min(list.length - 1, Math.max(0, index() + d))]);
  };
  // A wheel tick moves the selection a row and the scroll follows it, instead of scrolling away
  // from it. ScrollBox scrolls in onMouseEvent, which runs even after preventDefault, so it is replaced.
  const followWheel = (r: ScrollBoxRenderable) => {
    scroll = r;
    const box = r as unknown as { onMouseEvent: (e: MouseEvent) => void };
    const base = box.onMouseEvent.bind(r);
    box.onMouseEvent = (e) => {
      const dir = e.type === "scroll" && !e.modifiers.shift ? e.scroll?.direction : undefined;
      if (dir !== "up" && dir !== "down") return base(e);
      if (props.active() && !menu()) move(dir === "down" ? 1 : -1);
    };
  };
  /** Into Archived, or back out to the last row above it. */
  const toggleArchived = () => {
    const { list, archived } = view();
    const out = list.findLast((s) => !archivedOf(s));
    if (!showArchived()) select(archived[0]);
    else if (out) select(out);
  };

  /** Next row in the same section, else the previous one: where selection goes when this row leaves. */
  const neighbor = (s: Session) => {
    const its = view().items.filter((i): i is Extract<Item, { row: Session }> => "row" in i);
    const i = its.findIndex((x) => x.row.key === s.key);
    const sec = its[i]?.section;
    return (its[i + 1]?.section === sec ? its[i + 1] : its[i - 1]?.section === sec ? its[i - 1] : undefined)?.row.key;
  };

  const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

  // The row moves to Archived at once; the stop (so an archived session can't wake up again: a
  // Claude /loop or wakeup) and the mark follow in the background. A failed stop leaves it
  // archived and red, and `x` on it tries again.
  async function archive(s: Session) {
    if (!s.id) return setFlash("not started yet");
    if (stopping(s)) return;
    if (archivedOf(s) && !s.stoppable) return setFlash("already archived");
    // Selection stays above Archived, or following the row there would open it.
    if (!archivedOf(s)) {
      const list = view().list;
      const i = list.indexOf(s);
      const next = neighbor(s) ?? (list[i - 1] ?? list.slice(i + 1).find((o) => !archivedOf(o)))?.key;
      if (next) select(view().list.find((o) => o.key === next));
    }
    if (s.stoppable) setFlash(`stopping ${s.title}…`);
    try {
      const failed = await props.store.archive(s);
      setFlash(failed === undefined ? `archived ${s.title}` : `archived ${s.title}, still running · stop failed: ${failed} · x on it retries`);
    } catch (e) {
      setFlash(`archive failed: ${message(e)}`);
    }
  }

  async function restore(s: Session) {
    if (!s.id) return setFlash("not started yet");
    if (s.archived) return setFlash(`archived in ${s.harness} itself · restore it there`);
    if (!archivedOf(s)) return setFlash("not archived");
    // Stay in Archived while there are more rows in it.
    const next = neighbor(s);
    try {
      await props.store.mark(s, false);
      if (next && selected() === s.key) select(view().list.find((o) => o.key === next));
      setFlash(`restored ${s.title}`);
    } catch (e) {
      setFlash(`restore failed: ${message(e)}`);
    }
  }

  createEffect(on(selected, () => setMenu(undefined), { defer: true }));
  const actions = (s: Session): { label: string; run: () => void }[] =>
    archivedOf(s) ? [{ label: "restore", run: () => void restore(s) }] : [{ label: s.stoppable ? "stop and archive" : "archive", run: () => void archive(s) }];

  useKeyboard((key) => {
    if (!props.active() || key.defaultPrevented) return;
    if (key.name === "return" && Date.now() < enterFrom) return;
    const m = menu(), ms = m && current();
    if (m && ms) {
      const acts = actions(ms);
      if (key.name === "up" || key.name === "k") setMenu({ ...m, i: Math.max(0, m.i - 1) });
      else if (key.name === "down" || key.name === "j") setMenu({ ...m, i: Math.min(acts.length - 1, m.i + 1) });
      else if (key.name === "return") {
        setMenu(undefined);
        acts[Math.min(m.i, acts.length - 1)]?.run();
      } else if (["left", "h", "right", "l", "escape"].includes(key.name)) setMenu(undefined);
      else if (key.name === "q" || (key.ctrl && key.name === "c")) props.onQuit();
      return;
    }
    if (filtering()) {
      if (key.name === "escape") {
        setFiltering(false);
        setFilter("");
      } else if (key.name === "return") setFiltering(false);
      return;
    }
    const s = current();
    if (key.name === "up" || key.name === "k") move(key.shift ? -8 : -1);
    else if (key.name === "down" || key.name === "j") move(key.shift ? 8 : 1);
    else if ((key.name === "return" || key.name === "right" || key.name === "l") && onNewRow()) props.onNew();
    else if ((key.name === "left" || key.name === "h") && s) setMenu({ key: s.key, i: 0 });
    else if ((key.name === "return" || key.name === "right" || key.name === "l") && s) {
      if (s.open) props.onOpen(s);
      else setFlash(s.closedReason ?? "can't open this session here");
    } else if (key.name === "/") {
      key.preventDefault();
      setFiltering(true);
    } else if (key.name === "n") props.onNew();
    else if (key.name === "tab") toggleArchived();
    else if (key.name === "x" && s) void archive(s);
    else if (key.name === "r" && key.shift && s) {
      // A new chat's command would start another session rather than attach to this one.
      if (!s.id) setFlash("not started yet");
      else if (s.open) props.onReattach(s);
      else setFlash(s.closedReason ?? "can't open this session here");
    } else if (key.name === "r" && s) void restore(s);
    else if (key.name === "escape" && filter()) setFilter("");
    else if (key.name === "q" || (key.ctrl && key.name === "c")) props.onQuit();
  });

  const counts = createMemo(() => {
    const c = { needs: 0, working: 0 };
    for (const s of all()) if (s.status === "needs" || s.status === "working") c[s.status]++;
    return c;
  });
  // What needs acting on goes above the list: real failures (an unreachable machine once, not once
  // per harness), and daemons that aren't running, with the command that starts them. Harnesses
  // that simply aren't there (not installed, unsupported) stay dim in the footer, grouped by reason.
  const problems = createMemo(() => {
    const srcs = Object.values(state.sources).filter((s) => s.problem);
    const errors = new Map<string, string>();
    const stopped = new Map<string, Set<string>>();
    const quiet = new Map<string, string[]>();
    for (const s of srcs) {
      const { kind, message } = s.problem!;
      const start = kind === "stopped" && DAEMON_START[s.harness];
      if (start) stopped.set(start, (stopped.get(start) ?? new Set()).add(s.machine));
      else if (QUIET.has(kind)) quiet.set(message, [...(quiet.get(message) ?? []), label(s)]);
      // ssh's own message usually opens with the host already.
      else if (kind === "unreachable") errors.set(s.machine, errors.get(s.machine) ?? (message.startsWith(`${s.machine}: `) ? message : `${s.machine}: ${message}`));
      else errors.set(label(s), `${label(s)}: ${message}`);
    }
    return {
      errors: [...errors.values()].join(" · "),
      hints: [...stopped].map(([cmd, on]) => `${cmd.split(" ")[0]} not running on ${[...on].join(", ")} · start: ${cmd}`),
      quiet: [...quiet].map(([msg, who]) => `${who.join(", ")} ${msg}`).join(" · "),
    };
  });
  // A source with a failure keeps its last known rows; they are drawn dim, since nothing says they still hold.
  const stale = (s: Session) => !!state.sources[sourceKey(s.machine, s.harness)]?.problem;
  const empty = () => ready() && !all().length;
  // Rows carry the short label (`short` host name, cut harness name); the footer has the full one.
  const host = (s: Session) => props.store.hostShort(s.machine);
  const labelWidth = createMemo(() => Math.max(0, ...view().list.map((s) => host(s).length + 1 + harnessShort(s.harness).length)) + 1);
  const stateCell = (s: Session) => (props.live().has(s.key) ? "●" : s.open ? "" : "view");
  const dims = useTerminalDimensions();
  // Column widths fit the rows on screen. A column no row has anything for takes no space;
  // otherwise it is at least as wide as its heading.
  const cols = createMemo(() => {
    const list = view().list;
    const width = (head: string, cell: (s: Session) => string, max = Infinity) => {
      const w = Math.max(0, ...list.map((s) => Bun.stringWidth(cell(s))));
      return w ? Math.min(max, Math.max(w, head.length)) : 0;
    };
    const right = {
      subagents: width("subs", (s) => subagentCell(s.subagents)),
      context: width("tok", (s) => contextCell(s.context)),
      state: width("", stateCell),
    };
    // On a narrow terminal the title gives way (cut with an ellipsis) so the right columns stay on screen.
    const taken = 2 + labelWidth() + [right.subagents, right.context, right.state, AGE_W].reduce((n, w) => n + (w ? w + GAP.length : 0), 0);
    return { title: width("session", (s) => s.title, Math.max(8, Math.min(TITLE_MAX, dims().width - taken))), ...right };
  });
  /** A fixed-width cell with its leading gap, or nothing when the column is empty. */
  const cell = (text: string, width: number, right = false) => (width ? GAP + fit(text, width, right) : "");

  return (
    <box flexDirection="column" width="100%" height="100%" backgroundColor={colors.bg}>
      <box height={1} flexShrink={0} flexDirection="row" justifyContent="space-between">
        <box flexDirection="row">
          <text fg={props.store.hostColor(props.store.here)} attributes={TextAttributes.BOLD}>{props.store.here}</text>
          <text fg={colors.text} attributes={TextAttributes.BOLD}>
            {` · agents · ${counts().needs} need you · ${counts().working} working`}
          </text>
        </box>
        <text wrapMode="none" fg={colors.dim}>{ready() ? "" : "loading…"}</text>
      </box>
      {/* With no rows the hints are in the body instead, a line each. */}
      <Show when={problems().errors || (problems().hints.length && !empty())}>
        <box height={1} flexShrink={0} flexDirection="row" overflow="hidden">
          {/* An empty text still takes a column. */}
          <Show when={problems().errors}>
            <text wrapMode="none" flexShrink={0} fg={colors.error}>{`${problems().errors}  `}</text>
          </Show>
          <text wrapMode="none" fg={colors.muted}>{empty() ? "" : problems().hints.join(" · ")}</text>
        </box>
      </Show>
      <box height={1} flexShrink={0} flexDirection="row" visible={!empty()}>
        <box flexDirection="row" flexGrow={1} flexBasis={0} minWidth={0} overflow="hidden" paddingLeft={2}>
          <text wrapMode="none" flexShrink={0} fg={colors.dim}>{fit("", labelWidth()) + fit("session", cols().title) + GAP + "status"}</text>
        </box>
        <text wrapMode="none" flexShrink={0} fg={colors.dim}>
          {cell("subs", cols().subagents, true) + cell("tok", cols().context, true) + cell("", cols().state) + cell("age", AGE_W, true)}
        </text>
      </box>
      <Show when={empty()}>
        <box flexShrink={0} flexDirection="column" paddingLeft={2} paddingTop={1}>
          <text height={1} wrapMode="none" fg={colors.text}>No sessions yet · press n to start one</text>
          <Index each={problems().hints}>{(hint) => <text height={1} wrapMode="none" fg={colors.muted}>{hint()}</text>}</Index>
        </box>
      </Show>
      <scrollbox ref={followWheel} flexGrow={1} minHeight={0} scrollY scrollX={false} viewportCulling contentOptions={{ flexDirection: "column" }} verticalScrollbarOptions={{ visible: false }}>
        <Index each={view().items}>
          {(it) => {
            const header = () => {
              const i = it();
              return "header" in i ? i : undefined;
            };
            const menuOf = () => {
              const i = it();
              return "menu" in i ? i.menu : undefined;
            };
            const isNew = () => "newRow" in it();
            // Keeps the last row while the slot turns into a header, until the row view is disposed.
            let last: Session | undefined;
            const s = () => {
              const i = it();
              return "row" in i ? (last = i.row) : (last ?? ({ key: "", status: "idle" } as Session));
            };
            const active = () => current()?.key === s().key;
            const st = (): Status => s().status;
            // Red while its stop is running, and for as long as a failed stop leaves it running.
            const ending = () => stopping(s()) || stopFailed(s()) !== undefined;
            // Dim: archived, or last known from a source that is failing now.
            const archived = () => archivedOf(s()) || stale(s());
            const color = () =>
              ending() ? colors.error : archived() ? colors.dim : st() === "needs" ? colors.permission : st() === "failed" ? colors.error : st() === "working" ? colors.selected : colors.muted;
            const gutter = () =>
              stopping(s()) ? spinner() : stopFailed(s()) !== undefined ? "×" : st() === "working" ? (stale(s()) ? "⠿" : spinner()) : st() === "needs" ? "!" : st() === "failed" ? "×" : st() === "interrupted" ? "-" : active() ? "❯" : " ";
            // Next to the gutter: what else is running, whichever section the row is in.
            const also = () => (s().background?.kind === "agent" ? "⑂" : s().background?.kind === "shell" ? "$" : " ");
            const statusText = () =>
              stopping(s()) ? (s().stoppable ? "stopping…" : "archiving…") : stopFailed(s()) !== undefined ? `still running · stop failed: ${stopFailed(s())}` : st() === "failed" || st() === "interrupted" ? st() : "";
            const row = () => (
              <box height={1} flexShrink={0} flexDirection="row" backgroundColor={active() ? colors.surfaceRaised : colors.bg} onMouseDown={() => select(s())}>
                <box width={2} flexShrink={0} flexDirection="row">
                  <text fg={active() && !ending() && !archived() && !"needs working failed".includes(st()) ? colors.selected : color()}>{gutter()}</text>
                  <text fg={color()}>{also()}</text>
                </box>
                <box flexDirection="row" flexGrow={1} flexBasis={0} minWidth={0} overflow="hidden">
                  <text wrapMode="none" flexShrink={0} fg={archived() ? colors.dim : props.store.hostColor(s().machine)}>{host(s())}</text>
                  <text wrapMode="none" flexShrink={0} fg={archived() ? colors.dim : providerColor(s().harness)}>{`·${harnessShort(s().harness)}`.padEnd(labelWidth() - host(s()).length)}</text>
                  <text wrapMode="none" flexShrink={0} fg={archived() ? colors.dim : active() ? colors.selected : s().open ? colors.text : colors.muted} attributes={active() ? TextAttributes.BOLD : undefined}>
                    {fit(s().title, cols().title)}
                  </text>
                  <text wrapMode="none" flexShrink={1} fg={color()}>{GAP + (ending() ? statusText() : s().detail || statusText()).split("\n")[0]}</text>
                </box>
                {/* An empty text still takes a column, so an absent column renders nothing at all. */}
                <Show when={cols().subagents}>
                  <text wrapMode="none" flexShrink={0} fg={archived() ? colors.dim : s().subagents?.active ? colors.selected : colors.muted}>{cell(subagentCell(s().subagents), cols().subagents, true)}</text>
                </Show>
                <Show when={cols().context}>
                  <text wrapMode="none" flexShrink={0} fg={archived() ? colors.dim : colors.muted}>{cell(contextCell(s().context), cols().context, true)}</text>
                </Show>
                <Show when={cols().state}>
                  <text wrapMode="none" flexShrink={0} fg={archived() ? colors.dim : props.live().has(s().key) ? colors.success : colors.dim}>{cell(stateCell(s()), cols().state)}</text>
                </Show>
                <text wrapMode="none" flexShrink={0} fg={archived() ? colors.dim : colors.muted}>{cell(age(s().updatedAt), AGE_W, true)}</text>
              </box>
            );
            const newRow = () => (
              <box height={1} flexShrink={0} flexDirection="row" backgroundColor={onNewRow() ? colors.surfaceRaised : colors.bg} onMouseDown={() => setSelected(NEW)}>
                <text width={2} flexShrink={0} fg={colors.selected}>{onNewRow() ? "❯" : " "}</text>
                <text wrapMode="none" fg={onNewRow() ? colors.selected : colors.muted} attributes={onNewRow() ? TextAttributes.BOLD : undefined}>+ new session</text>
              </box>
            );
            const menuRow = (ms: Session) => (
              <box height={1} flexShrink={0} flexDirection="row" paddingLeft={4}>
                <Index each={actions(ms)}>
                  {(a, i) => (
                    <text wrapMode="none" fg={menu()?.i === i ? colors.selected : colors.muted} attributes={menu()?.i === i ? TextAttributes.BOLD : undefined}>
                      {`${menu()?.i === i ? "❯ " : "  "}${a().label}   `}
                    </text>
                  )}
                </Index>
                <text wrapMode="none" fg={colors.dim}>⏎ run · ←→ close</text>
              </box>
            );
            // Index reuses slots by position, so a slot can switch between kinds.
            return (
              <Switch fallback={row()}>
                <Match when={isNew()}>{newRow()}</Match>
                <Match when={menuOf()} keyed>{(ms) => menuRow(ms)}</Match>
                <Match when={header()} keyed>
                {(h) => (
                  <box height={HEADER_H} flexShrink={0} border={["top"]} borderColor={colors.border} flexDirection="row">
                    <text fg={h.header === "archived" ? colors.dim : h.header === "needs" ? colors.permission : colors.text} attributes={TextAttributes.BOLD}>{SECTIONS.find((x) => x.id === h.header)!.label}</text>
                    <text fg={colors.dim}>{` ${h.count}${h.header === "archived" && view().archivedHidden ? " · ↓ to show" : ""}`}</text>
                    <Show when={h.header === "archived" && view().stopFailed}>
                      <text fg={colors.error}>{` · ${view().stopFailed} still running (stop failed)`}</text>
                    </Show>
                  </box>
                )}
                </Match>
              </Switch>
            );
          }}
        </Index>
      </scrollbox>
      <box height={4} flexShrink={0} flexDirection="column" border={["top"]} borderColor={current()?.status === "needs" ? colors.permission : colors.border}>
        <text height={1} wrapMode="none" fg={colors.muted}>
          {current() ? [label(current()!), current()!.title, current()!.model, shortPath(current()!.cwd)].filter(Boolean).join(" · ") : ""}
        </text>
        <text height={1} wrapMode="none" fg={colors.text}>{[
          current()?.detail.split("\n")[0],
          current()?.background && runningText(current()!.background!),
          current()?.context && `${current()!.context!.usedTokens.toLocaleString()}${current()!.context!.limitTokens ? ` / ${current()!.context!.limitTokens!.toLocaleString()}` : ""} context tokens · last response ${relTime(current()!.context!.measuredAt)}`,
        ].filter(Boolean).join(" · ")}</text>
        <text height={1} wrapMode="none" fg={colors.dim}>
          {current() ? (current()!.open ? `⏎ ${current()!.open!.cmd.join(" ")}` : current()!.closedReason) : onNewRow() ? "⏎ pick a machine, harness and folder for a new session" : ""}
        </text>
      </box>
      <Show when={problems().quiet}>
        <text height={1} flexShrink={0} wrapMode="none" fg={colors.dim}>{problems().quiet}</text>
      </Show>
      <box height={1} flexShrink={0} flexDirection="row">
        <Show
          when={filtering()}
          fallback={
            <text fg={colors.dim} wrapMode="none">
              {flash() ? `${flash()} · ` : ""}
              {filter() ? `filter: ${filter()} · ` : ""}↑↓ move · ⏎ open · ← actions · n new · x stop+archive · r restore · R reattach · tab archived · / filter · q or esc esc quit · ctrl+] back from a session
            </text>
          }
        >
          <text fg={colors.selected}>/ </text>
          <input focused flexGrow={1} value={filter()} onInput={(v: string) => setFilter(v)} focusedBackgroundColor={colors.bg} backgroundColor={colors.bg} textColor={colors.text} />
        </Show>
      </box>
    </box>
  );
}
