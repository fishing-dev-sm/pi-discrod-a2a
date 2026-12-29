// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE

import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { DiscordSessionMode } from "./config.js";

export type SlimFooterTheme = "badges" | "mixed";

export interface SlimFooterSaturation {
  badgeSat: number;
  badgeLum: number;
  foreSat: number;
}

export interface SlimFooterAppearance {
  theme: SlimFooterTheme;
  saturation: SlimFooterSaturation;
}

export const DEFAULT_SLIM_FOOTER_APPEARANCE: SlimFooterAppearance = {
  theme: "badges",
  saturation: { badgeSat: 0.3, badgeLum: 0.72, foreSat: 0.4 },
};

const DEFAULT_SLIM_FOOTER_CONFIG_PATH = join(homedir(), ".pi", "agent", "slim-footer.json");

let cachedPath: string | undefined;
let cachedMtimeMs = -1;
let cachedAppearance: SlimFooterAppearance = DEFAULT_SLIM_FOOTER_APPEARANCE;

/**
 * Read ~/.pi/agent/slim-footer.json with lightweight mtime caching so pi-discord's
 * badge automatically tracks `/slim-footer` theme (badges/mixed) and saturation changes.
 */
export function loadSlimFooterAppearance(configPath = DEFAULT_SLIM_FOOTER_CONFIG_PATH): SlimFooterAppearance {
  try {
    const st = statSync(configPath);
    if (cachedPath === configPath && cachedMtimeMs === st.mtimeMs) {
      return cachedAppearance;
    }
    const raw = JSON.parse(readFileSync(configPath, "utf8")) as {
      theme?: unknown;
      saturation?: Partial<SlimFooterSaturation>;
    };
    const appearance: SlimFooterAppearance = {
      theme: raw.theme === "mixed" ? "mixed" : "badges",
      saturation: {
        badgeSat:
          typeof raw.saturation?.badgeSat === "number"
            ? raw.saturation.badgeSat
            : DEFAULT_SLIM_FOOTER_APPEARANCE.saturation.badgeSat,
        badgeLum:
          typeof raw.saturation?.badgeLum === "number"
            ? raw.saturation.badgeLum
            : DEFAULT_SLIM_FOOTER_APPEARANCE.saturation.badgeLum,
        foreSat:
          typeof raw.saturation?.foreSat === "number"
            ? raw.saturation.foreSat
            : DEFAULT_SLIM_FOOTER_APPEARANCE.saturation.foreSat,
      },
    };
    cachedPath = configPath;
    cachedMtimeMs = st.mtimeMs;
    cachedAppearance = appearance;
    return appearance;
  } catch {
    return DEFAULT_SLIM_FOOTER_APPEARANCE;
  }
}

function hexToRgb(hex: string): [number, number, number] {
  return [
    Number.parseInt(hex.slice(1, 3), 16),
    Number.parseInt(hex.slice(3, 5), 16),
    Number.parseInt(hex.slice(5, 7), 16),
  ];
}

function rgbToHex(r: number, g: number, b: number): string {
  return (
    "#" +
    [r, g, b]
      .map((v) => Math.round(Math.max(0, Math.min(255, v))).toString(16).padStart(2, "0"))
      .join("")
  );
}

/** WCAG contrast foreground selector — identical to pi-slim-footer `contrastFg`. */
function contrastFg(bgHex: string): string {
  const [r, g, b] = hexToRgb(bgHex);
  const ch = (v: number) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  const lum = 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b);
  return (lum + 0.05) / 0.05 >= 1.05 / (lum + 0.05) ? "#000000" : "#ffffff";
}

/** HSL desaturation helper — identical to pi-slim-footer `mute`. */
function mute(hex: string, sMul: number, lMul: number): string {
  const [r, g, b] = hexToRgb(hex).map((v) => v / 255) as [number, number, number];
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  let h = 0;
  let s = 0;
  const l = (max + min) / 2;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) / 6;
    else if (max === g) h = ((b - r) / d + 2) / 6;
    else h = ((r - g) / d + 4) / 6;
  }
  s *= sMul;
  const l2 = Math.max(0, Math.min(1, l * lMul));
  const hue2rgb = (p: number, q: number, t: number) => {
    let tt = t;
    if (tt < 0) tt += 1;
    if (tt > 1) tt -= 1;
    if (tt < 1 / 6) return p + (q - p) * 6 * tt;
    if (tt < 1 / 2) return q;
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
    return p;
  };
  if (s === 0) return rgbToHex(l2 * 255, l2 * 255, l2 * 255);
  const q = l2 < 0.5 ? l2 * (1 + s) : l2 + s - l2 * s;
  const p = 2 * l2 - q;
  return rgbToHex(
    hue2rgb(p, q, h + 1 / 3) * 255,
    hue2rgb(p, q, h) * 255,
    hue2rgb(p, q, h - 1 / 3) * 255,
  );
}

function ansiStyle(text: string, fgHex: string, bgHex?: string): string {
  const [fr, fg, fb] = hexToRgb(fgHex);
  if (bgHex) {
    const [br, bg, bb] = hexToRgb(bgHex);
    return `\x1b[38;2;${fr};${fg};${fb};48;2;${br};${bg};${bb}m${text}\x1b[0m`;
  }
  return `\x1b[38;2;${fr};${fg};${fb}m${text}\x1b[0m`;
}

export interface DiscordStatusBadgeOptions {
  channelNames: string[];
  unreadCount: number;
  mode?: DiscordSessionMode;
  botCircuitOpen?: boolean;
  theme?: SlimFooterTheme;
  saturation?: SlimFooterSaturation;
  noColor?: boolean;
  configPath?: string;
}

/**
 * Render the pi-discord footer status following the pi-slim-footer visual standard:
 * - TrueColor ANSI passthrough (recognized by pi-slim-footer's `hasOwnAnsi` without gray shell)
 * - HSL-muted Discord Blurple badge + WCAG contrast foreground
 * - Optional amber `AUTO` sub-badge when running in unattended auto mode
 * - Honors both `badges` (all-badge) and `mixed` (colored status badge + dim data) themes
 * - Tiered emotion color for unread count (1-4 amber, 5-14 orange, >=15 red)
 */
export function formatDiscordStatusBadge(options: DiscordStatusBadgeOptions): string {
  const cleanNames = options.channelNames
    .map((n) => n.replace(/[\r\n\t]+/g, " ").trim().replace(/^#/, ""))
    .filter(Boolean);
  const visibleChannels = cleanNames
    .slice(0, 2)
    .map((n) => `#${n}`)
    .join(",");
  const extraCount = cleanNames.length > 2 ? cleanNames.length - 2 : 0;
  const extraTag = extraCount > 0 ? `+${extraCount}` : "";
  const unread = Math.max(0, Math.floor(options.unreadCount));
  const isAuto = options.mode === "auto";
  const circuitOpen = Boolean(options.botCircuitOpen);

  const noColor = options.noColor ?? Boolean(process.env.NO_COLOR);
  if (noColor) {
    const parts = ["DISCORD"];
    if (isAuto) parts.push("AUTO");
    if (visibleChannels) parts.push(`${visibleChannels}${extraTag}`);
    if (circuitOpen) parts.push("⊘");
    if (unread > 0) parts.push(`● ${unread}`);
    return parts.join(" ");
  }

  const appearance =
    options.theme && options.saturation
      ? { theme: options.theme, saturation: options.saturation }
      : loadSlimFooterAppearance(options.configPath);
  const theme = options.theme ?? appearance.theme;
  const sat = options.saturation ?? appearance.saturation;

  const badge = (hex: string) => mute(hex, sat.badgeSat, sat.badgeLum);
  const fore = (hex: string) => mute(hex, sat.foreSat, 1.0);

  // Discord Blurple (#5865f2) + slim-footer amber (#eab308) for AUTO, desaturated with the exact slim-footer curve.
  const discordBg = badge("#5865f2");
  const autoBg = badge("#eab308");
  const slateBg = mute("#334155", 0.5, 1.1);
  const dimFg = mute("#64748b", 0.7, 1.0);
  const redBg = badge("#ef4444");
  const redFg = fore("#ef4444");

  const unreadBaseHex = unread >= 15 ? "#ef4444" : unread >= 5 ? "#f97316" : "#eab308";
  const unreadBg = badge(unreadBaseHex);
  const unreadFg = fore(unreadBaseHex);

  const headBadge =
    ansiStyle(" DISCORD ", contrastFg(discordBg), discordBg) +
    (isAuto ? ansiStyle(" AUTO ", contrastFg(autoBg), autoBg) : "");

  if (theme === "badges") {
    let out = headBadge;
    if (visibleChannels) {
      out += ansiStyle(` ${visibleChannels}${extraTag} `, "#e2e8f0", slateBg);
    }
    if (circuitOpen) {
      out += ansiStyle(" ⊘ ", contrastFg(redBg), redBg);
    }
    if (unread > 0) {
      out += ansiStyle(` ● ${unread} `, contrastFg(unreadBg), unreadBg);
    }
    return out;
  }

  // `mixed` theme: colored status badge + low-stimulation data text (matches pi-slim-footer mixed).
  let out = headBadge;
  if (visibleChannels) {
    out += ` ${ansiStyle(visibleChannels, "#cbd5e1")}`;
    if (extraTag) out += ansiStyle(extraTag, dimFg);
  }
  if (circuitOpen) {
    out += ` ${ansiStyle("⊘", redFg)}`;
  }
  if (unread > 0) {
    out += ` ${ansiStyle(`● ${unread}`, unreadFg)}`;
  }
  return out;
}
