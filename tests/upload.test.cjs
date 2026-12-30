// SPDX-License-Identifier: AGPL-3.0-or-later
const test = require("node:test");
const assert = require("node:assert/strict");
const { login, create } = require("./helpers.cjs");
const { filing, mail, bytes } = require("./filing.cjs");

for (const [description, headers] of [
  ["double quotes", 'Content-Type: multipart/mixed; boundary="mixed42"'],
  ["single quotes", "Content-Type: multipart/mixed; boundary='mixed42'"],
  ["no quotes", "Content-Type: multipart/mixed; boundary=mixed42"],
  ["a folded header and misleading subject",
    "Subject: Example boundary=irrelevant\r\nContent-Type: multipart/mixed;\r\n BOUNDARY = mixed42; charset=utf-8"],
]) {
  test(`message-only upload removes attachment data with ${description}`, async (t) => {
    const { browser, messageOnly, uploads } = filing(t);
    const raw = mail(headers);
    browser.messages.getRaw = async () => raw;
    assert.equal((await messageOnly()).ok, true);
    assert.equal(atob(uploads()[0].base64content), raw.replace(
      bytes.toString("base64"), "This attachment has been removed\r\n",
    ));
  });
}

test("full filing preserves all bytes, original date, existing metadata and message tags", async (t) => {
  const { full, browser, calls, uploads, messages, updates, deleted, tags, sent } = filing(t, {
    local: { selectedTags: ["Post", "Prüfen"], excludedExtensions: "pdf", moveToTrash: true },
  });
  const raw = mail() + "\x00\xff";
  browser.messages.getRaw = async () => raw;
  await full();
  const [upload] = uploads();
  assert.equal(atob(upload.base64content), raw);
  assert.equal(upload.caseId, "A");
  assert.equal(upload.fileName, "2026-01-02_09-30_a_example.orgBrief 1.eml");
  const auth = Buffer.from(`${login.username}:${login.password}`).toString("base64");
  assert.ok(calls.every(({ headers }) => headers.get("Authorization") === `Basic ${auth}`));
  const metadata = calls.find((c) => c.endpoint.endsWith("/update-metadata")).body;
  assert.equal(metadata.creationDate, messages[0].date.toISOString());
  assert.equal(metadata.version, 3);
  assert.equal(metadata.size, 123);
  assert.deepEqual(calls.filter((c) => c.endpoint.endsWith("/tags")).map((c) => c.body.name),
    ["Post", "Prüfen"]);
  assert.equal(tags.length, 1);
  assert.equal(tags[0].tag, "veraktet");
  assert.deepEqual(updates, [[1, { tags: ["important", "veraktet"] }]]);
  assert.deepEqual(deleted, [1]);
  assert.deepEqual(sent, [{ type: "success" }]);
  assert.deepEqual(await browser.storage.local.get("selectedTags"), {});
});

test("existing custom Thunderbird tag key is reused once, no deletion by default", async (t) => {
  const { full, tags, messages, updates, deleted, uploads } = filing(t, {
    tags: [{ tag: "veraktet", key: "existing" }],
  });
  messages[0].tags.push("existing");
  await full("Ärger:1/2.EML");
  assert.equal(uploads()[0].fileName, "Ärger_1_2.EML");
  assert.equal(tags.length, 1);
  assert.deepEqual(updates, [[1, { tags: ["important", "existing"] }]]);
  assert.deepEqual(deleted, []);
});

test("combined save passes the chosen folder, preserves tags for the attachments and defers feedback", async (t) => {
  const { browser, uploads, sent, calls } = filing(t, { local: { selectedTags: ["A"] } });
  const [result] = await browser.runtime.onMessage.fire({
    source: "popup", type: "saveMessageForCombined", messageId: 1, caseId: "A",
    selectedCaseFolderID: "child", customFilename: "Brief",
  });
  assert.equal(result.ok, true);
  assert.equal(uploads()[0].folderId, "child");
  assert.equal(uploads()[0].fileName, "Brief.eml");
  assert.deepEqual(calls.find((c) => c.endpoint.endsWith("/update")).body, { id: "doc-1", folderId: "child" });
  assert.deepEqual((await browser.storage.local.get("selectedTags")).selectedTags, ["A"]);
  assert.deepEqual(sent, []);
});

test("missing case prevents combined upload", async (t) => {
  const { browser, calls } = filing(t);
  const [result] = await browser.runtime.onMessage.fire({
    source: "popup", type: "saveMessageForCombined", messageId: 1, caseId: " ",
  });
  assert.equal(result.ok, false);
  assert.deepEqual(calls, []);
});

for (const mode of ["full", "messageOnly"]) {
  test(`${mode}: duplicate .eml name prevents upload, tagging and deletion`, async (t) => {
    const env = filing(t, { local: { moveToTrash: true } });
    env.documents.push({ name: "demo.eml" });
    await env[mode]("demo");
    assert.deepEqual(env.uploads(), []);
    assert.deepEqual(env.deleted, []);
    assert.deepEqual(env.updates, []);
    assert.equal(env.sent[0].type, "error");
  });
}

for (const status of [401, 403, 409, 500, "offline", "invalid JSON"]) {
  test(`failed upload (${status}) never tags or deletes the original`, async (t) => {
    const { full, deleted, updates, sent, calls } = filing(t, {
      local: { moveToTrash: true, selectedTags: ["Post"] },
      routes: { [`PUT ${create}`]: () => {
        if (status === "offline") throw new TypeError("offline");
        if (status === "invalid JSON") return new Response("bad json");
        return new Response("server detail", { status });
      } },
    });
    await full("Brief");
    assert.deepEqual(deleted, []);
    assert.deepEqual(updates, []);
    assert.equal(calls.filter((c) => c.method === "PUT").length, 1);
    assert.deepEqual(sent.map((s) => s.type), ["error"]);
    if (typeof status === "number") {
      assert.match(sent[0].content, new RegExp(`HTTP ${status}.*Brief\\.eml.*server detail`));
    }
  });
}
