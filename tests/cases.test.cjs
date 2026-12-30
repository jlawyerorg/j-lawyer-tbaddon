// SPDX-License-Identifier: AGPL-3.0-or-later
const test = require("node:test");
const assert = require("node:assert/strict");
const { scripts, login } = require("./helpers.cjs");

const a = { id: "A", fileNumber: "123/26" };
const b = { id: "B", fileNumber: "234/26" };
const cases = (t, routes = {}) => scripts(t, [
  "case-suggestions.js", "sender-case-lookup.js", "case-archive.js",
], { routes });

test("file numbers with prefixes, brackets and suffixes are extracted once", (t) => {
  const { ctx } = cases(t);
  const text = "Aktenzeichen: 3/26, [2025-123-AB] sowie 15_456, Az. 3/26";
  assert.deepEqual([...ctx.extractFileNumberPatterns(text)], ["3/26", "2025-123-AB", "15_456"]);
  assert.equal(ctx.containsFileNumber("Ö123/26", "123/26"), false);
  assert.equal(ctx.containsFileNumber("Re: [123/26-a]", "123/26-A"), true);
  assert.equal(ctx.containsFileNumber("AZ 123X26", "123.26"), false);
});

for (const [description, subject, text, contacts, expected] of [
  ["subject beats conflicting quote and sender", "123/26", "234/26", [b], "A"],
  ["quote alone is insufficient", "", "123/26", [], null],
  ["sender alone is insufficient", "", "", [a], null],
  ["quote confirmed by unique sender", "", "123/26", [a], "A"],
  ["shared contact cannot confirm quote", "", "123/26", [a, b], null],
  ["two exact numbers are ambiguous", "123/26 234/26", "", [a], null],
  ["conflicting subject prevents automatic selection from old text", "345/26", "123/26", [a], null],
]) {
  test(`case suggestions: ${description}`, async (t) => {
    const { ctx } = cases(t);
    ctx.searchCasesApi = async (...args) => [a, b].filter((c) => c.fileNumber === args.at(-1));
    ctx.findCasesByContactEmail = async () => [...contacts];
    const matches = await ctx.collectCaseSuggestions({
      subject, texts: [text], contactLocation: "Absender", contactEmails: ["a@example.org"],
    }, login);
    assert.equal(ctx.getUniqueAutoSelectMatch(matches)?.item.id ?? null, expected);
    if (subject === "123/26") assert.equal(matches[0].item.id, "A");
  });
}

test("subject fallback and contact requests are deduplicated and tolerate partial failure", async (t) => {
  const { ctx } = cases(t);
  const requests = [];
  ctx.searchCasesApi = async (...args) => { requests.push(args.at(-1)); throw new Error("offline"); };
  ctx.findCasesByContactEmail = async (email) => {
    requests.push(email);
    return [{ ...a, dateChanged: "2025" }, { ...b, dateChanged: "2026" }];
  };
  const matches = await ctx.collectCaseSuggestions({
    subject: "Muster", contactEmails: ["a@example.org", null, "a@example.org"], contactLocation: "To",
  }, login, 1);
  assert.deepEqual(requests, ["Muster", "a@example.org"]);
  assert.deepEqual(Array.from(matches, (m) => m.item.id), ["B"]);
});

test("contact lookup checks exact main, home and misc addresses, merges cases and escapes query", async (t) => {
  const email = "test+one@example.org";
  const { ctx, calls } = cases(t, {
    "GET /v8/contacts/page?limit=5&q=test%2Bone%40example.org": {
      items: [{ id: 1, email: email.toUpperCase() }, { id: 2 }, { id: 3 }, { id: 4 }],
    },
    "GET /v2/contacts/2": { emailHome: email },
    "GET /v2/contacts/3": { emailMisc: email.toUpperCase() },
    "GET /v2/contacts/4": { emailHome: "other-" + email },
    "GET /v5/contacts/1/cases": [a],
    "GET /v5/contacts/2/cases": [a, b],
    "GET /v5/contacts/3/cases": [b],
  });
  assert.equal(ctx.extractEmailAddress("Name <TEST+one@example.org>"), email);
  assert.equal(ctx.extractEmailAddress("invalid"), null);
  assert.equal((await ctx.findCasesByContactEmail(null, login)).length, 0);
  assert.deepEqual(structuredClone(await ctx.findCasesByContactEmail(email, login)), [a, b]);
  assert.equal(calls.length, 7);
});

test("archive status is cached across concurrent reads, failed reads can be retried", async (t) => {
  let first = true;
  const { ctx, calls } = cases(t, { "GET /v1/cases/A": () => {
    if (!first) return { archived: "1" };
    first = false;
    return new Response(null, { status: 503 });
  } });
  const load = () => ctx.loadCaseArchivedState("A", login);
  assert.equal(await load(), null);
  assert.deepEqual(await Promise.all([load(), load(), load()]), [true, true, true]);
  assert.equal(calls.length, 2);
  for (const value of [false, null, 0, "0"]) assert.equal(ctx.isArchivedValue(value), false);
});

for (const status of [403, "still archived"]) {
  test(`failed reactivation (${status}) keeps archive state`, async (t) => {
    const { ctx } = cases(t, {
      "GET /v1/cases/A": { archived: true },
      "GET /v2/cases/A": { ...a, archived: 1 },
      "PUT /v2/cases/update": () => status === 403 ? new Response("", { status }) : { archived: 1 },
    });
    await ctx.loadCaseArchivedState("A", login);
    await assert.rejects(ctx.reactivateCase("A", login), status === 403 ? /403/ : /abgelegt/);
    assert.equal(await ctx.loadCaseArchivedState("A", login), true);
  });
}
