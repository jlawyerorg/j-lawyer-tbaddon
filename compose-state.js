// SPDX-License-Identifier: AGPL-3.0-or-later
// Shared by the compose popup and the send-time check in the background.
const RECIPIENT_FIELDS = ["to", "cc", "bcc"];

function getRecipientEmail(recipient) {
  if (typeof recipient !== "string") return null;
  const match = recipient.match(/<([^<>]+)>/);
  return (match ? match[1] : recipient).trim().toLowerCase();
}

function getRecipientLists(details) {
  const lists = {};
  for (const field of RECIPIENT_FIELDS) {
    const value = details[field] || [];
    lists[field] = Array.isArray(value) ? [...value] : [value];
  }
  return lists;
}

function getDetectionSignature(details) {
  const lists = getRecipientLists(details);
  const emails = [...lists.to, ...lists.cc]
    .map((r) => getRecipientEmail(r) || JSON.stringify(r))
    .sort();
  return JSON.stringify([(details.subject || "").trim(), emails]);
}

function togglePartyAddress(lists, party, field) {
  const belongs = (r) => party.emails.includes(getRecipientEmail(r));
  if (lists[field].some(belongs)) {
    lists[field] = lists[field].filter((r) => !belongs(r));
    return false;
  }
  const source = RECIPIENT_FIELDS.find((key) => lists[key].some(belongs));
  if (source) {
    lists[field].push(...lists[source].filter(belongs));
    lists[source] = lists[source].filter((r) => !belongs(r));
  } else {
    const name = party.displayName.replace(/"/g, "'");
    lists[field].push(`"${name}" <${party.email}>`);
  }
  return true;
}
