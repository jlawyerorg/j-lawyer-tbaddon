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

//  ************************* ZUORDNEN DIALOG *************************

let currentSelectedCase = null; // Speichert den aktuell ausgewählten Case
let selectedIndex = -1; // Tastaturnavigation durch Suchergebnisse
let currentMessageToSaveID = null; // Speichert die ID der Nachricht, die gespeichert werden soll
let caseFolders = {}; // Speichert die Ordner des aktuell ausgewählten Cases
let selectedCaseFolderID = null; // Speichert den aktuell ausgewählten Ordner des aktuell ausgewählten Cases
let emailTemplatesNames = {}; // Speichert die Email-Templates

function getSelectedTagsForBundleSave() {
  const tagsSelect = document.getElementById("tagsSelect");
  if (!tagsSelect) {
    return [];
  }

  return Array.from(tagsSelect.selectedOptions).map((option) => option.value);
}

// Fenstergröße speichern bei Änderung
function saveWindowSize() {
  const width = window.outerWidth;
  const height = window.outerHeight;
  if (width > 0 && height > 0) {
    browser.storage.local.set({
      bundleSaveWindowSize: { width, height },
    });
  }
}

// Debounced resize handler
let resizeTimeout;
window.addEventListener("resize", function () {
  clearTimeout(resizeTimeout);
  resizeTimeout = setTimeout(saveWindowSize, 500);
});

// Speichere auch beim Schließen
window.addEventListener("beforeunload", saveWindowSize);

document.addEventListener("DOMContentLoaded", async function () {
  const recommendCaseButton = document.getElementById("recommendCaseButton");
  const feedback = document.getElementById("feedback");
  const customizableLabel = document.getElementById("customizableLabel");
  const updateDataButton = document.getElementById("updateDataButton");
  const progressBar = document.getElementById("progressBar");

  await ensureStoredServerPermission(feedback);

  await browser.storage.local.remove("selectedTags");
  await fillTagsList();

  // Akte wie im Posteingang vorschlagen (Aktenzeichen im Betreff, Absender als Beteiligter);
  // läuft nebenher, damit die Suche sofort benutzbar ist (Fehler fängt die Funktion selbst ab)
  suggestCaseForSelectedMessages();

  // Setzt den Fokus auf das Suchfeld
  document.getElementById("searchInput").focus();

  // Überprüfen, ob der Code heute bereits ausgeführt wurde
  const today = new Date().toISOString().split("T")[0];
  const lastUpdate = await browser.storage.local.get("lastUpdate");
  if (lastUpdate.lastUpdate !== today) {
    updateData(feedback, progressBar);
    logActivity("sendEmailToServer", "Daten aktualisiert");
  }

  // Speicher-Buttons: der Modus kommt aus data-save-mode (full, messageOnly, attachmentsOnly, both)
  const saveButtons = document.querySelectorAll(".button-row button[data-save-mode]");
  if (recommendCaseButton && customizableLabel) {
    saveButtons.forEach((saveButton) => saveButton.addEventListener("click", function () {
      if (!currentSelectedCase) {
        feedback.textContent = i18nMessage("selectCaseFirstFeedback");
        feedback.style.color = "red";
        return;
      }

      browser.storage.local
        .get(["username", "password", "serverAddress"])
        .then((result) => {
          browser.runtime.sendMessage({
            type: "case",
            source: "popup_menu_bundle_save",
            caseId: currentSelectedCase.id,
            content: currentSelectedCase.fileNumber,
            selectedCaseFolderID: selectedCaseFolderID,
            selectedTags: getSelectedTagsForBundleSave(),
            saveMode: saveButton.dataset.saveMode,
            username: result.username,
            password: result.password,
            serverAddress: result.serverAddress,
          });

          // Setzt Feedback zurück, während auf eine Antwort gewartet wird
          feedback.textContent = i18nMessage("savingFeedback");
          feedback.style.color = "blue";
        });
      feedback.textContent = i18nMessage("sentToRecommendedCaseFeedback");
      feedback.style.color = "green";
    }));
  }

  // Keep the tag selection local to this bundle save request.
  const tagsSelect = document.getElementById("tagsSelect");
  tagsSelect.addEventListener("change", function () {
    const selectedTags = getSelectedTagsForBundleSave();
    console.log("Ausgewählte Tags:", selectedTags);
  });

  // Event Listener für den "Daten aktualisieren" Button
  if (updateDataButton) {
    updateDataButton.addEventListener("click", async function () {
      updateData(feedback, progressBar);
    });
  }

  // Code, um die options.html in einem neuen Tab zu öffnen
  const settingsButton = document.getElementById("settingsButton");
  if (settingsButton) {
    settingsButton.addEventListener("click", function () {
      browser.tabs.create({ url: "options.html" });
    });
  }
});

// Hört auf Antworten vom Hintergrund-Skript background.js
browser.runtime.onMessage.addListener((message) => {
  const feedback = document.getElementById("feedback");
  if (message.type === "success") {
    feedback.textContent = i18nMessage("successfullySentFeedback");
    feedback.style.color = "green";
  } else if (message.type === "error") {
    feedback.textContent = i18nMessage("errorPrefix", [message.content]);
    feedback.style.color = "red";
  }
});

// Event-Listener für die Tastaturnavigation durch Suchergebnisse
document.addEventListener("keydown", function (event) {
  const resultsElements = document.querySelectorAll(".resultItem");
  if (resultsElements.length === 0) return;

  if (event.key === "ArrowDown") {
    if (selectedIndex >= 0) {
      resultsElements[selectedIndex].classList.remove("selected");
    }
    selectedIndex = (selectedIndex + 1) % resultsElements.length;
    resultsElements[selectedIndex].classList.add("selected");
  } else if (event.key === "ArrowUp") {
    if (selectedIndex >= 0) {
      resultsElements[selectedIndex].classList.remove("selected");
    }
    selectedIndex =
      (selectedIndex - 1 + resultsElements.length) % resultsElements.length;
    resultsElements[selectedIndex].classList.add("selected");
  } else if (event.key === "Enter" && selectedIndex >= 0) {
    resultsElements[selectedIndex].click();
  }
});

async function getTags(username, password, serverAddress) {
  const url =
    serverAddress +
    "/j-lawyer-io/rest/v7/configuration/optiongroups/document.tags";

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
      const valuesArray = data.map((item) => item.value);
      console.log("Tags heruntergeladen: " + valuesArray);
      browser.storage.local.set({ documentTags: valuesArray });
      return valuesArray;
    });
}

// Debounce-Timer für die Suche
let searchDebounceTimer = null;

function createResultMessage(text, color = "#666") {
  const div = document.createElement("div");
  div.className = "resultItem";
  div.style.color = color;
  div.style.fontStyle = "italic";
  div.textContent = text;
  return div;
}

// Event-Listener für die Suche
document.getElementById("searchInput").addEventListener("input", function () {
  const query = this.value.trim();

  // Debounce: Warte 300ms nach letzter Eingabe bevor API-Call
  clearTimeout(searchDebounceTimer);

  if (query && query.length >= 3) {
    searchDebounceTimer = setTimeout(() => {
      searchCases(query);
    }, 300);
  } else if (query.length > 0 && query.length < 3) {
    // Zeige Hinweis bei weniger als 3 Zeichen
    const resultsListElement = document.getElementById("resultsList");
    resultsListElement.style.display = "block";
    resultsListElement.replaceChildren(
      createResultMessage("Mindestens 3 Zeichen eingeben..."),
    );
  } else {
    document.getElementById("resultsList").textContent = "";
    document.getElementById("resultsList").style.display = "none";
  }
});

// Funktion zum Suchen von Fällen (via API)
async function searchCases(query) {
  const feedback = document.getElementById("feedback");
  if (!(await ensureStoredServerPermission(feedback))) {
    return;
  }

  const resultsListElement = document.getElementById("resultsList");
  resultsListElement.style.display = "block";

  // Lade-Anzeige
  resultsListElement.replaceChildren(createResultMessage("Suche..."));

  let loginData = await browser.storage.local.get([
    "username",
    "password",
    "serverAddress",
  ]);

  try {
    // API-Suche durchführen
    const results = await searchCasesApi(
      loginData.username,
      loginData.password,
      loginData.serverAddress,
      query,
    );

    // Ergebnisliste leeren
    while (resultsListElement.firstChild) {
      resultsListElement.removeChild(resultsListElement.firstChild);
    }

    if (results.length === 0) {
      resultsListElement.replaceChildren(
        createResultMessage(i18nMessage("noResultsFound")),
      );
      return;
    }

    results.forEach((item) => {
      const div = document.createElement("div");
      div.className = "resultItem";
      div.setAttribute("data-id", item.id);
      div.setAttribute("data-file-number", item.fileNumber);
      div.setAttribute("data-name", item.name);
      if (item.reason) {
        div.setAttribute("data-reason", item.reason);
      }
      div.textContent = `${item.name} (${item.fileNumber})`;
      if (item.reason) {
        div.textContent += ` - ${item.reason}`;
      }
      resultsListElement.appendChild(div);
    });
    // Abgelegte Akten nachträglich markieren, die Treffer sind schon sichtbar
    markArchivedSearchResults(results, resultsListElement, loginData);

    // Event Handler für Suchergebnisse
    document.querySelectorAll(".resultItem").forEach((item) => {
      item.addEventListener("click", async function () {
        caseChosenManually = true;
        document.getElementById("resultsList").style.display = "none";
        await selectBundleCase(
          {
            id: this.getAttribute("data-id"),
            name: this.getAttribute("data-name"),
            fileNumber: this.getAttribute("data-file-number"),
            reason: this.getAttribute("data-reason"),
          },
          loginData,
        );
      });
    });
  } catch (error) {
    console.error("Fehler bei der Suche:", error);
    resultsListElement.replaceChildren(
      createResultMessage(i18nMessage("searchError"), "red"),
    );
  }
}

// Eine von Hand gewählte Akte wird von einem später eintreffenden Vorschlag nicht überschrieben
let caseChosenManually = false;
let bundleCaseSelectionSeq = 0;

// Übernimmt eine Akte (Suche oder Vorschlag): Ordnerbaum, Label, Archivhinweis
async function selectBundleCase(caseData, loginData) {
  const selectionId = ++bundleCaseSelectionSeq;
  const feedback = document.getElementById("feedback");
  try {
    const [caseMetaData, folders] = await Promise.all([
      getCaseMetaData(
        caseData.id,
        loginData.username,
        loginData.password,
        loginData.serverAddress,
      ),
      getCaseFolders(
        caseData.id,
        loginData.username,
        loginData.password,
        loginData.serverAddress,
      ),
    ]);
    if (selectionId !== bundleCaseSelectionSeq) {
      return;
    }
    currentSelectedCase = caseData;
    // Ein Ordner der bisherigen Akte gilt nicht mehr
    selectedCaseFolderID = null;
    caseFolders = folders;
    console.log("caseFolders:", caseFolders);
    displayTreeStructure(caseFolders);

    const customizableLabel = document.getElementById("customizableLabel");
    customizableLabel.textContent = `${caseData.fileNumber}: ${caseData.name} (${caseMetaData.reason || "?"} - ${caseMetaData.lawyer || "?"})`;
    updateArchivedCaseNotice(caseData.id, caseMetaData.archived, loginData);
    feedback.textContent = "";
  } catch (error) {
    console.error("Fehler beim Laden der Akte:", error);
    if (selectionId === bundleCaseSelectionSeq) {
      feedback.textContent = i18nMessage("errorPrefix", [error.message]);
      feedback.style.color = "red";
    }
  }
}

// Höchstens so viele Nachrichten werden für den Vorschlag untersucht (je Nachricht mehrere Anfragen)
const BUNDLE_SUGGESTION_MAX_MESSAGES = 10;

// Schlägt eine Akte vor, wenn alle markierten Nachrichten eindeutig auf dieselbe Akte zeigen
// (je Nachricht genau ein Treffer ab 85 %, wie die automatische Auswahl im Verfassen-Fenster)
async function suggestCaseForSelectedMessages() {
  try {
    const response = await browser.runtime.sendMessage({
      type: "getBundleSaveMessages",
      source: "popup_menu_bundle_save",
    });
    const messages = response?.messages || [];
    if (
      messages.length === 0 ||
      messages.length > BUNDLE_SUGGESTION_MAX_MESSAGES
    ) {
      return;
    }
    const loginData = await browser.storage.local.get([
      "username",
      "password",
      "serverAddress",
    ]);
    const matchesPerMessage = await Promise.all(
      messages.map((message) =>
        collectCaseSuggestions(
          {
            subject: message.subject || "",
            contactEmails: [extractEmailAddress(message.author)],
            contactLocation: "Absender",
          },
          loginData,
        ),
      ),
    );
    const uniqueMatches = matchesPerMessage.map((matches) => {
      const confident = matches.filter((match) => match.confidence >= 85);
      return confident.length === 1 ? confident[0] : null;
    });
    const caseIds = new Set(uniqueMatches.map((match) => match?.item.id));
    if (uniqueMatches.includes(null) || caseIds.size !== 1) {
      console.log("Kein gemeinsamer eindeutiger Aktenvorschlag für die Auswahl");
      return;
    }
    if (caseChosenManually) {
      return;
    }
    const item = uniqueMatches[0].item;
    console.log("Akte für die markierten Nachrichten vorgeschlagen:", item);
    await selectBundleCase(
      {
        id: item.id,
        name: item.name,
        fileNumber: item.fileNumber,
        reason: item.reason,
      },
      loginData,
    );
  } catch (error) {
    console.error("Fehler beim Aktenvorschlag:", error);
  }
}

function getConsecutiveMatchCount(str, query) {
  let count = 0;
  let maxCount = 0;
  for (let i = 0, j = 0; i < str.length; i++) {
    if (str[i] === query[j]) {
      count++;
      j++;
      if (count > maxCount) {
        maxCount = count;
      }
    } else {
      count = 0;
      j = 0;
    }
  }
  return maxCount;
}

// Füllen der Tagsliste
async function fillTagsList() {
  try {
    const result = await browser.storage.local.get("documentTags");
    const tagsSelect = document.getElementById("tagsSelect");

    // Funktion, um zu prüfen, ob ein Tag bereits in der Liste vorhanden ist
    function isTagInList(tag) {
      for (let i = 0; i < tagsSelect.options.length; i++) {
        if (tagsSelect.options[i].value === tag) {
          return true;
        }
      }
      return false;
    }

    if (result.documentTags && result.documentTags.length > 0) {
      const sortedTags = result.documentTags.sort((a, b) =>
        a.localeCompare(b, undefined, { sensitivity: "base" }),
      ); // Tags alphabetisch sortieren (unabhängig von Groß- und Kleinschreibung)
      sortedTags.forEach((tag) => {
        // Nur hinzufügen, wenn der Tag noch nicht in der Liste ist
        if (!isTagInList(tag)) {
          const option = document.createElement("option");
          option.value = tag;
          option.text = tag;
          tagsSelect.appendChild(option);
        }
      });
    }
  } catch (error) {
    console.error("Fehler beim Befüllen der Tags-Liste:", error);
  }
}

async function getCaseMetaData(caseId, username, password, serverAddress) {
  const url = serverAddress + "/j-lawyer-io/rest/v1/cases/" + caseId;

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
      let extractedData = {};

      if ("reason" in data && data.reason !== null) {
        extractedData.reason = data.reason;
      }

      if ("lawyer" in data && data.lawyer !== null) {
        extractedData.lawyer = data.lawyer;
      }
      extractedData.archived = isArchivedValue(data.archived);

      return extractedData;
    });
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

// Funktion zum Erstellen eines Ordnerbaums einer Akte
function createTreeElement(obj) {
  if (!obj) return null; // Behandlung von null-Werten

  const element = document.createElement("div");
  element.className = "treeItem";
  element.textContent = obj.name;
  element.style.paddingLeft = "20px";
  element.style.cursor = "pointer";
  element.onclick = function (event) {
    // Verhindern, dass das Klick-Event sich nach oben durch den Baum fortpflanzt
    event.stopPropagation();

    // Entfernen der Auswahl von allen anderen Elementen
    const selectedElements = document.querySelectorAll(
      ".treeItem.selectedItem",
    );
    selectedElements.forEach((el) => el.classList.remove("selectedItem"));

    // Hinzufügen der Auswahl zum aktuellen Element
    this.classList.add("selectedItem");

    selectedCaseFolderID = obj.id;
    console.log("Name des ausgewählten Ordners: " + obj.name);
    console.log("Id des ausgewählten Ordners: " + selectedCaseFolderID);
  };

  if (obj.children && obj.children.length > 0) {
    // Sortiert alphabetisch nach dem Namen
    obj.children.sort((a, b) => a.name.localeCompare(b.name));
    obj.children.forEach((child) => {
      const childElement = createTreeElement(child);
      if (childElement) {
        element.appendChild(childElement);
      }
    });
  }
  return element;
}

function displayTreeStructure(folderData) {
  // Überprüfen Sie, ob folderData nicht null ist
  if (!folderData) {
    console.log("Keine Folder-Daten vorhanden.");
    return;
  }

  const treeRoot = createTreeElement(folderData);
  const treeContainer = document.getElementById("treeContainer");
  if (treeContainer) {
    treeContainer.replaceChildren(); // Bestehenden Inhalt löschen
    treeContainer.appendChild(treeRoot);
  }
}

async function getCalendars(username, password, serverAddress) {
  const url = serverAddress + "/j-lawyer-io/rest/v4/calendars/list/" + username;
  const headers = new Headers();
  const loginBase64Encoded = btoa(
    unescape(encodeURIComponent(username + ":" + password)),
  );

  headers.append("Authorization", "Basic " + loginBase64Encoded);
  headers.append("Content-Type", "application/json");

  try {
    const response = await fetch(url, {
      method: "GET",
      headers: headers,
    });

    if (!response.ok) {
      throw new Error("Network response was not ok");
    }

    const data = await response.json();

    data.forEach((calendar) => {
      console.log("Kalender ID:", calendar.id);
      console.log("Anzeigename: (displayName)", calendar.displayName);
      console.log("Hintergrund:", calendar.background);
      console.log("Cloud-Host:", calendar.cloudHost);
      console.log("Cloud-Pfad:", calendar.cloudPath);
      console.log("Cloud-Port:", calendar.cloudPort);
      console.log("Cloud-SSL:", calendar.cloudSsl);
      console.log(
        "Ereignistyp: (eventType - FOLLOWUP, RESPITE, EVENT)",
        calendar.eventType,
      );
      console.log("Href:", calendar.href);
      console.log("-----------------------------------");
    });
    return data;
  } catch (error) {
    console.error("Fehler beim Abrufen der Kalender:", error);
  }
}

async function getUsers(username, password, serverAddress) {
  const url = serverAddress + "/j-lawyer-io/rest/v6/security/users";
  const headers = new Headers();
  const loginBase64Encoded = btoa(
    unescape(encodeURIComponent(username + ":" + password)),
  );

  headers.append("Authorization", "Basic " + loginBase64Encoded);
  headers.append("Content-Type", "application/json");

  try {
    const response = await fetch(url, {
      method: "GET",
      headers: headers,
      timeOut: 10000,
    });

    if (!response.ok) {
      throw new Error("Network response was not ok");
    }

    const data = await response.json();

    return data;
  } catch (error) {
    console.error("Fehler beim Abrufen der User:", error);
  }
}

function normalizeUserForStorage(user) {
  const principalId =
    user.principalId ||
    user.userName ||
    user.username ||
    user.login ||
    user.id ||
    user.displayName ||
    user.name;
  const displayName = user.displayName || principalId;

  return {
    displayName,
    principalId,
  };
}

function getEmailTemplates(username, password, serverAddress) {
  const url = serverAddress + "/j-lawyer-io/rest/v6/templates/email";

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
    return response.json();
  });
}

// Funktion zum Aktualisieren der Daten
async function updateData(feedback, progressBar) {
  progressBar.value = 0;
  progressBar.style.display = "block";

  try {
    if (!(await ensureStoredServerPermission(feedback))) {
      progressBar.style.display = "none";
      return;
    }

    const { username, password, serverAddress } =
      await browser.storage.local.get([
        "username",
        "password",
        "serverAddress",
      ]);
    feedback.textContent = i18nMessage("updatingDataFeedback");
    feedback.style.color = "blue";

    let tasksCompleted = 0;
    const totalTasks = 4; // Reduziert von 5 auf 4 (Cases werden jetzt per API gesucht)

    function updateProgress() {
      tasksCompleted++;
      progressBar.value = (tasksCompleted / totalTasks) * 100;
      if (tasksCompleted === totalTasks) {
        feedback.textContent = i18nMessage("dataUpdatedFeedback");
        feedback.style.color = "green";
        const today = new Date().toISOString().split("T")[0];
        browser.storage.local.set({ lastUpdate: today });
      }
    }

    // Alle asynchronen Aufgaben parallel ausführen
    // Hinweis: Cases werden nicht mehr heruntergeladen, sondern per API gesucht
    await Promise.all([
      (async () => {
        await getTags(username, password, serverAddress);
        fillTagsList();
        updateProgress();
      })(),

      (async () => {
        const calendarsRaw = await getCalendars(
          username,
          password,
          serverAddress,
        );
        await browser.storage.local.set({ calendars: calendarsRaw });

        // Kalenderdaten filtern und speichern
        const followUpCalendars = calendarsRaw
          .filter((calendar) => calendar.eventType === "FOLLOWUP")
          .map((calendar) => ({
            id: calendar.id,
            displayName: calendar.displayName,
          }));
        const respiteCalendars = calendarsRaw
          .filter((calendar) => calendar.eventType === "RESPITE")
          .map((calendar) => ({
            id: calendar.id,
            displayName: calendar.displayName,
          }));
        const eventCalendars = calendarsRaw
          .filter((calendar) => calendar.eventType === "EVENT")
          .map((calendar) => ({
            id: calendar.id,
            displayName: calendar.displayName,
          }));

        await browser.storage.local.set({
          followUpCalendars,
          respiteCalendars,
          eventCalendars,
        });

        console.log("Kalender heruntergeladen: " + calendarsRaw);
        updateProgress();
      })(),

      (async () => {
        const emailTemplates = (
          await getEmailTemplates(username, password, serverAddress)
        )
          .map((item, index) => ({ id: index + 1, name: item.name }))
          .sort((a, b) => a.name.localeCompare(b.name));
        await browser.storage.local.set({
          emailTemplates,
          emailTemplatesNames: emailTemplates,
        });
        console.log("E-Mail-Vorlagen: ", emailTemplates);
        updateProgress();
      })(),

      (async () => {
        const users = (
          await getUsers(username, password, serverAddress)
        ).filter((user) => user.displayName || user.principalId);
        await browser.storage.local.set({
          users: users.map(normalizeUserForStorage),
        });
        console.log("Benutzer heruntergeladen: ", users);
        updateProgress();
      })(),
    ]);
  } catch (error) {
    console.error("Error during updateData:", error);
    feedback.textContent = i18nMessage("errorPrefix", [error.message]);
    feedback.style.color = "red";
  }
}

// Funktion zum Suchen von Fällen via API
async function fetchCasesByReferenceApi(
  username,
  password,
  serverAddress,
  reference,
  headers,
) {
  const url =
    serverAddress +
    "/j-lawyer-io/rest/v7/cases/byreference/" +
    encodeURIComponent(reference);

  const response = await fetch(url, {
    method: "GET",
    headers: headers,
  });

  if (!response.ok) {
    throw new Error("Reference search response was not ok");
  }

  return response.json();
}

function mergeCaseSearchResults(primaryResults, referenceResults) {
  const casesById = new Map();

  for (const item of primaryResults) {
    casesById.set(item.id, item);
  }

  for (const item of referenceResults) {
    if (!casesById.has(item.id)) {
      casesById.set(item.id, item);
    }
  }

  return Array.from(casesById.values());
}

async function searchCasesApi(
  username,
  password,
  serverAddress,
  searchString,
  includeArchived = true,
) {
  // API erfordert mindestens 3 Zeichen
  if (!searchString || searchString.length < 3) {
    return [];
  }

  const url =
    serverAddress +
    "/j-lawyer-io/rest/v7/cases/search" +
    "?searchString=" +
    encodeURIComponent(searchString) +
    "&includeArchived=" +
    includeArchived;

  const headers = new Headers();
  const loginBase64Encoded = btoa(
    unescape(encodeURIComponent(username + ":" + password)),
  );
  headers.append("Authorization", "Basic " + loginBase64Encoded);
  headers.append("Content-Type", "application/json");

  const response = await fetch(url, {
    method: "GET",
    headers: headers,
  });

  if (!response.ok) {
    throw new Error("Network response was not ok");
  }

  const primaryResults = await response.json();
  let referenceResults = [];

  try {
    referenceResults = await fetchCasesByReferenceApi(
      username,
      password,
      serverAddress,
      searchString,
      headers,
    );
  } catch (error) {
    console.warn("Reference search failed:", searchString, error);
  }

  return mergeCaseSearchResults(primaryResults, referenceResults);
}

async function logActivity(action, details) {
  const timestamp = new Date().toISOString();
  const logEntry = { timestamp, action, details };

  let activityLog = await browser.storage.local.get("activityLog");
  activityLog = activityLog.activityLog || [];
  activityLog.push(logEntry);

  await browser.storage.local.set({ activityLog });
}
