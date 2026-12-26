import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { preview } from "vite";
import { checkEditor } from "./lib/ui-smoke.mjs";

/** @typedef {import("playwright-core").Page} Page */

/**
 * @param {Page} page
 * @param {string} text
 */
async function replaceText(page, text) {
  // Initialize large fixtures in one edit without simulating a keystroke per line.
  await page.locator('[name="textContent"]').evaluate((field, value) => {
    if (!(field instanceof globalThis.HTMLTextAreaElement)) throw new Error("Missing editor.");
    field.setRangeText(value, 0, field.value.length);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  }, text);
  await page.locator('.preview-pane[aria-busy="false"]').waitFor();
}

/** @param {Page} page */
async function checkCopyAndPageChange(page) {
  // The first copy and the second page both have index 1. They must never share a React key.
  const slider = page.getByRole("slider", { name: "Preview page" });
  await replaceText(page, "old line\n".repeat(1040) + "last old line");
  await page.getByRole("button", { name: "Copy XML", exact: true }).click();
  await page.locator(".bloom-overlay").waitFor({ state: "attached" });
  await slider.press("End");
  assert.equal(await slider.inputValue(), "2");
  await slider.press("Home");
  assert.equal(await page.locator(".preview-scroll").count(), 1, "Old page remained visible.");
  await page.getByRole("button", { name: "New Blank" }).click();
  await page.getByRole("button", { name: "Confirm", exact: true }).click();
  await slider.waitFor({ state: "hidden" });
  assert.deepEqual(await page.locator(".preview-line > span:last-child").allTextContents(), [
    "<feedback/>",
  ]);
  console.log("Passed copy, page switching and clearing the old preview.");
}

/** @param {Page} page */
async function checkPreviewNavigation(page) {
  const slider = page.getByRole("slider", { name: "Preview page" });
  const sibling = page.getByRole("button", { name: "Add Sibling", exact: true });
  const content = "sample\n".repeat(2050);
  await replaceText(page, content);
  await slider.waitFor();
  for (const width of [1280, 921, 720]) {
    await page.setViewportSize({ width, height: 520 });
    const visible = await page.locator(".preview-pane").evaluate((pane) => {
      const controls = pane.querySelector(".preview-pages")?.getBoundingClientRect();
      const text = pane.querySelector(".preview-line > span:last-child")?.getBoundingClientRect();
      return (
        controls &&
        text &&
        text.top >= controls.bottom &&
        text.bottom <= pane.getBoundingClientRect().bottom &&
        text.width > pane.clientWidth / 2
      );
    });
    assert.ok(visible, `Page controls must leave the first XML row readable at width ${width}.`);
  }

  await slider.press("End");
  assert.equal(await slider.inputValue(), "3");
  await replaceText(page, "short");
  await slider.waitFor({ state: "hidden" });
  await replaceText(page, content);
  assert.equal(await slider.inputValue(), "1", "A removed page must not reappear after growing.");
  await slider.press("End");
  await page.getByRole("button", { name: "New Blank" }).click();
  await page.getByRole("button", { name: "Confirm", exact: true }).click();
  await slider.waitFor({ state: "hidden" });
  await replaceText(page, content);
  assert.equal(await slider.inputValue(), "1", "New documents must start on the first page.");

  const preset = page.getByRole("button", { name: "question", exact: true });
  for (let i = 0; i < 5; i++) {
    await sibling.click();
    await preset.click();
  }
  await page.locator(".preview-line.is-active").filter({ hasText: "<question_5/>" }).waitFor();
  assert.equal(await slider.inputValue(), "3");
  await page.waitForFunction(() =>
    [".element-row.is-active .element-label", ".preview-line.is-active .preview-indicator"].every(
      (selector) => {
        const row = globalThis.document.querySelector(selector);
        if (!row) return false;
        const box = row.getBoundingClientRect();
        return row.contains(globalThis.document.elementFromPoint(box.left + 1, box.top + 1));
      }
    )
  );
  await slider.press("Home");
  assert.equal(await slider.inputValue(), "1", "Manual paging must override the selection.");
  await page.getByRole("button", { name: "Move Up", exact: true }).click();
  await page.locator(".preview-line.is-active").filter({ hasText: "<question_5/>" }).waitFor();
  assert.equal(await slider.inputValue(), "3", "Moving the selection must reveal it again.");

  await page.setViewportSize({ width: 921, height: 520 });
  for (let depth = 0; depth < 8; depth++) {
    await page.getByRole("button", { name: "Add Child", exact: true }).click();
    await page.getByRole("button", { name: "instruction", exact: true }).click();
  }
  await page.locator('.preview-pane[aria-busy="false"] .preview-line.is-active').waitFor();
  await page.waitForFunction(() => {
    const container = globalThis.document.querySelector(".preview-scroll");
    const row = container?.querySelector(".preview-line.is-active")?.getBoundingClientRect();
    if (!container || !row) return false;
    const top = container.getBoundingClientRect().top;
    return row.top >= top - 1 && row.bottom <= top + container.clientHeight + 1;
  });
  await page.setViewportSize({ width: 1280, height: 720 });
  console.log("Passed paged preview visibility, document reset and selection tracking.");
}

/** @param {Page} page */
async function checkLongLine(page) {
  const text = "👩🏽‍💻 & <示例> e\u0301 ".repeat(4096);
  await replaceText(page, text);
  const row = page.locator(".preview-line > span:last-child");
  const xml = "<context>" + text + "</context>";
  assert.ok((await row.textContent()) === xml, "Long lines must preserve every character.");
  assert.ok((await row.locator("span").count()) > 1, "Avoid a single large accessibility node.");
  await page.getByRole("button", { name: "Copy XML", exact: true }).click();
  assert.ok((await page.evaluate(() => navigator.clipboard.readText())) === xml);
  console.log("Passed long Unicode line rendering and complete copy.");
}

console.log(
  "Serving the built frontend on loopback and testing with an isolated headless Edge profile."
);
const server = await preview({
  configFile: false,
  preview: { host: "127.0.0.1", port: 0, open: false },
});
try {
  const address = server.httpServer.address();
  assert.ok(address && typeof address === "object" && address.address === "127.0.0.1");
  const browser = await chromium.launch({ channel: "msedge", headless: true, timeout: 30000 });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(15000);
    const errors = /** @type {Error[]} */ ([]);
    page.on("pageerror", (error) => errors.push(error));
    // Keep all clipboard writes inside this test page.
    await page.addInitScript(() => {
      const copies = /** @type {string[]} */ ([]);
      Object.defineProperty(navigator, "clipboard", {
        value: {
          writeText: async (/** @type {string} */ value) => {
            copies.push(value);
          },
          readText: async () => copies.at(-1),
        },
      });
    });
    await page.goto("http://127.0.0.1:" + address.port + "/");
    await checkCopyAndPageChange(page);
    await checkEditor(page, "browser");
    const input = page.locator('[name="textContent"]');
    await replaceText(page, "test\n".repeat(149999) + "test");
    const slider = page.getByRole("slider", { name: "Preview page" });
    await slider.waitFor();
    assert.equal(await slider.getAttribute("max"), "151");
    assert.equal(await page.locator(".preview-line").count(), 1000);
    await slider.press("End");
    await page.locator(".preview-line").filter({ hasText: "</context>" }).waitFor();
    assert.equal(await page.locator(".preview-line").count(), 2);
    await page.getByRole("button", { name: "Copy XML", exact: true }).click();
    await page.locator(".bloom-overlay").waitFor({ state: "attached" });
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    assert.ok(
      copied === "<context>\n" + "  test\n".repeat(150000) + "</context>",
      "Copy must include every page."
    );
    await input.fill("short");
    await slider.waitFor({ state: "hidden" });
    assert.equal(
      await page.locator(".preview-line > span:last-child").textContent(),
      "<context>short</context>"
    );
    console.log(
      "Passed 150,000-line preview paging, complete copy payload and recovery after shrinking."
    );
    await checkLongLine(page);
    await checkPreviewNavigation(page);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
} finally {
  await server.close();
}
