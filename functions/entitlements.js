const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");
const { getApps, initializeApp } = require("firebase-admin/app");

if (!getApps().length) initializeApp();
const db = getFirestore();


// --------------------------------------------------
// SUPER ADMIN AUTHORIZATION
// --------------------------------------------------

function requireSuperAdmin(request) {

  if (!request.auth?.uid) {
    throw new HttpsError(
      "unauthenticated",
      "Authentication required"
    );
  }

  if (request.auth.token?.role !== "super_admin") {
    throw new HttpsError(
      "permission-denied",
      "Super Admin access required"
    );
  }

}
// ---------------------------------------------------------------------
// ENTITLEMENTS ENGINE
//
// Every promo, waiver, referral reward, and marketplace redemption
// grants access by writing an entitlement here — never by touching the
// subscription/plan doc directly. getEffectiveLimits() is the single
// place that merges plan + addons + entitlements, so nothing downstream
// needs to know HOW a church got extra capacity, only that it has it.
// ---------------------------------------------------------------------

const ENTITLEMENT_TYPES = [
  "extra_members",
  "extra_admins",
  "feature_unlock",
  "discount_percent",
  "fixed_discount",
  "free_months",
  "subscription_protection",
];

async function grantEntitlement({
  organizationId,
  type,
  value,
  source, // "promo" | "referral" | "waiver" | "marketplace" | "manual"
  sourceId,
  grantedBy,
  expiresAt = null,
  note = "",
}) {
  if (!ENTITLEMENT_TYPES.includes(type)) {
    throw new HttpsError("invalid-argument", `Unknown entitlement type: ${type}`);
  }
// --------------------------------------------------
// ENTITLEMENT VALUE VALIDATION
// --------------------------------------------------

if (!organizationId || typeof organizationId !== "string") {
  throw new HttpsError(
    "invalid-argument",
    "Valid organizationId required"
  );
}

if (type === "feature_unlock") {

  if (
    typeof value !== "string" ||
    !value.trim()
  ) {
    throw new HttpsError(
      "invalid-argument",
      "Valid feature identifier required"
    );
  }

} else if (type !== "subscription_protection") {

  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value <= 0
  ) {
    throw new HttpsError(
      "invalid-argument",
      "Entitlement value must be a positive number"
    );
  }

  if (type === "discount_percent" && value > 100) {
    throw new HttpsError(
      "invalid-argument",
      "Discount cannot exceed 100%"
    );
  }

  if (
    [
      "extra_members",
      "extra_admins",
      "free_months"
    ].includes(type) &&
    !Number.isSafeInteger(value)
  ) {
    throw new HttpsError(
      "invalid-argument",
      "Entitlement value must be a whole number"
    );
  }

}

  const entitlementsRef = db
  .collection("organizations")
  .doc(organizationId)
  .collection("entitlements");

// Use a predictable ID for referral rewards.
// Other entitlement types retain their existing behavior.
if (source === "referral" && !sourceId) {
  throw new HttpsError(
    "invalid-argument",
    "Referral entitlement requires a sourceId"
  );
}

const ref =
  source === "referral"
    ? entitlementsRef.doc(`referral_${sourceId}_${type}`)
    : entitlementsRef.doc();

const entitlementData = {
  type,
  value,
  source,
  sourceId: sourceId || null,
  grantedBy: grantedBy || "system",
  note,
  active: true,
  expiresAt,
  createdAt: new Date().toISOString(),
};

if (source === "referral") {
  const referralRef = db
    .collection("referrals")
    .doc(sourceId);

  await db.runTransaction(async (tx) => {
    const referralSnap = await tx.get(referralRef);

    if (!referralSnap.exists) {
      throw new Error("Referral not found");
    }

    const referral = referralSnap.data();

    if (
      referral.status !== "qualified" ||
      referral.referrerOrgId !== organizationId ||
      referral.reconciliationRequired === true ||
      referral.rewardReviewRequired === true ||
      !referral.qualifyingPaymentReference
    ) {
      throw new Error(
        "Referral is not eligible for entitlement"
      );
    }

    const paymentRef = db
      .collection("paystackPayments")
      .doc(referral.qualifyingPaymentReference);

    const [paymentSnap, existingEntitlement] =
      await Promise.all([
        tx.get(paymentRef),
        tx.get(ref),
      ]);

    if (!paymentSnap.exists) {
      throw new Error("Qualifying payment not found");
    }

    const payment = paymentSnap.data();

    if (
      payment.status !== "applied" ||
      payment.organizationId !== referral.refereeOrgId ||
      payment.environment !== "test" ||
      !payment.paystackTransactionId ||
      payment.refundedAt ||
      payment.reversedAt ||
      payment.reconciliationRequired === true
    ) {
      throw new Error(
        "Payment is not eligible for referral entitlement"
      );
    }
if (existingEntitlement.exists) {
  const existing = existingEntitlement.data();

  if (
    existing.source !== "referral" ||
    existing.sourceId !== sourceId ||
    existing.type !== type
  ) {
    throw new Error(
      "Existing entitlement does not match referral"
    );
  }

  // Never silently reactivate a revoked referral reward.
  if (existing.active !== true) {
    throw new Error(
      "Referral entitlement was revoked; reconciliation required"
    );
  }

  // Already granted and still active.
  return;
}

    tx.create(ref, entitlementData);
  });
} else {
  await ref.set(entitlementData);
}

return ref.id;

}

async function revokeEntitlement(organizationId, entitlementId, revokedBy) {
  await db
    .collection("organizations").doc(organizationId)
    .collection("entitlements").doc(entitlementId)
    .update({
      active: false,
      revokedBy: revokedBy || "system",
      revokedAt: new Date().toISOString(),
    });
}

// Merges plan limits + addons + active, non-expired entitlements.
// ASSUMPTION: plan doc shape matches constants/subscriptionPlans.js —
// { maxMembers, maxAdmins } with null meaning unlimited. Addons live on
// organizations/{orgId}/subscription/current as
// { addons: { extraMembers, extraAdmins } }. Adjust if your real schema
// differs — this function is the only place that needs to change.
async function getEffectiveLimits(organizationId) {
  const now = new Date().toISOString();

  const [subSnap, entitlementsSnap] = await Promise.all([
    db.collection("organizations").doc(organizationId)
      .collection("subscription").doc("current").get(),
    db.collection("organizations").doc(organizationId)
      .collection("entitlements")
      .where("active", "==", true)
      .get(),
  ]);

  const sub = subSnap.exists ? subSnap.data() : {};
  const baseMaxMembers = sub.plan?.maxMembers ?? null; // null = unlimited
  const baseMaxAdmins = sub.plan?.maxAdmins ?? null;

  let extraMembers = sub.addons?.extraMembers || 0;
  let extraAdmins = sub.addons?.extraAdmins || 0;
  let discountPercent = 0;
  let freeMonths = 0;
  const unlockedFeatures = new Set(sub.plan?.features || []);

  entitlementsSnap.docs.forEach((d) => {
    const e = d.data();
    if (e.expiresAt && e.expiresAt < now) return; // expired, ignore

    switch (e.type) {
      case "extra_members":
        extraMembers += Number(e.value) || 0;
        break;
      case "extra_admins":
        extraAdmins += Number(e.value) || 0;
        break;
      case "feature_unlock":
        unlockedFeatures.add(e.value);
        break;
     case "discount_percent":
  discountPercent =
    Math.max(
      discountPercent,
      Number(e.value) || 0
    );
  break;
      case "free_months":
        freeMonths += Number(e.value) || 0;
        break;
    }
  });

  return {
    maxMembers: baseMaxMembers === null ? null : baseMaxMembers + extraMembers,
    maxAdmins: baseMaxAdmins === null ? null : baseMaxAdmins + extraAdmins,
    features: Array.from(unlockedFeatures),
    discountPercent,
    freeMonths,
  };
}

// ---------------------------------------------------------------------
// CALLABLE: manual grant (Super Admin console use — e.g. pilot church
// access, conference demo accounts)
// ---------------------------------------------------------------------
exports.grantManualEntitlement = onCall(async (request) => {

  // Only Super Admin can grant manual entitlements
  requireSuperAdmin(request);

  const {
    organizationId,
    type,
    value,
    expiresAt,
    note
  } = request.data || {};

  if (!organizationId || !type) {
    throw new HttpsError(
      "invalid-argument",
      "Missing organizationId or type"
    );
  }

  const entitlementId = await grantEntitlement({
    organizationId,
    type,
    value,
    source: "manual",
    grantedBy: request.auth.uid,
    expiresAt: expiresAt || null,
    note: note || "",
  });

  return {
    success: true,
    entitlementId
  };

});
exports.getOrganizationEffectiveLimits = onCall(async (request) => {

  if (!request.auth?.uid) {
    throw new HttpsError(
      "unauthenticated",
      "Authentication required"
    );
  }

  const { organizationId } = request.data || {};

  if (
    typeof organizationId !== "string" ||
    !organizationId.trim()
  ) {
    throw new HttpsError(
      "invalid-argument",
      "Valid organizationId required"
    );
  }

  // Super Admin has platform-wide access.
  if (request.auth.token?.role !== "super_admin") {

    const userSnap = await db
      .collection("users")
      .doc(request.auth.uid)
      .get();

    if (
      !userSnap.exists ||
      userSnap.data()?.organizationId !== organizationId
    ) {
      throw new HttpsError(
        "permission-denied",
        "You cannot access this organization's limits"
      );
    }
  }

  return await getEffectiveLimits(organizationId);

});

module.exports.grantEntitlement = grantEntitlement;
module.exports.revokeEntitlement = revokeEntitlement;
module.exports.getEffectiveLimits = getEffectiveLimits;