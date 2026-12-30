// SPDX-License-Identifier: AGPL-3.0-or-later
const test = require("node:test");
const assert = require("node:assert/strict");
const { background, flush } = require("./helpers.cjs");
const { page, caseRoutes, item, folders } = require("./ui.cjs");
const { filing } = require("./filing.cjs");

async function compose(t, options = {}) {
  const { routes, ...rest } = options;
  return page(t, "popup_compose.html", {
    query: "?composeTabId=5",
    routes: { ...caseRoutes(), ...routes },
    setup: ({ browser }) => {
      const send = browser.runtime.sendMessage;
      browser.runtime.sendMessage = async (message) => {
        await send(message);
        if (message.type === "getComposeCaseState") return { state: null };
        return { ok: true };
      };
    },
    ...rest,
  });
}

test("manual case, folder, subject template and tags apply to the designated compose tab", async (t) => {
  const { $, window, sent, change, edits } = await compose(t, {
    local: {
      documentTags: ["Post"],
      subjectTemplate: "{{AKTE_ZEICHEN}} {{AKTE_KURZRUBRUM}} / {{AKTE_WEGEN}} ({{AKTE_ANWALT}})",
    },
  });
  await window.searchCases("Muster");
  $(".resultItem").click();
  await flush();
  assert.equal(edits.length, 0);
  $("#setSubjectButton").click();
  await flush();
  assert.deepEqual(edits, [[5, { subject: "123/26 Muster / Vertrag (Test)" }]]);
  $('[data-folder-id="child"]').click();
  change("#tagsSelect", "Post");
  await flush();
  $("#recommendCaseButtonAfterSend").click();
  await flush();
  const save = sent.at(-1);
  assert.equal(save.type, "saveToCaseAfterSend");
  assert.equal(save.composeTabId, 5);
  assert.equal(save.caseId, "A");
  assert.equal(save.chosenManually, true);
  assert.equal(save.selectedCaseFolderID, "child");
  assert.deepEqual(save.selectedTags, ["Post"]);
});

test("a changed subject clears the previous automatic selection", async (t) => {
  const draft = { subject: "Re: 123/26" };
  const { window, sent, $, msg } = await compose(t, { draft, routes: caseRoutes("123/26") });
  assert.equal(sent.at(-1).caseId, "A");
  assert.equal(sent.at(-1).chosenManually, false);
  draft.subject = "";
  await window.rerunDetectionIfChanged();
  // Detection waits for an unchanged input across two checks.
  assert.equal(sent.at(-1).type, "saveToCaseAfterSend");
  await window.rerunDetectionIfChanged();
  await flush();
  assert.equal(sent.at(-1).type, "clearSaveToCaseAfterSend");
  assert.equal($("#customizableLabel").textContent, msg("noSuggestion"));
});

test("party buttons highlight, move and reset the actual private address across To, CC and BCC", async (t) => {
  const draft = { to: ["private@example.org"] };
  const { $, window, edits } = await compose(t, { draft, routes: {
    "GET /v8/contacts/page?limit=5&q=private%40example.org": { items: [] },
    "GET /v1/cases/A/parties": [{ addressId: "p", involvementType: "Mandant" }],
    "GET /v2/contacts/p": { name: "Test", email: "work@example.org", emailHome: "private@example.org" },
  } });
  await window.searchCases("Muster");
  $(".resultItem").click();
  await flush();
  assert.ok($('[data-field="to"].active'));
  for (const field of ["cc", "bcc", "to"]) {
    $(`[data-field="${field}"]`).click();
    await flush();
    assert.ok($(`[data-field="${field}"].active`));
    assert.deepEqual(draft[field], ["private@example.org"]);
    assert.equal([...draft.to, ...draft.cc, ...draft.bcc].length, 1);
  }
  $(".resetRecipientsButton").click();
  await flush();
  assert.deepEqual(edits.at(-1), [5, { to: [], cc: [], bcc: [] }]);
  assert.equal($(".partyRecipientButtons .active"), null);
});

for (const action of ["confirm", "cancel", "switch case"]) {
  test(`template review dialog: ${action}`, async (t) => {
    const bg = background(t, {
      local: { emailTemplates: [{ id: 8, name: "Brief / Ä" }] },
      routes: {
        "GET /v6/templates/email/Brief%20%2F%20%C3%84/A": {
          subject: "Test", body: "Hi", to: "new@example.org", cc: "invalid", bcc: "private@example.org",
        },
      },
    });
    await bg.ctx.saveComposeCase({ composeTabId: 5 }, "A");
    await bg.browser.menus.onClicked.fire({ menuItemId: "vorlage-8" }, { id: 5 });
    const url = new URL(bg.windows[0].url);
    const { $, msg } = await page(t, "compose-review.html", {
      background: bg, query: url.search,
    });
    assert.deepEqual(await bg.browser.storage.session.get(url.searchParams.get("key")), {});
    assert.match($("#details").textContent, /old@example.org; new@example.org/);
    assert.match($("#details").textContent, /private@example.org/);
    assert.match($("#warning").textContent, /invalid/);
    assert.equal(bg.edits.length, 0);
    if (action === "switch case") await bg.ctx.saveComposeCase({ composeTabId: 5 }, "B");
    $(action === "cancel" ? "#close" : "#confirm").click();
    await flush();
    if (action === "confirm") {
      assert.deepEqual(bg.edits, [[5, {
        subject: "Test", body: "Hi", to: ["old@example.org", "new@example.org"],
        cc: [], bcc: ["private@example.org"],
      }]]);
    } else {
      assert.deepEqual(bg.edits, []);
      if (action === "switch case") assert.equal($("#warning").textContent, msg("reviewFailed"));
    }
  });
}

test("send-time warning and expired review cannot confirm a template", async (t) => {
  const warning = await page(t, "compose-review.html");
  assert.equal(warning.$("#heading").textContent, warning.msg("checkCaseBeforeSend"));
  assert.equal(warning.$("#confirm").hidden, true);
  const expired = await page(t, "compose-review.html", { query: "?key=templateReview:missing" });
  assert.equal(expired.$("#warning").textContent, expired.msg("reviewFailed"));
  assert.equal(expired.$("#confirm").hidden, true);
});

async function restored(t, { folderId = "child", local, automatic = false } = {}) {
  const bg = filing(t, {
    local: { documentTags: ["Post", "Other"], ...local },
    routes: { "GET /v3/cases/A/folders": folders },
  });
  const draft = { subject: "Re: 123/26" };
  bg.browser.compose.getComposeDetails = async () => ({ ...draft });
  await bg.ctx.saveComposeCase({
    composeTabId: 5, currentSelectedCase: item, chosenManually: !automatic,
    selectedTags: ["Post"], selectedCaseFolderID: folderId,
    signature: bg.ctx.getDetectionSignature(draft),
  }, item.id);
  const ui = await page(t, "popup_compose.html", {
    background: bg, query: "?composeTabId=5", routes: caseRoutes("123/26"),
  });
  return { ...ui, bg, draft };
}

test("reopening restores folder and tags; new subject cannot invalidate a manual choice", async (t) => {
  const { $, window, draft, bg, browser } = await restored(t);
  assert.equal($(".treeItem.selectedItem").dataset.folderId, "child");
  assert.deepEqual(Array.from($("#tagsSelect").selectedOptions, (o) => o.value), ["Post"]);
  draft.subject = "456/26";
  await window.rerunDetectionIfChanged();
  await window.rerunDetectionIfChanged();
  const [before] = await browser.compose.onBeforeSend.fire({ id: 5 }, draft);
  assert.ok(!before.cancel);
  await browser.compose.onAfterSend.fire({ id: 5 }, { messages: [{ id: 1, subject: draft.subject }] });
  assert.equal(bg.uploads()[0].caseId, "A");
  assert.equal(bg.uploads()[0].folderId, "child");
  assert.deepEqual(bg.calls.filter((c) => c.endpoint.endsWith("/tags")).map((c) => c.body.name), ["Post"]);
  assert.equal(await bg.ctx.getComposeCaseContext(5), null);
});

test("a removed folder is cleared in both the reopened popup and the pending filing", async (t) => {
  const { $, bg } = await restored(t, { folderId: "deleted" });
  assert.equal($(".treeItem.selectedItem"), null);
  const state = await bg.ctx.getComposeCaseContext(5);
  assert.equal(state.selectedCaseFolderID, null);
  assert.deepEqual(state.selectedTags, ["Post"]);
});

test("automatic selection is cleared in the background when a new subject has no match", async (t) => {
  const { window, draft, bg, browser } = await restored(t, { automatic: true });
  draft.subject = "";
  await window.rerunDetectionIfChanged();
  await window.rerunDetectionIfChanged();
  assert.equal(await bg.ctx.getComposeCaseContext(5), null);
  await browser.compose.onBeforeSend.fire({ id: 5 }, draft);
  await browser.compose.onAfterSend.fire({ id: 5 }, { messages: [{ id: 1 }] });
  assert.deepEqual(bg.uploads(), []);
});

for (const action of ["cancel", "suggestion", "confirm", "enter"]) {
  test(`compose rename: ${action} updates only the pending filename and closes on success`, async (t) => {
    const { $, bg, window, msg } = await restored(t, {
      local: { allowRename: true, closeComposePopupAfterSaveClick: true },
    });
    const close = t.mock.method(window, "close", () => {});
    $("#recommendCaseButtonAfterSend").click();
    await flush();
    assert.equal($("#filenameInput").value, "Re: 123/26.eml");
    const suggestion = $("#filenameSuggestion").textContent;
    assert.match(suggestion, /^\d{4}-\d\d-\d\d_\d\d-\d\d_Re: 123\/26\.eml$/);
    $("#filenameInput").value = "  File.eml  ";
    if (action === "enter") {
      $("#filenameInput").dispatchEvent(new window.KeyboardEvent("keypress", { key: "Enter" }));
    } else {
      $({ cancel: "#cancelRenameBtn", suggestion: "#useSuggestionBtn", confirm: "#confirmRenameBtn" }[action]).click();
    }
    await flush();
    const state = await bg.ctx.getComposeCaseContext(5);
    assert.equal($("#renameDialog").style.display, "none");
    assert.equal(state.customFilename, { cancel: null, suggestion, confirm: "File.eml", enter: "File.eml" }[action]);
    assert.equal(close.mock.callCount(), action === "cancel" ? 0 : 1);
    if (action === "cancel") assert.equal($("#feedback").textContent, msg("saveCancelledFeedback"));
    assert.deepEqual(bg.uploads(), []);
    close.mock.restore();
  });
}

test("rejected case update restores the previous filing and shows the reason", async (t) => {
  const { window, $, browser, bg } = await restored(t);
  const send = browser.runtime.sendMessage;
  browser.runtime.sendMessage = (message) => message.type === "saveToCaseAfterSend"
    ? Promise.resolve({ ok: false, error: "storage full" }) : send(message);
  assert.equal(await window.applySelectedCase({ ...item, id: "B", name: "Other" }, {}), false);
  assert.match($("#feedback").textContent, /storage full/);
  assert.match($("#customizableLabel").textContent, /Muster/);
  assert.equal((await bg.ctx.getComposeCaseContext(5)).caseData.id, "A");
});

test("each compose tab reuses its own popup association and removes only its own state", async (t) => {
  const { browser, windows } = background(t);
  const open = (id) => browser.composeAction.onClicked.fire({ id, windowId: id + 10 });
  const focused = [], closed = [];
  browser.windows.get = async () => ({ top: 0, left: 0, width: 1200 });
  browser.windows.update = async (id) => { focused.push(id); };
  browser.windows.remove = async (id) => { closed.push(id); };
  await open(5);
  await open(6);
  await open(5);
  await browser.tabs.onRemoved.fire(6);
  assert.deepEqual(focused, [1]);
  assert.deepEqual(closed, [2]);
  assert.deepEqual(await browser.storage.session.get(), { "composePopup:5": 1 });
  browser.windows.update = async () => { throw new Error("closed"); };
  await open(5);
  assert.deepEqual(windows.map((w) => new URL(w.url).searchParams.get("composeTabId")), ["5", "6", "5"]);
  assert.deepEqual(await browser.storage.session.get(), { "composePopup:5": 3 });
});
