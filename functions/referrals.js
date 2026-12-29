const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const {
  onDocumentUpdated,
  onDocumentCreated,
} = require("firebase-functions/v2/firestore");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");
const {
  grantEntitlement,
} = require("./entitlements");

const db = getFirestore();

// ---------------------------------------------------------------------
// REFERRAL CODES (Sprint 4)
// ---------------------------------------------------------------------

function generateCode(orgId) {
  // Short, human-shareable: last 4 of org id + 3 random alnum chars.
  const pool = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let suffix = "";
  for (let i = 0; i < 3; i++) suffix += pool[Math.floor(Math.random() * pool.length)];
  return `${(orgId || "").slice(-4).toUpperCase()}${suffix}`;
}

exports.ensureReferralCode = onCall(async (request) => {
  if (!request.auth?.uid) {
    throw new HttpsError("unauthenticated", "Authentication required");
  }
  const { organizationId } = request.data || {};
  if (!organizationId) throw new HttpsError("invalid-argument", "Missing organizationId");

  const orgRef = db.collection("organizations").doc(organizationId);
  const snap = await orgRef.get();
  if (!snap.exists) throw new HttpsError("not-found", "Organization not found");

  if (snap.data().referralCode) {
    return { success: true, referralCode: snap.data().referralCode };
  }

  let code;
  let attempts = 0;
  do {
    code = generateCode(organizationId);
    const clash = await db.collection("organizations")
      .where("referralCode", "==", code).limit(1).get();
    if (clash.empty) break;
    attempts++;
  } while (attempts < 10);

  await orgRef.update({ referralCode: code });
  return { success: true, referralCode: code };
});

exports.ensureMemberReferralCode = onCall(async (request) => {

  if (!request.auth?.uid) {
    throw new HttpsError(
      "unauthenticated",
      "Authentication required"
    );
  }

  const {
    organizationId,
    entityId,
    memberId,
  } = request.data || {};

  if (
    !organizationId ||
    !entityId ||
    !memberId
  ) {
    throw new HttpsError(
      "invalid-argument",
      "Missing organizationId, entityId or memberId"
    );
  }

  const memberRef =
    db
      .collection("organizations")
      .doc(organizationId)
      .collection("entities")
      .doc(entityId)
      .collection("members")
      .doc(memberId);

  const snap =
    await memberRef.get();

  if (!snap.exists) {
    throw new HttpsError(
      "not-found",
      "Member not found"
    );
  }

  if (
    snap.data().referralCode
  ) {
    return {
      success: true,
      referralCode:
        snap.data()
          .referralCode,
    };
  }

let code;
let attempts = 0;

do {

  code =
    `${memberId
      .slice(-4)
      .toUpperCase()}${Math.floor(
        1000 + Math.random() * 9000
      )}`;

  const orgs =
    await db.collection(
      "organizations"
    ).get();

  let exists = false;

  for (const orgDoc of orgs.docs) {

    const entities =
      await orgDoc.ref
        .collection("entities")
        .get();

    for (const entityDoc of entities.docs) {

      const clash =
        await entityDoc.ref
          .collection("members")
          .where(
            "referralCode",
            "==",
            code
          )
          .limit(1)
          .get();

      if (!clash.empty) {
        exists = true;
        break;
      }
    }

    if (exists) {
      break;
    }
  }

  if (!exists) {
    break;
  }

  attempts++;

} while (attempts < 10);

await memberRef.update({
  referralCode: code,
});

  return {
    success: true,
    referralCode: code,
  };
});



async function createReferral({
  refereeOrgId,
  referralCode,
}) {

  if (!refereeOrgId || !referralCode) {
    throw new HttpsError(
      "invalid-argument",
      "Missing refereeOrgId or referralCode"
    );
  }

  const normalizedCode =
    referralCode
      .trim()
      .toUpperCase();

 let referrerOrgId = null;
let referrerEntityId = null;
let referrerMemberId = null;
let referrerType = "organization";

  /* ---------------------------------
     1. Try organization referral code
  ---------------------------------- */

  const orgMatch =
    await db.collection("organizations")
      .where(
        "referralCode",
        "==",
        normalizedCode
      )
      .limit(1)
      .get();

  if (!orgMatch.empty) {

    referrerOrgId =
      orgMatch.docs[0].id;

  }

  /* ---------------------------------
     2. Try member referral code
  ---------------------------------- */

  if (!referrerOrgId) {

    const orgs =
      await db
        .collection("organizations")
        .get();

    for (const orgDoc of orgs.docs) {

      const entities =
        await orgDoc.ref
          .collection("entities")
          .get();

      for (const entityDoc of entities.docs) {

        const memberMatch =
          await entityDoc.ref
            .collection("members")
            .where(
              "referralCode",
              "==",
              normalizedCode
            )
            .limit(1)
            .get();

        if (!memberMatch.empty) {

         referrerOrgId =
  orgDoc.id;

referrerEntityId =
  entityDoc.id;

referrerMemberId =
  memberMatch.docs[0].id;

referrerType =
  "member";

          break;
        }
      }

      if (referrerOrgId) {
        break;
      }
    }
  }

  if (!referrerOrgId) {

    throw new HttpsError(
      "not-found",
      "Invalid referral code"
    );

  }

  if (referrerOrgId === refereeOrgId) {
    throw new HttpsError(
      "invalid-argument",
      "Cannot refer your own organization"
    );
  }

 // One referral document per referred organization.
// A deterministic ID prevents concurrent duplicate creation.
const ref = db.collection("referrals").doc(refereeOrgId);

try {
  await ref.create({
    referrerOrgId,
    referrerEntityId,
    referrerType,
    referrerMemberId,
    refereeOrgId,
    referralCode: normalizedCode,
    status: "pending",
    createdAt: new Date().toISOString(),
  });
} catch (error) {
  if (
    error.code === 6 ||
    error.code === "already-exists"
  ) {
    throw new HttpsError(
      "already-exists",
      "A referral already exists for this organization"
    );
  }

  throw error;
}

return {
  success: true,
  referralId: ref.id,
};
}

exports.trackReferral = onCall(async (request) => {
  if (!request.auth?.uid) {
    throw new HttpsError(
      "unauthenticated",
      "Authentication required to track referrals"
    );
  }

  return await createReferral({
    refereeOrgId: request.data?.refereeOrgId,
    referralCode: request.data?.referralCode,
  });
});


exports.onPendingReferralCreated =
  onDocumentCreated(
    "pendingReferralLinks/{linkId}",
    async (event) => {

      const data =
        event.data.data();

      try {
await createReferral({
  refereeOrgId:
    data.refereeOrgId,

  referralCode:
    data.referralCode,
});

        await event.data.ref.update({
          status: "processed",
          processedAt:
            new Date().toISOString(),
        });

      } catch (e) {

        console.log(
          "Referral Processing Error",
          e
        );

        await event.data.ref.update({
          status: "error",
          error:
            e.message,
        });

      }
    }
  );

exports.processPendingReferralLinks = onCall(
  async (request) => {

    // ------------------------------------------
    // SUPER ADMIN AUTHORIZATION
    // ------------------------------------------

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

    // ------------------------------------------
    // FETCH PENDING REFERRAL LINKS
    // ------------------------------------------

    const pendingSnap = await db
      .collection("pendingReferralLinks")
      .where("status", "==", "pending")
      .get();

    let processed = 0;
    let failed = 0;

    for (const pendingDoc of pendingSnap.docs) {

      const pending = pendingDoc.data();

      try {

        await createReferral({
          refereeOrgId: pending.refereeOrgId,
          referralCode: pending.referralCode,
        });

        await pendingDoc.ref.update({
          status: "processed",
          processedAt: new Date().toISOString(),
        });

        processed++;

      } catch (error) {

        console.error(
          "Referral processing failed:",
          error
        );

        await pendingDoc.ref.update({
          status: "error",
          error: error.message,
          failedAt: new Date().toISOString(),
        });

        failed++;
      }
    }

    return {
      success: true,
      processed,
      failed,
    };
  }
);
// ---------------------------------------------------------------------
// REFERRAL TOKENS (Sprint 5) — append-only ledger, never a direct
// balance edit, so every token movement is auditable.
// ---------------------------------------------------------------------

async function awardTokens({ organizationId, amount, reason, relatedId }) {
  const orgRef = db.collection("organizations").doc(organizationId);

  await db.runTransaction(async (tx) => {
    tx.update(orgRef, { tokenBalance: FieldValue.increment(amount) });
    tx.set(orgRef.collection("tokenLedger").doc(), {
      amount,
      reason, // "referral" | "promo" | "engagement" | "redeemed"
      relatedId: relatedId || null,
      createdAt: new Date().toISOString(),
    });
  });
}

async function awardMemberPoints({
  organizationId,
  entityId,
  memberId,
  amount,
  reason,
  relatedId,
}) {
  if (!organizationId || !entityId || !memberId) {
    throw new Error("Missing member identification");
  }

  if (!Number.isSafeInteger(amount) || amount <= 0) {
    throw new Error("Reward amount must be a positive integer");
  }

  if (reason === "referral" && !relatedId) {
    throw new Error("Referral reward requires a referral ID");
  }

  const memberRef = db
    .collection("organizations")
    .doc(organizationId)
    .collection("entities")
    .doc(entityId)
    .collection("members")
    .doc(memberId);

  const ledgerRef =
    reason === "referral"
      ? memberRef
          .collection("rewardLedger")
          .doc(`referral_${relatedId}`)
      : memberRef
          .collection("rewardLedger")
          .doc();

  return await db.runTransaction(async (tx) => {
  // Referral rewards must remain linked to
  // an eligible, verified payment.

  let referralSnap = null;
  let paymentSnap = null;

  if (reason === "referral") {
    const referralRef = db
      .collection("referrals")
      .doc(relatedId);

    referralSnap = await tx.get(referralRef);

    if (!referralSnap.exists) {
      throw new Error("Referral not found");
    }

    const referral = referralSnap.data();

    if (
      referral.status !== "qualified" ||
      referral.reconciliationRequired === true ||
      referral.rewardReviewRequired === true ||
      !referral.qualifyingPaymentReference
    ) {
      throw new Error(
        "Referral is not eligible for member points"
      );
    }

    const paymentRef = db
      .collection("paystackPayments")
      .doc(referral.qualifyingPaymentReference);

    paymentSnap = await tx.get(paymentRef);

    if (!paymentSnap.exists) {
      throw new Error("Qualifying payment not found");
    }

    assertPaymentEligible(
      paymentSnap.data(),
      referral.refereeOrgId
    );

    if (
      referral.referrerType !== "member" ||
      referral.referrerOrgId !== organizationId ||
      referral.referrerEntityId !== entityId ||
      referral.referrerMemberId !== memberId
    ) {
      throw new Error(
        "Referral beneficiary mismatch"
      );
    }
  }

  const existingReward = await tx.get(ledgerRef);

  if (existingReward.exists) {
    return {
      success: true,
      alreadyAwarded: true,
      ledgerId: ledgerRef.id,
    };
  }

  const memberSnap = await tx.get(memberRef);

  if (!memberSnap.exists) {
    throw new Error("Reward recipient not found");
  }

  tx.update(memberRef, {
    rewardPoints: FieldValue.increment(amount),
  });

  tx.create(ledgerRef, {
    amount,
    rewardType: "points",
    reason,
    relatedId: relatedId || null,
    redemptionStatus: null,
    redemptionRequestedAt: null,
    createdAt: new Date().toISOString(),
  });

  return {
    success: true,
    alreadyAwarded: false,
    ledgerId: ledgerRef.id,
  };
});
}
async function getReferralRewardsConfig() {

  const snap = await db
    .collection("platform")
    .doc("subscriptionSettings")
    .get();

  const data = snap.exists
    ? snap.data()
    : {};

  return (
    data.referralRewards || {
      churchReferralDiscountPercent: 10,
      memberReferralPoints: 100,
      pointsPerCurrencyUnit: 10,
      minimumQualifiedMonths: 1,
      active: true,
    }
  );
}


exports.onSubscriptionActivated = onDocumentUpdated(
  "organizations/{organizationId}/subscription/current",
  async (event) => {
    const before = event.data?.before?.data();
    const after = event.data?.after?.data();

    if (!before || !after) return;

    if (
      before.status === "active" ||
      after.status !== "active"
    ) {
      return;
    }

    // Financial safety:
    // Do not award referral benefits based solely on
    // subscription activation.
    //
    // Referral rewards will be processed only after
    // verified payment qualification is implemented.
    console.log(
      "Referral reward deferred pending payment verification:",
      event.params.organizationId
    );
  }
);

function assertPaymentEligible(payment, refereeOrgId) {
  if (
    !payment ||
    payment.status !== "applied" ||
    payment.organizationId !== refereeOrgId ||
    payment.environment !== "test" ||
    !payment.paystackTransactionId ||
    payment.refundedAt ||
    payment.reversedAt ||
    payment.reconciliationRequired === true
  ) {
    throw new Error(
      "Payment is not eligible for referral rewards"
    );
  }
}



async function markReferralQualified(refereeOrgId, paymentReference) {
  if (
    typeof refereeOrgId !== "string" ||
    !refereeOrgId.trim() ||
    typeof paymentReference !== "string" ||
    !paymentReference.trim()
  ) {
    throw new Error("Organization and payment reference required");
  }

  const paymentRef = db
    .collection("paystackPayments")
    .doc(paymentReference);

  const referralRef = db
    .collection("referrals")
    .doc(refereeOrgId);

  // Claim qualification atomically.
  const claim = await db.runTransaction(async (tx) => {
    const [paymentSnap, referralSnap] = await Promise.all([
      tx.get(paymentRef),
      tx.get(referralRef),
    ]);

    if (!paymentSnap.exists) {
      throw new Error("Payment not found");
    }

    const payment = paymentSnap.data();

assertPaymentEligible(payment, refereeOrgId);

    if (!referralSnap.exists) {
      return { eligible: false };
    }

    const referral = referralSnap.data();

    if (
  referral.reconciliationRequired === true ||
  referral.rewardReviewRequired === true
) {
  throw new Error(
    "Referral rewards blocked pending financial reconciliation"
  );
}

    if (referral.status === "rewarded" || referral.rewardedAt) {
      return { eligible: false, alreadyRewarded: true };
    }

    if (
      referral.status !== "pending" &&
      referral.status !== "qualified"
    ) {
      return { eligible: false };
    }

    if (
      referral.qualifyingPaymentReference &&
      referral.qualifyingPaymentReference !== paymentReference
    ) {
      throw new Error("Referral already linked to another payment");
    }

    if (referral.referrerOrgId === refereeOrgId) {
      throw new Error("Self-referral prohibited");
    }

    tx.update(referralRef, {
      status: "qualified",
      qualifyingPaymentReference: paymentReference,
      qualifiedAt:
        referral.qualifiedAt || new Date().toISOString(),
    });

    return {
      eligible: true,
      referral,
    };
  });

  if (!claim.eligible) {
    return {
      success: true,
      rewarded: false,
      alreadyRewarded: claim.alreadyRewarded === true,
    };
  }

  const config = await getReferralRewardsConfig();

  if (!config.active) {
    await referralRef.update({
      rewardsDisabled: true,
    });

    return {
      success: true,
      rewarded: false,
      rewardsDisabled: true,
    };
  }

  const referral = claim.referral;

  const discount = Number(
    config.churchReferralDiscountPercent || 0
  );

  const memberPoints = Number(
    config.memberReferralPoints || 0
  );

  if (
    !Number.isFinite(discount) ||
    discount < 0 ||
    discount > 100 ||
    !Number.isSafeInteger(memberPoints) ||
    memberPoints < 0
  ) {
    throw new Error("Invalid referral reward configuration");
  }

  // Deterministic entitlement IDs prevent duplicate grants.
  if (discount > 0) {
    await grantEntitlement({
      organizationId: referral.referrerOrgId,
      type: "discount_percent",
      value: discount,
      source: "referral",
      sourceId: referralRef.id,
      grantedBy: "system",
      note: "Verified subscription referral reward",
    });
  }

  // Deterministic ledger IDs prevent duplicate member points.
  if (
    referral.referrerType === "member" &&
    referral.referrerEntityId &&
    referral.referrerMemberId &&
    memberPoints > 0
  ) {
    await awardMemberPoints({
      organizationId: referral.referrerOrgId,
      entityId: referral.referrerEntityId,
      memberId: referral.referrerMemberId,
      amount: memberPoints,
      reason: "referral",
      relatedId: referralRef.id,
    });
  }

const now = new Date().toISOString();

await db.runTransaction(async (tx) => {
  const [paymentSnap, referralSnap] = await Promise.all([
    tx.get(paymentRef),
    tx.get(referralRef),
  ]);

  if (!paymentSnap.exists) {
    throw new Error("Qualifying payment no longer exists");
  }

  assertPaymentEligible(
    paymentSnap.data(),
    refereeOrgId
  );

  if (!referralSnap.exists) {
    throw new Error("Referral disappeared during processing");
  }

  const currentReferral = referralSnap.data();

  if (
    currentReferral.reconciliationRequired === true ||
    currentReferral.rewardReviewRequired === true
  ) {
    throw new Error(
      "Referral requires financial reconciliation"
    );
  }

  if (currentReferral.status === "rewarded") {
    return;
  }

  if (
    currentReferral.status !== "qualified" ||
    currentReferral.qualifyingPaymentReference !==
      paymentReference
  ) {
    throw new Error(
      "Referral qualification state mismatch"
    );
  }

  tx.update(referralRef, {
    status: "rewarded",
    rewardedAt: now,
    qualifyingPaymentReference: paymentReference,
  });
});

  return {
    success: true,
    rewarded: true,
    referralId: referralRef.id,
    paymentReference,
  };
}

// --------------------------------------------------
// CONFIRMED REFERRAL PAYMENT REVERSAL
// --------------------------------------------------

async function compensateReversedReferral(
  refereeOrgId,
  paymentReference
) {
  const paymentRef = db
    .collection("paystackPayments")
    .doc(paymentReference);

  const referralRef = db
    .collection("referrals")
    .doc(refereeOrgId);

  return db.runTransaction(async (tx) => {
    // Read payment and referral first.
    const [paymentSnap, referralSnap] = await Promise.all([
      tx.get(paymentRef),
      tx.get(referralRef),
    ]);

    if (!paymentSnap.exists || !referralSnap.exists) {
      throw new Error(
        "Payment or referral not found"
      );
    }

    const payment = paymentSnap.data();
    const referral = referralSnap.data();

    // Never compensate an unconfirmed reversal.
    if (
      payment.status !== "reversed" ||
      !payment.reversedAt ||
      payment.organizationId !== refereeOrgId ||
      referral.qualifyingPaymentReference !==
        paymentReference
    ) {
      throw new Error(
        "Confirmed matching payment reversal required"
      );
    }

    if (referral.compensationCompletedAt) {
      return {
        success: true,
        alreadyCompensated: true,
      };
    }

    const entitlementRef = db
      .collection("organizations")
      .doc(referral.referrerOrgId)
      .collection("entitlements")
      .doc(`referral_${referralRef.id}_discount_percent`);

    let memberRef = null;
    let awardRef = null;
    let reversalRef = null;

    if (
      referral.referrerType === "member" &&
      referral.referrerEntityId &&
      referral.referrerMemberId
    ) {
      memberRef = db
        .collection("organizations")
        .doc(referral.referrerOrgId)
        .collection("entities")
        .doc(referral.referrerEntityId)
        .collection("members")
        .doc(referral.referrerMemberId);

      awardRef = memberRef
        .collection("rewardLedger")
        .doc(`referral_${referralRef.id}`);

      reversalRef = memberRef
        .collection("rewardLedger")
        .doc(`reversal_referral_${referralRef.id}`);
    }

    // Complete every read before any write.
    const entitlementSnap = await tx.get(entitlementRef);

    let memberSnap = null;
    let awardSnap = null;
    let reversalSnap = null;

    if (memberRef) {
      [memberSnap, awardSnap, reversalSnap] =
        await Promise.all([
          tx.get(memberRef),
          tx.get(awardRef),
          tx.get(reversalRef),
        ]);
    }

    const now = new Date().toISOString();

    let recoveredPoints = 0;
    let unrecoveredPoints = 0;

    if (memberRef && awardSnap?.exists) {
      if (!memberSnap?.exists) {
        throw new Error(
          "Reward recipient no longer exists"
        );
      }

      const originalAward = awardSnap.data();

      if (
        originalAward.reason !== "referral" ||
        originalAward.relatedId !== referralRef.id ||
        !Number.isSafeInteger(originalAward.amount) ||
        originalAward.amount <= 0
      ) {
        throw new Error(
          "Original referral award is invalid"
        );
      }

      if (reversalSnap.exists) {
        throw new Error(
          "Existing compensation requires reconciliation"
        );
      }

      const available = memberSnap.data().rewardPoints;

      if (
        !Number.isSafeInteger(available) ||
        available < 0
      ) {
        throw new Error(
          "Invalid member reward balance"
        );
      }

      recoveredPoints = Math.min(
        available,
        originalAward.amount
      );

      unrecoveredPoints =
        originalAward.amount - recoveredPoints;

      if (recoveredPoints > 0) {
        tx.update(memberRef, {
          rewardPoints:
            FieldValue.increment(-recoveredPoints),
        });
      }

      // Deterministic reversal ledger.
      tx.create(reversalRef, {
        amount: -recoveredPoints,
        originalAwardAmount: originalAward.amount,
        recoveredPoints,
        unrecoveredPoints,
        rewardType: "points",
        reason: "referral_payment_reversal",
        relatedId: referralRef.id,
        paymentReference,
        createdAt: now,
      });
    }

    // Revoke the original referral discount.
    if (entitlementSnap.exists) {
      const entitlement = entitlementSnap.data();

      if (
        entitlement.source !== "referral" ||
        entitlement.sourceId !== referralRef.id ||
        entitlement.type !== "discount_percent"
      ) {
        throw new Error(
          "Referral entitlement identity mismatch"
        );
      }

      if (entitlement.active === true) {
        tx.update(entitlementRef, {
          active: false,
          revokedBy: "system",
          revokedAt: now,
          revocationReason:
            "qualifying_payment_reversed",
        });
      }
    }

    tx.update(referralRef, {
      reconciliationRequired: true,
      rewardReviewRequired: true,
      compensationCompletedAt: now,
      compensationPaymentReference: paymentReference,
      recoveredPoints,
      unrecoveredPoints,
    });

    return {
      success: true,
      alreadyCompensated: false,
      recoveredPoints,
      unrecoveredPoints,
    };
  });
}


exports.processPendingRewards = onCall(async (request) => {
  if (!request.auth?.uid) {
    throw new HttpsError(
      "unauthenticated",
      "Authentication required"
    );
  }

  // Financial safety:
  // Reward processing is temporarily disabled until
  // verified Paystack payments are implemented.
  //
  // Do not mark referrals as rewarded or modify balances.

  throw new HttpsError(
    "failed-precondition",
    "Referral reward processing is unavailable until payment verification is enabled"
  );
});



// --------------------------------------------------
// RECOVER REFERRALS FROM APPLIED PAYMENTS
// --------------------------------------------------

exports.recoverPendingPaymentReferrals = onSchedule(
  {
    schedule: "every 15 minutes",
    region: "us-central1",
    timeZone: "Etc/UTC",
  },
  async () => {

    const paymentsSnap = await db
      .collection("paystackPayments")
      .where("status", "==", "applied")
      .limit(100)
      .get();

    for (const paymentDoc of paymentsSnap.docs) {

      const payment = paymentDoc.data();

     if (
  !payment.organizationId ||
  payment.environment !== "test" ||
  !payment.paystackTransactionId ||
  payment.refundedAt ||
  payment.reversedAt ||
  payment.reconciliationRequired === true
) {
  continue;
}

      const referralRef = db
        .collection("referrals")
        .doc(payment.organizationId);

      const referralSnap = await referralRef.get();

      if (!referralSnap.exists) continue;

      const referral = referralSnap.data();

      if (
        referral.status !== "pending" &&
        referral.status !== "qualified"
      ) {
        continue;
      }

      try {
        await markReferralQualified(
          payment.organizationId,
          paymentDoc.id
        );
      } catch (error) {
        console.error(
          "Pending referral recovery failed",
          {
            paymentReference: paymentDoc.id,
            message: error.message,
          }
        );
      }
    }
  }
);

// --------------------------------------------------
// RECOVER FAILED REFERRAL COMPENSATION
// --------------------------------------------------

exports.recoverReversedReferralCompensation = onSchedule(
  {
    schedule: "every 15 minutes",
    region: "us-central1",
    timeZone: "Etc/UTC",
  },
  async () => {
    const paymentsSnap = await db
      .collection("paystackPayments")
      .where("status", "==", "reversed")
      .limit(100)
      .get();

    for (const paymentDoc of paymentsSnap.docs) {
      const payment = paymentDoc.data();

      if (
        payment.environment !== "test" ||
        !payment.organizationId ||
        !payment.reversedAt
      ) {
        continue;
      }

      const referralRef = db
        .collection("referrals")
        .doc(payment.organizationId);

      const referralSnap = await referralRef.get();

      // Not every payment has an associated referral.
      if (!referralSnap.exists) continue;

      const referral = referralSnap.data();

      if (
        referral.qualifyingPaymentReference !== paymentDoc.id ||
        referral.compensationCompletedAt
      ) {
        continue;
      }

      try {
        await compensateReversedReferral(
          payment.organizationId,
          paymentDoc.id
        );
      } catch (error) {
        console.error(
          "Referral compensation recovery failed:",
          {
            paymentReference: paymentDoc.id,
            message: error.message,
          }
        );
      }
    }
  }
);

// --------------------------------------------------
// VERIFIED REFERRAL REWARD RECOVERY
// --------------------------------------------------

exports.recoverQualifiedReferralRewards = onSchedule(
  {
    schedule: "every 15 minutes",
    region: "us-central1",
    timeZone: "Etc/UTC",
  },
  async () => {

    const referralsSnap = await db
      .collection("referrals")
      .where("status", "==", "qualified")
      .limit(100)
      .get();

    for (const referralDoc of referralsSnap.docs) {
      const referral = referralDoc.data();

      if (!referral.qualifyingPaymentReference) {
        continue;
      }

      try {
        await markReferralQualified(
          referralDoc.id,
          referral.qualifyingPaymentReference
        );
      } catch (error) {
        console.error(
          "Referral reward recovery failed",
          {
            referralId: referralDoc.id,
            message: error.message,
          }
        );
      }
    }
  }
);

module.exports.ensureReferralCode =
  exports.ensureReferralCode;
  module.exports.ensureMemberReferralCode =
  exports.ensureMemberReferralCode;


module.exports.trackReferral =
  exports.trackReferral;
  module.exports.onPendingReferralCreated =
  exports.onPendingReferralCreated;
  module.exports.processPendingReferralLinks =
  exports.processPendingReferralLinks;

module.exports.onSubscriptionActivated =
  exports.onSubscriptionActivated;

module.exports.awardTokens =
  awardTokens;
module.exports.awardMemberPoints =
  awardMemberPoints;

module.exports.markReferralQualified =
  markReferralQualified;
  module.exports.compensateReversedReferral =
  compensateReversedReferral;
  module.exports.processPendingRewards =
  exports.processPendingRewards;
