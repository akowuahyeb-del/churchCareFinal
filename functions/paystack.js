// functions/paystack.js
// Paystack payment initialization for ChurchCare.
// Test environment only until payment verification is implemented.

const {
  onCall,
  onRequest,
  HttpsError,
} = require("firebase-functions/v2/https");
const { defineSecret } = require("firebase-functions/params");
const { getFirestore } = require("firebase-admin/firestore");
const {
  randomUUID,
  createHmac,
  timingSafeEqual,
} = require("crypto");

const db = getFirestore();
const {
  markReferralQualified,
  compensateReversedReferral,
} = require("./referrals");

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
// SHARED SUBSCRIPTION ACTIVATION
// --------------------------------------------------

async function applyVerifiedPayment(reference, transaction) {

  const paymentRef = db
    .collection("paystackPayments")
    .doc(reference);

  const result = await db.runTransaction(async (tx) => {

    const paymentSnap = await tx.get(paymentRef);

    if (!paymentSnap.exists) {
      throw new Error("Payment record not found");
    }

    const payment = paymentSnap.data();

    // Never apply the same payment twice.
   if (payment.status === "applied") {
  if (
    payment.refundedAt ||
    payment.reversedAt ||
    payment.reconciliationRequired === true ||
    transaction?.status !== "success" ||
    transaction?.reference !== reference ||
    String(transaction?.id) !==
      String(payment.paystackTransactionId)
  ) {
    throw new Error(
      "Applied payment requires financial reconciliation"
    );
  }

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
  throw new Error(
    "Payment is not eligible for activation"
  );
}

    // Validate the transaction against the stored
    // server-generated payment record.
    const validPayment =
      transaction?.domain === payment.environment &&
      transaction?.status === "success" &&
      transaction?.reference === reference &&
      transaction?.amount === payment.amount &&
      transaction?.currency === payment.currency &&
      transaction?.customer?.email?.toLowerCase() ===
        payment.email?.toLowerCase() &&
      transaction?.id != null;

    if (!validPayment) {
      throw new Error(
        "Verified transaction does not match payment record"
      );
    }

    const subscriptionRef = db
      .collection("organizations")
      .doc(payment.organizationId)
      .collection("entities")
      .doc(payment.entityId)
      .collection("billing")
      .doc("subscription");

    const subscriptionSnap = await tx.get(subscriptionRef);

    const subscription = subscriptionSnap.exists
      ? subscriptionSnap.data()
      : {};

      // --------------------------------------------------
// PAYMENT ORDERING PROTECTION
// --------------------------------------------------

// A previously applied payment with a different plan
// requires reconciliation before changing plans.

const existingPaymentReference =
  subscription.paymentReference || null;

const existingPlanId =
  subscription.planId || null;

if (
  existingPaymentReference &&
  existingPaymentReference !== reference &&
  existingPlanId &&
  existingPlanId !== payment.planId &&
  subscription.status === "active"
) {

  tx.update(paymentRef, {
    status: "reconciliation_required",
    reconciliationReason: "conflicting_subscription_plan",
    conflictingPaymentReference: existingPaymentReference,
    reconciliationRequestedAt: new Date().toISOString(),
    paystackTransactionId: String(transaction.id),
  });

 return {
  success: true,
  verified: true,
  subscriptionActivated: false,
  reconciliationRequired: true,
  paymentReference: reference,
  reason: "conflicting_subscription_plan",
};
}
    const now = new Date();

    const billingPeriod = calculateNextBillingPeriod(
      subscription,
      now
    );

  tx.set(
  subscriptionRef,
  {
    planId: payment.planId,
    status: "active",

    currentPeriodStart: billingPeriod.currentPeriodStart,
    currentPeriodEnd: billingPeriod.currentPeriodEnd,

    cancelAtPeriodEnd: false,

    paymentProvider: "paystack",
    paymentReference: reference,

    // Clear payment-review restrictions only
    // after this new payment is verified.
    paymentReconciliationRequired: false,
    paymentReconciliationReason: null,
    paymentReconciliationRequestedAt: null,
    paymentReviewStartedAt: null,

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
  organizationId: payment.organizationId,
  planId: payment.planId,
  currentPeriodEnd: billingPeriod.currentPeriodEnd,
};

   });


  // Qualify referrals only after the payment
  // and subscription transaction has committed.

  if (
    result.subscriptionActivated === true &&
    result.alreadyApplied !== true &&
    result.reconciliationRequired !== true
  ) {
    try {
      await markReferralQualified(
        result.organizationId,
        reference
      );
    } catch (error) {
      console.error(
        "Referral qualification failed:",
        {
          reference,
          message: error.message,
        }
      );
    }
  }

  return result;
}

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


if (
  payment.status !== "pending" &&
  payment.status !== "verified" &&
  payment.status !== "applied"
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
  if (
    payment.status === "applied" &&
    transaction?.status === "reversed" &&
    transaction?.reference === reference &&
    transaction?.domain === payment.environment &&
    String(transaction?.id) ===
      String(payment.paystackTransactionId)
  ) {
   await flagPaymentForReconciliation(
  reference,
  "paystack_transaction_reversed",
  true
);

    // Compensate referral rewards only after
// the confirmed reversal is recorded.

try {
  await compensateReversedReferral(
    payment.organizationId,
    reference
  );
} catch (error) {
  console.error(
    "Referral compensation requires recovery:",
    {
      reference,
      message: error.message,
    }
  );
}

    return {
      success: false,
      verified: false,
      reversed: true,
      reconciliationRequired: true,
      message: "Payment reversed; financial reconciliation required",
    };
  }

  return {
    success: false,
    verified: false,
    message: "Payment has not been successfully verified",
  };
}

return await applyVerifiedPayment(reference, transaction);
  }
);

// --------------------------------------------------
// PAYMENT REVERSAL RECONCILIATION
// --------------------------------------------------

async function flagPaymentForReconciliation(
  reference,
  reason,
  confirmedReversal = false
) {
  const paymentRef = db
    .collection("paystackPayments")
    .doc(reference);

  return db.runTransaction(async (tx) => {
    const paymentSnap = await tx.get(paymentRef);

    if (!paymentSnap.exists) {
      return { found: false };
    }

    const payment = paymentSnap.data();

    if (payment.environment !== "test") {
      throw new Error("Unsupported payment environment");
    }

    const referralRef = db
      .collection("referrals")
      .doc(payment.organizationId);

    const subscriptionRef = db
      .collection("organizations")
      .doc(payment.organizationId)
      .collection("entities")
      .doc(payment.entityId)
      .collection("billing")
      .doc("subscription");

    // All reads must precede transaction writes.
    const [referralSnap, subscriptionSnap] =
      await Promise.all([
        tx.get(referralRef),
        tx.get(subscriptionRef),
      ]);

    const now = new Date().toISOString();

const alreadyReversed =
  payment.status === "reversed" ||
  Boolean(payment.reversedAt);

const shouldMarkReversed =
  confirmedReversal === true || alreadyReversed;

tx.update(paymentRef, {
  status: shouldMarkReversed
    ? "reversed"
    : "reconciliation_required",

  reconciliationRequired: true,

  reconciliationReason: reason,

  reconciliationRequestedAt:
    payment.reconciliationRequestedAt || now,

  ...(shouldMarkReversed
    ? {
        reversedAt: payment.reversedAt || now,
      }
    : {}),
});
    if (
      referralSnap.exists &&
      referralSnap.data().qualifyingPaymentReference ===
        reference
    ) {
      tx.update(referralRef, {
        reconciliationRequired: true,
        rewardReviewRequired: true,
        rewardReviewReason: reason,
        rewardReviewRequestedAt: now,
      });
    }

  if (
  subscriptionSnap.exists &&
  subscriptionSnap.data().paymentReference === reference
) {
  const subscription = subscriptionSnap.data();

  const updates = {
    paymentReconciliationRequired: true,
    paymentReconciliationReason: reason,
    paymentReconciliationRequestedAt: now,
  };

  // Restrict access only when the payment supporting
  // the current subscription is confirmed reversed.
  if (
    confirmedReversal === true &&
    subscription.status === "active"
  ) {
    updates.status = "payment_review";
    updates.paymentReviewStartedAt = now;
  }

  tx.update(subscriptionRef, updates);
}

    return {
      found: true,
      organizationId: payment.organizationId,
      paymentReference: reference,
      reconciliationRequired: true,
    };
  });
}
// --------------------------------------------------
// PAYSTACK WEBHOOK
// --------------------------------------------------
// Receives authenticated Paystack notifications.
// Does not activate subscriptions directly.
// Payment application will use the shared
// verification and activation function.
// --------------------------------------------------

exports.paystackWebhook = onRequest(
  {
    region: "us-central1",
    secrets: [PAYSTACK_SECRET_KEY],
    cors: false,
  },
  async (req, res) => {

    if (req.method !== "POST") {
      res.status(405).send("Method not allowed");
      return;
    }

    try {

      // --------------------------------------------------
      // VERIFY PAYSTACK SIGNATURE
      // --------------------------------------------------

      const signature = req.headers["x-paystack-signature"];

      if (
        typeof signature !== "string" ||
        !/^[a-f0-9]{128}$/i.test(signature)
      ) {
        res.status(401).send("Invalid signature");
        return;
      }

      const rawBody = req.rawBody;

      if (!Buffer.isBuffer(rawBody)) {
        res.status(400).send("Missing request body");
        return;
      }

      const expectedSignature = createHmac(
        "sha512",
        PAYSTACK_SECRET_KEY.value()
      )
        .update(rawBody)
        .digest("hex");

      const validSignature = timingSafeEqual(
        Buffer.from(signature, "hex"),
        Buffer.from(expectedSignature, "hex")
      );

      if (!validSignature) {
        res.status(401).send("Unauthorized");
        return;
      }

      // --------------------------------------------------
      // READ VERIFIED WEBHOOK EVENT
      // --------------------------------------------------

      const event = JSON.parse(rawBody.toString("utf8"));
      // --------------------------------------------------
// REFUND RECONCILIATION
// --------------------------------------------------

if (event.event === "refund.processed") {
  const refund = event.data || {};

  const reference =
    refund.transaction?.reference ||
    refund.transaction_reference;

  if (
    typeof reference !== "string" ||
    !/^CC-[a-f0-9-]{36}$/i.test(reference)
  ) {
    res.status(200).send("Unmatched refund");
    return;
  }

  const paymentRef = db
    .collection("paystackPayments")
    .doc(reference);

  const paymentSnap = await paymentRef.get();

  if (!paymentSnap.exists) {
    res.status(200).send("Payment not registered");
    return;
  }

  const payment = paymentSnap.data();

  // Validate the original transaction identity.
  if (
    !payment.paystackTransactionId ||
    String(refund.transaction?.id) !==
      String(payment.paystackTransactionId)
  ) {
    res.status(400).send("Refund transaction mismatch");
    return;
  }

  if (
    refund.domain !== payment.environment ||
    refund.currency !== payment.currency ||
    !Number.isSafeInteger(refund.amount) ||
    refund.amount <= 0 ||
    refund.amount > payment.amount
  ) {
    res.status(400).send("Refund details mismatch");
    return;
  }

  // Partial refunds require manual financial review.
  const fullRefund = refund.amount === payment.amount;
await flagPaymentForReconciliation(
  reference,
  fullRefund
    ? "paystack_full_refund"
    : "paystack_partial_refund",
  fullRefund
);

// Only full refunds trigger automatic compensation.
// Partial refunds remain pending financial review.
if (fullRefund) {
  try {
    await compensateReversedReferral(
      payment.organizationId,
      reference
    );
  } catch (error) {
    console.error(
      "Full refund compensation requires recovery:",
      {
        reference,
        message: error.message,
      }
    );
  }
}

res.status(200).json({
  success: true,
  reconciliationRequired: true,
});

return;
}

      if (event.event !== "charge.success") {
        res.status(200).send("Event ignored");
        return;
      }

      const reference = event.data?.reference;

      if (
        typeof reference !== "string" ||
        !/^CC-[a-f0-9-]{36}$/i.test(reference)
      ) {
        res.status(200).send("Unknown payment reference");
        return;
      }

      // --------------------------------------------------
      // FIND EXISTING CHURCHCARE PAYMENT
      // --------------------------------------------------

      const paymentRef = db
        .collection("paystackPayments")
        .doc(reference);

      const paymentSnap = await paymentRef.get();

      if (!paymentSnap.exists) {
        console.warn(
          "Paystack webhook: unknown payment",
          reference
        );

        res.status(200).send("Payment not registered");
        return;
      }

      const payment = paymentSnap.data();

      if (payment.environment !== "test") {
        res.status(200).send("Unsupported environment");
        return;
      }

      if (payment.status === "applied") {
        res.status(200).send("Already processed");
        return;
      }

      // --------------------------------------------------
      // PAYMENT VALIDATION
      // --------------------------------------------------

      const transaction = event.data;

      const validPayment =
        transaction?.domain === payment.environment &&
        transaction?.status === "success" &&
        transaction?.reference === reference &&
        transaction?.amount === payment.amount &&
        transaction?.currency === payment.currency &&
        transaction?.customer?.email?.toLowerCase() ===
          payment.email?.toLowerCase();

      if (!validPayment) {
        console.error(
          "Paystack webhook payment mismatch",
          reference
        );

        res.status(400).send("Payment validation failed");
        return;
      }

// --------------------------------------------------
// INDEPENDENT PAYSTACK VERIFICATION
// --------------------------------------------------

const verifyResponse = await fetch(
  `https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`,
  {
    method: "GET",
    headers: {
      Authorization: `Bearer ${PAYSTACK_SECRET_KEY.value()}`,
    },
    signal: AbortSignal.timeout(20000),
  }
);

if (!verifyResponse.ok) {
  throw new Error("Paystack verification request failed");
}

const verificationResult = await verifyResponse.json();

if (
  verificationResult.status !== true ||
  !verificationResult.data
) {
  throw new Error("Invalid Paystack verification response");
}

// Apply only the transaction independently
// confirmed by Paystack's verification API.

const result = await applyVerifiedPayment(
  reference,
  verificationResult.data
);

// --------------------------------------------------
// RECORD WEBHOOK RECEIPT
// --------------------------------------------------

await paymentRef.set(
  {
    webhookReceivedAt: new Date().toISOString(),
    webhookEvent: event.event,
    webhookTransactionId: String(transaction.id),
  },
  { merge: true }
);

// --------------------------------------------------
// ACKNOWLEDGE WEBHOOK
// --------------------------------------------------

res.status(200).json({
  success: true,
  subscriptionActivated:
    result.subscriptionActivated === true,
  alreadyApplied:
    result.alreadyApplied === true,
  reconciliationRequired:
    result.reconciliationRequired === true,
});

} catch (error) {

  console.error(
    "Paystack webhook processing error",
    error
  );

  res.status(500).send(
    "Webhook processing failed"
  );

}

  }
);
