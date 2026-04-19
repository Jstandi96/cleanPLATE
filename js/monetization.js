/**
 * cleanPLATE — Monetization Engine
 *
 * Three revenue streams:
 *
 *   1. CONSUMER PRO SUBSCRIPTION  ($2.99/mo)
 *      Unlocks: inspection trend graphs, score-drop alerts, PDF inspection
 *      reports, history beyond 3 inspections, county comparison tool.
 *
 *   2. VERIFIED PARTNER BADGE  ($49/mo per restaurant)
 *      Restaurants pay to get a "Verified Partner" badge. They CANNOT change
 *      their score — it is always the real calculated score. The badge signals:
 *      "this restaurant has acknowledged their inspection history and committed
 *      to transparency." Includes a response field for the owner to reply to
 *      violations publicly.
 *
 *   3. LOCAL AD SLOTS  (CPM or flat monthly rate)
 *      Ad slots appear in the restaurant detail panel. Priority goes to
 *      food-adjacent advertisers (cooking classes, food tours, grocery
 *      delivery, catering). Minimum spend $150/mo per advertiser.
 *
 * This module handles:
 *   - Determining what a user can access (gating logic)
 *   - Generating Stripe checkout URLs (stub — replace with real Stripe calls)
 *   - Ad rotation and slot management
 *   - Revenue projections and analytics
 */

const MonetizationEngine = (() => {

  // ─── SUBSCRIPTION PLANS ────────────────────────────────────────────────────

  const PLANS = {
    free: {
      id: "free",
      label: "Free",
      price: 0,
      features: {
        viewBasicScore: true,
        viewCurrentTier: true,
        viewMostRecentInspection: true,         // most recent only
        viewFullInspectionHistory: false,
        viewViolationDetail: false,             // blurred after first violation
        viewTrendGraph: false,
        scoreAlerts: false,
        downloadPDF: false,
        countyComparison: false,
        seeAds: true
      }
    },
    pro: {
      id: "pro",
      label: "Pro",
      price: 2.99,
      billingCycle: "monthly",
      stripePriceId: "price_XXXXXXXXXXXXXXXX",  // replace with real Stripe price ID
      features: {
        viewBasicScore: true,
        viewCurrentTier: true,
        viewMostRecentInspection: true,
        viewFullInspectionHistory: true,         // all inspections, all time
        viewViolationDetail: true,
        viewTrendGraph: true,
        scoreAlerts: true,                       // email when tracked restaurant score changes
        downloadPDF: true,                       // official inspection report PDF
        countyComparison: true,
        seeAds: false                            // Pro users see no ads
      }
    }
  };

  // ─── VERIFIED PARTNER PROGRAM ──────────────────────────────────────────────

  const VERIFIED_PARTNER = {
    monthlyFee: 49,
    stripePriceId: "price_YYYYYYYYYYYYYY",       // replace with real Stripe price ID
    benefits: [
      "Verified badge on your listing",
      "Owner response field on inspection violations",
      "Featured placement in search results (after score sort)",
      "Monthly score report emailed to owner",
      "Direct contact form from your listing page"
    ],
    // Verified badge cannot improve score — it's cosmetic + trust signal only
    affectsScore: false
  };

  // ─── AD SLOT DEFINITIONS ───────────────────────────────────────────────────

  const AD_SLOTS = [
    {
      id: "detail-panel-bottom",
      location: "Restaurant detail panel, below inspection history",
      dimensions: "320x80",
      cpm: 4.50,             // cost per 1,000 impressions
      flatMonthlyRate: 150,  // alternative flat rate
      maxAdsPerSlot: 1,
      targetAudiences: ["food", "dining", "local-services"]
    },
    {
      id: "sidebar-banner",
      location: "Left sidebar, below restaurant list",
      dimensions: "300x250",
      cpm: 6.00,
      flatMonthlyRate: 220,
      maxAdsPerSlot: 1,
      targetAudiences: ["food", "dining", "local-services", "health"]
    },
    {
      id: "map-overlay-sponsor",
      location: "Map overlay — 'Sponsored area' highlight",
      dimensions: "N/A (geographic region highlight)",
      cpm: null,
      flatMonthlyRate: 400,
      maxAdsPerSlot: 1,
      targetAudiences: ["neighborhood-business", "real-estate", "tourism"]
    }
  ];

  // ─── SAMPLE ADS (replace with real advertiser database) ──────────────────

  const SAMPLE_ADS = [
    {
      id: "ad-001",
      advertiser: "Portland Food Tours",
      headline: "See Oregon's cleanest kitchens from the inside",
      cta: "Book a Tour",
      url: "https://example.com",
      slot: "detail-panel-bottom",
      cities: ["Portland"],
      active: true
    },
    {
      id: "ad-002",
      advertiser: "Oregon Farmers Market",
      headline: "Skip the restaurant — fresh local produce delivered",
      cta: "Shop Now",
      url: "https://example.com",
      slot: "detail-panel-bottom",
      cities: null,  // statewide
      active: true
    },
    {
      id: "ad-003",
      advertiser: "ServSafe Oregon",
      headline: "Food safety certifications for Oregon restaurants",
      cta: "Get Certified",
      url: "https://example.com",
      slot: "sidebar-banner",
      cities: null,  // statewide
      active: true
    },
    {
      id: "ad-004",
      advertiser: "Bend Culinary School",
      headline: "Learn to cook like a pro — evening classes in Bend",
      cta: "See Schedule",
      url: "https://example.com",
      slot: "detail-panel-bottom",
      cities: ["Bend"],
      active: true
    }
  ];

  // ─── USER SESSION (lightweight, localStorage-backed) ──────────────────────

  function getUser() {
    try {
      const stored = localStorage.getItem("cleanplate_user");
      if (stored) return JSON.parse(stored);
    } catch (_) {}
    return { plan: "free", alerts: [], savedRestaurants: [] };
  }

  function saveUser(user) {
    try {
      localStorage.setItem("cleanplate_user", JSON.stringify(user));
    } catch (_) {}
  }

  function upgradeToPro() {
    // In production: redirect to Stripe checkout
    // const checkoutUrl = `https://checkout.stripe.com/...?price=${PLANS.pro.stripePriceId}`;
    // window.location.href = checkoutUrl;
    const user = getUser();
    user.plan = "pro";
    user.proSince = new Date().toISOString();
    saveUser(user);
    return user;
  }

  function downgradeToFree() {
    const user = getUser();
    user.plan = "free";
    delete user.proSince;
    saveUser(user);
    return user;
  }

  /**
   * Check if the current user can access a specific feature.
   * @param {string} feature — key from PLANS[x].features
   * @returns {boolean}
   */
  function canAccess(feature) {
    const user = getUser();
    const plan = PLANS[user.plan] ?? PLANS.free;
    return plan.features[feature] ?? false;
  }

  /**
   * Add or remove a restaurant from the user's alert list (Pro only).
   * @returns {{ success: boolean, message: string }}
   */
  function toggleAlert(restaurantId) {
    if (!canAccess("scoreAlerts")) {
      return { success: false, message: "Score alerts require cleanPLATE Pro" };
    }
    const user = getUser();
    const idx = user.alerts.indexOf(restaurantId);
    if (idx === -1) {
      user.alerts.push(restaurantId);
    } else {
      user.alerts.splice(idx, 1);
    }
    saveUser(user);
    return { success: true, message: idx === -1 ? "Alert added" : "Alert removed" };
  }

  /**
   * Save/unsave a restaurant for the logged-in user.
   */
  function toggleSaved(restaurantId) {
    const user = getUser();
    const idx = user.savedRestaurants.indexOf(restaurantId);
    if (idx === -1) {
      user.savedRestaurants.push(restaurantId);
    } else {
      user.savedRestaurants.splice(idx, 1);
    }
    saveUser(user);
    return idx === -1;
  }

  function getSavedRestaurants() {
    return getUser().savedRestaurants ?? [];
  }

  // ─── AD SERVING ────────────────────────────────────────────────────────────

  /**
   * Get the best ad for a given slot and city.
   * City-specific ads take priority over statewide ads.
   */
  function getAd(slotId, city = null) {
    if (canAccess("seeAds") === false) return null;  // Pro users see no ads

    const eligible = SAMPLE_ADS.filter(ad =>
      ad.active &&
      ad.slot === slotId &&
      (ad.cities === null || (city && ad.cities.includes(city)))
    );

    if (!eligible.length) {
      // Fall back to statewide ads
      const fallback = SAMPLE_ADS.filter(ad =>
        ad.active && ad.slot === slotId && ad.cities === null
      );
      if (!fallback.length) return null;
      return fallback[Math.floor(Math.random() * fallback.length)];
    }

    // Prefer city-specific
    const citySpecific = eligible.filter(ad => ad.cities !== null);
    const pool = citySpecific.length ? citySpecific : eligible;
    return pool[Math.floor(Math.random() * pool.length)];
  }

  /**
   * Render an ad into an HTML string for injection into the UI.
   */
  function renderAd(slotId, city = null) {
    const ad = getAd(slotId, city);
    if (!ad) return "";

    return `
      <div class="cp-ad-slot" data-ad-id="${ad.id}" style="
        border: 0.5px solid var(--color-border-tertiary);
        border-radius: 8px;
        padding: 12px 14px;
        background: var(--color-background-secondary);
        margin: 12px 0;
      ">
        <div style="font-size:10px; color: var(--color-text-tertiary); margin-bottom:6px; text-transform:uppercase; letter-spacing:0.05em;">
          Sponsored
        </div>
        <div style="font-size:13px; color: var(--color-text-primary); margin-bottom:8px; font-weight:500;">
          ${ad.headline}
        </div>
        <a href="${ad.url}" target="_blank" rel="noopener" style="
          font-size:12px; color:#1D9E75; text-decoration:none; font-weight:500;
        ">${ad.cta} →</a>
      </div>
    `;
  }

  // ─── REVENUE PROJECTIONS ───────────────────────────────────────────────────

  /**
   * Project monthly revenue given user and advertiser estimates.
   * Useful for the admin/investor dashboard.
   *
   * @param {Object} params
   * @param {number} params.totalUsers — total registered users
   * @param {number} params.proConversionRate — 0.0–1.0
   * @param {number} params.verifiedPartners — count of paying restaurant partners
   * @param {number} params.monthlyAdImpressions — total ad impressions/month
   * @param {number} params.avgCPM — average CPM across all slots
   * @returns {Object} revenue breakdown
   */
  function projectRevenue({
    totalUsers = 5000,
    proConversionRate = 0.04,
    verifiedPartners = 25,
    monthlyAdImpressions = 200000,
    avgCPM = 5.00
  } = {}) {
    const proRevenue = Math.round(totalUsers * proConversionRate * PLANS.pro.price);
    const verifiedRevenue = verifiedPartners * VERIFIED_PARTNER.monthlyFee;
    const adRevenue = Math.round((monthlyAdImpressions / 1000) * avgCPM);
    const total = proRevenue + verifiedRevenue + adRevenue;

    return {
      proSubscriptions: {
        users: Math.round(totalUsers * proConversionRate),
        revenue: proRevenue
      },
      verifiedPartners: {
        count: verifiedPartners,
        revenue: verifiedRevenue
      },
      advertising: {
        impressions: monthlyAdImpressions,
        revenue: adRevenue
      },
      totalMonthlyRevenue: total,
      annualizedRevenue: total * 12
    };
  }

  // Public API
  return {
    PLANS,
    VERIFIED_PARTNER,
    AD_SLOTS,
    getUser,
    canAccess,
    upgradeToPro,
    downgradeToFree,
    toggleAlert,
    toggleSaved,
    getSavedRestaurants,
    renderAd,
    getAd,
    projectRevenue
  };

})();

if (typeof module !== 'undefined') module.exports = { MonetizationEngine };
