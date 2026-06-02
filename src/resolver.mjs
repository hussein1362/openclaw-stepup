// Resolver: figure out the ordered list of stable hops between current and target.
// This is the validated core (prototype, 2026-05-31). Ports /tmp/stepup-pathprobe.mjs.
//
// Load-bearing assumption (validated): npm publishes a clean enumerable list of
// stable openclaw releases; the hop path is current → [every stable ≤ target].

import { run, runJson, isStable, cmpVersion } from "./util.mjs";

// Fetch every published openclaw version from npm, return only stable ones, sorted asc.
export async function fetchStableVersions(pkg = "openclaw") {
  const r = await runJson("npm", ["view", pkg, "versions", "--json"]);
  if (!r.ok || !Array.isArray(r.json)) {
    throw new Error(
      `Could not fetch versions for "${pkg}" from npm (exit ${r.code}). ` +
        `Is npm reachable? stderr: ${r.stderr?.trim() || "(none)"}`,
    );
  }
  const stable = r.json.filter(isStable).sort(cmpVersion);
  if (stable.length === 0) {
    throw new Error(`No stable versions matched for "${pkg}". Got ${r.json.length} total.`);
  }
  return stable;
}

// Read the currently-installed gateway version from the openclaw binary.
// `openclaw -V` prints e.g. "OpenClaw 2026.5.28 (e932160)".
export async function currentVersion() {
  const r = await run("openclaw", ["-V"]);
  const m = r.stdout.match(/(\d{4}\.\d{1,2}\.\d{1,2})/);
  if (!m) {
    throw new Error(`Could not parse installed version from: ${r.stdout.trim() || r.stderr.trim()}`);
  }
  return m[1];
}

// Resolve the latest stable from the list (target = "latest").
export function latestStable(stable) {
  return stable[stable.length - 1];
}

// Compute the ordered hop path: every stable strictly above `from` and ≤ `to`.
// Returns { from, to, hops, hopCount, alreadyAtTarget, fromKnown, error }.
export function resolvePath(stable, from, to) {
  const fromKnown = stable.includes(from);

  if (cmpVersion(from, to) === 0) {
    return { from, to, hops: [], hopCount: 0, alreadyAtTarget: true, fromKnown };
  }
  if (cmpVersion(from, to) > 0) {
    return {
      from,
      to,
      hops: [],
      hopCount: 0,
      alreadyAtTarget: false,
      fromKnown,
      error: `Current version ${from} is NEWER than target ${to}. Downgrades are not supported.`,
    };
  }
  if (!stable.includes(to)) {
    return {
      from,
      to,
      hops: [],
      hopCount: 0,
      alreadyAtTarget: false,
      fromKnown,
      error: `Target ${to} is not a published stable version.`,
    };
  }

  const hops = stable.filter((v) => cmpVersion(v, from) > 0 && cmpVersion(v, to) <= 0);
  return { from, to, hops, hopCount: hops.length, alreadyAtTarget: false, fromKnown };
}

// Convenience: full resolve from live system + npm.
export async function resolveLive({ to } = {}) {
  const stable = await fetchStableVersions();
  const from = await currentVersion();
  const target = !to || to === "latest" ? latestStable(stable) : to;
  return { stable, ...resolvePath(stable, from, target) };
}
