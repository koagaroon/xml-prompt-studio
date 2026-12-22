import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";
import { checkEditor } from "./lib/ui-smoke.mjs";

const testClipboard = process.env.XML_TEST_CLIPBOARD === "1";
if (testClipboard) {
  assert.equal(process.env.GITHUB_ACTIONS, "true");
  assert.equal(process.env.RUNNER_ENVIRONMENT, "github-hosted");
}

const target = process.env.CARGO_TARGET_DIR || "src-tauri/target";
const executable = await realpath(resolve(target, "debug", "xml-prompt-studio.exe"));
const temp = await realpath(tmpdir());
const profile = await mkdtemp(join(temp, "xml-prompt-test-"));

/** @param {string} command */
function powershell(command) {
  return execFileSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", command], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 10000,
  });
}

/** @param {import("node:child_process").ChildProcess} child */
async function testEndpoint(child) {
  // Port zero makes WebView2 pick a free port and record the exact socket in this fresh profile.
  const portFile = join(profile, "EBWebView", "DevToolsActivePort");
  for (let attempt = 0; attempt < 300; attempt++) {
    assert.equal(child.exitCode, null, "The desktop app exited during startup.");
    const contents = await readFile(portFile, "utf8").catch((error) => {
      if (error.code !== "ENOENT") throw error;
      return "";
    });
    const [port, path] = contents.trim().split(/\r?\n/u);
    if (/^\d{1,5}$/u.test(port) && /^\/devtools\/browser\/[a-f0-9-]+$/iu.test(path)) {
      return "ws://127.0.0.1:" + port + path;
    }
    await delay(100);
  }
  throw new Error("WebView2 did not publish the test profile's DevTools endpoint.");
}

console.log(
  "Opening the Windows debug build with an isolated WebView2 profile and a temporary loopback test port."
);
const child = spawn(executable, [], {
  windowsHide: true,
  stdio: ["ignore", "ignore", "inherit"],
  env: {
    ...process.env,
    WEBVIEW2_USER_DATA_FOLDER: profile,
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:
      "--remote-debugging-address=127.0.0.1 --remote-debugging-port=0",
  },
});
const exited = new Promise((resolveExit) => {
  child.once("exit", resolveExit);
  child.once("error", resolveExit);
});
let browser;
try {
  assert.ok(child.pid);
  browser = await chromium.connectOverCDP(await testEndpoint(child), {
    noDefaults: true,
    timeout: 15000,
  });
  const context = browser.contexts()[0];
  const page = context.pages()[0] ?? (await context.waitForEvent("page", { timeout: 15000 }));
  page.setDefaultTimeout(15000);
  await page.waitForURL(/^https?:\/\/tauri\.localhost\/$/u);
  const errors = /** @type {Error[]} */ ([]);
  page.on("pageerror", (error) => errors.push(error));
  page.on("console", (message) => {
    if (
      message.type() === "error" &&
      /content security policy|violates.*directive/iu.test(message.text())
    ) {
      errors.push(new Error("WebView2 reported a security policy violation."));
    }
  });
  const response = await page.reload();
  const policy = await response?.headerValue("content-security-policy");
  assert.ok(policy, "Missing packaged content security policy.");
  assert.match(policy, /(?:^|;)\s*script-src\s+'self'/u);
  assert.doesNotMatch(policy, /'unsafe-(?:inline|eval)'/u);
  console.log("Passed the packaged WebView2 security policy check.");
  const expected = await checkEditor(page);
  if (testClipboard) {
    console.log("Writing and checking synthetic text on the disposable hosted Windows clipboard.");
    await page.getByRole("button", { name: "Copy XML", exact: true }).click();
    await page.locator(".bloom-overlay").waitFor({ state: "attached" });
    const copied = powershell("[Console]::Write((Get-Clipboard -Raw))");
    assert.ok(
      copied.replace(/\r\n/gu, "\n") === expected,
      "Clipboard contents differ from the displayed XML."
    );
    console.log("Passed the native clipboard round trip.");
  } else {
    console.log(
      "Local clipboard preserved. Real copy runs only on a disposable GitHub-hosted runner."
    );
  }
  const requestClose = () =>
    powershell(
      "if (!(Get-Process -Id " +
        child.pid +
        ").CloseMainWindow()) { throw 'Unable to request window close.' }"
    );
  requestClose();
  const cancel = page.getByRole("button", { name: "Cancel", exact: true });
  await cancel.and(page.locator(":focus")).waitFor();
  await cancel.click();
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  assert.equal(await page.locator('[name="textContent"]').inputValue(), "你好\nA < B & C");
  requestClose();
  await cancel.and(page.locator(":focus")).waitFor();
  assert.deepEqual(errors, []);
  await page.getByRole("button", { name: "Close", exact: true }).click();
  assert.equal(await Promise.race([exited, delay(10000, "timeout", { ref: false })]), 0);
  console.log("Passed native close cancellation and confirmed exit.");
} finally {
  if (child.exitCode === null && child.pid) child.kill();
  await browser?.close().catch(() => {});
  await exited;
  assert.equal(dirname(profile), temp);
  assert.ok(basename(profile).startsWith("xml-prompt-test-"));
  await rm(profile, { recursive: true, maxRetries: 12, retryDelay: 150 });
}
