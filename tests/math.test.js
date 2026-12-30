/* Pure financial-math unit tests. Run: node --test tests/math.test.js
   Zero dependencies — uses Node's built-in test runner + assert. */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  num, cashflowShares, goalFunding, calcEMI, outstandingFromEMI, amortSchedule, loanState,
  validAmount, incomeTotalsForYear, goldRowStatus, computeGoldTotals, computeGoldGain, computeGoldInvested, maturityInfo,
  isExternalHelpGroup, isExternalHelpEntry, externalHelpTotal, expenseTotal, expenseGroupTotals,
  withExternalHelpSummary,
  isLedgerRepayment, ledgerHasIgnoredRepaymentExtras,
  ledgerCashback, ledgerExtraCharges, ledgerNet, ledgerYear, ledgerTotals,
  findLikelyDuplicateRows, DUPLICATE_TOLERANCE
} = require("../public/finance-math.js");

const approx = (a, b, tol = 1) => assert.ok(Math.abs(a - b) <= tol, `${a} ≈ ${b} (±${tol})`);

test("num coerces strings, commas, blanks", () => {
  assert.equal(num("1,00,000"), 100000);
  assert.equal(num("  2500 "), 2500);
  assert.equal(num("abc"), 0);
  assert.equal(num(null), 0);
});

test("cashflowShares shows left money and preserves honest overspending proportions", () => {
  const normal = cashflowShares({ inHand: 100000, spent: 65000, invested: 20000 });
  assert.equal(normal.left, 15000);
  assert.equal(normal.overspent, 0);
  assert.equal(normal.spentShare, 0.65);
  assert.equal(normal.investedShare, 0.2);
  assert.equal(normal.leftShare, 0.15);
  assert.equal(normal.spentWidth + normal.investedWidth + normal.leftWidth, 1);

  const over = cashflowShares({ inHand: 100000, spent: 90000, invested: 30000 });
  assert.equal(over.left, -20000);
  assert.equal(over.overspent, 20000);
  assert.equal(over.overspentShare, 0.2);
  assert.equal(over.spentShare, 0.9);
  assert.equal(over.investedShare, 0.3);
  assert.equal(over.leftWidth, 0);
  approx(over.incomeMarker, 5 / 6, 1e-9);
  assert.equal(over.spentWidth + over.investedWidth, 1);

  const withoutIncome = cashflowShares({ inHand: 0, spent: 90, invested: 10 });
  assert.equal(withoutIncome.left, -100);
  assert.equal(withoutIncome.overspent, 100);
  assert.equal(withoutIncome.spentShare, null);
  assert.equal(withoutIncome.investedShare, null);
  assert.equal(withoutIncome.incomeMarker, 0);
});

test("goalFunding uses saved-so-far, ignores planned down payment, and caps at 100%", () => {
  assert.deepEqual(goalFunding({ value: 1000, savedSoFar: 250, downPayment: 900, fulfilled: false }),
    { target: 1000, saved: 250, hasSavings: true, funded: 0.25 });
  assert.equal(goalFunding({ value: 1000, currentMarketValue: 1200, savedSoFar: 2000 }).target, 1200);
  assert.equal(goalFunding({ value: 1000, savedSoFar: 2000 }).funded, 1);
  assert.equal(goalFunding({ value: 1000, savedSoFar: 0 }).funded, 0,
    "an entered zero is distinct from an empty field");

  const none = goalFunding({ value: 1000, downPayment: 500, fulfilled: false });
  assert.equal(none.hasSavings, false);
  assert.equal(none.saved, null);
  assert.equal(none.funded, null);

  const fulfilled = goalFunding({ value: 1000, savedSoFar: null, fulfilled: true });
  assert.equal(fulfilled.hasSavings, false);
  assert.equal(fulfilled.funded, 1);
});

test("calcEMI matches standard formula", () => {
  // 10,00,000 @ 9% p.a. for 120 months ≈ 12,668
  approx(calcEMI(1000000, 0.09, 120), 12668, 2);
  // zero-interest loan = principal / months
  assert.equal(calcEMI(120000, 0, 12), 10000);
  // guards
  assert.equal(calcEMI(0, 0.09, 12), 0);
  assert.equal(calcEMI(100000, 0.09, 0), 0);
});

test("outstandingFromEMI inverts calcEMI", () => {
  const P = 800000, rate = 0.085, n = 84;
  const emi = calcEMI(P, rate, n);
  // outstanding at the start (full remaining months) ≈ original principal
  approx(outstandingFromEMI(emi, rate, n), P, 5);
});

test("amortSchedule pays the loan off exactly", () => {
  const s = amortSchedule(500000, 0.10, 60);
  assert.equal(s.diverges, false);
  assert.equal(s.months, 60);
  approx(s.rows[s.rows.length - 1].balance, 0, 0.5);
  // total interest is positive and sane
  assert.ok(s.totalInterest > 0 && s.totalInterest < 500000);
});

test("amortSchedule flags diverging loan (EMI < monthly interest)", () => {
  const s = amortSchedule(1000000, 0.12, 6); // tiny tenure forces big EMI — won't diverge; use override
  const bad = amortSchedule(1000000, 0.12, 600, 100); // EMI=100 < interest
  assert.equal(bad.diverges, true);
  assert.equal(s.diverges, false);
});

test("amortSchedule applies lump-sum prepayments and matches loanState", () => {
  const args = [721000, 0.099, 96, 10941];
  const prepays = [
    { month: 3, amount: 20999, adjustMode: "tenure" },
    { month: 9, amount: 165000, adjustMode: "tenure" }
  ];
  const plain = amortSchedule(...args);
  const withPre = amortSchedule(...args, 0, prepays);
  // lump sums shorten the schedule and cut total interest vs the plain run
  assert.ok(withPre.months < plain.months, "prepayments shorten payoff");
  assert.ok(withPre.totalInterest < plain.totalInterest, "prepayments cut interest");
  // and it agrees with the dashboard's prepayment-aware engine (loanState)
  const st = loanState({ principal: 721000, annualRate: 0.099, tenureMonths: 96,
    emi: 10941, startDate: null, prepayments: prepays });
  assert.equal(withPre.months, st.sched.months);
  approx(withPre.totalInterest, st.totalInterest, 1);
  approx(withPre.rows[withPre.rows.length - 1].balance, 0, 0.5);
});

test("amortSchedule emi-mode prepayment keeps tenure, lowers EMI", () => {
  const base = amortSchedule(1000000, 0.09, 120, calcEMI(1000000, 0.09, 120));
  const pre = amortSchedule(1000000, 0.09, 120, calcEMI(1000000, 0.09, 120), 0,
    [{ month: 12, amount: 200000, adjustMode: "emi" }]);
  // emi mode does not shorten beyond the prepay credit; payment after month 12 drops
  const laterRow = pre.rows[20];
  assert.ok((laterRow.principal + laterRow.interest) < base.rows[20].emi, "EMI reduced after emi-mode prepay");
});

test("amortSchedule without prepayments is unchanged (back-compat)", () => {
  const s = amortSchedule(500000, 0.10, 60);
  assert.equal(s.months, 60);
  assert.equal(s.rows[0].prepay, 0);
});

test("loanState: no prepayment matches plain schedule", () => {
  const L = { principal: 1000000, annualRate: 0.09, tenureMonths: 120, startDate: null };
  const st = loanState(L);
  assert.equal(st.sched.months, 120);
  approx(st.balance, 1000000, 1);          // startDate null => nothing paid yet
  approx(st.totalPayable, 1000000 + st.totalInterest, 1);
});

test("loanState: tenure-mode prepayment shortens loan & cuts interest", () => {
  const base = loanState({ principal: 1000000, annualRate: 0.09, tenureMonths: 120, startDate: null });
  const pre = loanState({ principal: 1000000, annualRate: 0.09, tenureMonths: 120, startDate: null,
    prepayments: [{ month: 12, amount: 200000, adjustMode: "tenure" }] });
  assert.ok(pre.sched.months < base.sched.months, "fewer months after prepay");
  assert.ok(pre.totalInterest < base.totalInterest, "less interest after prepay");
});

test("loanState: emi-mode prepayment keeps months, lowers later EMI", () => {
  const pre = loanState({ principal: 1000000, annualRate: 0.09, tenureMonths: 120, startDate: null,
    prepayments: [{ month: 12, amount: 200000, adjustMode: "emi" }] });
  // EMI after prepay (month 13+) should be lower than the original base EMI
  const baseEMI = calcEMI(1000000, 0.09, 120);
  const laterRow = pre.sched.rows[20];     // well after the prepay
  assert.ok((laterRow.principal + laterRow.interest) < baseEMI, "EMI reduced after emi-mode prepay");
});

test("loanState: prepayment larger than balance closes the loan", () => {
  const pre = loanState({ principal: 300000, annualRate: 0.10, tenureMonths: 60, startDate: null,
    prepayments: [{ month: 6, amount: 5000000, adjustMode: "tenure" }] });
  assert.ok(pre.sched.months <= 6, "loan closes at/before prepay month");
  // final scheduled balance is zero (startDate null => st.balance is as-of-today, not final)
  approx(pre.sched.rows[pre.sched.rows.length - 1].balance, 0, 1);
});

test("loanState: two prepayments in one month == one combined prepayment (regression)", () => {
  // Regression for the `bal -= prepay` cumulative-subtraction bug: two lump sums in
  // the same month must reduce the balance by exactly their sum, no more.
  const base = { principal: 1000000, annualRate: 0.09, tenureMonths: 120, startDate: null };
  const split = loanState({ ...base, prepayments: [
    { month: 12, amount: 100000, adjustMode: "tenure" },
    { month: 12, amount: 100000, adjustMode: "tenure" },
  ] });
  const combined = loanState({ ...base, prepayments: [
    { month: 12, amount: 200000, adjustMode: "tenure" },
  ] });
  assert.equal(split.sched.months, combined.sched.months);
  approx(split.totalInterest, combined.totalInterest, 1);
  // and it agrees with the (already-correct) amortSchedule engine
  const amort = amortSchedule(1000000, 0.09, 120, calcEMI(1000000, 0.09, 120), 0,
    [{ month: 12, amount: 100000, adjustMode: "tenure" },
     { month: 12, amount: 100000, adjustMode: "tenure" }]);
  assert.equal(split.sched.months, amort.months);
  approx(split.totalInterest, amort.totalInterest, 1);
});

test("loanState: emi-mode prepayment that nearly closes the loan still terminates cleanly", () => {
  const st = loanState({ principal: 300000, annualRate: 0.10, tenureMonths: 60, startDate: null,
    prepayments: [{ month: 6, amount: 295000, adjustMode: "emi" }] });
  assert.ok(Number.isFinite(st.sched.months) && st.sched.months <= 60, "finite, within tenure");
  assert.ok(Number.isFinite(st.totalInterest), "interest is finite (no divergence)");
  approx(st.sched.rows[st.sched.rows.length - 1].balance, 0, 1);
});

test("loanState: long tenure completes without hitting the 1200-month cap", () => {
  const st = loanState({ principal: 1000000, annualRate: 0.085, tenureMonths: 300, startDate: null });
  assert.equal(st.sched.months, 300);
  assert.ok(st.sched.months < 1200, "well under the safety cap");
  approx(st.sched.rows[st.sched.rows.length - 1].balance, 0, 0.5);
});

test("loanState: balance reflects elapsed time when startDate is set", () => {
  // started 24 months ago — some principal should be repaid by now
  const d = new Date(); d.setMonth(d.getMonth() - 24);
  const start = d.toISOString().slice(0, 10);
  const st = loanState({ principal: 1000000, annualRate: 0.09, tenureMonths: 120, startDate: start });
  assert.ok(st.paidMonths >= 23 && st.paidMonths <= 25, "≈24 EMIs paid");
  assert.ok(st.balance < 1000000 && st.balance > 0, "partly repaid");
  assert.ok(st.paidPrincipal > 0 && st.paidInterest > 0);
});

/* ---------------- validAmount ---------------- */

test("validAmount accepts blanks, numbers, commas; rejects junk & negatives", () => {
  assert.deepEqual(validAmount(""), { ok: true, n: 0 });
  assert.deepEqual(validAmount("  "), { ok: true, n: 0 });
  assert.deepEqual(validAmount("2500"), { ok: true, n: 2500 });
  assert.deepEqual(validAmount("1,00,000"), { ok: true, n: 100000 });
  assert.equal(validAmount("12.5").n, 12.5);
  assert.equal(validAmount("abc").ok, false);
  assert.equal(validAmount("-5").ok, false);
  assert.equal(validAmount("5%").ok, false);
});

/* ---------------- income totals ---------------- */

const sampleYear = {
  components: [
    { component: "BASIC", amount: 100000, scope: "gross" },
    { component: "HRA", amount: 50000, scope: "gross" },
    { component: "EMPLOYER PF", amount: 12000, scope: "ctc" },
  ],
  deductions: [
    { component: "TDS", amount: 30000 },
    { component: "PF", amount: 12000 },
  ],
  variablePctEligible: 15,
  variablePctEarned: 12,
  oneTimeBonus: 100000,
};

test("incomeTotalsForYear: gross / ctc / in-hand split", () => {
  const t = incomeTotalsForYear(sampleYear);
  assert.equal(t.gross, 150000);            // BASIC + HRA (scope != ctc)
  assert.equal(t.ctcOnly, 12000);           // EMPLOYER PF (scope == ctc)
  assert.equal(t.monthlyCtc, 162000);       // gross + ctcOnly
  assert.equal(t.ded, 42000);               // TDS + PF
  assert.equal(t.inHand, 108000);           // gross - ded (bonus NOT counted)
  assert.equal(t.yearlyCtcBase, 162000 * 12);
});

test("incomeTotalsForYear: variable uses earned% when present, else eligible%", () => {
  const earned = incomeTotalsForYear(sampleYear);
  // earned 12% of yearly base
  assert.equal(earned.variablePay, Math.round(162000 * 12 * 0.12));
  assert.equal(earned.earnedPct, 12);

  const noEarned = incomeTotalsForYear({ ...sampleYear, variablePctEarned: null });
  assert.equal(noEarned.variablePay, Math.round(162000 * 12 * 0.15)); // falls back to eligible
  assert.equal(noEarned.earnedPct, null);
});

test("incomeTotalsForYear: bonus is variable + one-time, excluded from in-hand", () => {
  const t = incomeTotalsForYear(sampleYear);
  assert.equal(t.oneTimeBonus, 100000);
  assert.equal(t.totalBonus, t.variablePay + 100000);
  assert.equal(t.yearlyCtc, t.yearlyCtcBase + t.variablePay); // one-time NOT in yearlyCtc
});

test("incomeTotalsForYear: empty / missing year is all zeros", () => {
  const t = incomeTotalsForYear(null);
  assert.equal(t.gross, 0);
  assert.equal(t.inHand, 0);
  assert.equal(t.variablePay, 0);
  assert.equal(t.totalBonus, 0);
});

/* ---------------- external help vs expenses ---------------- */

test("external help is shown separately and excluded from expense totals", () => {
  const rows = [
    { group: "Housing", amount: 42000 },
    { group: "External Help / Family Support", amount: 15000 },
    { group: "Parents", amount: 5000 },
  ];
  const meta = { Parents: { kind: "externalHelp" } };

  assert.equal(externalHelpTotal(rows, meta), 20000);
  assert.equal(expenseTotal(rows, meta), 42000);
  assert.equal(externalHelpTotal(rows, {}), 15000);
  assert.equal(expenseTotal(rows, {}), 47000);
  assert.equal(isExternalHelpGroup("help from outside"), true);
  assert.equal(isExternalHelpGroup("Family Function"), false);
  assert.equal(isExternalHelpGroup("Housing with external help"), false);
  assert.equal(isExternalHelpGroup("With external help"), false);
  assert.equal(isExternalHelpEntry(rows[2], meta), true);
  assert.deepEqual(expenseGroupTotals(rows, meta), { Housing: 42000 });
});

test("withExternalHelpSummary reduces covered expenses without changing income", () => {
  const summary = withExternalHelpSummary({
    inHand: 100000,
    expenses: 55000,
    totalOutflow: 75000,
    outsideHelp: 20000,
    investments: 10000,
  });
  assert.deepEqual(summary, {
    expenses: 55000,
    expensesAfterHelp: 35000,
    outsideHelp: 20000,
    appliedHelp: 20000,
    inHand: 100000,
    outflow: 55000,
    surplus: 45000,
    savings: 55000,
    savingsRate: 0.55,
  });
});

test("withExternalHelpSummary caps help at baseline expenses", () => {
  const summary = withExternalHelpSummary({
    inHand: 100000,
    expenses: 15000,
    totalOutflow: 40000,
    outsideHelp: 25000,
    investments: 5000,
  });
  assert.equal(summary.appliedHelp, 15000);
  assert.equal(summary.expensesAfterHelp, 0);
  assert.equal(summary.outflow, 25000);
  assert.equal(summary.inHand, 100000);
  assert.equal(summary.savingsRate, 0.8);
});

/* ---------------- gold gain ---------------- */

test("computeGoldGain only counts entries with a purchase price", () => {
  const gold = [
    { grams: 100, perGramValue: 7000, purchasePrice: 5000 }, // counted
    { grams: 50, perGramValue: 7000, purchasePrice: null },  // ignored (no buy price)
    { grams: 20, perGramValue: 7000, purchasePrice: 0 },     // ignored (zero)
  ];
  const g = computeGoldGain(gold);
  assert.equal(g.cur, 100 * 7000);          // only the first entry
  assert.equal(g.inv, 100 * 5000);
  assert.equal(g.gain, 200000);
  assert.equal(computeGoldInvested(gold), 500000);
});

test("computeGoldGain on empty / all-unpriced gold is zero", () => {
  assert.deepEqual(computeGoldGain([]), { cur: 0, inv: 0, gain: 0 });
  assert.deepEqual(computeGoldGain([{ grams: 10, perGramValue: 7000, purchasePrice: null }]),
    { cur: 0, inv: 0, gain: 0 });
});

test("computeGoldTotals counts no-buy-price gold as estimate with zero gain, keeps no-current-value gold unpriced, and preserves return %", () => {
  const gold = [
    { grams: 100, perGramValue: 7000, purchasePrice: 5000 }, // priced: cur 700k, inv 500k, gain 200k (40%)
    { grams: 50, perGramValue: 7000, purchasePrice: null },  // estimated: cur 350k, inv 350k, gain 0
    { grams: 20, perGramValue: null, purchasePrice: null },  // unpriced: excluded from totals
    { grams: 10, perGramValue: 0, purchasePrice: 5000 },     // unpriced: no current value
  ];
  assert.equal(goldRowStatus(gold[0]).status, "priced");
  assert.equal(goldRowStatus(gold[1]).status, "estimated");
  assert.equal(goldRowStatus(gold[2]).status, "unpriced");
  assert.equal(goldRowStatus(gold[3]).status, "unpriced");
  const t = computeGoldTotals(gold);
  assert.equal(t.cur, 1050000);
  assert.equal(t.inv, 850000);
  assert.equal(t.gain, 200000);
  assert.equal(t.pricedCur, 700000);
  assert.equal(t.pricedInv, 500000);
  assert.equal(t.estimatedCur, 350000);
  assert.equal(t.estimatedCount, 1);
  assert.equal(t.estimatedGrams, 50);
  assert.equal(t.unpricedCount, 2);
  assert.equal(t.unpricedGrams, 30);
  assert.equal(t.totalGrams, 180);
  assert.equal(t.returnPct, 0.4); // 200k / 500k — NOT diluted to 200k / 850k
  assert.equal(computeGoldTotals([gold[1]]).returnPct, null);
  assert.equal(computeGoldTotals([gold[2]]).cur, 0);
  assert.equal(computeGoldTotals([gold[2]]).unpricedCount, 1);
});

/* ---------------- holding maturity (age + year) ---------------- */

test("maturityInfo: target age + owner DOB -> age and calendar year", () => {
  // born 1988, matures at 60 -> year 2048
  assert.deepEqual(maturityInfo({ maturityAge: 60 }, 1988, 2026), { age: 60, year: 2048 });
});

test("maturityInfo: lock-in months -> year from now, age if DOB known", () => {
  // 36 months from 2026 -> 2029; born 1991 -> age 38 that year
  assert.deepEqual(maturityInfo({ maturityMonths: 36 }, 1991, 2026), { age: 38, year: 2029 });
  // no DOB -> year only
  assert.deepEqual(maturityInfo({ maturityMonths: 24 }, null, 2026), { age: null, year: 2028 });
});

test("maturityInfo: target age but no DOB -> age only, no year", () => {
  assert.deepEqual(maturityInfo({ maturityAge: 60 }, null, 2026), { age: 60, year: null });
});

test("maturityInfo: nothing set -> all null; age preferred over months", () => {
  assert.deepEqual(maturityInfo({}, 1988, 2026), { age: null, year: null });
  // both present -> age wins
  assert.deepEqual(maturityInfo({ maturityAge: 60, maturityMonths: 12 }, 1988, 2026), { age: 60, year: 2048 });
});

/* ---------------- lending & borrowing ledger ---------------- */
test("ledgerCashback: fixed returns the flat value; percent is % of amount", () => {
  assert.equal(ledgerCashback({ amount: 10000, cashbackMode: "fixed", cashback: 500 }), 500);
  assert.equal(ledgerCashback({ amount: 10000, cashbackMode: "percent", cashback: 5 }), 500);
  assert.equal(ledgerCashback({ amount: 8000, cashbackMode: "percent", cashback: 2.5 }), 200);
  assert.equal(ledgerCashback({ amount: 8000 }), 0);            // no cashback fields -> 0
  assert.equal(ledgerCashback(null), 0);
});

test("ledgerNet: debit adds (amount+extra−cashback), credit subtracts amount, cancelled counts only its fee", () => {
  approx(ledgerNet({ type: "debit", amount: 10000, cashbackMode: "percent", cashback: 5 }), 9500);
  approx(ledgerNet({ type: "debit", amount: 8000, extraCharges: 40 }), 8040);
  approx(ledgerNet({ type: "credit", amount: 5000 }), -5000);
  // cancelled order: principal never lent, so net is just any cancellation fee
  assert.equal(ledgerNet({ type: "debit", amount: 9999, cancelled: true }), 0);
  assert.equal(ledgerNet({ type: "credit", amount: 9999, cancelled: true }), 0);
  assert.equal(ledgerNet({ type: "debit", amount: 31321, extraCharges: 53, cancelled: true }), 53);
});

test("ledgerYear extracts the year from an ISO date", () => {
  assert.equal(ledgerYear("2024-03-14"), 2024);
  assert.equal(ledgerYear("2025-12-31"), 2025);
  assert.equal(ledgerYear(""), 0);
});

test("ledgerTotals: net, direction, per-year breakdown, cashback & cancelled tallies", () => {
  const txns = [
    { date: "2024-03-14", type: "debit", amount: 10000, cashbackMode: "percent", cashback: 5 }, // +9500
    { date: "2024-06-20", type: "debit", amount: 8000, extraCharges: 40 },                       // +8040
    { date: "2024-08-01", type: "credit", amount: 5000 },                                        // -5000
    { date: "2024-09-10", type: "debit", amount: 6000, cancelled: true },                        // 0
    { date: "2025-01-12", type: "credit", amount: 3000 }                                         // -3000
  ];
  const t = ledgerTotals(txns);
  approx(t.net, 9540);
  assert.equal(t.direction, "receive");
  assert.equal(t.cancelled, 1);
  approx(t.cashback, 500);
  assert.equal(t.count, 5);
  assert.equal(t.byYear.length, 2);
  approx(t.byYear.find(y => y.year === 2024).net, 12540);   // 9500 + 8040 − 5000
  approx(t.byYear.find(y => y.year === 2025).net, -3000);
  assert.equal(t.byYear[0].year, 2025);                          // sorted newest-first
});

test("ledgerTotals: per-year count excludes cancelled rows, tracked separately", () => {
  const t = ledgerTotals([
    { date: "2024-03-14", type: "debit", amount: 10000 },
    { date: "2024-06-20", type: "debit", amount: 8000 },
    { date: "2024-09-10", type: "debit", amount: 6000, cancelled: true },
    { date: "2025-01-12", type: "credit", amount: 3000 },
  ]);
  const y2024 = t.byYear.find(y => y.year === 2024);
  const y2025 = t.byYear.find(y => y.year === 2025);
  assert.equal(y2024.count, 2, "active rows only");
  assert.equal(y2024.cancelled, 1, "voided rows counted apart");
  assert.equal(y2025.count, 1);
  assert.equal(y2025.cancelled, 0);
  assert.equal(t.count, 4, "overall count still includes every row");
});

test("repayment (credit) rows never apply cashback or extra charges in any total, while preserving detection", () => {
  const repayWithOld = { date: "2026-01-10", type: "credit", amount: 5000, cashbackMode: "percent", cashback: 5, extraCharges: 40 };
  const repayCancelled = { date: "2026-01-11", type: "credit", amount: 2000, cashbackMode: "fixed", cashback: 100, extraCharges: 25, cancelled: true };
  assert.equal(isLedgerRepayment(repayWithOld), true);
  assert.equal(ledgerHasIgnoredRepaymentExtras(repayWithOld), true);
  assert.equal(ledgerCashback(repayWithOld), 0);
  assert.equal(ledgerExtraCharges(repayWithOld), 0);
  assert.equal(ledgerNet(repayWithOld), -5000);
  assert.equal(ledgerNet(repayCancelled), 0);
  const t = ledgerTotals([
    { date: "2026-01-01", type: "debit", amount: 10000, cashbackMode: "fixed", cashback: 200, extraCharges: 50 },
    repayWithOld,
    repayCancelled,
  ]);
  assert.equal(t.cashback, 200);
  assert.equal(t.extra, 50);
  assert.equal(t.repaid, 5000);
  assert.equal(t.lent, 9850);
  assert.equal(t.net, 4850);
  assert.equal(t.ignoredExtrasCount, 2);
  assert.equal(t.byYear[0].cashback, 200);
  assert.equal(t.byYear[0].ignoredExtrasCount, 2);
  // original stored values remain untouched
  assert.equal(repayWithOld.cashback, 5);
  assert.equal(repayWithOld.extraCharges, 40);
});

test("ledgerTotals: net-negative flips direction to 'owe'", () => {
  const t = ledgerTotals([
    { date: "2024-02-10", type: "credit", amount: 43000 },
    { date: "2024-05-05", type: "debit", amount: 6000 }
  ]);
  approx(t.net, -37000);
  assert.equal(t.direction, "owe");
});

/* ---- Portfolio duplicate detection: hand-typed row vs a synced broker row ---- */
const live = (o = {}) => ({ id: "live-kite-1", liveSync: true, category: "Kite", owner: "Arjun",
  subCategory: "Equity", invested: 100000, currentValue: 120000, ...o });
const manual = (o = {}) => ({ id: "m1", category: "Stocks", owner: "Arjun",
  subCategory: "Equity", invested: 95000, currentValue: 110000, ...o });

test("findLikelyDuplicateRows: flags a hand-typed row that mirrors a synced account", () => {
  const found = findLikelyDuplicateRows([manual(), live()]);
  assert.equal(found.length, 1);
  assert.equal(found[0].manualId, "m1");
  assert.equal(found[0].liveId, "live-kite-1");
  assert.equal(found[0].manualLabel, "Stocks");
});

test("findLikelyDuplicateRows: owner match ignores case and spacing", () => {
  assert.equal(findLikelyDuplicateRows([manual({ owner: "  arjun " }), live()]).length, 1);
});

test("findLikelyDuplicateRows: different owner or asset class is not a duplicate", () => {
  assert.equal(findLikelyDuplicateRows([manual({ owner: "Priya" }), live()]).length, 0);
  assert.equal(findLikelyDuplicateRows([manual({ subCategory: "Debt" }), live()]).length, 0);
});

test("findLikelyDuplicateRows: both invested AND current must agree", () => {
  // current is close but invested is far off (e.g. an EPF/NPS-style row) -> not flagged
  assert.equal(findLikelyDuplicateRows([manual({ invested: 40000 }), live()]).length, 0);
  assert.equal(findLikelyDuplicateRows([manual({ currentValue: 60000 }), live()]).length, 0);
});

test("findLikelyDuplicateRows: zero or blank values never match", () => {
  assert.equal(findLikelyDuplicateRows([manual({ invested: 0, currentValue: 0 }), live({ invested: 0, currentValue: 0 })]).length, 0);
  assert.equal(findLikelyDuplicateRows([manual({ invested: "" }), live()]).length, 0);
});

test("findLikelyDuplicateRows: only manual-vs-live pairs are compared", () => {
  assert.equal(findLikelyDuplicateRows([live(), live({ id: "live-kite-2" })]).length, 0);
  assert.equal(findLikelyDuplicateRows([manual(), manual({ id: "m2" })]).length, 0);
  assert.equal(findLikelyDuplicateRows([]).length, 0);
  assert.equal(findLikelyDuplicateRows(null).length, 0);
});

test("findLikelyDuplicateRows: tolerance is the documented constant and is overridable", () => {
  assert.equal(DUPLICATE_TOLERANCE, 0.15);
  const far = manual({ invested: 80000, currentValue: 100000 });          // ~20% off live
  assert.equal(findLikelyDuplicateRows([far, live()]).length, 0);
  assert.equal(findLikelyDuplicateRows([far, live()], 0.25).length, 1);
});

test("a past lower-my-EMI prepayment changes the EMI reported; a future one does not yet", () => {
  const loan = { principal: 1200000, annualRate: 0.1, tenureMonths: 120, startDate: "2020-01-01" };
  const full = loanState(loan).emi;
  const paid = at => loanState({ ...loan, prepayments: [{ month: at, amount: 300000, adjustMode: "emi" }] }).emi;
  assert.ok(paid(6) < full - 1000);
  approx(paid(119), full);
});

test("months are counted on the calendar, not from UTC midnight", () => {
  const now = new Date(), first = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-01`;
  const zone = process.env.TZ;
  process.env.TZ = "America/Los_Angeles";
  assert.equal(loanState({ principal: 1000, annualRate: 0.1, tenureMonths: 12, startDate: first }).paidMonths, 0);
  if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone;
});

test("a section marked as an expense stays one, whatever its name", () => {
  const row = { group: "External Help / Family Support", amount: 100 };
  assert.equal(isExternalHelpEntry(row, {}), true);
  assert.equal(isExternalHelpEntry(row, { [row.group]: { kind: "expense" } }), false);
});

test("a lowered EMI is reported apart from the original one the schedule starts from", () => {
  const loan = { principal: 1200000, annualRate: 0.12, tenureMonths: 120, startDate: "2000-01-01",
    prepayments: [{ month: 2, amount: 300000, adjustMode: "emi" }] };
  const state = loanState(loan);
  assert.ok(state.emi < state.baseEMI);
  const schedule = amortSchedule(loan.principal, loan.annualRate, loan.tenureMonths, state.baseEMI, 0, loan.prepayments);
  assert.strictEqual(schedule.rows[0].emi.toFixed(2), state.baseEMI.toFixed(2));
});
