import test from "node:test";
import assert from "node:assert/strict";
import { Editor, visibleWidth, type TUI } from "@earendil-works/pi-tui";
import { renderFastPowerlineEditor, renderRoundedPowerlineEditorLines } from "../index.ts";

const identityBorder = (text: string) => text;

test("rounded editor embeds primary status in a full-width top border", () => {
  const rendered = renderRoundedPowerlineEditorLines(
    ["ignored upstream top border", "draft", "────────────"],
    " PI ",
    20,
    identityBorder,
  );

  assert.equal(rendered[0], "╭─ PI ─────────────╮");
  assert.equal(rendered[0]?.length, 20);
  assert.equal(rendered[1], "╰─ draft          ─╯");
  assert.equal(rendered[1]?.length, 20);
});

test("rounded editor preserves trailing auxiliary lines after the upstream border", () => {
  const rendered = renderRoundedPowerlineEditorLines(
    ["ignored upstream top border", "draft", "────────────", "completion"],
    "",
    20,
    identityBorder,
  );

  assert.deepEqual(rendered, [
    "╭──────────────────╮",
    "╰─ draft          ─╯",
    "",
    "completion",
  ]);
});

test("large drafts keep fast rendering and rounded overflow markers", () => {
  const editor = {
    state: {
      lines: Array.from({ length: 81 }, (_, index) => `draft ${index}`),
      cursorLine: 80,
      cursorCol: 8,
    },
    tui: { terminal: { rows: 24 } },
    focused: true,
    isShowingAutocomplete: () => false,
  };
  const fastLines = renderFastPowerlineEditor(editor, 34, {
    completionsEnabled: false,
  });

  assert.ok(fastLines);
  const rendered = renderRoundedPowerlineEditorLines(fastLines, " PI ", 40, identityBorder);
  assert.equal(rendered[0]?.startsWith("╭↑ PI "), true);
  assert.equal(rendered.at(-2)?.startsWith("╰─"), true);
  assert.equal(rendered.at(-1), "");
  assert.equal(rendered.slice(0, -1).every((line) => visibleWidth(line) === 40), true);
});

test("fast and native editors render identical content rows at both draft thresholds", () => {
  const width = 34; // 40 terminal cells minus the rounded frame.
  const plain = (text: string) => text;
  const editor = new Editor({ terminal: { rows: 24 }, requestRender() {} } as TUI, {
    borderColor: plain,
    selectList: { selectedPrefix: plain, selectedText: plain, description: plain, scrollInfo: plain, noMatch: plain },
  });
  editor.focused = true;
  const text = "alpha  betaLong gamma ";
  const drafts = {
    "80 lines": `${"draft\n".repeat(79)}${text.repeat(5)}${"x".repeat(68)}`,
    "1200 columns": text.repeat(60).slice(0, 1200),
  };

  for (const [threshold, draft] of Object.entries(drafts)) {
    for (const padding of [0, 2]) {
      editor.setPaddingX(padding);
      editor.setText(draft);
      const native = editor.render(width);
      const fast = renderFastPowerlineEditor(editor, width, { completionsEnabled: false });
      assert.ok(fast);
      assert.deepEqual(fast.slice(1, -1), native.slice(1, -1), `${threshold}, padding ${padding}`);
    }
  }
});

test("the fast renderer wraps long draft words before splitting them", () => {
  const rendered = renderFastPowerlineEditor({
    state: { lines: ["alpha betaLong gamma ".repeat(80)], cursorLine: 0, cursorCol: 0 },
    tui: { terminal: { rows: 24 } },
  }, 11, { completionsEnabled: false });
  assert.ok(rendered);
  assert.deepEqual(rendered.slice(1, 4).map((line) => line.replace(/\x1b\[[0-9;]*m/g, "").trimEnd()), [
    "alpha", "betaLong", "gamma",
  ]);
});
