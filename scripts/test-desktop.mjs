import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { mkdtemp, readdir, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";
import { checkEditor } from "./lib/ui-smoke.mjs";

const testClipboard = process.env.XML_TEST_CLIPBOARD === "1";
const testOfflineCopy = process.env.XML_TEST_OFFLINE_COPY === "1";
if (testClipboard || testOfflineCopy) {
  assert.equal(process.env.GITHUB_ACTIONS, "true");
  assert.equal(process.env.RUNNER_ENVIRONMENT, "github-hosted");
}

const target = process.env.CARGO_TARGET_DIR || "src-tauri/target";
const executable = await realpath(resolve(target, "debug", "xml-prompt-studio.exe"));
const temp = await realpath(tmpdir());
async function testPort() {
  if (testClipboard) {
    const port = Number(process.env.XML_TEST_WEBVIEW_PORT);
    assert.ok(
      Number.isInteger(port) && port > 0 && port <= 65535,
      "Missing hosted debug build port."
    );
    return port;
  }
  const listener = createServer();
  listener.listen({ host: "127.0.0.1", port: 0, exclusive: true });
  await once(listener, "listening");
  const address = listener.address();
  assert.ok(address && typeof address === "object");
  listener.close();
  await once(listener, "close");
  return address.port;
}
const port = await testPort();
const endpoint = "http://127.0.0.1:" + port;
const profile = await mkdtemp(join(temp, "xml-prompt-test-"));

/** @param {string} command */
function powershell(command) {
  // The Windows console code page can corrupt Unicode before Node decodes the output.
  const utf8Command = "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); " + command;
  return execFileSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", utf8Command], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 10000,
  });
}

/** @param {import("node:child_process").ChildProcess} child */
async function testEndpoint(child) {
  const deadline = Date.now() + 45000;
  let connected = false;
  while (Date.now() < deadline) {
    assert.equal(child.exitCode, null, "The desktop app exited during startup.");
    const response = await fetch(endpoint + "/json/list", {
      redirect: "error",
      signal: AbortSignal.timeout(1500),
    }).catch(() => null);
    if (response?.ok) {
      connected = true;
      const targets = await response.json();
      if (!Array.isArray(targets)) throw new Error("Unexpected WebView2 target list.");
      if (
        targets.some(
          (t) =>
            t?.type === "page" &&
            typeof t.url === "string" &&
            /^https?:\/\/tauri\.localhost\/$/u.test(t.url)
        )
      ) {
        return endpoint;
      }
    }
    await delay(200);
  }
  throw new Error(
    connected
      ? "No Tauri page appeared on the isolated WebView2 debugging port."
      : "The test WebView2 endpoint did not start."
  );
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
    ...(testClipboard
      ? {}
      : {
          WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:
            "--remote-debugging-address=127.0.0.1 --remote-debugging-port=" + port,
        }),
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
  assert.equal(await page.title(), "XML Prompt Studio");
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
  // The offline page can finish navigation before WebView2 is ready for the first keystroke.
  await page.bringToFront();
  await page.waitForLoadState("networkidle");
  const expected = await checkEditor(page, "desktop");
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
  if (testOfflineCopy) {
    console.log("Opening the bundled text file on the disposable hosted Windows runner.");
    const config = JSON.parse(
      await readFile(new URL("../src-tauri/tauri.conf.json", import.meta.url), "utf8")
    );
    assert.ok(process.env.LOCALAPPDATA);
    assert.equal(typeof config.identifier, "string");
    const cache = join(process.env.LOCALAPPDATA, config.identifier);
    await page.getByRole("button", { name: "Third-party licenses", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("link", { name: "Open offline copy" }).click();
    await dialog.locator('[role="link"][aria-disabled="false"]').first().waitFor();
    assert.equal(
      await dialog.getByRole("alert").count(),
      0,
      "Windows could not open the offline text file."
    );
    const copies = (await readdir(cache)).filter((name) =>
      /^third-party-notices-v.*\.txt$/u.test(name)
    );
    assert.equal(copies.length, 1);
    const copy = await readFile(join(cache, copies[0]));
    assert.ok(
      copy.equals(await readFile("dist/third-party-notices.txt")),
      "Offline text differs from the bundled asset."
    );
    await page.bringToFront();
    await dialog.getByRole("button", { name: "Close" }).click();
    console.log("Passed native offline license opening and byte-for-byte comparison.");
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
