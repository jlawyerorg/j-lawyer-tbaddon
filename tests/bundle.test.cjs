// SPDX-License-Identifier: AGPL-3.0-or-later
const test = require("node:test");
const assert = require("node:assert/strict");
const { create } = require("./helpers.cjs");
const { filing, bytes } = require("./filing.cjs");

async function bundle(t, saveMode, options, selectedTags = []) {
  const env = filing(t, options);
  const { browser, messages, sent } = env;
  await browser.menus.onClicked.fire({
    menuItemId: "mehrere_messages_zuordnen", selectedMessages: { messages },
  }, { id: 8 });
  // The onMessage listener starts the job in the background. Await its final
  // feedback instead of relying on the number of microtasks it needs.
  const done = Promise.withResolvers();
  const send = browser.runtime.sendMessage;
  browser.runtime.sendMessage = async (msg) => {
    await send(msg);
    done.resolve();
  };
  await browser.runtime.onMessage.fire({
    source: "popup_menu_bundle_save", type: "case", caseId: "A",
    selectedCaseFolderID: "child", selectedTags, saveMode,
  });
  await done.promise;
  assert.equal(sent.length, 1);
  assert.deepEqual(await browser.storage.local.get("selectedTags"), {});
  return env;
}

for (const [mode, extensions] of [
  ["full", ["eml"]], ["messageOnly", ["eml"]], ["attachmentsOnly", ["pdf"]], ["both", ["eml", "pdf"]],
]) {
  test(`bulk ${mode}: correct files, folder and tags for every document`, async (t) => {
    const { sent, calls, updates, uploads } = await bundle(t, mode, {}, ["Post", "Prüfen"]);
    assert.deepEqual(sent, [{ type: "success" }]);
    assert.deepEqual(uploads().map((u) => u.fileName.split(".").pop()), extensions);
    assert.equal(updates.length, mode === "attachmentsOnly" ? 0 : 1);
    for (const [i, upload] of uploads().entries()) {
      assert.equal(upload.caseId, "A");
      const id = `doc-${i + 1}`;
      assert.ok(calls.some((c) => c.endpoint.endsWith("/update") && c.body.id === id && c.body.folderId === "child"));
      assert.deepEqual(calls.filter((c) => c.endpoint.endsWith(`/${id}/tags`)).map((c) => c.body.name),
        ["Post", "Prüfen"]);
      if (extensions[i] === "eml") {
        assert.equal(atob(upload.base64content).includes(bytes.toString("base64")), mode === "full");
      } else {
        assert.equal(upload.base64content, bytes.toString("base64"));
      }
    }
  });
}

for (const [description, options] of [
  ["no attachments", { attachments: [] }],
  ["all excluded", { local: { excludedExtensions: "pdf" } }],
]) {
  for (const mode of ["both", "attachmentsOnly"]) {
    test(`bulk ${mode}: ${description}`, async (t) => {
      const { sent, uploads } = await bundle(t, mode, options);
      assert.equal(sent[0].type, mode === "both" ? "success" : "error");
      assert.equal(uploads().length, mode === "both" ? 1 : 0);
    });
  }
}

test("bulk filing continues after a failure and identifies the failed message in the final report", async (t) => {
  const { sent, uploads, updates } = await bundle(t, "full", {
    count: 12,
    routes: { [`PUT ${create}`]: ({ body }) => body.fileName.includes("Brief 3_")
      ? new Response("conflict", { status: 409 }) : { id: body.fileName } },
  });
  assert.equal(uploads().length, 12);
  assert.deepEqual(updates.map(([id]) => id), [1, 2, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  assert.equal(sent[0].type, "error");
  assert.match(sent[0].content, /1 von 12.*Brief 3.*409/);
  assert.doesNotMatch(sent[0].content, /Brief 12/);
});

test("bulk combined filing reports a rejected message even when its attachments succeed", async (t) => {
  const { sent, uploads, updates } = await bundle(t, "both", {
    routes: { [`PUT ${create}`]: ({ body }) => body.fileName.endsWith(".eml")
      ? new Response("denied", { status: 403 }) : { id: "pdf" } },
  });
  assert.deepEqual(uploads().map((u) => u.fileName.split(".").pop()), ["eml", "pdf"]);
  assert.equal(sent[0].type, "error");
  assert.match(sent[0].content, /Brief 1.*403/);
  assert.deepEqual(updates, []);
});

test("bulk save without a case fails before reading or uploading messages", async (t) => {
  const { ctx, calls, sent } = filing(t);
  await ctx.saveSelectedMessagesToCase({ caseId: "" });
  assert.equal(sent[0].type, "error");
  assert.deepEqual(calls, []);
});

test("bundle selection falls back to the active mail tab and shares only fields needed for suggestions", async (t) => {
  const { browser, messages, windows } = filing(t, { count: 2 });
  const click = () => browser.menus.onClicked.fire({ menuItemId: "mehrere_messages_zuordnen" });
  let selected = [];
  browser.mailTabs.getSelectedMessages = async () => ({ messages: selected });
  await click();
  assert.deepEqual(windows, []);
  selected = messages;
  await click();
  const replies = await browser.runtime.onMessage.fire({
    source: "popup_menu_bundle_save", type: "getBundleSaveMessages",
  });
  const response = replies.find(Boolean);
  assert.deepEqual(structuredClone(response.messages), messages.map(({ id, author, subject }) => ({ id, author, subject })));
  browser.windows.update = async () => {};
  await click();
  assert.equal(windows.length, 1);
  await browser.windows.onRemoved.fire(1);
  await click();
  assert.equal(windows.length, 2);
});
