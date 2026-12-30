// SPDX-License-Identifier: AGPL-3.0-or-later
const { background, create, login } = require("./helpers.cjs");

const credentials = ["A", login.username, login.password, login.serverAddress];
const pdf = { name: "Brief.pdf", contentType: "application/pdf", partName: "1.2", size: 4 };
const bytes = Buffer.from([0, 0x7f, 0x80, 0xff]);
const boundary = "mixed42";
function mail(headers = `Content-Type: multipart/mixed; boundary=${boundary}`) {
  return [
    headers, "", `--${boundary}`, "Content-Type: text/plain", "", "Keep this message.",
    `--${boundary}`, 'Content-Disposition: attachment; filename="Brief.pdf"',
    "Content-Transfer-Encoding: base64", "", bytes.toString("base64"), `--${boundary}--`, "",
  ].join("\r\n");
}

function filing(t, { count = 1, local, tags, attachments = [pdf], routes } = {}) {
  const messages = Array.from({ length: count }, (_, i) => ({
    id: i + 1, date: new Date(2026, 0, 2, 9, 30), author: "a@example.org",
    subject: `Brief ${i + 1}`, tags: ["important"],
  }));
  const documents = [];
  const env = background(t, {
    local, tags, messages,
    routes: {
      "GET /v1/cases/A/documents": () => documents,
      [`PUT ${create}`]: ({ body }) => {
        const id = `doc-${documents.length + 1}`;
        documents.push({ id, name: body.fileName, version: 3, size: 123 });
        return { id };
      },
      "PUT /v1/cases/document/update": {},
      "PUT /v1/cases/document/update-metadata": {},
      "PUT /v5/cases/documents/doc-1/tags": {},
      "PUT /v5/cases/documents/doc-2/tags": {},
      ...routes,
    },
  });
  const { ctx, browser, calls } = env;
  Object.assign(browser.messages, {
    getRaw: async (id) => mail().replace("Keep this message.", `Keep message ${id}.`),
    listAttachments: async () => structuredClone(attachments),
    getAttachmentFile: async () => new Blob([bytes]),
  });
  const uploads = () => calls.filter((c) => c.endpoint === create).map((c) => c.body);
  const full = (name = null) => ctx.sendEmailToServer(...credentials, name, 1);
  const messageOnly = () => ctx.sendOnlyMessageToServer(...credentials, "demo", 1);
  const files = (id = 1) => ctx.sendAttachmentsToServer(...credentials, id);
  return { ...env, full, messageOnly, files, uploads, documents };
}
module.exports = { filing, credentials, pdf, bytes, mail };
