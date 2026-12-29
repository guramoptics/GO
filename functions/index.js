const admin = require("firebase-admin");
const { onDocumentWritten } = require("firebase-functions/v2/firestore");
const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { defineSecret } = require("firebase-functions/params");

if (!admin.apps.length) admin.initializeApp();
const db = admin.firestore();

const WHATSAPP_TOKEN = defineSecret("WHATSAPP_CLOUD_API_TOKEN");
const WHATSAPP_PHONE_NUMBER_ID = defineSecret("WHATSAPP_PHONE_NUMBER_ID");
const CLAIM_LEASE_MS = 5 * 60 * 1000;

async function sendTemplateMessage({ phone, templateName, languageCode, parameters, token, phoneNumberId }) {
  const url = `https://graph.facebook.com/v21.0/${phoneNumberId}/messages`;
  const body = {
    messaging_product: "whatsapp",
    to: phone,
    type: "template",
    template: {
      name: templateName,
      language: { code: languageCode || "en" },
      components: [{
        type: "body",
        parameters: parameters.map((text) => ({ type: "text", text: String(text ?? "") })),
      }],
    },
  };

  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data?.error?.message || `WhatsApp API HTTP ${res.status}`);
  }
  return data?.messages?.[0]?.id || "confirmed";
}

async function requireSuperAdmin(request) {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Sign-in is required.");
  }
  if (request.auth.token.superAdmin === true) return;

  const userSnap = await db.doc(`users/${request.auth.uid}`).get();
  const user = userSnap.exists ? userSnap.data() : null;
  if (!user || user.role !== "super_admin" || user.active === false) {
    throw new HttpsError("permission-denied", "Super Admin access is required.");
  }
}

async function claimDeliveries(notifRef, allowedStatuses) {
  return db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(notifRef);
    if (!snapshot.exists) {
      throw new HttpsError("not-found", "WhatsApp notification was not found.");
    }

    const notification = snapshot.data();
    if (notification.completed === true) {
      throw new HttpsError("failed-precondition", "This notification is already complete.");
    }

    const now = Date.now();
    const leaseUntil = notification.processingUntil?.toMillis?.() || 0;
    if (leaseUntil > now) {
      throw new HttpsError("failed-precondition", "This notification is already being processed.");
    }

    const deliveries = { ...(notification.deliveries || {}) };
    for (const [key, delivery] of Object.entries(deliveries)) {
      if (delivery.status === "sending") {
        deliveries[key] = {
          ...delivery,
          status: "failed",
          error: "Previous delivery attempt expired before completion.",
          failedAt: new Date(now).toISOString(),
        };
      }
    }
    const eligible = Object.entries(deliveries)
      .filter(([, delivery]) => allowedStatuses.includes(delivery.status));
    if (eligible.length === 0) {
      throw new HttpsError("failed-precondition", "There are no eligible recipients to send.");
    }

    const claimed = {};
    for (const [key, delivery] of eligible) {
      claimed[key] = {
        ...delivery,
        status: "sending",
        attempts: (Number(delivery.attempts) || 0) + 1,
        lastAttemptAt: new Date(now).toISOString(),
      };
    }
    transaction.update(notifRef, {
      ...Object.fromEntries(
        Object.entries(claimed).map(([key, delivery]) => [`deliveries.${key}`, delivery])
      ),
      processingUntil: admin.firestore.Timestamp.fromMillis(now + CLAIM_LEASE_MS),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });

    return Object.entries(claimed);
  });
}

async function deliverClaimedRecipients(notifRef, claimed, { templateName, languageCode, parameters }) {
  const token = WHATSAPP_TOKEN.value();
  const phoneNumberId = WHATSAPP_PHONE_NUMBER_ID.value();

  for (const [key, delivery] of claimed) {
    let updatedDelivery;
    try {
      const waMessageId = await sendTemplateMessage({
        phone: delivery.phone,
        templateName,
        languageCode,
        parameters,
        token,
        phoneNumberId,
      });
      updatedDelivery = {
        ...delivery,
        status: "sent",
        waMessageId,
        sentAt: new Date().toISOString(),
      };
      delete updatedDelivery.error;
      delete updatedDelivery.failedAt;
    } catch (err) {
      updatedDelivery = {
        ...delivery,
        status: "failed",
        error: err instanceof Error ? err.message : String(err),
        failedAt: new Date().toISOString(),
      };
    }
    await notifRef.update({
      [`deliveries.${key}`]: updatedDelivery,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
  }

  const snapshot = await notifRef.get();
  const deliveries = snapshot.data()?.deliveries || {};
  const completed = Object.keys(deliveries).length > 0 &&
    Object.values(deliveries).every((delivery) => delivery.status === "sent");
  await notifRef.update({
    completed,
    processingUntil: admin.firestore.FieldValue.delete(),
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  });
  return completed;
}

exports.onAttendanceSavedNotifyWhatsApp = onDocumentWritten(
  {
    document: "attendance/{recordId}",
    secrets: [WHATSAPP_TOKEN, WHATSAPP_PHONE_NUMBER_ID],
    timeoutSeconds: 300,
  },
  async (event) => {
    const after = event.data?.after?.data();
    const before = event.data?.before?.data();
    if (!after) return;

    const loggedInNow = Boolean(after.loginAt) && !before?.loginAt;
    const loggedOutNow = Boolean(after.logoutAt) && !before?.logoutAt;
    if (!loggedInNow && !loggedOutNow) return;

    const action = loggedOutNow ? "logout" : "login";
    const recordId = event.params.recordId;
    const eventId = `att_${action}_${recordId}`;
    const notifRef = db.collection("whatsapp_notifications").doc(eventId);
    const configSnap = await db.doc("config/whatsapp_attendance").get();
    const cfg = configSnap.exists ? configSnap.data() : {};

    if ((action === "login" && cfg.loginEnabled === false) ||
        (action === "logout" && cfg.logoutEnabled === false)) {
      return;
    }

    const recipients = [
      { key: "superAdmin", label: "Super Admin", phone: cfg.superAdminPhone },
      { key: "admin", label: "Administrator", phone: cfg.coAdminPhone },
    ].filter((recipient) => typeof recipient.phone === "string" && recipient.phone.trim())
      .map((recipient) => ({ ...recipient, phone: recipient.phone.trim() }));

    if (recipients.length === 0) {
      await notifRef.set({
        eventId,
        action,
        recordId,
        completed: false,
        error: "No verified recipient phone numbers configured.",
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      }, { merge: true });
      return;
    }

    const templateName = action === "login"
      ? (cfg.loginTemplate || "guram_optics_employee_login_alert")
      : (cfg.logoutTemplate || "guram_optics_employee_logout_alert");
    const parameters = action === "login"
      ? [
          after.employeeName,
          after.employeeId,
          after.designation || "Employee",
          after.workplaceName,
          after.date,
          after.loginTime,
        ]
      : [
          after.employeeName,
          after.employeeId,
          after.designation || "Employee",
          after.workplaceName,
          after.loginTime,
          after.logoutTime,
          after.durationText || "Calculated",
        ];

    await db.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(notifRef);
      if (snapshot.exists) return;
      transaction.create(notifRef, {
        eventId,
        action,
        recordId,
        employeeId: after.employeeId || null,
        employeeName: after.employeeName || "",
        designation: after.designation || "Employee",
        workplaceName: after.workplaceName || "",
        date: after.date || "",
        loginTime: after.loginTime || "",
        logoutTime: after.logoutTime || "",
        durationText: after.durationText || "",
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
        completed: false,
        deliveries: Object.fromEntries(recipients.map((recipient) => [
          recipient.key,
          { label: recipient.label, phone: recipient.phone, status: "pending", attempts: 0 },
        ])),
      });
    });

    let claimed;
    try {
      claimed = await claimDeliveries(notifRef, ["pending"]);
    } catch (err) {
      if (err instanceof HttpsError && err.code === "failed-precondition") return;
      throw err;
    }
    if (claimed.length === 0) return;
    await deliverClaimedRecipients(notifRef, claimed, {
      templateName,
      languageCode: cfg.languageCode || "en",
      parameters,
    });
  },
);

exports.retryFailedWhatsAppNotification = onCall(
  {
    secrets: [WHATSAPP_TOKEN, WHATSAPP_PHONE_NUMBER_ID],
    timeoutSeconds: 300,
  },
  async (request) => {
    await requireSuperAdmin(request);
    const eventId = request.data?.eventId;
    if (typeof eventId !== "string" || !/^att_(login|logout)_[^/]{1,200}$/.test(eventId)) {
      throw new HttpsError("invalid-argument", "A valid notification eventId is required.");
    }

    const notifRef = db.collection("whatsapp_notifications").doc(eventId);
    const snapshot = await notifRef.get();
    if (!snapshot.exists) {
      throw new HttpsError("not-found", "WhatsApp notification was not found.");
    }
    const notification = snapshot.data();
    if (notification.action !== "login" && notification.action !== "logout") {
      throw new HttpsError("failed-precondition", "Notification action is invalid.");
    }

    const configSnap = await db.doc("config/whatsapp_attendance").get();
    const cfg = configSnap.exists ? configSnap.data() : {};
    const action = notification.action;
    const templateName = action === "login"
      ? (cfg.loginTemplate || "guram_optics_employee_login_alert")
      : (cfg.logoutTemplate || "guram_optics_employee_logout_alert");
    const parameters = action === "login"
      ? [
          notification.employeeName,
          notification.employeeId,
          notification.designation || "Employee",
          notification.workplaceName,
          notification.date,
          notification.loginTime,
        ]
      : [
          notification.employeeName,
          notification.employeeId,
          notification.designation || "Employee",
          notification.workplaceName,
          notification.loginTime,
          notification.logoutTime,
          notification.durationText || "Calculated",
        ];

    const claimed = await claimDeliveries(notifRef, ["failed"]);
    const completed = await deliverClaimedRecipients(notifRef, claimed, {
      templateName,
      languageCode: cfg.languageCode || "en",
      parameters,
    });
    return {
      eventId,
      retriedRecipientKeys: claimed.map(([key]) => key),
      completed,
    };
  },
);
