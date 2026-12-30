// SPDX-License-Identifier: AGPL-3.0-or-later
const test = require("node:test");
const assert = require("node:assert/strict");
const { flush, login } = require("./helpers.cjs");
const { page, item, search, caseRoutes } = require("./ui.cjs");
const { pdf } = require("./filing.cjs");

for (const file of ["popup.html", "popup_compose.html", "popup_menu_bundle_save.html", "cal.html"]) {
  test(`${file}: search encodes terms, merges reference results and avoids duplicates`, async (t) => {
    const query = "Müller & 123/26";
    const reference = { ...item, id: "B", name: "Other", archived: true };
    const { window, document, $, calls, change } = await page(t, file, {
      local: { users: [], eventCalendars: [] },
      routes: search(query, [item], [{ ...item, name: "Duplicate" }, reference], file !== "cal.html"),
    });
    change("#searchInput", "ab", "input");
    assert.match($("#resultsList").textContent, /3/);
    assert.equal(calls.length, 0);
    change("#searchInput", "", "input");
    assert.equal($("#resultsList").style.display, "none");
    await window.searchCases(query);
    assert.equal(calls.length, 2);
    const results = document.querySelectorAll(".resultItem");
    assert.equal(results.length, 2);
    assert.match(results[0].textContent, /Muster/);
    assert.match(results[1].textContent, /Other/);
    if (file !== "cal.html") assert.ok(results[1].querySelector(".archivedBadge"));
  });
}

test("inbox search handles empty results, server failure and a failed reference lookup", async (t) => {
  const { window, $, msg } = await page(t, "popup.html", {
    routes: {
      ...search("none", []),
      ...search("fail", () => new Response(null, { status: 500 })),
      ...search("partial", [item], () => new Response(null, { status: 404 })),
    },
  });
  await window.searchCases("none");
  assert.equal($("#resultsList").textContent, msg("noResultsFound"));
  await window.searchCases("fail");
  assert.equal($("#resultsList").textContent, msg("searchError"));
  await window.searchCases("partial");
  assert.equal($(".resultItem").dataset.id, item.id);
});

test("inbox selects a result by keyboard and reactivates an archived case without losing fields", async (t) => {
  const archived = { ...item, archived: 1, custom1: "keep" };
  const { window, $, document, calls, msg } = await page(t, "popup.html", {
    routes: {
      ...caseRoutes(), "GET /v1/cases/A": archived, "GET /v2/cases/A": archived,
      "PUT /v2/cases/update": ({ body }) => body,
    },
  });
  assert.equal(document.activeElement, $("#searchInput"));
  await window.searchCases("Muster");
  for (const key of ["ArrowDown", "Enter"]) document.dispatchEvent(new window.KeyboardEvent("keydown", { key }));
  await flush();
  assert.match($("#customizableLabel").textContent, /123\/26: Muster/);
  $("#archivedCaseNotice button").click();
  await flush();
  assert.deepEqual(calls.at(-1).body, { ...archived, archived: 0 });
  assert.equal($("#archivedCaseNotice").textContent, msg("caseReactivatedFeedback"));
  assert.equal(await window.loadCaseArchivedState("A", login), false);
});

async function inbox(t, local = {}) {
  const env = await page(t, "popup.html", {
    local, routes: caseRoutes(), setup: ({ browser }) => {
      browser.messages.listAttachments = async () => [pdf];
    },
  });
  await env.window.searchCases("Muster");
  env.$(".resultItem").click();
  await flush();
  return env;
}

for (const [button, type] of [
  ["recommendCaseButton", "case"], ["saveOnlyMessageButton", "saveMessageOnly"],
  ["saveAttachmentsButton", "saveAttachments"],
]) {
  test(`inbox ${button} forwards the message, folder and sorted tag selection`, async (t) => {
    const { $, document, change, sent, browser } = await inbox(t, { documentTags: ["Z", "A", "A"] });
    assert.deepEqual(Array.from($("#tagsSelect").options, (o) => o.value), ["A", "Z"]);
    change("#tagsSelect", "Z");
    assert.deepEqual((await browser.storage.local.get("selectedTags")).selectedTags, ["Z"]);
    const folders = document.querySelectorAll(".treeItem");
    assert.deepEqual(Array.from(folders, (el) => el.firstChild.textContent), ["Akte", "A", "Post", "Z"]);
    folders[2].click();
    assert.equal($(".selectedItem"), folders[2]);
    $(`#${button}`).click();
    await flush();
    assert.equal(sent.length, 1);
    const { caseId, selectedCaseFolderID, messageId, source } = sent[0];
    assert.equal(sent[0].type, type);
    assert.deepEqual({ caseId, selectedCaseFolderID, messageId, source },
      { caseId: "A", selectedCaseFolderID: "child", messageId: 1, source: "popup" });
    await browser.runtime.onMessage.fire({ type: "error", content: "offline" });
    assert.match($("#feedback").textContent, /offline/);
  });
}

test("inbox auto-selects an exact subject, clearing the selection when the message changes", async (t) => {
  const { $, window, sent, msg } = await page(t, "popup.html", {
    routes: caseRoutes("123/26"), messages: [{ id: 1, subject: "Re: 123/26" }, { id: 2, subject: "" }],
  });
  assert.match($("#customizableLabel").textContent, /123\/26/);
  await window.handleDisplayedMessageId(2);
  $("#recommendCaseButton").click();
  await flush();
  assert.equal($("#feedback").textContent, msg("noMatchingFileNumberFeedback"));
  assert.deepEqual(sent, []);
});

test("combined save stops before attachment upload if message upload fails", async (t) => {
  const { $, browser, sent } = await inbox(t);
  const send = browser.runtime.sendMessage;
  browser.runtime.sendMessage = async (message) => {
    await send(message);
    return { ok: false, error: "conflict" };
  };
  $("#saveBothButton").click();
  await flush();
  assert.deepEqual(sent.map((s) => s.type), ["saveMessageForCombined"]);
  assert.match($("#feedback").textContent, /conflict/);
});

test("rename dialog cancels, accepts typed names and reopens with a fresh suggestion", async (t) => {
  const { $, sent, msg } = await inbox(t, { allowRename: true, filenameTemplate: "Neu_{{SUBJECT}}{{EXT}}" });
  for (const action of ["cancelRenameBtn", "confirmRenameBtn", "useSuggestionBtn"]) {
    $("#recommendCaseButton").click();
    await flush();
    assert.equal($("#renameDialog").style.display, "flex");
    $("#filenameInput").value = "  Custom  ";
    $(`#${action}`).click();
    await flush();
    assert.equal($("#renameDialog").style.display, "none");
    if (action === "cancelRenameBtn") {
      assert.equal($("#feedback").textContent, msg("saveCancelledFeedback"));
      assert.equal(sent.length, 0);
    }
  }
  assert.deepEqual(sent.map((s) => s.customFilename), ["Custom", "Neu_nachricht.eml"]);
});

test("inbox skips filtered attachments and explains the exclusion", async (t) => {
  const { $, sent, msg } = await inbox(t, { excludedExtensions: ".PDF" });
  $("#saveAttachmentsButton").click();
  await flush();
  assert.equal($("#feedback").textContent, msg("allAttachmentsExcludedFeedback"));
  assert.deepEqual(sent, []);
});

function refreshRoutes() {
  return {
    "GET /v7/configuration/optiongroups/document.tags": [{ value: "Post" }],
    "GET /v4/calendars/list/test": ["EVENT", "RESPITE", "FOLLOWUP"].map((eventType) => ({
      id: eventType, displayName: "Test", eventType,
    })),
    "GET /v6/security/users": [{ displayName: "Alex", userName: "alex" }],
    "GET /v6/templates/email": [{ name: "Z" }, { name: "A" }],
  };
}

for (const file of ["popup.html", "popup_compose.html", "popup_menu_bundle_save.html"]) {
  test(`${file}: manual refresh populates calendar groups, users, sorted templates and tags`, async (t) => {
    const { $, browser, msg, calls } = await page(t, file, { routes: refreshRoutes() });
    assert.equal(calls.length, 0);
    $("#updateDataButton").click();
    await flush();
    const values = await browser.storage.local.get();
    assert.deepEqual(values.users, [{ displayName: "Alex", principalId: "alex" }]);
    assert.deepEqual(values.emailTemplates.map((entry) => entry.name), ["A", "Z"]);
    assert.deepEqual(values.documentTags, ["Post"]);
    assert.deepEqual([values.eventCalendars, values.respiteCalendars, values.followUpCalendars]
      .map((group) => group[0].id), ["EVENT", "RESPITE", "FOLLOWUP"]);
    assert.equal($("#feedback").textContent, msg("dataUpdatedFeedback"));
  });

  test(`${file}: failed daily sync keeps the old tag list and retries on refresh`, async (t) => {
    const routes = refreshRoutes();
    const key = "GET /v7/configuration/optiongroups/document.tags";
    routes[key] = () => new Response(null, { status: 503 });
    const { $, browser, calls, msg } = await page(t, file, {
      local: { lastUpdate: "2020-01-01", documentTags: ["Cached"] }, routes,
    });
    const cache = () => browser.storage.local.get(["lastUpdate", "documentTags"]);
    assert.deepEqual(await cache(), { lastUpdate: "2020-01-01", documentTags: ["Cached"] });
    assert.equal($("#feedback").style.color, "red");
    assert.equal(calls.length, 4);
    routes[key] = [{ value: "Post" }];
    $("#updateDataButton").click();
    await flush();
    assert.equal(calls.length, 8);
    assert.deepEqual(await cache(), {
      lastUpdate: new Date().toISOString().slice(0, 10), documentTags: ["Post"],
    });
    assert.equal($("#feedback").textContent, msg("dataUpdatedFeedback"));
  });

  test(`${file}: missing permission blocks refresh and removes the progress bar`, async (t) => {
    const { $, calls, msg } = await page(t, file, {
      local: { lastUpdate: null },
      setup: ({ browser }) => { browser.permissions.contains = async () => false; },
    });
    assert.equal($("#progressBar").style.display, "none");
    assert.equal($("#feedback").textContent, msg("serverPermissionMissingFeedback"));
    assert.deepEqual(calls, []);
  });
}

test("bundle dialog maps all four buttons to their respective modes and resets stale folders", async (t) => {
  const { window, $, sent, change, msg } = await page(t, "popup_menu_bundle_save.html", {
    routes: caseRoutes(), local: { documentTags: ["Post"] },
  });
  $("#recommendCaseButton").click();
  assert.equal($("#feedback").textContent, msg("selectCaseFirstFeedback"));
  await window.selectBundleCase(item, login);
  $(".treeItem").click();
  await window.selectBundleCase(item, login);
  change("#tagsSelect", "Post");
  const modes = ["full", "messageOnly", "attachmentsOnly", "both"];
  for (const mode of modes) $(`[data-save-mode="${mode}"]`).click();
  await flush();
  const requests = sent.filter((s) => s.type === "case");
  assert.deepEqual(requests.map((s) => s.saveMode), modes);
  for (const request of requests) {
    assert.equal(request.caseId, "A");
    assert.equal(request.selectedCaseFolderID, null);
    assert.deepEqual(request.selectedTags, ["Post"]);
  }
});

for (const [label, subjects, match] of [
  ["same case", ["123/26", "Re: 123/26"], true],
  ["different cases", ["123/26", "456/26"], false],
  ["missing number", ["123/26", ""], false],
  ["more than ten", Array(11).fill("123/26"), false],
]) {
  test(`bundle case suggestion: ${label}`, async (t) => {
    const { $, calls } = await page(t, "popup_menu_bundle_save.html", {
      routes: { ...caseRoutes("123/26"), ...search("456/26", [{ id: "B", fileNumber: "456/26" }]) },
      setup: ({ browser }) => {
        browser.runtime.sendMessage = async () => ({ messages: subjects.map((subject) => ({ subject })) });
      },
    });
    assert.equal($("#customizableLabel").textContent.includes("123/26"), match);
    if (subjects.length > 10) assert.deepEqual(calls, []);
  });
}
