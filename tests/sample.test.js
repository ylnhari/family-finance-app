/* Sample-data integrity + end-to-end calc invariants.
   Loads the committed demo dataset and runs the real pure calcs over it, so a
   regression in either the data or the math surfaces here. Run: node --test tests/sample.test.js */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { loanState, incomeTotalsForYear, computeGoldTotals, computeGoldGain, maturityInfo,
        num, goalFunding, expenseTotal, externalHelpTotal, expenseGroupTotals,
        ledgerNet, ledgerCashback, ledgerTotals,
        findLikelyDuplicateRows } = require("../public/finance-math.js");
const { computeHomeInsights, computeHomeTotals, computeNetWorthTrend,
        topSpendingGroups, biggestCostSectionInsight } = require("../public/insights.js");

const SAMPLE = path.join(__dirname, "..", "samples", "demo-finances.json");
const DB = JSON.parse(fs.readFileSync(SAMPLE, "utf8"));

test("sample: top-level shape has every section the app expects", () => {
  for (const k of ["settings", "income", "expenses", "monthlyInvestments",
                   "portfolio", "gold", "loans", "goals", "cards", "documents", "ledgers", "snapshots"]) {
    assert.ok(k in DB, `missing section: ${k}`);
  }
  assert.ok(Array.isArray(DB.income.persons) && DB.income.persons.length >= 2, "≥2 earners");
});

test("sample: lending ledgers cover 2 people, multi-year, %-cashback, cancelled & both directions", () => {
  assert.ok(Array.isArray(DB.ledgers) && DB.ledgers.length >= 2, "≥2 ledger people");
  const all = DB.ledgers.flatMap(L => L.transactions);
  assert.ok(all.some(t => t.cashbackMode === "percent"), "a %-cashback row to demo the feature");
  assert.ok(all.some(t => t.cancelled), "a cancelled (voided) row");
  assert.ok(all.some(t => num(t.extraCharges) > 0), "an extra-charges row");
  // a percent cashback resolves to a positive rupee value, and cancelled rows net zero
  const pct = all.find(t => t.cashbackMode === "percent" && !t.cancelled);
  assert.ok(ledgerCashback(pct) > 0, "percent cashback resolves to ₹");
  assert.equal(ledgerNet(all.find(t => t.cancelled)), 0, "cancelled row nets zero");
  // a multi-year person and both balance directions present
  assert.ok(DB.ledgers.some(L => ledgerTotals(L.transactions).byYear.length >= 2), "a multi-year ledger");
  const dirs = new Set(DB.ledgers.map(L => ledgerTotals(L.transactions).direction));
  assert.ok(dirs.has("receive"), "someone owes you");
  assert.ok(dirs.has("owe"), "you owe someone");
  assert.ok(all.some(t => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(t.id)),
    "an idempotent MCP-compatible ledger record");
  // one ledger-year must exceed a UI page (25 rows) so the "Show more" flow stays demoable
  const maxYearCount = Math.max(...DB.ledgers.flatMap(
    L => ledgerTotals(L.transactions).byYear.map(y => y.count)));
  assert.ok(maxYearCount > 25, "a single ledger year with >25 transactions (pagination demo)");
});

test("sample: every earner's salary years compute positive CTC & in-hand", () => {
  for (const p of DB.income.persons) {
    assert.ok((p.salaryYears || []).length >= 1, `${p.name} has years`);
    for (const yr of p.salaryYears) {
      const t = incomeTotalsForYear(yr);
      assert.ok(t.monthlyCtc > 0, `${p.name} ${yr.year} CTC > 0`);
      assert.ok(t.inHand > 0, `${p.name} ${yr.year} in-hand > 0`);
      assert.ok(t.inHand <= t.gross, "in-hand never exceeds gross");
      assert.ok(t.monthlyCtc >= t.gross, "CTC never below gross");
    }
  }
});

test("sample: multi-year earner exists (drives the salary growth chart)", () => {
  assert.ok(DB.income.persons.some(p => (p.salaryYears || []).length >= 2),
    "at least one earner needs ≥2 years for the growth chart");
});

test("sample: at least one loan demonstrates a prepayment, and all loans price out", () => {
  assert.ok(DB.loans.length >= 1);
  assert.ok(DB.loans.some(L => (L.prepayments || []).length > 0), "a loan should demo prepayment");
  for (const L of DB.loans) {
    const st = loanState(L);
    assert.ok(st.emi > 0, `${L.name} EMI > 0`);
    assert.ok(st.totalInterest >= 0, `${L.name} interest ≥ 0`);
    assert.ok(st.sched.months > 0 && st.sched.months <= 1200, `${L.name} terminates`);
    assert.ok(st.balance >= 0, `${L.name} balance ≥ 0`);
  }
});

test("sample: a prepayment actually reduces interest vs the same loan without it", () => {
  const L = DB.loans.find(x => (x.prepayments || []).length > 0);
  const withPre = loanState(L);
  const without = loanState({ ...L, prepayments: [] });
  assert.ok(withPre.totalInterest < without.totalInterest, "prepayment saves interest");
  assert.ok(withPre.sched.months <= without.sched.months, "prepayment doesn't lengthen loan");
});

test("sample: gold has priced, estimated (no buy price), and unpriced (no current value) entries", () => {
  const priced = DB.gold.filter(g => g.perGramValue > 0 && g.purchasePrice != null && g.purchasePrice > 0);
  const estimated = DB.gold.filter(g => g.perGramValue > 0 && g.purchasePrice == null);
  const unpriced = DB.gold.filter(g => !(g.perGramValue > 0));
  assert.ok(priced.length >= 1, "≥1 gold entry with rate + buy price (demo gain calc)");
  assert.ok(estimated.length >= 1, "≥1 gold entry with rate and no buy price (demo estimate)");
  assert.ok(unpriced.length >= 1, "≥1 gold entry with no current value (demo unpriced)");
  const g = computeGoldGain(DB.gold);
  assert.ok(g.inv > 0 && g.cur > 0, "gold gain computes over priced entries");
  const gt = computeGoldTotals(DB.gold);
  assert.ok(gt.estimatedCount >= 1 && gt.unpricedCount >= 1);
  assert.equal(gt.returnPct, gt.pricedGain / gt.pricedInv, "return % excludes estimates");
});

test("sample: lending includes legacy cashback/extra values on repayment rows (warning demo)", () => {
  const ignored = DB.ledgers.reduce((s, L) => s + ledgerTotals(L.transactions).ignoredExtrasCount, 0);
  assert.ok(ignored >= 1, "≥1 repayment row with old cashback/extraCharges");
});

test("sample: FIRE demonstrates Portfolio NPS beating typed, typed EPF, school fee warning, and Goals beating planner college", () => {
  const Fire = require("../public/fire-model.js");
  const fire = Fire.buildFirePlan(DB, DB.settings.fire);
  assert.strictEqual(fire.sources.epf.source, "typed");
  assert.strictEqual(fire.sources.nps.source, "portfolio");
  assert.strictEqual(fire.sources.nps.typedIgnored, true);
  assert.strictEqual(fire.sources.school.source, "planner");
  assert.strictEqual(fire.sources.school.differs, true);
  assert.strictEqual(fire.sources.college.source, "goals");
  assert.strictEqual(fire.sources.college.plannerIgnored, true);
});

test("sample: goals include loan-funded, cash, fulfilled, and a market-priced one", () => {
  assert.ok(DB.goals.some(g => g.loanAmount > 0), "a goal funded by loan");
  assert.ok(DB.goals.some(g => !g.loanAmount), "a cash goal");
  assert.ok(DB.goals.some(g => g.fulfilled), "a fulfilled goal");
  // a goal pre-loaded with a fetched price (demos the goal-price refresh feature end-to-end)
  const priced = DB.goals.find(g => g.currentMarketValue != null);
  assert.ok(priced, "a goal with fetched market value");
  assert.ok(priced.lastPriceFetch, "...and its last-fetch date, so the UI shows 'price as of'");
  const saved = DB.goals.find(g => g.savedSoFar > 0);
  assert.ok(saved, "a goal with user-entered saved-so-far money");
  assert.notEqual(saved.savedSoFar, saved.downPayment, "saved money is distinct from the down-payment plan");
  assert.ok(DB.goals.some(g => g.savedSoFar === null && !g.fulfilled), "an open goal with no savings recorded");
  assert.equal(goalFunding(saved).funded, saved.savedSoFar / (saved.currentMarketValue || saved.value));
  assert.equal(goalFunding(DB.goals.find(g => g.fulfilled)).funded, 1, "fulfilled goals are 100% funded");
});

test("sample: cards cover bank + no-bank + a closed card", () => {
  assert.ok(DB.cards.some(c => (c.bank || "").trim()), "a card with a bank");
  assert.ok(DB.cards.some(c => !(c.bank || "").trim()), "a no-bank card (food card)");
  assert.ok(DB.cards.some(c => c.status === "closed"), "a closed card");
});

test("sample: expense sections exercise all three dimension modes", () => {
  const meta = DB.settings.predefined.expenseGroupMeta || {};
  const dims = new Set(Object.values(meta).map(m => m.dim));
  for (const d of ["location", "person", "none"]) {
    assert.ok(dims.has(d), `expense dimension "${d}" demonstrated`);
  }
});

test("sample: outside help is present and excluded from expenses", () => {
  const meta = DB.settings.predefined.expenseGroupMeta || {};
  const help = externalHelpTotal(DB.expenses, meta);
  const expenses = expenseTotal(DB.expenses, meta);
  const raw = DB.expenses.reduce((sum, e) => sum + num(e.amount), 0);
  assert.ok(help > 0, "demo includes potential outside help");
  assert.ok(DB.expenses.some(e => /external help|family support/i.test(e.group || "")));
  assert.equal(expenses + help, raw, "outside help is not counted as expense");
  assert.equal(meta["External Help / Family Support"].kind, "externalHelp");
  const groups = expenseGroupTotals(DB.expenses, meta);
  assert.equal(groups["External Help / Family Support"], undefined);
  assert.equal(Object.values(groups).reduce((sum, amount) => sum + amount, 0), expenses);
});

test("sample: monthly investments cover IN HAND / GROSS / CTC sources", () => {
  const sources = new Set(DB.monthlyInvestments.map(i => i.deductedFrom));
  for (const s of ["IN HAND", "GROSS", "CTC"]) assert.ok(sources.has(s), `${s} source present`);
});

test("sample: family members have dates of birth (drives age-based maturity)", () => {
  const meta = DB.settings.personMeta || {};
  for (const name of DB.settings.persons) {
    assert.ok(meta[name] && meta[name].dob, `${name} has a DOB`);
    assert.ok(!isNaN(new Date(meta[name].dob)), `${name} DOB is a valid date`);
  }
});

test("sample: an age-based maturity holding resolves to an age + future year", () => {
  const h = DB.portfolio.find(p => p.maturityAge > 0);
  assert.ok(h, "a holding matures at a target age (e.g. PPF/NPS at 60)");
  const birthYear = new Date(DB.settings.personMeta[h.owner].dob).getFullYear();
  const m = maturityInfo(h, birthYear, new Date().getFullYear());
  assert.equal(m.age, h.maturityAge);
  assert.equal(m.year, birthYear + h.maturityAge);
  assert.ok(m.year > new Date().getFullYear(), "maturity year is in the future");
});

test("sample: a hand-typed Equity row mirrors the synced demo broker account (double-count warning is demoable)", () => {
  // The demo Kite account is seeded in server.py ensure_demo_invest_data() (owner Arjun:
  // 40 x 510 + 120 x 92 invested = 31,440; 40 x 585 + 120 x 88 now = 33,960). The live row
  // is injected server-side, so rebuild it here and prove the committed sample row would be
  // flagged. tests/test_server.py checks the same thing against the real seeded data.
  const liveKite = { id: "live-kite-1", liveSync: true, category: "Kite - demo", owner: "Arjun",
                     subCategory: "Equity", invested: 31440, currentValue: 33960 };
  const found = findLikelyDuplicateRows([...DB.portfolio, liveKite]);
  assert.equal(found.length, 1, "exactly the one demo duplicate is flagged, no false positives");
  assert.equal(found[0].manualId, "pf09");
});

test("sample: monthly snapshots drive home trend and month-over-month insight", () => {
  assert.ok(Array.isArray(DB.snapshots) && DB.snapshots.length >= 2, "≥2 demo snapshots");
  for (let i = 0; i < DB.snapshots.length; i++) {
    const s = DB.snapshots[i];
    assert.match(s.month, /^\d{4}-\d{2}$/, "valid YYYY-MM month");
    for (const k of ["netWorth", "assets", "liabilities", "inHand", "outflow", "investments", "byGroup"]) {
      assert.ok(k in s, `snapshot missing ${k}`);
    }
    assert.equal(s.netWorth, s.assets - s.liabilities, `${s.month} netWorth = assets - liabilities`);
    if (i > 0) assert.ok(s.month > DB.snapshots[i - 1].month, "snapshots strictly chronological");
  }
  const trend = computeNetWorthTrend(DB.snapshots);
  assert.equal(trend.hasTrend, true);
  assert.ok(trend.delta > 0, "demo net worth grows across snapshots");
  /* Cash is left out on both sides, so the demo never shows a drop that did not happen. */
  const now = computeHomeTotals(DB), last = DB.snapshots[DB.snapshots.length - 1];
  assert.equal(last.cashExcluded, true);
  assert.ok(Math.round(now.netWorth) >= last.netWorth, `today ${now.netWorth} is not below the last snapshot ${last.netWorth}`);
  const insights = computeHomeInsights(DB);
  assert.ok(insights.length >= 1 && insights.length <= 4, "up to 4 home insights generated");
  const mom = insights.find(c => c.id === "mom-outflow");
  assert.ok(mom && !mom.isEmpty, "MoM outflow insight active on demo snapshots");
});

test("sample: spending groups visibly demonstrate top six plus Other", () => {
  const rows = topSpendingGroups(computeHomeTotals(DB).byGroup, 6);
  assert.equal(rows.length, 7, "six named groups plus Other");
  assert.equal(rows[6].label, "Other");
  assert.ok(rows[6].value > 0, "Other aggregates a real fake-demo expense");
});

test("demo data carries FIRE settings for the planner page", () => {
  const fire = require("../samples/demo-finances.json").settings.fire;
  assert.ok(fire.plan.targetAge > 0, "demo shows the planner's chosen age");
  assert.ok(fire.plan.healthCover > 0, "demo shows a health cover");
  assert.ok(fire && fire.plan.collegeCost > 0 && fire.plan.houseCost > 0 && fire.plan.parentsYearly > 0);
});

test("sample: FIRE history is comparable with today's projection", () => {
  const Fire = require("../public/fire-model.js");
  const db = require("../samples/demo-finances.json");
  assert.ok(db.fireHistory.length >= 2, "≥2 demo FIRE months");
  const entry = Fire.fireHistoryEntry(Fire.computeFirePlan(db, db.settings.fire));
  const comparison = Fire.compareFireHistory(db.fireHistory, entry);
  assert.ok(comparison.previous.fiMonth);
  assert.strictEqual(comparison.previous.model, entry.model);
  assert.strictEqual(comparison.assumptionsChanged, false);
});

test("demo data shows a row imported from Fold", () => {
  const demo = require("../samples/demo-finances.json");
  assert.ok(demo.portfolio.some(row => row.source === "fold" && row.foldKey));
});

test("sample: pot notes and every home card's page have demo records", () => {
  const demo = require("../samples/demo-finances.json");
  assert.ok(demo.settings.fire.potNotes.health.length);
  for (const key of ["cards", "documents", "ledgers"]) assert.ok(demo[key].length, key);
});

test("sample: biggestCostSectionInsight reports the truly largest component of outflow", () => {
  const totals = computeHomeTotals(DB);
  const big = biggestCostSectionInsight(totals);
  assert.ok(big);
  const candidates = [...Object.values(totals.byGroup), totals.emiTotal, totals.invInHand];
  assert.equal(big.amount, Math.max(...candidates));
  assert.equal(big.group, "Investments");
});

test("sample: latest snapshot and fireHistory agree with current expenses and liabilities", () => {
  const Fire = require("../public/fire-model.js");
  const totals = computeHomeTotals(DB);
  const lastSnap = DB.snapshots[DB.snapshots.length - 1];
  const lastFire = DB.fireHistory[DB.fireHistory.length - 1];
  assert.equal(lastSnap.month, lastFire.month);
  const groupSum = Object.values(lastSnap.byGroup).reduce((s, v) => s + v, 0);
  assert.equal(groupSum, totals.pureExpenses);
  const expectedOutflow = totals.pureExpenses + totals.invInHand + totals.emiTotal;
  assert.ok(Math.abs(lastSnap.outflow - expectedOutflow) <= 1, `${lastSnap.outflow} ≈ ${expectedOutflow}`);
  assert.equal(lastSnap.liabilities, lastFire.liabilities);
  assert.equal(lastFire.expenses, totals.pureExpenses);
  const expectedCashLeft = totals.inHand - totals.pureExpenses - totals.invInHand - totals.emiTotal;
  assert.ok(Math.abs(lastFire.cashLeft - expectedCashLeft) <= 1, `${lastFire.cashLeft} ≈ ${expectedCashLeft}`);
  const realEstate = DB.portfolio.filter(Fire.isRealEstate).reduce((s, r) => s + num(r.currentValue), 0);
  assert.equal(lastFire.netAssets, (lastSnap.assets - realEstate) - lastFire.liabilities);
});
