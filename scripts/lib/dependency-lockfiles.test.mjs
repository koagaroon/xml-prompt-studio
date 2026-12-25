import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { renderBoundedOutput } from "../check-dependency-currency.mjs";
import { MonitorError, reportExitCode } from "./dependency-currency.mjs";
import {
  checkAllAdvisories,
  checkRegistry,
  inspectCrateVersions,
  lockedPackages,
  nodeCurrency,
  parseCrateIndex,
  sparsePath,
} from "./dependency-lockfiles.mjs";

const manifest = { engines: { node: "^24.23.0" } };
const node = { version: "v24.24.0", security: true, lts: "Krypton", files: ["win-x64-zip"] };
const crate = {
  ecosystem: /** @type {const} */ ("crates.io"),
  name: "foo",
  version: "1.2.3+build",
};
const wire =
  '{"name":"foo","vers":"1.2.3+build","yanked":true}\n{"name":"foo","vers":"1.2.4","yanked":false}\n';
const npm = {
  ecosystem: /** @type {const} */ ("npm"),
  name: "@example/demo",
  version: "1.2.0-beta.1",
};

describe("Dependency Watch full inventory", () => {
  it("compares both the declared Node minimum and the running version, including an intervening security release", () => {
    const index = [
      { ...node, version: "v26.0.0" },
      { ...node, version: "v24.26.0", files: [] },
      { ...node, version: "v24.25.0", security: false },
      node,
    ];
    const row = nodeCurrency(manifest, "24.25.0", index);
    assert.equal(row.status, "actionable");
    assert.equal(row.latest, "24.25.0");
    assert.match(row.reason, /Security release 24\.24\.0/u);
    const current = { engines: { node: "^24.25.0" } };
    assert.equal(nodeCurrency(current, "24.25.0", index).status, "current");
    assert.equal(nodeCurrency(current, "24.23.0", index).status, "actionable");
    assert.throws(() => nodeCurrency(manifest, "24.23.0", []));
    assert.throws(() => nodeCurrency(manifest, "24.23.0", [{ ...node, security: null }]));
  });

  it("deduplicates aliases, retains prerelease and build suffixes and reports matches without changing release policy", async () => {
    const pkg = {
      name: npm.name,
      version: npm.version,
      resolved: "https://registry.npmjs.org/example.tgz",
      dev: true,
    };
    const lock = {
      packages: {
        "": {},
        "node_modules/alias": pkg,
        "node_modules/nested/node_modules/@example/demo": pkg,
      },
    };
    const cargo =
      '[[package]]\nname = "xml-prompt-studio"\nversion = "0.1.0"\n[[package]]\nname = "foo"\nversion = "1.2.3+build"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n';
    const packages = lockedPackages(lock, cargo);
    assert.equal(packages.length, 2);
    const rows = await checkAllAdvisories(packages, async ({ queries }) => {
      assert.deepEqual(
        queries.map((q) => q.version),
        [npm.version, crate.version]
      );
      return { results: [{}, { vulns: [{ id: "RUSTSEC-2026-0001" }] }] };
    });
    assert.match(rows[0].reason, /foo@1\.2\.3\+build RUSTSEC-2026-0001/u);
    assert.equal(rows[0].status, "hold");
    assert.equal(reportExitCode(rows), 0);
    assert.throws(() => lockedPackages(lock, cargo.replace("registry+", "git+")));
    assert.throws(() =>
      lockedPackages({ packages: { "": {}, "node_modules/a": { ...pkg, name: "../foo" } } }, cargo)
    );
    await assert.rejects(checkAllAdvisories(packages, async () => ({ results: [{}] })));
  });

  it("checks withdrawals for direct and indirect versions and skips yanked update targets", async () => {
    assert.deepEqual(["a", "AB", "Foo", "serde_core"].map(sparsePath), [
      "1/a",
      "2/ab",
      "3/f/foo",
      "se/rd/serde_core",
    ]);
    const versions = parseCrateIndex(wire + '{"name":"foo","vers":"2.0.0","yanked":true}\n');
    const hit = inspectCrateVersions([crate], versions);
    assert.equal(hit.latest?.raw, "1.2.4");
    assert.deepEqual(hit.withdrawn, ["foo@1.2.3+build"]);
    const rows = await checkRegistry(
      [crate, { ...crate, version: "1.2.4" }],
      [{ registryName: crate.name, locked: crate.version }],
      async () => versions
    );
    assert.equal(rows[0].locked, "1 compared");
    assert.equal(rows[0].status, "current");
    assert.equal(rows[1].status, "actionable");
    assert.equal(reportExitCode(rows), 0);
    assert.throws(() => inspectCrateVersions([crate], []));
    assert.throws(() => inspectCrateVersions([crate], [{ ...crate, yanked: null }]));
    assert.throws(() => parseCrateIndex("{"));
  });

  it("identifies the failed package without exposing raw connection details or returning partial results", async () => {
    const packages = [crate, { ...crate, name: "web-sys" }];
    for (const { error, message } of [
      {
        error: new MonitorError("Response body timed out."),
        message: "Registry check for web-sys failed. Response body timed out.",
      },
      {
        error: new Error("private URL"),
        message: "Registry check for web-sys failed. Metadata lookup failed.",
      },
    ]) {
      await assert.rejects(
        () =>
          checkRegistry(packages, [], async (name) => {
            if (name === "web-sys") throw error;
            return parseCrateIndex(wire);
          }),
        { message }
      );
    }
  });

  it("queries each indirect npm name once and excludes prereleases and direct versions from upgrade counts", async () => {
    let calls = 0;
    const packages = [npm, { ...npm, version: "1.1.0" }, { ...npm, version: "2.0.0" }];
    const rows = await checkRegistry(
      packages,
      [{ registryName: npm.name, locked: "2.0.0" }],
      async () => {
        calls++;
        return { latest: "3.0.0" };
      }
    );
    assert.equal(calls, 1);
    assert.equal(rows[0].locked, "1 compared");
    assert.equal(rows[0].latest, "1 newer");
    assert.equal(rows[0].status, "hold");
    assert.equal(
      (await checkRegistry(packages, [], async () => ({ latest: npm.version })))[0].locked,
      "0 compared"
    );
    await assert.rejects(checkRegistry(packages, [], async () => ({ latest: null })));
    assert.equal(renderBoundedOutput([], "x".repeat(256 * 1024)).failed, true);
  });
});
