// SPDX-License-Identifier: AGPL-3.0-or-later
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const vm = require("node:vm");

const root = path.join(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");
const manifest = JSON.parse(read("manifest.json"));
const login = { serverAddress: "https://example.invalid", username: "test", password: "pÄss" };
const create = "/v1/cases/document/create";
const noop = async () => {};
const flush = () => new Promise((resolve) => setImmediate(resolve));

function run(ctx, file) {
  vm.runInContext(read(file), ctx, { filename: pathToFileURL(path.join(root, file)).href });
}

function storage(initial = {}) {
  const values = structuredClone(initial);
  return {
    async get(keys = null) {
      if (keys === null) return structuredClone(values);
      const withDefaults = typeof keys === "object" && !Array.isArray(keys);
      const names = withDefaults ? Object.keys(keys) : [keys].flat();
      return structuredClone({
        ...(withDefaults ? keys : {}),
        ...Object.fromEntries(names.filter((k) => Object.hasOwn(values, k)).map((k) => [k, values[k]])),
      });
    },
    async set(entries) { Object.assign(values, structuredClone(entries)); },
    async remove(keys) { for (const key of [keys].flat()) delete values[key]; },
  };
}

function event() {
  const listeners = new Set();
  return {
    addListener: (fn) => listeners.add(fn),
    removeListener: (fn) => listeners.delete(fn),
    fire: (...args) => Promise.all(Array.from(listeners, (fn) => fn(...args))),
  };
}

function i18n(locale) {
  const messages = JSON.parse(read(`_locales/${locale}/messages.json`));
  return {
    getUILanguage: () => locale,
    getMessage(key, args = []) {
      const entry = messages[key];
      if (!entry) return "";
      return entry.message.replace(/\$(\w+)\$/g, (_, name) => {
        const index = entry.placeholders[name.toLowerCase()].content.slice(1);
        return [args].flat()[index - 1] ?? "";
      });
    },
  };
}

// Routes are method + path relative to the REST root. Unexpected requests must
// fail the test even when the extension catches the error and falls back.
function server(t, routes) {
  const calls = [], unexpected = [];
  t.after(() => assert.deepEqual(unexpected, [], "Unexpected HTTP requests"));
  async function fetch(url, { method = "GET", headers, body } = {}) {
    const base = `${login.serverAddress}/j-lawyer-io/rest`;
    const endpoint = url.startsWith(base + "/") ? url.slice(base.length) : url;
    const key = `${method} ${endpoint}`;
    if (!Object.hasOwn(routes, key)) {
      unexpected.push(key);
      throw new Error(`Unexpected request: ${key}`);
    }
    const request = { url, endpoint, method, headers, body: body && JSON.parse(body) };
    calls.push(request);
    const route = routes[key];
    const result = typeof route === "function" ? await route(request) : route;
    return result instanceof Response ? result : Response.json(result);
  }
  return { calls, routes, fetch };
}

// Chromium/Gecko FileReader API used by the extension's real messageToBase64.
class FileReader {
  readAsDataURL(file) {
    file.arrayBuffer().then((bytes) => {
      const result = `data:${file.type};base64,${Buffer.from(bytes).toString("base64")}`;
      this.onload({ target: { result } });
    }, (error) => this.onerror(error));
  }
}

function environment(t, {
  local = {}, session = storage(), routes = {}, locale = "de",
  messages = [{ id: 1, subject: "", author: "", date: new Date("2026-01-02T09:30:00Z") }],
  tags = [], draft = { subject: "Draft", to: ["old@example.org"] },
} = {}) {
  const http = server(t, routes);
  const windows = [], edits = [], sent = [], deleted = [], updates = [], errors = [], warnings = [];
  const browser = {
    i18n: i18n(locale),
    storage: {
      local: storage({ ...login, lastUpdate: new Date().toISOString().slice(0, 10), ...local }),
      session, onChanged: event(),
    },
    permissions: { contains: async () => true, request: async () => true },
    runtime: {
      onMessage: event(), onInstalled: event(), onStartup: event(),
      getURL: (file) => `moz-extension://test/${file}`,
      sendMessage: async (message) => { sent.push(structuredClone(message)); },
    },
    menus: { onClicked: event(), onShown: event(), create: noop, refresh: noop, remove: noop },
    messageDisplayAction: { onClicked: event() },
    messageDisplay: { onMessageDisplayed: event(), getDisplayedMessage: async () => messages[0] },
    browserAction: { onClicked: event() },
    composeAction: { onClicked: event() },
    windows: { onRemoved: event(), create: async (w) => ({ id: windows.push(w) }) },
    tabs: { onRemoved: event(), query: async () => [{ id: 1 }] },
    mailTabs: { query: async () => [{ id: 1 }], onSelectedMessagesChanged: event() },
    compose: {
      onBeforeSend: event(), onAfterSend: event(),
      getComposeDetails: async () => structuredClone(draft),
      async setComposeDetails(id, details) {
        edits.push([id, structuredClone(details)]);
        Object.assign(draft, structuredClone(details));
      },
    },
    messages: {
      get: async (id) => structuredClone(messages.find((m) => m.id === id)),
      getRaw: async (id) => `message-${id}`,
      getFull: async () => ({ parts: [] }),
      listAttachments: async () => [],
      update: async (id, data) => { updates.push([id, structuredClone(data)]); },
      delete: async (ids) => { deleted.push(...ids); },
      tags: {
        list: async () => structuredClone(tags),
        create: async (key, tag, color) => { tags.push({ key, tag, color }); },
      },
    },
  };
  const globals = {
    browser, messenger: browser, fetch: http.fetch, Headers, TextDecoder, TextEncoder,
    console: {
      ...console, log() {}, debug() {},
      warn: (...args) => warnings.push(args), error: (...args) => errors.push(args),
    },
  };
  return { ...http, globals, browser, messages, windows, edits, sent, deleted, updates, errors, warnings, tags };
}

function scripts(t, files, options) {
  const env = environment(t, options);
  const ctx = vm.createContext({
    ...env.globals, FileReader, File, Blob, atob, btoa, crypto, URL, URLSearchParams,
  });
  ctx.window = ctx;
  for (const file of files) run(ctx, file);
  return { ...env, ctx };
}

const background = (t, options) => scripts(t, manifest.background.scripts, options);

module.exports = { read, run, manifest, login, create, flush, storage, environment, scripts, background };
