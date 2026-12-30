/* Family Finance — pure financial math. No DOM, no DB, no personal data.
   Loaded as a classic script before app.js (functions become globals),
   and also require()-able under Node for unit tests (see tests/math.test.js). */
"use strict";

/* numeric coercion: strips commas/spaces, non-numbers -> 0 */
const num = v => { const n = parseFloat(String(v).replace(/[,\s]/g, "")); return isFinite(n) ? n : 0; };

/* Home cash-flow proportions. Display widths use the larger of in-hand or
   outflow, so overspending remains visible instead of being clipped at 100%. */
function cashflowShares(values) {
  const v = values || {};
  const inHand = Math.max(0, num(v.inHand));
  const spent = Math.max(0, num(v.spent));
  const invested = Math.max(0, num(v.invested));
  const outflow = spent + invested;
  const left = inHand - outflow;
  const overspent = Math.max(0, -left);
  const scale = Math.max(inHand, outflow, 1);
  const share = amount => inHand > 0 ? amount / inHand : null;
  return {
    inHand, spent, invested, outflow, left, overspent, scale,
    spentShare: share(spent),
    investedShare: share(invested),
    leftShare: share(Math.max(0, left)),
    overspentShare: share(overspent),
    spentWidth: spent / scale,
    investedWidth: invested / scale,
    leftWidth: Math.max(0, left) / scale,
    incomeMarker: inHand / scale,
  };
}

/* Goal funding is based only on explicitly saved money. A planned down payment
   is deliberately ignored. Fulfilled goals display as 100%, while an open goal
   with no saved-so-far value returns null rather than an invented zero rate. */
/* Bank, wallet and cash balances change daily: they are shown with their date and left out of every total. */
function isCashBalance(row) {
  return /^\s*(liquidity|cash)\s*$/i.test(String((row && row.subCategory) || ""));
}
function countedHoldings(rows) { return (rows || []).filter(row => !isCashBalance(row)); }

function goalFunding(goal) {
  const g = goal || {};
  const hasMarketTarget = g.currentMarketValue !== null && g.currentMarketValue !== undefined && String(g.currentMarketValue).trim() !== "";
  const target = Math.max(0, num(hasMarketTarget ? g.currentMarketValue : g.value));
  const hasSavings = g.savedSoFar !== null && g.savedSoFar !== undefined && String(g.savedSoFar).trim() !== "";
  const saved = hasSavings ? Math.max(0, num(g.savedSoFar)) : null;
  const funded = g.fulfilled ? 1 : (hasSavings && target > 0 ? Math.min(saved / target, 1) : null);
  return { target, saved, hasSavings, funded };
}

/* Expense sections can also record support that comes from outside the
   household.  Keep the legacy labels recognized while allowing the UI to
   explicitly mark any section as external help.  Such rows are displayed as
   potential support, never as an expense or cash outflow. */
const EXTERNAL_HELP_GROUPS = new Set([
  "external help",
  "family support",
  "external help / family support",
  "outside help",
  "help from outside",
  "external support",
  "family help",
]);
function isExternalHelpGroup(group) {
  return EXTERNAL_HELP_GROUPS.has(String(group || "").trim().toLowerCase());
}
function isExternalHelpEntry(entry, groupMeta) {
  if (!entry) return false;
  const group = String(entry.group || "").trim();
  /* What you chose for the section wins; the name only decides when nothing was chosen. */
  const kind = groupMeta && groupMeta[group] && groupMeta[group].kind;
  return kind ? kind === "externalHelp" : isExternalHelpGroup(group);
}
function externalHelpTotal(entries, groupMeta) {
  return (entries || []).reduce((sum, entry) =>
    sum + (isExternalHelpEntry(entry, groupMeta) ? Math.max(0, num(entry.amount)) : 0), 0);
}
function expenseTotal(entries, groupMeta) {
  return (entries || []).reduce((sum, entry) =>
    sum + (isExternalHelpEntry(entry, groupMeta) ? 0 : num(entry.amount)), 0);
}
function expenseGroupTotals(entries, groupMeta) {
  return (entries || []).reduce((totals, entry) => {
    if (isExternalHelpEntry(entry, groupMeta)) return totals;
    const group = String(entry.group || "Other");
    totals[group] = (totals[group] || 0) + num(entry.amount);
    return totals;
  }, {});
}
/* Compare monthly cashflow after potential help covers expenses. Income does
   not change; only the expense portion of outflow can be reduced, capped at
   zero. */
function withExternalHelpSummary({ inHand = 0, expenses = 0, totalOutflow = 0,
  outsideHelp = 0, investments = 0 } = {}) {
  const baseExpenses = Math.max(0, num(expenses));
  const appliedHelp = Math.min(baseExpenses, Math.max(0, num(outsideHelp)));
  const expensesAfterHelp = baseExpenses - appliedHelp;
  const baseOutflow = Math.max(0, num(totalOutflow));
  const outflow = Math.max(0, baseOutflow - appliedHelp);
  const income = num(inHand);
  const surplus = income - outflow;
  const savings = num(investments) + surplus;
  return {
    expenses: baseExpenses,
    expensesAfterHelp,
    outsideHelp: Math.max(0, num(outsideHelp)),
    appliedHelp,
    inHand: income,
    outflow,
    surplus,
    savings,
    savingsRate: income > 0 ? savings / income : 0,
  };
}

/* EMI for principal P, annual rate (e.g. 0.0915), n months */
function calcEMI(P, annualRate, n) {
  if (!P || !n) return 0;
  const r = annualRate / 12;
  if (!r) return P / n;
  const f = Math.pow(1 + r, n);
  return P * r * f / (f - 1);
}

/* outstanding principal given EMI, rate, remaining months (joining a loan midway) */
function outstandingFromEMI(emi, annualRate, remMonths) {
  const r = annualRate / 12;
  if (!r) return emi * remMonths;
  return emi * (1 - Math.pow(1 + r, -remMonths)) / r;
}

/* full amortization schedule.
   extraMonthly = optional flat extra paid every month (recurring what-if).
   prepayments  = optional [{month, amount, adjustMode:"tenure"|"emi"}] lump sums,
                  applied at the end of their month (same semantics as loanState):
                  "tenure" keeps EMI and finishes sooner; "emi" keeps remaining
                  months and lowers the EMI. */
function amortSchedule(P, annualRate, n, emiOverride, extraMonthly, prepayments) {
  const r = annualRate / 12;
  let emi = emiOverride || calcEMI(P, annualRate, n);
  const pps = (prepayments || []).filter(p => num(p.amount) > 0)
    .sort((a, b) => num(a.month) - num(b.month));
  const rows = [];
  let bal = P, totInt = 0, m = 0, ppIdx = 0;
  while (bal > 0.5 && m < 1200) {
    m++;
    const interest = bal * r;
    let principal = emi - interest + (extraMonthly || 0);
    if (principal <= 0) return { rows, emi, totalInterest: Infinity, months: Infinity, diverges: true };
    if (principal > bal) principal = bal;
    bal -= principal;
    totInt += interest;
    let prepay = 0;
    while (ppIdx < pps.length && num(pps[ppIdx].month) === m) {
      const pp = pps[ppIdx];
      const amt = Math.min(num(pp.amount), bal);
      prepay += amt;
      bal -= amt;
      if (bal <= 0.5) bal = 0;
      if (bal > 0 && pp.adjustMode === "emi") {
        const remMonths = n - m;
        if (remMonths > 0) emi = calcEMI(bal, annualRate, remMonths);
      }
      ppIdx++;
    }
    rows.push({ m, emi: principal + interest, interest, principal, balance: bal, prepay });
  }
  return { rows, emi, totalInterest: totInt, months: m, diverges: false };
}

/* months elapsed since a date string (YYYY-MM-DD) */
function monthsSince(dateStr) {
  if (!dateStr) return 0;
  /* A date-only string is a calendar date; new Date() would read it as UTC midnight and, west of
     UTC, move the 1st into the month before. */
  const parts = /^(\d{4})-(\d{2})/.exec(String(dateStr)), d = new Date(dateStr), now = new Date();
  if (!parts && isNaN(d)) return 0;
  const year = parts ? Number(parts[1]) : d.getFullYear(), month = parts ? Number(parts[2]) - 1 : d.getMonth();
  return Math.max(0, (now.getFullYear() - year) * 12 + now.getMonth() - month);
}

/* derived live state of a loan object — accounts for lump-sum prepayments.
   Each prepayment: {month, amount, adjustMode:"tenure"|"emi"}.
   "tenure" keeps EMI, loan finishes sooner. "emi" keeps remaining months, lowers EMI. */
function loanState(L) {
  const rate = num(L.annualRate);
  const r = rate / 12;
  const principal = num(L.principal);
  const tenure = num(L.tenureMonths);
  const baseEMI = L.emi ? num(L.emi) : calcEMI(principal, rate, tenure);
  const prepayments = ((L.prepayments || []).filter(p => num(p.amount) > 0)
    .sort((a, b) => num(a.month) - num(b.month)));

  let emi = baseEMI, bal = principal, totInt = 0;
  const rows = [];
  let ppIdx = 0;

  for (let m = 1; bal > 0.5 && m <= 1200; m++) {
    const interest = bal * r;
    let princ = emi - interest;
    if (princ <= 0) { rows.push({ m, due: emi, emi, interest, principal: 0, balance: bal, prepay: 0 }); continue; }
    if (princ > bal) princ = bal;
    bal -= princ;
    totInt += interest;
    const due = emi;   // what this month's instalment was, before any re-working below
    let prepay = 0;
    while (ppIdx < prepayments.length && num(prepayments[ppIdx].month) === m) {
      const pp = prepayments[ppIdx];
      const amt = Math.min(num(pp.amount), bal);
      prepay += amt;
      bal -= amt;
      if (bal <= 0.5) { bal = 0; }
      if (bal > 0 && pp.adjustMode === "emi") {
        const remMonths = tenure - m;
        if (remMonths > 0) emi = calcEMI(bal, rate, remMonths);
      }
      ppIdx++;
    }
    rows.push({ m, due, emi: princ + interest, interest, principal: princ, balance: bal, prepay });
    if (bal <= 0.5) break;
  }
  const sched = { rows, totalInterest: totInt, months: rows.length };
  const paidMonths = Math.min(monthsSince(L.startDate), rows.length);
  const cur = paidMonths > 0 ? rows[paidMonths - 1].balance : principal;
  const paidInterest = rows.slice(0, paidMonths).reduce((s, x) => s + x.interest, 0);
  const paidPrincipal = principal - cur;
  /* The instalment now being paid: a past "lower my EMI" prepayment changes it. */
  const current = rows.length ? rows[Math.min(paidMonths, rows.length - 1)].due : baseEMI;
  return { emi: current, baseEMI, sched, paidMonths, remMonths: Math.max(0, rows.length - paidMonths),
           balance: cur, paidInterest, paidPrincipal,
           totalPayable: principal + totInt, totalInterest: totInt };
}

/* strict amount validation: numbers only, no negatives. Empty = 0. */
function validAmount(v) {
  const s = String(v == null ? "" : v).trim().replace(/[,\s]/g, "");
  if (s === "") return { ok: true, n: 0 };
  if (!/^\d*\.?\d+$/.test(s)) return { ok: false };
  const n = parseFloat(s);
  return isFinite(n) && n >= 0 ? { ok: true, n } : { ok: false };
}

/* income totals for one salary-year entry.
   gross = components with scope != "ctc"; ctcOnly = scope == "ctc".
   CTC = gross + ctcOnly. In-Hand = gross - deductions (bonus/variable NOT in hand).
   Variable pay = yearlyCtcBase * (earned% if given else eligible%). */
function incomeTotalsForYear(yr) {
  if (!yr) yr = { components: [], deductions: [], variablePctEligible: 0, variablePctEarned: null, oneTimeBonus: 0 };
  const gross = (yr.components || []).filter(c => c.scope !== "ctc").reduce((s, c) => s + num(c.amount), 0);
  const ctcOnly = (yr.components || []).filter(c => c.scope === "ctc").reduce((s, c) => s + num(c.amount), 0);
  const ded = (yr.deductions || []).reduce((s, c) => s + num(c.amount), 0);
  const monthlyCtc = gross + ctcOnly;
  const yearlyCtcBase = monthlyCtc * 12;
  const elPct = num(yr.variablePctEligible || 0) / 100;
  const hasEarned = yr.variablePctEarned !== null && yr.variablePctEarned !== undefined && yr.variablePctEarned !== "";
  const earnedPct = hasEarned ? num(yr.variablePctEarned) / 100 : null;
  const varPct = earnedPct !== null ? earnedPct : elPct;
  const variablePay = Math.round(yearlyCtcBase * varPct);
  const oneTimeBonus = num(yr.oneTimeBonus || 0);
  return {
    gross, ctcOnly, ctc: monthlyCtc, ded, inHand: gross - ded,
    monthlyCtc, yearlyCtcBase, yearlyCtc: yearlyCtcBase + variablePay,
    variablePay, oneTimeBonus, totalBonus: variablePay + oneTimeBonus,
    eligiblePct: num(yr.variablePctEligible || 0),
    earnedPct: hasEarned ? num(yr.variablePctEarned) : null
  };
}

/* physical-gold helpers.
   Three distinct states for a gold row:
   - unpriced:  no current per-gram value -> shown as unpriced, never zero; excluded from totals
   - estimated: has current value, no buy price -> counted at today's value with zero gain (estimate)
   - priced:    has current value AND buy price -> real cost basis & gain
   Gains and return percentages use only rows with a real buy price so estimates never dilute returns. */
function _hasPositiveNumber(v) {
  if (v === null || v === undefined || String(v).trim() === "") return false;
  return num(v) > 0;
}
function goldRowStatus(g) {
  const grams = Math.max(0, num(g && g.grams));
  if (!g || !_hasPositiveNumber(g.perGramValue)) {
    return { status: "unpriced", grams, cur: null, inv: null, gain: null };
  }
  const cur = grams * num(g.perGramValue);
  if (!_hasPositiveNumber(g.purchasePrice)) {
    return { status: "estimated", grams, cur, inv: cur, gain: 0 };
  }
  const inv = grams * num(g.purchasePrice);
  return { status: "priced", grams, cur, inv, gain: cur - inv };
}
function computeGoldTotals(goldArr) {
  let pricedCur = 0, pricedInv = 0, pricedGrams = 0, pricedCount = 0;
  let estimatedCur = 0, estimatedGrams = 0, estimatedCount = 0;
  let unpricedGrams = 0, unpricedCount = 0;
  let totalGrams = 0;
  (goldArr || []).forEach(g => {
    if (!g) return;
    const s = goldRowStatus(g);
    totalGrams += s.grams;
    if (s.status === "priced") {
      pricedCur += s.cur;
      pricedInv += s.inv;
      pricedGrams += s.grams;
      pricedCount++;
    } else if (s.status === "estimated") {
      estimatedCur += s.cur;
      estimatedGrams += s.grams;
      estimatedCount++;
    } else {
      unpricedGrams += s.grams;
      unpricedCount++;
    }
  });
  const pricedGain = pricedCur - pricedInv;
  const cur = pricedCur + estimatedCur;
  const inv = pricedInv + estimatedCur;
  return {
    cur,
    inv,
    gain: pricedGain,
    pricedCur,
    pricedInv,
    pricedGain,
    pricedGrams,
    pricedCount,
    estimatedCur,
    estimatedGrams,
    estimatedCount,
    unpricedGrams,
    unpricedCount,
    totalGrams,
    returnPct: pricedInv > 0 ? pricedGain / pricedInv : null,
  };
}
/* physical-gold gain — only counts entries that have both a current rate and a purchase price */
function computeGoldGain(goldArr) {
  const t = computeGoldTotals(goldArr);
  return { cur: t.pricedCur, inv: t.pricedInv, gain: t.pricedGain };
}
function computeGoldInvested(goldArr) { return computeGoldGain(goldArr).inv; }

/* maturity of a holding expressed as the owner's age + the calendar year it matures.
   Prefers an explicit target age (e.g. PPF/NPS at 60). Falls back to a months-from-now
   lock-in. Returns { age, year } with nulls where unknowable. */
function maturityInfo(h, birthYear, nowYear) {
  const age = num(h.maturityAge);
  const months = num(h.maturityMonths);
  if (age > 0 && birthYear) return { age, year: birthYear + age };
  if (months > 0) {
    const year = nowYear + Math.floor(months / 12);
    return { age: birthYear ? year - birthYear : null, year };
  }
  if (age > 0) return { age, year: null };   // target age set but owner DOB unknown
  return { age: null, year: null };
}

/* ===================== Lending & Borrowing ledger =====================
   A self-contained tracker of money lent to / borrowed from a person.
   Each transaction: { date:"YYYY-MM-DD", type:"debit"|"credit", instrument,
     amount, cashbackMode:"fixed"|"percent", cashback, extraCharges, cancelled, notes }
   Sign convention for the running balance = "what the other person owes you":
     debit  (you paid on their behalf)  -> +(amount + extraCharges - cashback)
     credit (repayment of loan/card)    -> -(amount)   [cashback & extraCharges NEVER apply]
     cancelled                          -> +extraCharges on debit; 0 on credit
       (order voided, so the principal was never lent, but any cancellation fee
       you still paid on a spending row counts) */

function isLedgerRepayment(t) {
  return Boolean(t && (t.type || "debit") === "credit");
}

function ledgerHasIgnoredRepaymentExtras(t) {
  return isLedgerRepayment(t) && (num(t.cashback) > 0 || num(t.extraCharges) > 0);
}

/* resolved cashback in currency for a row: a flat rupee value, or a % of the amount.
   Repayment (credit) rows never get cashback — any legacy stored value is ignored. */
function ledgerCashback(t) {
  if (!t || isLedgerRepayment(t)) return 0;
  const amt = num(t.amount);
  if ((t.cashbackMode || "fixed") === "percent") return amt * num(t.cashback) / 100;
  return num(t.cashback);
}

/* extra charges applied to a row.
   Repayment (credit) rows never get extra charges — any legacy stored value is ignored. */
function ledgerExtraCharges(t) {
  if (!t || isLedgerRepayment(t)) return 0;
  return num(t.extraCharges);
}

/* signed net effect of one row on the balance the other person owes you.
   A cancelled debit order lends no principal, but a cancellation fee you paid still
   counts. Repayment rows never apply cashback or extra charges (even when cancelled). */
function ledgerNet(t) {
  if (!t) return 0;
  if (t.cancelled) return isLedgerRepayment(t) ? 0 : num(t.extraCharges);
  const amt = num(t.amount);
  if (isLedgerRepayment(t)) return -amt;
  return amt + ledgerExtraCharges(t) - ledgerCashback(t);
}

/* calendar year (number) from a YYYY-MM-DD / ISO date string; 0 when unknown */
function ledgerYear(dateStr) {
  if (!dateStr) return 0;
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(dateStr));
  if (m) return parseInt(m[1], 10);
  const d = new Date(dateStr);
  return isNaN(d) ? 0 : d.getFullYear();
}

/* aggregate a person's transactions into overall + per-year totals.
   net > 0 => they owe you (you'll receive); net < 0 => you owe them. */
function ledgerTotals(transactions) {
  const rows = transactions || [];
  const years = {};
  let net = 0, lent = 0, repaid = 0, cashback = 0, extra = 0, cancelled = 0, ignoredExtrasCount = 0;
  for (const t of rows) {
    const yKey = ledgerYear(t.date) || "—";
    const yr = years[yKey] || (years[yKey] = { year: yKey, net: 0, lent: 0, repaid: 0, cashback: 0, count: 0, cancelled: 0, ignoredExtrasCount: 0 });
    if (ledgerHasIgnoredRepaymentExtras(t)) {
      ignoredExtrasCount++;
      yr.ignoredExtrasCount++;
    }
    const n = ledgerNet(t);
    yr.net += n; net += n;
    if (t.cancelled) { cancelled++; yr.cancelled++; continue; }
    yr.count++;
    if (isLedgerRepayment(t)) {
      repaid += num(t.amount); yr.repaid += num(t.amount);
    } else {
      const cb = ledgerCashback(t);
      const ex = ledgerExtraCharges(t);
      cashback += cb; yr.cashback += cb;
      const eff = num(t.amount) + ex - cb;
      lent += eff; yr.lent += eff; extra += ex;
    }
  }
  const byYear = Object.values(years).sort((a, b) =>
    a.year === "—" ? 1 : b.year === "—" ? -1 : b.year - a.year);
  return { net, lent, repaid, cashback, extra, cancelled, ignoredExtrasCount, count: rows.length, byYear,
           direction: net > 0.5 ? "receive" : net < -0.5 ? "owe" : "settled",
           abs: Math.abs(net) };
}

/* ===================== Portfolio duplicate detection =====================
   The Portfolio page is hand-typed rows PLUS server-injected liveSync rows from the
   Investments tab. Nothing stops someone typing a "Stocks" row for money that a synced
   broker account now reports as well, and then the same holdings are counted twice in
   every total and allocation chart.
   A hand-typed row is a LIKELY duplicate of a live row when the same owner holds both
   in the same asset class AND both invested and current value agree within
   DUPLICATE_TOLERANCE (an older snapshot of the same holdings is never exactly equal).
   Warning only: rows are never merged or dropped on the user's behalf. */
const DUPLICATE_TOLERANCE = 0.15;

function findLikelyDuplicateRows(portfolio, tolerance) {
  const tol = tolerance == null ? DUPLICATE_TOLERANCE : tolerance;
  const rows = portfolio || [];
  const live = rows.filter(r => r && r.liveSync);
  const close = (a, b) => a > 0 && b > 0 && Math.abs(a / b - 1) <= tol;
  const who = r => String(r.owner || "").trim().toLowerCase();
  const found = [];
  for (const m of rows) {
    if (!m || m.liveSync) continue;
    for (const l of live) {
      if (who(m) !== who(l) || m.subCategory !== l.subCategory) continue;
      if (close(num(m.currentValue), num(l.currentValue)) && close(num(m.invested), num(l.invested))) {
        found.push({ manualId: m.id, liveId: l.id, manualLabel: m.category, liveLabel: l.category,
                     owner: m.owner, subCategory: m.subCategory });
      }
    }
  }
  return found;
}

/* Node test access only — ignored in the browser */
if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    num, cashflowShares, isCashBalance, countedHoldings, goalFunding, calcEMI, outstandingFromEMI, amortSchedule, monthsSince, loanState,
    validAmount, incomeTotalsForYear, goldRowStatus, computeGoldTotals, computeGoldGain, computeGoldInvested, maturityInfo,
    isExternalHelpGroup, isExternalHelpEntry, externalHelpTotal, expenseTotal,
    expenseGroupTotals,
    withExternalHelpSummary,
    isLedgerRepayment, ledgerHasIgnoredRepaymentExtras,
    ledgerCashback, ledgerExtraCharges, ledgerNet, ledgerYear, ledgerTotals, findLikelyDuplicateRows, DUPLICATE_TOLERANCE
  };
}
