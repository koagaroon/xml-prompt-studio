import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { preview } from "vite";
import { checkEditor } from "./lib/ui-smoke.mjs";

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
    await checkEditor(page);
    const input = page.locator('[name="textContent"]');
    // Populate the stress fixture in one DOM edit so browser automation never types or logs 150,000 lines.
    await input.evaluate((field) => {
      if (!(field instanceof globalThis.HTMLTextAreaElement))
        throw new Error("Missing text editor.");
      field.setRangeText("test\n".repeat(149999) + "test", 0, field.value.length);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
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
    assert.deepEqual(errors, []);
    console.log(
      "Passed 150,000-line preview paging, complete copy payload and recovery after shrinking."
    );
  } finally {
    await browser.close();
  }
} finally {
  await server.close();
}
