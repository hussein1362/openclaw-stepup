// Plugin-version guard — the part that protects against the one bug an upgrade
// tool must never have: floating an externalized plugin AHEAD of the gateway hop.
//
// Asymmetric risk principle (drives every default here):
//   plugin BEHIND gateway  = recoverable (drift detector catches, gateway boots)
//   plugin AHEAD of gateway = can crash the gateway on boot
//   => when in doubt, NEVER float a plugin above the hop version.
//
// Scope: ONLY externalized npm/ClawHub plugins. NEVER path/local/git plugins
// (operator-pinned dev artifacts — reaching into them is out of bounds).
//
// Real-world facts (verified 2026-06-02 against the live noura profile):
//  - npm-installed plugins live under <profile>/npm/projects/<hash>/node_modules/<name>.
//    `npm ls -g` does NOT see them. Read version from that nested package.json.
//  - origin:"global" in `plugins list --json` covers BOTH npm plugins (path under
//    profile npm/projects/...) AND path-based extensions. Distinguish by source path.
//  - Pin mechanism: `openclaw plugins install <name>@<hop> --pin --force`.
//    (`plugins update [id]` takes no @version and floats — banned by Layer 1.)

import { readFileSync, existsSync } from "node:fs";
import { dirname } from "node:path";
import { run, runJson, cmpVersion, openclawArgs } from "./util.mjs";

// An installed plugin counts as "externalized npm" — and thus in guard scope —
// when its source path runs through an npm node_modules tree under the profile.
// Path/local/git extensions live under <profile>/extensions/... and are skipped.
function classifyPlugin(p) {
  const src = p.source || "";
  const isNpm = /[\\/]node_modules[\\/]@?[^\\/]+/.test(src);
  const isProfileExtension = /[\\/]extensions[\\/]/.test(src);
  return {
    id: p.id,
    name: p.name,
    source: src,
    rootDir: p.rootDir || (src ? dirname(src) : ""),
    enabled: p.enabled,
    status: p.status,
    inScope: isNpm && !isProfileExtension,
  };
}

// Read the resolved installed version from the plugin's own package.json.
function readInstalledVersion(plugin) {
  // Walk up from rootDir/source to find the nearest package.json with a name.
  const candidates = [];
  if (plugin.rootDir) candidates.push(`${plugin.rootDir}/package.json`);
  if (plugin.source) {
    // .../@openclaw/whatsapp/dist/index.js -> climb to package root
    let dir = dirname(plugin.source);
    for (let i = 0; i < 5; i++) {
      candidates.push(`${dir}/package.json`);
      dir = dirname(dir);
    }
  }
  for (const f of candidates) {
    if (!existsSync(f)) continue;
    try {
      const pkg = JSON.parse(readFileSync(f, "utf8"));
      if (pkg.name && pkg.version) return { npmName: pkg.name, version: pkg.version, pkgPath: f };
    } catch {
      /* keep looking */
    }
  }
  return { npmName: null, version: null, pkgPath: null };
}

// Enumerate in-scope externalized plugins with their resolved versions.
export async function inventory({ profile = null } = {}) {
  const r = await runJson("openclaw", openclawArgs(profile, ["plugins", "list", "--json"]));
  if (!r.ok || !Array.isArray(r.json?.plugins)) {
    throw new Error(`Could not read plugin list (exit ${r.code}).`);
  }
  const out = [];
  for (const raw of r.json.plugins) {
    const c = classifyPlugin(raw);
    if (!c.inScope) continue;
    const { npmName, version, pkgPath } = readInstalledVersion(c);
    out.push({ ...c, npmName, version, pkgPath });
  }
  return out;
}

// For a given npm plugin + target hop, decide the version to install.
// Returns { npmName, target, action, reason }.
//   action: "pin" (install exact hop), "pin-behind" (highest published ≤ hop),
//           "halt" (cannot resolve safely — never float up).
export async function resolvePluginTarget(npmName, hopVersion) {
  const r = await runJson("npm", ["view", npmName, "versions", "--json"]);
  if (!r.ok) {
    return {
      npmName,
      target: null,
      action: "halt",
      reason: `Could not resolve "${npmName}" against npm — not a clean npm package. Surface, do not skip.`,
    };
  }
  const versions = (Array.isArray(r.json) ? r.json : [r.json])
    .filter((v) => /^\d{4}\.\d{1,2}\.\d{1,2}$/.test(v))
    .sort(cmpVersion);

  if (versions.includes(hopVersion)) {
    return { npmName, target: hopVersion, action: "pin", reason: `exact match for hop ${hopVersion}` };
  }
  // No exact hop version published. Prefer highest published <= hop. NEVER float up.
  const behindOrEqual = versions.filter((v) => cmpVersion(v, hopVersion) <= 0);
  if (behindOrEqual.length) {
    const best = behindOrEqual[behindOrEqual.length - 1];
    return {
      npmName,
      target: best,
      action: "pin-behind",
      reason: `no exact ${hopVersion}; using highest ≤ hop (${best}). Behind-or-equal is safe.`,
    };
  }
  return {
    npmName,
    target: null,
    action: "halt",
    reason: `no published version of "${npmName}" is ≤ hop ${hopVersion}. Refusing to float ABOVE the gateway.`,
  };
}

// Layer 1 install — pinned, exact, never floating.
export async function installPinned(npmName, version, { dryRun = false, profile = null } = {}) {
  const spec = `${npmName}@${version}`;
  if (dryRun) return { spec, dryRun: true, code: 0 };
  const r = await run("openclaw", openclawArgs(profile, ["plugins", "install", spec, "--pin", "--force"]));
  return { spec, dryRun: false, code: r.code, stderr: r.stderr };
}

// Layer 2 — pre-flight assertion AFTER plugin updates, BEFORE restart.
// Re-read installed versions; if ANY in-scope plugin resolved AHEAD of hop, fail.
// Returns { ok, ahead:[], behind:[], unresolved:[], details:[] }.
export async function assertNotAhead(hopVersion, { profile = null } = {}) {
  const inv = await inventory({ profile });
  const ahead = [];
  const behind = [];
  const unresolved = [];
  for (const p of inv) {
    if (!p.version) {
      unresolved.push(p.id);
      continue;
    }
    const c = cmpVersion(p.version, hopVersion);
    if (c > 0) ahead.push({ id: p.id, version: p.version });
    else if (c < 0) behind.push({ id: p.id, version: p.version });
  }
  return {
    ok: ahead.length === 0 && unresolved.length === 0,
    ahead,
    behind,
    unresolved,
    details: inv.map((p) => ({ id: p.id, npmName: p.npmName, version: p.version })),
  };
}

// Layer 3 helper — used by the health gate. A plugin ahead of OR behind the
// gateway is drift; ahead is never green. Returns the same shape as assertNotAhead
// but the gate treats ANY non-empty ahead/behind/unresolved as not-green.
export async function driftAgainst(gatewayVersion, { profile = null } = {}) {
  const d = await assertNotAhead(gatewayVersion, { profile });
  return {
    ...d,
    ok: d.ahead.length === 0 && d.behind.length === 0 && d.unresolved.length === 0,
  };
}
