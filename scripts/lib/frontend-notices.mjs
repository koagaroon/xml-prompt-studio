import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { findRolldownLock } from "./dependency-currency.mjs";
import { loadNativeInventory, renderNativeNotices } from "./native-notices.mjs";

/**
 * @typedef {{ name?: string, version?: string, license?: string, dev?: boolean, devOptional?: boolean, optional?: boolean, os?: string[], dependencies?: Record<string, string> }} NpmLockEntry
 * @typedef {{ lockfileVersion: number, packages: Record<string, NpmLockEntry> }} NpmLockfile
 * @typedef {{ name: string, text: string }} NoticeFile
 * @typedef {{ metadata: Record<string, unknown>, files: NoticeFile[] }} PackageNotices
 */

/** @param {string} text */
const normalizeNewlines = (text) => text.replace(/\r\n/gu, "\n");
const licenseName = /^(?:licen[cs]e|copying)(?:$|[._-])/iu;
const noticeName = /^(?:licen[cs]e|copying|notice)(?:$|[._-])|^THIRD-PARTY-LICENSE$/iu;

/** @param {NpmLockEntry} entry */
function isOptionalNonWindowsPackage(entry) {
  return (
    entry.optional === true &&
    Array.isArray(entry.os) &&
    entry.os.length > 0 &&
    entry.os.every((os) => os === "darwin" || os === "linux")
  );
}

/**
 * @param {NpmLockfile} lockfile
 * @param {(location: string) => PackageNotices} readPackage
 */
export function collectNpmNotices(lockfile, readPackage) {
  if (lockfile.lockfileVersion !== 3 || !lockfile.packages?.[""]?.dependencies) {
    throw new Error("Runtime notices require an npm v3 lockfile with root dependencies.");
  }
  for (const name of Object.keys(lockfile.packages[""].dependencies)) {
    const entry = lockfile.packages[`node_modules/${name}`];
    if (!entry || entry.dev || entry.devOptional)
      throw new Error(`Runtime dependency is missing from the lock: ${name}`);
  }
  const rolldownLocation = findRolldownLock(lockfile).location;
  const locations = Object.keys(lockfile.packages)
    .filter((location) => {
      if (location === "") return false;
      const entry = lockfile.packages[location];
      if (location === "node_modules/vite" || location === rolldownLocation) return true;
      return !entry.dev && !entry.devOptional && !isOptionalNonWindowsPackage(entry);
    })
    .sort();
  return locations.map((location) => {
    if (!/^node_modules\/(?:[A-Za-z0-9@_.-]+\/)*[A-Za-z0-9_.-]+$/u.test(location)) {
      throw new Error(`Unsupported runtime package location: ${location}`);
    }
    const { metadata, files } = readPackage(location);
    const locked = lockfile.packages[location];
    const name =
      typeof locked.name === "string"
        ? locked.name
        : location.slice(location.lastIndexOf("node_modules/") + "node_modules/".length);
    if (metadata.name !== name || metadata.version !== locked.version) {
      throw new Error(`Installed runtime package differs from the lock: ${location}`);
    }
    if (typeof metadata.license !== "string" || metadata.license !== locked.license) {
      throw new Error(`Runtime license metadata is missing or inconsistent: ${name}`);
    }
    if (!files.some(({ name: file }) => licenseName.test(file))) {
      throw new Error(`No full runtime license text found for ${name}; review its license files.`);
    }
    if (
      location === rolldownLocation &&
      !files.some((file) => file.name === "THIRD-PARTY-LICENSE")
    ) {
      throw new Error("Rolldown's THIRD-PARTY-LICENSE is missing from its runtime notices.");
    }
    for (const file of files) {
      if (!file.text.trim()) throw new Error(`Empty runtime notice: ${name}/${file.name}`);
    }
    return { name, version: metadata.version, license: metadata.license, location, files };
  });
}

/** @param {string} root */
export function buildFrontendNotices(root) {
  /** @param {string} relative */
  const readText = (relative) => normalizeNewlines(readFileSync(join(root, relative), "utf8"));
  /** @type {NpmLockfile} */
  const lockfile = JSON.parse(readText("package-lock.json"));
  const packages = collectNpmNotices(lockfile, (location) => ({
    metadata: JSON.parse(readText(`${location}/package.json`)),
    files: readdirSync(join(root, location), { withFileTypes: true })
      .filter((entry) => entry.isFile() && noticeName.test(entry.name))
      .map((entry) => entry.name)
      .sort()
      .map((name) => ({ name, text: readText(`${location}/${name}`) })),
  }));
  const sections = [
    // Mark UTF-8 explicitly for text editors and browser tabs without a charset header.
    "\uFEFFXML Prompt Studio — Third-party notices\n\n" +
      "This inventory covers the locked JavaScript runtime packages, helpers emitted by Vite " +
      "and Rolldown, and the bundled fonts and icon attribution. Some included package " +
      "notices also describe code used only during development.\n" +
      "The reviewed Windows native dependency and Rust standard-library notices follow " +
      "the frontend and asset notices. Native coverage for other targets is unverified.\n",
    `Application license\n\n${readText("LICENSE")}`,
  ];
  for (const entry of packages) {
    sections.push(
      `${entry.name} ${entry.version}\nLicense: ${entry.license}\n` +
        `Source: https://www.npmjs.com/package/${entry.name}/v/${entry.version}\n` +
        `Locked location: ${entry.location}\n\n` +
        entry.files.map((file) => `${file.name}\n\n${file.text}`).join("\n\n")
    );
  }
  for (const [name, source, file] of [
    ["Inter", "https://github.com/rsms/inter", "public/fonts/Inter-LICENSE.txt"],
    [
      "JetBrains Mono",
      "https://github.com/JetBrains/JetBrainsMono",
      "public/fonts/JetBrainsMono-OFL.txt",
    ],
    [
      "Feather icon attribution",
      "https://github.com/feathericons/feather/tree/v4.29.2",
      "public/licenses/Feather-MIT.txt",
    ],
  ]) {
    sections.push(`${name}\nSource: ${source}\n\n${readText(file)}`);
  }
  const { inventory, texts } = loadNativeInventory(root);
  sections.push(renderNativeNotices(inventory, texts));
  return sections.join("\n\n" + "=".repeat(72) + "\n\n") + "\n";
}
