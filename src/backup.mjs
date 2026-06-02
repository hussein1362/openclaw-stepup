// Backup / restore — real restore points, full profile by default.
//
// No auto-rollback (Hussein's standing rule, 2026-05-03). On a failed hop the
// stepper HALTS and prints the EXACT restore command for a human to run. This
// module produces the snapshot and the one obvious restore command string.
//
// Mechanism: tar of the whole profile dir into <backup-dir>/<ts>/profile.tgz.
// Restore = stop gateway, extract tar over the profile dir, start gateway. We
// print that command; we never run it automatically.

import { mkdirSync, existsSync, statSync } from "node:fs";
import { resolve, basename, dirname, join } from "node:path";
import { run, log } from "./util.mjs";

function ts() {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

// Create a full-profile snapshot. scope: "full" | "config".
// Returns { ok, scope, archive, stamp, sizeBytes, restoreCommand }.
export async function backup(profilePath, { scope = "full", backupDir = null, dryRun = false } = {}) {
  const profile = resolve(profilePath);
  if (!existsSync(profile)) {
    return { ok: false, error: `profile path does not exist: ${profile}` };
  }
  const stamp = ts();
  const baseDir = backupDir ? resolve(backupDir) : join(profile, ".stepup-backups");
  const destDir = join(baseDir, stamp);
  const archive = join(destDir, scope === "config" ? "config.tgz" : "profile.tgz");

  const restoreCommand = buildRestoreCommand(profile, archive, scope);

  if (dryRun) {
    return { ok: true, dryRun: true, scope, archive, stamp, sizeBytes: null, restoreCommand };
  }

  mkdirSync(destDir, { recursive: true });

  // tar from the profile's PARENT so the archive contains the profile dir itself.
  const parent = dirname(profile);
  const name = basename(profile);

  let args;
  if (scope === "config") {
    // config-only: just openclaw.json (fast). Tar relative to profile dir.
    args = ["-czf", archive, "-C", profile, "openclaw.json"];
  } else {
    // full profile, but skip our own backup dir to avoid recursive nesting.
    args = [
      "-czf",
      archive,
      "-C",
      parent,
      "--exclude",
      join(name, ".stepup-backups"),
      name,
    ];
  }

  const r = await run("tar", args);
  if (r.code !== 0) {
    return { ok: false, error: `tar failed (exit ${r.code}): ${r.stderr.trim()}`, archive };
  }
  let sizeBytes = null;
  try {
    sizeBytes = statSync(archive).size;
  } catch {
    /* ignore */
  }
  return { ok: true, scope, archive, stamp, sizeBytes, restoreCommand };
}

// The one obvious restore command we print on halt. Human runs it; we never do.
export function buildRestoreCommand(profile, archive, scope) {
  if (scope === "config") {
    return [
      `# Restore openclaw.json from this snapshot, then restart:`,
      `tar -xzf "${archive}" -C "${profile}" && openclaw gateway restart`,
    ].join("\n");
  }
  const parent = dirname(profile);
  return [
    `# Full-profile restore. Stops gateway, restores the snapshot, restarts:`,
    `openclaw gateway stop ; tar -xzf "${archive}" -C "${parent}" && openclaw gateway start`,
  ].join("\n");
}

export function humanSize(bytes) {
  if (bytes == null) return "unknown";
  const u = ["B", "KB", "MB", "GB"];
  let n = bytes,
    i = 0;
  while (n >= 1024 && i < u.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n.toFixed(1)} ${u[i]}`;
}
