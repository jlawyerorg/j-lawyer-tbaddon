// SPDX-License-Identifier: AGPL-3.0-or-later
const test = require("node:test");
const assert = require("node:assert/strict");
const { background, flush, login } = require("./helpers.cjs");

// Inspect the menu definitions emitted by the add-on, without rendering any
// native menus. Duplicate IDs must not silently replace existing entries.
async function menuState(t, options) {
  const env = background(t, options);
  const { browser, ctx } = env;
  await flush();
  const entries = new Map([["mehrere_messages_zuordnen", { contexts: ["message_list"] }]]);
  browser.menus.create = async (item) => {
    if (entries.has(item.id)) throw new Error("duplicate id");
    entries.set(item.id, item);
  };
  browser.menus.remove = async (id) => { entries.delete(id); };
  const select = async (tab, id, documents, folders = null) => {
    await ctx.saveComposeCase({ composeTabId: tab }, id);
    await ctx.updateComposeCaseContextForCase(tab, id, { documents, folders });
  };
  const show = async (id) => {
    await browser.menus.onShown.fire({ contexts: ["compose_action"] }, { id });
    await flush();
  };
  return { ...env, entries, select, show };
}

test("compose menu keeps folder ancestry, omits empty branches and sorts root and nested documents", async (t) => {
  const { entries, select, show, errors } = await menuState(t);
  const folders = { id: "base", children: [
    { id: "z", name: "Z" },
    { id: "empty", name: "Empty", children: [{ id: "also-empty", name: "Empty" }] },
    { id: "a", name: "A", children: [{ id: "inner", name: "Post" }] },
  ] };
  await select(1, "A", [
    { id: 1, name: "A.pdf", folderId: "inner" }, { id: 2, name: "Z.ODT", folderId: "inner" },
    { id: 3, name: "Other.txt", folderId: "z" }, { id: 4, name: "A.eml", folderId: "base" },
    { id: 5, name: "Z.PDF", folderId: null },
  ], folders);
  await show(1);
  assert.deepEqual([...entries.keys()], [
    "mehrere_messages_zuordnen", "dokumente-menu", "dokumente-folder-a", "dokumente-folder-inner",
    "dokument-2", "dokument-1", "dokumente-folder-z", "dokument-3", "dokument-5", "dokument-4",
  ]);
  assert.equal(entries.get("dokumente-folder-inner").parentId, "dokumente-folder-a");
  assert.equal(entries.get("dokument-2").parentId, "dokumente-folder-inner");
  assert.equal(entries.get("dokument-5").parentId, "dokumente-menu");
  assert.equal(entries.get("dokument-5").title, "📄 Z.PDF");
  assert.deepEqual(errors, []);
});

test("switching tabs replaces case documents but preserves templates and the message list action", async (t) => {
  const { entries, select, show, browser } = await menuState(t);
  await browser.storage.local.set({ emailTemplates: [{ id: 4, name: "Antwort.xml" }] });
  await select(1, "A", [{ id: "a", name: "First.pdf" }]);
  await select(2, "B", [{ id: "b", name: "Next.pdf" }]);
  await show(1);
  assert.ok(entries.has("dokument-a"));
  assert.equal(entries.get("vorlage-4").title, "Antwort einfügen");
  await show(2);
  assert.ok(!entries.has("dokument-a"));
  assert.equal(entries.get("dokument-b").parentId, "dokumente-menu");
  await show(3);
  assert.deepEqual([...entries.keys()], ["mehrere_messages_zuordnen", "vorlagen-menu", "vorlage-4"]);
  await browser.storage.local.set({ emailTemplates: [] });
  await browser.storage.onChanged.fire({ emailTemplates: { newValue: [] } }, "local");
  await flush();
  assert.deepEqual([...entries.keys()], ["mehrere_messages_zuordnen"]);
});

test("late document download from an old case cannot attach a file to a changed draft", async (t) => {
  const download = Promise.withResolvers();
  const { browser, select, calls, errors } = await menuState(t, {
    routes: { "GET /v1/cases/document/1/content": () => download.promise },
  });
  const attach = t.mock.fn();
  browser.compose.addAttachment = attach;
  await select(1, "A", [{ id: 1, name: "Confidential.pdf" }]);
  const click = browser.menus.onClicked.fire({ menuItemId: "dokument-1" }, { id: 1 });
  await flush();
  assert.equal(calls.length, 1);
  await select(1, "B", []);
  download.resolve({ base64content: btoa("data") });
  await click;
  assert.equal(attach.mock.callCount(), 0);
  assert.deepEqual(errors, []);
});

test("unavailable folder service falls back to a flat document list; clearing the case removes it", async (t) => {
  const { browser, ctx, entries, select, show } = await menuState(t, { routes: {
    "GET /v1/cases/A/documents": [{ id: 9, name: "Test.pdf", folderId: "unknown" }],
    "GET /v3/cases/A/folders": () => new Response(null, { status: 503 }),
  } });
  await select(1, "A", []);
  await show(1);
  await ctx.loadComposeCaseDocuments(1, "A", login);
  assert.equal(entries.get("dokument-9").parentId, "dokumente-menu");
  await browser.runtime.onMessage.fire({
    source: "popup_compose", type: "clearSaveToCaseAfterSend", composeTabId: 1,
  });
  assert.equal(entries.has("dokument-9"), false);
  assert.equal(await ctx.getComposeCaseContext(1), null);
});

test("plain template without recipients applies immediately only to a tab with a case", async (t) => {
  const { browser, select, edits, windows, calls } = await menuState(t, { routes: {
    "GET /v6/templates/email/Test/A": { subject: "Reply", body: "Message {{CURSOR}}" },
  } });
  await browser.storage.local.set({ emailTemplates: [{ id: 1, name: "Test" }] });
  await select(1, "A", []);
  const click = (id) => browser.menus.onClicked.fire({ menuItemId: "vorlage-1" }, { id });
  await click(2);
  assert.equal(calls.length, 0);
  await click(1);
  assert.deepEqual(edits, [[1, { subject: "Reply", body: "Message" }]]);
  assert.deepEqual(windows, []);
});

test("failure to open a recipient review discards the temporary data and leaves the draft unchanged", async (t) => {
  const { browser, select, edits } = await menuState(t, { routes: {
    "GET /v6/templates/email/Test/A": { subject: "Test", body: "Test", to: "other@example.org" },
  } });
  await browser.storage.local.set({ emailTemplates: [{ id: 1, name: "Test" }] });
  await select(1, "A", []);
  const open = t.mock.fn(async () => { throw new Error("cannot open"); });
  browser.windows.create = open;
  await browser.menus.onClicked.fire({ menuItemId: "vorlage-1" }, { id: 1 });
  assert.equal(open.mock.callCount(), 1);
  assert.deepEqual(Object.keys(await browser.storage.session.get()), ["composeCase:1"]);
  assert.deepEqual(edits, []);
});
