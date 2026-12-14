// functions/orgLifecycle.js
//
// Organization deactivation and reinstatement.
// Supports background processing, large organizations,
// entity status preservation, and lifecycle recovery.

const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { onDocumentUpdated } = require("firebase-functions/v2/firestore");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const { getFirestore } = require("firebase-admin/firestore");
const { randomUUID } = require("crypto");

const db = getFirestore();

const PROCESSING_TIMEOUT_MS = 15 * 60 * 1000;
const MAX_RECOVERY_ATTEMPTS = 5;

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

  if (
    userSnap.exists &&
    userSnap.data().role === "super_admin"
  ) {
    return;
  }

  throw new HttpsError(
    "permission-denied",
    "Superadmin access required"
  );
}

// --------------------------------------------------
// Lifecycle helpers
// --------------------------------------------------

function nowISO() {
  return new Date().toISOString();
}

function isProcessing(status) {
  return (
    status === "deactivating" ||
    status === "reinstating"
  );
}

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

// --------------------------------------------------
// Entity processing
// --------------------------------------------------

async function processOrganizationEntities(
  organizationId,
  action
) {
  const entitiesRef = db
    .collection("organizations")
    .doc(organizationId)
    .collection("entities");

  const writer = db.bulkWriter();

  let failedWrites = 0;
  let processed = 0;

  writer.onWriteError((error) => {
    if (error.failedAttempts < 3) {
      return true;
    }

    failedWrites++;

    console.error(
      "Lifecycle write failed:",
      error.documentRef.path,
      error
    );

    return false;
  });

  try {
    const entitiesSnap = await entitiesRef.get();

    const writePromises = [];

    for (const entityDoc of entitiesSnap.docs) {
      const entity = entityDoc.data();

      if (action === "deactivate") {
        // Preserve the original status only once.
        // This allows retries without losing it.

        const originalStatus =
          entity.statusBeforeDeactivation ??
          entity.status ??
          "active";

        writePromises.push(
          writer.update(entityDoc.ref, {
            statusBeforeDeactivation: originalStatus,
            status: "inactive",
            deactivatedAt: nowISO(),
          })
        );
      } else if (action === "reinstate") {
        const originalStatus =
          entity.statusBeforeDeactivation ?? "active";

        writePromises.push(
          writer.update(entityDoc.ref, {
            status: originalStatus,
            statusBeforeDeactivation: null,
            deactivatedAt: null,
            reinstatedAt: nowISO(),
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
  } catch (error) {
    await writer.close();
    throw error;
  }
}

// --------------------------------------------------
// Worker locking
// --------------------------------------------------

async function acquireLifecycleLock(orgRef) {
  const token = randomUUID();
  const now = Date.now();

  return db.runTransaction(async (transaction) => {
    const snap = await transaction.get(orgRef);

    if (!snap.exists) return null;

    const org = snap.data();

    if (!isProcessing(org.status)) {
      return null;
    }

    const previousLock = org.lifecycleLockAt
      ? new Date(org.lifecycleLockAt).getTime()
      : 0;

    if (
      org.lifecycleLockToken &&
      now - previousLock < PROCESSING_TIMEOUT_MS
    ) {
      return null;
    }

    transaction.update(orgRef, {
      lifecycleLockToken: token,
      lifecycleLockAt: nowISO(),
    });

    return {
      token,
      status: org.status,
      organization: org,
    };
  });
}

// --------------------------------------------------
// Lifecycle worker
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

  try {
    const result = await processOrganizationEntities(
      organizationId,
      action
    );

    const finalStatus =
      action === "deactivate"
        ? "inactive"
        : "active";

    const completedAt = nowISO();

    const finalized = await db.runTransaction(
      async (transaction) => {
        const snap = await transaction.get(orgRef);

        if (!snap.exists) return false;

        const current = snap.data();

        if (
          current.lifecycleLockToken !== lock.token ||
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

    if (!finalized) return;

    await notifyOrganization(org, organizationId, {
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

    await recordActivity({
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
  } catch (error) {
    console.error(
      `Lifecycle processing failed: ${organizationId}`,
      error
    );

    await db.runTransaction(async (transaction) => {
      const snap = await transaction.get(orgRef);

      if (!snap.exists) return;

      const current = snap.data();

      if (current.lifecycleLockToken !== lock.token) {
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
}

// --------------------------------------------------
// Firestore background trigger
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
// Recovery scheduler
// --------------------------------------------------

exports.organizationLifecycleRecovery = onSchedule(
  "every 15 minutes",
  async () => {
    for (const status of [
      "deactivating",
      "reinstating",
    ]) {
      const snap = await db
        .collection("organizations")
        .where("status", "==", status)
        .get();

      for (const doc of snap.docs) {
        const org = doc.data();

        const attempts =
          org.lifecycleRecoveryAttempts || 0;

        if (attempts >= MAX_RECOVERY_ATTEMPTS) {
          console.error(
            `Lifecycle recovery limit reached: ${doc.id}`
          );
          continue;
        }

        const requestedAt = org.lifecycleRequestedAt
          ? new Date(org.lifecycleRequestedAt).getTime()
          : 0;

        if (
          Date.now() - requestedAt <
          PROCESSING_TIMEOUT_MS
        ) {
          continue;
        }

        try {
          await executeLifecycle(doc.id);
        } catch (error) {
          console.error(
            `Recovery failed for ${doc.id}`,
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

exports.deactivateOrganization = onCall(
  async (request) => {
    await requireSuperAdmin(request);

    const { organizationId, reason } =
      request.data || {};

    if (!organizationId) {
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
        lifecycleRequestedAt: now,
        lifecycleError: null,
        lifecycleRecoveryAttempts: 0,
        lifecycleLockToken: null,
        lifecycleLockAt: null,
      });
    });

    await notifyOrganization(org, organizationId, {
      type: "church_deactivation_started",
      title: "Church Deactivation Started",
      message: `${org.name} is being deactivated. Reason: ${reason.trim()}`,
    });

    await recordActivity({
      type: "org_deactivation_started",
      orgId: organizationId,
      orgName: org.name,
      message: `${org.name} deactivation started`,
    });

    return {
      success: true,
      status: "deactivating",
    };
  }
);

// --------------------------------------------------
// Reinstate organization
// --------------------------------------------------

exports.reinstateOrganization = onCall(
  async (request) => {
    await requireSuperAdmin(request);

    const { organizationId } =
      request.data || {};

    if (!organizationId) {
      throw new HttpsError(
        "invalid-argument",
        "Missing organizationId"
      );
    }

    const orgRef = db
      .collection("organizations")
      .doc(organizationId);

    const now = nowISO();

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
        lifecycleRequestedAt: now,
        lifecycleError: null,
        lifecycleRecoveryAttempts: 0,
        lifecycleLockToken: null,
        lifecycleLockAt: null,
      });
    });

    await notifyOrganization(org, organizationId, {
      type: "church_reinstatement_started",
      title: "Church Reinstatement Started",
      message: `${org.name} is being reinstated. Access will be restored when processing finishes.`,
    });

    await recordActivity({
      type: "org_reinstatement_started",
      orgId: organizationId,
      orgName: org.name,
      message: `${org.name} reinstatement started`,
    });

    return {
      success: true,
      status: "reinstating",
    };
  }
);