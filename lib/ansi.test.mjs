import assert from "node:assert/strict";
import test from "node:test";

async function loadSubject() {
  return import("./ansi.ts");
}

test("strips ANSI escape sequences", async () => {
  const { stripAnsi } = await loadSubject();

  assert.equal(stripAnsi("\x1b[31mred\x1b[0m plain"), "red plain");
  assert.equal(stripAnsi("answer\x1b_pi:c\x07"), "answer");
});

test("normalizes boxed custom panel lines while preserving ANSI codes", async () => {
  const { layoutCustomPanelLines, stripAnsi } = await loadSubject();
  const lines = [
    "┌──────┐",
    "│ \x1b[32mOK\x1b[0m   │",
    "└──────┘",
  ];

  const normalized = layoutCustomPanelLines(lines);

  assert.equal(normalized.length, 1);
  assert.equal(stripAnsi(normalized[0].text), "OK");
  assert.match(normalized[0].text, /\x1b\[32m/);
});

test("removes pi-tui cursor markers from custom panel output", async () => {
  const { layoutCustomPanelLines } = await loadSubject();

  assert.deepEqual(layoutCustomPanelLines(["> value\x1b_pi:c\x07"]).map((line) => line.text), ["> value"]);
});

test("draws pi's fake cursor instead of printing its markers", async () => {
  const { layoutCustomPanelLines, stripAnsi } = await loadSubject();
  const cursor = (cell) => `\x1b_pi:c\x07\x1b_pi:fc\x07${cell}\x1b_pi:/fc\x07`;

  assert.equal(stripAnsi(`> a${cursor("b")}c`), "> abc");
  assert.deepEqual(
    layoutCustomPanelLines([`> a${cursor("b")}c`, `│ > ab${cursor(" ")}   │`]).map((line) => line.text),
    ["> a\x1b[4mb\x1b[24mc", "> ab▏"],
  );
});

test("keeps each custom panel line's place in what the component rendered", async () => {
  const { layoutCustomPanelLines } = await loadSubject();

  assert.deepEqual(layoutCustomPanelLines(["╭────╮", "│    │", "│ 日 │", "│x   │", "plain", "╰────╯"]), [
    { text: "日", row: 2, dropped: 2 },
    { text: "x", row: 3, dropped: 1 },
    { text: "plain", row: 4, dropped: 0 },
  ]);
  assert.deepEqual(layoutCustomPanelLines([""]), [{ text: "", row: 0, dropped: 0 }]);
});
