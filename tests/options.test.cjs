// SPDX-License-Identifier: AGPL-3.0-or-later
const test = require("node:test");
const assert = require("node:assert/strict");
const { flush, login } = require("./helpers.cjs");
const { page } = require("./ui.cjs");

test("settings restore stored values and persist normalized server, templates, switches and filters", async (t) => {
  const { browser, $, change, msg } = await page(t, "options.html", {
    local: { subjectTemplate: "old", moveToTrash: true },
  });
  assert.equal($("#username").value, login.username);
  assert.equal($("#password").value, login.password);
  assert.equal($("#subjectTemplate").value, "old");
  assert.equal($("#moveToTrash").checked, true);
  assert.equal($("#excludeSmallImagesMaxKb").value, "20");
  const requests = [];
  browser.permissions.request = async ({ origins }) => { requests.push(...origins); return true; };
  change("#serverAddress", "  http://example.invalid:8080///  ");
  change("#username", "other");
  change("#password", "new");
  change("#filenameTemplate", "{{EMAIL_DATE}}");
  change("#subjectTemplate", "{{AKTE_ZEICHEN}}");
  change("#excludedExtensions", " .P7S ; vCf, PDF ");
  change("#excludeSmallImagesMaxKb", "32");
  const switches = ["moveToTrash", "allowRename", "performOcr", "closeComposePopupAfterSaveClick", "excludeSmallImages"];
  for (const key of switches) $(`#${key}`).click();
  $("#saveButton").click();
  await flush();
  const { lastUpdate, ...saved } = await browser.storage.local.get();
  assert.deepEqual(requests, ["http://*/*"]);
  assert.deepEqual(saved, {
    serverAddress: "http://example.invalid:8080", username: "other", password: "new",
    moveToTrash: false, allowRename: true, performOcr: true, closeComposePopupAfterSaveClick: true,
    subjectTemplate: "{{AKTE_ZEICHEN}}", filenameTemplate: "{{EMAIL_DATE}}",
    excludedExtensions: "p7s, vcf, pdf", excludeSmallImages: true, excludeSmallImagesMaxKb: 32,
  });
  assert.equal($("#saveButton").value, msg("savedButtonValue"));
});

for (const error of [false, true]) {
  test(`server permission ${error ? "error" : "denied"} leaves settings unchanged`, async (t) => {
    const { $, browser, alerts, msg } = await page(t, "options.html");
    const before = await browser.storage.local.get();
    browser.permissions.request = async () => {
      if (error) throw new Error("invalid origin");
      return false;
    };
    $("#password").value = "new";
    $("#saveButton").click();
    await flush();
    assert.deepEqual(await browser.storage.local.get(), before);
    assert.deepEqual(alerts, [error ? msg("invalidServerAddress", ["invalid origin"]) : msg("serverPermissionDenied")]);
  });
}

test("only HTTP and HTTPS produce valid permission origins", async (t) => {
  const { window } = await page(t, "options.html");
  for (const invalid of ["", "broken", "file:///test", "ftp://example.invalid"]) {
    assert.deepEqual([...window.getPermissionOriginsForServer(invalid)], []);
  }
  assert.deepEqual([...window.getPermissionOriginsForServer("https://example.invalid:443/")], ["https://*/*"]);
});

test("missing server access blocks explicit case search and shows a warning", async (t) => {
  const { $, window, calls, msg } = await page(t, "popup.html", {
    setup: ({ browser }) => { browser.permissions.contains = async () => false; },
  });
  await window.searchCases("Test");
  assert.equal($("#feedback").textContent, msg("serverPermissionMissingFeedback"));
  assert.deepEqual(calls, []);
});

test("log renders untrusted values as plain text and can be cleared", async (t) => {
  const { $, browser, alerts, msg, document, window } = await page(t, "options.html", {
    local: { activityLog: [{ timestamp: "2026-01-02", action: "<b>message</b>", details: { id: 5 } }] },
  });
  const log = document.implementation.createHTMLDocument();
  window.open = () => ({ document: log });
  $("#viewLogButton").click();
  await flush();
  assert.equal(log.querySelector("b"), null);
  assert.equal(log.querySelectorAll("td")[1].textContent, "<b>message</b>");
  $("#clearLogButton").click();
  await flush();
  assert.deepEqual(await browser.storage.local.get("activityLog"), {});
  $("#viewLogButton").click();
  await flush();
  assert.deepEqual(alerts, [msg("activityLogCleared"), msg("noActivityLogged")]);
});
