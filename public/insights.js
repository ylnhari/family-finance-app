/* Family Finance — pure home-screen insights, widget defaults, and monthly snapshot logic.
   No DOM, no DB, no personal data. Loaded after finance-math.js and before app.js,
   and require()-able under Node for unit tests (see tests/insights.test.js). */
"use strict";

const _fm = (typeof module !== "undefined" && module.exports && typeof require === "function")
  ? require("./finance-math.js")
  // In the browser, finance-math.js declares these with `const`, which other
  // scripts can see by name but which are not properties of globalThis.
  : { num, incomeTotalsForYear, expenseTotal, externalHelpTotal, expenseGroupTotals,
      loanState, computeGoldGain, isExternalHelpEntry };

const MAX_SNAPSHOTS = 120;
const EMI_WARNING_THRESHOLD = 0.40;

const HOME_WIDGET_META = [
  { id: "netWorthTrend", label: "Net Worth", description: "Current net worth, monthly change, and snapshot trend" },
  { id: "monthlyCashflow", label: "This Month", description: "In-hand, spent, invested, and left" },
  { id: "spendBySection", label: "Spending by Group", description: "Largest monthly expense groups and the remaining total" },
  { id: "insights", label: "Insights", description: "Up to four plain-language checks from local numbers" },
  { id: "goalsProgress", label: "Goals Progress", description: "Open goals and completion status" },
  { id: "assetAllocation", label: "Asset Allocation", description: "Portfolio holdings and physical gold by class" },
];

const DEFAULT_HOME_WIDGETS = HOME_WIDGET_META.map(w => ({ id: w.id, visible: true }));

function _round2(v) {
  return Math.round((Number(v) || 0) * 100) / 100;
}

function normalizeHomeWidgets(saved) {
  const metaById = Object.fromEntries(HOME_WIDGET_META.map(w => [w.id, w]));
  const out = [];
  const seen = new Set();
  if (Array.isArray(saved)) {
    for (const item of saved) {
      const id = typeof item === "string" ? item : item && item.id;
      if (!id || !metaById[id] || seen.has(id)) continue;
      seen.add(id);
      const visible = typeof item === "object" && item !== null && "visible" in item
        ? Boolean(item.visible)
        : true;
      out.push({ id, visible });
    }
  }
  for (const w of HOME_WIDGET_META) {
    if (!seen.has(w.id)) out.push({ id: w.id, visible: true });
  }
  return out;
}

function currentMonthKey(dateInput) {
  if (typeof dateInput === "string" && /^\d{4}-\d{2}$/.test(dateInput.trim())) {
    return dateInput.trim();
  }
  const d = dateInput instanceof Date ? dateInput : (dateInput ? new Date(dateInput) : new Date());
  if (isNaN(d)) {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
  }
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

function _latestSalaryYear(person) {
  const yrs = (person && person.salaryYears) || [];
  if (!yrs.length) return null;
  return yrs.reduce((mx, y) => (_fm.num(y.year) > _fm.num(mx.year) ? y : mx), yrs[0]);
}

function computeHomeTotals(db) {
  const doc = db || {};
  const settings = doc.settings || {};
  const predefined = settings.predefined || {};
  const groupMeta = predefined.expenseGroupMeta || {};
  const persons = (doc.income && doc.income.persons) || [];

  const inHand = persons.reduce((s, p) => s + _fm.incomeTotalsForYear(_latestSalaryYear(p)).inHand, 0);
  const expenses = doc.expenses || [];
  const pureExpenses = _fm.expenseTotal(expenses, groupMeta);
  const outsideHelp = _fm.externalHelpTotal(expenses, groupMeta);
  const byGroup = _fm.expenseGroupTotals(expenses, groupMeta);

  const loans = doc.loans || [];
  const activeLoans = loans.filter(l => l && l.status !== "closed");
  let emiTotal = 0;
  let liabilities = 0;
  for (const l of activeLoans) {
    const st = _fm.loanState(l);
    emiTotal += st.emi;
    liabilities += st.balance;
  }

  const monthlyInvestments = doc.monthlyInvestments || [];
  const invInHand = monthlyInvestments
    .filter(i => (i && (i.deductedFrom || "IN HAND")) === "IN HAND")
    .reduce((s, i) => s + _fm.num(i.amount), 0);
  const totalMonthlyInvestments = monthlyInvestments.reduce((s, i) => s + _fm.num(i && i.amount), 0);

  const portfolio = doc.portfolio || [];
  let portfolioCurrent = 0;
  let portfolioInvested = 0;
  for (const p of portfolio) {
    portfolioCurrent += _fm.num(p && p.currentValue);
    portfolioInvested += _fm.num(p && p.invested);
  }

  const gold = doc.gold || [];
  const goldValue = gold.reduce((s, g) => s + _fm.num(g && g.grams) * _fm.num(g && g.perGramValue), 0);
  const goldGain = _fm.computeGoldGain(gold);

  const assets = portfolioCurrent + goldValue;
  const netWorth = assets - liabilities;
  const spent = pureExpenses + emiTotal;
  const outflow = spent + invInHand;
  const surplus = inHand - outflow;
  const savings = invInHand + surplus;
  const savingsRate = inHand > 0 ? savings / inHand : 0;

  return {
    earnerCount: persons.length,
    inHand,
    pureExpenses,
    outsideHelp,
    byGroup,
    activeLoanCount: activeLoans.length,
    emiTotal,
    liabilities,
    invInHand,
    totalMonthlyInvestments,
    portfolioCurrent,
    portfolioInvested,
    goldValue,
    goldGain,
    assets,
    netWorth,
    spent,
    outflow,
    surplus,
    savings,
    savingsRate,
  };
}

function topSpendingGroups(byGroup, limit = 6) {
  const maxRows = Math.max(1, Math.floor(_fm.num(limit) || 6));
  const rows = Object.entries(byGroup || {})
    .map(([label, value]) => ({ label: String(label || "Other"), value: Math.max(0, _fm.num(value)) }))
    .filter(row => row.value > 0)
    .sort((a, b) => b.value - a.value || a.label.localeCompare(b.label));
  if (rows.length <= maxRows) return rows;
  return [
    ...rows.slice(0, maxRows),
    { label: "Other", value: rows.slice(maxRows).reduce((sum, row) => sum + row.value, 0), isOther: true },
  ];
}

function computeAssetAllocation(db) {
  const byClass = new Map();
  for (const holding of ((db && db.portfolio) || [])) {
    const label = String((holding && holding.subCategory) || "Other");
    byClass.set(label, (byClass.get(label) || 0) + Math.max(0, _fm.num(holding && holding.currentValue)));
  }
  const goldValue = ((db && db.gold) || [])
    .reduce((sum, row) => sum + Math.max(0, _fm.num(row && row.grams)) * Math.max(0, _fm.num(row && row.perGramValue)), 0);
  if (goldValue > 0) byClass.set("Physical Gold", (byClass.get("Physical Gold") || 0) + goldValue);
  return [...byClass.entries()]
    .map(([label, value]) => ({ label, value }))
    .filter(row => row.value > 0)
    .sort((a, b) => b.value - a.value || a.label.localeCompare(b.label));
}

function computeGoalsProgress(db) {
  const goals = Array.isArray(db && db.goals) ? db.goals : [];
  const doneCount = goals.filter(goal => goal && goal.fulfilled).length;
  const openGoals = goals.filter(goal => goal && !goal.fulfilled)
    .slice()
    .sort((a, b) => String(a.estimatedDate || "2999").localeCompare(String(b.estimatedDate || "2999")));
  return {
    goals,
    doneCount,
    openGoals,
    completionRate: goals.length ? doneCount / goals.length : 0,
    openTarget: openGoals.reduce((sum, goal) => sum + Math.max(0, _fm.num(goal.currentMarketValue || goal.value)), 0),
  };
}

function buildMonthlySnapshot(db, monthOrDate) {
  const t = computeHomeTotals(db);
  const byGroup = {};
  for (const [k, v] of Object.entries(t.byGroup)) {
    const rounded = _round2(v);
    if (rounded > 0) byGroup[k] = rounded;
  }
  return {
    month: currentMonthKey(monthOrDate),
    netWorth: _round2(t.netWorth),
    assets: _round2(t.assets),
    liabilities: _round2(t.liabilities),
    inHand: _round2(t.inHand),
    outflow: _round2(t.outflow),
    investments: _round2(t.invInHand),
    byGroup,
  };
}

function _cleanSnapshots(snapshots) {
  if (!Array.isArray(snapshots)) return [];
  const byMonth = new Map();
  for (const s of snapshots) {
    if (!s || typeof s.month !== "string" || !/^\d{4}-\d{2}$/.test(s.month)) continue;
    if (!byMonth.has(s.month)) byMonth.set(s.month, s);
  }
  return [...byMonth.values()].sort((a, b) => a.month.localeCompare(b.month));
}

function recordMonthlySnapshot(snapshots, db, monthOrDate, maxSnapshots = MAX_SNAPSHOTS) {
  const limit = Math.max(1, Math.floor(_fm.num(maxSnapshots) || MAX_SNAPSHOTS));
  const month = currentMonthKey(monthOrDate);
  const clean = _cleanSnapshots(snapshots);
  if (clean.some(s => s.month === month)) {
    const trimmed = clean.length > limit ? clean.slice(-limit) : clean;
    return { snapshots: trimmed, appended: false, month, snapshot: null };
  }
  const snap = buildMonthlySnapshot(db, month);
  const combined = [...clean, snap].sort((a, b) => a.month.localeCompare(b.month));
  const next = combined.length > limit ? combined.slice(-limit) : combined;
  return { snapshots: next, appended: true, month, snapshot: snap };
}

function _makeFmt(opts) {
  const o = opts || {};
  const hideValues = Boolean(o.hideValues);
  const formatMoney = typeof o.formatMoney === "function"
    ? o.formatMoney
    : (v => hideValues ? "••••" : "₹" + Math.round(_fm.num(v)).toLocaleString("en-IN"));
  const formatPct = typeof o.formatPct === "function"
    ? o.formatPct
    : (v => hideValues ? "•••" : (isFinite(v) ? (v * 100).toFixed(1) + "%" : "–"));
  return { money: formatMoney, pct: formatPct, hideValues };
}

function savingsRateBand(rate) {
  if (!isFinite(rate)) return { band: "No income", tone: "muted" };
  if (rate < 0) return { band: "Overspending", tone: "neg" };
  if (rate < 0.10) return { band: "Thin (<10%)", tone: "warn" };
  if (rate < 0.20) return { band: "Moderate (10–20%)", tone: "neutral" };
  if (rate < 0.35) return { band: "Healthy (20–35%)", tone: "pos" };
  return { band: "Strong (35%+)", tone: "pos" };
}

function savingsRateInsight(totals, opts) {
  if (!totals || totals.inHand <= 0) return null;
  const fmt = _makeFmt(opts);
  const bandInfo = savingsRateBand(totals.savingsRate);
  return {
    id: "savings-rate",
    title: "Savings rate",
    number: fmt.pct(totals.savingsRate),
    badge: bandInfo.band,
    tone: bandInfo.tone,
    value: totals.savingsRate,
    explanation: totals.savingsRate < 0
      ? `Living expenses and EMIs exceed in-hand by ${fmt.money(-totals.savings)}.`
      : `${fmt.money(totals.savings)} kept (investments + surplus) out of ${fmt.money(totals.inHand)} in-hand.`,
    headline: totals.savingsRate < 0
      ? "Monthly outgo is higher than in-hand income."
      : "You kept part of this month's in-hand income.",
  };
}

function emiLoadInsight(totals, opts) {
  if (!totals || (totals.inHand <= 0 && totals.emiTotal <= 0)) return null;
  const fmt = _makeFmt(opts);
  if (totals.inHand <= 0) {
    return {
      id: "emi-load",
      title: "EMI load",
      number: fmt.money(totals.emiTotal),
      badge: "No in-hand income",
      tone: "warn",
      value: totals.emiTotal,
      warning: true,
      explanation: `${totals.activeLoanCount} active loan(s) with no monthly in-hand income recorded yet.`,
      headline: "Active loan payments need an income baseline.",
    };
  }
  const share = totals.emiTotal / totals.inHand;
  const high = share > EMI_WARNING_THRESHOLD;
  if (totals.emiTotal <= 0) {
    return {
      id: "emi-load",
      title: "EMI load",
      number: fmt.pct(0),
      badge: "Debt-free",
      tone: "pos",
      value: 0,
      warning: false,
      explanation: "Zero active loan EMIs against your monthly in-hand income.",
      headline: "No active loan payments reduce your in-hand income.",
    };
  }
  return {
    id: "emi-load",
    title: "EMI share of in-hand",
    number: fmt.pct(share),
    badge: high ? "Above 40% warning" : "Under 40% cap",
    tone: high ? "warn" : (share > 0.25 ? "neutral" : "pos"),
    value: share,
    warning: high,
    explanation: high
      ? `Warning: ${fmt.money(totals.emiTotal)} across ${totals.activeLoanCount} loan(s) exceeds 40% of in-hand.`
      : `${fmt.money(totals.emiTotal)} across ${totals.activeLoanCount} active loan(s) — within healthy limits.`,
    headline: high
      ? "Loan payments take a high share of in-hand income."
      : "Loan payments take a manageable share of in-hand income.",
  };
}

function biggestCostSectionInsight(totals, opts) {
  if (!totals || totals.outflow <= 0) return null;
  const entries = Object.entries(totals.byGroup || {})
    .filter(([, v]) => _fm.num(v) > 0)
    .sort((a, b) => b[1] - a[1]);
  if (!entries.length) return null;
  const [group, amount] = entries[0];
  const share = amount / totals.outflow;
  const fmt = _makeFmt(opts);
  return {
    id: "top-section",
    title: "Biggest cost section",
    number: fmt.pct(share),
    badge: group,
    tone: share > 0.45 ? "warn" : "neutral",
    value: share,
    group,
    amount,
    explanation: `${group} is ${fmt.money(amount)}/mo — the largest share of ${fmt.money(totals.outflow)} outflow.`,
    headline: `${group} is your largest spending group.`,
  };
}

function investmentShareInsight(totals, opts) {
  if (!totals || totals.inHand <= 0 || totals.totalMonthlyInvestments <= 0) return null;
  const fmt = _makeFmt(opts);
  const share = totals.invInHand / totals.inHand;
  const payroll = Math.max(0, totals.totalMonthlyInvestments - totals.invInHand);
  return {
    id: "investment-share",
    title: "Investment share",
    number: fmt.pct(share),
    badge: share >= 0.20 ? "Strong commitment" : "Of in-hand",
    tone: share >= 0.20 ? "pos" : "neutral",
    value: share,
    explanation: payroll > 0
      ? `${fmt.money(totals.invInHand)} from in-hand (+ ${fmt.money(payroll)} payroll PF/NPS) invested monthly.`
      : `${fmt.money(totals.invInHand)} of your ${fmt.money(totals.inHand)} monthly in-hand goes to investments.`,
    headline: "You invest this share of in-hand income each month.",
  };
}

function outsideHelpInsight(totals, opts) {
  if (!totals || totals.outsideHelp <= 0 || totals.pureExpenses <= 0) return null;
  const fmt = _makeFmt(opts);
  const share = totals.outsideHelp / totals.pureExpenses;
  return {
    id: "outside-help",
    title: "Outside help share",
    number: fmt.pct(Math.min(1, share)),
    badge: "Support recorded",
    tone: "neutral",
    value: share,
    explanation: `${fmt.money(totals.outsideHelp)} potential outside help could offset ${fmt.money(Math.min(totals.outsideHelp, totals.pureExpenses))} of expenses.`,
    headline: "Outside help could cover this share of living expenses.",
  };
}

function topSpendDimensionInsight(db, totals, opts) {
  const doc = db || {};
  const groupMeta = (doc.settings && doc.settings.predefined && doc.settings.predefined.expenseGroupMeta) || {};
  const byTag = new Map();
  for (const e of (doc.expenses || [])) {
    if (!e || _fm.isExternalHelpEntry(e, groupMeta)) continue;
    const amt = Math.max(0, _fm.num(e.amount));
    if (!amt) continue;
    const g = (e.group || "Other").trim();
    const dim = groupMeta[g] && groupMeta[g].dim;
    if (dim === "location" && e.location) {
      const k = `location:${e.location.trim()}`;
      const cur = byTag.get(k) || { kind: "Location", name: e.location.trim(), amount: 0 };
      cur.amount += amt;
      byTag.set(k, cur);
    } else if (dim === "person" && e.person) {
      const k = `person:${e.person.trim()}`;
      const cur = byTag.get(k) || { kind: "Person", name: e.person.trim(), amount: 0 };
      cur.amount += amt;
      byTag.set(k, cur);
    }
  }
  const top = [...byTag.values()].sort((a, b) => b.amount - a.amount)[0];
  if (!top) return null;
  const fmt = _makeFmt(opts);
  const denom = (totals && totals.pureExpenses) || top.amount;
  return {
    id: "top-spend-tag",
    title: `Top ${top.kind.toLowerCase()} spend`,
    number: fmt.money(top.amount),
    badge: top.name,
    tone: "neutral",
    value: top.amount,
    explanation: `${top.name} accounts for ${fmt.pct(top.amount / denom)} of tracked living expenses.`,
    headline: `${top.name} has the highest tagged ${top.kind.toLowerCase()} spend.`,
  };
}

function goalsSummaryInsight(db, opts) {
  const goals = (db && db.goals) || [];
  if (!goals.length) return null;
  const fmt = _makeFmt(opts);
  const fulfilled = goals.filter(g => g && g.fulfilled).length;
  const openGoals = goals.filter(g => g && !g.fulfilled);
  const openValue = openGoals.reduce((s, g) => s + _fm.num(g.currentMarketValue || g.value), 0);
  return {
    id: "goals-status",
    title: "Goals status",
    number: fmt.hideValues ? "•••" : `${fulfilled} of ${goals.length}`,
    badge: openGoals.length ? `${openGoals.length} open` : "All funded",
    tone: openGoals.length === 0 ? "pos" : "neutral",
    value: goals.length ? fulfilled / goals.length : 0,
    explanation: openGoals.length
      ? `${openGoals.length} open goal(s) totaling ${fmt.money(openValue)} ahead.`
      : "Every recorded family goal is marked fulfilled.",
    headline: openGoals.length
      ? "Some recorded goals are still open."
      : "Every recorded goal is marked fulfilled.",
  };
}

function momOutflowInsight(snapshots, opts) {
  const fmt = _makeFmt(opts);
  const clean = _cleanSnapshots(snapshots);
  if (clean.length < 2) {
    return {
      id: "mom-outflow",
      title: "Outflow vs last month",
      number: fmt.hideValues ? "•••" : `${clean.length}/2 months`,
      badge: "Needs 2+ snapshots",
      tone: "muted",
      isEmpty: true,
      value: null,
      explanation: "Save changes in 2 separate calendar months to track month-over-month outflow.",
      headline: "Month-over-month outflow needs two saved snapshots.",
    };
  }
  const prev = clean[clean.length - 2];
  const curr = clean[clean.length - 1];
  const delta = _fm.num(curr.outflow) - _fm.num(prev.outflow);
  const pct = _fm.num(prev.outflow) > 0 ? delta / _fm.num(prev.outflow) : null;
  let numberStr;
  if (fmt.hideValues) {
    numberStr = "•••";
  } else if (pct !== null) {
    const sign = delta > 0 ? "+" : (delta < 0 ? "-" : "");
    numberStr = sign + fmt.pct(Math.abs(pct));
  } else {
    numberStr = fmt.money(delta);
  }
  const tone = fmt.hideValues ? "neutral" : (delta < -0.5 ? "pos" : (delta > 0.5 ? "warn" : "neutral"));
  const badge = fmt.hideValues
    ? `vs ${prev.month}`
    : (delta < -0.5 ? `Down vs ${prev.month}` : (delta > 0.5 ? `Up vs ${prev.month}` : `Flat vs ${prev.month}`));
  const absDelta = fmt.money(Math.abs(delta));
  return {
    id: "mom-outflow",
    title: "Outflow vs last month",
    number: numberStr,
    badge,
    tone,
    isEmpty: false,
    value: pct,
    delta,
    fromMonth: prev.month,
    toMonth: curr.month,
    explanation: fmt.hideValues
      ? `Monthly outflow changed by ${absDelta} from ${prev.month} to ${curr.month}.`
      : (Math.abs(delta) < 0.5
          ? `Monthly outflow stayed steady at ${fmt.money(curr.outflow)} (${prev.month} to ${curr.month}).`
          : `Outflow ${delta > 0 ? "rose" : "fell"} by ${absDelta} from ${prev.month} to ${curr.month}.`),
    headline: Math.abs(delta) < 0.5
      ? "Monthly outflow stayed steady versus the prior snapshot."
      : `Monthly outflow ${delta > 0 ? "rose" : "fell"} versus the prior snapshot.`,
  };
}

function computeHomeInsights(db, opts) {
  const totals = computeHomeTotals(db);
  const snapshots = (db && db.snapshots) || [];
  const mom = momOutflowInsight(snapshots, opts);
  const primary = [
    savingsRateInsight(totals, opts),
    mom && !mom.isEmpty ? mom : null,
    emiLoadInsight(totals, opts),
    biggestCostSectionInsight(totals, opts),
    investmentShareInsight(totals, opts),
  ].filter(Boolean);
  const fallback = [
    outsideHelpInsight(totals, opts),
    topSpendDimensionInsight(db, totals, opts),
    goalsSummaryInsight(db, opts),
    mom && mom.isEmpty ? mom : null,
  ].filter(Boolean);
  return [...primary, ...fallback].slice(0, 4);
}

function computeNetWorthTrend(snapshots) {
  const clean = _cleanSnapshots(snapshots);
  if (clean.length < 2) {
    return {
      hasTrend: false,
      count: clean.length,
      points: clean,
      latest: clean[clean.length - 1] || null,
      delta: null,
      pct: null,
    };
  }
  const first = clean[0];
  const previous = clean[clean.length - 2];
  const latest = clean[clean.length - 1];
  const vals = clean.map(s => _fm.num(s.netWorth));
  const min = Math.min(...vals);
  const max = Math.max(...vals);
  const delta = _fm.num(latest.netWorth) - _fm.num(previous.netWorth);
  const pct = Math.abs(_fm.num(previous.netWorth)) > 0 ? delta / Math.abs(_fm.num(previous.netWorth)) : null;
  return {
    hasTrend: true,
    count: clean.length,
    points: clean,
    first,
    previous,
    latest,
    min,
    max,
    delta,
    pct,
    overallDelta: _fm.num(latest.netWorth) - _fm.num(first.netWorth),
  };
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    MAX_SNAPSHOTS,
    EMI_WARNING_THRESHOLD,
    HOME_WIDGET_META,
    DEFAULT_HOME_WIDGETS,
    normalizeHomeWidgets,
    currentMonthKey,
    computeHomeTotals,
    topSpendingGroups,
    computeAssetAllocation,
    computeGoalsProgress,
    buildMonthlySnapshot,
    recordMonthlySnapshot,
    savingsRateBand,
    savingsRateInsight,
    emiLoadInsight,
    biggestCostSectionInsight,
    investmentShareInsight,
    outsideHelpInsight,
    topSpendDimensionInsight,
    goalsSummaryInsight,
    momOutflowInsight,
    computeHomeInsights,
    computeNetWorthTrend,
  };
}
