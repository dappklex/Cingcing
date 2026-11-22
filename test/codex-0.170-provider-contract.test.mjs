// Offline fixture checks. There are no provider processes or requests here.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import Ajv from "ajv";
import {
  assertManagedInteractiveAccountSelection,
  snapshotManagedInteractiveStartupInputs,
} from "../src/managed-interactive-auth-source.mjs";
import { createManagedPilotProfiles } from "../src/managed-pilot-profile.mjs";
import {
  assertCodexWireContract,
  selectCodex170WireContract,
} from "../src/codex-wire-contract.mjs";
import { buildCodexInput } from "../src/codex-managed.mjs";
import { createManagedProviderConfig } from "../src/managed-provider-config.mjs";
import { profileRecord } from "./helpers/managed-pilot-fixture.mjs";

const contract = JSON.parse(
  readFileSync(
    new URL("./fixtures/codex-0.170.0-provider-contract.json", import.meta.url),
    "utf8",
  ),
);
const ajv = new Ajv({ strict: false, allowUnionTypes: true });
const releaseSelection = {
  platform: contract.platform,
  providerVersion: contract.providerVersion,
  nativeSha256: contract.release.nativeSha256,
  sourceCommit: contract.release.sourceCommit,
  modelId: contract.model,
};
const check = Object.fromEntries(
  Object.entries(contract.schemas).map(([key, schema]) => [
    key,
    ajv.compile(schema),
  ]),
);

test("0.170 generated wire facts are tied to the installed native and annotated release", () => {
  assert.deepEqual(
    [contract.providerVersion, contract.platform, contract.model],
    ["0.170.0", "darwin-arm64", "gpt-6.1-sol"],
  );
  assert.deepEqual(contract.release, {
    tag: "rust-v0.170.0",
    tagObject: "72f97c309fb0f78b6f35cce455adf416e6a51571",
    sourceCommit: "29eb79e9866b3262a777fdf8195c1b9e63684c91",
    nativeBytes: 284118160,
    nativeSha256:
      "9248cfeebec9b4cc3034d5114caab10fbf426cbfa79dba410c5fa1b72762abd6",
    embeddedSourceMatches: 1,
  });
  assert.equal(contract.generator.count, 329);
  assert.equal(contract.generator.bytes, 3937583);
  assert.equal(
    contract.generator.manifestSha256,
    "68782136831639e988cf09de5dc93ef8e7fe716f00caa8bef481a98aaa61d63b",
  );
  for (const [path, sha256] of Object.entries({
    "codex_app_server_protocol.schemas.json":
      "ca6123bc03238217a62a32c745b45e267fdb26825a80ce6849e893fcbe6628b8",
    "codex_app_server_protocol.v2.schemas.json":
      "4ff1f902e0e4a7a6f343128b98cd38706094ca339e66010878584908c058a4a3",
  }))
    assert.equal(
      contract.generator.files.find((file) => file.path === path).sha256,
      sha256,
    );
});

test("the selected device-code wire branch excludes alternate login types and incomplete challenges", () => {
  const challenge = {
    type: "chatgptDeviceCode",
    loginId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    verificationUrl: "https://auth.openai.com/codex/device",
    userCode: "FIXTURE",
  };
  assert.equal(check.deviceStart({ type: "chatgptDeviceCode" }), true);
  assert.equal(check.deviceResult(challenge), true);
  for (const type of [
    "chatgpt",
    "chatgptAuthTokens",
    "apiKey",
    "amazonBedrock",
  ])
    assert.equal(check.deviceStart({ type }), false);
  for (const key of ["loginId", "userCode", "verificationUrl"]) {
    const incomplete = { ...challenge };
    delete incomplete[key];
    assert.equal(check.deviceResult(incomplete), false);
  }
  // The public schema permits this. The current consumer still requires an
  // actual correlation ID from the exact owned login.
  assert.equal(check.loginCompleted({ success: true }), true);
});

test("0.170 userId is optional wire metadata and supplies no existing account or workspace proof", () => {
  const predicate = {
    email: "synthetic@example.invalid",
    planType: "plus",
    workspaceName: null,
  };
  const account = { type: "chatgpt", ...predicate };
  const base = { account, requiresOpenaiAuth: true };
  assert.equal(check.account(base), true);
  assert.equal(check.account({ ...base, userId: null }), true);
  assert.equal(check.account({ ...base, userId: "synthetic" }), true);
  assert.equal(check.account({ ...base, userId: 12 }), false);
  assert.doesNotThrow(() =>
    assertManagedInteractiveAccountSelection({ predicate, account: base }),
  );
  assert.throws(
    () =>
      assertManagedInteractiveAccountSelection({
        predicate,
        account: { ...base, userId: "synthetic" },
      }),
    { code: "AUTH_SOURCE_UNAVAILABLE" },
  );
  const { workspaceName, ...missingWorkspace } = account;
  assert.equal(workspaceName, null);
  assert.equal(check.account({ ...base, account: missingWorkspace }), true);
  assert.throws(
    () =>
      assertManagedInteractiveAccountSelection({
        predicate,
        account: { ...base, account: missingWorkspace },
      }),
    { code: "AUTH_SOURCE_UNAVAILABLE" },
  );
});

test("offline evidence and neighboring version lookalikes cannot alter the active 0.167 pins", () => {
  const record = profileRecord();
  assert.equal(
    createManagedPilotProfiles({ records: [record] }).get(record.profileId)
      .providerVersion,
    "0.167.0",
  );
  for (const providerVersion of [
    contract.providerVersion,
    "0.170.0-dev",
    "0.170.1",
    "0.167.1",
  ]) {
    assert.throws(
      () =>
        createManagedPilotProfiles({
          records: [
            {
              ...record,
              providerVersion,
              modelId: contract.model,
              executableIdentity: {
                ...record.executableIdentity,
                sha256: contract.release.nativeSha256,
              },
            },
          ],
        }),
      { code: "PILOT_INVALID_PROFILE" },
    );
  }
  const startup = {
    sourceCommit: "086ccc833bc9cf01024ad2dd6af7dbd421b6bf9a",
    stableAdministratorInputs: true,
    independentConfigServer: "absent",
  };
  assert.deepEqual(snapshotManagedInteractiveStartupInputs(startup), startup);
  assert.throws(
    () =>
      snapshotManagedInteractiveStartupInputs({
        ...startup,
        sourceCommit: contract.release.sourceCommit,
      }),
    { code: "AUTH_SOURCE_UNAVAILABLE" },
  );
});

test("the 0.170 item metadata and core turn envelope changes are explicitly inventoried", () => {
  assert.ok(
    contract.fieldProjections.ItemCompletedNotification.properties.includes(
      "contentTokenCount",
    ),
  );
  assert.ok(
    !contract.fieldProjections.ItemCompletedNotification.required.includes(
      "contentTokenCount",
    ),
  );
  assert.deepEqual(contract.fieldProjections.TurnStartParams.required, [
    "input",
    "threadId",
  ]);
  assert.ok(
    contract.fieldProjections.ThreadStartResponse.required.includes("sandbox"),
  );
});

test("only the selected release can stamp 0.170 capabilities", () => {
  const provider = createManagedProviderConfig({
    authorizedWorkspaces: [process.cwd()],
    profiles: [],
    buildCodexInput,
  });
  const ownership = { origin: "new-owned", accessMode: "read-only" };
  const caps = {
    providerVersion: "0.170.0",
    tools: true,
    ownedThread: true,
    images: false,
    resume: false,
  };
  const selected = selectCodex170WireContract(releaseSelection);
  assert.equal(
    provider.assertCapabilities(caps, ownership, selected),
    undefined,
  );
  assert.equal(
    provider.assertCapabilities(
      { ...caps, providerVersion: "0.167.0" },
      ownership,
    ),
    undefined,
  );
  assert.equal(
    assertCodexWireContract(selected).capabilityVersion,
    "codex-0.170.0-context-v1",
  );
  assert.equal(
    assertCodexWireContract().capabilityVersion,
    "codex-0.167.0-context-v1",
  );
  assert.throws(() => provider.assertCapabilities(caps, ownership), {
    code: "capability_unavailable",
  });
  assert.throws(
    () => provider.assertCapabilities(caps, ownership, { ...selected }),
    { code: "capability_unavailable" },
  );
  for (const [key, value] of Object.entries({
    platform: "darwin-x64",
    providerVersion: "0.170.0-dev",
    nativeSha256: "a".repeat(64),
    sourceCommit: "b".repeat(40),
    modelId: "gpt-6.1-sol-latest",
  }))
    assert.throws(
      () => selectCodex170WireContract({ ...releaseSelection, [key]: value }),
      { code: "capability_unavailable" },
    );
  assert.throws(
    () =>
      selectCodex170WireContract({ ...releaseSelection, provider: "openai" }),
    { code: "capability_unavailable" },
  );
});

test("0.170 recognizes nullable userId only in the selected account parser", () => {
  const selected = selectCodex170WireContract(releaseSelection);
  const p = {
    email: "fixture@example.invalid",
    planType: "pro",
    workspaceName: null,
  };
  const userId = "fixture-id";
  const expected = {
    ...p,
    userIdSha256: createHash("sha256").update(userId).digest("hex"),
  };
  const base = { requiresOpenaiAuth: true, account: { type: "chatgpt", ...p } };
  const assertAccount = (account, predicate = p, wire = selected) =>
    assertManagedInteractiveAccountSelection({ account, predicate }, wire);
  assert.doesNotThrow(() => assertAccount(base));
  assert.doesNotThrow(() => assertAccount({ ...base, userId: null }));
  assert.doesNotThrow(() => assertAccount({ ...base, userId }, expected));
  const { workspaceName, ...missingWorkspace } = base.account;
  assert.equal(workspaceName, null);
  for (const [account, predicate, wire] of [
    [{ ...base, userId: "different-id" }, expected],
    [{ ...base, userId: null }, expected],
    [base, expected],
    [{ ...base, userId: 123 }],
    [{ ...base, userId: "a".repeat(513) }],
    [{ ...base, userId, account: missingWorkspace }],
    [{ ...base, userId, account: { ...base.account, type: "apiKey" } }],
    [
      {
        ...base,
        userId,
        account: { ...base.account, email: "other@example.invalid" },
      },
    ],
    [{ ...base, userId }, p, { ...selected }],
  ])
    assert.throws(() => assertAccount(account, predicate, wire), {
      code: "AUTH_SOURCE_UNAVAILABLE",
    });
});
