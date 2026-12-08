// The edge between Effect and Solid: one fiber per source (machine × harness) runs its stream and
// replaces that source's rows in the Solid store on every item. Failures land in the store as the
// source's problem and are retried: quiet ones (not installed / not running) every minute, real
// ones with capped exponential backoff.
import { createStore, reconcile } from "solid-js/store";
import { Duration, Effect, Fiber, Schedule, Stream } from "effect";
import type { Harness, Session } from "./session.ts";
import { HARNESSES } from "./session.ts";
import { QUIET, fail, type SourceError, message } from "./errors.ts";
import type { Config } from "./config.ts";
import { expand, home, type Machine } from "./machines.ts";
import { claudeSessions, hostFeed, launchClaude, stopClaude } from "./claude.ts";
import { launchOpencode, launchOpencodeMini, opencodeSessions } from "./opencode.ts";
import { codexSessions, launchCodex } from "./codex.ts";
import { archivedBy as markArchivedBy, parseMarks, setMark, markKey, type ArchivedBy, type Mark, type Marks } from "./archive.ts";
import type { Claim } from "./session.ts";
import { HOST_COLORS } from "./theme.ts";

export type Problem = { kind: SourceError["kind"]; message: string };
export type Source = { machine: string; harness: Harness; rows: Session[]; problem?: Problem; loaded: boolean };
export const sourceKey = (machine: string, harness: Harness) => `${machine}/${harness}`;

/** What to run in a new session's pane, and how to recognize the session once its source reports it. */
export type Launch = { cmd: string[]; cwd: string } & (
  | { claim: Claim }
  /** The harness won't start a session in this folder until its trust prompt is accepted; `cmd` shows that prompt. */
  | { trust: true }
);

const retryPolicy = Schedule.exponential("1 second").pipe(
  Schedule.setInputType<SourceError>(),
  Schedule.modifyDelay(({ input, duration }) =>
    Effect.succeed(QUIET.has(input.kind) ? Duration.seconds(60) : Duration.min(duration, Duration.seconds(30))),
  ),
);

export type DashStore = ReturnType<typeof createDashStore>;

/** `quickFirst`: Claude rows show before their context is read (see hostFeed). */
export function createDashStore(config: Config, quickFirst = true) {
  const machines = config.machines;
  // OpenCode Mini is opt-in (`opencodeMini`): without it there is no Mini choice and no `ocm` row.
  const harnesses = HARNESSES.filter((h) => h !== "opencode-mini" || config.opencodeMini);
  const [state, setState] = createStore({
    sources: Object.fromEntries(
      machines.flatMap((m) => harnesses.map((h) => [sourceKey(m.id, h), { machine: m.id, harness: h, rows: [], loaded: false } as Source])),
    ) as Record<string, Source>,
    marks: {} as Record<string, Marks>,
    // Sessions being stopped and archived right now, and the ones whose stop failed. A row counts
    // as archived from the keypress, so it leaves its section once instead of following the stop
    // and the mark as two separate changes.
    archiving: {} as Record<string, { failed?: string }>,
  });

  const setRows = (k: string, rows: readonly Session[]) =>
    Effect.sync(() => {
      setState("sources", k, "rows", reconcile([...rows], { key: "key" }));
      setState("sources", k, { problem: undefined, loaded: true });
    });
  const setProblem = (k: string, e: SourceError) =>
    Effect.sync(() => {
      setState("sources", k, { problem: { kind: e.kind, message: e.message }, loaded: true });
      // Quiet states have no rows; a real failure keeps the last known rows on screen.
      if (QUIET.has(e.kind)) setState("sources", k, "rows", []);
    });

  /** Run until interrupted: a stream ending is a failure like any other, so it restarts. */
  const supervise = (k: string | readonly string[], run: Effect.Effect<void, SourceError>) =>
    run.pipe(
      Effect.andThen(Effect.fail(fail("failed", "stream ended"))),
      Effect.tapError((e) => Effect.forEach(typeof k === "string" ? [k] : k, (key) => setProblem(key, e), { discard: true })),
      Effect.retry(retryPolicy),
    );

  const refreshers = new Map<string, () => void>();

  // A host record read just before a mark was written still carries the old file; marks written
  // here win over it for a few seconds, or the row would jump back until the next record.
  const WRITTEN_MS = 10_000;
  const written = new Map<string, Map<string, { value: Mark; at: number }>>();
  const setMarks = (machineId: string, marks: Marks) => {
    const mine = written.get(machineId);
    for (const [key, w] of mine ?? []) if (Date.now() - w.at > WRITTEN_MS) mine!.delete(key);
    setState("marks", machineId, reconcile({ ...marks, ...Object.fromEntries([...(mine ?? [])].map(([key, w]) => [key, w.value])) }));
  };
  // One read-modify-write per host at a time, so archiving several rows in a row loses none.
  const writes = new Map<string, Promise<unknown>>();

  // The host loop carries both the archive marks and the Claude rows; a Claude problem on one
  // tick (not installed, bad JSON) doesn't stop the loop.
  const claude = (m: Machine) => {
    const k = sourceKey(m.id, "claude");
    return supervise(
      k,
      hostFeed(m, (f) => void (f ? refreshers.set(m.id, f) : refreshers.delete(m.id)), quickFirst).pipe(
        Stream.runForEach((rec) =>
          Effect.gen(function* () {
            const marks = yield* parseMarks(rec.archive).pipe(Effect.option);
            if (marks._tag === "Some") setMarks(m.id, marks.value);
            yield* claudeSessions(m, rec).pipe(
              Effect.matchEffect({ onSuccess: (rows) => setRows(k, rows), onFailure: (e) => setProblem(k, e) }),
            );
          }),
        ),
      ),
    );
  };
  // Codex and OpenCode stop through their source's live connection, so each source publishes its
  // stop function while connected.
  const stoppers = new Map<string, (id: string) => Effect.Effect<void, SourceError>>();
  const setStop = (k: string) => (f: ((id: string) => Effect.Effect<void, SourceError>) | undefined) => void (f ? stoppers.set(k, f) : stoppers.delete(k));

  const streamed = (m: Machine, h: Harness, s: Stream.Stream<ReadonlyArray<Session>, SourceError>) =>
    supervise(sourceKey(m.id, h), s.pipe(Stream.runForEach((rows) => setRows(sourceKey(m.id, h), rows))));

  // One backend connection feeds both UI choices; never list the same session twice.
  const opencode = (m: Machine) => {
    const kinds = harnesses.filter((h) => h === "opencode" || h === "opencode-mini");
    const keys = kinds.map((h) => sourceKey(m.id, h));
    const setStops = (f: Parameters<ReturnType<typeof setStop>>[0]) => keys.forEach((k) => setStop(k)(f));
    return supervise(keys, Stream.unwrap(home(m).pipe(Effect.map((h) => opencodeSessions(m, h, setStops, config.opencodeMini)))).pipe(
      Stream.runForEach((rows) => Effect.forEach(kinds, (h) => setRows(sourceKey(m.id, h), rows.filter((s) => s.harness === h)), { discard: true })),
    ));
  };

  const program = Effect.forEach(
    machines,
    (m) =>
      Effect.all(
        [
          claude(m),
          opencode(m),
          streamed(m, "codex", codexSessions(m, setStop(sourceKey(m.id, "codex")))),
        ],
        { concurrency: "unbounded", discard: true },
      ),
    { concurrency: "unbounded", discard: true },
  );

  let fiber: Fiber.Fiber<void, SourceError> | undefined;
  const machine = (id: string) => machines.find((m) => m.id === id)!;

  const stopSession = (s: Session): Promise<void> => {
    if (!s.stoppable) return Promise.resolve();
    if (s.harness === "claude") return Effect.runPromise(stopClaude(machine(s.machine), s.id).pipe(Effect.tap(() => Effect.sync(() => refreshers.get(s.machine)?.()))));
    const stop = stoppers.get(sourceKey(s.machine, s.harness));
    return stop ? Effect.runPromise(stop(s.id)) : Promise.reject(new Error(`${s.machine}·${s.harness} not connected`));
  };
  const mark = (s: Session, archived: boolean): Promise<void> => {
    const key = markKey(s);
    const run = () =>
      Effect.runPromise(setMark(machine(s.machine), key, archived)).then((marks) => {
        if (!written.has(s.machine)) written.set(s.machine, new Map());
        written.get(s.machine)!.set(key, { value: marks[key]!, at: Date.now() });
        setMarks(s.machine, marks);
      });
    const next = (writes.get(s.machine) ?? Promise.resolve()).then(run, run);
    writes.set(s.machine, next.catch(() => {}));
    return next;
  };
  // The one way out of the archive: without clearing `archiving`, a failed stop outlives the restore.
  const restore = (s: Session): Promise<void> => mark(s, false).then(() => setState("archiving", s.key, undefined!));
  const stopping = (s: Session) => !!state.archiving[s.key] && state.archiving[s.key]!.failed === undefined;
  /** `keep`: the session is tagged to age out after `keepArchiveAfterHours` instead. */
  const archivedBy = (s: Session, now = Date.now(), keep = false): ArchivedBy | undefined =>
    stopping(s) ? "mark" : markArchivedBy(s, state.marks[s.machine], now, keep ? config.keepArchiveAfterMs : config.archiveAfterMs);
  const archivedOf = (s: Session, now = Date.now(), keep = false) => archivedBy(s, now, keep) !== undefined;

  return {
    state,
    machines,
    harnesses,
    machine,
    /** Archived, counting a session that is being archived right now. */
    archivedOf,
    /** Why it is archived, if it is. */
    archivedBy,
    /** Its stop and archive are running right now. */
    stopping,
    /** The stop error of an archived session that is still running. */
    stopFailed: (s: Session) => (s.stoppable ? state.archiving[s.key]?.failed : undefined),
    /** A source with a failure keeps its last known rows; nothing says they still hold. */
    stale: (s: Pick<Session, "machine" | "harness">) => !!state.sources[sourceKey(s.machine, s.harness)]?.problem,
    /** The machine this dashboard runs on: the one without `ssh`. */
    here: machines.find((m) => !m.ssh)!.id,
    start: () => void (fiber = Effect.runFork(program)),
    /**
     * Interrupt every source (cancelling forwards). The shared ssh connections are left alone:
     * another dashboard may be using them, and ssh closes an unused one itself (ControlPersist).
     */
    stop: async () => {
      if (fiber) await Effect.runPromise(Fiber.interrupt(fiber).pipe(Effect.timeout("2 seconds"), Effect.ignore));
    },
    /** The machine's name in list rows: its `short` in the config, else its id. */
    hostShort: (id: string) => machines.find((m) => m.id === id)?.short ?? id,
    /** The machine's color: its `color` in the config, else one from the palette by config order. */
    hostColor: (id: string) => {
      const i = machines.findIndex((m) => m.id === id);
      return machines[i]?.color ?? HOST_COLORS[Math.max(0, i) % HOST_COLORS.length]!;
    },
    /**
     * Ask the machine's Claude loop for a record now instead of at its next tick. Codex and OpenCode
     * push their changes, so they need no asking.
     */
    refresh: (machineId: string) => refreshers.get(machineId)?.(),
    /** End whatever is still running in the session, so nothing can start it again unprompted. */
    stopSession,
    rows: (h?: Harness) => Object.values(state.sources).flatMap((s) => (!h || s.harness === h ? s.rows : [])),
    /**
     * Stop the session, then mark it. It is archived either way: resolves with the stop's error
     * when that failed (the session is still running and `x` again retries), and rejects only
     * when the mark couldn't be written, which leaves the session where it was.
     */
    archive: async (s: Session): Promise<string | undefined> => {
      // Not `{}`: that would merge into a failed entry and keep its error.
      setState("archiving", s.key, { failed: undefined });
      const failed = await stopSession(s).then(
        () => undefined,
        message,
      );
      try {
        await mark(s, true);
      } catch (e) {
        setState("archiving", s.key, undefined!);
        throw e;
      }
      setState("archiving", s.key, failed === undefined ? undefined! : { failed });
      return failed;
    },
    /** Bring a session back from the dashboard's archive; a failed stop's error goes with it. */
    restore,
    /** Opening a session brings it back from the archive (not from the harness's own archive). */
    reopened: (s: Session) => {
      if (!s.id || s.archived || !archivedOf(s)) return;
      restore(s).catch(() => {});
    },
    /** With `prompt`, the session starts on it instead of waiting at an empty one. */
    launch: (machineId: string, h: Harness, dir: string, prompt?: string): Promise<Launch> => {
      const m = machine(machineId);
      return Effect.runPromise(
        expand(m, dir).pipe(
          Effect.flatMap((d): Effect.Effect<Launch, SourceError> => (h === "claude" ? launchClaude(m, d, prompt) : h === "opencode" ? launchOpencode(m, d, prompt) : h === "opencode-mini" ? launchOpencodeMini(m, d, prompt) : launchCodex(d, prompt))),
        ),
      );
    },
  };
}
