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

let messagesToSaveIds = null;
let messagesToSaveObjects = null;
let menu_lastMessageData = null;
let documentsToTag = null;
let documentCounter = 0;
let selectedCaseFolderID_bundle = null;
let bundleSaveWindowId = null;

//  ************************* ZUORDNEN MENU *************************

// Erstellt/gewährleistet den Kontextmenüeintrag für ausgewählte Nachrichten
async function ensureMessageListMenu() {
  try {
    await browser.menus.create({
      id: "mehrere_messages_zuordnen",
      title: i18nMessage("sendMessagesToJLawyerMenu"),
      contexts: ["message_list"],
      icons: {
        16: "icons/icon-16.png",
        24: "icons/icon-24.png",
        32: "icons/icon-32.png",
      },
    });
  } catch (e) {
    // Duplicate ID ist ok, ansonsten loggen
    if (!(e && String(e).toLowerCase().includes("duplicate"))) {
      console.error("Fehler beim Erstellen des message_list-Menüs:", e);
    }
  } finally {
    try {
      await browser.menus.refresh();
    } catch (e) {
      /* ignore */
    }
  }
}

ensureMessageListMenu();

browser.runtime.onInstalled.addListener(() => {
  ensureMessageListMenu();
});
browser.runtime.onStartup.addListener(() => {
  ensureMessageListMenu();
});

// Setze bundleSaveWindowId zurück wenn das Fenster geschlossen wird
browser.windows.onRemoved.addListener((windowId) => {
  if (windowId === bundleSaveWindowId) {
    bundleSaveWindowId = null;
  }
});

// Fügt einen Event-Listener hinzu, der ausgelöst wird, wenn der Menüeintrag angeklickt wird
browser.menus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId !== "mehrere_messages_zuordnen") return;

  try {
    // Prüfe ob bereits ein Fenster offen ist
    if (bundleSaveWindowId !== null) {
      try {
        // Versuche das existierende Fenster zu fokussieren
        await browser.windows.update(bundleSaveWindowId, { focused: true });
        return;
      } catch (e) {
        // Fenster existiert nicht mehr, zurücksetzen
        bundleSaveWindowId = null;
      }
    }

    // Nachrichten bestimmen: bevorzugt info.selectedMessages, sonst via mailTabId, sonst aktiver Mail-Tab
    let selection = info.selectedMessages;
    if (!selection) {
      const mailTabId = info.mailTabId ?? tab?.id;
      if (mailTabId) {
        selection = await browser.mailTabs.getSelectedMessages(mailTabId);
      } else {
        const mailTabs = await browser.mailTabs.query({
          active: true,
          currentWindow: true,
        });
        if (mailTabs && mailTabs[0]) {
          selection = await browser.mailTabs.getSelectedMessages(
            mailTabs[0].id,
          );
        }
      }
    }

    if (!selection || !selection.messages || selection.messages.length === 0) {
      console.warn("Keine ausgewählten Nachrichten gefunden.");
      return;
    }

    // Vor dem Öffnen setzen: der Dialog fragt die Nachrichten gleich beim Laden ab
    console.log("Ausgewählte Nachrichten:", selection);
    messagesToSaveObjects = selection;

    // Lade gespeicherte Fenstergröße oder verwende Standardwerte
    const savedSize = await browser.storage.local.get("bundleSaveWindowSize");
    const width = savedSize.bundleSaveWindowSize?.width || 700;
    const height = savedSize.bundleSaveWindowSize?.height || 650;

    const newWindow = await browser.windows.create({
      url: browser.runtime.getURL("popup_menu_bundle_save.html"),
      type: "popup",
      width: width,
      height: height,
    });

    bundleSaveWindowId = newWindow.id;

    let meta = selection.messages.map((message) => ({
      id: message.id,
      subject: message.subject,
    }));
    console.log(meta);

    messagesToSaveIds = selection.messages.map((message) => ({
      id: message.id,
    }));
    console.log(messagesToSaveIds);
  } catch (e) {
    console.error("Fehler beim Verarbeiten des Menü-Klicks:", e);
  }
});

//  **************************************************

async function sendEmailToServerFromSelection(
  singleMessageFromSelection,
  caseId,
  username,
  password,
  serverAddress,
  selectedTags = [],
  options = {},
) {
  const shouldNotify = options.notify !== false;
  /*
    This function sends an email to a server. It takes five parameters: a single message from a selection,
    a case ID, a username, a password, and a server address.
    First, the case ID is logged to the console. Then, the URL for the server request is created.
    The ID of the single message from the selection is retrieved, and the tag "veraktet" is added to the message.
    The raw data of the message is retrieved, and the content of the message is encoded to Base64.
    The current date is retrieved and used to create the filename. The filename consists of the current date,
    the author of the message, the subject of the message, and a document counter.
    Any unwanted characters in the filename are replaced with underscores.

    The document counter is incremented by one.The payload for the server request is created.
    It includes the encoded content of the message, the case ID, the filename, and some additional parameters.
    The headers for the server request are created.
    They include a Basic Authorization with the username and password, as well as the Content-Type.
    The server request is executed using the PUT method. The payload is sent as a JSON string in the body of the request.
    If the server response is not OK, an error is thrown. Otherwise, the response is returned as JSON.
    The ID of the uploaded document is retrieved and logged to the console.
    Then, the function updateDocumentFolderBundle is called.
    A message of type "success" is sent to the browser runtime.
    The selected tags are retrieved from local storage. If there are selected tags,
    the function setDocumentTagFromSelection is called for each tag.
    If an error occurs, it is logged to the console, and a message of type "error" is sent to the browser runtime.
    */

  console.log("Case ID: " + caseId);
  const url = `${serverAddress}/j-lawyer-io/rest/v1/cases/document/create`;

  try {
    const messageId = singleMessageFromSelection.id;

    // Nachricht im Rohformat abrufen
    const rawMessage = await messenger.messages.getRaw(messageId, {
      decrypt: true,
    });

    // Der Inhalt der Nachricht wird zu Base64 codiert
    const emailContentBase64 = await messageToBase64(rawMessage);

    // Datum und Zeit aus den Headern abrufen
    const date = new Date(singleMessageFromSelection.date);
    const dateString = formatDate(date);
    console.log("DateString: " + dateString);

    // Dateinamen erstellen
    let fileName = `${dateString}_${singleMessageFromSelection.author}_${singleMessageFromSelection.subject}_${documentCounter}.eml`;
    fileName = fileName.replace(/[\/\\:*?"<>|@]/g, "_");

    documentCounter++;

    // Payload erstellen
    const payload = {
      base64content: emailContentBase64,
      caseId: caseId,
      fileName: fileName,
      folderId: "",
      id: "",
      version: 0,
    };

    // Headers erstellen
    const headers = new Headers();
    // Zugangsdaten als UTF-8 kodieren (wie bei allen anderen Anfragen), sonst 401 bei Umlauten o. Ä.
    const loginBase64Encoded = btoa(
      unescape(encodeURIComponent(username + ":" + password)),
    );
    headers.append("Authorization", "Basic " + loginBase64Encoded);
    headers.append("Content-Type", "application/json");

    // Fetch-Request an den Server senden
    const response = await fetch(url, {
      method: "PUT",
      headers: headers,
      body: JSON.stringify(payload),
    });

    if (!response.ok) {
      throw await buildDocumentUploadError(response, fileName);
    }

    const data = await response.json();
    console.log("Dokument ID: " + data.id);

    await updateDocumentFolderBundle(username, password, serverAddress, data.id);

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
        selectedCaseFolderID_bundle,
        data,
      );
      logActivity(
        "sendEmailToServerFromSelection",
        "creationDate gesetzt auf: " + date.toISOString(),
      );
    } catch (dateError) {
      console.error("Fehler beim Setzen des creationDate:", dateError);
      // Nicht abbrechen - das Dokument wurde bereits gespeichert
    }

    logActivity(
      "sendEmailToServerFromSelection",
      "Email gespeichert: " + fileName,
    );

    // Erfolgsnachricht senden
    if (shouldNotify) {
      await browser.runtime.sendMessage({ type: "success" });
    }

    if (selectedTags && selectedTags.length > 0) {
      for (const documentTag of selectedTags) {
        await setDocumentTagFromSelection(
          username,
          password,
          serverAddress,
          documentTag,
          data.id,
        );
        logActivity(
          "sendEmailToServerFromSelection",
          "Added Tag: " + documentTag,
        );
      }
    }

    // Nachricht taggen
    await addTagToMessageFromSelection(messageId, "veraktet", "#000080");
    logActivity("sendEmailToServerFromSelection", {
      "TAG veraktet hinzugefügt": fileName,
    });
    return { ok: true };
  } catch (error) {
    console.error("Error:", error);
    if (shouldNotify) {
      await browser.runtime.sendMessage({
        type: "error",
        content: error.message,
      });
    }
    return { ok: false, error: error.message };
  }
}

// function getCasesFromSelection(username, password, serverAddress) {
//     /*
//     This function, `getCasesFromSelection`, is used to fetch a list of cases from a server.
//     It takes three parameters: a username, a password, and a server address.

//     First, it constructs the URL for the server request by appending '/j-lawyer-io/rest/v1/cases/list' to the server address.
//     It then creates a new Headers object. This object is used to set the headers for the server request.
//     The username and password are concatenated with a colon in between,
//     then encoded using the encodeURIComponent function to ensure that any special characters are properly escaped.
//     The resulting string is then unescaped and encoded to Base64 using the btoa function.
//     This Base64 encoded string is used for Basic Authorization in the headers.

//     The 'Authorization' header is set to 'Basic ' followed by the Base64 encoded login credentials.
//     The 'Content-Type' header is set to 'application/json' to indicate that the server should interpret
//     the request body as a JSON object.

//     A GET request is made to the server using the fetch API. The URL and headers are passed as parameters.

//     The fetch API returns a Promise that resolves to the Response object representing the response to the request.
//     This is then processed with a .then() block.

//     Inside the .then() block, the function checks if the response was ok (status in the range 200-299).
//     If it was not ok, it throws an error.

//     If the response was ok, it returns the response body parsed as JSON.
//     This will be a Promise that resolves to the actual data when it is ready.
//     */

//     const url = serverAddress + '/j-lawyer-io/rest/v1/cases/list';

//     const headers = new Headers();
//     const loginBase64Encoded = btoa(unescape(encodeURIComponent(username + ':' + password)));
//     headers.append('Authorization', 'Basic ' + loginBase64Encoded);
//     // headers.append('Authorization', 'Basic ' + btoa('' + username + ':' + password + ''));
//     headers.append('Content-Type', 'application/json');

//     return fetch(url, {
//         method: 'GET',
//         headers: headers
//     }).then(response => {
//         if (!response.ok) {
//             throw new Error('Network response was not ok');
//         }
//         return response.json();
//     });
// }

function getCaseIdFromMessage(message) {
  if (!message?.caseId) {
    return null;
  }

  const caseId = String(message.caseId).trim();
  return caseId || null;
}

function findCaseBySubject(data, subject) {
  /*
    This function, `findCaseBySubject`, is used to find and return the name of an item in a data set based on a given subject.
    */

  for (let item of data) {
    if (item.fileNumber === subject) {
      return item.name;
    }
  }
  return null;
}

// zu base64 codiert, inkl. utf8
async function messageToBase64(rawMessage) {
  /*
    This function, `messageToBase64`, is used to convert the content of a message to a Base64 string.
    */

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

// function getCurrentDateFormatted() {
//     /*
//     This function, `getCurrentDateFormatted`, is used to get the current date and time,
//     and format it in the pattern "YYYY-MM-DD HH:MM:SS".

//     First, it creates a new Date object, `currentDate`, which holds the current date and time.

//     It then extracts the year, month, and day from `currentDate`. The month is incremented
//     by 1 because JavaScript's getMonth() method returns a zero-based value (0-11).

//     If the month or day is less than 10, it prepends a '0' to ensure a two-digit format.

//     Similarly, it extracts the hours, minutes, and seconds from `currentDate`. If any of
//     these values are less than 10, it prepends a '0' to ensure a two-digit format.

//     Finally, it combines the date and time components into a single string in the format
//     "YYYY-MM-DD HH:MM:SS" and returns this string.
//     */

//     const currentDate = new Date();

//     const year = currentDate.getFullYear();

//     let month = currentDate.getMonth() + 1;
//     month = month < 10 ? '0' + month : month;

//     let day = currentDate.getDate();
//     day = day < 10 ? '0' + day : day;

//     // Ergänzung für die Uhrzeit
//     let hours = currentDate.getHours();
//     hours = hours < 10 ? '0' + hours : hours;

//     let minutes = currentDate.getMinutes();
//     minutes = minutes < 10 ? '0' + minutes : minutes;

//     let seconds = currentDate.getSeconds();
//     seconds = seconds < 10 ? '0' + seconds : seconds;

//     // Kombinieren von Datum und Uhrzeit im Format YYYY-MM-DD HH:MM:SS
//     return `${year}-${month}-${day} ${hours}:${minutes}:${seconds}`;
// }

function formatDate(input) {
  const date = new Date(input);
  const year = date.getFullYear();
  const month = (date.getMonth() + 1).toString().padStart(2, "0");
  const day = date.getDate().toString().padStart(2, "0");
  const hours = date.getHours().toString().padStart(2, "0");
  const minutes = date.getMinutes().toString().padStart(2, "0");
  return `${year}-${month}-${day}_${hours}-${minutes}`;
}

// adding Tag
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

async function setDocumentTagFromSelection(
  username,
  password,
  serverAddress,
  documentTag,
  documentId,
) {
  const headers = new Headers();
  const loginBase64Encoded = btoa(
    unescape(encodeURIComponent(username + ":" + password)),
  );
  headers.append("Authorization", "Basic " + loginBase64Encoded);
  // headers.append('Authorization', 'Basic ' + btoa('' + username + ':' + password + ''));
  headers.append("Content-Type", "application/json");

  const id = documentId;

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
    throw new Error("Network error" + response.status + response.statusText);
  }

  return readOptionalJsonResponse(response);
}

// puts document into case folder
async function updateDocumentFolderBundle(
  username,
  password,
  serverAddress,
  documentId,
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
    id: documentId,
    folderId: selectedCaseFolderID_bundle,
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
    const resolvedFolderId = folderId || selectedCaseFolderID_bundle || null;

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

// comment: https://stackoverflow.com/questions/21797299/convert-base64-string-to-arraybuffer
function uint8ArrayToBase64(uint8Array) {
  let binaryString = "";
  uint8Array.forEach((byte) => {
    binaryString += String.fromCharCode(byte);
  });
  return btoa(binaryString);
}

async function addTagToMessageFromSelection(messageId, tagName, tagColor) {
  const tag = await getOrCreateThunderbirdMessageTag(tagName, tagColor);
  const message = await browser.messages.get(messageId);
  const tags = message.tags || [];
  if (!tags.includes(tag.key)) {
    tags.push(tag.key);
  }

  await browser.messages.update(messageId, { tags });
}

// Empfangen der Nachrichten vom Popup
browser.runtime.onMessage.addListener((message) => {
  // Der Dialog fragt die markierten Nachrichten ab, um die Akte vorzuschlagen
  if (
    message.type === "getBundleSaveMessages" &&
    message.source === "popup_menu_bundle_save"
  ) {
    return Promise.resolve({
      messages: (messagesToSaveObjects?.messages || []).map((m) => ({
        id: m.id,
        subject: m.subject,
        author: m.author,
      })),
    });
  }

  if (
    (message.type === "fileNumber" || message.type === "case") &&
    message.source === "popup_menu_bundle_save"
  ) {
    selectedCaseFolderID_bundle = message.selectedCaseFolderID;
    saveSelectedMessagesToCase(message).catch(async (error) => {
      console.error("Fehler beim Speichern der ausgewählten Nachrichten:", error);
      await browser.runtime.sendMessage({
        type: "error",
        content: error.message,
      });
    });
  }
});

// Speichert alle ausgewählten Nachrichten nacheinander im gewählten Modus:
// full = Nachricht inkl. Anhängen als .eml, messageOnly = .eml ohne Anhänge,
// attachmentsOnly = nur Anhänge, both = .eml ohne Anhänge + Anhänge einzeln
async function saveSelectedMessagesToCase(message) {
  const caseId = getCaseIdFromMessage(message);
  if (!caseId) {
    console.log("Keine Akten-ID übergeben");
    await browser.runtime.sendMessage({
      type: "error",
      content: "Keine Akten-ID übergeben",
    });
    return;
  }

  const { username, password, serverAddress } = await browser.storage.local.get(
    ["username", "password", "serverAddress"],
  );
  const selectedTags = Array.isArray(message.selectedTags)
    ? message.selectedTags
    : [];
  const saveMode = message.saveMode || "full";

  // sendOnlyMessageToServer/sendAttachmentsToServer (background.js) lesen Ordner und Etiketten aus diesen Quellen
  selectedCaseFolderID = message.selectedCaseFolderID;

  documentCounter = 0;
  // Ergebnis je Nachricht sammeln, damit ein späterer Erfolg einen Fehler nicht überdeckt
  const failedMessages = [];
  const selectedMessages = messagesToSaveObjects.messages;
  for (const selectedMessage of selectedMessages) {
    console.log("Speichere ausgewählte Nachricht:", selectedMessage.id, saveMode);
    let problems;
    try {
      problems = await saveSingleSelectedMessage(
        selectedMessage,
        saveMode,
        caseId,
        username,
        password,
        serverAddress,
        selectedTags,
      );
    } catch (error) {
      console.error(
        "Fehler beim Speichern der Nachricht:",
        selectedMessage.id,
        error,
      );
      problems = [error.message];
    }
    if (problems.length > 0) {
      failedMessages.push({ subject: selectedMessage.subject, problems });
    }
  }
  documentCounter = 0;
  await browser.storage.local.remove("selectedTags");

  await logActivity("saveSelectedMessagesToCase", {
    caseId,
    saveMode,
    total: selectedMessages.length,
    failed: failedMessages,
  });

  if (failedMessages.length === 0) {
    await browser.runtime.sendMessage({ type: "success" });
    return;
  }
  const details = failedMessages
    .map(
      (entry) =>
        `„${entry.subject || i18nMessage("composeNoSubject")}“ (${entry.problems.join("; ")})`,
    )
    .join(", ");
  await browser.runtime.sendMessage({
    type: "error",
    content: i18nMessage("bundleSaveIncompleteFeedback", [
      String(failedMessages.length),
      String(selectedMessages.length),
      details,
    ]),
  });
}

// Speichert eine Nachricht im gewählten Modus und gibt die aufgetretenen Probleme zurück (leer = vollständig gespeichert)
async function saveSingleSelectedMessage(
  selectedMessage,
  saveMode,
  caseId,
  username,
  password,
  serverAddress,
  selectedTags,
) {
  const problems = [];

  if (saveMode === "full") {
    const result = await sendEmailToServerFromSelection(
      selectedMessage,
      caseId,
      username,
      password,
      serverAddress,
      selectedTags,
      { notify: false },
    );
    if (!result.ok) {
      problems.push(i18nMessage("bundleSaveMessageFailed", [result.error]));
    }
    return problems;
  }

  if (saveMode === "messageOnly" || saveMode === "both") {
    await browser.storage.local.set({ selectedTags });
    const result = await sendOnlyMessageToServer(
      caseId,
      username,
      password,
      serverAddress,
      null,
      selectedMessage.id,
      { clearSelectedTags: false, notify: false },
    );
    if (!result?.ok) {
      problems.push(
        i18nMessage("bundleSaveMessageFailed", [
          result?.error || i18nMessage("unknownError"),
        ]),
      );
    }
  }

  if (saveMode === "attachmentsOnly" || saveMode === "both") {
    const attachments = await browser.messages.listAttachments(
      selectedMessage.id,
    );
    if (attachments.length === 0) {
      // Bei "both" wurde die Nachricht bereits gespeichert, bei "attachmentsOnly" gibt es nichts zu speichern
      await logActivity(
        "saveSelectedMessagesToCase",
        "Keine Anhänge in Nachricht: " + selectedMessage.subject,
      );
      if (saveMode === "attachmentsOnly") {
        problems.push(i18nMessage("noAttachmentsFeedback"));
      }
      return problems;
    }

    await browser.storage.local.set({ selectedTags });
    const result = await sendAttachmentsToServer(
      caseId,
      username,
      password,
      serverAddress,
      selectedMessage.id,
      { notify: false },
    );
    // Vollständig ausgeschlossene Anhänge sind bei "both" gewollt, die Nachricht ist gespeichert
    const excludedWithMessage =
      saveMode === "both" && result.skippedReason === "allExcluded";
    if (result.error && !excludedWithMessage) {
      problems.push(i18nMessage("bundleSaveAttachmentsFailed", [result.error]));
    }
    if (result.failed.length > 0) {
      problems.push(
        i18nMessage("bundleSaveAttachmentsFailed", [
          result.failed.map((entry) => entry.fileName).join(", "),
        ]),
      );
    }
  }
  return problems;
}

async function logActivity(action, details) {
  const timestamp = new Date().toISOString();
  const logEntry = { timestamp, action, details };

  let activityLog = await browser.storage.local.get("activityLog");
  activityLog = activityLog.activityLog || [];
  activityLog.push(logEntry);

  await browser.storage.local.set({ activityLog });
}
