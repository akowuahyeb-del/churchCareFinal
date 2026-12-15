// functions/orgLifecycle.js
//
// Organization deactivation and reinstatement.
// Background processing, retry safety, entity status preservation,
// and scheduled recovery.

const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { onDocumentUpdated } = require("firebase-functions/v2/firestore");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const { getFirestore } = require("firebase-admin/firestore");
const { randomUUID } = require("crypto");

const db = getFirestore();

const PROCESSING_TIMEOUT_MS = 15 * 60 * 1000;
const RECOVERY_DELAY_MS = 15 * 60 * 1000;
const MAX_RECOVERY_ATTEMPTS = 5;

// --------------------------------------------------
// Helpers
// --------------------------------------------------

function nowISO() {
  return new Date().toISOString();
}

function isProcessing(status) {
  return status === "deactivating" || status === "reinstating";
}

function parseTime(value) {
  if (!value) return 0;

  if (typeof value.toMillis === "function") {
    return value.toMillis();
  }

  const parsed = new Date(value).getTime();
  return Number.isFinite(parsed) ? parsed : 0;
}

// --------------------------------------------------
// Authorization
// --------------------------------------------------

async function requireSuperAdmin(request) {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Sign in required");
  }

  if (request.auth.token?.role === "super_admin") {
    return;
  }

  const userSnap = await db
    .collection("users")
    .doc(request.auth.uid)
    .get();

  if (userSnap.exists && userSnap.data().role === "super_admin") {
    return;
  }

  throw new HttpsError(
    "permission-denied",
    "Superadmin access required"
  );
}

// --------------------------------------------------
// Notifications and activity
// --------------------------------------------------

async function recordActivity(data) {
  await db.collection("platformActivity").add({
    ...data,
    createdAt: nowISO(),
  });
}

async function notifyOrganization(org, organizationId, data) {
  if (!org.submittedByUid) return;

  await db
    .collection("users")
    .doc(org.submittedByUid)
    .collection("notifications")
    .add({
      ...data,
      organizationId,
      read: false,
      createdAt: nowISO(),
    });
}

async function safelyNotify(org, organizationId, data) {
  try {
    await notifyOrganization(org, organizationId, data);
  } catch (error) {
    console.error(
      `Notification failed for ${organizationId}:`,
      error
    );
  }
}

async function safelyRecordActivity(data) {
  try {
    await recordActivity(data);
  } catch (error) {
    console.error("Platform activity logging failed:", error);
  }
}

// --------------------------------------------------
// Entity processing
// --------------------------------------------------

async function processOrganizationEntities(
  organizationId,
  action,
  operationId
) {
  const entitiesRef = db
    .collection("organizations")
    .doc(organizationId)
    .collection("entities");

  const writer = db.bulkWriter();
  const writePromises = [];

  let processed = 0;
  let failedWrites = 0;

  writer.onWriteError((error) => {
    if (error.failedAttempts < 3) {
      return true;
    }

    failedWrites++;

    console.error(
      "Lifecycle entity write failed:",
      error.documentRef.path,
      error
    );

    return false;
  });

  try {
    const entitiesSnap = await entitiesRef.get();

    for (const entityDoc of entitiesSnap.docs) {
      const entity = entityDoc.data();

      if (action === "deactivate") {
        if (
          entity.lifecycleDeactivationOperationId === operationId &&
          entity.status === "inactive"
        ) {
          continue;
        }

        const originalStatus =
          entity.statusBeforeDeactivation ??
          entity.status ??
          "active";

        writePromises.push(
          writer.update(entityDoc.ref, {
            statusBeforeDeactivation: originalStatus,
            status: "inactive",
            deactivatedAt: nowISO(),
            lifecycleDeactivationOperationId: operationId,
            lifecycleReinstatementOperationId: null,
          })
        );

      } else if (action === "reinstate") {
        if (
          entity.lifecycleReinstatementOperationId === operationId
        ) {
          continue;
        }

        const originalStatus =
          entity.statusBeforeDeactivation ?? "active";

        writePromises.push(
          writer.update(entityDoc.ref, {
            status: originalStatus,
            statusBeforeDeactivation: null,
            deactivatedAt: null,
            reinstatedAt: nowISO(),
            lifecycleReinstatementOperationId: operationId,
          })
        );

      } else {
        throw new Error(
          `Unsupported lifecycle action: ${action}`
        );
      }

      processed++;
    }

    await writer.close();

    const results = await Promise.allSettled(writePromises);

    const rejectedWrites = results.filter(
      (result) => result.status === "rejected"
    );

    if (failedWrites > 0 || rejectedWrites.length > 0) {
      throw new Error(
        `Entity processing failed: ${Math.max(
          failedWrites,
          rejectedWrites.length
        )} writes`
      );
    }

    return { processed };

  } finally {
    await writer.close();
  }
}

// --------------------------------------------------
// Worker locking
// --------------------------------------------------

async function acquireLifecycleLock(orgRef) {
  const token = randomUUID();

  return db.runTransaction(async (transaction) => {
    const snap = await transaction.get(orgRef);

    if (!snap.exists) return null;

    const org = snap.data();

    if (!isProcessing(org.status)) {
      return null;
    }

    const previousLock = parseTime(org.lifecycleLockAt);

    if (
      org.lifecycleLockToken &&
      Date.now() - previousLock < PROCESSING_TIMEOUT_MS
    ) {
      return null;
    }

    const operationId =
      org.lifecycleOperationId || randomUUID();

    transaction.update(orgRef, {
      lifecycleOperationId: operationId,
      lifecycleLockToken: token,
      lifecycleLockAt: nowISO(),
    });

    return {
      token,
      operationId,
      status: org.status,
      organization: org,
    };
  });
}

// --------------------------------------------------
// Lifecycle execution
// --------------------------------------------------

async function executeLifecycle(organizationId) {
  const orgRef = db
    .collection("organizations")
    .doc(organizationId);

  const lock = await acquireLifecycleLock(orgRef);

  if (!lock) return;

  const action =
    lock.status === "deactivating"
      ? "deactivate"
      : "reinstate";

  const org = lock.organization;

  let result;

  try {
    result = await processOrganizationEntities(
      organizationId,
      action,
      lock.operationId
    );

    const finalStatus =
      action === "deactivate" ? "inactive" : "active";

    const completedAt = nowISO();

    const finalized = await db.runTransaction(
      async (transaction) => {
        const snap = await transaction.get(orgRef);

        if (!snap.exists) return false;

        const current = snap.data();

        if (
          current.lifecycleLockToken !== lock.token ||
          current.lifecycleOperationId !== lock.operationId ||
          current.status !== lock.status
        ) {
          return false;
        }

        const updates = {
          status: finalStatus,
          lifecycleProcessedAt: completedAt,
          lifecycleProcessedEntities: result.processed,
          lifecycleError: null,
          lifecycleLockToken: null,
          lifecycleLockAt: null,
          lifecycleFailedAt: null,
          lifecycleRecoveryAttempts: 0,
        };

        if (action === "reinstate") {
          updates.reinstatedAt = completedAt;
          updates.deactivationReason = null;
          updates.statusBeforeDeactivation = null;
          updates.deactivatedAt = null;
        }

        transaction.update(orgRef, updates);

        return true;
      }
    );

    if (!finalized) {
      console.warn(
        `Lifecycle finalization skipped for ${organizationId}`
      );
      return;
    }

  } catch (error) {
    console.error(
      `Lifecycle processing failed for ${organizationId}:`,
      error
    );

    await db.runTransaction(async (transaction) => {
      const snap = await transaction.get(orgRef);

      if (!snap.exists) return;

      const current = snap.data();

      if (
        current.lifecycleLockToken !== lock.token ||
        current.lifecycleOperationId !== lock.operationId
      ) {
        return;
      }

      transaction.update(orgRef, {
        lifecycleError: error.message,
        lifecycleFailedAt: nowISO(),
        lifecycleLockToken: null,
        lifecycleLockAt: null,
        lifecycleRecoveryAttempts:
          (current.lifecycleRecoveryAttempts || 0) + 1,
      });
    });

    throw error;
  }

  // Notifications must not invalidate completed processing.

  await safelyNotify(org, organizationId, {
    type:
      action === "deactivate"
        ? "church_deactivated"
        : "church_reinstated",
    title:
      action === "deactivate"
        ? "Church Account Deactivated"
        : "Church Account Reinstated",
    message:
      action === "deactivate"
        ? `${org.name} has been deactivated.`
        : `${org.name} has been reinstated and is active again.`,
  });

  await safelyRecordActivity({
    type:
      action === "deactivate"
        ? "org_deactivated"
        : "org_reinstated",
    orgId: organizationId,
    orgName: org.name,
    message:
      action === "deactivate"
        ? `${org.name} deactivation completed`
        : `${org.name} reinstatement completed`,
  });

  console.log(
    `Organization ${organizationId}: ${action} completed`,
    result
  );
}

// --------------------------------------------------
// Firestore worker
// --------------------------------------------------

exports.organizationLifecycleWorker = onDocumentUpdated(
  "organizations/{organizationId}",
  async (event) => {
    const before = event.data?.before?.data();
    const after = event.data?.after?.data();

    if (!before || !after) return;

    if (before.status === after.status) return;

    if (!isProcessing(after.status)) return;

    await executeLifecycle(event.params.organizationId);
  }
);

// --------------------------------------------------
// Scheduled recovery
// --------------------------------------------------

exports.organizationLifecycleRecovery = onSchedule(
  "every 15 minutes",
  async () => {
    for (const status of ["deactivating", "reinstating"]) {
      const snap = await db
        .collection("organizations")
        .where("status", "==", status)
        .get();

      for (const doc of snap.docs) {
        const org = doc.data();

        const attempts = org.lifecycleRecoveryAttempts || 0;

        if (attempts >= MAX_RECOVERY_ATTEMPTS) {
          console.error(
            `Lifecycle recovery limit reached: ${doc.id}`
          );
          continue;
        }

        const referenceTime =
          parseTime(org.lifecycleFailedAt) ||
          parseTime(org.lifecycleRequestedAt);

        if (
          Date.now() - referenceTime < RECOVERY_DELAY_MS
        ) {
          continue;
        }

        try {
          await executeLifecycle(doc.id);
        } catch (error) {
          console.error(
            `Recovery failed for ${doc.id}:`,
            error
          );
        }
      }
    }
  }
);

// --------------------------------------------------
// Deactivate organization
// --------------------------------------------------

exports.deactivateOrganization = onCall(async (request) => {
  await requireSuperAdmin(request);

  const { organizationId, reason } = request.data || {};

  if (
    typeof organizationId !== "string" ||
    !organizationId.trim()
  ) {
    throw new HttpsError(
      "invalid-argument",
      "Missing organizationId"
    );
  }

  if (
    typeof reason !== "string" ||
    !reason.trim()
  ) {
    throw new HttpsError(
      "invalid-argument",
      "A reason is required"
    );
  }

  const orgRef = db
    .collection("organizations")
    .doc(organizationId);

  const now = nowISO();
  const operationId = randomUUID();

  let org;

  await db.runTransaction(async (transaction) => {
    const snap = await transaction.get(orgRef);

    if (!snap.exists) {
      throw new HttpsError(
        "not-found",
        "Organization not found"
      );
    }

    org = snap.data();

    if (org.status !== "active") {
      throw new HttpsError(
        "failed-precondition",
        "Organization is not active"
      );
    }

    transaction.update(orgRef, {
      status: "deactivating",
      deactivatedAt: now,
      deactivationReason: reason.trim(),
      statusBeforeDeactivation: "active",
      lifecycleOperationId: operationId,
      lifecycleRequestedAt: now,
      lifecycleError: null,
      lifecycleFailedAt: null,
      lifecycleRecoveryAttempts: 0,
      lifecycleLockToken: null,
      lifecycleLockAt: null,
    });
  });

  await safelyNotify(org, organizationId, {
    type: "church_deactivation_started",
    title: "Church Deactivation Started",
    message:
      `${org.name} is being deactivated. Reason: ${reason.trim()}`,
  });

  await safelyRecordActivity({
    type: "org_deactivation_started",
    orgId: organizationId,
    orgName: org.name,
    message: `${org.name} deactivation started`,
  });

  return {
    success: true,
    status: "deactivating",
    operationId,
  };
});

// --------------------------------------------------
// Reinstate organization
// --------------------------------------------------

exports.reinstateOrganization = onCall(async (request) => {
  await requireSuperAdmin(request);

  const { organizationId } = request.data || {};

  if (
    typeof organizationId !== "string" ||
    !organizationId.trim()
  ) {
    throw new HttpsError(
      "invalid-argument",
      "Missing organizationId"
    );
  }

  const orgRef = db
    .collection("organizations")
    .doc(organizationId);

  const now = nowISO();
  const operationId = randomUUID();

  let org;

  await db.runTransaction(async (transaction) => {
    const snap = await transaction.get(orgRef);

    if (!snap.exists) {
      throw new HttpsError(
        "not-found",
        "Organization not found"
      );
    }

    org = snap.data();

    if (org.status !== "inactive") {
      throw new HttpsError(
        "failed-precondition",
        "Organization is not inactive"
      );
    }

    transaction.update(orgRef, {
      status: "reinstating",
      lifecycleOperationId: operationId,
      lifecycleRequestedAt: now,
      lifecycleError: null,
      lifecycleFailedAt: null,
      lifecycleRecoveryAttempts: 0,
      lifecycleLockToken: null,
      lifecycleLockAt: null,
    });
  });

  await safelyNotify(org, organizationId, {
    type: "church_reinstatement_started",
    title: "Church Reinstatement Started",
    message:
      `${org.name} is being reinstated. Access will be restored when processing finishes.`,
  });

  await safelyRecordActivity({
    type: "org_reinstatement_started",
    orgId: organizationId,
    orgName: org.name,
    message: `${org.name} reinstatement started`,
  });

  return {
    success: true,
    status: "reinstating",
    operationId,
  };
});