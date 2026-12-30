// SPDX-License-Identifier: AGPL-3.0-or-later
const test = require("node:test");
const assert = require("node:assert/strict");
const { scripts, create } = require("./helpers.cjs");
const { filing, credentials, pdf, bytes } = require("./filing.cjs");

const image = {
  name: "logo.png", contentType: "image/png", size: 1024, partName: "1.3",
  headers: { "content-disposition": ['inline; filename="logo.png"'] },
};

for (const [description, attachment, excluded] of [
  ["below limit", image, true],
  ["exact threshold", { ...image, size: 2048 }, false],
  ["above limit", { ...image, size: 2049 }, false],
  ["unknown size", { ...image, size: undefined }, false],
  ["zero size", { ...image, size: 0 }, false],
  ["image by extension", { name: "TEST.JPG", size: 12 }, true],
  ["image by MIME type", { contentType: "IMAGE/WEBP", size: 99 }, true],
  ["small PDF", pdf, false],
  ["excluded extension", { name: "a.b.P7S" }, true],
  ["extension in middle of name", { name: "a.p7s.pdf" }, false],
]) {
  test(`attachment filter: ${description}`, async (t) => {
    const { ctx } = scripts(t, ["attachment-filter.js"], {
      local: { excludeSmallImages: true, excludeSmallImagesMaxKb: 2, excludedExtensions: " .P7s; xml, .sig " },
    });
    const settings = await ctx.loadAttachmentExclusionSettings();
    assert.deepEqual([...settings.extensions], ["p7s", "xml", "sig"]);
    assert.equal(Boolean(ctx.getAttachmentExclusionReason(attachment, settings)), excluded);
  });
}

test("disabled filter keeps small images, enabling it uses the 20 KB default", async (t) => {
  const { ctx, browser } = scripts(t, ["attachment-filter.js"]);
  const settings = await ctx.loadAttachmentExclusionSettings();
  assert.equal(ctx.getAttachmentExclusionReason(image, settings), null);
  await browser.storage.local.set({ excludeSmallImages: true });
  assert.equal((await ctx.loadAttachmentExclusionSettings()).maxImageBytes, 20480);
});

for (const [reason, attachments] of [["noAttachments", []], ["allExcluded", [image]]]) {
  test(`attachment-only save: ${reason} has distinct feedback and no upload`, async (t) => {
    const { files, calls, sent, browser } = filing(t, {
      attachments, local: { excludeSmallImages: true },
    });
    const result = await files();
    assert.equal(result.skippedReason, reason);
    assert.equal(result.uploaded, 0);
    assert.deepEqual(calls, []);
    assert.equal(sent[0].type, "error");
    if (attachments.length) {
      assert.equal(sent[0].content, browser.i18n.getMessage("allAttachmentsExcludedFeedback"));
    }
  });
}

test("server and local collisions increment the suffix before the last extension", async (t) => {
  const file = { ...pdf, name: "A/B.v1.pdf" };
  const { files, uploads, documents } = filing(t, { attachments: [file, { ...file, partName: "1.4" }] });
  documents.push({ name: "2026-01-02_09-30_A_B.v1.pdf" });
  assert.equal((await files()).uploaded, 2);
  assert.deepEqual(uploads().map((u) => u.fileName),
    ["2026-01-02_09-30_A_B.v1_1.pdf", "2026-01-02_09-30_A_B.v1_2.pdf"]);
});

test("nested inline file uses selected message, skips text and duplicate regular attachment", async (t) => {
  const { files, calls, uploads, browser } = filing(t, { count: 2, local: { selectedTags: ["Post"] } });
  const reads = [];
  browser.messages.getFull = async (id) => {
    reads.push(id);
    return { parts: [pdf, { contentType: "message/rfc822", parts: [
      { contentType: "text/plain", body: "text" }, { contentType: "text/html", body: "<p>text</p>" }, image,
    ] }] };
  };
  browser.messages.getAttachmentFile = async (id, part) => {
    reads.push([id, part]);
    return new Blob([part === pdf.partName ? bytes : "PNG"]);
  };
  assert.equal((await files(2)).uploaded, 2);
  assert.deepEqual(reads, [[2, "1.2"], 2, [2, "1.3"]]);
  assert.deepEqual(uploads().map((u) => u.base64content), [bytes.toString("base64"), btoa("PNG")]);
  assert.deepEqual(calls.filter((c) => c.endpoint.endsWith("/tags")).map((c) => c.endpoint),
    ["/v5/cases/documents/doc-1/tags", "/v5/cases/documents/doc-2/tags"]);
});

test("excluded images must not reappear via the MIME fallback", async (t) => {
  const { files, uploads, browser } = filing(t, {
    attachments: [pdf, image], local: { excludeSmallImages: true },
  });
  browser.messages.getFull = async () => ({ parts: [image, pdf] });
  await files();
  assert.equal(uploads().length, 1);
  assert.match(uploads()[0].fileName, /Brief\.pdf$/);
});

test("raw MIME fallback retrieves binary data when the attachment API fails", async (t) => {
  const { ctx, browser, uploads } = filing(t);
  browser.messages.getAttachmentFile = async () => { throw new Error("not listed"); };
  browser.messages.getFull = async () => ({ parts: [{ contentType: "text/plain" }, pdf] });
  const result = await ctx.sendAllMimePartsToServer(...credentials, [], [], 1);
  assert.equal(result.uploaded, 1);
  assert.equal(uploads()[0].base64content, bytes.toString("base64"));
});

test("raw fallback distinguishes same-named parts by zero-based position inside the message wrapper", async (t) => {
  const { ctx, browser, uploads } = filing(t);
  const data = ["first", "second"];
  browser.messages.getRaw = async () => [
    'Content-Type: multipart/mixed; boundary="demo"', "",
    ...data.flatMap((text) => [
      "--demo", "Content-Type: application/pdf", 'Content-Disposition: attachment; filename="Brief.pdf"',
      "Content-Transfer-Encoding: base64", "", btoa(text),
    ]),
    "--demo--", "",
  ].join("\r\n");
  browser.messages.getAttachmentFile = async () => { throw new Error("not listed"); };
  browser.messages.getFull = async () => ({
    contentType: "message/rfc822",
    parts: [{ contentType: "multipart/mixed", parts: [{ ...pdf, partName: "1.1" }, pdf] }],
  });
  await ctx.sendAllMimePartsToServer(...credentials, [], [], 1);
  assert.deepEqual(uploads().map((u) => atob(u.base64content)), data);
});

test("failure to read the MIME structure reports an error without uploading", async (t) => {
  const { ctx, browser, uploads, sent } = filing(t);
  browser.messages.getFull = async () => { throw new Error("message not available"); };
  const result = await ctx.sendAllMimePartsToServer(...credentials, [], [], 1);
  assert.ok(result.error);
  assert.deepEqual(sent, [{ type: "error", content: result.error }]);
  assert.deepEqual(uploads(), []);
});

test("failed inline upload reports the filename and continues with the next MIME part", async (t) => {
  const { ctx, browser } = filing(t, {
    routes: { [`PUT ${create}`]: ({ body }) => body.fileName.endsWith(".png")
      ? new Response("denied", { status: 403 }) : { id: "pdf" } },
  });
  browser.messages.getFull = async () => ({ parts: [image, pdf] });
  const result = await ctx.sendAllMimePartsToServer(...credentials, [], [], 1);
  assert.equal(result.uploaded, 1);
  assert.equal(result.failed.length, 1);
  assert.equal(result.failed[0].fileName, image.name);
  assert.match(result.failed[0].error, /403/);
});

test("MIME decoding handles wrapped base64, quoted-printable and single-part messages", async (t) => {
  const { ctx } = filing(t);
  const raw = "Content-Transfer-Encoding: base64\r\n\r\nYWJj\r\nZA==\r\n";
  assert.equal(atob(ctx.extractBase64FromMimePart(raw)), "abcd");
  assert.equal(atob(await ctx.extractSinglePartAttachment(raw, pdf)), "abcd");
  assert.equal(atob(ctx.extractBase64FromMimePart("Content-Transfer-Encoding: quoted-printable\r\n\r\nA=3DB")), "A=B");
  assert.equal(ctx.decodeQuotedPrintable("abc=\r\ndef=21"), "abcdef!");
  assert.equal(ctx.extractBase64FromMimePart("X: empty\r\n\r\n"), null);
});

test("a missing file list blocks uploads to avoid collisions", async (t) => {
  const { files, uploads } = filing(t, { routes: {
    "GET /v1/cases/A/documents": () => new Response(null, { status: 503 }),
  } });
  const result = await files();
  assert.ok(result.error);
  assert.deepEqual(uploads(), []);
});

test("optional server OCR runs only on eligible uploads and continues after one failure", async (t) => {
  const { files, calls, warnings } = filing(t, {
    attachments: [pdf, { ...pdf, name: "data.txt", partName: "1.3" },
      { ...pdf, name: "SCAN.PDF", partName: "1.4" }],
    local: { performOcr: true }, routes: {
      "PUT /v6/cases/document/doc-1/perform-ocr": () => new Response("busy", { status: 503 }),
      "PUT /v6/cases/document/doc-3/perform-ocr": () => new Response(null, { status: 204 }),
    },
  });
  const result = await files();
  assert.equal(result.uploaded, 3);
  assert.equal(result.failed.length, 0);
  assert.deepEqual(calls.filter((c) => c.endpoint.endsWith("/perform-ocr")).map((c) => c.endpoint), [
    "/v6/cases/document/doc-1/perform-ocr", "/v6/cases/document/doc-3/perform-ocr",
  ]);
  assert.ok(warnings.some(([message]) => /doc-1.*503/.test(message)));
});

test("offline OCR service cannot cause a second upload of an already saved PDF", async (t) => {
  const { files, uploads, warnings } = filing(t, {
    local: { performOcr: true },
    routes: { "PUT /v6/cases/document/doc-1/perform-ocr": () => { throw new Error("offline"); } },
  });
  assert.equal((await files()).uploaded, 1);
  assert.equal(uploads().length, 1);
  assert.ok(warnings.flat().includes("offline"));
});

test("one failed regular attachment is reported by name while later files upload", async (t) => {
  const { files } = filing(t, {
    attachments: [pdf, image],
    routes: { [`PUT ${create}`]: ({ body }) => body.fileName.endsWith(".pdf")
      ? new Response("denied", { status: 403 }) : { id: "image" } },
  });
  const result = await files();
  assert.equal(result.uploaded, 1);
  assert.equal(result.failed.length, 1);
  assert.equal(result.failed[0].fileName, "Brief.pdf");
  assert.match(result.failed[0].error, /403/);
});
