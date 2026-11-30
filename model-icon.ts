import { visibleWidth } from "@earendil-works/pi-tui";
import { loadThemeConfig } from "./theme.ts";

export interface ModelIconRule {
  pattern: RegExp;
  icon: string;
}

export function normalizeModelIcons(value: unknown): ModelIconRule[] {
  if (!Array.isArray(value)) return [];
  const rules: ModelIconRule[] = [];
  for (const rule of value) {
    if (typeof rule?.pattern !== "string" || !rule.pattern.trim() || typeof rule.icon !== "string") continue;
    if (/[\u0000-\u001f\u007f-\u009f]/u.test(rule.icon)) continue;
    let icon = rule.icon.trim();
    // Stabilize bare text-default emoji across fonts without changing normal
    // emoji, explicitly styled sequences, or ASCII keycap bases.
    if (/^\p{Emoji}$/u.test(icon) && !/\p{Emoji_Presentation}|[0-9#*]/u.test(icon)) icon += "\ufe0f";
    const cells = visibleWidth(icon);
    if (cells < 1 || cells > 8) continue;
    try {
      rules.push({ pattern: new RegExp(rule.pattern.trim(), "i"), icon });
    } catch {
      // Skip malformed patterns without losing valid rules that follow them.
    }
  }
  return rules;
}

let themeSource: unknown;
let themeRules: ModelIconRule[] = [];

export function resolveModelIcon(modelId: string | undefined, fallback: string, rules?: readonly ModelIconRule[]): string {
  if (!modelId) return fallback;
  if (rules === undefined) {
    const source = loadThemeConfig().modelIcons;
    if (source !== themeSource) {
      themeSource = source;
      themeRules = normalizeModelIcons(source);
    }
    rules = themeRules;
  }
  return rules.find((rule) => rule.pattern.test(modelId))?.icon ?? fallback;
}
