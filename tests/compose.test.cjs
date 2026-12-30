// SPDX-License-Identifier: AGPL-3.0-or-later
// Run with node --test tests/compose.test.cjs. No network or Thunderbird profile.
const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const { background, storage, create, run } = require("./helpers.cjs");

function boot(t, session) {
  const env = background(t, {
    session,
    messages: [1, 2, 7].map((id) => ({ id, tags: [] })),
    tags: [{ key: "veraktet", tag: "veraktet" }],
    routes: {
      [`PUT ${create}`]: ({ body }) => ({ id: `doc-${body.caseId}` }),
      "PUT /v1/cases/document/update": {},
      "PUT /v5/cases/documents/doc-case-1/tags": {},
      "PUT /v5/cases/documents/doc-case-2/tags": {},
      "PUT /v5/cases/documents/doc-B/tags": {},
    },
  });
  const { ctx, browser } = env;
  // Keep the send/restart tests independent of asynchronous menu downloads.
  ctx.loadComposeCaseDocuments = async () => {};
  const save = async (id, data = {}) => {
    const [result] = await browser.runtime.onMessage.fire({
      source: "popup_compose", type: "saveToCaseAfterSend", composeTabId: id,
      caseId: `case-${id}`, selectedCaseFolderID: `folder-${id}`,
      chosenManually: true, selectedTags: [`tag-${id}`], ...data,
    });
    assert.equal(result.ok, true);
  };
  return { ...env, save };
}

test("parallel sends keep folders, filenames and tags after event page restarts", async (t) => {
  const session = storage();
  const first = boot(t, session);
  await Promise.all([first.save(1, { customFilename: "custom" }), first.save(2)]);
  const second = boot(t, session);
  await second.save(1, { selectedCaseFolderID: "new" });
  for (const id of [1, 2]) {
    await second.browser.compose.onBeforeSend.fire({ id }, {});
    await second.browser.tabs.onRemoved.fire(id);
  }
  const { browser, calls } = boot(t, session);
  await Promise.all([1, 2].map((id) =>
    browser.compose.onAfterSend.fire({ id }, { messages: [{ id, subject: "test" }] })));
  for (const id of [1, 2]) {
    const folder = id === 1 ? "new" : "folder-2";
    const upload = calls.find(({ body }) => body.caseId === `case-${id}`).body;
    assert.equal(upload.folderId, folder);
    assert.equal(atob(upload.base64content), `message-${id}`);
    if (id === 1) assert.equal(upload.fileName, "custom.eml");
    assert.ok(calls.some(({ body }) => body.id === `doc-case-${id}` && body.folderId === folder));
    assert.ok(calls.some(({ url, body }) => url.endsWith(`/doc-case-${id}/tags`) && body.name === `tag-${id}`));
  }
});

test("stale automatic match stops sending; manual selection and retry work", async (t) => {
  const { ctx, save, browser, calls, windows } = boot(t);
  const original = { subject: "123/26", to: ["A <a@example.org>"] };
  await save(1, { chosenManually: false, signature: ctx.getDetectionSignature(original) });
  const before = async (details) => (await browser.compose.onBeforeSend.fire({ id: 1 }, details))[0];
  assert.equal((await before({ ...original, subject: "Other" })).cancel, true);
  assert.equal((await before({ ...original, cc: ["c@example.org"] })).cancel, true);
  assert.equal(windows.length, 2);
  assert.ok(!(await before(original)).cancel);
  await browser.compose.onAfterSend.fire({ id: 1 }, { error: "cancelled" });
  assert.equal(calls.length, 0);
  assert.equal((await ctx.getComposeCaseContext(1)).caseData.id, "case-1");
  await save(1, { caseId: "B", selectedCaseFolderID: null });
  assert.ok(!(await before({ subject: "Other" })).cancel);
  await browser.compose.onAfterSend.fire({ id: 1 }, { messages: [{ id: 7, subject: "Other" }] });
  assert.equal(calls[0].body.caseId, "B");
  assert.equal(calls[0].body.folderId, null);
  assert.equal(await ctx.getComposeCaseContext(1), null);
});

test("manual choice reaches the background before the case server responds", async (t) => {
  const { ctx, browser, save } = boot(t);
  await save(1, { chosenManually: false, signature: "old" });
  const idle = () => {};
  const element = { style: {}, replaceChildren: idle, addEventListener: idle, selectedOptions: [] };
  const popup = vm.createContext({
    URLSearchParams, setInterval: idle, console: { ...console, log: idle },
    window: { addEventListener: idle, location: { search: "?composeTabId=1" } },
    document: { addEventListener: idle, getElementById: () => element },
    browser: { ...browser, runtime: {
      ...browser.runtime, onMessage: { addListener: idle },
      sendMessage: async (message) => (await browser.runtime.onMessage.fire(message))[0],
    } },
  });
  run(popup, "popup_compose.js");
  const metadata = Promise.withResolvers();
  Object.assign(popup, {
    updateArchivedCaseNotice: idle, getCaseMetaData: () => metadata.promise,
    getCaseFolders: async () => null, displayParties: idle, i18nMessage: (key) => key,
  });
  vm.runInContext("caseChosenManually = true", popup);
  const selection = popup.applySelectedCase({ id: "B", name: "New", fileNumber: "123/26" }, {});
  await browser.compose.onBeforeSend.fire({ id: 1 }, { subject: "New" });
  const state = await ctx.takeComposeSend(1);
  assert.equal(state.caseData.id, "B");
  assert.equal(state.selectedCaseFolderID, null);
  metadata.resolve({});
  assert.equal(await selection, true);
});

test("unassigned mail sends normally and does not inherit another tab's case", async (t) => {
  const { browser, save, calls } = boot(t);
  await save(1);
  const [result] = await browser.compose.onBeforeSend.fire({ id: 2 }, {});
  assert.ok(!result.cancel);
  await browser.compose.onAfterSend.fire({ id: 2 }, { messages: [{ id: 3 }] });
  assert.equal(calls.length, 0);
});

test("complete file numbers, conflicting subject and ambiguous candidates", async (t) => {
  const { ctx } = boot(t);
  run(ctx, "case-suggestions.js");
  for (const value of ["9123/26", "123/260", "123/26-A", "AA-123/26"]) {
    assert.equal(ctx.containsFileNumber(value, "123/26"), false);
  }
  assert.equal(ctx.containsFileNumber("Re: [123/26]", "123/26"), true);
  const item = { id: 1, fileNumber: "123/26" };
  ctx.searchCasesApi = async () => [item];
  ctx.findCasesByContactEmail = async () => [item];
  const find = async (subject) => ctx.getUniqueAutoSelectMatch(await ctx.collectCaseSuggestions({
    subject, texts: ["Old: 123/26"], contactEmails: ["a@example.org"], contactLocation: "To",
  }, {}));
  assert.equal(await find("9123/26"), null);
  assert.equal((await find("123/26")).item.id, 1);
  ctx.searchCasesApi = async () => [item, { id: 2, fileNumber: "456/26" }];
  assert.equal(await find("123/26, 456/26"), null);
  ctx.findCasesByContactEmail = async () => [item, { id: 2 }];
  assert.equal(await find("Reply"), null);
});

test("move the actual address, then remove only from the selected field", (t) => {
  const { ctx } = boot(t);
  const lists = { to: ["private@example.org"], cc: [], bcc: ["office@example.org"] };
  const party = { emails: [...lists.to, ...lists.bcc] };
  assert.equal(ctx.togglePartyAddress(lists, party, "cc"), true);
  assert.deepEqual(lists.cc, ["private@example.org"]);
  assert.equal(ctx.togglePartyAddress(lists, party, "cc"), false);
  assert.deepEqual(lists, { to: [], cc: [], bcc: ["office@example.org"] });
});

test("template requires review; a case change invalidates confirmation", async (t) => {
  const { ctx, browser, save, windows, edits } = boot(t);
  await save(1);
  await browser.storage.local.set({ emailTemplates: [{ id: 9, name: "test" }] });
  ctx.getTemplateWithPlaceholders = async () => ({
    subject: "New", body: "Test", to: "one@example.org;two@example.org",
  });
  await browser.menus.onClicked.fire({ menuItemId: "vorlage-9" }, { id: 1 });
  assert.equal(edits.length, 0);
  const url = windows[0].url;
  const key = new URL(url).searchParams.get("key");
  const review = (await browser.storage.session.get(key))[key];
  assert.deepEqual(review.recipients.to, ["old@example.org", "one@example.org", "two@example.org"]);
  const confirm = () => browser.runtime.onMessage.fire({ type: "confirmTemplate", review }, { url });
  await confirm();
  assert.equal(edits.length, 1);
  await save(1, { caseId: "other" });
  await confirm();
  assert.equal(edits.length, 1);
});

test("replaying a completed after-send event does not file the same mail twice", async (t) => {
  const { browser, save, calls, updates } = boot(t);
  await save(1);
  await browser.compose.onBeforeSend.fire({ id: 1 }, {});
  for (let i = 0; i < 2; i++) {
    await browser.compose.onAfterSend.fire({ id: 1 }, { messages: [{ id: 7, subject: "Draft" }] });
  }
  assert.equal(calls.filter((c) => c.endpoint === create).length, 1);
  assert.deepEqual(updates, [[7, { tags: ["veraktet"] }]]);
});

test("a failed post-send upload reports the error without tagging the sent mail", async (t) => {
  const { browser, save, routes, updates, sent } = boot(t);
  routes[`PUT ${create}`] = () => new Response("denied", { status: 403 });
  await save(1);
  await browser.compose.onBeforeSend.fire({ id: 1 }, {});
  await browser.compose.onAfterSend.fire({ id: 1 }, { messages: [{ id: 7, subject: "Draft" }] });
  assert.equal(sent.at(-1).type, "error");
  assert.match(sent.at(-1).content, /403.*denied/);
  assert.deepEqual(updates, []);
});

test("storage failure cancels sending even if the warning window cannot open", async (t) => {
  const { browser, calls } = boot(t);
  browser.storage.session.get = async () => { throw new Error("storage unavailable"); };
  browser.windows.create = async () => { throw new Error("no window"); };
  const [result] = await browser.compose.onBeforeSend.fire({ id: 1 }, {});
  assert.equal(result.cancel, true);
  assert.equal(calls.length, 0);
});

test("late document results cannot overwrite a newer case selection", async (t) => {
  const { ctx, save } = boot(t);
  await save(1, { customFilename: "old" });
  await save(1, { caseId: "new", selectedTags: [], selectedCaseFolderID: null });
  await ctx.updateComposeCaseContextForCase(1, "case-1", { documents: [{ id: "old-doc" }] });
  const state = await ctx.getComposeCaseContext(1);
  assert.equal(state.caseData.id, "new");
  assert.equal(state.customFilename, null);
  assert.equal(state.documents.length, 0);
  assert.deepEqual(state.selectedTags, []);
});

test("detection uses subject, To and CC regardless of order, display name and case", (t) => {
  const { ctx } = boot(t);
  const sign = ctx.getDetectionSignature;
  const a = sign({ subject: " A ", to: ["Name <A@example.org>", "b@example.org"] });
  assert.equal(a, sign({ subject: "A", to: "b@example.org", cc: "a@example.org", bcc: "hidden@example.org" }));
  assert.notEqual(a, sign({ subject: "A", to: "a@example.org" }));
});
