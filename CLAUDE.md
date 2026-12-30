# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

j-lawyer.org Thunderbird Extension - A WebExtension for Thunderbird (v125+) that integrates with j-lawyer.org legal case management software. The extension enables users to save emails and attachments to cases, create calendar entries, and work with case documents and templates directly from Thunderbird.

**License:** AGPL-3.0
**Language:** JavaScript (vanilla, no build system)
**Manifest Version:** 2
**Minimum Thunderbird:** 125.0

## Development Commands

This project has no build system or package manager. All JavaScript is vanilla and runs directly in Thunderbird.

### Installation & Testing
- Load extension in Thunderbird: Tools → Add-ons → Debug Add-ons → "Load Temporary Add-on" → Select `manifest.json`
- Package for distribution: Create a ZIP file with all files (rename to `.xpi`)
- The extension ID is `steinert@steinertstrafrecht.com` (defined in manifest.json)

### Version Management
- Update version in `manifest.json` before creating releases
- Current version format: `X.Y.Z` (e.g., "1.7.5")

## Architecture Overview

### Core Components

1. **background.js** (~2167 lines)
   - Main background script handling all server communication
   - Manages message uploads (full email, message only, attachments only)
   - Handles MIME part extraction for inline attachments
   - Implements document tagging and folder management
   - Manages context menu creation and email template insertion
   - Key functions: `sendEmailToServer()`, `sendAttachmentsToServer()`, `sendAllMimePartsToServer()`

2. **popup.js** (~864 lines)
   - UI logic for main message display action popup
   - Case search and selection
   - Folder tree navigation
   - Attachment processing with optional image editing
   - Key functions: `findFileNumberInRawMessage()`, `searchCases()`, `updateData()`

3. **popup_compose.js** (~900+ lines)
   - UI logic for compose window integration
   - Case selection from subject line (auto-detection of file numbers)
   - Template and document insertion
   - Manages compose menu interactions

4. **background_menu.js** (~470 lines)
   - Context menu handlers for message list
   - Bulk message processing (multiple selected messages)
   - Implements `popup_menu_bundle_save.html` logic

5. **browser_action.js** (~205 lines)
   - Calendar entry creation from toolbar
   - Opens `cal.html` for creating appointments/deadlines/follow-ups

6. **attachment-image-processor.js** (~400 lines)
   - Handles image attachment editing workflow
   - Integrates with `image-edit-overlay.js` for the cropping UI
   - Manages PDF generation from edited images using jsPDF

7. **image-edit-overlay.js** (~1400+ lines)
   - Image cropping interface (uses Cropper.js patterns)
   - Reordering, renaming, and PDF merging of images
   - Storage-based communication with background scripts

8. **Shared helpers** (loaded by the pages that need them, see `<script>` tags and `manifest.json`)
   - `case-suggestions.js` - `collectCaseSuggestions()`: shared case detection for inbox, compose popup and bulk save dialog (file number patterns in subject/text, full subject search, case parties by email address; all requests in parallel; a file number in the subject takes precedence over address-based suggestions)
   - `sender-case-lookup.js` - `findCasesByContactEmail()`: exact email match via `/v8/contacts/page?q=` (incl. emailHome/emailMisc), then `/v5/contacts/{id}/cases`
   - `case-archive.js` - archived case detection (status of the displayed search results only, via `/v1/cases/{id}`, loaded after the results are shown), "(archived)" badge, reactivation via `/v2/cases/{id}` + `PUT /v2/cases/update`
   - `attachment-filter.js` - excludes small images / file extensions when saving attachments separately (background and popup)
   - `template-recipients.js` - recipients of email templates (background): the server does not replace placeholders in to/cc/bcc, so `{{<PREFIX>_EMAIL}}` is resolved to all parties of the case whose party type has that placeholder (`/v1/cases/party/types`, `/v1/cases/{id}/parties`, `/v2/contacts/{id}`) and merged into the existing recipients

### UI Components

- **popup.html** - Main popup when viewing a message
- **popup_compose.html** - Compose window popup; opened by `composeAction.onClicked` in `background.js` as its own window (one per compose tab, compose tab ID passed as `?composeTabId=`, positioned at the right of the compose window, size stored as `composePopupWindowSize`)
- **popup_menu_bundle_save.html** - Bulk save dialog for multiple messages
- **cal.html** - Calendar entry creation dialog
- **options.html** - Extension settings page
- **image-edit-overlay.html** - Image editing overlay
- **updates.html** - Update/changelog display

### External Libraries

- **jspdf.umd.js** - PDF generation (bundled, ~940KB)
- See `VENDORS.md` for attribution

## j-Lawyer Server API

The extension communicates with a j-lawyer.org REST API:

### Base Endpoints (examples)
- `/j-lawyer-io/rest/v1/cases/list` - List all cases
- `/j-lawyer-io/rest/v1/cases/document/create` - Upload documents (PUT)
- `/j-lawyer-io/rest/v3/cases/{caseId}/folders` - Get case folder structure
- `/j-lawyer-io/rest/v5/cases/documents/{docId}/tags` - Set document tags (PUT)
- `/j-lawyer-io/rest/v6/templates/email/{templateName}/{caseId}` - Get email template with placeholders
- `/j-lawyer-io/rest/v7/configuration/optiongroups/document.tags` - Get available tags

### Authentication
All API calls use HTTP Basic Authentication:
```javascript
const loginBase64Encoded = btoa(unescape(encodeURIComponent(username + ':' + password)));
headers.append('Authorization', 'Basic ' + loginBase64Encoded);
```

Credentials are stored **unencrypted** in `browser.storage.local`.

## Data Storage

Uses `browser.storage.local` for caching:
- `cases` - Legacy case cache, no longer synchronized (cases are searched live via the API)
- `casesList` - Raw case list from server
- `documentTags` - Available document tags
- `emailTemplates` - Email template metadata
- `users` - Available users
- `calendars`, `followUpCalendars`, `respiteCalendars`, `eventCalendars` - Calendar data
- `lastUpdate` - Date of last data sync (YYYY-MM-DD format)
- `selectedTags` - Temporarily stores selected tags during operations
- `imageEditEnabled` - Boolean for image editing toggle
- `moveToTrash` - Boolean to move messages to trash after saving
- `activityLog` - Array of activity log entries
- `excludeSmallImages`, `excludeSmallImagesMaxKb`, `excludedExtensions` - Attachment exclusion settings
- `closeComposePopupAfterSaveClick` - Close the compose popup after "Save after sending"
- `popupWindowSize`, `composePopupWindowSize`, `bundleSaveWindowSize` - Remembered window sizes
- `browser.storage.session`: `composeCase:<tabId>` stores case, documents, folder, tags and filename per compose tab; `sending:<tabId>` holds the verified destination between `onBeforeSend` and `onAfterSend`.
- `composeMenuIdsCreated` - IDs of the compose menu entries (to remove them after the background script was suspended)

## Key Workflows

### 1. Saving Email to Case
- User opens message → popup.js loads
- Extension searches raw message for file numbers (automatic case detection)
- User can search for different case manually
- Select folder in tree, add tags (optional)
- Click "Speichern" → `sendEmailToServer()` in background.js
- Email saved as `.eml`, tagged with "veraktet"
- Optionally moved to trash

### 2. Saving Attachments with Image Editing
- User enables "Bildanhänge vor Speichern bearbeiten" toggle
- Clicks "Nur Anhänge"
- Image attachments open in overlay (`image-edit-overlay.html`)
- User crops, reorders, renames images
- Option to merge as single PDF
- Non-image attachments saved without editing
- All files uploaded to selected case/folder

### 3. Compose Window Integration
- User composes email → clicks compose action → popup_compose.html opens as own window
- Case detection via `collectCaseSuggestions()` (subject, quoted body, To/CC addresses); re-runs every 2 s when To/CC or subject changed and stayed stable, unless the user picked a case manually
- Auto-selection only for a unique match (exactly one suggestion ≥ 85 %); if a re-run finds none, the automatic assignment is cleared (`clearSaveToCaseAfterSend`). Case selection goes through `applySelectedCase()` (resets the folder, reports success only after the background confirmed)
- A reopened popup first takes over the assignment the background holds for its compose tab (`getComposeCaseState`: case, folder, tags, `chosenManually`), so display and save after sending stay in step
- Templates/documents in the compose_action context menu use the case of the tab the menu was opened in (`getComposeCaseContext`, menu rebuilt in `menus.onShown`). Template recipients are reviewed in `compose-review.html`.
- Parties list: To/CC/BCC toggle buttons (moving keeps the address actually entered, the subject is not changed), highlight of the current field (matched against all contact addresses), "reset recipients"
- Context menu provides:
  - Insert email template (with placeholder substitution; recipients from the template, e.g. `{{MANDANT_EMAIL}}` → all clients, are added to To/CC/BCC)
  - Attach document from case (hierarchical folder menu)
- After sending, email optionally saved to case

### 4. Bulk Message Processing
- Select multiple messages in list
- Right-click → "Nachrichten an j-Lawyer senden..."
- Save mode per button (`saveMode`: full, messageOnly, attachmentsOnly, both), handled sequentially in `saveSelectedMessagesToCase()` (background_menu.js); results are collected per message and reported once at the end (upload functions called with `{ notify: false }`)
- Case suggestion: the dialog asks the background for the selected messages (`getBundleSaveMessages`) and pre-selects a case if every message (max. 10) has exactly one match ≥ 85 % and all point to the same case (subject + sender via `collectCaseSuggestions()`)
- Select case, folder, tags once
- All selected messages processed sequentially

## Important Implementation Details

### MIME Part Handling
- `sendAttachmentsToServer()` processes regular attachments via `browser.messages.listAttachments()`
- `sendAllMimePartsToServer()` recursively processes MIME structure to catch inline/embedded attachments
- Includes fallback extraction from raw RFC2822 message when WebExtension API fails
- Skips main email body text (text/plain, text/html without filename)

### Menu Management
- Context menus dynamically created from templates/documents
- `composeMenuIds` Set tracks compose-related menus for cleanup
- Menus refresh when case selection changes
- File type emojis for visual identification: 📄 (PDF), 📝 (ODT), 🖼️ (images), etc.

### Folder Tree Building
- `buildFolderTree()` converts flat server response to hierarchical structure
- Empty folders hidden from menus (recursive check via `folderHasDocsOrNonEmptyChildren()`)
- Alphabetically sorted with folders before files

### File Naming & Deduplication
- Format: `YYYY-MM-DD_HH-MM_originalname.ext`
- Invalid characters (`/\:*?"<>|@`) replaced with `_`
- Duplicate handling: appends `_1`, `_2`, etc. before extension
- Checks against both server files and already-processed files in current session

### Error Handling
- Keine Exceptions ignorieren (per user's global .claude/CLAUDE.md)
- User feedback via `browser.runtime.sendMessage()` with `type: "error"` or `type: "success"`
- Errors logged to `activityLog` via `logActivity()`

## Testing Notes

- Test with j-lawyer.org server v2.6+ for full functionality
- Calendar features require server ≥ v2.6
- Test file upload with special characters in filenames
- Test MIME extraction with various email clients (inline images, embedded attachments)
- Verify folder tree rendering with deeply nested structures
- Test bulk operations with 10+ selected messages

## Known Quirks

- Attachment content extraction has multiple fallback methods due to Thunderbird API limitations
- `removeAttachmentsFromRFC2822()` is a manual RFC2822 parser (API method commented out as unavailable)
- Menu items must be created with `createComposeMenuItem()` wrapper to handle duplicate ID errors gracefully
- Storage-based communication used for image overlay instead of direct messaging (WebExtension context limitations)
- Daily data sync runs automatically on first popup open each day
