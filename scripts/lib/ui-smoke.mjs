import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

/** @typedef {import("playwright-core").Page} Page */

/** @param {Page} page */
export async function checkEditor(page) {
  const licenses = page.getByRole("button", { name: "Third-party licenses", exact: true });
  await licenses.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog");
  const close = dialog.getByRole("button", { name: "Close", exact: true });
  const text = dialog.getByRole("region", { name: "License texts" });
  await text.waitFor();
  const notices = readFileSync(
    new URL("../../dist/third-party-notices.txt", import.meta.url),
    "utf8"
  );
  assert.ok((await text.textContent()) === notices, "License viewer must contain the full notice.");
  assert.match(await text.innerText(), /MIT License/iu);
  await close.and(page.locator(":focus")).waitFor();
  await page.keyboard.press("Tab");
  await text.and(page.locator(":focus")).waitFor();
  await page.keyboard.press("End");
  await page.waitForFunction(() => {
    const region = globalThis.document.activeElement;
    return (
      region &&
      region.scrollTop > 0 &&
      region.scrollTop + region.clientHeight >= region.scrollHeight - 1
    );
  });
  await page.keyboard.press("Shift+Tab");
  await close.and(page.locator(":focus")).waitFor();
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  await licenses.and(page.locator(":focus")).waitFor();
  console.log("Passed license loading, keyboard containment and focus restoration.");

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
