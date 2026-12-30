// SPDX-License-Identifier: AGPL-3.0-or-later
// Run with node --test tests/compose.test.cjs. No network or Thunderbird profile.
const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");
const path = require("node:path");
const read = (file) => fs.readFileSync(path.join(__dirname, "..", file), "utf8");
const manifest = JSON.parse(read("manifest.json"));

function storage(values = {}) {
  return {
    async get(keys) {
      return structuredClone(Object.fromEntries([keys].flat().filter((k) => k in values)
        .map((k) => [k, values[k]])));
    },
    async set(entries) { Object.assign(values, structuredClone(entries)); },
    async remove(keys) { for (const key of [keys].flat()) delete values[key]; },
  };
}

function boot(session = storage()) {
  const event = () => {
    const listeners = [];
    return {
      addListener: (fn) => listeners.push(fn),
      fire: (...args) => Promise.all(listeners.map((fn) => fn(...args))),
    };
  };
  const calls = [], windows = [], edits = [];
  const noop = async () => {};
  const browser = {
    i18n: { getMessage: (name) => name },
    storage: { local: storage({ serverAddress: "https://example.invalid" }), session, onChanged: event() },
    runtime: {
      onMessage: event(), onInstalled: event(), onStartup: event(),
      getURL: (file) => `moz-extension://test/${file}`, sendMessage: noop,
    },
    menus: { onClicked: event(), onShown: event(), create: noop, refresh: noop, remove: noop },
    messageDisplayAction: { onClicked: event() },
    messageDisplay: { onMessageDisplayed: event() },
    browserAction: { onClicked: event() },
    composeAction: { onClicked: event() },
    windows: { onRemoved: event(), create: async (w) => windows.push(w) },
    tabs: { onRemoved: event() },
    compose: {
      onBeforeSend: event(), onAfterSend: event(),
      getComposeDetails: async () => ({ subject: "Draft", to: ["old@example.org"] }),
      setComposeDetails: async (id, details) => edits.push([id, details]),
    },
    messages: { getRaw: async (id) => `message-${id}` },
  };
  const ctx = vm.createContext({
    browser, messenger: browser, btoa, Headers, crypto,
    console: { ...console, log() {} },
    fetch: async (url, opts) => {
      const body = JSON.parse(opts.body);
      calls.push({ url, body });
      return { ok: true, json: async () => ({ id: `doc-${body.caseId}` }), text: async () => "" };
    },
  });
  for (const file of [...manifest.background.scripts, "case-suggestions.js"]) {
    vm.runInContext(read(file), ctx, { filename: file });
  }
  Object.assign(ctx, {
    messageToBase64: async (raw) => raw, addTagToMessage: noop, loadComposeCaseDocuments: noop,
  });
  const save = async (id, data = {}) => {
    const [result] = await browser.runtime.onMessage.fire({
      source: "popup_compose", type: "saveToCaseAfterSend", composeTabId: id,
      caseId: `case-${id}`, selectedCaseFolderID: `folder-${id}`,
      chosenManually: true, selectedTags: [`tag-${id}`], ...data,
    });
    assert.equal(result.ok, true);
  };
  return { ctx, browser, save, calls, windows, edits };
}

test("parallel sends keep folders, filenames and tags after event page restarts", async () => {
  const session = storage();
  const first = boot(session);
  await Promise.all([first.save(1, { customFilename: "custom" }), first.save(2)]);
  const second = boot(session);
  await second.save(1, { selectedCaseFolderID: "new" });
  for (const id of [1, 2]) {
    await second.browser.compose.onBeforeSend.fire({ id }, {});
    await second.browser.tabs.onRemoved.fire(id);
  }
  const { browser, calls } = boot(session);
  await Promise.all([1, 2].map((id) =>
    browser.compose.onAfterSend.fire({ id }, { messages: [{ id, subject: "test" }] })));
  for (const id of [1, 2]) {
    const folder = id === 1 ? "new" : "folder-2";
    const upload = calls.find(({ body }) => body.caseId === `case-${id}`).body;
    assert.equal(upload.folderId, folder);
    assert.equal(upload.base64content, `message-${id}`);
    if (id === 1) assert.equal(upload.fileName, "custom.eml");
    assert.ok(calls.some(({ body }) => body.id === `doc-case-${id}` && body.folderId === folder));
    assert.ok(calls.some(({ url, body }) => url.endsWith(`/doc-case-${id}/tags`) && body.name === `tag-${id}`));
  }
});

test("stale automatic match stops sending; manual selection and retry work", async () => {
  const { ctx, save, browser, calls, windows } = boot();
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
  await browser.compose.onAfterSend.fire({ id: 1 }, { messages: [{ id: 7 }] });
  assert.equal(calls[0].body.caseId, "B");
  assert.equal(calls[0].body.folderId, null);
  assert.equal(await ctx.getComposeCaseContext(1), null);
});

test("manual choice reaches the background before the case server responds", async () => {
  const { ctx, browser, save } = boot();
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
  vm.runInContext(read("popup_compose.js"), popup);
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

test("unassigned mail sends normally and does not inherit another tab's case", async () => {
  const { browser, save, calls } = boot();
  await save(1);
  const [result] = await browser.compose.onBeforeSend.fire({ id: 2 }, {});
  assert.ok(!result.cancel);
  await browser.compose.onAfterSend.fire({ id: 2 }, { messages: [{ id: 3 }] });
  assert.equal(calls.length, 0);
});

test("complete file numbers, conflicting subject and ambiguous candidates", async () => {
  const { ctx } = boot();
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

test("move the actual address, then remove only from the selected field", () => {
  const { ctx } = boot();
  const lists = { to: ["private@example.org"], cc: [], bcc: ["office@example.org"] };
  const party = { emails: [...lists.to, ...lists.bcc] };
  assert.equal(ctx.togglePartyAddress(lists, party, "cc"), true);
  assert.deepEqual(lists.cc, ["private@example.org"]);
  assert.equal(ctx.togglePartyAddress(lists, party, "cc"), false);
  assert.deepEqual(lists, { to: [], cc: [], bcc: ["office@example.org"] });
});

test("template requires review; a case change invalidates confirmation", async () => {
  const { ctx, browser, save, windows, edits } = boot();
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
