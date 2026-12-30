// SPDX-License-Identifier: AGPL-3.0-or-later
const test = require("node:test");
const assert = require("node:assert/strict");
const { background, flush, storage } = require("./helpers.cjs");
const { page, caseRoutes } = require("./ui.cjs");

async function compose(t, options = {}) {
  const { routes, ...rest } = options;
  return page(t, "popup_compose.html", {
    query: "?composeTabId=5",
    routes: { ...caseRoutes(), ...routes },
    setup: ({ browser }) => {
      const send = browser.runtime.sendMessage;
      browser.runtime.sendMessage = async (message) => {
        await send(message);
        if (message.type === "getComposeCaseState") return { state: null };
        return { ok: true };
      };
    },
    ...rest,
  });
}

test("manual case, folder, subject template and tags apply to the designated compose tab", async (t) => {
  const { $, window, sent, change, edits } = await compose(t, {
    local: {
      documentTags: ["Post"],
      subjectTemplate: "{{AKTE_ZEICHEN}} {{AKTE_KURZRUBRUM}} / {{AKTE_WEGEN}} ({{AKTE_ANWALT}})",
    },
  });
  await window.searchCases("Muster");
  $(".resultItem").click();
  await flush();
  assert.equal(edits.length, 0);
  $("#setSubjectButton").click();
  await flush();
  assert.deepEqual(edits, [[5, { subject: "123/26 Muster / Vertrag (Test)" }]]);
  $('[data-folder-id="child"]').click();
  change("#tagsSelect", "Post");
  await flush();
  $("#recommendCaseButtonAfterSend").click();
  await flush();
  const save = sent.at(-1);
  assert.equal(save.type, "saveToCaseAfterSend");
  assert.equal(save.composeTabId, 5);
  assert.equal(save.caseId, "A");
  assert.equal(save.chosenManually, true);
  assert.equal(save.selectedCaseFolderID, "child");
  assert.deepEqual(save.selectedTags, ["Post"]);
});

test("a changed subject clears the previous automatic selection", async (t) => {
  const draft = { subject: "Re: 123/26" };
  const { window, sent, $, msg } = await compose(t, { draft, routes: caseRoutes("123/26") });
  assert.equal(sent.at(-1).caseId, "A");
  assert.equal(sent.at(-1).chosenManually, false);
  draft.subject = "";
  await window.rerunDetectionIfChanged();
  // Detection waits for an unchanged input across two checks.
  assert.equal(sent.at(-1).type, "saveToCaseAfterSend");
  await window.rerunDetectionIfChanged();
  await flush();
  assert.equal(sent.at(-1).type, "clearSaveToCaseAfterSend");
  assert.equal($("#customizableLabel").textContent, msg("noSuggestion"));
});

test("party buttons highlight, move and reset the actual private address across To, CC and BCC", async (t) => {
  const draft = { to: ["private@example.org"] };
  const { $, window, edits } = await compose(t, { draft, routes: {
    "GET /v8/contacts/page?limit=5&q=private%40example.org": { items: [] },
    "GET /v1/cases/A/parties": [{ addressId: "p", involvementType: "Mandant" }],
    "GET /v2/contacts/p": { name: "Test", email: "work@example.org", emailHome: "private@example.org" },
  } });
  await window.searchCases("Muster");
  $(".resultItem").click();
  await flush();
  assert.ok($('[data-field="to"].active'));
  for (const field of ["cc", "bcc", "to"]) {
    $(`[data-field="${field}"]`).click();
    await flush();
    assert.ok($(`[data-field="${field}"].active`));
    assert.deepEqual(draft[field], ["private@example.org"]);
    assert.equal([...draft.to, ...draft.cc, ...draft.bcc].length, 1);
  }
  $(".resetRecipientsButton").click();
  await flush();
  assert.deepEqual(edits.at(-1), [5, { to: [], cc: [], bcc: [] }]);
  assert.equal($(".partyRecipientButtons .active"), null);
});

for (const action of ["confirm", "cancel", "switch case"]) {
  test(`template review dialog: ${action}`, async (t) => {
    const session = storage();
    const bg = background(t, {
      session, local: { emailTemplates: [{ id: 8, name: "Brief / Ä" }] },
      routes: {
        "GET /v6/templates/email/Brief%20%2F%20%C3%84/A": {
          subject: "Test", body: "Hi", to: "new@example.org", cc: "invalid", bcc: "private@example.org",
        },
      },
    });
    await bg.ctx.saveComposeCase({ composeTabId: 5 }, "A");
    await bg.browser.menus.onClicked.fire({ menuItemId: "vorlage-8" }, { id: 5 });
    const url = new URL(bg.windows[0].url);
    const { $, msg } = await page(t, "compose-review.html", {
      session, query: url.search,
      setup: ({ browser }) => {
        browser.runtime.sendMessage = async (message) => {
          const replies = await bg.browser.runtime.onMessage.fire(message, { url: url.href });
          return replies.find((reply) => reply !== undefined);
        };
      },
    });
    assert.deepEqual(await session.get(url.searchParams.get("key")), {});
    assert.match($("#details").textContent, /old@example.org; new@example.org/);
    assert.match($("#details").textContent, /private@example.org/);
    assert.match($("#warning").textContent, /invalid/);
    assert.equal(bg.edits.length, 0);
    if (action === "switch case") await bg.ctx.saveComposeCase({ composeTabId: 5 }, "B");
    $(action === "cancel" ? "#close" : "#confirm").click();
    await flush();
    if (action === "confirm") {
      assert.deepEqual(bg.edits, [[5, {
        subject: "Test", body: "Hi", to: ["old@example.org", "new@example.org"],
        cc: [], bcc: ["private@example.org"],
      }]]);
    } else {
      assert.deepEqual(bg.edits, []);
      if (action === "switch case") assert.equal($("#warning").textContent, msg("reviewFailed"));
    }
  });
}

test("send-time warning and expired review cannot confirm a template", async (t) => {
  const warning = await page(t, "compose-review.html");
  assert.equal(warning.$("#heading").textContent, warning.msg("checkCaseBeforeSend"));
  assert.equal(warning.$("#confirm").hidden, true);
  const expired = await page(t, "compose-review.html", { query: "?key=templateReview:missing" });
  assert.equal(expired.$("#warning").textContent, expired.msg("reviewFailed"));
  assert.equal(expired.$("#confirm").hidden, true);
});
