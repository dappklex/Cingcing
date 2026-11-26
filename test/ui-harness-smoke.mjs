import { chromium } from "playwright";
import { access, readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { createDemo } from "../scripts/demo.mjs";

const demo = await createDemo();
const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
let executablePath;
try {
  await access(chrome);
  executablePath = chrome;
} catch {}
const browser = await chromium.launch({ headless: true, executablePath });
try {
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const adapter = await readFile("scripts/demo-adapter.mjs", "utf8");
  await page.route("**/demo-adapter.mjs", (route) =>
    route.fulfill({
      contentType: "text/javascript",
      body:
        adapter +
        `
      state.ownerPilotInspection = true;
      state.ownerPilotStartAvailable = true;
      state.projects[0].harness = 'claude';
      state.projects[0].terminalHandle = 'claude-owner';
      state.onboardings = [{id:'onboarded', name:'Resource check', status:'complete', resourcesCreated:true,
        readiness:{connection:'connected',initialization:'turn_started',trial:'unverified',summary:'资源创建完成，初始化已开始；收发试运行仍待验证。',unverified:['平台发布与审批','owner 收件','模型可用性','宿主与 Agent 信任']}}];
      state.panel = {counts:{activeProjects:12,pendingDecisions:34,queuedItems:56,messages:789},shown:{messages:state.messages.length},limited:true};
      window.requests = [];
      let views = 0;
      const original = window.orca.host.call;
      window.orca.host.call = async (method, args) => {
        const { name, input } = args;
        if (name === 'start-owner-pilot') {
          if (!(args.timeoutMs > 0 && args.timeoutMs <= 120000)) throw Error('Invalid Orca panel request deadline');
          return {output:{state:'enabled'}};
        }
        if (name === 'owner-pilot-input') return {output: ++views === 1
          ? {state:'ready', round:1, prefix:'/cingcing-pilot fixture-marker', ordinaryReplyTarget:'original-owner'}
          : {state:'login',verificationUrl:'https://auth.openai.com/codex/device',userCode:'FIXTURE-CODE',expiresAt:Date.now()+3500,expiresInMs:3500}};
        if (name === 'end-owner-pilot-input') return {output:{state:'ended', ownerConnected:false}};
        if (name === 'inspect-owner-pilot') return {output:{status:'matched', ledger:{
          status:'observed', loginIntents:1, submissions:1, acceptedReceipts:1, terminalReceipts:1,
          inputs:[{sourceKey:'om-source',externalMessageId:'om-receipt'}]}}};
        if (name === 'terminals') return { output: [
          {handle:'claude-owner',title:'Existing Claude',agentIdentity:'claude',worktreeId:input.worktreeId},
          {handle:'codex-owner',title:'Existing Codex',agentIdentity:'codex',worktreeId:input.worktreeId},
          {handle:'unsupported',title:'Other',agentIdentity:'gemini',worktreeId:input.worktreeId},
          {handle:'foreign',title:'Wrong workspace',agentIdentity:'claude',worktreeId:'foreign'},
        ] };
        if (['bind','register','rebind'].includes(name)) {
          window.requests.push({name,input});
          return {output:{ok:true}};
        }
        return original(method,args);
      };
    `,
    }),
  );
  await page.goto(demo.url);
  await page.locator("#projects .card").first().waitFor();
  assert.match(
    await page.locator("#projects .card").first().textContent(),
    /Claude Code/,
  );
  assert.match(
    await page.locator("#onboardings").textContent(),
    /资源创建完成/,
  );
  assert.match(
    await page.locator("#onboardings").textContent(),
    /收发试运行仍待验证/,
  );
  assert.match(
    await page.locator("#onboardings").textContent(),
    /平台发布与审批.*模型可用性/,
  );
  assert.equal(await page.locator("#active-count").textContent(), "12");
  assert.equal(await page.locator("#decision-count").textContent(), "34");
  assert.equal(await page.locator("#queued-count").textContent(), "56");
  assert.match(
    await page.locator("#snapshot-limit").textContent(),
    /统计来自完整记录/,
  );
  await page.getByRole("button", { name: "沟通记录", exact: true }).click();
  assert.match(
    await page.locator("#history .footnote").first().textContent(),
    /789.*CLI history/,
  );
  await page.getByRole("button", { name: "项目", exact: true }).click();
  await page.getByRole("button", { name: "管理", exact: true }).first().click();
  await page
    .locator('#detail-dialog select option[value="claude-owner"]')
    .waitFor({ state: "attached" });
  assert.deepEqual(
    await page
      .locator("#detail-dialog select")
      .last()
      .locator("option")
      .evaluateAll((xs) => xs.map((x) => x.value)),
    ["claude-owner"],
  );
  await page.getByRole("button", { name: "启动隔离试运行" }).click();
  await page.getByRole("status").filter({ hasText: "试运行已启动" }).waitFor();
  await page.getByRole("button", { name: "核对试运行批准" }).click();
  await page.getByRole("status").filter({ hasText: "om-source · 飞书回执 om-receipt" }).waitFor();
  await page.getByRole("button", { name: "查看本轮输入或登录码" }).click();
  assert.equal(await page.locator("#detail-dialog code").textContent(), "/cingcing-pilot fixture-marker");
  await page.getByRole("status").filter({ hasText: "原终端不可写时，其回复会受阻" }).waitFor();
  await page.getByRole("button", { name: "查看本轮输入或登录码" }).click();
  await page.getByRole("status").filter({ hasText: "FIXTURE-CODE" }).waitFor();
  await page.getByRole("status").filter({hasText:"原授权剩余"}).waitFor({timeout:1500});
  await page.getByRole("status").filter({hasText:"授权时限已到"}).waitFor({timeout:7000});
  assert.equal(await page.getByText("FIXTURE-CODE",{exact:false}).count(), 0);
  await page.getByRole("button", { name: "结束试运行" }).click();
  await page.getByRole("status").filter({ hasText: "原负责人终端连接未确认" }).waitFor();
  assert.equal(await page.locator("#detail-dialog code").textContent(), "");
  await page.locator('[data-close="detail-dialog"]').click();
  for (const manual of [false, true]) {
    await page.getByRole("button", { name: "＋ 接入项目" }).click();
    await page.locator('#project-form [name="name"]').fill("Claude binding");
    await page.locator("#workspace").selectOption("r1");
    await page
      .locator('#terminal option[value="claude-owner"]')
      .waitFor({ state: "attached" });
    assert.deepEqual(
      await page
        .locator("#terminal option")
        .evaluateAll((xs) => xs.map((x) => x.value)),
      ["", "claude-owner", "codex-owner"],
    );
    await page.locator("#terminal").selectOption("claude-owner");
    if (manual) {
      await page.locator("#manual summary").click();
      await page.locator('[name="appId"]').fill("fake-app");
      await page.locator('[name="appSecret"]').fill("fake-secret");
      await page.locator('[name="ownerId"]').fill("fake-owner");
    }
    await page.locator("#submit-project").click();
    await page.waitForFunction(
      () => !document.querySelector("#project-dialog").open,
    );
  }
  const requests = await page.evaluate(() => window.requests);
  assert.deepEqual(
    requests.map(({ name, input }) => [
      name,
      input.harness,
      input.terminalHandle,
    ]),
    [
      ["register", "claude", "claude-owner"],
      ["bind", "claude", "claude-owner"],
    ],
  );
  assert.deepEqual(errors, []);
  console.log(
    "Harness UI passed: Claude label, same-harness rebind, supported terminal filtering, explicit registration and manual binding payloads.",
  );
} finally {
  await browser.close();
  await demo.close();
}
