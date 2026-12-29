const assert = require("node:assert/strict");
const Module = require("node:module");
const test = require("node:test");

const documents = new Map();
const sentPhones = [];
const deleted = Symbol("delete");
const originalLoad = Module._load;
const originalFetch = global.fetch;

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function applyUpdate(target, updates) {
  for (const [path, value] of Object.entries(updates)) {
    const parts = path.split(".");
    let cursor = target;
    for (const part of parts.slice(0, -1)) cursor = cursor[part] ||= {};
    if (value === deleted) delete cursor[parts.at(-1)];
    else cursor[parts.at(-1)] = value;
  }
}

function documentRef(path) {
  return {
    path,
    async get() {
      const value = documents.get(path);
      return {
        exists: value !== undefined,
        data: () => value === undefined ? undefined : clone(value),
      };
    },
    async update(updates) {
      applyUpdate(documents.get(path), updates);
    },
    async set(value, options) {
      const current = documents.get(path);
      documents.set(path, options?.merge && current
        ? { ...current, ...clone(value) }
        : clone(value));
    },
  };
}

const db = {
  doc: documentRef,
  collection(name) {
    return { doc: (id) => documentRef(`${name}/${id}`) };
  },
  runTransaction(work) {
    return work({
      get: (ref) => ref.get(),
      update: (ref, value) => ref.update(value),
      async create(ref, value) {
        if (documents.has(ref.path)) throw new Error("Document already exists");
        documents.set(ref.path, clone(value));
      },
    });
  },
};

class MockHttpsError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const mockAdmin = { apps: [], initializeApp() {}, firestore: () => db };
mockAdmin.firestore.Timestamp = { fromMillis: (millis) => ({ millis }) };
mockAdmin.firestore.FieldValue = {
  serverTimestamp: () => new Date().toISOString(),
  delete: () => deleted,
};

const mockSecrets = {
  WHATSAPP_CLOUD_API_TOKEN: { value: () => "test-token" },
  WHATSAPP_PHONE_NUMBER_ID: { value: () => "test-number-id" },
};

Module._load = function loadWithFirebaseMocks(request, parent, isMain) {
  if (request === "firebase-admin") return mockAdmin;
  if (request === "firebase-functions/v2/firestore") {
    return { onDocumentWritten: (_options, handler) => handler };
  }
  if (request === "firebase-functions/v2/https") {
    return { onCall: (_options, handler) => handler, HttpsError: MockHttpsError };
  }
  if (request === "firebase-functions/params") {
    return { defineSecret: (name) => mockSecrets[name] };
  }
  return originalLoad.call(this, request, parent, isMain);
};

const { retryFailedWhatsAppNotification } = require("../index");
Module._load = originalLoad;

test.after(() => {
  global.fetch = originalFetch;
});

test("retry sends only failed recipients and requires Super Admin", async () => {
  documents.clear();
  sentPhones.length = 0;
  global.fetch = async (_url, init) => {
    sentPhones.push(JSON.parse(init.body).to);
    return { ok: true, json: async () => ({ messages: [{ id: "wamid-test" }] }) };
  };

  documents.set("users/admin-uid", { role: "super_admin", active: true });
  documents.set("config/whatsapp_attendance", { loginTemplate: "approved_login" });
  const eventId = "att_login_ATT-1";
  const notificationPath = `whatsapp_notifications/${eventId}`;
  documents.set(notificationPath, {
    eventId,
    action: "login",
    employeeName: "Test Employee",
    employeeId: "E1",
    designation: "Employee",
    workplaceName: "Shop",
    date: "2026-12-29",
    loginTime: "9:00 AM",
    deliveries: {
      superAdmin: {
        phone: "919999000001",
        status: "sent",
        attempts: 1,
        waMessageId: "previous",
      },
      admin: {
        phone: "919999000002",
        status: "failed",
        attempts: 1,
        error: "temporary failure",
      },
    },
  });

  const result = await retryFailedWhatsAppNotification({
    auth: { uid: "admin-uid", token: {} },
    data: { eventId },
  });
  const saved = documents.get(notificationPath);
  assert.deepEqual(sentPhones, ["919999000002"]);
  assert.equal(saved.deliveries.admin.attempts, 2);
  assert.equal(saved.deliveries.admin.status, "sent");
  assert.equal(saved.deliveries.superAdmin.attempts, 1);
  assert.equal(saved.deliveries.superAdmin.waMessageId, "previous");
  assert.equal(result.completed, true);
  assert.deepEqual(result.retriedRecipientKeys, ["admin"]);

  await assert.rejects(
    retryFailedWhatsAppNotification({
      auth: { uid: "employee-uid", token: {} },
      data: { eventId },
    }),
    (error) => error.code === "permission-denied",
  );
});
