import { chromium } from "playwright";
import { access, mkdir } from "node:fs/promises";
import assert from "node:assert/strict";
import { createDemo } from "./demo.mjs";
const demo = await createDemo();
const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
let executablePath;
try {
  await access(chrome);
  executablePath = chrome;
} catch {}
const browser = await chromium.launch({ headless: true, executablePath });
try {
  const page = await browser.newPage({
    viewport: { width: 1050, height: 1000 },
    deviceScaleFactor: 1,
  });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(demo.url);
  await page.getByRole("heading", { name: "Cingcing 移动协作" }).waitFor();
  assert.equal(await page.locator("#active-count").textContent(), "2");
  await page.getByRole("button", { name: "待决策", exact: true }).click();
  await page
    .getByRole("heading", { name: "离线期间的回复如何处理？" })
    .waitFor();
  await page.getByRole("button", { name: "偏好", exact: true }).click();
  await page.locator('[name="dailyBudget"]').fill("6");
  await page.getByRole("button", { name: "保存偏好" }).click();
  await page.getByRole("status").filter({ hasText: "偏好已保存" }).waitFor();
  await page.getByRole("button", { name: "项目", exact: true }).click();
  await page.getByRole("button", { name: "＋ 接入项目" }).click();
  await page.locator("#workspace").selectOption("r1");
  await page
    .locator('#terminal option[value="t1"]')
    .waitFor({ state: "attached" });
  assert.equal(
    await page.locator('[name="appSecret"]').getAttribute("type"),
    "password",
  );
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "取消", exact: true })
    .click();
  await page.getByRole("button", { name: "管理", exact: true }).first().click();
  await page.getByRole("button", { name: "暂停项目", exact: true }).click();
  await page.waitForFunction(
    () => document.querySelector("#active-count").textContent === "1",
  );
  // Restore for the review screenshot.
  await page.getByRole("button", { name: "管理", exact: true }).first().click();
  await page.getByRole("button", { name: "恢复项目", exact: true }).click();
  await page.waitForFunction(
    () => document.querySelector("#active-count").textContent === "2",
  );
  await mkdir("docs/images", { recursive: true });
  await page.screenshot({
    path: "docs/images/desktop-demo.png",
    fullPage: true,
  });
  const mobile = await browser.newPage({
    viewport: { width: 390, height: 1100 },
  });
  mobile.on("pageerror", (error) => errors.push(error.message));
  await mobile.goto(demo.url);
  await mobile.locator("#projects .card").first().waitFor();
  assert.equal(
    await mobile.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
    true,
  );
  await mobile.screenshot({
    path: "docs/images/mobile-demo.png",
  });
  await mobile.setViewportSize({ width: 219, height: 863 });
  assert.equal(
    await mobile.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
    true,
  );
  assert.deepEqual(errors, []);
  console.log(
    "UI smoke passed: project list, decisions, settings, binding form, pause/restore, 390px layout; no browser errors.",
  );
} finally {
  await browser.close();
  await demo.close();
}
