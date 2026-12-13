/* Family Finance — pure home-screen insights, widget defaults, and monthly snapshot logic.
   No DOM, no DB, no personal data. Loaded after finance-math.js and before app.js,
   and require()-able under Node for unit tests (see tests/insights.test.js). */
"use strict";

const _fm = (typeof module !== "undefined" && module.exports && typeof require === "function")
  ? require("./finance-math.js")
  // In the browser, finance-math.js declares these with `const`, which other
  // scripts can see by name but which are not properties of globalThis.
  : { num, cashflowShares, goalFunding, incomeTotalsForYear, expenseTotal,
      externalHelpTotal, expenseGroupTotals, loanState, computeGoldGain,
      isExternalHelpEntry };

const MAX_SNAPSHOTS = 120;
const EMI_WARNING_THRESHOLD = 0.40;

const HOME_WIDGET_META = [
  { id: "netWorthTrend", label: "Net Worth", description: "Current net worth, monthly change, and snapshot trend" },
  { id: "monthlyCashflow", label: "This Month", description: "In-hand, spent, invested, and left" },
  { id: "spendBySection", label: "Spending by Group", description: "Largest monthly expense groups and the remaining total" },
  { id: "insights", label: "Insights", description: "Up to four plain-language checks from local numbers" },
  { id: "goalsProgress", label: "Goals Progress", description: "Open goals and completion status" },
  { id: "assetAllocation", label: "Asset Allocation", description: "Portfolio holdings and physical gold by class" },
  { id: "fire", label: "FIRE", description: "Years to financial independence and target corpus" },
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
  const orderedGoals = goals.slice()
    .sort((a, b) => String(a.estimatedDate || "2999").localeCompare(String(b.estimatedDate || "2999")));
  const openGoals = orderedGoals.filter(goal => goal && !goal.fulfilled);
  return {
    goals,
    orderedGoals,
    goalProgress: orderedGoals.map(goal => ({ goal, ..._fm.goalFunding(goal) })),
    doneCount,
    openGoals,
    completionRate: goals.length ? doneCount / goals.length : 0,
    openTarget: openGoals.reduce((sum, goal) => sum + _fm.goalFunding(goal).target, 0),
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
  const formatMoney = hideValues
    ? (() => "••••")
    : (typeof o.formatMoney === "function"
        ? o.formatMoney
        : (v => "₹" + Math.round(_fm.num(v)).toLocaleString("en-IN")));
  const formatPct = hideValues
    ? (() => "•••")
    : (typeof o.formatPct === "function"
        ? o.formatPct
        : (v => isFinite(v) ? (v * 100).toFixed(1) + "%" : "–"));
  return { money: formatMoney, pct: formatPct, hideValues };
}

function _insightCard(base, fmt, tone, icon, sentence, hiddenSentence) {
  const hidden = fmt.hideValues;
  return {
    ...base,
    badge: hidden ? "Values hidden" : base.badge,
    warning: hidden ? false : base.warning,
    tone: hidden ? "neutral" : tone,
    icon: hidden ? "•" : icon,
    explanation: hidden ? hiddenSentence : base.explanation,
    sentence: hidden ? hiddenSentence : sentence,
    headline: hidden ? hiddenSentence : sentence,
  };
}

function savingsRateBand(rate) {
  if (!isFinite(rate)) return { band: "No income", tone: "neutral" };
  if (rate < 0) return { band: "Overspending", tone: "watch" };
  if (rate < 0.10) return { band: "Thin (<10%)", tone: "watch" };
  if (rate < 0.20) return { band: "Moderate (10–20%)", tone: "neutral" };
  if (rate < 0.35) return { band: "Healthy (20–35%)", tone: "good" };
  return { band: "Strong (35%+)", tone: "good" };
}

function savingsRateInsight(totals, opts) {
  if (!totals || totals.inHand <= 0) return null;
  const fmt = _makeFmt(opts);
  const bandInfo = savingsRateBand(totals.savingsRate);
  return _insightCard({
    id: "savings-rate",
    title: "Savings rate",
    number: fmt.pct(totals.savingsRate),
    badge: bandInfo.band,
    value: totals.savingsRate,
    explanation: totals.savingsRate < 0
      ? `Living expenses and EMIs exceed in-hand by ${fmt.money(-totals.savings)}.`
      : `${fmt.money(totals.savings)} kept (investments + surplus) out of ${fmt.money(totals.inHand)} in-hand.`,
  }, fmt, bandInfo.tone, bandInfo.tone === "good" ? "✓" : (bandInfo.tone === "watch" ? "!" : "•"),
  totals.savingsRate < 0
    ? `Monthly outflow exceeded in-hand income by ${fmt.money(-totals.savings)}.`
    : `You kept ${fmt.pct(totals.savingsRate)} of your in-hand income this month.`,
  `Your monthly savings rate is ${fmt.pct(totals.savingsRate)}.`);
}

function emiLoadInsight(totals, opts) {
  if (!totals || (totals.inHand <= 0 && totals.emiTotal <= 0)) return null;
  const fmt = _makeFmt(opts);
  if (totals.inHand <= 0) {
    return _insightCard({
      id: "emi-load",
      title: "EMI load",
      number: fmt.money(totals.emiTotal),
      badge: "No in-hand income",
      value: totals.emiTotal,
      warning: true,
      explanation: `${totals.activeLoanCount} active loan(s) with no monthly in-hand income recorded yet.`,
    }, fmt, "watch", "!", `Active loan payments total ${fmt.money(totals.emiTotal)} without an in-hand baseline.`,
    `Active loan payments total ${fmt.money(totals.emiTotal)} without an in-hand baseline.`);
  }
  const share = totals.emiTotal / totals.inHand;
  const high = share > EMI_WARNING_THRESHOLD;
  if (totals.emiTotal <= 0) {
    return _insightCard({
      id: "emi-load",
      title: "EMI load",
      number: fmt.pct(0),
      badge: "Debt-free",
      value: 0,
      warning: false,
      explanation: "Zero active loan EMIs against your monthly in-hand income.",
    }, fmt, "good", "✓", `Active loan payments use ${fmt.pct(0)} of your in-hand income.`,
    `Active loan payments use ${fmt.pct(0)} of your in-hand income.`);
  }
  const tone = high ? "watch" : (share > 0.25 ? "neutral" : "good");
  return _insightCard({
    id: "emi-load",
    title: "EMI share of in-hand",
    number: fmt.pct(share),
    badge: high ? "Above 40% warning" : "Under 40% cap",
    value: share,
    warning: high,
    explanation: high
      ? `Warning: ${fmt.money(totals.emiTotal)} across ${totals.activeLoanCount} loan(s) exceeds 40% of in-hand.`
      : `${fmt.money(totals.emiTotal)} across ${totals.activeLoanCount} active loan(s) — within healthy limits.`,
  }, fmt, tone, high ? "!" : (tone === "good" ? "✓" : "•"),
  `Loan payments use ${fmt.pct(share)} of your in-hand income.`,
  `Loan payments use ${fmt.pct(share)} of your in-hand income.`);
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
  const tone = share > 0.45 ? "watch" : "neutral";
  return _insightCard({
    id: "top-section",
    title: "Biggest cost section",
    number: fmt.pct(share),
    badge: group,
    value: share,
    group,
    amount,
    explanation: `${group} is ${fmt.money(amount)}/mo — the largest share of ${fmt.money(totals.outflow)} outflow.`,
  }, fmt, tone, tone === "watch" ? "!" : "•",
  `${group} is ${fmt.pct(share)} of total monthly outflow.`,
  `${group} is ${fmt.pct(share)} of total monthly outflow.`);
}

function investmentShareInsight(totals, opts) {
  if (!totals || totals.inHand <= 0 || totals.totalMonthlyInvestments <= 0) return null;
  const fmt = _makeFmt(opts);
  const share = totals.invInHand / totals.inHand;
  const payroll = Math.max(0, totals.totalMonthlyInvestments - totals.invInHand);
  const tone = share >= 0.20 ? "good" : "neutral";
  return _insightCard({
    id: "investment-share",
    title: "Investment share",
    number: fmt.pct(share),
    badge: share >= 0.20 ? "Strong commitment" : "Of in-hand",
    value: share,
    explanation: payroll > 0
      ? `${fmt.money(totals.invInHand)} from in-hand (+ ${fmt.money(payroll)} payroll PF/NPS) invested monthly.`
      : `${fmt.money(totals.invInHand)} of your ${fmt.money(totals.inHand)} monthly in-hand goes to investments.`,
  }, fmt, tone, tone === "good" ? "✓" : "•",
  `You invest ${fmt.pct(share)} of in-hand income each month.`,
  `Your monthly investment share is ${fmt.pct(share)} of in-hand income.`);
}

function outsideHelpInsight(totals, opts) {
  if (!totals || totals.outsideHelp <= 0 || totals.pureExpenses <= 0) return null;
  const fmt = _makeFmt(opts);
  const share = totals.outsideHelp / totals.pureExpenses;
  return _insightCard({
    id: "outside-help",
    title: "Outside help share",
    number: fmt.pct(Math.min(1, share)),
    badge: "Support recorded",
    value: share,
    explanation: `${fmt.money(totals.outsideHelp)} potential outside help could offset ${fmt.money(Math.min(totals.outsideHelp, totals.pureExpenses))} of expenses.`,
  }, fmt, "neutral", "•", `Outside help could cover ${fmt.pct(Math.min(1, share))} of living expenses.`,
  `Outside help could cover ${fmt.pct(Math.min(1, share))} of living expenses.`);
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
  return _insightCard({
    id: "top-spend-tag",
    title: `Top ${top.kind.toLowerCase()} spend`,
    number: fmt.money(top.amount),
    badge: top.name,
    value: top.amount,
    explanation: `${top.name} accounts for ${fmt.pct(top.amount / denom)} of tracked living expenses.`,
  }, fmt, "neutral", "•", `${top.name} accounts for ${fmt.money(top.amount)} of tagged ${top.kind.toLowerCase()} spending.`,
  `${top.name} accounts for ${fmt.money(top.amount)} of tagged ${top.kind.toLowerCase()} spending.`);
}

function goalsSummaryInsight(db, opts) {
  const goals = (db && db.goals) || [];
  if (!goals.length) return null;
  const fmt = _makeFmt(opts);
  const fulfilled = goals.filter(g => g && g.fulfilled).length;
  const openGoals = goals.filter(g => g && !g.fulfilled);
  const openValue = openGoals.reduce((s, g) => s + _fm.num(g.currentMarketValue || g.value), 0);
  const tone = openGoals.length === 0 ? "good" : "neutral";
  const number = fmt.hideValues ? "••• of •••" : `${fulfilled} of ${goals.length}`;
  return _insightCard({
    id: "goals-status",
    title: "Goals status",
    number,
    badge: openGoals.length ? `${openGoals.length} open` : "All funded",
    value: goals.length ? fulfilled / goals.length : 0,
    explanation: openGoals.length
      ? `${openGoals.length} open goal(s) totaling ${fmt.money(openValue)} ahead.`
      : "Every recorded family goal is marked fulfilled.",
  }, fmt, tone, tone === "good" ? "✓" : "•", `${number} goals are fulfilled.`,
  `${number} goals are fulfilled.`);
}

function momOutflowInsight(snapshots, opts) {
  const fmt = _makeFmt(opts);
  const clean = _cleanSnapshots(snapshots);
  if (clean.length < 2) {
    const number = fmt.hideValues ? "••• of •••" : `${clean.length} of 2`;
    return _insightCard({
      id: "mom-outflow",
      title: "Outflow vs last month",
      number,
      badge: "Needs 2+ snapshots",
      isEmpty: true,
      value: null,
      explanation: "Save changes in 2 separate calendar months to track month-over-month outflow.",
    }, fmt, "neutral", "•", `Month-over-month outflow has ${number} saved snapshots.`,
    `Month-over-month outflow has ${number} saved snapshots.`);
  }
  const prev = clean[clean.length - 2];
  const curr = clean[clean.length - 1];
  const delta = _fm.num(curr.outflow) - _fm.num(prev.outflow);
  const pct = _fm.num(prev.outflow) > 0 ? delta / _fm.num(prev.outflow) : null;
  const numberStr = pct !== null ? fmt.pct(Math.abs(pct)) : fmt.money(Math.abs(delta));
  const tone = delta < -0.5 ? "good" : (delta > 0.5 ? "watch" : "neutral");
  const icon = delta < -0.5 ? "↓" : (delta > 0.5 ? "↑" : "→");
  const badge = fmt.hideValues
    ? "Versus last month"
    : (delta < -0.5 ? "Down vs last month" : (delta > 0.5 ? "Up vs last month" : "Flat vs last month"));
  const absDelta = fmt.money(Math.abs(delta));
  const sentence = Math.abs(delta) < 0.5
    ? `Monthly outflow stayed flat at ${fmt.money(curr.outflow)} versus last month.`
    : `Monthly outflow ${delta > 0 ? "rose" : "fell"} ${numberStr} versus last month.`;
  return _insightCard({
    id: "mom-outflow",
    title: "Outflow vs last month",
    number: numberStr,
    badge,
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
  }, fmt, tone, icon, sentence, `Monthly outflow changed by ${fmt.pct(pct === null ? 0 : Math.abs(pct))} versus last month.`);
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
