import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import powerlineFooter from "../index.ts";
import { parsePowerlineConfig } from "../powerline-config.ts";
import { PRESETS } from "../presets.ts";
import {
  ASCII_ICONS,
  ASCII_SEPARATORS,
  NERD_ICONS,
  NERD_SEPARATORS,
  THINKING_TEXT_NERD,
  THINKING_TEXT_UNICODE,
  getIcons,
  getSeparatorChars,
  getThinkingText,
  hasNerdFonts,
  setConfiguredNerdFonts,
} from "../icons.ts";
import type { StatusLinePreset } from "../types.ts";

const PRESET_NAMES = Object.keys(PRESETS) as StatusLinePreset[];

function withEnv(overrides: Record<string, string | undefined>, fn: () => void): void {
  const saved = { ...process.env };
  try {
    for (const [key, value] of Object.entries(overrides)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fn();
  } finally {
    setConfiguredNerdFonts("auto");
    for (const key of Object.keys(overrides)) {
      if (key in saved) process.env[key] = saved[key];
      else delete process.env[key];
    }
  }
}

test("hasNerdFonts uses TERM only when TERM_PROGRAM is unset and preserves overrides", () => {
  const saved = { ...process.env };
  try {
    delete process.env.TERM_PROGRAM;
    delete process.env.POWERLINE_NERD_FONTS;
    delete process.env.GHOSTTY_RESOURCES_DIR;

    process.env.TERM = "xterm-kitty";
    assert.equal(hasNerdFonts(), true, "kitty TERM=xterm-kitty should be detected");

    process.env.TERM = "xterm-256color";
    assert.equal(hasNerdFonts(), false, "plain xterm should not be detected");

    process.env.TERM = "xterm-kitty";
    process.env.TERM_PROGRAM = "vscode";
    assert.equal(hasNerdFonts(), false, "TERM must not override a present TERM_PROGRAM");

    process.env.TERM_PROGRAM = "";
    assert.equal(hasNerdFonts(), false, "empty TERM_PROGRAM must not fall back to TERM");

    process.env.TERM = "xterm-256color";
    process.env.TERM_PROGRAM = "WezTerm";
    assert.equal(hasNerdFonts(), true, "recognized TERM_PROGRAM remains case-insensitive");

    process.env.TERM_PROGRAM = "Kaku";
    assert.equal(hasNerdFonts(), true, "Kaku TERM_PROGRAM should be detected");

    process.env.TERM_PROGRAM = "vscode";
    process.env.POWERLINE_NERD_FONTS = "1";
    assert.equal(hasNerdFonts(), true, "explicit enable overrides the terminal heuristic");

    delete process.env.POWERLINE_NERD_FONTS;
    process.env.GHOSTTY_RESOURCES_DIR = "/ghostty";
    assert.equal(hasNerdFonts(), true, "Ghostty marker overrides the terminal heuristic");

    process.env.POWERLINE_NERD_FONTS = "0";
    assert.equal(hasNerdFonts(), false, "explicit disable overrides Ghostty");
  } finally {
    setConfiguredNerdFonts("auto");
    for (const key of ["TERM", "TERM_PROGRAM", "POWERLINE_NERD_FONTS", "GHOSTTY_RESOURCES_DIR"]) {
      if (key in saved) process.env[key] = saved[key];
      else delete process.env[key];
    }
  }
});

test("setConfiguredNerdFonts controls icons, separators, and thinking text while POWERLINE_NERD_FONTS overrides it", () => {
  withEnv(
    {
      TERM: "tmux-256color",
      TERM_PROGRAM: "tmux",
      POWERLINE_NERD_FONTS: undefined,
      GHOSTTY_RESOURCES_DIR: undefined,
    },
    () => {
      assert.equal(hasNerdFonts(), false);

      setConfiguredNerdFonts(true);
      assert.equal(hasNerdFonts(), true);
      assert.equal(getIcons().folder, NERD_ICONS.folder);
      assert.equal(getSeparatorChars().powerlineThinLeft, NERD_SEPARATORS.powerlineThinLeft);
      assert.equal(getThinkingText("medium"), THINKING_TEXT_NERD.medium);

      process.env.POWERLINE_NERD_FONTS = "0";
      assert.equal(hasNerdFonts(), false, "env POWERLINE_NERD_FONTS=0 overrides config true");
      assert.equal(getSeparatorChars().powerlineThinLeft, ASCII_SEPARATORS.powerlineThinLeft);

      delete process.env.POWERLINE_NERD_FONTS;
      process.env.TERM_PROGRAM = "WezTerm";
      setConfiguredNerdFonts(false);
      assert.equal(hasNerdFonts(), false, "config false overrides terminal heuristic");
      assert.equal(getIcons().folder, ASCII_ICONS.folder);
      assert.equal(getThinkingText("medium"), THINKING_TEXT_UNICODE.medium);

      process.env.POWERLINE_NERD_FONTS = "1";
      assert.equal(hasNerdFonts(), true, "env POWERLINE_NERD_FONTS=1 overrides config false");

      delete process.env.POWERLINE_NERD_FONTS;
      setConfiguredNerdFonts("auto");
      assert.equal(hasNerdFonts(), true, "auto mode restores terminal heuristic");
    },
  );
});

test("parsePowerlineConfig normalizes powerline.nerdFonts", () => {
  assert.equal(parsePowerlineConfig(undefined, PRESET_NAMES).nerdFonts, "auto");
  assert.equal(parsePowerlineConfig("default", PRESET_NAMES).nerdFonts, "auto");
  assert.equal(parsePowerlineConfig({ nerdFonts: true }, PRESET_NAMES).nerdFonts, true);
  assert.equal(parsePowerlineConfig({ nerdFonts: false }, PRESET_NAMES).nerdFonts, false);
  assert.equal(parsePowerlineConfig({ nerdFonts: "auto" }, PRESET_NAMES).nerdFonts, "auto");
  assert.equal(parsePowerlineConfig({ nerdFonts: "invalid" }, PRESET_NAMES).nerdFonts, "auto");
});

test("powerlineFooter applies powerline.nerdFonts from settings on startup and session_start", () => {
  const root = mkdtempSync(join(tmpdir(), "powerline-nerdfonts-"));
  const agentDir = join(root, "agent");
  const projectDir = join(root, "project");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(join(projectDir, ".pi"), { recursive: true });
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ powerline: { nerdFonts: true } }));

  const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
  try {
    withEnv(
      {
        PI_CODING_AGENT_DIR: agentDir,
        TERM: "tmux-256color",
        TERM_PROGRAM: "tmux",
        POWERLINE_NERD_FONTS: undefined,
        GHOSTTY_RESOURCES_DIR: undefined,
      },
      () => {
        (powerlineFooter as unknown as (api: object) => void)({
          on: (name: string, handler: (event: unknown, ctx: unknown) => void) => handlers.set(name, handler),
          registerCommand() {},
        });

        assert.equal(hasNerdFonts(), true, "startup should apply powerline.nerdFonts=true");
        assert.equal(getSeparatorChars().powerlineThinLeft, NERD_SEPARATORS.powerlineThinLeft);

        writeFileSync(join(projectDir, ".pi", "settings.json"), JSON.stringify({ powerline: { nerdFonts: false } }));
        handlers.get("session_start")?.(
          { reason: "reload" },
          {
            cwd: projectDir,
            hasUI: false,
            thinkingLevel: "off",
            modelRegistry: {},
            sessionManager: { getBranch: () => [], getSessionId: () => "test", getCwd: () => projectDir },
          },
        );
        assert.equal(hasNerdFonts(), false, "session_start should update powerline.nerdFonts from merged settings");
      },
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
