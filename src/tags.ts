// What another program put on a session (`faplex new --tag/--label/--meta`), e.g. the ticket it was
// started for. Kept on this machine, in ~/.local/state/faplex/tags.json keyed by session key; `watch`
// and `ls --json` list it with each session. A missing or unreadable file means none.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { STATE_DIR } from "./paths.ts";

const FILE = `${STATE_DIR}/tags.json`;

export type Tags = Record<string, string[]>;
/** What another program attached to a session: tags to find it by, a display name for its row, and free-form metadata for the program's own use. */
export type Mark = { tags: string[]; label?: string; meta?: Record<string, string> };

/** A session tagged `keep` ages into the archive after `keepArchiveAfterHours` instead of `archiveAfterHours`. */
export const KEEP_TAG = "keep";

const strings = (v: unknown) => (Array.isArray(v) ? v.filter((t): t is string => typeof t === "string") : []);

/** An entry is a bare tag list (sessions tagged before labels existed) or a Mark. */
export function loadMarks(): Record<string, Mark> {
  try {
    const raw = JSON.parse(readFileSync(FILE, "utf8"));
    return Object.fromEntries(
      Object.entries(raw ?? {}).flatMap(([k, v]): [string, Mark][] => {
        if (Array.isArray(v)) return [[k, { tags: strings(v) }]];
        if (!v || typeof v !== "object") return [];
        const { tags, label, meta } = v as Record<string, unknown>;
        const pairs = Object.entries(meta && typeof meta === "object" ? meta : {}).filter((e): e is [string, string] => typeof e[1] === "string");
        return [[k, { tags: strings(tags), ...(typeof label === "string" && label ? { label } : {}), ...(pairs.length ? { meta: Object.fromEntries(pairs) } : {}) }]];
      }),
    );
  } catch {
    return {};
  }
}

export function loadTags(): Tags {
  return Object.fromEntries(Object.entries(loadMarks()).map(([k, m]) => [k, m.tags]));
}

/** Merges into what the session already has: tags union, a given label replaces, metadata keys overwrite. */
export function addTags(key: string, add: { tags: readonly string[]; label?: string; meta?: Record<string, string> }) {
  if (!add.tags.length && !add.label && !Object.keys(add.meta ?? {}).length) return;
  const all = loadMarks();
  const was = all[key];
  const label = add.label || was?.label;
  const meta = { ...was?.meta, ...add.meta };
  all[key] = { tags: [...new Set([...(was?.tags ?? []), ...add.tags])], ...(label ? { label } : {}), ...(Object.keys(meta).length ? { meta } : {}) };
  mkdirSync(STATE_DIR, { recursive: true });
  const tmp = `${FILE}.${process.pid}`;
  // Entries with only tags stay bare lists, as older faplex wrote and reads them.
  const out = Object.fromEntries(Object.entries(all).map(([k, m]) => [k, m.label || m.meta ? m : m.tags]));
  writeFileSync(tmp, JSON.stringify(out, null, 1) + "\n");
  renameSync(tmp, FILE);
}

/** A list row's badge: the display name it was given, else its first tag that names what it is for (a PR's without its owner). */
export function badgeOf(mark: Mark | undefined): string {
  if (mark?.label) return mark.label;
  const tag = mark?.tags.find((t) => t !== KEEP_TAG);
  return tag ? tag.replace(/^[^/#\s]+\//, "") : "";
}

/** A title that opens with what its badge already says ("taxproc-1970 rate validation" under TAXPROC-1970) loses that part. */
export function titleBeside(title: string, badge: string): string {
  if (!badge || !title.toLowerCase().startsWith(badge.toLowerCase())) return title;
  const rest = title.slice(badge.length);
  return /^[\s:·\-–—]+\S/.test(rest) ? rest.replace(/^[\s:·\-–—]+/, "") : title;
}
