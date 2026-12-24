// utils/subscription.js
import { useState, useEffect, useCallback } from "react";
import { db } from "../firebase";
import {
  doc, getDoc, setDoc, onSnapshot,
  collection, getDocs
} from "firebase/firestore";
import {
  getPlan, getLimit, planHasFeature,
  LIMITS, TRIAL_PLAN_ID, TRIAL_DAYS
} from "../constants/subscriptionPlans";

// ✅ Subscription lives at the ORGANIZATION level (not per-entity) — a
// church with 3 branches shares one bill, which matches how
// organizationId/entityId are already structured everywhere else in
// this app (members, roles, etc are per-entity; billing is per-org).
const subRef = (organizationId, entityId) =>
  doc(
    db,
    "organizations",
    organizationId,
    "entities",
    entityId,
    "billing",
    "subscription"
  );

// ✅ Seed a free trial the first time an organization has no subscription
// doc at all — same auto-seed pattern as DEFAULT_ROLES in RolesScreen.js.
const seedTrialSubscription = async (
  organizationId,
  entityId
) => {
  const trialEndsAt = new Date();
  trialEndsAt.setDate(trialEndsAt.getDate() + TRIAL_DAYS);

 const payload = {
  planId: TRIAL_PLAN_ID,
  status: "trialing",

  overrides: {
    maxMembers: null,
    maxAdmins: null,
    trialExtensionDays: 0,
  },

  addons: {
    extraMembers: 0,
    extraAdmins: 0,
  },

  waiver: {
    active: false,
    reason: "",
    expiresAt: null,
  },

  trialEndsAt:
    trialEndsAt.toISOString(),

  currentPeriodEnd:
    trialEndsAt.toISOString(),

  createdAt:
    new Date().toISOString(),

  paystackCustomerCode: null,
  paystackSubscriptionCode: null,
};

  await setDoc(
    subRef(
      organizationId,
      entityId
    ),
    payload
  );

  return payload;
};

export function useSubscription(organizationId, entityId) {
  const [subscription, setSubscription] = useState(null);

  // ============================================
// SUBSCRIPTION EXPIRATION TIMER
// ============================================

// Current time used for subscription validation
const [currentTime, setCurrentTime] = useState(
  Date.now()
);

// Recheck subscription validity every minute
useEffect(() => {
  const interval = setInterval(() => {
    setCurrentTime(Date.now());
  }, 60000);

  return () => clearInterval(interval);
}, []);

const [usage, setUsage] = useState({
  members: 0,
  admins: 0
});
  const [loading, setLoading] = useState(true);
  const [planOverrides, setPlanOverrides] =
  useState({});

// ============================================
// REAL-TIME SUBSCRIPTION LISTENER
// ============================================

useEffect(() => {
  let cancelled = false;
  let unsubscribe = null;

  // Reset subscription when switching organizations
  setSubscription(null);
  setLoading(true);

  if (!organizationId || !entityId) {
    setLoading(false);
    return;
  }

  const ref = subRef(organizationId, entityId);

  const initializeSubscription = async () => {
    try {
      const snap = await getDoc(ref);

      if (cancelled) return;

      // Seed trial only if subscription does not exist
      if (!snap.exists()) {
        await seedTrialSubscription(
          organizationId,
          entityId
        );

        if (cancelled) return;
      }

      // Listen for real-time subscription updates
      unsubscribe = onSnapshot(
        ref,

        (snapshot) => {
          if (cancelled) return;

          setSubscription(
            snapshot.exists()
              ? snapshot.data()
              : null
          );

          setLoading(false);
        },

        (error) => {
          if (cancelled) return;

          console.log(
            "❌ Subscription listener error:",
            error
          );

          setSubscription(null);
          setLoading(false);
        }
      );
    } catch (error) {
      if (cancelled) return;

      console.log(
        "❌ Subscription initialization error:",
        error
      );

      setSubscription(null);
      setLoading(false);
    }
  };

  initializeSubscription();

  return () => {
    cancelled = true;

    if (unsubscribe) {
      unsubscribe();
    }
  };
}, [organizationId, entityId]);

  // ✅ Live usage counts — what limits actually check against
  const loadUsage = useCallback(async () => {
  if (!organizationId || !entityId) return;

  try {
    const membersSnap = await getDocs(
      collection(
        db,
        "organizations",
        organizationId,
        "entities",
        entityId,
        "members"
      )
    );

    const admins = membersSnap.docs.filter(d =>
      (d.data().permissions || []).includes("manage_members")
    ).length;

    setUsage({
      members: membersSnap.size,
      admins,
    });

  } catch (e) {
    console.log("❌ Load usage error:", e);
  }
}, [organizationId, entityId]);

  useEffect(() => { loadUsage(); }, [loadUsage]);
  useEffect(() => {

  const loadPlanOverrides =
    async () => {

      try {

        const snap = await getDoc(
          doc(
            db,
            "platform",
            "subscriptionSettings"
          )
        );

        if (!snap.exists()) {
          return;
        }

        setPlanOverrides(
          snap.data().plans || {}
        );

      } catch (e) {

        console.log(
          "❌ loadPlanOverrides:",
          e
        );

      }
    };

  loadPlanOverrides();

}, []);

 const planId =
  subscription?.planId || "free";

// ============================================
// BASE PLAN AND PLAN OVERRIDES
// ============================================

const basePlan = getPlan(planId);

const override = planOverrides?.[planId];

const configuredPlan = override
  ? {
      ...basePlan,

      price:
        override.price ?? basePlan.price,

      limits: {
        ...basePlan.limits,

        maxMembers:
          override.maxMembers ??
          basePlan.limits?.maxMembers,

        maxAdmins:
          override.maxAdmins ??
          basePlan.limits?.maxAdmins,
      },
    }
  : basePlan;

 // ============================================
// SUBSCRIPTION EXPIRATION VALIDATION
// ============================================

const now = currentTime;

// Safely validate expiration dates
const isValidFutureDate = (date) => {
  if (!date) return false;

  const timestamp =
    typeof date?.toMillis === "function"
      ? date.toMillis()
      : new Date(date).getTime();

  return (
    Number.isFinite(timestamp) &&
    timestamp > now
  );
};

// Check whether an approved waiver is valid
const hasValidWaiver =
  subscription?.waiver?.active === true &&
  isValidFutureDate(
    subscription?.waiver?.expiresAt
  );

// Trial expiration
const isTrialExpired =
  subscription?.status === "trialing" &&
  !isValidFutureDate(
    subscription?.trialEndsAt
  );

// Cancellation expiration
const isCanceledAndExpired =
  (
    subscription?.status === "canceled" ||
    subscription?.cancelAtPeriodEnd === true
  ) &&
  !isValidFutureDate(
    subscription?.currentPeriodEnd
  );

// Paid subscription expiration
const isSubscriptionExpired =
  subscription?.status === "active" &&
  !isValidFutureDate(
    subscription?.currentPeriodEnd
  ) &&
  !hasValidWaiver;


// --------------------------------------------------
// PAYMENT RECONCILIATION ACCESS PROTECTION
// --------------------------------------------------

const paymentReviewRequired =
  subscription?.status === "payment_review" ||
  subscription?.paymentReconciliationRequired === true;


// ============================================
// EFFECTIVE SUBSCRIPTION ACCESS
// ============================================

// Determine whether subscription is valid
const isActive =
  (
    (
      subscription?.status === "active" &&
      (
        isValidFutureDate(
          subscription?.currentPeriodEnd
        ) ||
        hasValidWaiver
      )
    ) ||
    (
      subscription?.status === "trialing" &&
      !isTrialExpired
    ) ||
    (
      subscription?.status === "canceled" &&
      !isCanceledAndExpired
    )
 ) &&
!isCanceledAndExpired &&
!isSubscriptionExpired &&
!paymentReviewRequired;

// Automatically downgrade expired subscriptions
const effectivePlanId =
  isActive ? planId : "free";


  // ============================================
// EFFECTIVE PLAN LIMITS
// ============================================

// Expired subscriptions must use Free-plan limits
const plan = isActive
  ? configuredPlan
  : getPlan("free");



// ============================================
// REMAINING TRIAL DAYS
// ============================================

const trialEndTimestamp =
  typeof subscription?.trialEndsAt?.toMillis === "function"
    ? subscription.trialEndsAt.toMillis()
    : subscription?.trialEndsAt
      ? new Date(subscription.trialEndsAt).getTime()
      : NaN;

const daysLeftInTrial =
  Number.isFinite(trialEndTimestamp)
    ? Math.max(
        0,
        Math.ceil(
          (trialEndTimestamp - currentTime) / 86400000
        )
      )
    : 0;

  const hasFeature = (feature) =>
    isActive && !isTrialExpired && planHasFeature(effectivePlanId, feature);

 const checkLimit = (limitKey, usageKey) => {
// Premium overrides and add-ons apply
// only while the subscription is valid.

const overrides = isActive
  ? subscription?.overrides || {}
  : {};

const addons = isActive
  ? subscription?.addons || {}
  : {};

 let limit =
  plan.limits?.[limitKey];

  if (
    limitKey === LIMITS.MAX_MEMBERS
  ) {

    if (
      overrides.maxMembers !== null &&
      overrides.maxMembers !== undefined
    ) {
      limit = overrides.maxMembers;
    } else {
      limit =
        limit === null
          ? null
          : limit +
            (addons.extraMembers || 0);
    }

  }

  if (
    limitKey === LIMITS.MAX_ADMINS
  ) {

    if (
      overrides.maxAdmins !== null &&
      overrides.maxAdmins !== undefined
    ) {
      limit = overrides.maxAdmins;
    } else {
      limit =
        limit === null
          ? null
          : limit +
            (addons.extraAdmins || 0);
    }

  }

  const used =
    usage[usageKey] ?? 0;

  return {
    limit,
    used,
    isUnlimited: limit === null,
    isAtLimit:
      limit !== null &&
      used >= limit,
    remaining:
      limit === null
        ? null
        : Math.max(
            0,
            limit - used
          ),
  };
};

  return {
  subscription,
  plan,
  planOverrides,
  planId: effectivePlanId,

// Return the actual effective subscription status
status:
  (
    isTrialExpired ||
    isCanceledAndExpired ||
    isSubscriptionExpired
  )
    ? "expired"
    : subscription?.status || "free",


  isActive,
  isTrialExpired,
  daysLeftInTrial,
  usage,
  loading,
  hasFeature,
  membersLimit: checkLimit(LIMITS.MAX_MEMBERS, "members"),
  adminsLimit: checkLimit(LIMITS.MAX_ADMINS, "admins"),
  refreshUsage: loadUsage,
};
}