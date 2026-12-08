// The command line: host arguments for this run, `ps` / `kill`, the commands another program
// drives faplex with (`watch`, `open`, `new`, `ls`, `tail`, `send`), help and version.
import { parseArgs } from "node:util";
import pkg from "../package.json";
import { command } from "./procs.ts";
import { HARNESSES, parseKey, type Harness } from "./session.ts";
import { message } from "./errors.ts";

const HELP = `faplex ${pkg.version} · one list for Claude Code, Codex and OpenCode sessions across machines

Usage:
  faplex               this machine plus the machines in the config file
  faplex <host>...     this machine plus only these, for this run: a machine \`id\`
                       from the config file, else an ssh alias/host
  faplex ps            list running dashboards
  faplex kill [all]    stop dashboards whose terminal is gone (all: every one)
  faplex -h, --help
  faplex -v, --version

For other programs (every machine in the config file):
  faplex watch --json  print the session list as one JSON line on every change
  faplex open <key> [--open <json>]
                       open a session by its \`machine/harness:id\` key; returns on
                       ctrl+] or ← at an empty prompt. --open is the session's
                       \`open\` from \`watch\`: it attaches at once, without listing
  faplex new --machine <id> --harness <${HARNESSES.join("|")}>
             [--dir <dir>] [--prompt <text> | --typed <text>] [--tag <tag>]... [--label <text>]
             [--meta <key>=<value>]... [--background]
                       start a session and open it like \`open\`. tags, the
                       label and the metadata are listed with it by \`watch\`;
                       the label (else the first tag) shows as a badge on its
                       row. --background returns once it is running instead
                       of opening it. --typed puts text in the input box,
                       unsent, for the user to finish
  faplex ls [--json] [--all]
                       print the session list once, newest first: one line per
                       session, or a JSON array. --all includes archived ones
  faplex tail <key> [-n <count>] [--json]
                       print a session's last messages (default 3): prompts and
                       replies only, long ones cut (--json: whole, as a JSON
                       array). Claude and OpenCode
  faplex send <key> [<text>]
                       type a message at a session's prompt (text from stdin when
                       not given); a busy session takes it after its current
                       turn. Claude and OpenCode

Config (optional): ~/.config/faplex/config.json
  https://github.com/kkrausse/faplex#config
`;

export type Command =
  | { kind: "dashboard"; hosts: string[] }
  | { kind: "watch" }
  | { kind: "open"; key: string; open?: { cmd: string[]; cwd: string } }
  | { kind: "new"; machine: string; harness: Harness; dir?: string; prompt?: string; typed?: string; tags: string[]; label?: string; meta: Record<string, string>; background: boolean }
  | { kind: "ls"; json: boolean; all: boolean }
  | { kind: "tail"; key: string; n: number; json: boolean }
  | { kind: "send"; key: string; text?: string };

const usage = (message: string): never => {
  process.stderr.write(`faplex: ${message}\n\n${HELP}`);
  process.exit(1);
};

/** What this run does. Everything that isn't a dashboard or a session pane is done here and exits. */
export function parseCommand(args: string[]): Command {
  if (args.includes("-h") || args.includes("--help")) {
    process.stdout.write(HELP);
    process.exit(0);
  }
  if (args.includes("-v") || args.includes("--version")) {
    console.log(pkg.version);
    process.exit(0);
  }
  if (args[0] === "watch") {
    if (args[1] !== "--json" || args.length > 2) usage("watch takes --json and nothing else");
    return { kind: "watch" };
  }
  if (args[0] === "open") {
    const [, key, flag, json] = args;
    if (!key?.includes("/") || !(args.length === 2 || (args.length === 4 && flag === "--open"))) usage("open takes one machine/harness:id key, optionally --open <json>");
    if (json === undefined) return { kind: "open", key: key! };
    let open: unknown;
    try {
      open = JSON.parse(json);
    } catch {}
    const o = open as { cmd?: unknown; cwd?: unknown } | undefined;
    if (!Array.isArray(o?.cmd) || !o.cmd.every((c) => typeof c === "string") || typeof o.cwd !== "string") return usage("--open takes {\"cmd\": [...], \"cwd\": \"...\"}");
    return { kind: "open", key: key!, open: { cmd: o.cmd as string[], cwd: o.cwd } };
  }
  if (args[0] === "new") {
    let values;
    try {
      ({ values } = parseArgs({
        args: args.slice(1),
        options: { machine: { type: "string" }, harness: { type: "string" }, dir: { type: "string" }, prompt: { type: "string" }, typed: { type: "string" }, tag: { type: "string", multiple: true }, label: { type: "string" }, meta: { type: "string", multiple: true }, background: { type: "boolean" } },
      }));
    } catch (e) {
      return usage(message(e));
    }
    const harness = values.harness as Harness;
    if (!values.machine) usage("new needs --machine");
    if (!HARNESSES.includes(harness)) usage(`new needs --harness, one of ${HARNESSES.join(", ")}`);
    const meta: Record<string, string> = {};
    for (const pair of values.meta ?? []) {
      const at = pair.indexOf("=");
      if (at < 1) usage(`--meta takes key=value, got ${JSON.stringify(pair)}`);
      meta[pair.slice(0, at)] = pair.slice(at + 1);
    }
    return { kind: "new", machine: values.machine!, harness, dir: values.dir, prompt: values.prompt?.trim() || undefined, typed: values.typed || undefined, tags: values.tag ?? [], label: values.label?.trim() || undefined, meta, background: values.background ?? false };
  }
  if (args[0] === "ls") {
    const rest = args.slice(1);
    if (rest.some((a) => a !== "--json" && a !== "--all")) usage("ls takes --json and --all");
    return { kind: "ls", json: rest.includes("--json"), all: rest.includes("--all") };
  }
  if (args[0] === "tail") {
    const json = args.includes("--json");
    const [, key, flag, count, ...extra] = args.filter((a) => a !== "--json");
    const n = flag === undefined ? 3 : Number(count);
    if (!key || !parseKey(key) || extra.length || (flag !== undefined && (flag !== "-n" || !Number.isInteger(n) || n < 1))) usage("tail takes one machine/harness:id key, optionally -n <count> and --json");
    return { kind: "tail", key: key!, n, json };
  }
  if (args[0] === "send") {
    const [, key, ...words] = args;
    if (!key || !parseKey(key)) usage("send takes one machine/harness:id key, then the text (or stdin)");
    return { kind: "send", key: key!, text: words.length ? words.join(" ") : undefined };
  }
  const unknown = args.find((a) => a.startsWith("-"));
  if (unknown) usage(`unknown option ${unknown}`);
  if (command(args)) process.exit(0);
  return { kind: "dashboard", hosts: args };
}
