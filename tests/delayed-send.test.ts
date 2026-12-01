import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Editor = { getText(): string; handleInput(data: string): void; render(width: number): string[]; onSubmit?: (text: string) => void };

async function editorHarness(t: test.TestContext, powerline: Record<string, unknown>) {
  const root = mkdtempSync(join(tmpdir(), "powerline-send-delay-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  writeFileSync(join(root, "settings.json"), JSON.stringify({ powerline: { welcome: false, ...powerline }, bashMode: { completions: false } }));
  const { default: extension } = await import("../index.ts");
  const { KeybindingsManager } = await import(new URL("../node_modules/@earendil-works/pi-coding-agent/dist/core/keybindings.js", import.meta.url).href);
  const sent: string[] = [];
  let editor!: Editor;
  const ctx = {
    cwd: root, hasUI: true, model: { name: "Test model", provider: "test" }, modelRegistry: {},
    sessionManager: { getBranch: () => [], getSessionId: () => "send-delay-test", getCwd: () => root },
    ui: {
      theme: { fg: (_color: string, text: string) => text },
      getEditorText: () => editor.getText(),
      setEditorComponent(factory?: (tui: object, theme: object, keys: object) => Editor) {
        if (!factory) return;
        const plain = (text: string) => text;
        const editorTheme = { borderColor: plain, selectList: { selectedPrefix: plain, selectedText: plain, description: plain, scrollInfo: plain, noMatch: plain } };
        editor = factory({ requestRender() {}, terminal: { columns: 80, rows: 24 } }, editorTheme, KeybindingsManager.create());
        // Pi wires its submit handler onto the extension editor after the factory returns.
        editor.onSubmit = (text) => { sent.push(text); };
      },
      getEditorComponent: () => undefined,
      setStatus() {}, setWidget() {}, setFooter() {}, setHeader() {}, setWorkingMessage() {}, notify() {},
      onTerminalInput: () => () => {},
    },
  };
  const handlers = new Map<string, (event: object, context: typeof ctx) => unknown>();
  (extension as unknown as (api: object) => void)({
    on: (name: string, handler: (event: object, context: typeof ctx) => unknown) => handlers.set(name, handler),
    registerCommand() {},
    sendUserMessage() {},
    getCommands: () => [],
  });
  await handlers.get("session_start")?.({ reason: "new" }, ctx);
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  t.after(async () => {
    await handlers.get("session_shutdown")?.({ reason: "quit" }, ctx);
    t.mock.timers.reset();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(root, { recursive: true, force: true });
  });
  return {
    sent,
    text: () => editor.getText(),
    editor: editor as unknown as import("@earendil-works/pi-tui").Editor,
    embedsWorkingStatus: () => Reflect.get(editor, "embedWorkingStatus"),
    render: (width: number) => editor.render(width),
    setWorkingStatus: (status: object | null) => Reflect.set(editor, "workingStatusIndicator", status),
    type: (text: string) => { for (const char of text) editor.handleInput(char); },
    enter: () => editor.handleInput("\r"),
    escape: () => editor.handleInput("\x1b"),
    tick: (ms: number) => t.mock.timers.tick(ms),
    startCompaction: () => handlers.get("session_before_compact")?.({}, ctx),
    queued: () => {
      const inbox = join(root, "powerline-footer", "inbox.jsonl");
      return existsSync(inbox) ? readFileSync(inbox, "utf-8").split("\n").filter(Boolean).map((line) => JSON.parse(line).text) : [];
    },
  };
}

test("Esc during the send delay returns the prompt to the editor without sending it", async (t) => {
  const h = await editorHarness(t, { sendDelayMs: 4000 });
  h.type("fix the test");
  h.enter();
  assert.equal(h.text(), "");
  h.type("also lint");
  h.tick(3999);
  h.escape();
  assert.equal(h.text(), "fix the test\n\nalso lint");
  h.tick(10000);
  assert.deepEqual(h.sent, []);
});

test("delayed prompts send after the delay, or right away on Enter with an empty editor", async (t) => {
  const h = await editorHarness(t, { sendDelayMs: 4000 });
  h.type("first");
  h.enter();
  h.tick(3999);
  assert.deepEqual(h.sent, []);
  h.tick(1);
  assert.deepEqual(h.sent, ["first"]);

  h.type("second");
  h.enter();
  h.enter();
  assert.deepEqual(h.sent, ["first", "second"]);
});

for (const [compactPromptMode, sent, queued] of [
  ["queue", [], ["first", "second"]],
  ["native", ["first", "second"], []],
] as const) {
  test(`prompts sent during compaction in ${compactPromptMode} compact prompt mode`, async (t) => {
    const h = await editorHarness(t, { sendDelayMs: 4000, queue: { compactPromptMode } });
    h.type("first");
    h.enter();
    await h.startCompaction();
    h.tick(4000);
    h.type("second");
    h.enter();
    h.enter();
    assert.deepEqual(h.sent, sent);
    assert.deepEqual(h.queued(), queued);
  });
}

// Pi embeds working, compaction, summarization, and retry status in the editor
// border only when the editor opts in; otherwise it draws its own row above the bar.
for (const [workingIndicatorPlacement, embedded] of [
  ["above-powerline", false],
  // Each session_start re-reads settings, so the next editor flips back.
  [undefined, true],
  ["editor-border", true],
] as const) {
  test(`workingIndicatorPlacement ${workingIndicatorPlacement ?? "unset"} ${embedded ? "embeds" : "does not embed"} Pi's status in the editor border`, async (t) => {
    const h = await editorHarness(t, { workingIndicatorPlacement });
    assert.equal(h.embedsWorkingStatus(), embedded);
  });
}


test("rounded editor preserves Pi status above the powerline only when present", async (t) => {
  const h = await editorHarness(t, {});
  const withoutStatus = h.render(40);
  assert.ok(withoutStatus[0]?.startsWith("╭"));

  h.setWorkingStatus({
    renderInBorder: () => "⠋ Working",
    renderSpinnerInBorder: () => "⠋",
  });
  const withStatus = h.render(40);
  assert.match(withStatus[0]!, /Working/);
  assert.equal(withStatus[0]!.length, 39);
  assert.deepEqual(withStatus.slice(1), withoutStatus);

  h.setWorkingStatus(null);
  assert.deepEqual(h.render(40), withoutStatus);
});

function clickEditor(editor: import("@earendil-works/pi-tui").Editor, x: number, y: number, height: number) {
  return editor.handleMouse({ type: "click", button: "left", x, y, screenX: x, screenY: y, width: 40, height, shift: false, alt: false, ctrl: false });
}

test("the rounded editor's bottom gap leaves native mouse and completion rows aligned", async (t) => {
  const h = await editorHarness(t, {});
  h.setWorkingStatus({ renderInBorder: () => "Working", renderSpinnerInBorder: () => "W" });
  h.editor.setPaddingX(1);
  h.editor.setText("alpha\nbeta");
  const textRows = h.render(40);
  assert.equal(textRows.at(-1), "");
  const betaRow = textRows.findIndex((line) => line.includes("beta"));
  clickEditor(h.editor, textRows[betaRow]!.indexOf("beta") + 1, betaRow, textRows.length);
  assert.deepEqual(h.editor.getCursor(), { line: 1, col: 1 });

  h.editor.setText("");
  h.editor.setAutocompleteProvider({
    async getSuggestions() {
      return { prefix: "/", items: [{ value: "help", label: "help" }, { value: "hint", label: "hint" }] };
    },
    applyCompletion(_lines, _line, _col, item) {
      return { lines: [`/${item.value}`], cursorLine: 0, cursorCol: item.value.length + 1 };
    },
  });
  h.type("/");
  await new Promise<void>((resolve) => setImmediate(resolve));
  const rows = h.render(40);
  const helpRow = rows.findIndex((line) => line.includes("help"));
  assert.equal(rows[helpRow - 1], "");
  clickEditor(h.editor, 4, helpRow, rows.length);
  assert.equal(h.text(), "/help");
});

test("clicking a scrolled fast-rendered draft uses the displayed row and column", async (t) => {
  const h = await editorHarness(t, {});
  h.editor.setText(Array.from({ length: 81 }, (_, index) => `draft ${index}`).join("\n"));
  const rows = h.render(40);
  assert.equal(rows[1]!.indexOf("draft 74"), 3);
  clickEditor(h.editor, 5, 1, rows.length);
  assert.deepEqual(h.editor.getCursor(), { line: 74, col: 2 });
});
