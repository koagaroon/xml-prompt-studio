import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, it } from "vitest";
import { findRolldownLock } from "./dependency-currency.mjs";
import { buildFrontendNotices, collectNpmNotices } from "./frontend-notices.mjs";
import { loadNativeInventory } from "./native-notices.mjs";

/** @type {import("./frontend-notices.mjs").NpmLockfile} */
const lockfile = {
  lockfileVersion: 3,
  packages: {
    "": { dependencies: { react: "^19.2.8" } },
    "node_modules/react": { version: "19.2.8", license: "MIT" },
    "node_modules/scheduler": { version: "0.27.0", license: "MIT" },
    "node_modules/vite": {
      version: "8.2.2",
      license: "MIT",
      dev: true,
      dependencies: { rolldown: "~1.2.4" },
    },
    "node_modules/rolldown": { version: "1.1.0", license: "MIT", dev: true },
    "node_modules/vite/node_modules/rolldown": { version: "1.2.4", license: "MIT", dev: true },
    "node_modules/vitest": { version: "5.0.0", license: "MIT", dev: true },
  },
};
/**
 * @param {string} location
 * @returns {import("./frontend-notices.mjs").PackageNotices}
 */
function readPackage(location) {
  const entry = lockfile.packages[location];
  const name = location.split("node_modules/").at(-1);
  const files = [{ name: "LICENSE", text: "Copyright: fixture\nPermission: fixture\n" }];
  if (name === "rolldown") files.push({ name: "THIRD-PARTY-LICENSE", text: "upstream licenses" });
  return {
    metadata: { name, ...entry },
    files,
  };
}

describe("frontend runtime notice inventory", () => {
  it("includes runtime packages, supports npm aliases, and excludes devOptional or non-Windows optional entries", () => {
    const extended = structuredClone(lockfile);
    extended.packages["node_modules/aliased-runtime"] = {
      name: "@scope/real-runtime",
      version: "1.0.0",
      license: "MIT",
    };
    extended.packages["node_modules/dev-opt"] = {
      version: "1.0.0",
      license: "MIT",
      devOptional: true,
    };
    extended.packages["node_modules/mac-only"] = {
      version: "1.0.0",
      license: "MIT",
      optional: true,
      os: ["darwin"],
    };
    const entries = collectNpmNotices(extended, (location) => {
      const entry = extended.packages[location];
      const name = entry.name ?? location.split("node_modules/").at(-1);
      const files = [{ name: "LICENSE", text: "Copyright: fixture\nPermission: fixture\n" }];
      if (name === "rolldown")
        files.push({ name: "THIRD-PARTY-LICENSE", text: "upstream licenses" });
      return { metadata: { name, ...entry }, files };
    });
    assert.deepEqual(
      entries.map(({ location, name }) => [location, name]),
      [
        ["node_modules/aliased-runtime", "@scope/real-runtime"],
        ["node_modules/react", "react"],
        ["node_modules/scheduler", "scheduler"],
        ["node_modules/vite", "vite"],
        ["node_modules/vite/node_modules/rolldown", "rolldown"],
      ]
    );
  });

  it("refuses a missing production lock entry instead of shipping a partial inventory", () => {
    const broken = structuredClone(lockfile);
    delete broken.packages["node_modules/react"];
    assert.throws(() => collectNpmNotices(broken, readPackage), /missing from the lock/u);
  });

  it("refuses stale installed versions and mismatched license metadata", () => {
    for (const replacement of [{ version: "19.2.7" }, { license: "unknown" }]) {
      assert.throws(
        () =>
          collectNpmNotices(lockfile, (location) => {
            const entry = readPackage(location);
            Object.assign(entry.metadata, replacement);
            return entry;
          }),
        /differs from the lock|license metadata/u
      );
    }
  });

  it("requires a license file and refuses empty notice files", () => {
    for (const files of [[], [{ name: "NOTICE", text: "MIT" }], [{ name: "LICENSE", text: "" }]]) {
      assert.throws(
        () => collectNpmNotices(lockfile, (location) => ({ ...readPackage(location), files })),
        /No full runtime license text|Empty runtime notice/u
      );
    }
  });

  it("preserves additional NOTICE files along with the license", () => {
    const files = [
      { name: "LICENSE", text: "full original license" },
      { name: "NOTICE", text: "additional copyright attribution" },
    ];
    assert.deepEqual(
      collectNpmNotices(lockfile, (location) =>
        location === "node_modules/react"
          ? { ...readPackage(location), files }
          : readPackage(location)
      )[0].files,
      files
    );
  });

  it("requires Rolldown's own license and the third-party licenses it references", () => {
    for (const omitted of ["LICENSE", "THIRD-PARTY-LICENSE"]) {
      assert.throws(
        () =>
          collectNpmNotices(lockfile, (location) => {
            const entry = readPackage(location);
            if (entry.metadata.name === "rolldown") {
              entry.files = entry.files.filter((file) => file.name !== omitted);
            }
            return entry;
          }),
        omitted === "LICENSE" ? /No full runtime license text/u : /THIRD-PARTY-LICENSE/u
      );
    }
  });

  it("deterministically retains the current full runtime and asset license texts", () => {
    const root = fileURLToPath(new URL("../../", import.meta.url));
    const currentLock = JSON.parse(
      readFileSync(new URL("../../package-lock.json", import.meta.url), "utf8")
    );
    const rolldownLocation = findRolldownLock(currentLock).location;
    const output = buildFrontendNotices(root);
    assert.equal(output, buildFrontendNotices(root));
    assert.ok(output.startsWith("\uFEFFXML Prompt Studio — Third-party notices\n\n"));
    const tauriApiNotice = output
      .split("\n\n" + "=".repeat(72) + "\n\n")
      .find((section) => section.startsWith("@tauri-apps/api "));
    assert.ok(tauriApiNotice, "Missing Tauri API notice section");
    for (const file of [
      "LICENSE",
      "node_modules/react/LICENSE",
      "node_modules/react-dom/LICENSE",
      "node_modules/scheduler/LICENSE",
      "node_modules/@tauri-apps/api/LICENSE-MIT",
      "node_modules/@tauri-apps/api/LICENSE-APACHE-2.0",
      "node_modules/vite/LICENSE.md",
      `${rolldownLocation}/LICENSE`,
      `${rolldownLocation}/THIRD-PARTY-LICENSE`,
      "public/fonts/Inter-LICENSE.txt",
      "public/fonts/JetBrainsMono-OFL.txt",
      "public/licenses/Feather-MIT.txt",
    ]) {
      const source = readFileSync(new URL(`../../${file}`, import.meta.url), "utf8").replace(
        /\r\n/gu,
        "\n"
      );
      const notice = file.startsWith("node_modules/@tauri-apps/api/") ? tauriApiNotice : output;
      assert.ok(notice.includes(source), `Missing full text: ${file}`);
    }
    assert.ok(output.includes(`Locked location: ${rolldownLocation}\n`));
    for (const name of ["react", "react-dom", "scheduler", "@tauri-apps/api", "vite"]) {
      assert.ok(output.includes(`Locked location: node_modules/${name}\n`));
    }
    const { inventory, texts } = loadNativeInventory(root);
    for (const text of texts.values())
      assert.ok(output.includes(text), "Missing full native notice text");
    assert.ok(output.includes("Copyright (c) 2021 Bill Avery"));
    for (const artifact of inventory.artifacts) {
      assert.ok(output.includes(`${artifact.name} ${artifact.version}`));
    }
    assert.ok(!output.includes(root));
  });
});
