import {
  MonitorError,
  SEMVER_PATTERN,
  compareSemver,
  isRecord,
  mapWithConcurrency,
  minimumNodeVersion,
  parseStableSemver,
} from "./dependency-currency.mjs";
import { collectCargoLockEntries } from "./dependency-release.mjs";
import { queryReleaseAdvisories, validatePackages } from "./dependency-release-audit.mjs";

/** @typedef {import("./dependency-currency.mjs").CurrencyRow} Row */
/** @typedef {import("./dependency-release-audit.mjs").ReleasePackage} Locked */
/** @typedef {(name: string) => Promise<unknown>} Lookup */

/** @param {unknown} packageJson @param {string} running @param {unknown} data @returns {Row} */
export function nodeCurrency(packageJson, running, data) {
  const minimum = minimumNodeVersion(packageJson);
  const actual = parseStableSemver(running);
  if (!actual || !Array.isArray(data)) throw new MonitorError("Missing Node.js release metadata.");
  let latest = null;
  let security = null;
  for (const entry of data) {
    if (!isRecord(entry) || typeof entry.version !== "string" || !entry.version.startsWith("v")) {
      throw new MonitorError("Invalid Node.js release entry.");
    }
    const v = parseStableSemver(entry.version.slice(1));
    if (!v || v.major !== minimum.major || entry.lts === false) continue;
    if (
      typeof entry.lts !== "string" ||
      !entry.lts ||
      typeof entry.security !== "boolean" ||
      !Array.isArray(entry.files)
    ) {
      throw new MonitorError("Incomplete Node.js LTS release entry.");
    }
    if (!entry.files.includes("win-x64-zip")) continue;
    if (!latest || compareSemver(v, latest) > 0) latest = v;
    if (entry.security && (!security || compareSemver(v, security) > 0)) security = v;
  }
  if (!latest || compareSemver(minimum, latest) > 0) {
    throw new MonitorError(
      "No published Windows LTS release satisfies the declared Node.js minimum."
    );
  }
  const behind =
    compareSemver(minimum, latest) < 0 ||
    actual.major !== minimum.major ||
    compareSemver(actual, latest) < 0;
  const securityGap =
    security &&
    (compareSemver(minimum, security) < 0 ||
      (actual.major === minimum.major && compareSemver(actual, security) < 0));
  return {
    ecosystem: "Node.js toolchain",
    dependency: "Node.js LTS (Windows x64)",
    locked: minimum.raw,
    latest: latest.raw,
    status: behind ? "actionable" : "current",
    reason:
      "Declared minimum " +
      minimum.raw +
      ", running " +
      running +
      ". " +
      (securityGap
        ? "Security release " + security?.raw + " is newer than the minimum or running version."
        : behind
          ? "Review the minimum and running version on the supported LTS line."
          : "Current LTS build environment."),
  };
}

/** @param {unknown} npmLock @param {string} cargoLock */
export function lockedPackages(npmLock, cargoLock) {
  if (!isRecord(npmLock) || !isRecord(npmLock.packages) || !isRecord(npmLock.packages[""])) {
    throw new MonitorError("Invalid npm lockfile inventory.");
  }
  /** @type {Map<string, Locked>} */
  const entries = new Map();
  for (const [path, entry] of Object.entries(npmLock.packages)) {
    if (path === "") continue;
    if (
      !path.startsWith("node_modules/") ||
      !isRecord(entry) ||
      typeof entry.version !== "string" ||
      typeof entry.resolved !== "string" ||
      !entry.resolved.startsWith("https://registry.npmjs.org/")
    ) {
      throw new MonitorError("Unknown npm lockfile source or version.");
    }
    const name =
      entry.name ?? path.slice(path.lastIndexOf("node_modules/") + "node_modules/".length);
    if (typeof name !== "string") throw new MonitorError("Invalid npm package name.");
    entries.set(name + "@" + entry.version, { ecosystem: "npm", name, version: entry.version });
  }
  if (entries.size === 0) throw new MonitorError("No locked npm packages.");
  const packages = Array.from(entries.values());
  for (const { name, version, source } of collectCargoLockEntries(cargoLock)) {
    if (source === undefined && name === "xml-prompt-studio") continue;
    if (source !== "registry+https://github.com/rust-lang/crates.io-index") {
      throw new MonitorError("Unknown Cargo lockfile source.");
    }
    packages.push({ ecosystem: "crates.io", name, version });
  }
  if (packages.length === entries.size) throw new MonitorError("No locked crates.");
  // Validate identities before sending names to any external service.
  return validatePackages(packages, true);
}

/** @param {string} name */
export function sparsePath(name) {
  const lower = name.toLowerCase();
  if (lower.length <= 2) return lower.length + "/" + lower;
  if (lower.length === 3) return "3/" + lower[0] + "/" + lower;
  return lower.slice(0, 2) + "/" + lower.slice(2, 4) + "/" + lower;
}

/** Reduce newline-delimited crate metadata before caching it. @param {string} text */
export function parseCrateIndex(text) {
  return text
    .trimEnd()
    .split("\n")
    .map((line) => {
      const value = JSON.parse(line);
      return { name: value?.name, version: value?.vers, yanked: value?.yanked };
    });
}

/** @param {Locked[]} locked @param {unknown} data */
export function inspectCrateVersions(locked, data) {
  if (!Array.isArray(data)) throw new MonitorError("Invalid crate index.");
  const missing = new Set(locked.map((p) => p.version));
  const withdrawn = [];
  let latest = null;
  for (const row of data) {
    if (
      !isRecord(row) ||
      row.name !== locked[0].name ||
      typeof row.version !== "string" ||
      typeof row.yanked !== "boolean"
    ) {
      throw new MonitorError("Invalid sparse registry version.");
    }
    if (missing.delete(row.version) && row.yanked) withdrawn.push(row.name + "@" + row.version);
    const v = parseStableSemver(row.version);
    if (!row.yanked && v && (!latest || compareSemver(v, latest) > 0)) latest = v;
  }
  if (missing.size) throw new MonitorError("Locked version missing from registry.");
  return { latest, withdrawn };
}

/** @param {string[]} values */
function examples(values) {
  if (values.length === 0) return "";
  const prefix = values.length > 6 ? " Examples include " : " ";
  return prefix + values.sort().slice(0, 6).join(", ") + ".";
}

/**
 * @param {Locked[]} packages
 * @param {{registryName:string,locked:string}[]} direct
 * @param {Lookup} lookup
 * @returns {Promise<Row[]>}
 */
export async function checkRegistry(packages, direct, lookup) {
  const rust = packages[0]?.ecosystem === "crates.io";
  const directKeys = new Set(direct.map((p) => p.registryName + "@" + p.locked));
  /** @type {Map<string, Locked[]>} */
  const groups = new Map();
  for (const item of packages) {
    if (!rust && directKeys.has(item.name + "@" + item.version)) continue;
    const group = groups.get(item.name) ?? [];
    group.push(item);
    groups.set(item.name, group);
  }
  const deadline = Date.now() + 240_000;
  let stopped = false;
  const checks = await mapWithConcurrency([...groups.values()], 6, async (group) => {
    if (stopped || Date.now() > deadline) throw new MonitorError("Registry scan incomplete.");
    const name = group[0].name;
    try {
      const metadata = await lookup(name);
      let latest;
      /** @type {string[]} */
      let withdrawn = [];
      if (rust) {
        ({ latest, withdrawn } = inspectCrateVersions(group, metadata));
      } else {
        if (
          !isRecord(metadata) ||
          typeof metadata.latest !== "string" ||
          metadata.latest.length > 128 ||
          !SEMVER_PATTERN.test(metadata.latest)
        ) {
          throw new MonitorError("Invalid npm latest tag.");
        }
        latest = parseStableSemver(metadata.latest);
      }
      const updates = [];
      let compared = 0;
      for (const item of group) {
        const installed = parseStableSemver(item.version);
        const key = item.name + "@" + item.version;
        if (!installed || !latest || directKeys.has(key)) continue;
        compared++;
        if (compareSemver(installed, latest) < 0) updates.push(key + " → " + latest.raw);
      }
      return { withdrawn, updates, compared };
    } catch (error) {
      stopped = true;
      const detail = error instanceof MonitorError ? error.message : "Metadata lookup failed.";
      throw new MonitorError(`Registry check for ${name} failed. ${detail}`);
    }
  });
  const updates = checks.flatMap((c) => c.updates);
  const withdrawn = checks.flatMap((c) => c.withdrawn);
  const compared = checks.reduce((sum, c) => sum + c.compared, 0);
  /** @type {Row[]} */
  const rows = [
    {
      ecosystem: rust ? "Cargo" : "npm",
      dependency: "Indirect stable versions",
      locked: String(compared) + " compared",
      latest: String(updates.length) + " newer",
      status: updates.length ? "hold" : "current",
      reason:
        "Informational. Includes major changes and other platforms. Compatibility requires review." +
        examples(updates),
    },
  ];
  if (rust)
    rows.push({
      ecosystem: "Cargo",
      dependency: "Withdrawn versions",
      locked: String(packages.length) + " checked",
      latest: String(withdrawn.length) + " withdrawn",
      status: withdrawn.length ? "actionable" : "current",
      reason: "Checked exact versions across all targets." + examples(withdrawn),
    });
  return rows;
}

/**
 * @param {Locked[]} packages
 * @param {(batch: import("./dependency-release-audit.mjs").AdvisoryBatch)=>Promise<unknown>} queryBatch
 * @returns {Promise<Row[]>}
 */
export async function checkAllAdvisories(packages, queryBatch) {
  const results = await queryReleaseAdvisories(packages, queryBatch, true);
  const hits = results.flatMap((p) =>
    p.advisories.map((id) => p.name + "@" + p.version + " " + id)
  );
  return [
    {
      ecosystem: "OSV",
      dependency: "Full lockfiles",
      locked: String(results.length) + " checked",
      latest: hits.length === 1 ? "1 match" : String(hits.length) + " matches",
      status: hits.length ? "hold" : "current",
      reason:
        "Informational. Includes build tools and other platforms. Windows and release checks run separately." +
        examples(hits),
    },
  ];
}
