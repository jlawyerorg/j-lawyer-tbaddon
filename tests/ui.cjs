// SPDX-License-Identifier: AGPL-3.0-or-later
const assert = require("node:assert/strict");
const { JSDOM, VirtualConsole } = require("jsdom");
const { read, run, environment, flush } = require("./helpers.cjs");

const item = {
  id: "A", name: "Muster", fileNumber: "123/26", lawyer: "Test", reason: "Vertrag", archived: false,
};
const folders = { id: "root", name: "Akte", children: [
  { id: "z", name: "Z" }, { id: "a", name: "A", children: [{ id: "child", name: "Post" }] },
] };
function search(query, primary = [item], references = [], archived = true) {
  const term = encodeURIComponent(query);
  return {
    [`GET /v7/cases/search?searchString=${term}&includeArchived=${archived}`]: primary,
    [`GET /v7/cases/byreference/${term}`]: references,
  };
}
function caseRoutes(query = "Muster") {
  return {
    ...search(query),
    "GET /v1/cases/A": item,
    "GET /v3/cases/A/folders": folders,
    "GET /v1/cases/A/parties": [],
  };
}

// Evaluate the actual script tags in order, without loading external resources.
// The extension's HTML and DOM events are real; Thunderbird and HTTP are local doubles.
async function page(t, file, { query = "", setup, ...options } = {}) {
  const env = environment(t, { draft: {}, ...options });
  const { browser, globals } = env;
  const alerts = [], domErrors = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", (error) => domErrors.push(error));
  const dom = new JSDOM(read(file), {
    url: browser.runtime.getURL(file + query), runScripts: "outside-only", virtualConsole,
  });
  const { window } = dom;
  t.after(() => {
    window.close();
    assert.deepEqual(domErrors, []);
  });
  const { document } = window;
  const $ = (selector) => document.querySelector(selector);
  const change = (selector, value, type = "change") => {
    const element = $(selector);
    element.value = value;
    element.dispatchEvent(new window.Event(type, { bubbles: true }));
  };
  Object.assign(window, globals, { alert: (text) => alerts.push(text) });
  setup?.(env, window);
  for (const script of document.querySelectorAll("script[src]")) {
    const src = script.getAttribute("src");
    if (src === "jspdf.umd.js" || src === "attachment-image-processor.js") continue;
    run(dom.getInternalVMContext(), src);
  }
  await flush();
  return { ...env, $, window, document, change, alerts, msg: browser.i18n.getMessage };
}

module.exports = { page, item, folders, search, caseRoutes };
