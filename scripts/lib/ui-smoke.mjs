import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

/** @typedef {import("playwright-core").Page} Page */

/**
 * @param {Page} page
 * @param {"desktop" | "browser"} platform
 */
export async function checkEditor(page, platform) {
  const licenses = page.getByRole("button", { name: "Third-party licenses", exact: true });
  await licenses.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog");
  const close = dialog.getByRole("button", { name: "Close", exact: true });
  const github = dialog.getByRole("link", { name: "View on GitHub", exact: true });
  const offline = dialog.getByRole("link", { name: "Open offline copy", exact: true });
  const focused = page.locator(":focus");
  await close.and(focused).waitFor();
  await page.keyboard.press("Tab");
  await github.and(focused).waitFor();
  await page.keyboard.press("Tab");
  await offline.and(focused).waitFor();
  await page.keyboard.press("Tab");
  await close.and(focused).waitFor();
  await page.keyboard.press("Shift+Tab");
  await offline.and(focused).waitFor();
  await page.keyboard.press("Shift+Tab");
  await github.and(focused).waitFor();
  await page.keyboard.press("Shift+Tab");
  await close.and(focused).waitFor();
  assert.equal(await dialog.locator("pre").count(), 0);
  assert.equal(
    await page.evaluate(() =>
      performance
        .getEntriesByType("resource")
        .some((entry) => entry.name.endsWith("/third-party-notices.txt"))
    ),
    false,
    "Opening Licenses must not load the text"
  );
  const notices = new TextDecoder("utf-8", { fatal: true }).decode(
    readFileSync(new URL("../../dist/third-party-notices.txt", import.meta.url))
  );
  assert.match(notices, /MIT License/iu);
  if (platform === "browser") {
    assert.equal(
      await github.getAttribute("href"),
      "https://github.com/koagaroon/xml-prompt-studio/blob/master/THIRD-PARTY-NOTICES.md"
    );
    assert.equal(await offline.getAttribute("href"), "./third-party-notices.txt");
    for (const link of [github, offline]) {
      assert.equal(await link.getAttribute("target"), "_blank");
      assert.equal(await link.getAttribute("rel"), "noopener noreferrer");
    }
    const [tab] = await Promise.all([
      page.context().waitForEvent("page", { timeout: 15000 }),
      offline.click(),
    ]);
    try {
      await tab.waitForLoadState("load");
      assert.equal(tab.url(), new URL("./third-party-notices.txt", page.url()).href);
      assert.equal(await tab.evaluate(() => globalThis.document.characterSet), "UTF-8");
      assert.ok(
        (await tab.locator("body").textContent()) === notices,
        "The new tab must display every character."
      );
    } finally {
      await tab.close();
    }
    await page.bringToFront();
  } else {
    // Only the test reads the full asset in the webview. Avoid launching personal apps.
    assert.equal(await dialog.locator("a[href]").count(), 0);
    const bundled = await page.evaluate(async () => {
      const response = await fetch("./third-party-notices.txt");
      if (!response.ok) throw new Error("Missing offline copy");
      return response.text();
    });
    assert.ok(bundled === notices, "The full offline copy must match the build.");
  }
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  await licenses.and(focused).waitFor();

  console.log(
    "Passed license links, keyboard containment, focus restoration and offline text verification."
  );

  await page.locator('[name="tagName"]').fill("context");
  const input = page.locator('[name="textContent"]');
  await input.fill("A < B & C");
  await input.focus();
  await input.press("Home");
  const client = await page.context().newCDPSession(page);
  try {
    await client.send("Input.imeSetComposition", {
      text: "nihao",
      selectionStart: 5,
      selectionEnd: 5,
    });
    await client.send("Input.insertText", { text: "你好\n" });
  } finally {
    await client.detach();
  }
  assert.equal(await input.inputValue(), "你好\nA < B & C");
  await page
    .locator('.preview-pane[aria-busy="false"] .preview-line')
    .filter({ hasText: "</context>" })
    .waitFor();
  const rendered = await page.locator(".preview-line > span:last-child").allTextContents();
  assert.deepEqual(rendered, ["<context>", "  你好", "  A < B & C", "</context>"]);
  await page.getByRole("button", { name: "New Blank", exact: true }).click();
  await page
    .getByRole("button", { name: "Cancel", exact: true })
    .and(page.locator(":focus"))
    .waitFor();
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  assert.equal(await input.inputValue(), "你好\nA < B & C");
  console.log("Passed composed Chinese text, literal XML preview and safe cancellation.");
  return rendered.join("\n");
}
