// SPDX-License-Identifier: AGPL-3.0-or-later
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { manifest, read } = require("./helpers.cjs");
const { page } = require("./ui.cjs");

const en = JSON.parse(read("_locales/en/messages.json"));
const de = JSON.parse(read("_locales/de/messages.json"));
const files = fs.readdirSync(path.join(__dirname, "..")).filter((name) =>
  /\.(html|js)$/.test(name) && name !== "jspdf.umd.js");

test("German and English messages have matching keys and substitution positions", () => {
  assert.deepEqual(Object.keys(de).sort(), Object.keys(en).sort());
  for (const key of Object.keys(en)) {
    assert.deepEqual(de[key].placeholders, en[key].placeholders, key);
    for (const entry of [de[key], en[key]]) {
      assert.ok(entry.message.trim(), key);
      const placeholders = Array.from(entry.message.matchAll(/\$(\w+)\$/g), (m) => m[1].toLowerCase());
      assert.deepEqual([...new Set(placeholders)].sort(), Object.keys(entry.placeholders ?? {}).sort(), key);
    }
  }
});

test("manifest, HTML attributes and JavaScript refer to existing translations and scripts", () => {
  for (const [, key] of JSON.stringify(manifest).matchAll(/__MSG_(\w+?)__/g)) assert.ok(en[key], key);
  for (const file of manifest.background.scripts) assert.ok(files.includes(file), file);
  for (const file of files) {
    const source = read(file);
    const pattern = file.endsWith(".html")
      ? /data-i18n(?:-[\w-]+)?=["']([^"']+)["']/g
      : /(?:i18nMessage|i18n\.getMessage)\(\s*["']([^"']+)["']/g;
    for (const [, key] of source.matchAll(pattern)) assert.ok(en[key], `${file}: ${key}`);
    for (const [, src] of source.matchAll(/<script[^>]+src=["']([^"']+)["']/g)) {
      assert.ok(read(src).length, `${file}: ${src}`);
    }
  }
  for (const field of ["to", "cc", "bcc"]) assert.ok(en[`recipientField_${field}`]);
});

for (const [locale, catalog] of [["de", de], ["en", en]]) {
  test(`${locale} UI replaces text, values, placeholders and option group labels`, async (t) => {
    const { document, $ } = await page(t, "cal.html", { locale, local: { users: [], eventCalendars: [] } });
    const options = await page(t, "options.html", { locale });
    assert.equal(document.documentElement.lang, locale);
    assert.equal($("#searchInput").placeholder, catalog.searchCasePlaceholder.message);
    assert.equal($("#eventOptgroup").label, catalog.appointmentsGroup.message);
    assert.equal($("button").textContent, catalog.saveButton.message);
    assert.equal(options.$("#saveButton").value, catalog.saveButton.message);
  });
}
