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

// Empfänger aus E-Mail-Vorlagen: Der Server ersetzt Platzhalter nur in Betreff und Text,
// in An/CC/BCC bleibt z. B. "{{MANDANT_EMAIL}}" stehen. Diese Platzhalter werden hier mit den
// Adressen aller Beteiligten des passenden Typs der Akte ersetzt (Präfix = Platzhalter des
// Beteiligtentyps, z. B. MANDANT, GEGNER, RSV).

const TEMPLATE_RECIPIENT_FIELDS = ["to", "cc", "bcc"];
const EMAIL_PLACEHOLDER_PATTERN = /^\{\{([A-Z0-9_]+)_EMAIL\}\}$/;
const TEMPLATE_EMAIL_PATTERN = /[^\s<>"',;:]+@[^\s<>"',;]+/;

// Trennt eine Empfängerangabe an Komma/Semikolon, aber nicht innerhalb von "..." oder <...>
function splitTemplateRecipients(value) {
  const entries = [];
  let current = "";
  let inQuotes = false;
  let inAngle = false;
  for (const char of value || "") {
    if (char === '"' && !inAngle) {
      inQuotes = !inQuotes;
    } else if (char === "<" && !inQuotes) {
      inAngle = true;
    } else if (char === ">" && !inQuotes) {
      inAngle = false;
    }
    if ((char === "," || char === ";") && !inQuotes && !inAngle) {
      entries.push(current.trim());
      current = "";
    } else {
      current += char;
    }
  }
  entries.push(current.trim());
  return entries.filter((entry) => entry);
}

function getTemplateRecipientEmail(recipient) {
  const angleMatch = recipient.match(/<([^<>]+)>/);
  const candidate = angleMatch ? angleMatch[1] : recipient;
  const match = candidate.match(TEMPLATE_EMAIL_PATTERN);
  return match ? match[0].toLowerCase() : null;
}

// Erste Adresse des Kontakts: Hauptadresse, sonst privat, sonst sonstige
function getContactPrimaryEmail(contact) {
  for (const value of [contact.email, contact.emailHome, contact.emailMisc]) {
    const match = (value || "").match(TEMPLATE_EMAIL_PATTERN);
    if (match) {
      return match[0];
    }
  }
  return null;
}

function getContactDisplayName(contact) {
  const personName = [contact.firstName, contact.name]
    .filter((part) => part && part.trim())
    .join(" ")
    .trim();
  return personName || (contact.company || "").trim();
}

function formatContactRecipient(contact, email) {
  const displayName = getContactDisplayName(contact);
  if (!displayName) {
    return email;
  }
  // Namen mit Sonderzeichen in Anführungszeichen, damit die Adresszeile nicht zerfällt
  const needsQuotes = /[,;"<>@()]/.test(displayName);
  const quotedName = needsQuotes
    ? `"${displayName.replace(/"/g, "'")}"`
    : displayName;
  return `${quotedName} <${email}>`;
}

async function fetchTemplateRecipientJson(path, loginData) {
  const headers = new Headers();
  headers.append(
    "Authorization",
    "Basic " +
      btoa(
        unescape(
          encodeURIComponent(loginData.username + ":" + loginData.password),
        ),
      ),
  );
  headers.append("Content-Type", "application/json");
  const response = await fetch(
    loginData.serverAddress + "/j-lawyer-io/rest" + path,
    { method: "GET", headers },
  );
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} für ${path}`);
  }
  return response.json();
}

// Liefert { to, cc, bcc } als Listen von Empfängern und unresolved: nicht auflösbare Angaben
async function resolveTemplateRecipients(content, caseId, loginData) {
  const result = { to: [], cc: [], bcc: [], unresolved: [] };
  const entriesByField = {};
  const neededPrefixes = new Set();
  for (const field of TEMPLATE_RECIPIENT_FIELDS) {
    entriesByField[field] = splitTemplateRecipients(content[field]);
    for (const entry of entriesByField[field]) {
      const placeholderMatch = entry.match(EMAIL_PLACEHOLDER_PATTERN);
      if (placeholderMatch) {
        neededPrefixes.add(placeholderMatch[1]);
      }
    }
  }

  // Adressen je Platzhalter-Präfix nur laden, wenn die Vorlage solche Platzhalter enthält
  const recipientsByPrefix = new Map();
  if (neededPrefixes.size > 0) {
    const [partyTypes, parties] = await Promise.all([
      fetchTemplateRecipientJson("/v1/cases/party/types", loginData),
      fetchTemplateRecipientJson(`/v1/cases/${caseId}/parties`, loginData),
    ]);
    const typeNameByPrefix = new Map(
      partyTypes.map((type) => [type.placeHolder, type.name]),
    );
    const contactCache = new Map();
    for (const prefix of neededPrefixes) {
      const typeName = typeNameByPrefix.get(prefix);
      const recipients = [];
      for (const party of parties) {
        if (!typeName || party.involvementType !== typeName || !party.addressId) {
          continue;
        }
        if (!contactCache.has(party.addressId)) {
          contactCache.set(
            party.addressId,
            fetchTemplateRecipientJson(`/v2/contacts/${party.addressId}`, loginData),
          );
        }
        const contact = await contactCache.get(party.addressId);
        const email = getContactPrimaryEmail(contact);
        if (email) {
          recipients.push(formatContactRecipient(contact, email));
        } else {
          result.unresolved.push(
            `${party.involvementType} ${getContactDisplayName(contact) || party.addressId}`,
          );
        }
      }
      recipientsByPrefix.set(prefix, recipients);
    }
  }

  for (const field of TEMPLATE_RECIPIENT_FIELDS) {
    for (const entry of entriesByField[field]) {
      const placeholderMatch = entry.match(EMAIL_PLACEHOLDER_PATTERN);
      if (placeholderMatch) {
        const recipients = recipientsByPrefix.get(placeholderMatch[1]) || [];
        if (recipients.length === 0) {
          result.unresolved.push(entry);
        }
        result[field].push(...recipients);
      } else if (!entry.includes("{{") && getTemplateRecipientEmail(entry)) {
        // Feste Adresse aus der Vorlage
        result[field].push(entry);
      } else {
        result.unresolved.push(entry);
      }
    }
  }
  // Ein Beteiligter ohne Adresse und sein Platzhalter sollen nicht doppelt gemeldet werden
  result.unresolved = [...new Set(result.unresolved)];
  return result;
}

// Fügt neue Empfänger an vorhandene an, ohne Adressen doppelt einzutragen (auch nicht feldübergreifend)
function mergeTemplateRecipients(existingLists, newLists) {
  const merged = {};
  const knownEmails = new Set();
  for (const field of TEMPLATE_RECIPIENT_FIELDS) {
    merged[field] = [...(existingLists[field] || [])];
    for (const recipient of merged[field]) {
      const email = getTemplateRecipientEmail(String(recipient));
      if (email) {
        knownEmails.add(email);
      }
    }
  }
  for (const field of TEMPLATE_RECIPIENT_FIELDS) {
    for (const recipient of newLists[field] || []) {
      const email = getTemplateRecipientEmail(recipient);
      if (email && !knownEmails.has(email)) {
        knownEmails.add(email);
        merged[field].push(recipient);
      }
    }
  }
  return merged;
}
