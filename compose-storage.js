// SPDX-License-Identifier: AGPL-3.0-or-later
// Tab IDs are unique only within a Thunderbird session. Serialize changes to
// each tab so a late document lookup cannot replace a newer case selection.
const composeUpdates = new Map();

function composeKey(tabId) {
  if (!Number.isInteger(tabId)) throw new Error("Ungültige Verfassen-Tab-ID");
  return `composeCase:${tabId}`;
}

async function getComposeCaseContext(tabId) {
  const key = composeKey(tabId);
  await composeUpdates.get(key);
  return (await browser.storage.session.get(key))[key] || null;
}

function updateComposeContext(tabId, change) {
  const key = composeKey(tabId);
  const run = (composeUpdates.get(key) || Promise.resolve()).then(async () => {
    const previous = (await browser.storage.session.get(key))[key];
    const next = change(previous);
    if (next === undefined) return;
    if (next === null) await browser.storage.session.remove(key);
    else await browser.storage.session.set({ [key]: next });
  });
  const settled = run.catch((error) => console.error("Aktenzuordnung:", error));
  composeUpdates.set(key, settled);
  settled.then(() => {
    if (composeUpdates.get(key) === settled) composeUpdates.delete(key);
  });
  return run;
}

function saveComposeCase(message, caseId) {
  if (!caseId) throw new Error("Keine Akten-ID für das Speichern nach Versand.");
  return updateComposeContext(message.composeTabId, (previous) => {
    const same = previous?.caseData.id === caseId ? previous : null;
    return {
      caseData: { ...message.currentSelectedCase, id: caseId },
      chosenManually: message.chosenManually === true,
      signature: message.signature ?? same?.signature ?? null,
      selectedCaseFolderID: message.selectedCaseFolderID || null,
      selectedTags: message.selectedTags ?? same?.selectedTags ?? [],
      customFilename: Object.hasOwn(message, "customFilename")
        ? message.customFilename
        : same?.customFilename ?? null,
      documents: same?.documents || [],
      folders: same?.folders || null,
    };
  });
}

function updateComposeCaseContextForCase(tabId, caseId, changes) {
  return updateComposeContext(tabId, (context) => {
    if (context?.caseData.id === caseId) return { ...context, ...changes };
  });
}

function removeComposeCaseContext(tabId) {
  return updateComposeContext(tabId, () => null);
}

// Keep the confirmed destination separate from popup edits and tab removal
// between onBeforeSend and onAfterSend. Never use another tab as a fallback.
async function prepareComposeSend(tabId, details) {
  const key = `sending:${tabId}`;
  await browser.storage.session.remove(key);
  const context = await getComposeCaseContext(tabId);
  if (!context) return true;
  if (!context.chosenManually && context.signature !== getDetectionSignature(details)) {
    return false;
  }
  const { caseData, selectedCaseFolderID, customFilename, selectedTags } = context;
  await browser.storage.session.set({
    [key]: { caseData, selectedCaseFolderID, customFilename, selectedTags },
  });
  return true;
}

async function takeComposeSend(tabId) {
  const key = `sending:${tabId}`;
  const state = (await browser.storage.session.get(key))[key];
  if (state) await browser.storage.session.remove(key);
  return state;
}
