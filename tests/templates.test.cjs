// SPDX-License-Identifier: AGPL-3.0-or-later
const test = require("node:test");
const assert = require("node:assert/strict");
const { background, scripts, login } = require("./helpers.cjs");

const currentDate = new Date(2026, 0, 5, 9, 3);
const emailDate = new Date(2025, 11, 24, 16, 8);
for (const [description, file, template, expected] of [
  ["default", "A.v2.pdf", "", "2026-01-05_09-03_A.v2.pdf"],
  ["original date", "Brief.eml", "{{EMAIL_DATETIME}}_{{SUBJECT}}", "2025-12-24_16-08_Brief.eml"],
  ["author", "A.eml", "{{AUTHOR}}_{{CURRENT_DATE}}", "a_b_2026-01-05.eml"],
  ["repeated placeholder", "A.pdf", "{{ORIGINAL_NAME}}_{{ORIGINAL_NAME}}{{EXT}}", "A_A.pdf"],
  ["explicit extension", "A.pdf", "{{ORIGINAL_NAME}}.txt", "A.txt"],
  ["no extension", "A", "{{EMAIL_DATE}} {{EMAIL_TIME}} {{CURRENT_TIME}}", "2025-12-24 16-08 09-03"],
  ["special characters", "Ä/Ö:Test?.pdf", "{{ORIGINAL_NAME}}{{EXT}}", "Ä_Ö_Test_.pdf"],
  ["empty result", "A", "{{EXT}}", "A"],
]) {
  test(`filename template: ${description}`, (t) => {
    const { ctx } = scripts(t, ["filename-template.js"]);
    assert.equal(ctx.FilenameTemplate.buildSuggestedFilename(file, {
      template, currentDate, emailDate, author: "a@b",
    }), expected);
  });
}

test("fixed recipients respect quoted commas, invalid entries and cross-field deduplication", async (t) => {
  const { ctx } = background(t);
  const recipients = await ctx.resolveTemplateRecipients({
    to: '"Test, Anne" <a@example.org>; invalid, b@example.org',
    cc: "A@example.org", bcc: "c@example.org",
  }, "A", login);
  assert.deepEqual([...recipients.unresolved], ["invalid"]);
  const merged = ctx.mergeTemplateRecipients({ cc: ["B@example.org"] }, recipients);
  assert.deepEqual(structuredClone(merged), {
    to: ['"Test, Anne" <a@example.org>'], cc: ["B@example.org"], bcc: ["c@example.org"],
  });
});

test("role placeholders resolve all clients, cache contacts and flag missing addresses", async (t) => {
  const { ctx, calls } = background(t, { routes: {
    "GET /v1/cases/party/types": [{ name: "Mandant", placeHolder: "MANDANT" }],
    "GET /v1/cases/A/parties": [1, 2, 3].map((addressId) => ({ addressId, involvementType: "Mandant" })),
    "GET /v2/contacts/1": { company: "Test, GmbH", email: "one@example.org", emailHome: "home@example.org" },
    "GET /v2/contacts/2": { firstName: "Max", name: "Test", emailMisc: "two@example.org" },
    "GET /v2/contacts/3": { name: "Unbekannt" },
  } });
  const result = await ctx.resolveTemplateRecipients({
    to: "{{MANDANT_EMAIL}}", cc: "{{RSV_EMAIL}}", bcc: "{{MANDANT_EMAIL}}",
  }, "A", login);
  assert.deepEqual([...result.to], ['"Test, GmbH" <one@example.org>', "Max Test <two@example.org>"]);
  assert.deepEqual(result.to, result.bcc);
  assert.equal(result.cc.length, 0);
  assert.deepEqual([...result.unresolved], ["Mandant Unbekannt", "{{RSV_EMAIL}}"]);
  assert.equal(calls.length, 5);
});

test("failed recipient lookup opens a warning without silently editing the draft", async (t) => {
  const { ctx, browser, windows, edits } = background(t, {
    local: { emailTemplates: [{ id: 1, name: "Test" }] },
    routes: {
      "GET /v6/templates/email/Test/A": { subject: "Test", body: "Hi", to: "{{MANDANT_EMAIL}}" },
      "GET /v1/cases/party/types": [],
      "GET /v1/cases/A/parties": () => new Response("", { status: 403 }),
    },
  });
  await ctx.saveComposeCase({ composeTabId: 5 }, "A");
  await browser.menus.onClicked.fire({ menuItemId: "vorlage-1" }, { id: 5 });
  const key = new URL(windows[0].url).searchParams.get("key");
  const review = (await browser.storage.session.get(key))[key];
  assert.match(review.warnings[0], /403/);
  assert.deepEqual(review.recipients.to, ["old@example.org"]);
  assert.deepEqual(edits, []);
});

for (const [isPlainText, mimeType, body, expected] of [
  [true, "text/plain", "Hello\\nWorld {{CURSOR}}", "Hello\nWorld\n\n-- Signature"],
  [true, "text/html", "<p>Hello<br>World</p>", "Hello\nWorld\n\n-- Signature"],
  [false, "text/plain", "Hello\\nWorld", "Hello<br>World<br><br>-- Signature"],
  [false, "text/html", "<b>Hello</b>", "<b>Hello</b><br><br>-- Signature"],
]) {
  test(`insert ${mimeType} into ${isPlainText ? "plain" : "HTML"} draft with signature`, async (t) => {
    const { ctx, edits } = background(t, { draft: { isPlainText, body: "old\n-- Signature" } });
    await ctx.insertTemplate(4, { subject: "New", body }, mimeType);
    assert.deepEqual(edits, [[4, { subject: "New", body: expected }]]);
  });
}

test("review rejects edits to subject or recipients made after opening the dialog", async (t) => {
  const { ctx, edits } = background(t);
  for (const change of [{ subject: "Other" }, { existing: { to: [], cc: [], bcc: [] } }]) {
    const review = {
      subject: "Draft", existing: { to: ["old@example.org"], cc: [], bcc: [] }, ...change,
    };
    await assert.rejects(ctx.insertTemplate(1, { body: "Test" }, "text/plain", review), /geändert/);
  }
  assert.deepEqual(edits, []);
});

test("document menu attaches exact bytes only to the matching compose tab", async (t) => {
  const { ctx, browser, calls } = background(t, { routes: {
    "GET /v1/cases/A/documents": [{ id: "1", name: "Test.pdf" }],
    "GET /v3/cases/A/folders": { id: "root", children: [null, { id: "child" }] },
    "GET /v1/cases/document/1/content": { base64content: "AH+A/w==" },
  } });
  await ctx.saveComposeCase({ composeTabId: 1 }, "A");
  await ctx.loadComposeCaseDocuments(1, "A", login);
  assert.equal((await ctx.getComposeCaseContext(1)).folders.children.length, 1);
  const attached = [];
  browser.compose.addAttachment = async (id, { file }) => {
    attached.push([id, file.name, [...new Uint8Array(await file.arrayBuffer())]]);
  };
  const click = (id) => browser.menus.onClicked.fire({ menuItemId: "dokument-1" }, { id });
  await click(2);
  assert.equal(calls.length, 2);
  await click(1);
  assert.deepEqual(attached, [[1, "Test.pdf", [0, 127, 128, 255]]]);
});
