// Shared utilities: child-process exec, calendar-version compare, logging.
// The stepper NEVER imports openclaw internals. It only shells out.

import { execFile } from "node:child_process";
import { basename } from "node:path";

const STABLE_RE = /^\d{4}\.\d{1,2}\.\d{1,2}$/;

export function isStable(v) {
  return STABLE_RE.test(v);
}

// Calendar-version comparator (numeric segment-wise). 2026.5.4 < 2026.5.28.
export function cmpVersion(a, b) {
  const pa = String(a).split(".").map(Number);
  const pb = String(b).split(".").map(Number);
  const n = Math.max(pa.length, pb.length);
  for (let i = 0; i < n; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}

// Promise wrapper around execFile. Resolves { code, stdout, stderr } and never
// throws on non-zero exit — the caller decides what a bad exit means.
export function run(cmd, args = [], opts = {}) {
  return new Promise((resolve) => {
    const child = execFile(
      cmd,
      args,
      { encoding: "utf8", maxBuffer: 32 * 1024 * 1024, ...opts },
      (err, stdout, stderr) => {
        resolve({
          code: err && typeof err.code === "number" ? err.code : err ? 1 : 0,
          stdout: stdout ?? "",
          stderr: stderr ?? "",
          error: err || null,
        });
      },
    );
    if (opts.input) {
      child.stdin.end(opts.input);
    }
  });
}

// Run and parse stdout as JSON. Returns { ok, json, raw, code }.
export async function runJson(cmd, args = [], opts = {}) {
  const r = await run(cmd, args, opts);
  let json = null;
  try {
    json = JSON.parse(r.stdout);
  } catch {
    // leave json null; caller inspects ok
  }
  return { ok: r.code === 0 && json !== null, json, raw: r.stdout, code: r.code, stderr: r.stderr };
}

// The stepup CLI accepts either an OpenClaw profile name ("noura") or a state
// directory path ("~/.openclaw-noura"). OpenClaw's own --profile flag expects
// the profile name, so normalize paths before shelling out.
export function profileName(profile) {
  if (!profile) return null;
  const raw = String(profile).replace(/\/+$/, "");
  if (!raw.includes("/")) return raw;
  const base = basename(raw);
  if (base === ".openclaw" || base === "openclaw") return null;
  if (base.startsWith(".openclaw-")) return base.slice(".openclaw-".length);
  if (base.startsWith("openclaw-")) return base.slice("openclaw-".length);
  return base;
}

export function openclawArgs(profile, args = []) {
  const name = profileName(profile);
  return name ? ["--profile", name, ...args] : args;
}

// --- tiny structured logger (terminal-primary, per spec) ---
const C = {
  reset: "\x1b[0m",
  dim: "\x1b[2m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  cyan: "\x1b[36m",
  bold: "\x1b[1m",
};
const useColor = process.stdout.isTTY;
function paint(s, c) {
  return useColor ? `${c}${s}${C.reset}` : s;
}
export const log = {
  info: (m) => console.log(`${paint("•", C.cyan)} ${m}`),
  step: (m) => console.log(`${paint("▶", C.bold)} ${paint(m, C.bold)}`),
  ok: (m) => console.log(`${paint("✓", C.green)} ${m}`),
  warn: (m) => console.log(`${paint("!", C.yellow)} ${m}`),
  err: (m) => console.error(`${paint("✗", C.red)} ${m}`),
  dim: (m) => console.log(paint(m, C.dim)),
  plain: (m) => console.log(m),
};
