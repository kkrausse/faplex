import { expect, test } from "bun:test";
import { createKeys, isLeftInput, openedAgentsView, pieces, type Shadow } from "./passthrough.ts";

test("← is ← with caps lock or num lock on, and not with a real modifier", () => {
  for (const key of ["\x1b[D", "\x1bOD", "\x1b[1;1D", "\x1b[1;1:2D", "\x1b[1;65D", "\x1b[1;129D"]) expect(isLeftInput(key)).toBe(true);
  for (const key of ["\x1b[1;2D", "\x1b[1;5D", "\x1b[1;1:3D", "\x1b[C", "\x1b[D\x1b[D"]) expect(isLeftInput(key)).toBe(false);
});

test("a read is split so each ← and report stands alone, and a paste stays whole", () => {
  expect(pieces("\x1b[<35;10;4M\x1b[D")).toEqual(["\x1b[<35;10;4M", "\x1b[D"]);
  expect(pieces("\x1b[D\x1b[D")).toEqual(["\x1b[D", "\x1b[D"]);
  expect(pieces("ab\x1b[I\x1bODc")).toEqual(["ab", "\x1b[I", "\x1bOD", "c"]);
  expect(pieces("\x1b[200~a\x1b[Db\x1b[201~")).toEqual(["\x1b[200~a\x1b[Db\x1b[201~"]);
});

test("the agents view is known by its tab title, however the output was cut up", () => {
  expect(openedAgentsView("…\x1b]0;claude agents\x07\x1b[?25l", 6)).toBe(true);
  expect(openedAgentsView("\x1b]0;claude agents\x07" + "x".repeat(500), 10)).toBe(false);
});

const gate = (empty: () => boolean, phase: "attaching" | "ready" = "ready") => {
  const sent: string[] = [];
  let left = 0;
  const shadow = { atPromptStart: empty, atCursor: () => undefined, lines: () => [] } as unknown as Shadow;
  const keys = createKeys({ shadow, phase: () => phase, send: (d) => void sent.push(Buffer.from(d).toString("latin1")), leave: () => void left++ });
  return { keys, sent, left: () => left };
};
const type = (keys: ReturnType<typeof gate>["keys"], text: string) => keys.input(Buffer.from(text, "latin1"));

test("← behind a mouse report leaves an empty prompt", () => {
  const g = gate(() => true);
  type(g.keys, "\x1b[<35;10;4M\x1b[D");
  expect(g.left()).toBe(1);
  expect(g.sent).toEqual(["\x1b[<35;10;4M"]);
});

test("← while attaching leaves even when the mouse moved first", () => {
  const g = gate(() => false, "attaching");
  type(g.keys, "\x1b[<35;10;4M");
  type(g.keys, "\x1b[D");
  expect(g.left()).toBe(1);
});

test("← right after Enter waits for the prompt to show empty", async () => {
  let empty = false;
  const g = gate(() => empty);
  type(g.keys, "hi");
  type(g.keys, "\r");
  type(g.keys, "\x1b[D");
  expect(g.sent).toEqual(["hi", "\r"]);
  empty = true;
  g.keys.output();
  expect(g.left()).toBe(1);
  expect(g.sent).toEqual(["hi", "\r"]);
});

test("← in the middle of text is passed on, at once when nothing is pending", async () => {
  const g = gate(() => false);
  type(g.keys, "hello");
  await Bun.sleep(30);
  type(g.keys, "\x1b[D");
  expect(g.sent).toEqual(["hello", "\x1b[D"]);
  type(g.keys, "\x7f");
  type(g.keys, "\x1b[Dx");
  expect(g.sent).toEqual(["hello", "\x1b[D", "\x7f"]);
  await Bun.sleep(230);
  expect(g.sent).toEqual(["hello", "\x1b[D", "\x7f", "\x1b[D", "x"]);
  expect(g.left()).toBe(0);
});
