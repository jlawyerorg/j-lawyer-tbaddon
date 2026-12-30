// SPDX-License-Identifier: AGPL-3.0-or-later
const test = require("node:test");
const assert = require("node:assert/strict");
const { background, flush } = require("./helpers.cjs");
const { page, search, item } = require("./ui.cjs");

// node --test isolates test files in separate processes.
process.env.TZ = "Europe/Berlin";
const local = {
  users: [{ displayName: "Alex Test", principalId: "alex" }],
  eventCalendars: [{ id: "e", displayName: "Termine" }],
  respiteCalendars: [{ id: "r", displayName: "Fristen" }],
  followUpCalendars: [{ id: "f", displayName: "Wiedervorlagen" }],
};
const calendar = (t, options) => page(t, "cal.html", { local, ...options });

test("toolbar action opens the calendar form in its own panel", async (t) => {
  const { browser, windows } = background(t);
  await browser.browserAction.onClicked.fire();
  assert.equal(windows.length, 1);
  assert.equal(windows[0].type, "detached_panel");
  assert.equal(windows[0].url, "cal.html");
  const { $ } = await page(t, windows[0].url, { local });
  assert.equal($("#calendarSelect").value, "e");
});

test("Berlin times convert to UTC across both DST transitions and midnight", async (t) => {
  const { window } = await calendar(t);
  for (const [date, time, expected] of [
    ["2026-03-29", "01:30", "2026-03-29T00:30"],
    ["2026-03-29", "03:30", "2026-03-29T01:30"],
    ["2026-10-25", "01:30", "2026-10-24T23:30"],
    ["2026-10-25", "03:30", "2026-10-25T02:30"],
    ["2026-01-01", "00:00", "2025-12-31T23:00"],
  ]) {
    assert.equal(window.convertToUTC(date, time), `${expected}:00Z[UTC]`);
  }
});

for (const [category, type, id] of [
  ["termin", "EVENT", "e"], ["frist", "RESPITE", "r"], ["wiedervorlage", "FOLLOW_UP", "f"],
]) {
  test(`calendar submits ${type} for the selected case, user, date and calendar`, async (t) => {
    const { $, window, change, calls, msg } = await calendar(t, { routes: {
      ...search("Muster", [item], [], false), "GET /v1/cases/A": item,
      "PUT /v6/cases/duedate/create": { id: "saved" },
    } });
    await window.searchCases("Muster");
    $(".resultItem").click();
    change("#categorySelect", category);
    await flush();
    assert.equal($("#calendarSelect").options.length, 1);
    assert.equal($("#calendarSelect").value, id);
    assert.equal($("#uhrzeit").style.display, category === "termin" ? "block" : "none");
    change("#datum", "2035-07-12");
    change("#uhrzeit", "09:15");
    change("#endzeit", "10:00");
    change("#location", "Saal 1");
    change("#beschreibung", "Test");
    $('button[type="submit"]').click();
    await flush();
    const writes = calls.filter((c) => c.method === "PUT");
    assert.equal(writes.length, 1);
    const { beginDate, endDate, ...body } = writes[0].body;
    assert.deepEqual(body, {
      caseId: "A", assignee: "alex", type, calendar: id, done: false,
      summary: "Test", description: "", location: "Saal 1",
    });
    if (type === "EVENT") {
      assert.equal(beginDate, "2035-07-12T07:15:00Z[UTC]");
      assert.equal(endDate, "2035-07-12T08:00:00Z[UTC]");
    } else {
      assert.match(beginDate, /^2035-07-12T/);
      assert.match(endDate, /^2035-07-12T/);
    }
    assert.equal($("#feedback").textContent, msg("savedFeedback"));
  });
}

test("incomplete appointments show the missing field and never contact the server", async (t) => {
  const { $, change, msg, calls } = await calendar(t);
  for (const [field, value, key] of [
    ["#datum", "2035-07-12", "requiredDateFeedback"],
    ["#uhrzeit", "09:15", "requiredStartTimeFeedback"],
    ["#endzeit", "10:00", "requiredEndTimeFeedback"],
  ]) {
    $('button[type="submit"]').click();
    assert.equal($("#feedback").textContent, msg(key));
    change(field, value);
  }
  assert.deepEqual(calls, []);
});

test("calendar migrates legacy usernames to principal IDs and skips empty records", async (t) => {
  const { $, browser } = await calendar(t, {
    local: { ...local, users: ["old"] },
    routes: { "GET /v6/security/users": [{ displayName: "Alex Test", login: "alex" }, {}] },
  });
  assert.equal($("#userSelect").value, "alex");
  assert.equal($("#userSelect").selectedOptions[0].textContent, "Alex Test");
  assert.deepEqual((await browser.storage.local.get("users")).users, local.users);
});

test("failed user refresh leaves cached calendar users available", async (t) => {
  const { $, browser } = await calendar(t, {
    local: { ...local, users: ["cached"] },
    routes: { "GET /v6/security/users": () => new Response(null, { status: 401 }) },
  });
  assert.equal($("#userSelect").value, "cached");
  assert.deepEqual((await browser.storage.local.get("users")).users, ["cached"]);
});
