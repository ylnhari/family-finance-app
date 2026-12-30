/* Unit tests for home-screen insights, widget config, and monthly snapshots.
   Run: node --test tests/insights.test.js */
"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  MAX_SNAPSHOTS,
  HOME_WIDGET_META,
  DEFAULT_HOME_WIDGETS,
  normalizeHomeWidgets,
  currentMonthKey,
  computeHomeTotals,
  topSpendingGroups,
  computeAssetAllocation,
  computeGoalsProgress,
  isGoalComplete,
  computeSalarySplit,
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
} = require("../public/insights.js");

function makeTestDB(overrides = {}) {
  return {
    settings: {
      currency: "INR",
      locale: "en-IN",
      predefined: {
        expenseGroupMeta: {
          Housing: { dim: "location", kind: "expense" },
          Food: { dim: "none", kind: "expense" },
          Transport: { dim: "person", kind: "expense" },
          "Family Help": { dim: "none", kind: "externalHelp" },
        },
      },
    },
    income: {
      persons: [
        {
          name: "Member A",
          salaryYears: [
            {
              year: 2026,
              components: [{ component: "BASIC", amount: 120000, scope: "gross" }],
              deductions: [{ component: "TAX", amount: 20000 }],
            },
          ],
        },
      ],
    },
    expenses: [
      { id: "e1", group: "Housing", category: "Rent", location: "City A", amount: 30000 },
      { id: "e2", group: "Food", category: "Groceries", amount: 15000 },
      { id: "e3", group: "Transport", category: "Fuel", person: "Member A", amount: 5000 },
      { id: "e4", group: "Family Help", category: "Support", amount: 10000 },
    ],
    monthlyInvestments: [
      { id: "m1", category: "MF SIP", deductedFrom: "IN HAND", amount: 20000 },
      { id: "m2", category: "PF", deductedFrom: "GROSS", amount: 10000 },
    ],
    portfolio: [
      { id: "p1", category: "Index Fund", subCategory: "Equity", invested: 500000, currentValue: 650000 },
    ],
    gold: [
      { id: "g1", person: "Member A", grams: 10, perGramValue: 7000, purchasePrice: 5000 },
    ],
    loans: [
      { id: "l1", name: "Home Loan", principal: 1000000, annualRate: 0.09, tenureMonths: 120, emi: 15000, status: "active" },
      { id: "l2", name: "Closed Loan", principal: 200000, annualRate: 0.1, tenureMonths: 24, emi: 9000, status: "closed" },
    ],
    goals: [
      { id: "go1", name: "Goal One", type: "Home", value: 500000, savedSoFar: 125000, downPayment: 400000, fulfilled: false },
      { id: "go2", name: "Goal Two", type: "Travel", value: 100000, savedSoFar: null, fulfilled: true },
    ],
    snapshots: [],
    ...overrides,
  };
}

test("normalizeHomeWidgets returns defaults, preserves order/visibility, and drops duplicates or unknowns", () => {
  const def = normalizeHomeWidgets(undefined);
  assert.deepEqual(def, DEFAULT_HOME_WIDGETS);
  assert.equal(def.length, HOME_WIDGET_META.length);

  const custom = normalizeHomeWidgets([
    { id: "goalsProgress", visible: false },
    { id: "unknownWidget", visible: true },
    { id: "goalsProgress", visible: true },
    "assetAllocation",
  ]);
  assert.equal(custom[0].id, "goalsProgress");
  assert.equal(custom[0].visible, false);
  assert.equal(custom[1].id, "assetAllocation");
  assert.equal(custom[1].visible, true);
  assert.equal(custom.length, HOME_WIDGET_META.length);
  assert.ok(custom.some(w => w.id === "netWorthTrend" && w.visible === true));
});

test("computeHomeTotals aggregates income, pure expenses (excl. external help), EMIs, investments, and assets", () => {
  const t = computeHomeTotals(makeTestDB());
  assert.equal(t.inHand, 100000);
  assert.equal(t.pureExpenses, 50000);
  assert.equal(t.outsideHelp, 10000);
  assert.equal(t.emiTotal, 15000);       // ignores closed loan
  assert.equal(t.invInHand, 20000);
  assert.equal(t.totalMonthlyInvestments, 30000);
  assert.equal(t.spent, 65000);          // expenses + active EMIs
  assert.equal(t.outflow, 85000);        // 50000 + 15000 + 20000
  assert.equal(t.surplus, 15000);
  assert.equal(t.savings, 35000);        // 20000 + 15000
  assert.ok(Math.abs(t.savingsRate - 0.35) < 1e-6);
  assert.equal(t.assets, 720000);        // 650000 + 70000
  assert.equal(t.liabilities, 1000000);  // no startDate -> full principal
  assert.equal(t.netWorth, -280000);
});

test("topSpendingGroups returns six largest groups plus an aggregated Other row", () => {
  const grouped = topSpendingGroups({
    Alpha: 700, Beta: 600, Gamma: 500, Delta: 400,
    Epsilon: 300, Zeta: 200, Eta: 100, Theta: 50,
  });
  assert.deepEqual(grouped.map(row => row.label),
    ["Alpha", "Beta", "Gamma", "Delta", "Epsilon", "Zeta", "Other"]);
  assert.equal(grouped[6].value, 150);
  assert.equal(grouped[6].isOther, true);
  assert.deepEqual(topSpendingGroups({ Food: 20, Rent: 80 }).map(row => row.label), ["Rent", "Food"]);
});

test("home allocation palette has distinct CSS-variable colours in both themes", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const css = fs.readFileSync(path.join(__dirname, "..", "public", "style.css"), "utf8");
  const app = fs.readFileSync(path.join(__dirname, "..", "public", "app.js"), "utf8");
  const light = css.match(/:root\{([\s\S]*?)\n\}/)[1];
  const dark = css.match(/:root\[data-theme="dark"\]\{([\s\S]*?)\n\}/)[1];
  for (const [theme, block] of [["light", light], ["dark", dark]]) {
    const colors = [...block.matchAll(/--home-chart-\d+:(#[0-9a-f]{6})/gi)].map(match => match[1].toLowerCase());
    assert.equal(colors.length, 10, `${theme} theme exposes ten home chart colours`);
    assert.equal(new Set(colors).size, colors.length, `${theme} home chart colours are distinct`);
  }
  for (let i = 1; i <= 10; i++) assert.match(app, new RegExp(`var\\(--home-chart-${i}\\)`));
  const homeSvg = app.slice(app.indexOf("function renderNetWorthTrendSVG"), app.indexOf("function renderHomeWidget"));
  assert.doesNotMatch(homeSvg, /(?:stroke|fill)="#[0-9a-f]/i, "home SVG colours come from CSS variables");
});

test("asset allocation and goal progress money math stays pure and sorted", () => {
  const db = makeTestDB();
  assert.deepEqual(computeAssetAllocation(db), [
    { label: "Equity", value: 650000 },
    { label: "Physical Gold", value: 70000 },
  ]);

  const goals = computeGoalsProgress(db);
  assert.equal(goals.doneCount, 1);
  assert.equal(goals.openGoals.length, 1);
  assert.equal(goals.openTarget, 500000);
  assert.equal(goals.completionRate, 0.5);
  assert.equal(goals.goalProgress.find(row => row.goal.id === "go1").funded, 0.25);
  assert.equal(goals.goalProgress.find(row => row.goal.id === "go2").funded, 1);
  assert.notEqual(goals.goalProgress.find(row => row.goal.id === "go1").saved, 400000,
    "planned down payment must not be treated as saved money");
});

test("emiLoadInsight warns strictly above 40% of in-hand and stays calm at or below 40%", () => {
  const high = emiLoadInsight({ inHand: 100000, emiTotal: 45000, activeLoanCount: 2 });
  assert.equal(high.warning, true);
  assert.equal(high.tone, "watch");
  assert.equal(high.icon, "!");
  assert.equal(high.sentence, "Loan payments use 45.0% of your in-hand income.");
  assert.match(high.explanation, /40%/);

  const exact40 = emiLoadInsight({ inHand: 100000, emiTotal: 40000, activeLoanCount: 1 });
  assert.equal(exact40.warning, false);

  const zero = emiLoadInsight({ inHand: 100000, emiTotal: 0, activeLoanCount: 0 });
  assert.equal(zero.tone, "good");
  assert.equal(zero.warning, false);
});

test("savingsRateBand classifies negative, thin, moderate, healthy, and strong", () => {
  assert.equal(savingsRateBand(-0.05).tone, "watch");
  assert.equal(savingsRateBand(0.05).tone, "watch");
  assert.equal(savingsRateBand(0.15).tone, "neutral");
  assert.equal(savingsRateBand(0.25).tone, "good");
  assert.equal(savingsRateBand(0.40).band, "Strong (35%+)");
});

test("biggestCostSection, investmentShare, outsideHelp, topSpendDimension, and goalsSummary insights compute expected values", () => {
  const db = makeTestDB();
  const totals = computeHomeTotals(db);

  const big = biggestCostSectionInsight(totals);
  assert.equal(big.group, "Housing");
  assert.equal(big.amount, 30000);
  assert.equal(big.number, "35.3%");
  assert.equal(big.sentence, "Housing is 35.3% of total monthly outflow.");

  const inv = investmentShareInsight(totals);
  assert.equal(inv.number, "20.0%");

  const help = outsideHelpInsight(totals);
  assert.equal(help.number, "20.0%");

  const tag = topSpendDimensionInsight(db, totals);
  assert.equal(tag.badge, "City A");
  assert.match(tag.explanation, /60\.0%/);

  const goals = goalsSummaryInsight(db);
  assert.equal(goals.number, "1 of 2");
  assert.equal(goals.badge, "1 open");
});

test("momOutflowInsight and computeNetWorthTrend show honest empty state with <2 snapshots and trends with >=2", () => {
  const emptyMom = momOutflowInsight([]);
  assert.equal(emptyMom.isEmpty, true);
  assert.equal(emptyMom.number, "0 of 2");

  const oneMom = momOutflowInsight([{ month: "2026-10", outflow: 80000, netWorth: 100000 }]);
  assert.equal(oneMom.isEmpty, true);
  assert.equal(oneMom.number, "1 of 2");

  const twoSnaps = [
    { month: "2026-11", outflow: 110000, netWorth: 520000 },
    { month: "2026-10", outflow: 100000, netWorth: 500000 },
  ];
  const mom = momOutflowInsight(twoSnaps);
  assert.equal(mom.isEmpty, false);
  assert.equal(mom.number, "10.0%");
  assert.equal(mom.tone, "watch");
  assert.equal(mom.icon, "↑");
  assert.equal(mom.sentence, "Monthly outflow rose 10.0% versus last month.");
  assert.equal(mom.fromMonth, "2026-10");
  assert.equal(mom.toMonth, "2026-11");

  const emptyTrend = computeNetWorthTrend([twoSnaps[0]]);
  assert.equal(emptyTrend.hasTrend, false);
  assert.equal(emptyTrend.count, 1);

  const trend = computeNetWorthTrend(twoSnaps);
  assert.equal(trend.hasTrend, true);
  assert.equal(trend.delta, 20000);
  assert.equal(trend.points[0].month, "2026-10");
  assert.equal(trend.points[1].month, "2026-11");
});

test("a fall in monthly outflow is a good, down-arrow insight", () => {
  const down = momOutflowInsight([
    { month: "2026-10", outflow: 100000 },
    { month: "2026-11", outflow: 90000 },
  ]);
  assert.equal(down.number, "10.0%");
  assert.equal(down.tone, "good");
  assert.equal(down.icon, "↓");
  assert.equal(down.sentence, "Monthly outflow fell 10.0% versus last month.");
});

test("computeNetWorthTrend reports month-over-month change, not the full history change", () => {
  const trend = computeNetWorthTrend([
    { month: "2026-09", netWorth: 100000 },
    { month: "2026-10", netWorth: 160000 },
    { month: "2026-11", netWorth: 150000 },
  ]);
  assert.equal(trend.delta, -10000);
  assert.equal(trend.overallDelta, 50000);
  assert.equal(trend.previous.month, "2026-10");
});

test("computeHomeInsights returns at most 4 inline-figure sentences and neutralizes hidden values", () => {
  const db = makeTestDB({
    snapshots: [
      { month: "2026-10", netWorth: 100000, assets: 500000, liabilities: 400000, inHand: 100000, outflow: 90000, investments: 20000, byGroup: {} },
      { month: "2026-11", netWorth: 120000, assets: 520000, liabilities: 400000, inHand: 100000, outflow: 85000, investments: 20000, byGroup: {} },
    ],
  });
  const cards = computeHomeInsights(db);
  assert.equal(cards.length, 4);
  assert.ok(cards.every(c => typeof c.sentence === "string" && /[.!]$/.test(c.sentence)));
  assert.ok(cards.every(c => c.sentence.includes(c.number)), "each sentence contains its figure inline");
  assert.ok(cards.every(c => ["good", "watch", "neutral"].includes(c.tone)));
  assert.ok(cards.some(c => c.id === "mom-outflow" && !c.isEmpty));

  const hidden = computeHomeInsights(db, {
    hideValues: true,
    formatMoney: value => `LEAK-${value}`,
    formatPct: value => `LEAK-${value}`,
  });
  for (const c of hidden) {
    assert.ok(!/\d/.test(c.number), `expected masked number, got ${c.number}`);
    assert.ok(c.number.includes("•••"), `expected mask characters in ${c.number}`);
    assert.equal(c.tone, "neutral");
    assert.equal(c.icon, "•");
    assert.ok(c.sentence.includes(c.number), `hidden sentence must contain its masked figure: ${c.sentence}`);
    assert.doesNotMatch(c.sentence, /rose|fell|overspent|exceeded/i);
    assert.doesNotMatch(c.sentence, /LEAK/);
    assert.equal(c.explanation, c.sentence);
    assert.equal(c.badge, "Values hidden");
    assert.equal(c.warning, false);
  }
});

test("buildMonthlySnapshot & recordMonthlySnapshot append once per calendar month and cap at 120", () => {
  assert.equal(currentMonthKey(new Date(2026, 11, 12)), "2026-12");

  const db = makeTestDB();
  const snap = buildMonthlySnapshot(db, "2026-12");
  assert.deepEqual(Object.keys(snap).sort(),
    ["assets", "byGroup", "cashExcluded", "inHand", "investments", "liabilities", "month", "netWorth", "outflow"]);
  assert.equal(snap.month, "2026-12");
  assert.equal(snap.netWorth, snap.assets - snap.liabilities);
  assert.equal(snap.byGroup["Family Help"], undefined);
  assert.equal(snap.byGroup.Housing, 30000);

  // First save of month appends
  const first = recordMonthlySnapshot([], db, "2026-12");
  assert.equal(first.appended, true);
  assert.equal(first.snapshots.length, 1);

  // Second save in same calendar month does NOT append or overwrite
  const editedDb = makeTestDB({ expenses: [{ id: "e1", group: "Housing", category: "Rent", amount: 99999 }] });
  const second = recordMonthlySnapshot(first.snapshots, editedDb, "2026-12");
  assert.equal(second.appended, false);
  assert.equal(second.snapshots.length, 1);
  assert.equal(second.snapshots[0].outflow, first.snapshots[0].outflow);

  // Cap at MAX_SNAPSHOTS (120): adding month 121 drops the oldest month
  const many = [];
  for (let i = 0; i < MAX_SNAPSHOTS; i++) {
    const yr = 2010 + Math.floor(i / 12);
    const mo = String((i % 12) + 1).padStart(2, "0");
    many.push({ month: `${yr}-${mo}`, netWorth: i, assets: i, liabilities: 0, inHand: 100, outflow: 50, investments: 10, byGroup: {} });
  }
  const capped = recordMonthlySnapshot(many, db, "2026-12", MAX_SNAPSHOTS);
  assert.equal(capped.appended, true);
  assert.equal(capped.snapshots.length, MAX_SNAPSHOTS);
  assert.equal(capped.snapshots[0].month, "2010-02");
  assert.equal(capped.snapshots[capped.snapshots.length - 1].month, "2026-12");
});

test("browser load: classic scripts share finance-math's const bindings", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const vm = require("node:vm");
  const context = vm.createContext({});
  for (const name of ["finance-math.js", "insights.js"]) {
    const file = path.join(__dirname, "..", "public", name);
    vm.runInContext(fs.readFileSync(file, "utf8"), context, { filename: name });
  }
  assert.equal(vm.runInContext("computeHomeTotals({}).netWorth", context), 0);
  assert.equal(vm.runInContext("computeGoalsProgress({goals:[{value:100,savedSoFar:25}]}).goalProgress[0].funded", context), 0.25);
});

test("a home layout never rearranged takes the new card order and keeps what was hidden", () => {
  const first = ["netWorthTrend", "monthlyCashflow", "spendBySection", "insights", "goalsProgress", "assetAllocation", "fire"]
    .map(id => ({ id, visible: id !== "insights" }));
  const out = normalizeHomeWidgets(first);
  assert.deepEqual(out.map(w => w.id), DEFAULT_HOME_WIDGETS.map(w => w.id));
  assert.equal(out.find(w => w.id === "insights").visible, false);
  assert.ok(out.find(w => w.id === "liquidity").visible);
});

test("computeSalarySplit divides in-hand into expenses, EMIs, investments and what is left", () => {
  const split = computeSalarySplit({
    income: { persons: [{ name: "A", salaryYears: [{ year: 2030, components: [{ name: "Basic", amount: 1000, type: "earning" }] }] }] },
    expenses: [{ group: "Food", amount: 300 }, { group: "Rent", amount: 200 }],
    monthlyInvestments: [{ category: "SIP", amount: 100 }, { category: "PF", amount: 50, deductedFrom: "SALARY" }],
  });
  assert.deepEqual(split.buckets.map(b => [b.id, b.value]),
    [["expenses", 500], ["emi", 0], ["invested", 100], ["left", split.inHand - 600]]);
  assert.equal(split.atSource, 50);
  assert.equal(Math.round(split.buckets.reduce((s, b) => s + b.share, 0) * 1000), 1000);
});

test("a goal is complete when ticked off or when savings cover it", () => {
  assert.equal(isGoalComplete({ fulfilled: true, value: 100 }), true);
  assert.equal(isGoalComplete({ value: 100, savedSoFar: 100 }), true);
  assert.equal(isGoalComplete({ value: 100, savedSoFar: 99 }), false);
  assert.equal(isGoalComplete({ value: 100 }), false);
});

test("months saved before cash balances were left out do not show as a fall", () => {
  const trend = computeNetWorthTrend([{ month: "2030-01", netWorth: 900 }, { month: "2030-02", netWorth: 500, cashExcluded: true }]);
  assert.equal(trend.hasTrend, false);
});

test("computeHomeTotals includes estimated gold in investment totals without distorting return %", () => {
  const t = computeHomeTotals(makeTestDB({
    gold: [
      { id: "g1", person: "Member A", grams: 10, perGramValue: 7000, purchasePrice: 5000 },
      { id: "g2", person: "Member A", grams: 5, perGramValue: 7000, purchasePrice: null },
      { id: "g3", person: "Member A", grams: 2, perGramValue: null, purchasePrice: null },
    ],
  }));
  assert.equal(t.totalInvestmentsCurrent, 650000 + 70000 + 35000);
  assert.equal(t.totalInvestmentsInvested, 500000 + 50000 + 35000);
  assert.equal(t.totalInvestmentsGain, 150000 + 20000);
  assert.ok(Math.abs(t.totalInvestmentsReturnPct - (170000 / 550000)) < 1e-9);
  assert.equal(t.goldTotals.unpricedCount, 1);
  assert.equal(t.goldTotals.estimatedCount, 1);
});

test("biggestCostSectionInsight ranks Loan EMIs and Investments alongside living expense groups", () => {
  const invBig = biggestCostSectionInsight({
    outflow: 100000,
    byGroup: { Housing: 25000, Food: 15000 },
    emiTotal: 20000,
    invInHand: 40000,
  });
  assert.equal(invBig.title, "Largest share of outflow");
  assert.equal(invBig.group, "Investments");
  assert.equal(invBig.amount, 40000);
  assert.equal(invBig.number, "40.0%");
  assert.equal(invBig.tone, "neutral");
  assert.equal(invBig.sentence, "Investments is 40.0% of total monthly outflow.");

  const invOver45 = biggestCostSectionInsight({
    outflow: 100000,
    byGroup: { Housing: 20000, Food: 10000 },
    emiTotal: 10000,
    invInHand: 60000,
  });
  assert.equal(invOver45.title, "Largest share of outflow");
  assert.equal(invOver45.group, "Investments");
  assert.equal(invOver45.tone, "neutral");
  assert.equal(invOver45.icon, "•");

  const emiBig = biggestCostSectionInsight({
    outflow: 100000,
    byGroup: { Housing: 20000, Food: 15000 },
    emiTotal: 50000,
    invInHand: 15000,
  });
  assert.equal(emiBig.title, "Largest share of outflow");
  assert.equal(emiBig.group, "Loan EMIs");
  assert.equal(emiBig.amount, 50000);
  assert.equal(emiBig.number, "50.0%");
  assert.equal(emiBig.tone, "watch");
  assert.equal(emiBig.icon, "!");
});
