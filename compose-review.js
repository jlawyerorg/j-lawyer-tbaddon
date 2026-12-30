// SPDX-License-Identifier: AGPL-3.0-or-later
const closeButton = document.getElementById("close");
const confirmButton = document.getElementById("confirm");
closeButton.onclick = () => window.close();
closeButton.textContent = i18nMessage("dismissReview");

function showReviewError(error) {
  console.error("Vorlagenprüfung:", error);
  confirmButton.hidden = true;
  document.getElementById("warning").textContent = i18nMessage("reviewFailed");
}

async function showReview() {
  const key = new URLSearchParams(location.search).get("key");
  const heading = document.getElementById("heading");
  if (!key?.startsWith("templateReview:")) {
    heading.textContent = i18nMessage("checkCaseBeforeSend");
    return;
  }
  const review = (await browser.storage.session.get(key))[key];
  await browser.storage.session.remove(key);
  heading.textContent = i18nMessage("checkTemplateRecipients");
  document.getElementById("details").textContent = [
    review.content.subject,
    ...["to", "cc", "bcc"].map((field) =>
      `${i18nMessage(`recipientField_${field}`)}: ${review.recipients[field].join("; ") || "–"}`,
    ),
  ].join("\n");
  document.getElementById("warning").textContent = review.warnings.join("\n");
  closeButton.textContent = i18nMessage("cancelButton");
  confirmButton.hidden = false;
  confirmButton.onclick = async () => {
    confirmButton.disabled = true;
    try {
      const applied = await browser.runtime.sendMessage({ type: "confirmTemplate", review });
      if (!applied) throw new Error("Aktenzuordnung geändert");
      window.close();
    } catch (error) {
      showReviewError(error);
    }
  };
}
showReview().catch(showReviewError);
