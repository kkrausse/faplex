// `faplex watch --json`: the dashboard's data for another program, one JSON line per change on
// stdout. No renderer; the same sources and store as the dashboard. Each line is complete:
//   machines   id, short, label color, whether it is remote, and the start dir a new session there defaults to
//   harnesses  the harnesses this config lists
//   lastPick   machine × harness of the last session started from any dashboard
//   sources    per machine × harness: loaded, and the problem if any (missing, not running, ...)
//   sessions   every row, `archived` as the dashboard counts it, plus its tags (tags.ts) and what
//              the dashboard's list shows for it (rows.ts), so a reader renders instead of deciding:
//                section       working | needs | finished | archived
//                archivedBy    harness | mark | age, when archived; only "mark" and "age" can be restored here
//                hidden        not a list row: a draft never prompted, or archive marks still loading
//                stale         last known from a source that is failing now; drawn dim
//                order         its place in the list, top to bottom, across sections
//                badge, displayTitle   the row's badge and the title beside it
//                gutter, spins, also   the status cell (`spins`: draw a spinner), and ⑂ / $ for work behind it
//                note, color   the status line beside the title and its color
//                stopFailed    the stop error of an archived session that is still running
//   sections   the list's sections in order: id and heading
//   theme      badge colors, and each harness's symbol and color
//   socket     where to open a session through a client this process keeps (held.ts)
//   features   what this watch takes on stdin beyond size and warm, e.g. "new"
// Lines read on stdin: {"size":{"cols","rows"}} for the reader's terminal,
// {"warm":"<key>"} to attach a session's client before it is opened, and
// {"new":{"req","machine","harness","dir","prompt"?,"tags"?,"label"?,"meta"?}} to start a session
// here, with the store already loaded, instead of in a second `faplex new` process. Its answer is
// a line {"reply":{"req","key"}}, {"reply":{"req","trust":true}} when the folder's trust prompt
// needs answering on screen, {"reply":{"req","fallback":true}} for a harness only `faplex new`
// can start, or {"reply":{"req","error"}}. A harness that names its session up
// front (Claude) is answered and warmed before the session is listed, so it can be opened at once.
// {"archive":{"req","key"}} stops and archives a session as the dashboard's `x` does, and
// {"restore":{"req","key"}} brings one back; each is answered {"reply":{"req"}}, with "error" when
// it failed (an archive whose stop failed is archived and says so).
import type { Config } from "./config.ts";
import { dirKey, loadRemembered, remember } from "./last-pick.ts";
import type { DashStore } from "./store.ts";
import { addTags, loadMarks } from "./tags.ts";
import { listRows, SECTIONS } from "./rows.ts";
import { colors, harnessSymbol, providerColor } from "./theme.ts";
import { createHeld, type Open } from "./held.ts";
import { HARNESSES, sessionKey, type Harness } from "./session.ts";
import { message } from "./errors.ts";

const TICK_MS = 500;
// As the dashboard list: how long a machine's rows wait for its archive marks.
const SETTLE_MS = 5000;

export const defaultDir = (store: DashStore, machineId: string) => {
  const m = store.machine(machineId);
  return loadRemembered().dirs[dirKey(m.id, !!m.ssh)] ?? (m.ssh ? (m.dir ?? "~") : process.cwd());
};

export function watch(config: Config, store: DashStore) {
  // Sessions started here, openable before their source lists them.
  const launched = new Map<string, Open>();
  const held = createHeld(config, store.machine, (key) => {
    const open = store.rows().find((s) => s.key === key)?.open;
    return open ? { cmd: [...open.cmd], cwd: open.cwd } : launched.get(key);
  });
  /** Answers a stdin request by its `req`. */
  const replyTo = (req: unknown) => (r: object) => void process.stdout.write(JSON.stringify({ reply: { req, ...r } }) + "\n");
  type New = { req?: unknown; machine?: unknown; harness?: unknown; dir?: unknown; prompt?: unknown; tags?: unknown; label?: unknown; meta?: unknown };
  const startNew = async (n: New) => {
    const reply = replyTo(n.req);
    try {
      const harness = n.harness as Harness;
      if (typeof n.machine !== "string" || typeof n.dir !== "string" || !HARNESSES.includes(harness)) return reply({ error: "new needs machine, harness and dir" });
      const m = store.machine(n.machine);
      const prompt = typeof n.prompt === "string" && n.prompt.trim() ? n.prompt : undefined;
      // Codex, and OpenCode without a prompt, are started by their own CLI on a terminal: that is
      // `faplex new`'s job, which the reader runs when told to.
      if (harness === "codex" || (harness === "opencode" && !prompt)) return reply({ fallback: true });
      const mark = {
        tags: Array.isArray(n.tags) ? n.tags.filter((t): t is string => typeof t === "string") : [],
        ...(typeof n.label === "string" && n.label ? { label: n.label } : {}),
        meta: Object.fromEntries(Object.entries(n.meta && typeof n.meta === "object" ? n.meta : {}).filter((e): e is [string, string] => typeof e[1] === "string")),
      };
      const known = new Set(store.rows(harness).filter((s) => s.machine === m.id).map((s) => s.key));
      const l = await store.launch(m.id, harness, n.dir, prompt);
      if ("trust" in l) return reply({ trust: true });
      remember({ machine: m.id, harness }, dirKey(m.id, !!m.ssh), n.dir);
      const claim = l.claim;
      let key: string | undefined;
      if ("id" in claim) key = sessionKey(m.id, harness, claim.id);
      else {
        // The harness names the session itself: wait for the new row in that folder.
        for (const end = Date.now() + 30_000; !key && Date.now() < end; await Bun.sleep(100))
          key = store.rows(harness).find((s) => s.machine === m.id && s.cwd === claim.firstNewIn && !known.has(s.key))?.key;
        if (!key) return reply({ error: `${harness} session not listed after 30s` });
      }
      addTags(key, mark);
      launched.set(key, { cmd: l.cmd, cwd: l.cwd });
      held.warm(key);
      reply({ key });
    } catch (e) {
      reply({ error: message(e) });
    }
  };
  const setArchived = async (a: { req?: unknown; key?: unknown }, archived: boolean) => {
    const reply = replyTo(a.req);
    const s = store.rows().find((row) => row.key === a.key);
    if (!s) return reply({ error: "no such session" });
    try {
      if (archived) {
        const failed = await store.archive(s);
        return reply(failed === undefined ? {} : { error: `archived, still running · stop failed: ${failed}` });
      }
      if (s.archived) return reply({ error: `archived in ${s.harness} itself · restore it there` });
      await store.restore(s);
      reply({});
    } catch (e) {
      reply({ error: message(e) });
    }
  };
  const started = Date.now();
  let last = "";
  const tick = () => {
    const marks = loadMarks();
    const line = JSON.stringify({
      machines: config.machines.map((m) => ({ id: m.id, short: m.short ?? m.id, color: store.hostColor(m.id), remote: !!m.ssh, dir: defaultDir(store, m.id) })),
      harnesses: store.harnesses,
      lastPick: loadRemembered().pick ?? null,
      sources: Object.values(store.state.sources).map((s) => ({ machine: s.machine, harness: s.harness, loaded: s.loaded, problem: s.problem ?? null })),
      sections: SECTIONS,
      theme: {
        badge: { fg: colors.tagText, bg: colors.tagBg },
        harness: Object.fromEntries(store.harnesses.map((h) => [h, { symbol: harnessSymbol(h), color: providerColor(h) }])),
      },
      sessions: listRows(store, marks, Date.now(), Date.now() - started > SETTLE_MS),
      socket: held.path,
      features: ["new", "archive"],
    });
    if (line === last) return;
    last = line;
    process.stdout.write(line + "\n");
  };
  setInterval(tick, TICK_MS);
  const quit = async () => {
    setTimeout(() => process.exit(0), 3000);
    held.close();
    await store.stop();
    process.exit(0);
  };
  // The reader went away: nobody is left to tell.
  for (const sig of ["SIGHUP", "SIGTERM", "SIGINT"] as const) process.on(sig, () => void quit());
  process.stdout.on("error", () => void quit());
  process.stdin.on("end", () => void quit());
  let pending = "";
  process.stdin.on("data", (chunk: Buffer) => {
    pending += chunk.toString();
    let nl: number;
    while ((nl = pending.indexOf("\n")) !== -1) {
      const line = pending.slice(0, nl);
      pending = pending.slice(nl + 1);
      let msg: { size?: { cols?: number; rows?: number }; warm?: string; new?: New; archive?: { req?: unknown; key?: unknown }; restore?: { req?: unknown; key?: unknown } };
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.size?.cols && msg.size.rows) held.resize(msg.size.cols, msg.size.rows);
      if (typeof msg.warm === "string") held.warm(msg.warm);
      if (msg.new && typeof msg.new === "object") void startNew(msg.new);
      if (msg.archive && typeof msg.archive === "object") void setArchived(msg.archive, true);
      if (msg.restore && typeof msg.restore === "object") void setArchived(msg.restore, false);
    }
  });
  process.stdin.resume();
  const parent = process.ppid;
  setInterval(() => {
    if (parent !== 1 && process.ppid === 1) void quit();
  }, 10_000).unref?.();
}
