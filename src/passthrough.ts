import { OptimizedBuffer, resolveRenderLib } from "@opentui/core";
import { appendFileSync } from "node:fs";
import { STATE_DIR } from "./paths.ts";

// An open session owns the real terminal: its output is written straight through, so nothing the
// harness emits (OSC 8 links, OSC 52, images) is lost to an emulator in between. What the
// dashboard still needs to know is kept here: a hidden screen for the "← on an empty prompt" check,
// and the terminal modes the harness switched on, so they can be undone and re-applied around the list.

/** Home, clear the screen and its scrollback: the reopened harness repaints its own history. */
export const CLEAR = "\x1b[H\x1b[2J\x1b[3J";

const isCtrlRightBracket = /\x1d|\x1b\[93;5u|\x1b\[27;5;93~/;
// ←: legacy, application cursor keys, and the kitty form (press or repeat) with its modifier field.
const LEFT = /^(?:\x1b\[D|\x1bOD|\x1b\[1;(\d+)(?::[12])?D)$/;
// Caps lock and num lock count as modifiers in the kitty form; they don't make it another key.
const LOCKS = 64 | 128;
// What the terminal sends unasked once the harness turns it on: mouse and focus reports.
const REPORT = /^\x1b\[(?:<[\d;]+[Mm]|[IO])$/;
// One read can carry several of these back to back (a ← right behind a mouse report). A paste is
// kept whole: what is in it is text, not keys.
const PIECE = /\x1b\[200~[\s\S]*?\x1b\[201~|\x1b\[<[\d;]+[Mm]|\x1b\[[IO]|\x1b\[D|\x1bOD|\x1b\[1;\d+(?::\d)?D/g;

export const isBackInput = (input: string) => isCtrlRightBracket.test(input);
export const isLeftInput = (input: string) => {
  const m = LEFT.exec(input);
  return m !== null && ((Number(m[1] ?? 1) - 1) & ~LOCKS) === 0;
};

/** A read split so every ←, mouse report, focus report and paste stands alone. */
export const pieces = (input: string) => {
  const out: string[] = [];
  let at = 0;
  for (const m of input.matchAll(PIECE)) {
    if (m.index > at) out.push(input.slice(at, m.index));
    out.push(m[0]);
    at = m.index + m[0].length;
  }
  if (at < input.length) out.push(input.slice(at));
  return out;
};

// ← leaves the session when the cursor sits right after an input prompt's glyph with nothing typed
// before it. The glyph is required: the start of a later line of a multi-line prompt is blank up to
// the cursor too, and ← there moves to the end of the line above.
const PROMPT_START = /^\s*[❯›>┃│]\s*$/;
// Claude's input box: a ❯ line right under a rule. The rule tells it from a ❯ message in the
// transcript, which is drawn first. Read whole: Claude doesn't always leave the terminal's cursor where it types.
const CLAUDE_INPUT = /^\s*❯/;
const RULE = /^\s*─/;
// OpenCode's input box has its bar on every line, so there a later line looks like the first one:
// the same bar with text after it on the row above gives it away.
const BAR = /^(\s*[┃│])\s*$/;
// Claude's own word that ← leaves: its footer shows "← 3 agents" only while its input box is empty.
const AGENTS_HINT = /← \d+ agents?\s*$/;
// The tab title Claude sets when it swaps the session for its agents view.
const AGENTS_TITLE = "\x1b]0;claude agents\x07";

/** Whether Claude just put its agents view up, given its output's tail and the size of the last chunk. */
export const openedAgentsView = (tail: string, fresh: number) => tail.slice(-(fresh + AGENTS_TITLE.length)).includes(AGENTS_TITLE);

/** Notes a ← that got through to Claude's agents view, with why the last one was passed on. */
export const logAgentsView = (key: string, keys: Keys) =>
  appendFileSync(`${STATE_DIR}/left.log`, `${new Date().toISOString()} ${key} agents view; last ← passed: ${keys.passed() ?? "none"}\n`);

export interface Shadow {
  write(data: Uint8Array): void;
  resize(cols: number, rows: number): void;
  atPromptStart(): boolean;
  /** The text left of the cursor and the line above it, for saying why a ← was passed on. */
  atCursor(): { before: string; above: string } | undefined;
  /** The first line of Claude's input box, undefined until the box is drawn. */
  claudeInput(): string | undefined;
  /** Every line on screen. */
  lines(): string[];
  destroy(): void;
}

/** A terminal emulator that is never drawn. Only the cursor and the text on its line are read. */
export function createShadow(cols: number, rows: number): Shadow {
  const lib = resolveRenderLib();
  let handle: ReturnType<typeof lib.createEmbeddedTerminal> | null = lib.createEmbeddedTerminal({ cols, rows, maxScrollback: 0 });
  // The screen's lines and cursor. The cursor is only known for a composed frame. Composing draws
  // just the cells that changed since the last one, so invalidate first: a fresh buffer would
  // otherwise come back blank, and a blank line reads as an empty prompt.
  const frame = () => {
    if (handle === null) return undefined;
    lib.embeddedTerminalInvalidate(handle);
    const buffer = OptimizedBuffer.create(cols, rows, "unicode");
    try {
      lib.embeddedTerminalCompose(handle, buffer.ptr, 0, 0);
      const cursor = lib.embeddedTerminalCursor(handle);
      const lines = new TextDecoder().decode(buffer.getRealCharBytes(true)).split("\n");
      return { lines, cursor: cursor.hasValue ? cursor : undefined };
    } finally {
      buffer.destroy();
    }
  };
  // The text left of the cursor, and the line above.
  const cursorLine = () => {
    const f = frame();
    if (!f?.cursor) return undefined;
    const { lines, cursor } = f;
    return { before: [...(lines[cursor.y] ?? "")].slice(0, cursor.x).join(""), above: lines[cursor.y - 1] ?? "" };
  };
  return {
    write(data) {
      if (handle === null) return;
      lib.embeddedTerminalWrite(handle, data);
      // The real terminal answers the harness's queries; these replies would be duplicates.
      lib.embeddedTerminalDrainResponses(handle);
    },
    resize(c, r) {
      if (handle === null || (c === cols && r === rows)) return;
      cols = c;
      rows = r;
      lib.embeddedTerminalResize(handle, cols, rows);
      lib.embeddedTerminalDrainResponses(handle);
    },
    atCursor: cursorLine,
    atPromptStart() {
      const f = frame();
      if (f?.lines.slice(-3).some((l) => AGENTS_HINT.test(l))) return true;
      const at = cursorLine();
      if (!at) return false;
      const bar = at.before.match(BAR)?.[1];
      if (bar && at.above.startsWith(bar) && at.above.slice(bar.length).trim()) return false;
      // Visible or not: Claude Code hides the terminal's cursor in a session it started itself
      // (not in one it attached to) and draws its own, but still parks the hidden one at the prompt.
      return PROMPT_START.test(at.before);
    },
    claudeInput() {
      const lines = frame()?.lines ?? [];
      return lines.findLast((l, i) => CLAUDE_INPUT.test(l) && RULE.test(lines[i - 1] ?? ""))?.trimEnd();
    },
    lines() {
      return frame()?.lines ?? [];
    },
    destroy() {
      if (handle === null) return;
      lib.destroyEmbeddedTerminal(handle);
      handle = null;
    },
  };
}

export interface Keys {
  /** Keys read from the terminal. */
  input(data: Uint8Array): void;
  /** Call once the harness's output has reached the shadow. */
  output(): void;
  /** The harness takes keys now: what was typed while it attached goes in. */
  flush(): void;
  clear(): void;
  /** The last ← that was passed to the harness, and what the screen showed then. */
  passed(): string | undefined;
}

// How long a ← waits for the screen when it may be behind: after a key that can empty the prompt
// (Enter, backspace, ctrl+u), and while a frame is still arriving (they come in 1 KB reads, and
// the cursor is somewhere in the transcript until the last one).
const SETTLE_MS = 200;
const FRAME_MS = 25;

/**
 * An open session's keys. All go to the harness except the ones that leave: ctrl+] anywhere, and
 * ← when the prompt is empty. Deciding that from a screen that hasn't caught up passes the ← on,
 * and Claude answers a ← at an empty prompt with its agents view, so a ← that may be early waits.
 */
export function createKeys(o: {
  shadow: Shadow;
  phase: () => "attaching" | "ready" | "exited";
  send: (data: Uint8Array) => void;
  leave: () => void;
}): Keys {
  // Typed while attaching.
  let held: Uint8Array[] = [];
  // A ← waiting for the screen, and what was typed behind it.
  let waiting: string[] = [];
  let timer: Timer | undefined;
  let outputAt = 0;
  let emptiedAt = 0;
  let passed: string | undefined;
  const bytes = (piece: string) => Buffer.from(piece, "latin1");
  const stop = () => {
    clearTimeout(timer);
    timer = undefined;
    waiting = [];
  };
  const pass = (left: string) => {
    passed = JSON.stringify({ at: new Date().toISOString(), key: left, ...o.shadow.atCursor(), foot: o.shadow.lines().slice(-3).map((l) => l.trimEnd()) });
    o.send(bytes(left));
  };
  const settle = () => {
    const [left, ...rest] = waiting;
    stop();
    if (left === undefined) return;
    if (o.phase() !== "ready" || o.shadow.atPromptStart()) return o.leave();
    pass(left);
    for (const piece of rest) o.send(bytes(piece));
  };
  return {
    input(data) {
      const text = Buffer.from(data).toString("latin1");
      if (isBackInput(text)) return o.leave();
      for (const piece of pieces(text)) {
        const phase = o.phase();
        const left = isLeftInput(piece);
        if (phase === "exited") {
          if (left) return o.leave();
        } else if (phase === "attaching") {
          // Still attaching with nothing typed: ← can only mean leave.
          if (left && held.length === 0) return o.leave();
          if (!REPORT.test(piece)) held.push(bytes(piece));
        } else if (waiting.length) waiting.push(piece);
        else if (!left) {
          if (/^[\x00-\x1f\x7f]/.test(piece) && !REPORT.test(piece)) emptiedAt = Date.now();
          o.send(bytes(piece));
        } else if (o.shadow.atPromptStart()) return o.leave();
        else {
          const wait = Math.max(emptiedAt + SETTLE_MS, outputAt + FRAME_MS) - Date.now();
          if (wait <= 0) pass(piece);
          else {
            waiting = [piece];
            timer = setTimeout(settle, wait);
          }
        }
      }
    },
    output() {
      outputAt = Date.now();
      if (waiting.length && o.shadow.atPromptStart()) {
        stop();
        o.leave();
      }
    },
    flush() {
      for (const d of held) o.send(d);
      held = [];
    },
    clear() {
      held = [];
      stop();
    },
    passed: () => passed,
  };
}

export interface Modes {
  /** Record the mode changes in a chunk of harness output. */
  track(chunk: string): void;
  /** Whether the harness has a private mode (e.g. "2004", bracketed paste) switched on. */
  on(mode: string): boolean;
  /** Sequences that put the terminal back in the modes the harness left it in. */
  restore(): string;
  /** Sequences that undo those modes, for handing the terminal back to the dashboard. */
  undo(): string;
  clear(): void;
}

// Private modes that are on in a fresh terminal: autowrap and the visible cursor.
const DEFAULT_ON = new Set(["7", "25"]);
// Synchronized output brackets a single frame; it is never a state to carry over.
const TRANSIENT = new Set(["2026"]);
const MODE_CHANGE = /\x1b\[(?:\?([\d;]+)([hl])|>(\d*)u|<(\d*)u|=(\d+)(?:;\d)?u|>4(?:;(\d))?m)/g;
const UNFINISHED = /\x1b(?:\[[?<>=]?[\d;]*)?$/;

export function createModes(): Modes {
  const priv = new Map<string, boolean>();
  // Kitty keyboard flags the harness pushed, innermost last.
  let kitty: string[] = [];
  let modifyOtherKeys = "0";
  let carry = "";
  return {
    track(chunk) {
      const text = carry + chunk;
      for (const [, modes, set, push, pop, replace, mok] of text.matchAll(MODE_CHANGE)) {
        if (modes !== undefined) for (const m of modes.split(";")) if (!TRANSIENT.has(m)) priv.set(m, set === "h");
        if (push !== undefined) kitty.push(push || "0");
        if (pop !== undefined) kitty = kitty.slice(0, Math.max(0, kitty.length - Number(pop || 1)));
        if (replace !== undefined) kitty = [...kitty.slice(0, -1), replace];
        if (modes === undefined && push === undefined && pop === undefined && replace === undefined) modifyOtherKeys = mok ?? "0";
      }
      carry = text.match(UNFINISHED)?.[0] ?? "";
    },
    on: (mode) => priv.get(mode) === true,
    restore() {
      let out = "";
      for (const [m, on] of priv) if (on !== DEFAULT_ON.has(m)) out += `\x1b[?${m}${on ? "h" : "l"}`;
      for (const flags of kitty) out += `\x1b[>${flags}u`;
      if (modifyOtherKeys !== "0") out += `\x1b[>4;${modifyOtherKeys}m`;
      return out;
    },
    undo() {
      let out = "\x1b[0m\x1b[r\x1b[0 q";
      if (modifyOtherKeys !== "0") out += "\x1b[>4;0m";
      if (kitty.length) out += `\x1b[<${kitty.length}u`;
      for (const [m, on] of priv) if (on !== DEFAULT_ON.has(m)) out += `\x1b[?${m}${on ? "l" : "h"}`;
      return out;
    },
    clear() {
      priv.clear();
      kitty = [];
      modifyOtherKeys = "0";
      carry = "";
    },
  };
}

export interface Titles {
  /** The chunk with every tab title the harness sets (OSC 0/1/2) put under faplex's own. */
  rewrite(chunk: Uint8Array): Uint8Array;
  /** The sequence that puts back the last title the harness set, or faplex's bare one. */
  current(): string;
}

// OSC 0/1/2, ended by BEL or ST. Worked on as latin1, so bytes map 1:1 and UTF-8 titles pass intact.
const TITLE_SET = /\x1b\]([012]);([^\x07\x1b]*)(?:\x07|\x1b\\)/g;
// A title sequence cut off at the end of a chunk; held for the next one (capped, so a stray ESC ]
// can't swallow output).
const TITLE_UNFINISHED = /\x1b(?:\][012]?(?:;[^\x07\x1b]*)?(?:\x1b)?)?$/;
const latin1 = (s: string) => Buffer.from(s, "utf8").toString("latin1");

/**
 * A web terminal names the browser tab after the terminal title, and a harness sets its own once
 * it has the terminal, so the tab would stop saying faplex while a session is open. Each title it
 * sets becomes `<base> · <its title>`.
 */
export function createTitles(base: string): Titles {
  const prefix = latin1(`${base} · `);
  const bare = latin1(base);
  let last = bare;
  let carry = "";
  const set = (title: string) => `\x1b]0;${title}\x07`;
  return {
    rewrite(chunk) {
      if (!carry && !chunk.includes(0x1b)) return chunk;
      let text = carry + Buffer.from(chunk).toString("latin1");
      carry = "";
      const cut = text.match(TITLE_UNFINISHED)?.[0] ?? "";
      if (cut && cut.length < 4096) {
        carry = cut;
        text = text.slice(0, -cut.length);
      }
      text = text.replace(TITLE_SET, (_m, _kind, title: string) => set((last = title ? prefix + title : bare)));
      return Buffer.from(text, "latin1");
    },
    current: () => Buffer.from(set(last), "latin1").toString("utf8"),
  };
}

// A newly attached CLI takes keys once it turns on bracketed paste. OpenCode and Codex do that first
// thing. Claude turns it on before its input box is drawn, and ← there opens Claude's own agents
// view, so Claude also has to have drawn the box. Nothing is typed to find out: Claude takes keys
// as soon as the box shows. It is ready once its output has been quiet for BOX_QUIET_MS after that
// (BOX_CAP_MS at most), or for MENU_QUIET_MS when it shows a menu instead of its box. READY_CAP_MS
// (from the first output) covers a CLI that never turns on bracketed paste.
const READY_CAP_MS = 3000;
const MENU_QUIET_MS = 300;
const BOX_QUIET_MS = 80;
// A working Claude never goes quiet.
const BOX_CAP_MS = 400;
/** Shown while a client's output is held back. */
export const ATTACHING = "\x1b[2mattaching…\x1b[0m\r";

/** Called on each output of a client that is not ready: marks it ready, or arms the timer that will. `buffered` is set for Claude only. */
export function readyOnOutput(c: { shadow: Shadow; modes: Modes; buffered?: unknown; boxAt?: number; cap?: Timer }, markReady: () => void) {
  const paste = c.modes.on("2004");
  if (paste && !c.buffered) return markReady();
  if (!paste) return void (c.cap ??= setTimeout(markReady, READY_CAP_MS));
  // Claude clears and redraws a few times as it starts: wait for that to go quiet, so
  // the screen is painted once. Without a box (a menu, a question) wait longer.
  const box = c.shadow.claudeInput() !== undefined;
  if (box) c.boxAt ??= Date.now();
  clearTimeout(c.cap);
  if (c.boxAt !== undefined && Date.now() - c.boxAt >= BOX_CAP_MS) markReady();
  else c.cap = setTimeout(markReady, box ? BOX_QUIET_MS : MENU_QUIET_MS);
}
