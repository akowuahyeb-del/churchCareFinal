// functions/paystack.js
// Paystack payment initialization for ChurchCare.
// Test environment only until payment verification is implemented.

const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { defineSecret } = require("firebase-functions/params");
const { getFirestore } = require("firebase-admin/firestore");
const { randomUUID } = require("crypto");

const db = getFirestore();

const PAYSTACK_SECRET_KEY = defineSecret("PAYSTACK_SECRET_KEY");

// Trusted server-side prices in Ghana pesewas.
// Keep synchronized with constants/subscriptionPlans.js.
const SUBSCRIPTION_PRICES = Object.freeze({
  basic: 5000,
  pro: 15000,
});

// --------------------------------------------------
// SUBSCRIPTION BILLING PERIOD HELPERS
// --------------------------------------------------

function parseSubscriptionDate(value) {
  if (!value) return null;

  const date =
    typeof value.toDate === "function"
      ? value.toDate()
      : new Date(value);

  return Number.isFinite(date.getTime()) ? date : null;
}

function addCalendarMonth(date) {
  const result = new Date(date);

  const originalDay = result.getUTCDate();

  result.setUTCDate(1);
  result.setUTCMonth(result.getUTCMonth() + 1);

  const lastDay = new Date(
    Date.UTC(
      result.getUTCFullYear(),
      result.getUTCMonth() + 1,
      0
    )
  ).getUTCDate();

  result.setUTCDate(Math.min(originalDay, lastDay));

  return result;
}

function calculateNextBillingPeriod(subscription, now = new Date()) {
  const currentEnd = parseSubscriptionDate(
    subscription?.currentPeriodEnd
  );

  const hasActivePaidPeriod =
    subscription?.status === "active" &&
    currentEnd &&
    currentEnd.getTime() > now.getTime();

  const periodStart = hasActivePaidPeriod
    ? currentEnd
    : now;

  const periodEnd = addCalendarMonth(periodStart);

 return {
  currentPeriodStart: periodStart.toISOString(),
  currentPeriodEnd: periodEnd.toISOString(),
};
}

exports.initPaystackCheckout = onCall(
  {
    region: "us-central1",
    secrets: [PAYSTACK_SECRET_KEY],
  },
  async (request) => {
    if (!request.auth?.uid) {
      throw new HttpsError(
        "unauthenticated",
        "Authentication required"
      );
    }

    const { organizationId, entityId, planId } =
  request.data || {};

   if (
  typeof organizationId !== "string" ||
  !organizationId.trim() ||
  typeof entityId !== "string" ||
  !entityId.trim() ||
  typeof planId !== "string" ||
  !Object.prototype.hasOwnProperty.call(
    SUBSCRIPTION_PRICES,
    planId
  )
) {
  throw new HttpsError(
    "invalid-argument",
    "Invalid organization, entity, or subscription plan"
  );
}

    const orgRef = db
      .collection("organizations")
      .doc(organizationId);

    const orgSnap = await orgRef.get();

    if (!orgSnap.exists) {
      throw new HttpsError(
        "not-found",
        "Organization not found"
      );
    }

    const org = orgSnap.data();
    const entitySnap = await orgRef
  .collection("entities")
  .doc(entityId)
  .get();

if (!entitySnap.exists) {
  throw new HttpsError(
    "not-found",
    "Entity not found"
  );
}
// --------------------------------------------------
// SECURE PAYMENT AUTHORIZATION
// --------------------------------------------------

// Trust Firebase Authentication custom claims,
// not editable Firestore user roles.

const isSuperAdmin =
  request.auth.token?.role === "super_admin";

// Organization registration submitter
// may initialize subscription checkout.

const isSubmitter =
  org.submittedByUid === request.auth.uid;

    if (!isSuperAdmin && !isSubmitter) {
      throw new HttpsError(
        "permission-denied",
        "Not authorized to manage this subscription"
      );
    }

    const email = request.auth.token?.email;

    if (!email || typeof email !== "string") {
      throw new HttpsError(
        "failed-precondition",
        "A verified account email is required"
      );
    }

    if (!request.auth.token?.email_verified) {
      throw new HttpsError(
        "failed-precondition",
        "Verify your email before making payments"
      );
    }

    const amount = SUBSCRIPTION_PRICES[planId];

    const reference = `CC-${randomUUID()}`;

    const paymentRef = db
      .collection("paystackPayments")
      .doc(reference);

  await paymentRef.create({
  organizationId,
  entityId,
  planId,
  amount,
  currency: "GHS",
  billingCycle: "monthly",
  userId: request.auth.uid,
  email,
  status: "initializing",
  environment: "test",
  createdAt: new Date().toISOString(),
});

    try {
      const response = await fetch(
        "https://api.paystack.co/transaction/initialize",
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${PAYSTACK_SECRET_KEY.value()}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            email,
            amount,
            currency: "GHS",
            reference,
          metadata: {
  organizationId,
  entityId,
  planId,
  purpose: "churchcare_subscription",
},
          }),
          signal: AbortSignal.timeout(20000),
        }
      );

      const result = await response.json();

      if (
        !response.ok ||
        result.status !== true ||
        !result.data?.authorization_url ||
        result.data?.reference !== reference
      ) {
        throw new Error("Paystack initialization failed");
      }

      await paymentRef.update({
        status: "pending",
        authorizationUrl: result.data.authorization_url,
        initializedAt: new Date().toISOString(),
      });

      return {
        success: true,
        authorization_url: result.data.authorization_url,
        reference,
      };
    } catch (error) {
      console.error("Paystack checkout initialization failed", {
        reference,
        message: error.message,
      });

      await paymentRef.update({
        status: "initialization_failed",
        failedAt: new Date().toISOString(),
      }).catch((updateError) => {
        console.error(
          "Failed to record initialization error",
          updateError
        );
      });

      throw new HttpsError(
        "unavailable",
        "Unable to initialize payment. Please try again."
      );
    }
  }
);
// --------------------------------------------------
// PAYSTACK PAYMENT VERIFICATION
// --------------------------------------------------

exports.verifyPaystackPayment = onCall(
  {
    region: "us-central1",
    secrets: [PAYSTACK_SECRET_KEY],
  },
  async (request) => {
    if (!request.auth?.uid) {
      throw new HttpsError(
        "unauthenticated",
        "Authentication required"
      );
    }

    const { reference } = request.data || {};

    if (
      typeof reference !== "string" ||
      !/^CC-[a-f0-9-]{36}$/i.test(reference)
    ) {
      throw new HttpsError(
        "invalid-argument",
        "Invalid payment reference"
      );
    }

    const paymentRef = db
      .collection("paystackPayments")
      .doc(reference);

    const paymentSnap = await paymentRef.get();

    if (!paymentSnap.exists) {
      throw new HttpsError(
        "not-found",
        "Payment record not found"
      );
    }

    const payment = paymentSnap.data();

    if (payment.userId !== request.auth.uid) {
      throw new HttpsError(
        "permission-denied",
        "You cannot verify another user's payment"
      );
    }

    if (payment.environment !== "test") {
      throw new HttpsError(
        "failed-precondition",
        "Only test payments are currently supported"
      );
    }


if (payment.status === "applied") {
  return {
    success: true,
    verified: true,
    subscriptionActivated: true,
    alreadyApplied: true,
  };
}


   if (
  payment.status !== "pending" &&
  payment.status !== "verified"
) {
      throw new HttpsError(
        "failed-precondition",
        "Payment is not ready for verification"
      );
    }

    let result;

    try {
      const response = await fetch(
        `https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`,
        {
          method: "GET",
          headers: {
            Authorization: `Bearer ${PAYSTACK_SECRET_KEY.value()}`,
          },
          signal: AbortSignal.timeout(20000),
        }
      );

      result = await response.json();

      if (!response.ok || result.status !== true) {
        throw new Error("Paystack verification request failed");
      }
    } catch (error) {
      console.error("Paystack verification error", {
        reference,
        message: error.message,
      });

      throw new HttpsError(
        "unavailable",
        "Payment verification is temporarily unavailable"
      );
    }

    const transaction = result.data;

    const verified =
  transaction?.domain === payment.environment &&
  transaction?.status === "success" &&
      transaction?.reference === reference &&
      transaction?.amount === payment.amount &&
      transaction?.currency === payment.currency &&
      transaction?.customer?.email?.toLowerCase() ===
        payment.email?.toLowerCase();

    if (!verified) {
      return {
        success: false,
        verified: false,
        message: "Payment has not been successfully verified",
      };
    }

   return db.runTransaction(async (tx) => {
  const latestSnap = await tx.get(paymentRef);

  if (!latestSnap.exists) {
    throw new HttpsError(
      "not-found",
      "Payment record no longer exists"
    );
  }

  const latest = latestSnap.data();

  // Prevent duplicate subscription activation.
  if (latest.status === "applied") {
    return {
      success: true,
      verified: true,
      subscriptionActivated: true,
      alreadyApplied: true,
    };
  }

  if (
    latest.status !== "pending" &&
    latest.status !== "verified"
  ) {
    throw new HttpsError(
      "failed-precondition",
      "Payment is not eligible for activation"
    );
  }

  if (
    latest.userId !== request.auth.uid ||
    latest.amount !== payment.amount ||
    latest.currency !== payment.currency ||
    latest.organizationId !== payment.organizationId ||
    latest.entityId !== payment.entityId ||
    latest.planId !== payment.planId
  ) {
    throw new HttpsError(
      "failed-precondition",
      "Payment record changed during verification"
    );
  }

  const subscriptionRef = db
    .collection("organizations")
    .doc(latest.organizationId)
    .collection("entities")
    .doc(latest.entityId)
    .collection("billing")
    .doc("subscription");

  const subscriptionSnap = await tx.get(subscriptionRef);

  const subscription = subscriptionSnap.exists
    ? subscriptionSnap.data()
    : {};

  const now = new Date();

  const billingPeriod = calculateNextBillingPeriod(
    subscription,
    now
  );

  // Activate subscription and mark payment applied atomically.
  tx.set(
    subscriptionRef,
    {
      planId: latest.planId,
      status: "active",
      currentPeriodStart: billingPeriod.currentPeriodStart,
      currentPeriodEnd: billingPeriod.currentPeriodEnd,
      cancelAtPeriodEnd: false,
      paymentProvider: "paystack",
      paymentReference: reference,
      updatedAt: now.toISOString(),
    },
    { merge: true }
  );

  tx.update(paymentRef, {
    status: "applied",
    verifiedAt: now.toISOString(),
    appliedAt: now.toISOString(),
    paystackTransactionId: String(transaction.id),
    paystackStatus: transaction.status,
  });

  return {
    success: true,
    verified: true,
    subscriptionActivated: true,
    alreadyApplied: false,
    planId: latest.planId,
    currentPeriodEnd: billingPeriod.currentPeriodEnd,
  };
});
  }
);