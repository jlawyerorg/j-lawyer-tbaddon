// SPDX-License-Identifier: AGPL-3.0-or-later
const test = require("node:test");
const assert = require("node:assert/strict");
const { background, flush, create } = require("./helpers.cjs");
const { filing, bytes } = require("./filing.cjs");
const { page, caseRoutes, search } = require("./ui.cjs");

async function openInbox(t, { local, ...options } = {}) {
  const bg = filing(t, { count: 2, local: { documentTags: ["Post"], ...local }, ...options });
  // The active tab shows message 1, but the popup belongs to message 2.
  const ui = await page(t, "popup.html", {
    background: bg, query: "?messageId=2",
    routes: {
      ...caseRoutes("Brief 2"),
      "GET /v8/contacts/page?limit=5&q=a%40example.org": { items: [] },
    },
  });
  ui.$(".suggestionItem").click();
  await flush();
  ui.$(".treeItem .treeItem .treeItem").click();
  ui.change("#tagsSelect", "Post");
  return { ...ui, bg };
}

for (const [button, extensions] of [
  ["recommendCaseButton", ["eml"]],
  ["saveOnlyMessageButton", ["eml"]],
  ["saveAttachmentsButton", ["pdf"]],
  ["saveBothButton", ["eml", "pdf"]],
]) {
  test(`inbox to server: ${button} files only the intended message and tags every document`, async (t) => {
    const { $, bg, msg } = await openInbox(t);
    const reads = [];
    bg.browser.messages.getAttachmentFile = async (id, part) => {
      reads.push([id, part]);
      return new Blob([bytes]);
    };
    $(`#${button}`).click();
    await flush();
    assert.deepEqual(bg.uploads().map((u) => u.fileName.split(".").pop()), extensions);
    for (const [i, upload] of bg.uploads().entries()) {
      assert.equal(upload.caseId, "A");
      assert.equal(upload.folderId, "child");
      const tags = bg.calls.filter((c) => c.endpoint.endsWith(`/doc-${i + 1}/tags`));
      assert.deepEqual(tags.map((c) => c.body.name), ["Post"]);
      if (extensions[i] === "eml") {
        const content = atob(upload.base64content);
        assert.match(content, /Keep message 2\./);
        assert.equal(content.includes(bytes.toString("base64")), button === "recommendCaseButton");
      } else {
        assert.equal(upload.base64content, bytes.toString("base64"));
        assert.deepEqual(reads, [[2, "1.2"]]);
      }
    }
    assert.equal($("#feedback").textContent, msg("successfullySentFeedback"));
    assert.deepEqual(bg.errors, []);
  });
}

for (const [reason, options, feedback] of [
  ["empty", { attachments: [] }, "noAttachmentsMessageSavedFeedback"],
  ["excluded", { local: { excludedExtensions: "pdf" } }, "allAttachmentsExcludedMessageSavedFeedback"],
]) {
  test(`combined save: ${reason} attachment list leaves only the message and clears tags`, async (t) => {
    const { $, bg, msg, browser } = await openInbox(t, options);
    $("#saveBothButton").click();
    await flush();
    assert.equal(bg.uploads().length, 1);
    assert.match(bg.uploads()[0].fileName, /\.eml$/);
    assert.equal($("#feedback").textContent, msg(feedback));
    assert.deepEqual(await browser.storage.local.get("selectedTags"), {});
  });
}

test("rejected combined upload shows server details and stops before the attachment", async (t) => {
  const { $, bg } = await openInbox(t, {
    local: { moveToTrash: true },
    routes: { [`PUT ${create}`]: () => new Response("name conflict", { status: 409 }) },
  });
  $("#saveBothButton").click();
  await flush();
  assert.match($("#feedback").textContent, /409.*name conflict/);
  assert.equal(bg.uploads().length, 1);
  assert.deepEqual(bg.deleted, []);
  assert.deepEqual(bg.updates, []);
});

for (const button of ["saveOnlyMessageButton", "saveBothButton"]) {
  test(`${button}: cancelling rename sends nothing, Enter submits the edited filename`, async (t) => {
    const { $, bg, window } = await openInbox(t, { local: { allowRename: true } });
    $(`#${button}`).click();
    await flush();
    $("#cancelRenameBtn").click();
    await flush();
    assert.deepEqual(bg.calls, []);
    $(`#${button}`).click();
    await flush();
    $("#filenameInput").value = "  Ä:Brief/2 ";
    $("#filenameInput").dispatchEvent(new window.KeyboardEvent("keypress", { key: "Enter" }));
    await flush();
    assert.equal(bg.uploads()[0].fileName, "Ä_Brief_2.eml");
    assert.equal($("#renameDialog").style.display, "none");
  });
}

test("bulk dialog uses the menu selection and reports only the message with a rejected attachment", async (t) => {
  const bg = filing(t, { count: 2 });
  let number = 0;
  bg.routes[`PUT ${create}`] = () => ++number === 1
    ? new Response("denied", { status: 403 }) : { id: "doc-2" };
  bg.browser.mailTabs.getSelectedMessages = async () => ({ messages: bg.messages });
  await bg.browser.menus.onClicked.fire({ menuItemId: "mehrere_messages_zuordnen" }, { id: 8 });
  assert.match(bg.windows[0].url, /popup_menu_bundle_save\.html$/);
  const { $, window, document } = await page(t, "popup_menu_bundle_save.html", {
    background: bg, routes: {
      ...search("Brief 1", []), ...search("Brief 2", []), ...caseRoutes(),
      "GET /v8/contacts/page?limit=5&q=a%40example.org": { items: [] },
    },
  });
  await window.searchCases("Muster");
  for (const key of ["ArrowDown", "Enter"]) document.dispatchEvent(new window.KeyboardEvent("keydown", { key }));
  await flush();
  $('[data-save-mode="attachmentsOnly"]').click();
  await flush();
  assert.equal(bg.uploads().length, 2);
  assert.match($("#feedback").textContent, /1 von 2.*Brief 1.*Brief\.pdf/);
  assert.doesNotMatch($("#feedback").textContent, /Brief 2/);
});

test("inbox follows its source tab, ignores other tabs and resets tags when the message changes", async (t) => {
  const bg = background(t, {
    messages: [{ id: 1, subject: "" }, { id: 2, subject: "" }],
    local: { documentTags: ["Post"] },
  });
  const { browser, windows } = bg;
  const source = { id: 11 };
  await browser.messageDisplayAction.onClicked.fire(source);
  const query = new URL(windows[0].url).search;
  assert.equal(query, "?messageId=1");
  const { $, change, window } = await page(t, "popup.html", { background: bg, query });
  change("#tagsSelect", "Post");
  await browser.messageDisplay.onMessageDisplayed.fire({ id: 22 }, { id: 2 });
  await window.syncDisplayedMessageFromBackground();
  assert.equal($("#tagsSelect").value, "Post");
  assert.deepEqual(bg.sent, []);
  await browser.messageDisplay.onMessageDisplayed.fire(source, { id: 2 });
  await flush();
  assert.deepEqual(bg.sent, [{ type: "messageDisplayChanged", messageId: 2 }]);
  assert.equal($("#tagsSelect").selectedIndex, -1);
  assert.deepEqual(await browser.storage.local.get("selectedTags"), {});
  assert.equal((await window.getDisplayedMessageFromActiveTab()).id, 2);
  change("#tagsSelect", "Post");
  await window.syncDisplayedMessageFromBackground();
  assert.equal($("#tagsSelect").value, "Post");
});

test("a delayed suggestion cannot replace the case of the next message", async (t) => {
  const slow = Promise.withResolvers();
  const { $, window, sent, calls } = await page(t, "popup.html", {
    messages: [{ id: 1, subject: "456/26" }, { id: 2, subject: "123/26" }],
    routes: { ...search("456/26", () => slow.promise), ...caseRoutes("123/26") },
  });
  assert.equal(calls.length, 1);
  await window.handleDisplayedMessageId(2);
  await flush();
  assert.match($("#customizableLabel").textContent, /123\/26/);
  slow.resolve([{ id: "B", fileNumber: "456/26", name: "Old" }]);
  await flush();
  $("#recommendCaseButton").click();
  await flush();
  assert.equal(sent[0].caseId, "A");
  assert.equal(sent[0].messageId, 2);
  assert.doesNotMatch($("#suggestionsList").textContent, /456\/26/);
});

test("switching to multiple messages dismisses the single-message selection only once", async (t) => {
  const { browser, windows, sent } = background(t);
  const remove = t.mock.fn(async () => {});
  browser.windows.remove = remove;
  const tab = { id: 7 };
  const select = (...messages) => browser.mailTabs.onSelectedMessagesChanged.fire(tab, { messages });
  await browser.messageDisplayAction.onClicked.fire(tab);
  await select({ id: 1 });
  assert.equal(remove.mock.callCount(), 0);
  await select({ id: 1 }, { id: 2 });
  await select({ id: 2 }, { id: 3 });
  assert.deepEqual(remove.mock.calls.map((call) => call.arguments[0]), [1]);
  await browser.messageDisplay.onMessageDisplayed.fire(tab, { id: 3 });
  assert.deepEqual(sent, []);
  await browser.messageDisplayAction.onClicked.fire(tab);
  assert.equal(windows.length, 2);
});

test("missing and stale popup IDs cannot route the next message to a closed popup", async (t) => {
  const { browser, windows } = background(t);
  const open = (id) => browser.messageDisplayAction.onClicked.fire({ id });
  browser.messageDisplay.getDisplayedMessage = async (id) => id ? { id } : null;
  await open(0);
  assert.equal(windows.length, 0);
  await open(1);
  browser.windows.update = async () => { throw new Error("gone"); };
  await open(2);
  await browser.windows.onRemoved.fire(2);
  await open(3);
  assert.deepEqual(windows.map((w) => new URL(w.url).search), ["?messageId=1", "?messageId=2", "?messageId=3"]);
});

for (const [encoding, subject] of [
  ["UTF-8 Base64", `=?UTF-8?B?${Buffer.from("Müller 123/26").toString("base64")}?=`],
  ["ISO-8859-1 quoted printable", "=?ISO-8859-1?Q?M=FCller_123=2F26?="],
  ["unsupported charset", "=?unknown?Q?M=C3=BCller_123=2F26?="],
]) {
  test(`inbox detects a file number in the raw subject (${encoding})`, async (t) => {
    const raw = `Subject: ${subject}\nFrom: test@example.org\n\n${"x".repeat(500)}456/26`;
    const { $, window } = await page(t, "popup.html", {
      routes: caseRoutes("123/26"),
      setup: ({ browser }) => { browser.messages.getRaw = async () => raw; },
    });
    const parsed = window.parseEmailStructure(raw);
    assert.equal(parsed.subject, "Müller 123/26");
    assert.equal(parsed.bodyRest, "456/26");
    assert.match($("#customizableLabel").textContent, /123\/26/);
  });
}

test("a charset name cannot suppress the subject search in a CRLF message", async (t) => {
  const raw = [
    "From: =?ISO-8859-1?Q?M=FCller?= <test@example.org>", "Subject: Muster",
    "Content-Type: text/plain;", ' charset="ISO-8859-1"', "", "Text",
  ].join("\r\n");
  const { $, window } = await page(t, "popup.html", {
    routes: caseRoutes(),
    setup: ({ browser }) => { browser.messages.getRaw = async () => raw; },
  });
  assert.equal(window.parseEmailStructure(raw).bodyStart, "Text");
  assert.match($("#suggestionsList").textContent, /123\/26/);
});

test("a quoted Subject in the body cannot automatically select a case", async (t) => {
  const raw = "From: test@example.org\r\nSubject:\r\n\r\nSubject: 123/26";
  const { $, window } = await page(t, "popup.html", {
    routes: caseRoutes("123/26"),
    setup: ({ browser }) => { browser.messages.getRaw = async () => raw; },
  });
  assert.equal(window.parseEmailStructure(raw).subject, "");
  assert.match($("#suggestionsList").textContent, /123\/26/);
  assert.doesNotMatch($("#customizableLabel").textContent, /123\/26/);
});

test("a real file number in a separate mail header still produces a suggestion", async (t) => {
  const raw = "Subject: Anfrage\r\nX-Reference: 123/26\r\n\r\nText";
  const { $ } = await page(t, "popup.html", {
    routes: caseRoutes("123/26"),
    setup: ({ browser }) => { browser.messages.getRaw = async () => raw; },
  });
  assert.match($("#suggestionsList").textContent, /123\/26/);
  assert.doesNotMatch($("#customizableLabel").textContent, /123\/26/);
});

test("a folded subject retains priority over a different reference in the body", async (t) => {
  const raw = "Subject: Anfrage\r\n\t[123/26]\r\n\r\nZitat: 456/26";
  const { $, window } = await page(t, "popup.html", {
    routes: { ...caseRoutes("123/26"), ...search("456/26", []) },
    setup: ({ browser }) => { browser.messages.getRaw = async () => raw; },
  });
  assert.equal(window.parseEmailStructure(raw).subject, "Anfrage [123/26]");
  assert.match($("#customizableLabel").textContent, /123\/26/);
});

test("a multipart message still finds the body reference without searching for MIME charsets", async (t) => {
  const raw = [
    "Subject: Anfrage", "Content-Type: multipart/mixed; boundary=example", "",
    "--example", "Content-Type: text/plain;", " charset=ISO-8859-1", "", "Az. 123/26", "--example--",
  ].join("\r\n");
  const { $ } = await page(t, "popup.html", {
    routes: caseRoutes("123/26"),
    setup: ({ browser }) => { browser.messages.getRaw = async () => raw; },
  });
  assert.match($("#suggestionsList").textContent, /123\/26/);
  assert.doesNotMatch($("#customizableLabel").textContent, /123\/26/);
});
