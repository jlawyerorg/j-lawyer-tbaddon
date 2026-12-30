{
  /* j-Lawyer Thunderbird Extension - saves Messages to j-Lawyer Server Cases.
Copyright (C) 2023, Maximilian Steinert

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as published
by the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program.  If not, see <https://www.gnu.org/licenses/>. */
}

let documentUploadedId = null;
let documentIdsToTag = [];
let lastMessageData = null;
let extensionUsed = false;
let lastSentMessageId = null;
let selectedCaseFolderID = null;
let selectedCaseFolderIDAfterSend = null;
let documentToAddToMessage = null;
let IdOfDocumentToAddToMail = null;
// Track only compose-related menu item IDs we create, so we can remove them
// without wiping unrelated menus (like the message_list context entry).
const composeMenuIds = new Set();
// Tab, für den das Compose-Kontextmenü zuletzt aufgebaut wurde, und Warteschlange der Neuaufbauten
let menuBuiltForTabId = null;
let composeMenuBuildChain = Promise.resolve();
const pendingAfterSendByTabId = new Map();
const AFTER_SEND_STORAGE_KEYS = [
  "caseIdToSaveToAfterSend",
  "selectedCaseFolderIDAfterSend",
  "customFilenameToSaveAfterSend",
  "composeTabIdToSaveAfterSend",
  "selectedTagsAfterSend",
];

function getComposeTabKey(tabId) {
  return tabId === undefined || tabId === null ? "legacy" : String(tabId);
}

async function clearAfterSendState(tabId) {
  const clearAll = arguments.length === 0;
  if (clearAll) {
    pendingAfterSendByTabId.clear();
  } else {
    pendingAfterSendByTabId.delete(getComposeTabKey(tabId));
  }

  extensionUsed = pendingAfterSendByTabId.size > 0;
  lastMessageData = null;
  lastSentMessageId = null;

  // Der gespeicherte Zustand gehört dem zuletzt gewählten Tab und bleibt für andere Tabs erhalten
  if (!clearAll) {
    const stored = await browser.storage.local.get(
      "composeTabIdToSaveAfterSend",
    );
    const storedTabKey = stored.composeTabIdToSaveAfterSend;
    if (storedTabKey && storedTabKey !== getComposeTabKey(tabId)) {
      return;
    }
  }
  await browser.storage.local.remove(AFTER_SEND_STORAGE_KEYS);
}

// Akte, Dokumente und Ordner je Verfassen-Tab (für Vorlagen und "Dokument anhängen"),
// im Storage, weil das Hintergrundskript zwischendurch beendet werden kann
const COMPOSE_CASE_CONTEXTS_KEY = "composeCaseContexts";
let composeCaseContextUpdateChain = Promise.resolve();

async function getComposeCaseContext(tabId) {
  const stored = await browser.storage.local.get(COMPOSE_CASE_CONTEXTS_KEY);
  const contexts = stored[COMPOSE_CASE_CONTEXTS_KEY] || {};
  return contexts[getComposeTabKey(tabId)] || null;
}

// Änderungen nacheinander ausführen, damit parallele Fenster sich nicht überschreiben
function updateComposeCaseContexts(updateFn) {
  const run = composeCaseContextUpdateChain.then(async () => {
    const stored = await browser.storage.local.get(COMPOSE_CASE_CONTEXTS_KEY);
    const contexts = stored[COMPOSE_CASE_CONTEXTS_KEY] || {};
    updateFn(contexts);
    await browser.storage.local.set({ [COMPOSE_CASE_CONTEXTS_KEY]: contexts });
  });
  composeCaseContextUpdateChain = run.catch((error) => {
    console.error("Fehler beim Aktualisieren des Aktenkontexts:", error);
  });
  return run;
}

// Ersetzt nur, wenn der Tab noch dieselbe Akte hat (eine spätere Auswahl hat Vorrang)
function updateComposeCaseContextForCase(tabId, caseId, changes) {
  return updateComposeCaseContexts((contexts) => {
    const key = getComposeTabKey(tabId);
    if (contexts[key]?.caseData?.id === caseId) {
      contexts[key] = { ...contexts[key], ...changes };
    }
  });
}

function removeComposeCaseContext(tabId) {
  return updateComposeCaseContexts((contexts) => {
    delete contexts[getComposeTabKey(tabId)];
  });
}

// Einträge geschlossener Tabs (z. B. nach einem Neustart) entfernen
async function pruneComposeCaseContexts() {
  const openTabIds = new Set(
    (await browser.tabs.query({})).map((tab) => getComposeTabKey(tab.id)),
  );
  await updateComposeCaseContexts((contexts) => {
    for (const key of Object.keys(contexts)) {
      if (!openTabIds.has(key)) {
        delete contexts[key];
      }
    }
  });
}

function isStoredAfterSendStateForComposeTab(storedPendingSave, composeTabKey) {
  if (!storedPendingSave?.caseIdToSaveToAfterSend) {
    return false;
  }

  const storedComposeTabKey = storedPendingSave.composeTabIdToSaveAfterSend;
  if (storedComposeTabKey) {
    return storedComposeTabKey === composeTabKey;
  }

  return composeTabKey === "legacy";
}

function mergeStoredAfterSendState(
  pendingSave,
  storedPendingSave,
  composeTabKey,
) {
  if (!pendingSave?.caseIdToSaveToAfterSend) {
    return pendingSave;
  }

  if (!isStoredAfterSendStateForComposeTab(storedPendingSave, composeTabKey)) {
    return pendingSave;
  }

  if (
    storedPendingSave?.caseIdToSaveToAfterSend !==
    pendingSave.caseIdToSaveToAfterSend
  ) {
    return pendingSave;
  }

  const mergedPendingSave = { ...pendingSave };

  for (const key of [
    "selectedCaseFolderIDAfterSend",
    "customFilenameToSaveAfterSend",
    "selectedTagsAfterSend",
  ]) {
    if (Object.prototype.hasOwnProperty.call(storedPendingSave, key)) {
      mergedPendingSave[key] = storedPendingSave[key];
    }
  }

  return mergedPendingSave;
}

async function resolvePendingAfterSendState(composeTabKey) {
  let pendingSave = pendingAfterSendByTabId.get(composeTabKey);
  let pendingTabKey = pendingSave ? composeTabKey : null;

  if (!pendingSave && pendingAfterSendByTabId.has("legacy")) {
    pendingSave = pendingAfterSendByTabId.get("legacy");
    pendingTabKey = "legacy";
  }

  const storedPendingSave = await browser.storage.local.get(
    AFTER_SEND_STORAGE_KEYS,
  );

  if (!pendingSave?.caseIdToSaveToAfterSend) {
    if (isStoredAfterSendStateForComposeTab(storedPendingSave, composeTabKey)) {
      pendingSave = storedPendingSave;
    }
  } else {
    pendingSave = mergeStoredAfterSendState(
      pendingSave,
      storedPendingSave,
      pendingTabKey || composeTabKey,
    );
  }

  return { pendingSave, pendingTabKey };
}

async function createComposeMenuItem(opts) {
  try {
    await browser.menus.create(opts);
    if (opts && opts.id) composeMenuIds.add(opts.id);
  } catch (e) {
    // Ignore duplicate id errors, log others
    if (!(e && String(e).toLowerCase().includes("duplicate"))) {
      console.error("Error creating compose menu item", opts?.id, e);
    }
  }
}

// Initial beim Laden der Erweiterung
browser.storage.local.remove("documentsInSelectedCase").catch((error) => {
  console.error("Veralteter Dokumenten-Cache konnte nicht entfernt werden:", error);
});
pruneComposeCaseContexts().catch((error) => {
  console.error("Fehler beim Bereinigen der Aktenkontexte:", error);
});
rebuildComposeMenus(null).catch((error) => {
  console.error("Fehler beim Aufbau des Kontextmenüs:", error);
});

// Speichert die ID des offenen Popup-Fensters
let popupWindowId = null;
let popupSourceTabId = null;
let lastDisplayedMessageId = null;

function notifyPopupDisplayedMessageChanged(messageId) {
  if (popupWindowId === null || !messageId) {
    return;
  }

  console.log("Nachrichtenwechsel erkannt, sende an Popup:", messageId);
  browser.runtime
    .sendMessage({
      type: "messageDisplayChanged",
      messageId: messageId,
    })
    .catch(() => {
      // Ignorieren wenn kein Listener vorhanden ist
    });
}

// Message Display Action - öffnet popup.html in eigenständigem Fenster
browser.messageDisplayAction.onClicked.addListener(async (tab) => {
  const message = await browser.messageDisplay.getDisplayedMessage(tab.id);
  if (!message) {
    console.error("Keine Nachricht im Tab gefunden");
    return;
  }

  lastDisplayedMessageId = message.id;
  popupSourceTabId = tab.id;

  // Prüfe ob bereits ein Fenster offen ist
  if (popupWindowId !== null) {
    try {
      notifyPopupDisplayedMessageChanged(message.id);
      // Versuche das existierende Fenster zu fokussieren
      await browser.windows.update(popupWindowId, { focused: true });
      return;
    } catch (e) {
      // Fenster existiert nicht mehr, zurücksetzen
      popupWindowId = null;
    }
  }

  // Lade gespeicherte Fenstergröße oder verwende Standardwerte
  const savedSize = await browser.storage.local.get("popupWindowSize");
  const width = savedSize.popupWindowSize?.width || 560;
  const height = savedSize.popupWindowSize?.height || 800;

  // Öffne popup.html als eigenständiges Fenster mit Message-ID als URL-Parameter
  const popupUrl = browser.runtime.getURL(`popup.html?messageId=${message.id}`);

  const newWindow = await browser.windows.create({
    url: popupUrl,
    type: "popup",
    width: width,
    height: height,
  });

  popupWindowId = newWindow.id;
});

// Setze popupWindowId zurück wenn das Fenster geschlossen wird
browser.windows.onRemoved.addListener((windowId) => {
  if (windowId === popupWindowId) {
    popupWindowId = null;
    popupSourceTabId = null;
  }
});

// Compose Action - öffnet popup_compose.html je Compose-Tab in eigenständigem Fenster
const composePopupWindowIds = new Map(); // composeTabId -> windowId

browser.composeAction.onClicked.addListener(async (tab) => {
  const existingWindowId = composePopupWindowIds.get(tab.id);
  if (existingWindowId !== undefined) {
    try {
      await browser.windows.update(existingWindowId, { focused: true });
      return;
    } catch (e) {
      // Fenster existiert nicht mehr
      composePopupWindowIds.delete(tab.id);
    }
  }

  const savedSize = await browser.storage.local.get("composePopupWindowSize");
  const width = savedSize.composePopupWindowSize?.width || 900;
  const height = savedSize.composePopupWindowSize?.height || 700;

  // Position wird nicht gespeichert, sondern rechts oben am Verfassen-Fenster ausgerichtet
  const position = {};
  try {
    const composeWindow = await browser.windows.get(tab.windowId);
    position.left = Math.max(
      composeWindow.left,
      composeWindow.left + composeWindow.width - width - 20,
    );
    position.top = composeWindow.top + 80;
  } catch (error) {
    console.error("Position des Verfassen-Fensters unbekannt:", error);
  }

  const newWindow = await browser.windows.create({
    url: browser.runtime.getURL(`popup_compose.html?composeTabId=${tab.id}`),
    type: "popup",
    width: width,
    height: height,
    ...position,
  });
  composePopupWindowIds.set(tab.id, newWindow.id);
});

browser.windows.onRemoved.addListener((windowId) => {
  for (const [composeTabId, popupId] of composePopupWindowIds) {
    if (popupId === windowId) {
      composePopupWindowIds.delete(composeTabId);
    }
  }
});

// Wird das Compose-Fenster geschlossen (z. B. nach dem Senden), schließt auch das zugehörige Popup
browser.tabs.onRemoved.addListener(async (tabId) => {
  const popupId = composePopupWindowIds.get(tabId);
  if (popupId === undefined) {
    return;
  }
  composePopupWindowIds.delete(tabId);
  try {
    await browser.windows.remove(popupId);
  } catch (error) {
    console.error("Compose-Popup konnte nicht geschlossen werden:", error);
  }
});

async function closeMainPopupForMultiSelection(selectedMessages) {
  const selectedCount = selectedMessages?.messages?.length || 0;

  if (selectedCount <= 1 || popupWindowId === null) {
    return;
  }

  const windowIdToClose = popupWindowId;
  popupWindowId = null;

  try {
    await browser.windows.remove(windowIdToClose);
    console.log("Main popup closed because multiple messages are selected");
  } catch (error) {
    console.error("Error closing main popup after multi selection:", error);
  }
}

if (browser.mailTabs?.onSelectedMessagesChanged) {
  browser.mailTabs.onSelectedMessagesChanged.addListener(
    async (tab, selectedMessages) => {
      await closeMainPopupForMultiSelection(selectedMessages);
    },
  );
}

// Nachrichtenwechsel erkennen und an das Popup-Fenster weiterleiten
browser.messageDisplay.onMessageDisplayed.addListener(async (tab, message) => {
  if (popupSourceTabId !== null && tab.id !== popupSourceTabId) {
    return;
  }

  if (message) {
    lastDisplayedMessageId = message.id;
  }

  // Nur weiterleiten, wenn ein Popup-Fenster offen ist
  if (popupWindowId !== null && message) {
    notifyPopupDisplayedMessageChanged(message.id);
  }
});

async function sendEmailToServer(
  caseId,
  username,
  password,
  serverAddress,
  customFilename = null,
  messageId = null,
) {
  console.log("Case ID: " + caseId);
  const url = serverAddress + "/j-lawyer-io/rest/v1/cases/document/create";

  // Verwende übergebene messageId oder hole sie vom aktiven Tab als Fallback
  let messageData;
  if (messageId) {
    messageData = await browser.messages.get(messageId);
  } else {
    messageData = await getDisplayedMessageFromActiveTab();
  }
  console.log("Message Id: " + messageData.id);

  let rawMessage = await messenger.messages.getRaw(messageData.id, {
    decrypt: true,
  });

  // Der Inhalt der Message wird zu Base64 codiert
  const emailContentBase64 = await messageToBase64(rawMessage);

  // get date and time from message header
  let date = new Date(messageData.date);
  let dateString = formatDate(date);
  console.log("DateString: " + dateString);

  // Dateinamen erstellen
  let fileName;
  if (customFilename) {
    // Benutzer hat einen benutzerdefinierten Namen angegeben
    fileName = customFilename;
    // Stelle sicher, dass .eml Endung vorhanden ist
    if (!fileName.toLowerCase().endsWith(".eml")) {
      fileName += ".eml";
    }
    fileName = fileName.replace(/[\/\\:*?"<>|@]/g, "_");
  } else {
    // Automatischer Dateiname
    fileName =
      dateString + "_" + messageData.author + messageData.subject + ".eml";
    fileName = fileName.replace(/[\/\\:*?"<>|@]/g, "_");
  }

  let fileNamesArray = [];

  try {
    fileNamesArray = await getFilesInCase(
      caseId,
      username,
      password,
      serverAddress,
    );
    console.log("Empfangene Dateinamen: ", fileNamesArray);
  } catch (error) {
    console.error("Ein Fehler ist aufgetreten: ", error);
  }

  // check if fileName already exists
  if (fileNamesArray.includes(fileName)) {
    console.log("Datei existiert schon in der Akte");
    browser.runtime.sendMessage({
      type: "error",
      content: "Datei existiert schon in der Akte",
    });
    return;
  } else {
    // den Payload erstellen
    const payload = {
      base64content: emailContentBase64,
      caseId: caseId,
      fileName: fileName,
      folderId: selectedCaseFolderID,
      id: "",
      version: 0,
    };

    const headers = new Headers();
    const loginBase64Encoded = btoa(
      unescape(encodeURIComponent(username + ":" + password)),
    );
    headers.append("Authorization", "Basic " + loginBase64Encoded);
    headers.append("Content-Type", "application/json");

    try {
      const response = await fetch(url, {
        method: "PUT",
        headers: headers,
        body: JSON.stringify(payload),
      });

      if (!response.ok) {
        throw await buildDocumentUploadError(response, fileName);
      }

      const data = await response.json();
      documentUploadedId = data.id;
      console.log("Dokument ID: " + data.id);

      // Nur Ordner aktualisieren, wenn ein Ordner ausgewählt wurde
      if (
        selectedCaseFolderID &&
        selectedCaseFolderID !== null &&
        selectedCaseFolderID !== "null"
      ) {
        await updateDocumentFolder(
          username,
          password,
          serverAddress,
          selectedCaseFolderID,
        );
      } else {
        console.log("Kein Ordner ausgewählt, überspringe updateDocumentFolder");
      }

      // creationDate auf das E-Mail-Datum setzen (nicht den Veraktungszeitpunkt)
      try {
        await updateDocumentCreationDate(
          data.id,
          date,
          caseId,
          username,
          password,
          serverAddress,
          fileName,
          selectedCaseFolderID,
          data,
        );
        await logActivity(
          "sendEmailToServer",
          "creationDate gesetzt auf: " + date.toISOString(),
        );
      } catch (dateError) {
        console.error("Fehler beim Setzen des creationDate:", dateError);
        // Nicht abbrechen - das Dokument wurde bereits gespeichert
      }

      await logActivity("sendEmailToServer", "Email gespeichert: " + fileName);

      browser.runtime.sendMessage({ type: "success" });

      // Der Nachricht wird der Tag "veraktet" hinzugefügt
      await addTagToMessage(messageData, "veraktet", "#000080");

      const result = await browser.storage.local.get([
        "username",
        "password",
        "serverAddress",
        "selectedTags",
      ]);
      // Überprüfen, ob selectedTags nicht leer ist
      if (result.selectedTags && result.selectedTags.length > 0) {
        for (let documentTag of result.selectedTags) {
          await setDocumentTag(
            result.username,
            result.password,
            result.serverAddress,
            documentTag,
          );
          await logActivity(
            "sendEmailToServer",
            "Tag hinzugefügt: " + documentTag,
          );
        }
      }

      // Überprüfen, ob die Option "Email nach Zuordnung in Papierkorb verschieben" gesetzt ist
      const moveToTrashResult = await browser.storage.local.get("moveToTrash");
      if (moveToTrashResult.moveToTrash) {
        await browser.messages.delete([messageData.id]);
        await logActivity(
          "sendEmailToServer",
          "Email in Papierkorb verschoben",
        );
      }

      await browser.storage.local.remove("selectedTags");
      const selectedTagsResult =
        await browser.storage.local.get("selectedTags");
      console.log("selectedTags: " + selectedTagsResult.selectedTags);
    } catch (error) {
      console.log("Error:", error);
      browser.runtime.sendMessage({ type: "error", content: error.message });
    }
  }
  logActivity("sendEmailToServer", { caseId, fileName });
}

async function sendOnlyMessageToServer(
  caseId,
  username,
  password,
  serverAddress,
  customFilename = null,
  messageId = null,
  options = {},
) {
  const shouldNotify = options.notify !== false;
  const shouldClearSelectedTags = options.clearSelectedTags !== false;
  console.log("Case ID: " + caseId);
  const url = serverAddress + "/j-lawyer-io/rest/v1/cases/document/create";

  // Verwende übergebene messageId oder hole sie vom aktiven Tab als Fallback
  let messageData;
  if (messageId) {
    messageData = await browser.messages.get(messageId);
  } else {
    messageData = await getDisplayedMessageFromActiveTab();
  }
  console.log("Message Id: " + messageData.id);

  let rawMessage = await messenger.messages.getRaw(messageData.id, {
    decrypt: true,
  });

  // let message = rawMessage.message;

  let message;
  try {
    message = removeAttachmentsFromRFC2822(rawMessage);
  } catch (error) {
    console.error("Fehler beim Entfernen der Anhänge:", error);
    message = rawMessage;
  }

  //message = await removeAttachmentsFromMessage(deineMessageId); // neue API-Methode

  // Der Inhalt der Message wird zu Base64 codiert
  const emailContentBase64 = await messageToBase64(message);

  // get date and time from message header
  let date = new Date(messageData.date);
  let dateString = formatDate(date);
  console.log("DateString: " + dateString);

  // Dateinamen erstellen
  let fileName;
  if (customFilename) {
    // Benutzer hat einen benutzerdefinierten Namen angegeben
    fileName = customFilename;
    // Stelle sicher, dass .eml Endung vorhanden ist
    if (!fileName.toLowerCase().endsWith(".eml")) {
      fileName += ".eml";
    }
    fileName = fileName.replace(/[\/\\:*?"<>|@]/g, "_");
  } else {
    // Automatischer Dateiname
    fileName =
      dateString + "_" + messageData.author + messageData.subject + ".eml";
    fileName = fileName.replace(/[\/\\:*?"<>|@]/g, "_");
  }

  // get documents in case
  let fileNamesArray = [];

  try {
    fileNamesArray = await getFilesInCase(
      caseId,
      username,
      password,
      serverAddress,
    );
    console.log("Empfangene Dateinamen: ", fileNamesArray);
  } catch (error) {
    console.error("Ein Fehler ist aufgetreten: ", error);
  }

  // check if fileName already exists
  if (fileNamesArray.includes(fileName)) {
    console.log("Datei existiert schon in der Akte");
    const errorMessage = "Datei existiert schon in der Akte";
    if (shouldNotify) {
      browser.runtime.sendMessage({
        type: "error",
        content: errorMessage,
      });
    }
    return { ok: false, error: errorMessage };
  } else {
    // den Payload erstellen
    const payload = {
      base64content: emailContentBase64,
      caseId: caseId,
      fileName: fileName,
      folderId: selectedCaseFolderID,
      id: "",
      version: 0,
    };

    const headers = new Headers();
    const loginBase64Encoded = btoa(
      unescape(encodeURIComponent(username + ":" + password)),
    );
    headers.append("Authorization", "Basic " + loginBase64Encoded);
    // headers.append('Authorization', 'Basic ' + btoa('' + username + ':' + password + ''));
    headers.append("Content-Type", "application/json");

    try {
      const response = await fetch(url, {
        method: "PUT",
        headers: headers,
        body: JSON.stringify(payload),
      });

      if (!response.ok) {
        throw await buildDocumentUploadError(response, fileName);
      }

      const data = await response.json();
      documentUploadedId = data.id;
      console.log("Dokument ID: " + data.id);

      // Nur Ordner aktualisieren, wenn ein Ordner ausgewählt wurde
      if (
        selectedCaseFolderID &&
        selectedCaseFolderID !== null &&
        selectedCaseFolderID !== "null"
      ) {
        await updateDocumentFolder(
          username,
          password,
          serverAddress,
          selectedCaseFolderID,
        );
      } else {
        console.log("Kein Ordner ausgewählt, überspringe updateDocumentFolder");
      }

      // creationDate auf das E-Mail-Datum setzen (nicht den Veraktungszeitpunkt)
      try {
        await updateDocumentCreationDate(
          data.id,
          date,
          caseId,
          username,
          password,
          serverAddress,
          fileName,
          selectedCaseFolderID,
          data,
        );
        await logActivity(
          "sendOnlyMessageToServer",
          "creationDate gesetzt auf: " + date.toISOString(),
        );
      } catch (dateError) {
        console.error("Fehler beim Setzen des creationDate:", dateError);
        // Nicht abbrechen - das Dokument wurde bereits gespeichert
      }

      await logActivity(
        "sendOnlyMessageToServer",
        "Email gespeichert: " + fileName,
      );

      if (shouldNotify) {
        browser.runtime.sendMessage({ type: "success" });
      }

      // Der Nachricht wird der Tag "veraktet" hinzugefügt
      await addTagToMessage(messageData, "veraktet", "#000080");

      const result = await browser.storage.local.get([
        "username",
        "password",
        "serverAddress",
        "selectedTags",
      ]);
      // Überprüfen, ob selectedTags nicht leer ist
      if (result.selectedTags && result.selectedTags.length > 0) {
        for (let documentTag of result.selectedTags) {
          await setDocumentTag(
            result.username,
            result.password,
            result.serverAddress,
            documentTag,
          );
          await logActivity(
            "sendOnlyMessageToServer",
            "Tag hinzugefügt: " + documentTag,
          );
        }
      }

      // Überprüfen, ob die Option "Email nach Zuordnung in Papierkorb verschieben" gesetzt ist
      // const moveToTrashResult = await browser.storage.local.get("moveToTrash");
      // if (moveToTrashResult.moveToTrash) {
      //     await browser.messages.delete([messageData.id]);
      //     await logActivity("sendOnlyMessageToServer", "Email in Papierkorb verschoben");
      // }

      if (shouldClearSelectedTags) {
        await browser.storage.local.remove("selectedTags");
        const selectedTagsResult =
          await browser.storage.local.get("selectedTags");
        console.log("selectedTags: " + selectedTagsResult.selectedTags);
      }
      return { ok: true, documentId: data.id, fileName: fileName };
    } catch (error) {
      console.log("Error:", error);
      if (shouldNotify) {
        browser.runtime.sendMessage({ type: "error", content: error.message });
      }
      return { ok: false, error: error.message };
    }
  }
  logActivity("sendOnlyMessageToServer", { caseId, fileName });
}

// Liefert { uploaded, failed, error, skippedReason }; mit options.notify === false
// bleiben Rückmeldungen ans Popup aus (der Aufrufer meldet dann selbst das Gesamtergebnis)
async function sendAttachmentsToServer(
  caseId,
  username,
  password,
  serverAddress,
  messageId = null,
  options = {},
) {
  const notifyPopup = (popupMessage) => {
    if (options.notify !== false) {
      browser.runtime.sendMessage(popupMessage);
    }
  };
  console.log("Case ID: " + caseId);
  const url = serverAddress + "/j-lawyer-io/rest/v1/cases/document/create";

  // Verwende übergebene messageId oder hole sie vom aktiven Tab als Fallback
  let messageData;
  if (messageId) {
    messageData = await browser.messages.get(messageId);
  } else {
    messageData = await getDisplayedMessageFromActiveTab();
  }
  console.log("Message Id: " + messageData.id);

  // Attachments holen
  let attachments = await browser.messages.listAttachments(messageData.id);
  console.log("Attachments gefunden:", attachments.length);

  // In den Einstellungen ausgeschlossene Anhänge überspringen
  const exclusionSettings = await loadAttachmentExclusionSettings();
  const { included, excluded } = splitExcludedAttachments(
    attachments,
    exclusionSettings,
  );
  if (excluded.length > 0) {
    await logActivity("sendAttachmentsToServer", {
      excludedAttachments: excluded,
    });
  }
  if (attachments.length > 0 && included.length === 0) {
    const errorMessage = i18nMessage("allAttachmentsExcludedFeedback");
    notifyPopup({ type: "error", content: errorMessage });
    return {
      uploaded: 0,
      failed: [],
      error: errorMessage,
      skippedReason: "allExcluded",
    };
  }
  attachments = included;

  // Überprüfen, ob Attachments vorhanden sind
  if (attachments.length === 0) {
    console.log("Keine Attachments in der Nachricht vorhanden.");
    const errorMessage = "Keine Attachments in der Nachricht vorhanden.";
    notifyPopup({ type: "error", content: errorMessage });
    return {
      uploaded: 0,
      failed: [],
      error: errorMessage,
      skippedReason: "noAttachments",
    };
  }

  const selectedTagsResult = await browser.storage.local.get("selectedTags");
  const selectedTagsSnapshot = Array.isArray(selectedTagsResult.selectedTags)
    ? selectedTagsResult.selectedTags
    : [];
  documentIdsToTag = [];

  // Datum und Zeit einmal für alle Attachments generieren
  let date = new Date(messageData.date);
  let dateString = formatDate(date);
  console.log("DateString: " + dateString);

  // Dateinamen-Liste einmal für alle Attachments abrufen
  let fileNamesArray = [];
  try {
    fileNamesArray = await getFilesInCase(
      caseId,
      username,
      password,
      serverAddress,
    );
    console.log("Empfangene Dateinamen:", fileNamesArray.length, "Dateien");
  } catch (error) {
    console.error("Fehler beim Abrufen der Dateinamen:", error);
    const errorMessage = "Fehler beim Abrufen der vorhandenen Dateien";
    notifyPopup({ type: "error", content: errorMessage });
    return {
      uploaded: 0,
      failed: [],
      error: errorMessage,
      skippedReason: null,
    };
  }

  // Tracking für Verarbeitung
  const processedFiles = [];
  const errors = [];
  let attachmentCounter = 0;

  // Headers einmal erstellen
  const headers = new Headers();
  const loginBase64Encoded = btoa(
    unescape(encodeURIComponent(username + ":" + password)),
  );
  headers.append("Authorization", "Basic " + loginBase64Encoded);
  headers.append("Content-Type", "application/json");

  for (let att of attachments) {
    attachmentCounter++;
    console.log(
      `Verarbeite Attachment ${attachmentCounter}/${attachments.length}: ${att.name}`,
    );

    try {
      // Attachment-Datei abrufen
      let file = await browser.messages.getAttachmentFile(
        messageData.id,
        att.partName,
      );

      console.log(`ContentType für ${att.name}: ${att.contentType}`);

      // Nur arrayBuffer() verwenden, text() wird nicht benötigt
      let buffer = await file.arrayBuffer();
      let uint8Array = new Uint8Array(buffer);
      const emailContentBase64 = uint8ArrayToBase64(uint8Array);

      // Eindeutigen Dateinamen erstellen
      let fileName = dateString + "_" + att.name;
      fileName = fileName.replace(/[\/\\:*?"<>|@]/g, "_");

      // Bei Duplikaten Counter hinzufügen
      let finalFileName = fileName;
      let duplicateCounter = 1;
      while (
        fileNamesArray.includes(finalFileName) ||
        processedFiles.includes(finalFileName)
      ) {
        const nameParts = fileName.split(".");
        if (nameParts.length > 1) {
          const extension = nameParts.pop();
          const baseName = nameParts.join(".");
          finalFileName = `${baseName}_${duplicateCounter}.${extension}`;
        } else {
          finalFileName = `${fileName}_${duplicateCounter}`;
        }
        duplicateCounter++;
      }

      if (finalFileName !== fileName) {
        console.log(
          `Dateiname geändert von "${fileName}" zu "${finalFileName}" wegen Duplikat`,
        );
      }

      console.log(
        `CasefolderID für Attachment "${finalFileName}": ${selectedCaseFolderID}`,
      );

      // Payload erstellen
      const payload = {
        base64content: emailContentBase64,
        caseId: caseId,
        fileName: finalFileName,
        folderId: selectedCaseFolderID,
        id: "",
        version: 0,
      };

      // Upload versuchen
      const response = await fetch(url, {
        method: "PUT",
        headers: headers,
        body: JSON.stringify(payload),
      });

      if (!response.ok) {
        throw await buildDocumentUploadError(response, finalFileName);
      }

      const data = await response.json();
      console.log(`Dokument ID für "${finalFileName}": ${data.id}`);

      // Erfolg vermerken
      documentIdsToTag.push({ id: data.id, fileName: finalFileName });
      processedFiles.push(finalFileName);
    } catch (error) {
      console.error(
        `Fehler beim Verarbeiten von Attachment "${att.name}":`,
        error,
      );
      errors.push({
        fileName: att.name,
        error: error.message,
      });
    }
  }

  // Ergebnis-Summary
  console.log(
    `Attachment-Verarbeitung abgeschlossen: ${processedFiles.length}/${attachments.length} erfolgreich`,
  );

  if (errors.length > 0) {
    console.error("Fehler bei folgenden Attachments:", errors);
    const errorMessage = `${errors.length} von ${attachments.length} Attachments konnten nicht hochgeladen werden: ${errors.map((e) => e.fileName).join(", ")}`;
    notifyPopup({ type: "error", content: errorMessage });
  }

  // Nur Success-Message senden wenn mindestens ein Attachment erfolgreich war
  if (processedFiles.length > 0) {
    notifyPopup({
      type: "success",
      content: `${processedFiles.length} Attachment(s) erfolgreich hochgeladen`,
    });

    // Tags und Ordner setzen
    await setDocumentTagsAndFolderForAttachments(
      selectedTagsSnapshot,
      documentIdsToTag.slice(),
      false,
    );
  }

  documentIdsToTag = [];

  // Zusätzlich alle MIME-Parts durchsuchen (für inline Attachments)
  // Übergebe bereits verarbeitete Dateien um Duplikate zu vermeiden
  const mimePartResult = await sendAllMimePartsToServer(
    caseId,
    username,
    password,
    serverAddress,
    processedFiles,
    selectedTagsSnapshot,
    messageData.id,
    exclusionSettings,
    options,
  );

  await browser.storage.local.remove("selectedTags");

  // Logging mit allen verarbeiteten Dateien
  await logActivity("sendAttachmentsToServer", {
    caseId,
    processedFiles: processedFiles,
    totalAttachments: attachments.length,
    successCount: processedFiles.length,
    errorCount: errors.length,
  });

  return {
    uploaded: processedFiles.length + mimePartResult.uploaded,
    failed: [...errors, ...mimePartResult.failed],
    error: mimePartResult.error,
    skippedReason: null,
  };
}

async function sendEmailToServerAfterSend(
  caseIdToSaveToAfterSend,
  selectedCaseFolderIDAfterSend,
  username,
  password,
  serverAddress,
  customFilename = null,
  sentMessage = null,
  selectedTagsAfterSend = [],
) {
  console.log("Es wird versucht, die Email in der Akte zu speichern");
  console.log(
    "selectedCaseFolderIDAfterSend: " + selectedCaseFolderIDAfterSend,
  );
  selectedCaseFolderID = selectedCaseFolderIDAfterSend;

  const url = serverAddress + "/j-lawyer-io/rest/v1/cases/document/create";
  const messageToSave = sentMessage || lastMessageData?.messages?.[0];

  if (!messageToSave) {
    throw new Error("Keine gesendete Nachricht zum Speichern gefunden.");
  }

  const rawMessage = await messenger.messages.getRaw(messageToSave.id, {
    decrypt: true,
  });

  addTagToMessage(messageToSave, "veraktet", "#000080");

  // Der Inhalt der Message wird zu Base64 codiert
  const emailContentBase64 = await messageToBase64(rawMessage);

  // Erhalte das aktuelle Datum und die Uhrzeit
  let date = new Date();

  let year = date.getFullYear();
  let month = ("0" + (date.getMonth() + 1)).slice(-2);
  let day = ("0" + date.getDate()).slice(-2);
  let hours = ("0" + date.getHours()).slice(-2);
  let minutes = ("0" + date.getMinutes()).slice(-2);

  let dateString = `${year}-${month}-${day}_${hours}-${minutes}`;

  console.log(dateString); // Gibt das Datum und die Uhrzeit im Format YYYY-MM-DD_HH-MM aus

  // Dateinamen erstellen
  let fileName;
  if (customFilename) {
    // Benutzer hat einen benutzerdefinierten Namen angegeben
    fileName = customFilename;
    // Stelle sicher, dass .eml Endung vorhanden ist
    if (!fileName.toLowerCase().endsWith(".eml")) {
      fileName += ".eml";
    }
    fileName = fileName.replace(/[\/\\:*?"<>|@]/g, "_");
  } else {
    // Automatischer Dateiname
    fileName = dateString + "_" + messageToSave.subject + ".eml";
    fileName = fileName.replace(/[\/\\:*?"<>|@]/g, "_");
  }

  // den Payload erstellen
  const payload = {
    base64content: emailContentBase64,
    caseId: caseIdToSaveToAfterSend,
    fileName: fileName,
    folderId: selectedCaseFolderID,
    id: "",
    version: 0,
  };

  const headers = new Headers();
  const loginBase64Encoded = btoa(
    unescape(encodeURIComponent(username + ":" + password)),
  );
  headers.append("Authorization", "Basic " + loginBase64Encoded);
  // headers.append('Authorization', 'Basic ' + btoa('' + username + ':' + password + ''));
  headers.append("Content-Type", "application/json");

  try {
    const response = await fetch(url, {
      method: "PUT",
      headers: headers,
      body: JSON.stringify(payload),
    });

    if (!response.ok) {
      throw await buildDocumentUploadError(response, fileName);
    }

    const data = await response.json();
    documentUploadedId = data.id;
    console.log("Dokument ID: " + data.id);

    // Nur Ordner aktualisieren, wenn ein Ordner ausgewählt wurde
    if (
      selectedCaseFolderID &&
      selectedCaseFolderID !== null &&
      selectedCaseFolderID !== "null"
    ) {
      updateDocumentFolder(
        username,
        password,
        serverAddress,
        selectedCaseFolderID,
      );
    } else {
      console.log("Kein Ordner ausgewählt, überspringe updateDocumentFolder");
    }

    console.log("E-Mail wurde erfolgreich gespeichert");

    if (selectedTagsAfterSend.length > 0) {
      for (let documentTag of selectedTagsAfterSend) {
        await setDocumentTag(username, password, serverAddress, documentTag);
      }
    } else {
      console.log("Keine Tags ausgewählt");
    }
  } catch (error) {
    console.log("Error:", error);
    browser.runtime.sendMessage({ type: "error", content: error.message });
    throw error;
  }

  logActivity("sendEmailToServerAfterSend", {
    caseIdToSaveToAfterSend,
    fileName,
  });
}

function getDisplayedMessageFromActiveTab() {
  return browser.mailTabs
    .query({ active: true, currentWindow: true })
    .then((tabs) => {
      if (tabs.length === 0) {
        // Wenn kein aktiver mailTab gefunden wird, den aktiven Tab im Fenster abrufen
        return browser.tabs.query({ active: true, currentWindow: true });
      }
      return tabs;
    })
    .then((tabs) => {
      if (tabs.length === 0) {
        throw new Error("Kein aktiver Tab gefunden.");
      }
      let currentTabId = tabs[0].id;
      return browser.messageDisplay.getDisplayedMessage(currentTabId);
    })
    .then((message) => {
      if (!message) {
        throw new Error("Keine Nachricht im aktiven Tab angezeigt.");
      }
      return message;
    });
}

function getCaseIdFromMessage(message) {
  if (!message?.caseId) {
    return null;
  }

  const caseId = String(message.caseId).trim();
  return caseId || null;
}

async function getFilesInCase(caseId, username, password, serverAddress) {
  const url =
    serverAddress + "/j-lawyer-io/rest/v1/cases/" + caseId + "/documents";

  const headers = new Headers();
  const loginBase64Encoded = btoa(
    unescape(encodeURIComponent(username + ":" + password)),
  );
  headers.append("Authorization", "Basic " + loginBase64Encoded);
  // headers.append('Authorization', 'Basic ' + btoa('' + username + ':' + password + ''));
  headers.append("Content-Type", "application/json");

  return fetch(url, {
    method: "GET",
    headers: headers,
  })
    .then((response) => {
      if (!response.ok) {
        throw new Error("Network response was not ok");
      }
      return response.json();
    })
    .then((data) => {
      const valuesArray = data.map((item) => item.name);
      return valuesArray;
    });
}

async function getFilesInCaseToDownload(
  caseId,
  username,
  password,
  serverAddress,
) {
  const url = `${serverAddress}/j-lawyer-io/rest/v1/cases/${caseId}/documents`;

  try {
    const headers = new Headers();
    // Zugangsdaten als UTF-8 kodieren (wie bei allen anderen Anfragen), sonst 401 bei Umlauten o. Ä.
    const loginBase64Encoded = btoa(
      unescape(encodeURIComponent(username + ":" + password)),
    );
    headers.append("Authorization", "Basic " + loginBase64Encoded);
    headers.append("Content-Type", "application/json");

    // HTTP GET Request ausführen
    const response = await fetch(url, {
      method: "GET",
      headers: headers,
    });

    // Überprüfen, ob der Response erfolgreich war
    if (!response.ok) {
      throw new Error("Network response was not ok");
    }

    // JSON-Daten aus der Antwort extrahieren
    const data = await response.json();
    return data;
  } catch (error) {
    console.error("Error fetching documents:", error);
    throw error; // Fehler weitergeben, falls die aufrufende Funktion ihn behandeln möchte
  }
}

async function getFileByIdToDownload(
  fileId,
  username,
  password,
  serverAddress,
) {
  const url =
    serverAddress +
    "/j-lawyer-io/rest/v1/cases/document/" +
    fileId +
    "/content";

  const headers = new Headers();
  const loginBase64Encoded = btoa(
    unescape(encodeURIComponent(username + ":" + password)),
  );
  headers.append("Authorization", "Basic " + loginBase64Encoded);
  // headers.append('Authorization', 'Basic ' + btoa('' + username + ':' + password + ''));
  headers.append("Content-Type", "application/json");

  return fetch(url, {
    method: "GET",
    headers: headers,
  })
    .then((response) => {
      if (!response.ok) {
        throw new Error("Network response was not ok");
      }
      return response.json();
    })
    .then((data) => {
      return data;
    });
}

function findCaseBySubject(data, subject) {
  for (let item of data) {
    if (item.fileNumber === subject) {
      return item.name;
    }
  }
  return null;
}

// zu base64 codiert, inkl. utf8
async function messageToBase64(rawMessage) {
  try {
    // Den Nachrichteninhalt in Base64 codieren
    let bytes = new Uint8Array(rawMessage.length);
    for (let i = 0; i < rawMessage.length; i++) {
      bytes[i] = rawMessage.charCodeAt(i) & 0xff;
    }
    let file = new File([bytes], `message.eml`, { type: "message/rfc822" });

    // Datei als Base64 lesen
    return new Promise((resolve, reject) => {
      let reader = new FileReader();
      reader.onload = function (event) {
        // Base64-String ohne den Anfangsteil "data:..." extrahieren
        let base64Message = event.target.result.split(",")[1];
        console.log(base64Message);
        resolve(base64Message);
      };
      reader.onerror = function (error) {
        console.error("Fehler beim Lesen der Datei:", error);
        reject(error);
      };
      reader.readAsDataURL(file);
    });
  } catch (error) {
    console.error("Fehler beim Umwandeln der Nachricht in Base64:", error);
    throw error;
  }
}

function formatDate(input) {
  const date = new Date(input);
  const year = date.getFullYear();
  const month = (date.getMonth() + 1).toString().padStart(2, "0");
  const day = date.getDate().toString().padStart(2, "0");
  const hours = date.getHours().toString().padStart(2, "0");
  const minutes = date.getMinutes().toString().padStart(2, "0");
  return `${year}-${month}-${day}_${hours}-${minutes}`;
}

async function readOptionalJsonResponse(response) {
  const responseText = await response.text();
  if (!responseText) {
    return null;
  }

  try {
    return JSON.parse(responseText);
  } catch (error) {
    return null;
  }
}

async function buildDocumentUploadError(response, fileName) {
  const errorText = await response.text();
  const details = [
    `Upload fehlgeschlagen: HTTP ${response.status} ${response.statusText}`,
    fileName ? `Datei: ${fileName}` : null,
    fileName ? `Dateiname-Länge: ${fileName.length}` : null,
    errorText ? `Serverantwort: ${errorText}` : "Serverantwort: leer",
  ].filter(Boolean);

  return new Error(details.join(" | "));
}

async function setDocumentTag(username, password, serverAddress, documentTag) {
  const headers = new Headers();
  const loginBase64Encoded = btoa(
    unescape(encodeURIComponent(username + ":" + password)),
  );
  headers.append("Authorization", "Basic " + loginBase64Encoded);
  // headers.append('Authorization', 'Basic ' + btoa('' + username + ':' + password + ''));
  headers.append("Content-Type", "application/json");

  const id = documentUploadedId;

  const url =
    serverAddress + "/j-lawyer-io/rest/v5/cases/documents/" + id + "/tags";

  // den Payload erstellen
  const payload = {
    name: documentTag,
  };

  const response = await fetch(url, {
    method: "PUT",
    headers: headers,
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    throw new Error("Network response was not ok");
  }

  return readOptionalJsonResponse(response);
}

async function setDocumentTagsAndFolderForAttachments(
  selectedTagsOverride = null,
  documentIdsOverride = null,
  shouldClearSelectedTags = true,
) {
  console.log("setDocumentTags aufgerufen");
  const selectedTags = Array.isArray(selectedTagsOverride)
    ? selectedTagsOverride
    : null;
  const docsToProcess = Array.isArray(documentIdsOverride)
    ? documentIdsOverride
    : documentIdsToTag;

  try {
    let result = await browser.storage.local.get([
      "username",
      "password",
      "serverAddress",
      "selectedTags",
    ]);
    try {
      console.log("selectedTags: ", selectedTags || result.selectedTags);
    } catch (error) {
      console.error(
        "Fehler beim Lesen des Speichers oder keine Etiketten ausgewählt: ",
        error,
      );
    }

    const headers = new Headers();
    const loginBase64Encoded = btoa(
      unescape(encodeURIComponent(result.username + ":" + result.password)),
    );

    headers.append("Authorization", "Basic " + loginBase64Encoded);
    headers.append("Content-Type", "application/json");

    // only if selectedTags is not empty
    const tagsToApply = selectedTags || result.selectedTags || [];
    if (tagsToApply.length > 0) {
      for (let documentTag of tagsToApply) {
        for (let docInfo of docsToProcess) {
          // Unterstütze sowohl alte Struktur (nur ID) als auch neue Struktur (Objekt mit id und fileName)
          const documentId = typeof docInfo === "object" ? docInfo.id : docInfo;
          console.log(
            "Das Dokument mit der ID " +
              documentId +
              " wird mit dem Tag " +
              documentTag +
              " an " +
              result.serverAddress +
              " gesendet",
          );

          const url =
            result.serverAddress +
            "/j-lawyer-io/rest/v5/cases/documents/" +
            documentId +
            "/tags";
          const payload = { name: documentTag };

          const response = await fetch(url, {
            method: "PUT",
            headers: headers,
            body: JSON.stringify(payload),
          });

          if (!response.ok) {
            throw new Error(
              `Network response was not ok for document ID ${documentId}`,
            );
          }
        }
      }
    } else {
      console.log("Keine Tags ausgewählt");
    }
  } catch (error) {
    console.error("Error in setDocumentTags:", error);
  }
  if (shouldClearSelectedTags) {
    await browser.storage.local.remove("selectedTags");
  }

  // set Folders for attachments
  try {
    let result = await browser.storage.local.get([
      "username",
      "password",
      "serverAddress",
    ]);
    try {
      console.log("selectedCaseFolderID: ", selectedCaseFolderID);
    } catch (error) {
      console.error("Fehler beim Lesen des ausgewählten Ordners: ", error);
    }

    const headers = new Headers();
    const loginBase64Encoded = btoa(
      unescape(encodeURIComponent(result.username + ":" + result.password)),
    );

    headers.append("Authorization", "Basic " + loginBase64Encoded);
    headers.append("Content-Type", "application/json");

    if (selectedCaseFolderID && selectedCaseFolderID.length > 0) {
      for (let docInfo of docsToProcess) {
        // Unterstütze sowohl alte Struktur (nur ID) als auch neue Struktur (Objekt mit id und fileName)
        const documentId = typeof docInfo === "object" ? docInfo.id : docInfo;
        const url =
          result.serverAddress + "/j-lawyer-io/rest/v1/cases/document/update";

        // den Payload erstellen
        const payload = {
          id: documentId,
          folderId: selectedCaseFolderID,
        };

        const response = await fetch(url, {
          method: "PUT",
          headers: headers,
          body: JSON.stringify(payload),
        });

        if (!response.ok) {
          throw new Error(
            `Network response was not ok for document ID ${documentId}`,
          );
        }
      }
    } else {
      console.log("Kein Ordner ausgewählt");
    }
  } catch (error) {
    console.error("Fehler in setDocumentTagsAndFolderForAttachments ", error);
  }

  // OCR für geeignete Dokumente anstoßen (wenn aktiviert)
  try {
    const ocrSettings = await browser.storage.local.get([
      "performOcr",
      "username",
      "password",
      "serverAddress",
    ]);
    if (ocrSettings.performOcr) {
      console.log("OCR ist aktiviert, prüfe Dokumente...");
      for (let docInfo of docsToProcess) {
        // Nur bei neuer Struktur mit fileName
        if (typeof docInfo === "object" && docInfo.fileName) {
          if (isOcrEligible(docInfo.fileName)) {
            console.log(
              `Starte OCR für: ${docInfo.fileName} (ID: ${docInfo.id})`,
            );
            await performOcrOnDocument(
              docInfo.id,
              ocrSettings.username,
              ocrSettings.password,
              ocrSettings.serverAddress,
            );
          } else {
            console.log(
              `Überspringe OCR für: ${docInfo.fileName} (kein geeigneter Dateityp)`,
            );
          }
        }
      }
    }
  } catch (ocrError) {
    console.warn("Fehler beim OCR-Prozess:", ocrError);
    // Nicht abbrechen - OCR ist optional
  }
}

// set document folder for messages and attachments
async function updateDocumentFolder(
  username,
  password,
  serverAddress,
  selectedCaseFolderID,
) {
  const headers = new Headers();
  const loginBase64Encoded = btoa(
    unescape(encodeURIComponent(username + ":" + password)),
  );
  headers.append("Authorization", "Basic " + loginBase64Encoded);
  // headers.append('Authorization', 'Basic ' + btoa('' + username + ':' + password + ''));
  headers.append("Content-Type", "application/json");

  const url = serverAddress + "/j-lawyer-io/rest/v1/cases/document/update";

  // den Payload erstellen
  const payload = {
    id: documentUploadedId,
    folderId: selectedCaseFolderID,
  };

  const response = await fetch(url, {
    method: "PUT",
    headers: headers,
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    throw new Error("Network response was not ok");
  }

  return readOptionalJsonResponse(response);
}

// Aktualisiert das creationDate eines Dokuments auf das E-Mail-Datum
async function updateDocumentCreationDate(
  documentId,
  emailDate,
  caseId,
  username,
  password,
  serverAddress,
  fileName,
  folderId = null,
  documentMetadata = null,
) {
  try {
    const headers = new Headers();
    const loginBase64Encoded = btoa(
      unescape(encodeURIComponent(username + ":" + password)),
    );
    headers.append("Authorization", "Basic " + loginBase64Encoded);
    headers.append("Content-Type", "application/json");

    const url = `${serverAddress}/j-lawyer-io/rest/v1/cases/document/update-metadata`;

    // E-Mail-Datum als ISO-String formatieren
    const emailDateISO = emailDate.toISOString();
    const currentDateISO = new Date().toISOString();

    let metadata =
      documentMetadata && typeof documentMetadata === "object"
        ? documentMetadata
        : {};
    try {
      const metadataUrl = `${serverAddress}/j-lawyer-io/rest/v1/cases/${caseId}/documents`;
      const metadataResponse = await fetch(metadataUrl, {
        method: "GET",
        headers: headers,
      });
      if (metadataResponse.ok) {
        const documents = await metadataResponse.json();
        const serverMetadata = Array.isArray(documents)
          ? documents.find((document) => document.id === documentId)
          : null;
        if (serverMetadata) {
          metadata = { ...serverMetadata, ...metadata };
        }
      } else {
        console.warn(
          "Dokument-Metadaten konnten nicht geladen werden:",
          metadataResponse.status,
          metadataResponse.statusText,
        );
      }
    } catch (metadataError) {
      console.warn(
        "Dokument-Metadaten konnten nicht geladen werden:",
        metadataError,
      );
    }
    const resolvedFolderId = folderId || selectedCaseFolderID || null;

    // Bestehende Server-Metadaten erhalten. Geratene Werte wie size=0 oder
    // version=1 koennen serverseitig zu 500-Fehlern fuehren.
    const payload = {
      ...metadata,
      caseId: metadata.caseId || caseId,
      changeDate: metadata.changeDate || currentDateISO,
      creationDate: emailDateISO,
      id: metadata.id || documentId,
      name: metadata.name || fileName,
    };

    if (resolvedFolderId && resolvedFolderId !== "null") {
      payload.folderId = resolvedFolderId;
    } else if (!("folderId" in payload)) {
      payload.folderId = null;
    }

    console.log("Update-Metadata Payload:", payload);

    const response = await fetch(url, {
      method: "PUT",
      headers: headers,
      body: JSON.stringify(payload),
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(
        "Fehler beim Aktualisieren des creationDate: " +
          response.status +
          " " +
          errorText,
      );
    }

    // Server gibt möglicherweise eine leere Antwort zurück
    const responseText = await response.text();
    let result = null;
    if (responseText) {
      try {
        result = JSON.parse(responseText);
      } catch (e) {
        // Leere oder ungültige JSON-Antwort ist ok
      }
    }
    return result;
  } catch (error) {
    console.error("Fehler in updateDocumentCreationDate:", error);
    throw error;
  }
}

// Führt OCR auf einem Dokument aus (für Bilder und PDFs)
async function performOcrOnDocument(
  documentId,
  username,
  password,
  serverAddress,
) {
  try {
    const headers = new Headers();
    const loginBase64Encoded = btoa(
      unescape(encodeURIComponent(username + ":" + password)),
    );
    headers.append("Authorization", "Basic " + loginBase64Encoded);
    headers.append("Content-Type", "application/json");

    const url = `${serverAddress}/j-lawyer-io/rest/v6/cases/document/${documentId}/perform-ocr`;

    const response = await fetch(url, {
      method: "PUT",
      headers: headers,
      body: JSON.stringify({}),
    });

    if (!response.ok) {
      const errorText = await response.text();
      console.warn(
        `OCR für Dokument ${documentId} fehlgeschlagen: ${response.status} - ${errorText}`,
      );
      return false;
    }

    console.log(`OCR für Dokument ${documentId} erfolgreich angestoßen`);
    return true;
  } catch (error) {
    console.warn(
      `OCR für Dokument ${documentId} fehlgeschlagen:`,
      error.message,
    );
    return false;
  }
}

// Prüft ob eine Datei für OCR geeignet ist (Bilder und PDFs)
function isOcrEligible(fileName) {
  if (!fileName) return false;
  const ext = fileName.split(".").pop().toLowerCase();
  const ocrExtensions = [
    "pdf",
    "jpg",
    "jpeg",
    "png",
    "gif",
    "tiff",
    "tif",
    "bmp",
  ];
  return ocrExtensions.includes(ext);
}

// comment: https://stackoverflow.com/questions/21797299/convert-base64-string-to-arraybuffer
function uint8ArrayToBase64(uint8Array) {
  let binaryString = "";
  uint8Array.forEach((byte) => {
    binaryString += String.fromCharCode(byte);
  });
  return btoa(binaryString);
}

async function addTagToMessage(message, tagName, tagColor) {
  const tag = await getOrCreateThunderbirdMessageTag(tagName, tagColor);
  const currentMessage = await browser.messages.get(message.id);
  const tags = currentMessage.tags || [];
  if (!tags.includes(tag.key)) {
    tags.push(tag.key);
  }

  await browser.messages.update(message.id, { tags });
}

// TODO: remove or refactor when alternative in API is available
function removeAttachmentsFromRFC2822(message) {
  // Extract the boundary from the Content-Type header
  const boundaryMatch = message.match(/boundary=("[^"]+"|'[^']+'|[^;\s]+)/);
  const boundary = boundaryMatch ? boundaryMatch[1].slice(1, -1) : null;

  if (!boundary) {
    throw new Error("Boundary not found in Content-Type header.");
  }

  // Split the message into parts using the boundary
  const parts = message.split(`--${boundary}`);

  // Iterate through parts and modify attachment bodies
  const modifiedParts = parts.map((part) => {
    const lines = part.split("\r\n\r\n"); // Split header and body
    const header = lines[0];

    if (header.includes("Content-Disposition: attachment")) {
      // Replace the body of attachments
      return `${header}\r\n\r\nThis attachment has been removed\r\n\r\n`;
    } else {
      // Keep non-attachment parts unchanged
      return part;
    }
  });

  // Join the modified parts back together
  const updatedMessage = modifiedParts.join(`--${boundary}`);

  return updatedMessage;
}

// async function removeAttachmentsFromMessage(messageId) {
//     try {
//         // Liste der Anhänge abrufen
//         const attachments = await browser.messages.listAttachments(messageId);

//         // Alle Anhänge durchlaufen und partNames sammeln
//         const partNames = attachments.map(att => att.partName);

//         // Anhänge löschen und durch Platzhalter ersetzen
//         await browser.messages.deleteAttachments(messageId, partNames);

//         console.log("Anhänge wurden entfernt und durch Platzhalter ersetzt.");
//     } catch (error) {
//         console.error("Fehler beim Entfernen der Anhänge:", error);
//     }
// }

// Empfangen der Nachrichten vom Popup
browser.runtime.onMessage.addListener((message) => {
  if (message.type === "getLastDisplayedMessageId" && message.source === "popup") {
    return Promise.resolve({ messageId: lastDisplayedMessageId });
  }

  if (message.type === "saveMessageForCombined" && message.source === "popup") {
    console.log("Das eingegebene Aktenzeichen: " + message.content);
    selectedCaseFolderID = message.selectedCaseFolderID;

    return browser.storage.local
      .get(["username", "password", "serverAddress"])
      .then(async (result) => {
        const caseId = getCaseIdFromMessage(message);

        if (!caseId) {
          return {
            ok: false,
            error: "Keine Akten-ID übergeben",
          };
        }

        return sendOnlyMessageToServer(
          caseId,
          result.username,
          result.password,
          result.serverAddress,
          message.customFilename,
          message.messageId,
          { notify: false, clearSelectedTags: false },
        );
      })
      .catch((error) => {
        console.error("Fehler beim Speichern der Nachricht:", error);
        return { ok: false, error: error.message };
      });
  }

  if (
    (message.type === "fileNumber" || message.type === "case") &&
    message.source === "popup"
  ) {
    console.log("Das gewählte Aktenzeichen: " + message.content);
    selectedCaseFolderID = message.selectedCaseFolderID;

    browser.storage.local
      .get(["username", "password", "serverAddress"])
      .then(async (result) => {
        const caseId = getCaseIdFromMessage(message);
        console.log("Die übergebene Akten-ID lautet: " + caseId);

        if (caseId) {
          sendEmailToServer(
            caseId,
            result.username,
            result.password,
            result.serverAddress,
            message.customFilename,
            message.messageId,
          );

          // TODO: Move to Trash - add option in options page

          /* try {
                    // Nachrichten-ID des gesendeten E-Mail-Headers abrufen
                    const messageId = sendInfo.messages[0].id;

                    // Das Konto und den Ordner der gesendeten Nachricht abrufen
                    const message = await browser.messages.get(messageId);
                    const accountId = message.folder.accountId;

                    // Den Papierkorb-Ordner des Kontos abrufen
                    const trashFolder = await browser.folders.getTrash(accountId);

                    // Nachricht in den Papierkorb verschieben
                    await browser.messages.move([messageId], trashFolder);
                    console.log("Nachricht in den Papierkorb verschoben.");
                } catch (error) {
                    console.error("Fehler beim Verschieben der Nachricht in den Papierkorb:", error);
                } */
        } else {
          console.log("Keine Akten-ID übergeben");
          browser.runtime.sendMessage({
            type: "error",
            content: "Keine Akten-ID übergeben",
          });
        }
      });
  }

  if (message.type === "saveMessageOnly" && message.source === "popup") {
    console.log("Das eingegebene Aktenzeichen: " + message.content);
    selectedCaseFolderID = message.selectedCaseFolderID;

    browser.storage.local
      .get(["username", "password", "serverAddress"])
      .then(async (result) => {
        const caseId = getCaseIdFromMessage(message);

        if (caseId) {
          await sendOnlyMessageToServer(
            caseId,
            result.username,
            result.password,
            result.serverAddress,
            message.customFilename,
            message.messageId,
          );
        } else {
          console.log("Keine Akten-ID übergeben");
          browser.runtime.sendMessage({
            type: "error",
            content: "Keine Akten-ID übergeben",
          });
        }
      });
  }

  if (message.type === "saveAttachments" && message.source === "popup") {
    console.log("Das eingegebene Aktenzeichen: " + message.content);
    selectedCaseFolderID = message.selectedCaseFolderID;

    browser.storage.local
      .get(["username", "password", "serverAddress"])
      .then(async (result) => {
        const caseId = getCaseIdFromMessage(message);

        if (caseId) {
          await sendAttachmentsToServer(
            caseId,
            result.username,
            result.password,
            result.serverAddress,
            message.messageId,
          );
        } else {
          console.log("Keine Akten-ID übergeben");
          browser.runtime.sendMessage({
            type: "error",
            content: "Keine Akten-ID übergeben",
          });
        }
      });
  }

  // Neue Message-Handler für Bildbearbeitung - Storage-basierte Kommunikation
  if (message.type === "overlay-ready") {
    console.log(
      "Background: overlay-ready message received - using storage-based communication",
    );
    return;
  }

  if (message.type === "load-image") {
    console.log(
      "Background: load-image message received - using storage-based communication",
    );
    return;
  }

  if (message.type === "image-cropped") {
    console.log(
      "Background: image-cropped message received - using storage-based communication",
    );
    return;
  }

  if (message.type === "skip-image") {
    console.log(
      "Background: skip-image message received - using storage-based communication",
    );
    return;
  }

  if (message.type === "finish-editing") {
    console.log(
      "Background: finish-editing message received - using storage-based communication",
    );
    return;
  }

  if (message.type === "cancel-editing") {
    console.log(
      "Background: cancel-editing message received - using storage-based communication",
    );
    return;
  }

  if (message.type === "show-finish-options") {
    console.log(
      "Background: show-finish-options message received - using storage-based communication",
    );
    return;
  }

  // Neu geöffnetes Popup fragt die bestehende Zuordnung seines Verfassen-Tabs ab, damit Anzeige
  // und Speichern nach dem Senden übereinstimmen
  if (
    message.type === "getComposeCaseState" &&
    message.source === "popup_compose"
  ) {
    return (async () => {
      const composeTabKey = getComposeTabKey(message.composeTabId);
      let pendingSave = pendingAfterSendByTabId.get(composeTabKey);
      if (!pendingSave?.caseIdToSaveToAfterSend) {
        const stored = await browser.storage.local.get(AFTER_SEND_STORAGE_KEYS);
        pendingSave = isStoredAfterSendStateForComposeTab(stored, composeTabKey)
          ? stored
          : null;
      }
      if (!pendingSave?.caseIdToSaveToAfterSend) {
        return { state: null };
      }
      const context = await getComposeCaseContext(message.composeTabId);
      const caseData =
        context?.caseData?.id === pendingSave.caseIdToSaveToAfterSend
          ? context.caseData
          : { id: pendingSave.caseIdToSaveToAfterSend };
      return {
        state: {
          caseData,
          chosenManually: context?.chosenManually === true,
          selectedCaseFolderID: pendingSave.selectedCaseFolderIDAfterSend ?? null,
          selectedTags: Array.isArray(pendingSave.selectedTagsAfterSend)
            ? pendingSave.selectedTagsAfterSend
            : [],
        },
      };
    })();
  }

  // Popup hebt eine automatisch gewählte Akte wieder auf (#115): nichts mehr nach dem Senden speichern
  if (
    message.type === "clearSaveToCaseAfterSend" &&
    message.source === "popup_compose"
  ) {
    return (async () => {
      await clearAfterSendState(message.composeTabId);
      await removeComposeCaseContext(message.composeTabId);
      if (menuBuiltForTabId === message.composeTabId) {
        await rebuildComposeMenus(message.composeTabId);
      }
      return { ok: true };
    })();
  }

  if (
    message.type === "saveToCaseAfterSend" &&
    message.source === "popup_compose"
  ) {
    const composeTabKey = getComposeTabKey(message.composeTabId);
    const existingPendingSave = pendingAfterSendByTabId.get(composeTabKey);
    extensionUsed = true; // Nachricht soll nur gespeichert werden, wenn Extension genutzt

    console.log("Aktenzeichen: " + message.content);

    const messageCaseId = getCaseIdFromMessage(message);
    const existingPendingSaveForSameCase =
      existingPendingSave?.caseIdToSaveToAfterSend === messageCaseId
        ? existingPendingSave
        : null;
    if (messageCaseId) {
      const initialPendingSave = {
        caseIdToSaveToAfterSend: messageCaseId,
        selectedCaseFolderIDAfterSend: message.selectedCaseFolderID,
        customFilenameToSaveAfterSend: Object.prototype.hasOwnProperty.call(
          message,
          "customFilename",
        )
          ? message.customFilename || null
          : existingPendingSaveForSameCase?.customFilenameToSaveAfterSend ||
            null,
        composeTabIdToSaveAfterSend: composeTabKey,
        selectedTagsAfterSend: Array.isArray(message.selectedTags)
          ? message.selectedTags
          : existingPendingSaveForSameCase?.selectedTagsAfterSend || [],
      };
      pendingAfterSendByTabId.set(composeTabKey, initialPendingSave);
      browser.storage.local.set(initialPendingSave).catch((error) => {
        console.error("Fehler beim Speichern des Pending-Zustands:", error);
      });
    }

    // Akte für Vorlagen und Dokumente dieses Tabs merken; bei gleicher Akte (Ordner- oder
    // Etikettenwechsel) bleiben die geladenen Dokumente bis zum Neuladen sichtbar
    const caseContextReady = messageCaseId
      ? updateComposeCaseContexts((contexts) => {
          const key = getComposeTabKey(message.composeTabId);
          const sameCase = contexts[key]?.caseData?.id === messageCaseId;
          contexts[key] = {
            caseData: {
              ...(message.currentSelectedCase || {}),
              id: messageCaseId,
            },
            // Für ein neu geöffnetes Popup: eine von Hand gewählte Akte ändert die Erkennung nicht
            chosenManually: message.chosenManually === true,
            documents: sameCase ? contexts[key].documents : [],
            folders: sameCase ? contexts[key].folders : null,
          };
        }).catch((error) => {
          // Betrifft nur das Kontextmenü, das Speichern nach dem Senden funktioniert trotzdem
          console.error("Aktenkontext für das Kontextmenü nicht gespeichert:", error);
        })
      : Promise.resolve();

    // Antwort erst, wenn die Zuordnung steht, damit das Popup erst dann Erfolg meldet
    return (async () => {
      let loginData;
      try {
        await caseContextReady;
        loginData = await browser.storage.local.get([
          "username",
          "password",
          "serverAddress",
        ]);

        // Aktualisieren oder Erstellen der caseIdToSaveToAfterSend im Storage
        const caseIdToSaveToAfterSend = getCaseIdFromMessage(message);

        if (!caseIdToSaveToAfterSend) {
          throw new Error(
            "Keine Akten-ID für das Speichern nach Versand übergeben.",
          );
        }

        const pendingSave = {
          caseIdToSaveToAfterSend: caseIdToSaveToAfterSend,
          selectedCaseFolderIDAfterSend: message.selectedCaseFolderID,
          customFilenameToSaveAfterSend: Object.prototype.hasOwnProperty.call(
            message,
            "customFilename",
          )
            ? message.customFilename || null
            : existingPendingSaveForSameCase?.customFilenameToSaveAfterSend ||
              null,
          composeTabIdToSaveAfterSend: composeTabKey,
          selectedTagsAfterSend: Array.isArray(message.selectedTags)
            ? message.selectedTags
            : existingPendingSaveForSameCase?.selectedTagsAfterSend || [],
        };

        pendingAfterSendByTabId.set(composeTabKey, pendingSave);
        extensionUsed = true;

        await browser.storage.local.set(pendingSave);
        console.log(
          "caseIdToSaveToAfterSend gesetzt auf: ",
          caseIdToSaveToAfterSend,
        );
        console.log(
          "selectedCaseFolderIDAfterSend gesetzt auf: ",
          message.selectedCaseFolderID,
        );
        console.log(
          "customFilenameToSaveAfterSend gesetzt auf: ",
          message.customFilename,
        );

        // Dokumente und Ordner für das Kontextmenü dieses Tabs im Hintergrund laden
        loadComposeCaseDocuments(
          message.composeTabId,
          caseIdToSaveToAfterSend,
          loginData,
        ).catch((error) => {
          console.error(
            "Fehler beim Laden der Dokumente für den ausgewählten Fall:",
            error,
          );
        });
        return { ok: true };
      } catch (error) {
        console.error("Fehler beim Vorbereiten des Speicherns:", error);
        await clearAfterSendState(message.composeTabId);
        return { ok: false, error: error.message };
      }
    })();
  }
});

// Das Speichern von Nachrichten, die gesendet wurden
messenger.compose.onAfterSend.addListener(async (tab, sendInfo) => {
  const composeTabId = tab?.id;
  const composeTabKey = getComposeTabKey(composeTabId);
  const { pendingSave, pendingTabKey } =
    await resolvePendingAfterSendState(composeTabKey);

  if (!pendingSave?.caseIdToSaveToAfterSend) {
    console.log("jLawyer-Extension wurde nicht genutzt");
    return;
  }

  // Abgebrochener oder fehlgeschlagener Versand: Zuordnung behalten, damit ein erneutes
  // Senden aus demselben Verfassen-Fenster wieder in der Akte gespeichert wird
  if (sendInfo?.error || !sendInfo?.messages?.length) {
    console.warn(
      "Versand abgebrochen oder fehlgeschlagen, Aktenzuordnung bleibt erhalten:",
      sendInfo?.error,
    );
    await logActivity("onAfterSend", {
      "Versand nicht abgeschlossen, Zuordnung bleibt erhalten":
        sendInfo?.error || "keine gesendete Nachricht",
    });
    return;
  }

  try {
    console.log("Nachricht SendInfo:", sendInfo);
    console.log("Nachricht wurde gesendet");

    lastMessageData = sendInfo;

    // Nachrichten-ID abrufen
    const sentMessage = sendInfo.messages?.[0];
    if (!sentMessage) {
      throw new Error("Keine gesendete Nachricht in sendInfo gefunden.");
    }

    console.log("Nachrichten-Id:", sentMessage.id);
    lastSentMessageId = sentMessage.id;

    // speichert E-Mail nach dem Senden in der Akte
    const loginData = await browser.storage.local.get([
      "username",
      "password",
      "serverAddress",
    ]);
    await sendEmailToServerAfterSend(
      pendingSave.caseIdToSaveToAfterSend,
      pendingSave.selectedCaseFolderIDAfterSend,
      loginData.username,
      loginData.password,
      loginData.serverAddress,
      pendingSave.customFilenameToSaveAfterSend,
      sentMessage,
      Array.isArray(pendingSave.selectedTagsAfterSend)
        ? pendingSave.selectedTagsAfterSend
        : [],
    );
  } catch (error) {
    console.error("Fehler beim Speichern nach Versand:", error);
  } finally {
    if (pendingTabKey && pendingTabKey !== composeTabKey) {
      pendingAfterSendByTabId.delete(pendingTabKey);
    }
    await clearAfterSendState(composeTabId);
    console.log("Speicherzustand nach Versand wurde zurückgesetzt");
  }
});

browser.tabs.onRemoved.addListener((tabId) => {
  getComposeCaseContext(tabId)
    .then((context) => (context ? removeComposeCaseContext(tabId) : null))
    .catch((error) => {
      console.error("Fehler beim Entfernen des Aktenkontexts:", error);
    });
  if (menuBuiltForTabId === tabId) {
    menuBuiltForTabId = null;
  }
  if (pendingAfterSendByTabId.has(getComposeTabKey(tabId))) {
    setTimeout(() => {
      if (pendingAfterSendByTabId.has(getComposeTabKey(tabId))) {
        clearAfterSendState(tabId).catch((error) => {
          console.error("Fehler beim Zurücksetzen des Speicherzustands:", error);
        });
      }
    }, 30000);
  }
});

// Lädt Dokumente und Ordner der Akte eines Verfassen-Tabs für das Kontextmenü
async function loadComposeCaseDocuments(tabId, caseId, loginData) {
  const [documents, folderData] = await Promise.all([
    getFilesInCaseToDownload(
      caseId,
      loginData.username,
      loginData.password,
      loginData.serverAddress,
    ),
    getCaseFolders(
      caseId,
      loginData.username,
      loginData.password,
      loginData.serverAddress,
    ).catch((error) => {
      console.error("Fehler beim Laden der Ordnerstruktur:", error);
      return null;
    }),
  ]);
  console.log("Empfangene Dateinamen für den neuen Fall:", documents);
  await updateComposeCaseContextForCase(tabId, caseId, {
    documents,
    folders: folderData ? buildFolderTree(folderData) : null,
  });
  if (menuBuiltForTabId === tabId) {
    await rebuildComposeMenus(tabId);
  }
}

// Das Kontextmenü der Verfassen-Schaltfläche gilt für alle Fenster, es wird daher beim Öffnen
// für den jeweiligen Tab neu aufgebaut (menus.onShown) und die Aufrufe laufen nacheinander
function rebuildComposeMenus(tabId) {
  const run = composeMenuBuildChain.then(() => createMenuEntries(tabId));
  composeMenuBuildChain = run.catch(() => {});
  return run;
}

browser.menus.onShown.addListener((info, tab) => {
  if (!info.contexts?.includes("compose_action") || !tab) {
    return;
  }
  rebuildComposeMenus(tab.id).catch((error) => {
    console.error("Fehler beim Aufbau des Kontextmenüs:", error);
  });
});

async function createMenuEntries(tabId) {
  try {
    // Entferne nur die von uns erzeugten Compose-Menüeinträge gezielt; die IDs liegen auch im
    // Storage, weil Menüeinträge ein Beenden des Hintergrundskripts überdauern, die Variable nicht
    const { composeMenuIdsCreated } = await browser.storage.local.get(
      "composeMenuIdsCreated",
    );
    for (const id of composeMenuIdsCreated || []) {
      composeMenuIds.add(id);
    }
    for (const id of Array.from(composeMenuIds)) {
      try {
        await browser.menus.remove(id);
      } catch (e) {
        // Eintrag existiert nicht mehr (z. B. Unterpunkt, der mit seinem Elternmenü entfernt wurde)
        console.debug("Menüeintrag nicht entfernt:", id, e);
      }
    }
    composeMenuIds.clear();

    // Templates aus dem Storage, Dokumente und Ordner aus dem Aktenkontext des Tabs
    const data = await browser.storage.local.get("emailTemplates");
    const emailTemplates = data.emailTemplates || [];
    const caseContext =
      tabId === null || tabId === undefined
        ? null
        : await getComposeCaseContext(tabId);
    const documentsInSelectedCase = [...(caseContext?.documents || [])];
    const folders = caseContext?.folders || null;
    menuBuiltForTabId = tabId ?? null;

    // Menüeinträge für Vorlagen erstellen, falls vorhanden
    if (emailTemplates.length > 0) {
      try {
        await createComposeMenuItem({
          id: "vorlagen-menu",
          title: i18nMessage("templatesMenu"),
          contexts: ["compose_action"],
          type: "normal",
        });
      } catch (e) {
        console.error("Fehler beim Erstellen des Vorlagen-Menüs:", e);
      }

      for (const template of emailTemplates) {
        try {
          const displayName = template.name.replace(/\.xml$/, "");
          await createComposeMenuItem({
            id: `vorlage-${template.id}`,
            parentId: "vorlagen-menu",
            title: i18nMessage("insertTemplateMenu", [displayName]),
            contexts: ["compose_action"],
            type: "normal",
          });
        } catch (e) {
          console.error(
            "Fehler beim Erstellen eines Vorlagen-Menüeintrags:",
            e,
            template,
          );
        }
      }
    } else {
      console.log("Keine Email-Templates gefunden");
    }

    // Dokumente nach Name sortieren (umgekehrt)
    documentsInSelectedCase.sort((a, b) => b.name.localeCompare(a.name));

    // Dokumente nach Ordner gruppieren
    const docsByFolder = {};
    for (const doc of documentsInSelectedCase) {
      const folderId = doc.folderId || "root";
      if (!docsByFolder[folderId]) docsByFolder[folderId] = [];
      docsByFolder[folderId].push(doc);
    }

    // Icons für Dateitypen als Emoji-Workaround
    const fileTypeEmojis = {
      pdf: "📄",
      odt: "📝",
      ods: "📊",
      docx: "📃",
      jpg: "🖼️",
      jpeg: "🖼️",
      png: "🖼️",
      html: "🌐",
      eml: "✉️",
    };
    function getEmojiForFile(name) {
      const ext = name.split(".").pop().toLowerCase();
      return fileTypeEmojis[ext] || "📁";
    }

    // Hilfsfunktion: prüft, ob ein Ordner (rekursiv) Dokumente oder Unterordner mit Dokumenten enthält
    function folderHasDocsOrNonEmptyChildren(folder) {
      const docs = docsByFolder[folder.id] || [];
      if (docs.length > 0) return true;
      if (folder.children && Array.isArray(folder.children)) {
        return folder.children.some(
          (child) => child && folderHasDocsOrNonEmptyChildren(child),
        );
      }
      return false;
    }

    // Menüeinträge für Dokumente/Ordner rekursiv erstellen (nur nicht-leere Ordner)
    async function createFolderMenu(folder, parentId) {
      if (!folderHasDocsOrNonEmptyChildren(folder)) return; // Leere Ordner überspringen

      const id = folder.id || "root";
      await createComposeMenuItem({
        id: `dokumente-folder-${id}`,
        parentId,
        title: folder.name || i18nMessage("documentsMenu"),
        contexts: ["compose_action"],
        type: "normal",
      });

      // Dateien in diesem Ordner (umgekehrt sortiert)
      const docs = (docsByFolder[id] || []).sort((a, b) =>
        b.name.localeCompare(a.name),
      );
      for (const doc of docs) {
        await createComposeMenuItem({
          id: `dokument-${doc.id}`,
          parentId: `dokumente-folder-${id}`,
          title: `${getEmojiForFile(doc.name)} ${doc.name}`,
          contexts: ["compose_action"],
          type: "normal",
        });
      }

      // Unterordner (sortiert nach Name)
      if (folder.children && Array.isArray(folder.children)) {
        const sortedChildren = folder.children
          .filter((child) => child && folderHasDocsOrNonEmptyChildren(child))
          .sort((a, b) => (a.name || "").localeCompare(b.name || ""));
        for (const child of sortedChildren) {
          await createFolderMenu(child, `dokumente-folder-${id}`);
        }
      }
    }

    // Hauptmenü für Dokumente
    if (documentsInSelectedCase.length > 0) {
      try {
        await createComposeMenuItem({
          id: "dokumente-menu",
          title: i18nMessage("documentsMenu"),
          contexts: ["compose_action"],
          type: "normal",
        });
      } catch (e) {
        console.error("Fehler beim Erstellen des Dokumente-Menüs:", e);
      }

      // Ordner oben, Dateien im Wurzelverzeichnis darunter
      if (folders && folders.id) {
        // 1. Alle direkten Unterordner des Wurzel-Ordners anzeigen (nicht nur die, die Dokumente enthalten)
        if (folders.children && Array.isArray(folders.children)) {
          // Sortiere alle direkten Unterordner nach Name
          const sortedFolders = folders.children
            .filter((child) => child && child.id && child.name)
            .sort((a, b) => (a.name || "").localeCompare(b.name || ""));
          for (const folder of sortedFolders) {
            // Nur anzeigen, wenn der Ordner oder seine Unterordner Dokumente enthalten
            if (folderHasDocsOrNonEmptyChildren(folder)) {
              await createFolderMenu(folder, "dokumente-menu");
            }
          }
        }
        // 2. Dateien im Wurzelverzeichnis (umgekehrt sortiert)
        const rootFolderIds = [null, undefined, "", "root", folders.id];
        const rootDocs = documentsInSelectedCase
          .filter((doc) => rootFolderIds.includes(doc.folderId))
          .sort((a, b) => b.name.localeCompare(a.name));
        for (const doc of rootDocs) {
          await createComposeMenuItem({
            id: `dokument-${doc.id}`,
            parentId: "dokumente-menu",
            title: `${getEmojiForFile(doc.name)} ${doc.name}`,
            contexts: ["compose_action"],
            type: "normal",
          });
        }
      } else {
        // Fallback: alles unter "Dokumente"
        for (const doc of documentsInSelectedCase) {
          await createComposeMenuItem({
            id: `dokument-${doc.id}`,
            parentId: "dokumente-menu",
            title: `${getEmojiForFile(doc.name)} ${doc.name}`,
            contexts: ["compose_action"],
            type: "normal",
          });
        }
      }
    } else {
      console.log("Keine Dokumente in documentsInSelectedCase gefunden.");
    }

  } catch (err) {
    console.error("Fehler in createMenuEntries:", err);
  } finally {
    try {
      await browser.storage.local.set({
        composeMenuIdsCreated: Array.from(composeMenuIds),
      });
    } catch (e) {
      console.error("Menü-IDs konnten nicht gespeichert werden:", e);
    }
    try {
      await browser.menus.refresh();
    } catch (e) {
      console.error("Menü konnte nicht aktualisiert werden:", e);
    }
  }
}

// Klick auf Vorlage oder Dokument: Akte und Dokumente des Tabs verwenden, in dem das Menü geöffnet wurde
browser.menus.onClicked.addListener(async (info, tab) => {
  try {
    if (
      info.menuItemId === "vorlagen-menu" ||
      info.menuItemId === "dokumente-menu"
    ) {
      return;
    }
    const menuItemId = String(info.menuItemId);
    if (
      !menuItemId.startsWith("vorlage-") &&
      !menuItemId.startsWith("dokument-")
    ) {
      return;
    }
    if (!tab) {
      console.error("Kein Verfassen-Tab für den Menüeintrag:", menuItemId);
      return;
    }

    const { emailTemplates } = await browser.storage.local.get("emailTemplates");
    const caseContext = await getComposeCaseContext(tab.id);
    const clickedTemplate = (emailTemplates || []).find(
      (template) => `vorlage-${template.id}` === menuItemId,
    );
    const clickedDocument = (caseContext?.documents || []).find(
      (document) => `dokument-${document.id}` === menuItemId,
    );
    const loginData = await browser.storage.local.get([
      "username",
      "password",
      "serverAddress",
    ]);

    if (clickedTemplate) {
      if (!caseContext?.caseData?.id) {
        console.log("Keine Akte für diesen Verfassen-Tab ausgewählt");
        return;
      }
      const content = await getTemplateWithPlaceholders(
        loginData.username,
        loginData.password,
        loginData.serverAddress,
        encodeURIComponent(clickedTemplate.name),
        caseContext.caseData.id,
      );
      if (content && content.body) {
        // Empfänger-Platzhalter (z. B. {{MANDANT_EMAIL}}) ersetzt der Server nicht, daher hier auflösen
        let templateRecipients = null;
        const warnings = [];
        try {
          templateRecipients = await resolveTemplateRecipients(
            content,
            caseContext.caseData.id,
            loginData,
          );
          if (templateRecipients.unresolved.length > 0) {
            warnings.push(
              i18nMessage("templateRecipientsUnresolvedFeedback", [
                templateRecipients.unresolved.join(", "),
              ]),
            );
          }
        } catch (error) {
          console.error("Empfänger der Vorlage konnten nicht ermittelt werden:", error);
          warnings.push(
            i18nMessage("templateRecipientsErrorFeedback", [error.message]),
          );
        }
        await insertTemplate(tab.id, content, content.mimeType, templateRecipients);
        if (warnings.length > 0) {
          await logActivity("insertTemplate", {
            template: clickedTemplate.name,
            warnings,
          });
          browser.runtime
            .sendMessage({
              type: "composeWarning",
              composeTabId: tab.id,
              content: warnings.join(" "),
            })
            .catch((error) => {
              // Kein Verfassen-Popup offen: der Hinweis steht im Protokoll
              console.warn("Hinweis zur Vorlage nicht angezeigt:", error);
            });
        }
      } else {
        console.error("Vorlage hat keinen gültigen Inhalt.");
      }
    } else if (clickedDocument) {
      IdOfDocumentToAddToMail = clickedDocument.id;
      console.log("Dokument-ID gespeichert:", IdOfDocumentToAddToMail);
      const downloadedFile = await getFileByIdToDownload(
        IdOfDocumentToAddToMail,
        loginData.username,
        loginData.password,
        loginData.serverAddress,
      );
      await attachFileToComposeWindow(tab.id, {
        base64content: downloadedFile.base64content,
        fileName: clickedDocument.name,
      });
      IdOfDocumentToAddToMail = null;
    } else {
      console.log("Kein passender Menüeintrag gefunden für ID:", menuItemId);
    }
  } catch (e) {
    console.error("Fehler im Menü-Click-Handler:", e);
  }
});

// Hilfsfunktion: baue Ordnerbaum aus getCaseFolders-Response
function buildFolderTree(folderObj) {
  // folderObj: { id, name, parentId, children }
  if (!folderObj) return null;
  // children kann null oder Array sein
  const children = Array.isArray(folderObj.children)
    ? folderObj.children.filter(Boolean).map(buildFolderTree)
    : [];
  return { ...folderObj, children };
}

// Storage-Listener für Änderungen an den Templates
browser.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === "local" && changes.emailTemplates) {
    rebuildComposeMenus(menuBuiltForTabId).catch((error) => {
      console.error("Fehler beim Aufbau des Kontextmenüs:", error);
    });
  }
});

function getTemplateWithPlaceholders(
  username,
  password,
  serverAddress,
  templateName,
  caseId,
) {
  const url =
    serverAddress +
    "/j-lawyer-io/rest/v6/templates/email/" +
    templateName +
    "/" +
    caseId;
  //console.log("URL: " + url);
  const headers = new Headers();
  const loginBase64Encoded = btoa(
    unescape(encodeURIComponent(username + ":" + password)),
  );
  headers.append("Authorization", "Basic " + loginBase64Encoded);
  headers.append("Content-Type", "application/json");

  return fetch(url, {
    method: "GET",
    headers: headers,
  }).then((response) => {
    if (!response.ok) {
      throw new Error("Network response was not ok");
    }
    // console.log(response.json)
    return response.json();
  });
}

// recipients: { to, cc, bcc } aus resolveTemplateRecipients(), werden an vorhandene Empfänger angefügt
function insertTemplate(tabId, content, mimetype, recipients = null) {
  return browser.compose
    .getComposeDetails(tabId)
    .then((details) => {
      let signature = "";
      const signatureSeparator = "-- ";

      // Signatur aus aktuellem Body extrahieren, falls vorhanden
      if (details.body) {
        const signatureIndex = details.body.indexOf(signatureSeparator);
        if (signatureIndex !== -1) {
          signature = details.body.slice(signatureIndex);
        }
      }

      let newBody = content.body.replace(/\s*{{CURSOR}}\s*/g, "");

      if (details.isPlainText) {
        // Compose-Fenster ist im Plaintext-Modus
        if (mimetype === "text/plain") {
          // Stellen Sie sicher, dass literale '\n' korrekt interpretiert werden
          newBody = newBody
            .replace(/\\n/g, "\n") // Ersetze \n durch echte Zeilenumbrüche
            .replace(/\r\n/g, "\n") // Normalisiere Windows Zeilenumbrüche
            .replace(/\r/g, "\n"); // Normalisiere alte Mac Zeilenumbrüche

          newBody += signature ? "\n\n" + signature : "";
        } else {
          // HTML zu Plaintext Konvertierung
          newBody = newBody
            .replace(/<br\s*\/?>/gi, "\n") // Ersetze <br> Tags
            .replace(/<\/p>/gi, "\n\n") // Füge Leerzeilen nach Paragraphen ein
            .replace(/<[^>]+>/g, "") // Entferne alle anderen HTML Tags
            .trim();

          newBody += signature ? "\n\n" + signature : "";
        }
      } else {
        // Compose-Fenster ist im HTML-Modus
        if (mimetype === "text/plain") {
          // Konvertiere Plaintext zu HTML
          newBody = newBody
            .replace(/\\n/g, "\n") // Erst literale \n ersetzen
            .replace(/\n/g, "<br>") // Dann Zeilenumbrüche zu <br> konvertieren
            .replace(/  /g, "&nbsp;&nbsp;") // Behalte multiple Leerzeichen
            .trim();

          newBody += signature ? "<br><br>" + signature : "";
        } else {
          // HTML bleibt HTML
          newBody += signature ? "<br><br>" + signature : "";
        }
      }

      const updateDetails = {
        subject: content.subject,
        body: newBody,
      };
      if (recipients) {
        Object.assign(
          updateDetails,
          mergeTemplateRecipients(
            { to: details.to, cc: details.cc, bcc: details.bcc },
            recipients,
          ),
        );
      }
      return browser.compose.setComposeDetails(tabId, updateDetails);
    })
    .catch((error) => {
      console.error("Error inserting template:", error);
    });
}

async function attachFileToComposeWindow(tabId, fileData) {
  // Extrahiere den Base64-Inhalt und den Dateinamen aus den übergebenen Daten
  const base64Content = fileData.base64content;
  const fileName = fileData.fileName;

  // Base64-Inhalt in ein Blob konvertieren
  const byteCharacters = atob(base64Content);
  const byteNumbers = new Array(byteCharacters.length)
    .fill()
    .map((_, i) => byteCharacters.charCodeAt(i));
  const byteArray = new Uint8Array(byteNumbers);
  const blob = new Blob([byteArray]);

  // Blob in eine Datei umwandeln
  const file = new File([blob], fileName, { type: "application/octet-stream" });

  // Anhang hinzufügen
  await browser.compose.addAttachment(tabId, { file: file, name: fileName });
  console.log(`Datei ${fileName} wurde erfolgreich angehängt.`);
}

async function getCaseFolders(caseId, username, password, serverAddress) {
  const url =
    serverAddress + "/j-lawyer-io/rest/v3/cases/" + caseId + "/folders";

  const headers = new Headers();
  const loginBase64Encoded = btoa(
    unescape(encodeURIComponent(username + ":" + password)),
  );
  headers.append("Authorization", "Basic " + loginBase64Encoded);
  // headers.append('Authorization', 'Basic ' + btoa('' + username + ':' + password + ''));
  headers.append("Content-Type", "application/json");
  return fetch(url, {
    method: "GET",
    headers: headers,
  })
    .then((response) => {
      if (!response.ok) {
        throw new Error("Network response was not ok");
      }
      return response.json();
    })
    .then((data) => {
      console.log("Folders des Case " + caseId + " heruntergeladen: ", data);
      return data;
    });
}

async function logActivity(action, details) {
  const timestamp = new Date().toISOString();
  const logEntry = { timestamp, action, details };

  let activityLog = await browser.storage.local.get("activityLog");
  activityLog = activityLog.activityLog || [];
  activityLog.push(logEntry);

  await browser.storage.local.set({ activityLog });
}

/**
 * Extrahiert Base64-kodierten Anhang-Inhalt aus der Raw-E-Mail-Nachricht
 * @param {number} messageId - ID der E-Mail-Nachricht
 * @param {Object} mimePart - MIME-Part Objekt mit Anhang-Informationen
 * @param {string} partPath - Pfad zum MIME-Part (z.B. "1.2")
 * @returns {string|null} Base64-kodierte Anhang-Daten oder null bei Fehler
 */
async function extractAttachmentFromRawMessage(messageId, mimePart, partPath) {
  try {
    console.log(
      `Starte Raw-Message Extraktion für Part: ${partPath}, Name: ${mimePart.name || "unbekannt"}`,
    );

    // Raw-Message holen
    const rawMessage = await browser.messages.getRaw(messageId, {
      decrypt: true,
    });
    if (!rawMessage) {
      console.warn(`Keine Raw-Message erhalten für messageId: ${messageId}`);
      return null;
    }

    console.log(`Raw-Message erhalten: ${rawMessage.length} Zeichen`);

    // MIME-Grenzen finden
    const boundaryMatch = rawMessage.match(/boundary=["']?([^"';\s]+)["']?/i);
    if (!boundaryMatch) {
      console.warn(`Keine MIME-Boundary in Raw-Message gefunden`);
      return await extractSinglePartAttachment(rawMessage, mimePart);
    }

    const boundary = boundaryMatch[1];
    console.log(`MIME-Boundary gefunden: ${boundary}`);

    // MIME-Parts aufteilen
    const parts = rawMessage.split(`--${boundary}`);
    console.log(`${parts.length} MIME-Parts gefunden`);

    // Ziel-Part suchen
    let targetPart = null;

    // Strategie 1: Nach partPath suchen (falls verfügbar)
    if (partPath && partPath !== "1") {
      console.log(`Suche nach partPath: ${partPath}`);
      // Hier würde eine komplexere Logik für verschachtelte MIME-Parts stehen
      // Vereinfacht: nehme den Part basierend auf der Position
      const pathParts = partPath.split(".");
      const partIndex = parseInt(pathParts[pathParts.length - 1]) - 1;
      if (partIndex < parts.length && partIndex >= 0) {
        targetPart = parts[partIndex + 1]; // +1 wegen Offset durch Boundary-Split
        console.log(`Part nach partPath gefunden: Index ${partIndex}`);
      }
    }

    // Strategie 2: Nach Content-Disposition oder Dateinamen suchen
    if (!targetPart && mimePart.name) {
      console.log(`Suche nach Dateinamen: ${mimePart.name}`);
      for (let i = 1; i < parts.length - 1; i++) {
        // Erste und letzte sind leer/Epilog
        const part = parts[i];
        if (
          part.includes(`filename="${mimePart.name}"`) ||
          part.includes(`filename=${mimePart.name}`) ||
          part.includes(`name="${mimePart.name}"`) ||
          part.includes(`name=${mimePart.name}`)
        ) {
          targetPart = part;
          console.log(`Part nach Dateinamen gefunden: Index ${i}`);
          break;
        }
      }
    }

    // Strategie 3: Nach Content-Type suchen
    if (!targetPart && mimePart.contentType) {
      console.log(`Suche nach Content-Type: ${mimePart.contentType}`);
      for (let i = 1; i < parts.length - 1; i++) {
        const part = parts[i];
        if (part.includes(mimePart.contentType)) {
          // Prüfe, ob es ein Attachment ist (nicht der Haupt-Body)
          if (
            part.includes("Content-Disposition:") &&
            (part.includes("attachment") || part.includes("filename"))
          ) {
            targetPart = part;
            console.log(`Part nach Content-Type gefunden: Index ${i}`);
            break;
          }
        }
      }
    }

    if (!targetPart) {
      console.warn(`Kein passender MIME-Part gefunden`);
      return null;
    }

    console.log(`Ziel-Part gefunden, analysiere Inhalt...`);

    // Base64-kodierten Inhalt extrahieren
    return extractBase64FromMimePart(targetPart);
  } catch (error) {
    console.error(`Fehler bei Raw-Message Extraktion:`, error);
    return null;
  }
}

/**
 * Extrahiert Base64-Daten aus einem einzelnen MIME-Part (für einfache E-Mails ohne Multipart)
 */
async function extractSinglePartAttachment(rawMessage, mimePart) {
  try {
    console.log(
      `Versuche Single-Part Extraktion für: ${mimePart.name || "unbekannt"}`,
    );

    // Prüfe ob die gesamte Message base64-kodiert ist
    if (rawMessage.includes("Content-Transfer-Encoding: base64")) {
      const lines = rawMessage.split("\n");
      let inBase64Section = false;
      let base64Content = "";

      for (const line of lines) {
        if (line.trim() === "" && !inBase64Section) {
          inBase64Section = true; // Leere Zeile nach Headers
          continue;
        }

        if (inBase64Section) {
          // Base64-Zeile (normalerweise nur A-Z, a-z, 0-9, +, /, =)
          if (
            /^[A-Za-z0-9+/=\s]*$/.test(line.trim()) &&
            line.trim().length > 0
          ) {
            base64Content += line.trim();
          }
        }
      }

      if (base64Content) {
        console.log(
          `Single-Part Base64-Inhalt extrahiert: ${base64Content.length} Zeichen`,
        );
        return base64Content;
      }
    }

    return null;
  } catch (error) {
    console.error(`Fehler bei Single-Part Extraktion:`, error);
    return null;
  }
}

/**
 * Extrahiert Base64-kodierten Inhalt aus einem MIME-Part
 */
function extractBase64FromMimePart(mimePart) {
  try {
    const lines = mimePart.split("\n");
    let inContentSection = false;
    let base64Content = "";
    let encoding = "base64"; // Standard-Annahme

    // Headers analysieren
    for (const line of lines) {
      const trimmedLine = line.trim();

      if (trimmedLine.toLowerCase().includes("content-transfer-encoding:")) {
        const encodingMatch = trimmedLine.match(
          /content-transfer-encoding:\s*(.+)/i,
        );
        if (encodingMatch) {
          encoding = encodingMatch[1].trim().toLowerCase();
          console.log(`Content-Transfer-Encoding gefunden: ${encoding}`);
        }
      }

      // Leere Zeile markiert Ende der Headers
      if (trimmedLine === "" && !inContentSection) {
        inContentSection = true;
        continue;
      }

      // Content sammeln
      if (inContentSection && trimmedLine.length > 0) {
        if (encoding === "base64") {
          // Nur gültige Base64-Zeichen
          if (/^[A-Za-z0-9+/=]*$/.test(trimmedLine)) {
            base64Content += trimmedLine;
          }
        } else if (encoding === "quoted-printable") {
          // Quoted-Printable zu Base64 konvertieren
          const decoded = decodeQuotedPrintable(trimmedLine);
          base64Content += btoa(decoded);
        } else {
          // Plain text oder andere Kodierung
          base64Content += btoa(trimmedLine);
        }
      }
    }

    if (base64Content) {
      console.log(
        `Base64-Inhalt aus MIME-Part extrahiert: ${base64Content.length} Zeichen (Encoding: ${encoding})`,
      );
      return base64Content;
    }

    console.warn(`Kein Base64-Inhalt in MIME-Part gefunden`);
    return null;
  } catch (error) {
    console.error(`Fehler bei Base64-Extraktion aus MIME-Part:`, error);
    return null;
  }
}

/**
 * Dekodiert Quoted-Printable Text
 */
function decodeQuotedPrintable(str) {
  return str
    .replace(/=([0-9A-F]{2})/g, (match, hex) => {
      return String.fromCharCode(parseInt(hex, 16));
    })
    .replace(/=\r?\n/g, "");
}

async function sendAllMimePartsToServer(
  caseId,
  username,
  password,
  serverAddress,
  alreadyProcessedFiles = [],
  selectedTagsSnapshot = null,
  messageId = null,
  exclusionSettings = null,
  options = {},
) {
  const notifyPopup = (popupMessage) => {
    if (options.notify !== false) {
      browser.runtime.sendMessage(popupMessage);
    }
  };
  console.log("Case ID für MIME-Parts: " + caseId);
  console.log("Bereits verarbeitete Dateien:", alreadyProcessedFiles.length);
  const url = serverAddress + "/j-lawyer-io/rest/v1/cases/document/create";

  // Verwende übergebene messageId oder hole sie vom aktiven Tab als Fallback
  const messageData = messageId
    ? await browser.messages.get(messageId)
    : await getDisplayedMessageFromActiveTab();
  console.log("Message Id für MIME-Parts: " + messageData.id);

  // Vollständige MIME-Struktur abrufen
  let fullMessage;
  try {
    fullMessage = await browser.messages.getFull(messageData.id, {
      decrypt: true,
    });
    console.log("MIME-Struktur erfolgreich abgerufen");
  } catch (error) {
    console.error("Fehler beim Abrufen der MIME-Struktur:", error);
    const errorMessage = "Fehler beim Analysieren der E-Mail-Struktur";
    notifyPopup({ type: "error", content: errorMessage });
    return { uploaded: 0, failed: [], error: errorMessage };
  }

  // Datum und Zeit einmal generieren
  let date = new Date(messageData.date);
  let dateString = formatDate(date);

  // Dateinamen-Liste abrufen
  let fileNamesArray = [];
  try {
    fileNamesArray = await getFilesInCase(
      caseId,
      username,
      password,
      serverAddress,
    );
    console.log(
      "Dateinamen für MIME-Parts abgerufen:",
      fileNamesArray.length,
      "Dateien",
    );
  } catch (error) {
    console.error("Fehler beim Abrufen der Dateinamen für MIME-Parts:", error);
    const errorMessage = "Fehler beim Abrufen der vorhandenen Dateien";
    notifyPopup({ type: "error", content: errorMessage });
    return { uploaded: 0, failed: [], error: errorMessage };
  }

  // Tracking für Verarbeitung
  const processedFiles = [];
  const errors = [];
  let mimePartCounter = 0;

  // Headers einmal erstellen
  const headers = new Headers();
  const loginBase64Encoded = btoa(
    unescape(encodeURIComponent(username + ":" + password)),
  );
  headers.append("Authorization", "Basic " + loginBase64Encoded);
  headers.append("Content-Type", "application/json");

  // Rekursive Funktion zum Durchsuchen aller MIME-Parts
  async function processMimePart(part, partPath = "") {
    if (!part) return;

    // Prüfen ob es sich um einen echten Attachment handelt
    const hasAttachmentDisposition =
      part.headers &&
      part.headers["content-disposition"] &&
      part.headers["content-disposition"].some((disp) =>
        disp.toLowerCase().includes("attachment"),
      );

    const hasInlineDisposition =
      part.headers &&
      part.headers["content-disposition"] &&
      part.headers["content-disposition"].some((disp) =>
        disp.toLowerCase().includes("inline"),
      );

    // Prüfen auf Content-Disposition mit Dateinamen (auch ungewöhnliche Formate)
    const hasContentDispositionWithFilename =
      part.headers &&
      part.headers["content-disposition"] &&
      part.headers["content-disposition"].some((disp) =>
        disp.toLowerCase().includes("filename="),
      );

    // Haupttext der E-Mail erkennen und ausschließen
    const contentType = part.contentType || "";
    const isTextContent =
      contentType.includes("text/plain") || contentType.includes("text/html");
    const hasFileName = part.name && part.name.trim() !== "";

    // Der Haupttext der E-Mail ist typischerweise:
    // - text/plain oder text/html
    // - ohne Dateinamen
    // - ohne explizite "attachment" Disposition
    // - ohne Content-Disposition mit filename
    // - oft bei partPath '0' oder '1' (erste Parts der E-Mail)
    const isMainEmailContent =
      isTextContent &&
      !hasFileName &&
      !hasAttachmentDisposition &&
      !hasContentDispositionWithFilename &&
      (partPath === "" ||
        partPath === "0" ||
        partPath === "1" ||
        partPath.split(".").length <= 2);

    // Nur echte Attachments verarbeiten:
    // - Muss einen Dateinamen haben ODER explizit als "attachment" markiert sein
    // - ODER Content-Disposition mit filename (auch ungewöhnliche Formate wie "filename.pdf; filename=...")
    // - ODER inline Content mit Dateinamen (z.B. eingebettete Bilder)
    // - ODER PDFs und andere Binärdateien (auch ohne explizite Markierung)
    const isBinaryContent =
      contentType.includes("application/") ||
      contentType.includes("image/") ||
      contentType.includes("audio/") ||
      contentType.includes("video/");

    const isRealAttachment =
      hasFileName ||
      hasAttachmentDisposition ||
      hasContentDispositionWithFilename ||
      (hasInlineDisposition && hasFileName) ||
      (isBinaryContent && !isTextContent);

    // Debug-Ausgabe für übersprungene Parts
    if (!isRealAttachment || isMainEmailContent) {
      const contentDisposition =
        part.headers && part.headers["content-disposition"]
          ? part.headers["content-disposition"].join("; ")
          : "keine";
      console.log(
        `MIME-Part übersprungen - PartPath: ${partPath}, Name: ${part.name || "ohne"}, ContentType: ${contentType}, Content-Disposition: ${contentDisposition}, Grund: ${
          isMainEmailContent ? "Haupttext der E-Mail" : "kein echter Anhang"
        }`,
      );
    } else {
      // Debug-Ausgabe für verarbeitete Parts
      const contentDisposition =
        part.headers && part.headers["content-disposition"]
          ? part.headers["content-disposition"].join("; ")
          : "keine";
      console.log(
        `MIME-Part wird verarbeitet - PartPath: ${partPath}, Name: ${part.name || "ohne"}, ContentType: ${contentType}, Content-Disposition: ${contentDisposition}`,
      );
    }

    // Attachments verarbeiten (aber NICHT den Haupttext der E-Mail)
    if (isRealAttachment && !isMainEmailContent) {
      // Prüfen ob dieser MIME-Part bereits als regulärer Anhang verarbeitet wurde
      // Dies passiert wenn part.partName existiert und über listAttachments() gefunden wurde
      if (part.partName && alreadyProcessedFiles.length > 0) {
        // Generiere temporären Dateinamen um zu prüfen ob bereits verarbeitet
        let tempAttachmentName = part.name;
        if (
          !tempAttachmentName &&
          part.headers &&
          part.headers["content-disposition"]
        ) {
          // Versuche Dateinamen aus Content-Disposition zu extrahieren
          for (let disp of part.headers["content-disposition"]) {
            let filenameMatch = disp.match(/filename=["']?([^"';]+)["']?/i);
            if (filenameMatch) {
              tempAttachmentName = filenameMatch[1];
              break;
            }
          }
        }

        if (tempAttachmentName) {
          // Prüfe ob ein Anhang mit diesem Namen bereits verarbeitet wurde
          const alreadyProcessed = alreadyProcessedFiles.some(
            (processedFile) => {
              // Entferne Datum-Prefix und vergleiche Basis-Namen
              const baseName = processedFile
                .replace(/^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}_/, "")
                .replace(/_\d+(\.[^.]+)?$/, "$1");
              return (
                baseName === tempAttachmentName ||
                processedFile.includes(tempAttachmentName)
              );
            },
          );

          if (alreadyProcessed) {
            console.log(
              `MIME-Part übersprungen - bereits als regulärer Anhang verarbeitet: ${tempAttachmentName} (partName: ${part.partName})`,
            );
            return; // Diesen Part überspringen
          }
        }
      }

      // Prüfen ob part.body existiert - wenn nicht, versuche trotzdem zu verarbeiten
      if (!part.body) {
        console.warn(
          `MIME-Part hat keinen Body, versuche trotzdem zu verarbeiten: PartPath ${partPath}, Name: ${part.name || "ohne"}`,
        );
      }
      mimePartCounter++;
      const partName = part.partName || `${partPath}.${mimePartCounter}`;
      console.log(
        `Verarbeite MIME-Part ${mimePartCounter}: ${part.name} (${partName})`,
      );

      try {
        // Robuste Anhang-Extraktion: Mehrere Methoden versuchen
        let emailContentBase64 = null;

        // Methode 1: Standard WebExtension API (für normale Attachments)
        if (part.partName) {
          try {
            console.log(`Versuche Standard-API für partName: ${part.partName}`);
            const attachmentData = await browser.messages.getAttachmentFile(
              messageData.id,
              part.partName,
            );
            if (attachmentData) {
              const arrayBuffer = await attachmentData.arrayBuffer();
              const uint8Array = new Uint8Array(arrayBuffer);
              emailContentBase64 = uint8ArrayToBase64(uint8Array);
              console.log(
                `Standard-API erfolgreich: ${emailContentBase64.length} Zeichen Base64`,
              );
            }
          } catch (apiError) {
            console.warn(
              `Standard-API fehlgeschlagen für ${part.partName}: ${apiError.message}`,
            );
          }
        }

        // Methode 2: Extraktion aus Raw-Message (für problematische Attachments)
        if (!emailContentBase64) {
          console.log(
            `Versuche Raw-Message Extraktion für MIME-Part ${mimePartCounter}`,
          );
          try {
            emailContentBase64 = await extractAttachmentFromRawMessage(
              messageData.id,
              part,
              partPath,
            );
            if (emailContentBase64) {
              console.log(
                `Raw-Message Extraktion erfolgreich: ${emailContentBase64.length} Zeichen Base64`,
              );
            }
          } catch (rawError) {
            console.warn(
              `Raw-Message Extraktion fehlgeschlagen: ${rawError.message}`,
            );
          }
        }

        // Methode 3: part.body als Fallback (für inline/text Attachments)
        if (!emailContentBase64 && part.body && part.body.trim() !== "") {
          console.log(
            `Verwende part.body als Fallback für MIME-Part ${mimePartCounter}`,
          );
          try {
            emailContentBase64 = btoa(unescape(encodeURIComponent(part.body)));
            console.log(
              `part.body erfolgreich kodiert: ${emailContentBase64.length} Zeichen Base64`,
            );
          } catch (bodyError) {
            console.warn(
              `part.body Kodierung fehlgeschlagen: ${bodyError.message}`,
            );
          }
        }

        // Letzter Fallback: Informativer Platzhalter
        if (!emailContentBase64) {
          console.warn(
            `Alle Extraktionsmethoden fehlgeschlagen für MIME-Part ${mimePartCounter} - erstelle Platzhalter`,
          );
          const attachmentInfo = `Anhang erkannt aber Inhalt nicht verfügbar

Dateiname: ${part.name || "unbekannt"}
Content-Type: ${part.contentType || "unbekannt"}
Content-Disposition: ${part.headers?.["content-disposition"]?.join("; ") || "keine"}
PartName: ${part.partName || "unbekannt"}
PartPath: ${partPath}

Versuchte Extraktionsmethoden:
- Standard WebExtension API: ${part.partName ? "versucht" : "nicht verfügbar"}
- Raw-Message Parsing: versucht
- Part Body: ${part.body ? "versucht" : "nicht verfügbar"}

Dies ist ein Platzhalter für einen erkannten Anhang, dessen Inhalt
nicht über verfügbare Methoden extrahiert werden konnte.`;

          emailContentBase64 = btoa(
            unescape(encodeURIComponent(attachmentInfo)),
          );
          console.log(
            `Informativer Platzhalter für MIME-Part ${mimePartCounter} erstellt`,
          );
        }

        // Dateinamen generieren falls keiner vorhanden
        let attachmentName = part.name;
        if (!attachmentName) {
          // Versuche Dateinamen aus Content-Disposition zu extrahieren
          if (part.headers && part.headers["content-disposition"]) {
            for (let disp of part.headers["content-disposition"]) {
              console.log(`Analysiere Content-Disposition: "${disp}"`);

              // Standard filename= Pattern
              let filenameMatch = disp.match(/filename=["']?([^"';]+)["']?/i);
              if (filenameMatch) {
                attachmentName = filenameMatch[1];
                console.log(
                  `Dateiname aus filename= extrahiert: ${attachmentName}`,
                );
                break;
              }

              // Alternative: Dateiname am Anfang der Content-Disposition
              // Für Fälle wie "LVM_Unternehmenssignatur.pdf; filename=..."
              filenameMatch = disp.match(/^([^;]+\.[a-zA-Z0-9]+)/);
              if (
                filenameMatch &&
                !filenameMatch[1].toLowerCase().includes("attachment") &&
                !filenameMatch[1].toLowerCase().includes("inline")
              ) {
                attachmentName = filenameMatch[1].trim();
                console.log(
                  `Dateiname vom Anfang der Content-Disposition extrahiert: ${attachmentName}`,
                );
                break;
              }
            }
          }
        }

        if (!attachmentName) {
          // Fallback-Namen generieren basierend auf Content-Type
          const contentType = part.contentType || "unknown";
          if (contentType.includes("text/plain")) {
            attachmentName = "inline_text.txt";
          } else if (contentType.includes("text/html")) {
            attachmentName = "inline_content.html";
          } else if (contentType.includes("image/")) {
            const ext = contentType.split("/")[1] || "img";
            attachmentName = `inline_image.${ext}`;
          } else {
            attachmentName = `inline_attachment_${mimePartCounter}`;
          }
          console.log(
            `Generierter Dateiname für unbenannten Part: ${attachmentName}`,
          );
        }

        // In den Einstellungen ausgeschlossene Anhänge überspringen (Größe aus Base64 abgeleitet)
        if (exclusionSettings) {
          const exclusionReason = getAttachmentExclusionReason(
            {
              name: attachmentName,
              contentType: part.contentType,
              size: part.size || Math.floor((emailContentBase64.length * 3) / 4),
            },
            exclusionSettings,
          );
          if (exclusionReason) {
            console.log(
              `MIME-Part übersprungen: ${attachmentName} (${exclusionReason})`,
            );
            return;
          }
        }

        // Eindeutigen Dateinamen erstellen
        let fileName = dateString + "_" + attachmentName;
        fileName = fileName.replace(/[\/\\:*?"<>|@]/g, "_");

        // Bei Duplikaten Counter hinzufügen (inkl. bereits verarbeitete Dateien)
        let finalFileName = fileName;
        let duplicateCounter = 1;
        while (
          fileNamesArray.includes(finalFileName) ||
          processedFiles.includes(finalFileName) ||
          alreadyProcessedFiles.includes(finalFileName)
        ) {
          const nameParts = fileName.split(".");
          if (nameParts.length > 1) {
            const extension = nameParts.pop();
            const baseName = nameParts.join(".");
            finalFileName = `${baseName}_${duplicateCounter}.${extension}`;
          } else {
            finalFileName = `${fileName}_${duplicateCounter}`;
          }
          duplicateCounter++;
        }

        if (finalFileName !== fileName) {
          console.log(
            `MIME-Part Dateiname geändert von "${fileName}" zu "${finalFileName}" wegen Duplikat`,
          );
        }

        console.log(
          `CasefolderID für MIME-Part "${finalFileName}": ${selectedCaseFolderID}`,
        );

        // Payload erstellen
        const payload = {
          base64content: emailContentBase64,
          caseId: caseId,
          fileName: finalFileName,
          folderId: selectedCaseFolderID,
          id: "",
          version: 0,
        };

        console.log(
          `Beginne Upload für MIME-Part "${finalFileName}" mit ${emailContentBase64.length} Zeichen Base64-Content`,
        );

        // Upload versuchen
        const response = await fetch(url, {
          method: "PUT",
          headers: headers,
          body: JSON.stringify(payload),
        });

        console.log(
          `Upload-Response Status für MIME-Part "${finalFileName}": ${response.status} ${response.statusText}`,
        );

        if (!response.ok) {
          const errorText = await response.text();
          console.error(
            `MIME-Part Upload fehlgeschlagen für "${finalFileName}": ${response.status} - ${errorText}`,
          );
          throw new Error(
            `MIME-Part Upload fehlgeschlagen: ${response.status} - ${errorText}`,
          );
        }

        const data = await response.json();
        console.log(`MIME-Part Dokument ID für "${finalFileName}": ${data.id}`);

        // Erfolg vermerken (mit fileName für OCR-Prüfung)
        documentIdsToTag.push({ id: data.id, fileName: finalFileName });
        processedFiles.push(finalFileName);
      } catch (error) {
        console.error(
          `Fehler beim Verarbeiten von MIME-Part "${attachmentName || "unbekannt"}":`,
          error,
        );
        errors.push({
          fileName: attachmentName || "unbekannt",
          error: error.message,
        });
      }
    }

    // Rekursiv durch Sub-Parts gehen
    if (part.parts && Array.isArray(part.parts)) {
      for (let i = 0; i < part.parts.length; i++) {
        await processMimePart(
          part.parts[i],
          partPath ? `${partPath}.${i}` : `${i}`,
        );
      }
    }
  }

  // MIME-Parts verarbeiten
  await processMimePart(fullMessage, "0");

  // Ergebnis-Summary
  console.log(
    `MIME-Parts Verarbeitung abgeschlossen: ${processedFiles.length} Parts erfolgreich`,
  );

  if (errors.length > 0) {
    console.error("Fehler bei folgenden MIME-Parts:", errors);
    const errorMessage = `${errors.length} MIME-Parts konnten nicht hochgeladen werden: ${errors.map((e) => e.fileName).join(", ")}`;
    notifyPopup({ type: "error", content: errorMessage });
  }

  // Success-Message senden wenn MIME-Parts erfolgreich waren
  if (processedFiles.length > 0) {
    notifyPopup({
      type: "success",
      content: `${processedFiles.length} zusätzliche MIME-Part(s) erfolgreich hochgeladen`,
    });

    // Tags und Ordner setzen
    await setDocumentTagsAndFolderForAttachments(
      selectedTagsSnapshot,
      documentIdsToTag.slice(),
      false,
    );
  }

  // Logging mit allen verarbeiteten MIME-Parts
  await logActivity("sendAllMimePartsToServer", {
    caseId,
    processedFiles: processedFiles,
    totalMimeParts: mimePartCounter,
    successCount: processedFiles.length,
    errorCount: errors.length,
  });

  return { uploaded: processedFiles.length, failed: errors, error: null };
}
