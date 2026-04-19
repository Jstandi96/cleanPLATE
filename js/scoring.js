/**
 * cleanPLATE — Scoring Engine
 * 
 * This is the brain of the app. It takes raw inspection data and produces
 * the cleanPLATE composite score and tier for each restaurant.
 *
 * SCORING METHODOLOGY
 * ───────────────────
 * Raw inspection scores from county health departments are on a 0–100 scale.
 * cleanPLATE builds a WEIGHTED COMPOSITE score that accounts for:
 *
 *   1. Recency weighting   — recent inspections count more than old ones
 *   2. Trend adjustment    — improving restaurants score higher; declining ones lower
 *   3. Critical violation  — presence of critical violations applies a penalty
 *   4. Repeat violation    — same violation appearing across inspections adds penalty
 *   5. Result modifier     — pass/conditional/fail adjusts the baseline
 *
 * The composite is then mapped to one of six cleanPLATE tiers.
 */

const ScoringEngine = (() => {

  // ─── CONFIGURATION ─────────────────────────────────────────────────────────

  const CONFIG = {
    // How many most-recent inspections to consider
    maxInspectionsConsidered: 5,

    // Recency weights — most recent inspection gets highest weight
    // Array index 0 = most recent, 1 = second-most-recent, etc.
    recencyWeights: [0.50, 0.30, 0.15, 0.04, 0.01],

    // Penalty per critical violation (uncorrected)
    criticalViolationPenalty: 6,

    // Penalty per critical violation (corrected on-site)
    criticalViolationCorrectedPenalty: 2,

    // Penalty per major violation (uncorrected)
    majorViolationPenalty: 3,

    // Penalty per major violation (corrected on-site)
    majorViolationCorrectedPenalty: 1,

    // Additional penalty for a repeat violation (same category, consecutive inspections)
    repeatViolationPenalty: 2,

    // Result modifiers applied to each inspection's weighted score
    resultModifiers: {
      pass: 1.00,
      conditional: 0.90,
      fail: 0.75
    },

    // Trend bonus/penalty range (+/- applied to final score)
    maxTrendAdjustment: 5,

    // Score cap
    minScore: 0,
    maxScore: 100
  };

  // ─── TIER DEFINITIONS ──────────────────────────────────────────────────────

  const TIERS = [
    {
      id: "pristine",
      label: "Pristine plate",
      min: 96, max: 100,
      color: "#1D9E75",
      bg: "#E1F5EE",
      textColor: "#0F6E56",
      description: "Exceptional food safety standards. This restaurant consistently goes above and beyond.",
      icon: "✦"
    },
    {
      id: "clean",
      label: "Clean plate",
      min: 81, max: 95,
      color: "#639922",
      bg: "#EAF3DE",
      textColor: "#3B6D11",
      description: "Well above average. Minor issues corrected quickly. Reliable choice.",
      icon: "●"
    },
    {
      id: "good",
      label: "Good plate",
      min: 71, max: 80,
      color: "#BA7517",
      bg: "#FAEEDA",
      textColor: "#854F0B",
      description: "Meets standards but has had some violations. Worth being aware of.",
      icon: "◆"
    },
    {
      id: "plain",
      label: "Plain plate",
      min: 61, max: 70,
      color: "#D85A30",
      bg: "#FAECE7",
      textColor: "#993C1D",
      description: "Below average. Multiple violations recorded. Proceed with caution.",
      icon: "▲"
    },
    {
      id: "risky",
      label: "Risky plate",
      min: 51, max: 60,
      color: "#E24B4A",
      bg: "#FCEBEB",
      textColor: "#A32D2D",
      description: "Significant food safety concerns. History of violations and/or conditional passes.",
      icon: "!"
    },
    {
      id: "runaway",
      label: "Runaway plate",
      min: 0, max: 50,
      color: "#A32D2D",
      bg: "#FCEBEB",
      textColor: "#791F1F",
      description: "Serious and ongoing food safety failures. Run the other way.",
      icon: "✕"
    }
  ];

  // ─── HELPERS ───────────────────────────────────────────────────────────────

  function clamp(val, min, max) {
    return Math.min(max, Math.max(min, val));
  }

  /**
   * Sort inspections newest-first using ISO date strings
   */
  function sortByDateDesc(inspections) {
    return [...inspections].sort((a, b) => new Date(b.date) - new Date(a.date));
  }

  /**
   * Calculate days elapsed since a date string (YYYY-MM-DD)
   */
  function daysSince(dateStr) {
    const then = new Date(dateStr);
    const now = new Date();
    return Math.floor((now - then) / (1000 * 60 * 60 * 24));
  }

  /**
   * Detect repeat violations across consecutive inspections.
   * Returns a Set of violation categories that appear in 2+ of the last 3 inspections.
   */
  function detectRepeatViolations(inspections) {
    const recent = inspections.slice(0, 3);
    const categoryCounts = {};
    for (const insp of recent) {
      const seen = new Set();
      for (const v of insp.violations) {
        if (!seen.has(v.category)) {
          categoryCounts[v.category] = (categoryCounts[v.category] || 0) + 1;
          seen.add(v.category);
        }
      }
    }
    return new Set(Object.entries(categoryCounts)
      .filter(([_, count]) => count >= 2)
      .map(([cat]) => cat));
  }

  /**
   * Score a single inspection, applying violation penalties and result modifier.
   * Returns a number 0–100.
   */
  function scoreInspection(inspection, repeatCategories) {
    let score = inspection.rawScore;

    // Apply result modifier
    const modifier = CONFIG.resultModifiers[inspection.result] ?? 1.0;
    score *= modifier;

    // Violation penalties (applied after modifier so they stack correctly)
    let penaltyTotal = 0;
    const countedCategories = new Set();

    for (const v of inspection.violations) {
      if (v.severity === "critical") {
        penaltyTotal += v.corrected
          ? CONFIG.criticalViolationCorrectedPenalty
          : CONFIG.criticalViolationPenalty;
      } else if (v.severity === "major") {
        penaltyTotal += v.corrected
          ? CONFIG.majorViolationCorrectedPenalty
          : CONFIG.majorViolationPenalty;
      }
      // Repeat violation extra penalty (once per category per inspection)
      if (repeatCategories.has(v.category) && !countedCategories.has(v.category)) {
        penaltyTotal += CONFIG.repeatViolationPenalty;
        countedCategories.add(v.category);
      }
    }

    score -= penaltyTotal;
    return clamp(score, CONFIG.minScore, CONFIG.maxScore);
  }

  /**
   * Calculate trend direction from a list of scores (newest first).
   * Returns a number between -5 and +5.
   */
  function calculateTrend(scores) {
    if (scores.length < 2) return 0;

    // Simple linear regression slope across the inspections (oldest to newest)
    const reversed = [...scores].reverse();
    const n = reversed.length;
    let sumX = 0, sumY = 0, sumXY = 0, sumX2 = 0;
    for (let i = 0; i < n; i++) {
      sumX += i;
      sumY += reversed[i];
      sumXY += i * reversed[i];
      sumX2 += i * i;
    }
    const slope = (n * sumXY - sumX * sumY) / (n * sumX2 - sumX * sumX);

    // Map slope to -5 / +5 range (slope of ~2pts per inspection = max adjustment)
    const adjustment = clamp(slope * 2, -CONFIG.maxTrendAdjustment, CONFIG.maxTrendAdjustment);
    return Math.round(adjustment * 10) / 10;
  }

  // ─── MAIN SCORING FUNCTION ─────────────────────────────────────────────────

  /**
   * Compute the cleanPLATE composite score for one restaurant.
   *
   * @param {Object} restaurant — a restaurant object from restaurants.js
   * @returns {Object} ScoreResult
   */
  function scoreRestaurant(restaurant) {
    const inspections = sortByDateDesc(restaurant.inspections);
    const considered = inspections.slice(0, CONFIG.maxInspectionsConsidered);

    if (considered.length === 0) {
      return {
        restaurantId: restaurant.id,
        compositeScore: null,
        tier: null,
        breakdown: null,
        error: "No inspection data available"
      };
    }

    const repeatCategories = detectRepeatViolations(considered);
    const weights = CONFIG.recencyWeights;

    // Score each inspection individually
    const inspectionScores = considered.map((insp, i) => ({
      inspectionId: insp.id,
      date: insp.date,
      rawScore: insp.rawScore,
      adjustedScore: scoreInspection(insp, repeatCategories),
      weight: weights[i] ?? 0.01,
      result: insp.result,
      violationCount: insp.violations.length,
      criticalCount: insp.violations.filter(v => v.severity === "critical").length
    }));

    // Weighted average
    const totalWeight = inspectionScores.reduce((s, x) => s + x.weight, 0);
    const weightedSum = inspectionScores.reduce((s, x) => s + x.adjustedScore * x.weight, 0);
    const baseComposite = weightedSum / totalWeight;

    // Trend adjustment
    const trendAdjustment = calculateTrend(inspectionScores.map(x => x.adjustedScore));
    const compositeScore = clamp(
      Math.round(baseComposite + trendAdjustment),
      CONFIG.minScore,
      CONFIG.maxScore
    );

    // Determine tier
    const tier = TIERS.find(t => compositeScore >= t.min && compositeScore <= t.max) ?? TIERS[TIERS.length - 1];

    // Insight flags
    const hasRecentCritical = inspectionScores[0]?.criticalCount > 0;
    const hasTrend = Math.abs(trendAdjustment) >= 1.5;
    const improving = trendAdjustment >= 1.5;
    const declining = trendAdjustment <= -1.5;
    const repeatViolationsFound = repeatCategories.size > 0;

    return {
      restaurantId: restaurant.id,
      compositeScore,
      tier,
      daysSinceLastInspection: daysSince(inspections[0].date),
      lastInspectionDate: inspections[0].date,
      lastInspectionResult: inspections[0].result,
      inspectionCount: inspections.length,
      breakdown: {
        baseComposite: Math.round(baseComposite * 10) / 10,
        trendAdjustment,
        inspectionScores,
        repeatViolationCategories: [...repeatCategories]
      },
      insights: {
        hasRecentCritical,
        improving,
        declining,
        hasTrend,
        repeatViolationsFound,
        totalCurrentViolations: inspections[0]?.violations?.length ?? 0,
        currentCriticalViolations: inspections[0]?.violations?.filter(v => v.severity === "critical").length ?? 0
      }
    };
  }

  /**
   * Score all restaurants in a dataset.
   *
   * @param {Array} restaurantArray — array from OREGON_DB
   * @returns {Array} array of ScoreResult objects, sorted by compositeScore descending
   */
  function scoreAll(restaurantArray) {
    return restaurantArray
      .map(r => ({ restaurant: r, result: scoreRestaurant(r) }))
      .sort((a, b) => (b.result.compositeScore ?? 0) - (a.result.compositeScore ?? 0));
  }

  /**
   * Get a human-readable score summary for display in the UI.
   */
  function getSummaryText(scoreResult) {
    const { compositeScore, tier, insights, daysSinceLastInspection } = scoreResult;
    const parts = [];

    if (insights.improving) parts.push("Trending up");
    if (insights.declining) parts.push("Trending down");
    if (insights.hasRecentCritical) parts.push("Critical violation in most recent inspection");
    if (insights.repeatViolationsFound) parts.push(`Repeat violations: ${scoreResult.breakdown.repeatViolationCategories.join(", ")}`);
    if (daysSinceLastInspection > 365) parts.push("Not inspected in over a year");

    return {
      headline: `${compositeScore}% — ${tier.label}`,
      detail: tier.description,
      flags: parts
    };
  }

  /**
   * Filter and sort a scored list by tier group.
   * tierFilter: "all" | "pristine" | "clean" | "good" | "plain" | "risky" | "runaway"
   */
  function filterByTier(scoredList, tierFilter) {
    if (tierFilter === "all") return scoredList;
    return scoredList.filter(item => item.result.tier?.id === tierFilter);
  }

  /**
   * Search across name, city, cuisine, address.
   */
  function search(scoredList, query) {
    const q = query.toLowerCase().trim();
    if (!q) return scoredList;
    return scoredList.filter(({ restaurant }) =>
      restaurant.name.toLowerCase().includes(q) ||
      restaurant.city.toLowerCase().includes(q) ||
      restaurant.cuisine.toLowerCase().includes(q) ||
      restaurant.address.toLowerCase().includes(q) ||
      restaurant.county.toLowerCase().includes(q)
    );
  }

  /**
   * Get analytics summary across all scored restaurants (for admin dashboard).
   */
  function getAnalytics(scoredList) {
    const scores = scoredList.map(x => x.result.compositeScore).filter(Boolean);
    const avg = scores.reduce((a, b) => a + b, 0) / scores.length;

    const tierCounts = {};
    for (const tier of TIERS) tierCounts[tier.id] = 0;
    for (const { result } of scoredList) {
      if (result.tier) tierCounts[result.tier.id]++;
    }

    const atRisk = scoredList.filter(x =>
      x.result.insights?.hasRecentCritical ||
      x.result.tier?.id === "runaway" ||
      x.result.tier?.id === "risky"
    ).length;

    return {
      totalRestaurants: scoredList.length,
      averageScore: Math.round(avg),
      tierBreakdown: tierCounts,
      atRiskCount: atRisk,
      highestScore: Math.max(...scores),
      lowestScore: Math.min(...scores)
    };
  }

  // Public API
  return {
    scoreRestaurant,
    scoreAll,
    getSummaryText,
    filterByTier,
    search,
    getAnalytics,
    TIERS,
    CONFIG
  };

})();

// Export for Node.js / bundler environments
if (typeof module !== 'undefined') module.exports = { ScoringEngine };
