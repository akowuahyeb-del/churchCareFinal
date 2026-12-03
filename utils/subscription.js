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
const [usage, setUsage] = useState({
  members: 0,
  admins: 0
});
  const [loading, setLoading] = useState(true);
  const [planOverrides, setPlanOverrides] =
  useState({});


  // ✅ Real-time — an upgrade/downgrade or a webhook-driven status change
  // (e.g. payment failed → past_due) reflects everywhere instantly,
  // without anyone needing to reopen the app.
  useEffect(() => {
    if (!organizationId || !entityId) return;

    const ref = subRef(
  organizationId,
  entityId
);
    let unsub;

   const init = async () => {
  const ref = subRef(
    organizationId,
    entityId
  );

  const snap = await getDoc(ref);

  if (!snap.exists()) {
    await seedTrialSubscription(
      organizationId,
      entityId
    );
  }

  unsub = onSnapshot(ref, (s) => {
    setSubscription(
      s.exists() ? s.data() : null
    );

    setLoading(false);
  });
};

init();

return () => unsub && unsub();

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

const basePlan =
  getPlan(planId);

const override =
  planOverrides?.[planId];

const plan = override
  ? {
      ...basePlan,

      price:
        override.price,

      limits: {
        ...basePlan.limits,

        maxMembers:
          override.maxMembers,

        maxAdmins:
          override.maxAdmins,
      },
    }
  : basePlan;

  // ✅ A trial that's run out behaves like Free until they actually pay —
  // no feature silently stays unlocked forever just because trialing
  // was the status at signup.
const isTrialExpired =
  subscription?.status === "trialing" &&
  subscription?.trialEndsAt &&
  new Date(subscription.trialEndsAt) < new Date();

const isCanceledAndExpired =
  subscription?.cancelAtPeriodEnd === true &&
  subscription?.currentPeriodEnd &&
  new Date(subscription.currentPeriodEnd) <
    new Date();
    const isSubscriptionExpired =
  subscription?.status === "active" &&
  subscription?.currentPeriodEnd &&
  new Date(subscription.currentPeriodEnd) <
    new Date() &&
  !subscription?.waiverApproved &&
  !subscription?.waiver?.active;

const effectivePlanId =
  (
    isTrialExpired ||
    isCanceledAndExpired ||
    isSubscriptionExpired
  )
    ? "free"
    : planId;


 const isActive =
(
  subscription?.status === "active" ||
  subscription?.status === "trialing" ||
  subscription?.status === "canceled"
) &&
!isCanceledAndExpired &&
!isSubscriptionExpired;


  const daysLeftInTrial = subscription?.trialEndsAt
    ? Math.max(0, Math.ceil((new Date(subscription.trialEndsAt) - new Date()) / 86400000))
    : 0;

  const hasFeature = (feature) =>
    isActive && !isTrialExpired && planHasFeature(effectivePlanId, feature);

 const checkLimit = (limitKey, usageKey) => {
  const overrides =
    subscription?.overrides || {};

  const addons =
    subscription?.addons || {};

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


 status:
  (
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