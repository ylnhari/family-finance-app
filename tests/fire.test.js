"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const Fire = require("../public/fire-model.js");
const demo = require("../samples/demo-finances.json");

const asOf = "2026-01-01";
const run = (db, settings) => Fire.computeFirePlan(db, settings, { asOf });

test("demo data produces a funded projection from app records", () => {
  const fire = run(demo, demo.settings.fire);
  assert.strictEqual(fire.ready, true);
  assert.strictEqual(fire.result.status, "funded");
  assert.ok(fire.summary.yearsToFi > 0 && fire.summary.targetCorpus > 0);
  assert.strictEqual(fire.mapping.householdExpense > 0, true);
});

test("blank data gives no projection and names what is missing", () => {
  const fire = run({}, {});
  assert.strictEqual(fire.ready, false);
  assert.strictEqual(fire.result, null);
  assert.strictEqual(fire.summary.targetCorpus, null);
  assert.deepStrictEqual(fire.missing.filter(m => m.required).map(m => m.route), ["income", "expenses"]);
});

test("a new user gets no invented goals", () => {
  // The demo has a college goal, which sets the college cost; with goals off nothing may be made up.
  const { inputs } = run(demo, { includeGoals: false });
  for (const key of ["collegeCost", "floaterYearly", "parentsYearly", "healthBuffer", "houseCost", "partTimeMonthly", "passiveMonthly"]) {
    assert.strictEqual(inputs[key], 0, key);
  }
});

test("real estate is out, gold and goals are in, until toggled", () => {
  const base = run(demo, {}).mapping;
  assert.ok(base.excludedRealEstate > 0 && base.otherGoals > 0);
  assert.strictEqual(run(demo, { includeRealEstate: true }).mapping.financialAssets - base.financialAssets, base.excludedRealEstate);
  assert.strictEqual(base.financialAssets - run(demo, { includeGold: false }).mapping.financialAssets, base.physicalGold);
  assert.strictEqual(run(demo, { includeGoals: false }).mapping.otherGoals, 0);
});

test("saved settings keep only known assumptions of the right type", () => {
  const clean = Fire.normalizeFireSettings({ plan: { nope: 1, houseCost: "40", inflCpi: 0.07, takeHome: 1 }, edits: { loans: [] } });
  assert.deepStrictEqual(clean.plan, { inflCpi: 0.07 });
  assert.deepStrictEqual(clean.edits, {});
});

test("edits sit on top of the saved plan and leave it unchanged", () => {
  const fire = run(demo, { plan: { inflCpi: 0.06 }, edits: { inflCpi: 0.08 } });
  assert.strictEqual(fire.inputs.inflCpi, 0.06);
  assert.strictEqual(fire.effective.inflCpi, 0.08);
});

test("locked retirement balances come out of the spendable investments (Portfolio row beats typed)", () => {
  // demo has NPS Tier 1 = 880,000 in Portfolio and NO EPF row
  const open = run(demo, {}).inputs;
  const locked = run(demo, { plan: { epf: 500000, nps: 100000 } }).inputs;
  assert.strictEqual(open.nps, 880000);
  assert.strictEqual(locked.nps, 880000);
  assert.strictEqual(locked.epf, 500000);
  assert.strictEqual(open.investments - locked.investments, 500000);
});

test("EPF and NPS: Portfolio row beats typed value; typed is used only when there is no row; source is reported", () => {
  const dbWithBoth = {
    income: { persons: [{ name: "Asha" }] }, expenses: [], goals: [],
    portfolio: [
      { category: "EPF - Asha", owner: "Asha", subCategory: "Debt", currentValue: 400000 },
      { category: "NPS Tier 1", owner: "Asha", subCategory: "Fixed", currentValue: 250000 },
    ],
  };
  const both = Fire.buildFirePlan(dbWithBoth, { plan: { epf: 999999, nps: 888888 } });
  assert.strictEqual(both.effective.epf, 400000);
  assert.strictEqual(both.effective.nps, 250000);
  assert.strictEqual(both.sources.epf.source, "portfolio");
  assert.strictEqual(both.sources.epf.typedIgnored, true);
  assert.strictEqual(both.sources.epf.typedValue, 999999);
  assert.strictEqual(both.sources.nps.source, "portfolio");
  assert.strictEqual(both.sources.nps.typedIgnored, true);

  const dbNoRows = { income: { persons: [{ name: "Asha" }] }, expenses: [], goals: [], portfolio: [] };
  const typed = Fire.buildFirePlan(dbNoRows, { plan: { epf: 600000, nps: 150000 } });
  assert.strictEqual(typed.effective.epf, 600000);
  assert.strictEqual(typed.effective.nps, 150000);
  assert.strictEqual(typed.sources.epf.source, "typed");
  assert.strictEqual(typed.sources.epf.typedIgnored, false);
  assert.strictEqual(typed.sources.nps.source, "typed");
});

test("page is self-contained and every script it names exists", () => {
  const dir = path.join(__dirname, "..", "public");
  const html = fs.readFileSync(path.join(dir, "fire.html"), "utf8");
  assert.ok(!/(src|href)="https?:/.test(html));
  for (const [, file] of html.matchAll(/(?:src|href)="([\w-]+\.(?:js|css))"/g)) assert.ok(fs.existsSync(path.join(dir, file)), file);
});

const copy = value => JSON.parse(JSON.stringify(value));
const entryFor = (db, when = asOf) => Fire.fireHistoryEntry(Fire.computeFirePlan(db, db.settings.fire, { asOf: when }));

test("app records cannot be typed over on the FIRE page", () => {
  const saved = { plan: { takeHome: 1, investments: 1 }, edits: { nowMonthly: 1 } };
  assert.deepStrictEqual(run(demo, saved).inputs, run(demo, {}).inputs);
});

test("the headline target is the plan model's own figure", () => {
  const fire = run(demo, demo.settings.fire);
  const Plan = require("../public/fire-plan-model.js");
  assert.strictEqual(fire.current.target, Plan.compute(fire.effective, { headlineOnly: true }).corpus.today);
});

test("rising expenses push the date out, and falling loans are read from the app", () => {
  const dearer = copy(demo);
  dearer.expenses.forEach(row => { row.amount = Math.round(row.amount * 1.15); });
  const before = entryFor(demo);
  const after = entryFor(dearer);
  assert.ok(after.fiMonth > before.fiMonth);
  /* The target itself can fall when the date moves out: there are fewer retired years to fund. */
  assert.ok(after.cashLeft < before.cashLeft && after.target !== before.target);
  const cleared = copy(demo);
  cleared.loans = [];
  assert.strictEqual(entryFor(cleared).liabilities, 0);
});

test("history keeps one row a month and reports movement against the previous one", () => {
  const db = copy(demo);
  db.fireHistory = [];
  const first = Fire.recordFireHistory(db, { asOf: "2026-01-05" });
  assert.strictEqual(first.changed, true);
  db.fireHistory = first.history;
  assert.strictEqual(Fire.recordFireHistory(db, { asOf: "2026-01-05" }).changed, false);
  assert.strictEqual(Fire.compareFireHistory(db.fireHistory, first.history[0]).state, "first");

  const entry = first.history[0];
  const later = { ...entry, month: "2026-02", fiMonth: Fire.addMonths(entry.fiMonth, 3) };
  const moved = Fire.compareFireHistory(db.fireHistory, later);
  assert.deepStrictEqual([moved.state, moved.months], ["later", 3]);
  assert.match(Fire.movementText(moved), /3 months later since 2026-01/);
  const sooner = { ...later, fiMonth: Fire.addMonths(entry.fiMonth, -1) };
  assert.match(Fire.movementText(Fire.compareFireHistory(db.fireHistory, sooner)), /1 month sooner/);
  assert.strictEqual(Fire.compareFireHistory(db.fireHistory, { ...later, model: 99 }).state, "model");
  assert.strictEqual(Fire.compareFireHistory(db.fireHistory, { ...later, fiMonth: null }).state, "lost");
  assert.match(Fire.movementText(Fire.compareFireHistory(db.fireHistory, { ...later, assumptions: "x" })), /assumptions also changed/);
});

test("no history is written without enough data", () => {
  assert.deepStrictEqual(Fire.recordFireHistory({}), { history: [], changed: false });
});

const Plan = require("../public/fire-plan-model.js");
const plan = extra => Plan.planner({ age: 32, ...extra });

test("untouched sliders leave the plan exactly as before", () => {
  const out = plan({});
  assert.strictEqual(out.inputs.planInvest, -1);
  assert.strictEqual(out.fire.month, Plan.compute({ age: 32 }, { headlineOnly: true }).retire.month);
});

test("the monthly amount for a chosen age is just enough to retire then", () => {
  const first = plan({ targetAge: 52, planInvest: 0 });
  const need = first.target.monthly;
  assert.ok(need > 0);
  assert.strictEqual(plan({ targetAge: 52, planInvest: need }).target.ok, true);
  assert.strictEqual(plan({ targetAge: 52, planInvest: need - 1000 }).target.ok, false);
});

test("investing more and stepping it up never delays retirement", () => {
  const month = extra => { const out = plan(extra); return out.fire ? out.fire.month : Infinity; };
  assert.ok(month({ planInvest: 150000 }) <= month({ planInvest: 50000 }));
  assert.ok(month({ planInvest: 50000, investStepUp: 0.1 }) <= month({ planInvest: 50000, investStepUp: 0 }));
});

test("growth is shown by asset, and money lasts longer when you stop later", () => {
  const soon = plan({ targetAge: 40, planInvest: 60000 });
  const late = plan({ targetAge: 60, planInvest: 60000 });
  const row = soon.series[0];
  assert.ok(row.equity > 0 && row.debt > 0 && row.gold > 0 && row.epf > 0 && row.nps > 0 && row.need > 0);
  assert.ok(soon.series.some(r => r.phase === "retired"));
  const age = value => value === null ? Infinity : value;
  assert.ok(age(late.lasts.typical) >= age(soon.lasts.typical));
  assert.ok(age(soon.lasts.unlucky) <= age(soon.lasts.typical));
});

test("a target age already passed means a year from now, not an empty answer", () => {
  const out = Plan.planner({ age: 50, targetAge: 45 });
  assert.strictEqual(out.target.age, 51);
});

test("levers say how far each change moves the date", () => {
  const out = plan({ planInvest: 80000 });
  const move = key => out.levers.find(lever => lever.key === key).months;
  assert.ok(move("save") <= 0 && move("spend") <= 0);
  assert.ok(move("markets") >= 0 && move("prices") >= 0);
});

test("turning a person off leaves out their income, holdings and investing only", () => {
  const all = run(demo, demo.settings.fire);
  const some = run(demo, { ...demo.settings.fire, excludeOwners: ["Priya"] });
  assert.ok(all.owners.length >= 2 && all.owners.every(owner => owner.counted));
  assert.strictEqual(some.owners.find(owner => owner.name === "Priya").counted, false);
  assert.ok(some.mapping.takeHome < all.mapping.takeHome);
  assert.ok(some.mapping.financialAssets + some.mapping.ownCash < all.mapping.financialAssets + all.mapping.ownCash);
  assert.strictEqual(some.mapping.householdExpense, all.mapping.householdExpense);
});

test("slider and owner choices survive saving; junk does not", () => {
  const saved = Fire.normalizeFireSettings({ excludeOwners: ["A", "A", 7, ""], edits: { planInvest: 1000, targetAge: 50, investStepUp: 0.1, takeHome: 5 } });
  assert.deepStrictEqual(saved.excludeOwners, ["A"]);
  assert.deepStrictEqual(saved.edits, { planInvest: 1000, investStepUp: 0.1, targetAge: 50 });
});

test("the page's answers add up, in today's money", () => {
  const out = plan({ collegeCost: 2000000, childAge: 5, floaterYearly: 30000, healthBuffer: 500000, targetAge: 50 });
  const r = out.report;
  const parts = r.living + r.emergency + r.house + r.other + r.owed + r.education + r.health;
  assert.ok(Math.abs(parts - r.total) < 1);
  assert.ok(Math.abs(r.yearly * r.multiple - r.living) < 1);
  assert.strictEqual(r.growth[r.growth.length - 1].age, out.target.age);
  assert.ok(Math.abs(r.growth[r.growth.length - 1].total - r.have) < 1);
  assert.strictEqual(r.canSpend >= r.planned, out.target.ok);
});

test("with no chosen age the page shows the earliest one", () => {
  const auto = plan({ targetAge: undefined });
  assert.strictEqual(auto.auto, true);
  assert.strictEqual(auto.target.age, Math.ceil(auto.fire.age - 1e-6));
  assert.strictEqual(plan({ targetAge: 55 }).auto, false);
});

test("education has its own year and monthly saving; no cost means no saving", () => {
  const c = plan({ collegeCost: 2000000, childAge: 8, collegeAge: 18 }).report.college;
  assert.strictEqual(c.year, 2036);
  assert.ok(c.then > c.cost && c.monthly > 0 && c.monthly * 120 < c.then);
  assert.strictEqual(plan({ collegeCost: 0 }).report.college.monthly, 0);
});

test("typed retirement categories become the budget, and can be cleared", () => {
  const typed = run(demo, { retireSplit: { Housing: 40000, Food: 30000, bad: -1, text: "9" } });
  assert.deepStrictEqual(typed.settings.retireSplit, { Housing: 40000, Food: 30000 });
  assert.strictEqual(typed.effective.retireMonthly, 70000);
  assert.strictEqual(typed.effective.stayMonthly, 70000);
  assert.strictEqual(run(demo, { retireSplit: {} }).effective.retireMonthly, run(demo, {}).effective.retireMonthly);
});

test("spending groups and each person's holdings come from the records", () => {
  const fire = run(demo, {});
  /* School fees are in the education pot, not in the spending that carries on. */
  assert.strictEqual(fire.spendGroups.reduce((sum, g) => sum + g.amount, 0), fire.inputs.nowMonthly);
  assert.ok(fire.mapping.householdExpense > fire.inputs.nowMonthly);
  const held = fire.owners.reduce((sum, owner) => sum + owner.value, 0);
  assert.strictEqual(held, fire.mapping.financialAssets + fire.mapping.ownCash);
  assert.deepStrictEqual(run({}, {}).spendGroups, []);
});

test("a listed school fee is counted once, planner beats Expenses and warns when they differ", () => {
  const listed = run(demo, {});
  const fees = listed.mapping.householdExpense - listed.inputs.nowMonthly;
  assert.ok(fees > 0);
  assert.strictEqual(listed.inputs.schoolNowYearly, fees * 12);
  assert.strictEqual(listed.sources.school.source, "expenses");
  assert.strictEqual(listed.sources.school.differs, false);

  const overridden = run(demo, { plan: { schoolNowYearly: 90000 } });
  assert.strictEqual(overridden.inputs.schoolNowYearly, 90000);
  assert.strictEqual(overridden.inputs.nowMonthly, listed.inputs.nowMonthly); // Expenses row not also in living spend
  assert.strictEqual(overridden.sources.school.source, "planner");
  assert.strictEqual(overridden.sources.school.differs, true);
  assert.strictEqual(overridden.sources.school.expensesYearly, fees * 12);

  const matching = run(demo, { plan: { schoolNowYearly: fees * 12 } });
  assert.strictEqual(matching.sources.school.differs, false);

  /* Nobody of school age: the entry is ordinary spending. */
  assert.strictEqual(run(demo, { plan: { childAge: 1 } }).inputs.nowMonthly, listed.mapping.householdExpense);
});

test("money you type is not clamped, and a split of zeros means zero", () => {
  const Plan = require("../public/fire-plan-model.js");
  assert.strictEqual(Plan.normalize({ retireMonthly: 500000 }).retireMonthly, 500000);
  assert.strictEqual(Plan.normalize({ retireMonthly: 5000 }).retireMonthly, 5000);
  assert.strictEqual(Plan.normalize({ retEquity: 9 }).retEquity, 0.16);
  assert.strictEqual(Fire.buildFirePlan(demo, { retireSplit: { Food: 0 } }).effective.retireMonthly, 0);
});

test("leaving someone out uses their Portfolio EPF row when one exists (never falling back to typed)", () => {
  const db = { income: { persons: [{ name: "Asha" }, { name: "Ravi" }] }, expenses: [], goals: [], portfolio: [
    { category: "EPF", owner: "Ravi", subCategory: "Debt", currentValue: 300 },
    { category: "Flat", owner: "Family", subCategory: "Real Estate", currentValue: 900 }] };
  const plan = { epf: 1000, nps: 50 };
  assert.strictEqual(Fire.buildFirePlan(db, { plan }).effective.epf, 300);
  assert.strictEqual(Fire.buildFirePlan(db, { plan }).sources.epf.source, "portfolio");
  assert.strictEqual(Fire.buildFirePlan(db, { plan, excludeOwners: ["Ravi"] }).effective.epf, 0);
  assert.strictEqual(Fire.buildFirePlan(db, { plan }).effective.nps, 50);
  assert.strictEqual(Fire.buildFirePlan(db, { plan }).sources.nps.source, "typed");
  /* An owner with nothing that counts gets no chip. */
  assert.deepStrictEqual(Fire.buildFirePlan(db, {}).owners.map(o => o.name), ["Asha", "Ravi"]);
});

test("pot notes keep short plain strings only", () => {
  const out = FireModel.normalizeFireSettings({ potNotes: { education: ["  estimate  ", 5, ""], health: "x", other: ["y"] } });
  assert.deepEqual(out.potNotes, { education: ["estimate"], health: [] });
});

test("college: an entry in Goals beats the planner Education pot, never counts both, and says which is used", () => {
  const db = { income: { persons: [] }, expenses: [], portfolio: [], goals: [
    { id: "g1", name: "Child degree", type: "Education", value: 500 }, { id: "g2", name: "Trip", type: "Travel", value: 100 }] };
  const noPlanner = Fire.buildFirePlan(db, {});
  assert.equal(noPlanner.effective.collegeCost, 500);
  assert.equal(noPlanner.effective.otherGoals, 100);
  assert.equal(noPlanner.sources.college.source, "goals");
  assert.equal(noPlanner.sources.college.plannerIgnored, false);

  const withPlanner = Fire.buildFirePlan(db, { plan: { collegeCost: 1000 } });
  assert.equal(withPlanner.effective.collegeCost, 500);
  assert.equal(withPlanner.effective.otherGoals, 100);
  assert.equal(withPlanner.sources.college.source, "goals");
  assert.equal(withPlanner.sources.college.plannerIgnored, true);
  assert.equal(withPlanner.sources.college.plannerValue, 1000);

  const noGoal = Fire.buildFirePlan({ ...db, goals: [db.goals[1]] }, { plan: { collegeCost: 1000 } });
  assert.equal(noGoal.effective.collegeCost, 1000);
  assert.equal(noGoal.effective.otherGoals, 100);
  assert.equal(noGoal.sources.college.source, "planner");
});

test("bank and wallet balances are left out of net worth, allocation and FIRE", () => {
  const Insights = require("../public/insights.js");
  const db = { income: { persons: [] }, expenses: [], goals: [], portfolio: [
    { category: "Fund", subCategory: "Equity", owner: "Asha", invested: 100, currentValue: 100 },
    { category: "Demo Bank", subCategory: "Liquidity", owner: "Asha", invested: 900, currentValue: 900 }] };
  assert.equal(Insights.computeHomeTotals(db).netWorth, 100);
  assert.deepEqual(Insights.computeAssetAllocation(db).map(row => row.label), ["Equity"]);
  const fire = Fire.buildFirePlan(db, {});
  assert.deepEqual([fire.inputs.investments, fire.inputs.cash], [100, 0]);
});

test("browser load: the FIRE scripts compute from the demo data without require", () => {
  const vm = require("node:vm");
  const context = vm.createContext({});
  for (const name of ["finance-math.js", "fire-plan-model.js", "fire-model.js"]) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "public", name), "utf8"), context, { filename: name });
  }
  context.demo = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "samples", "demo-finances.json"), "utf8"));
  assert.equal(vm.runInContext("FireModel.computeFirePlan(demo, demo.settings.fire).ready", context), true);
});

test("leaving someone out takes only their share of EPF that no row explains", () => {
  const db = { income: { persons: [{ name: "Asha" }, { name: "Ravi" }] }, expenses: [], goals: [], portfolio: [
    { category: "Fund", owner: "Asha", subCategory: "Equity", currentValue: 750 },
    { category: "Fund", owner: "Ravi", subCategory: "Equity", currentValue: 250 }] };
  const plan = { epf: 1000, nps: 0 };
  assert.strictEqual(Fire.buildFirePlan(db, { plan }).effective.epf, 1000);
  assert.strictEqual(Fire.buildFirePlan(db, { plan, excludeOwners: ["Ravi"] }).effective.epf, 750);
});

test("leaving everyone out leaves no EPF behind, and gold counts toward the share", () => {
  const db = { income: { persons: [{ name: "Asha" }, { name: "Ravi" }] }, expenses: [], goals: [], portfolio: [],
    gold: [{ person: "Asha", grams: 3, perGramValue: 100 }, { person: "Ravi", grams: 1, perGramValue: 100 }] };
  const plan = { epf: 1000, nps: 0 };
  assert.strictEqual(Fire.buildFirePlan(db, { plan, excludeOwners: ["Ravi"] }).effective.epf, 750);
  assert.strictEqual(Fire.buildFirePlan(db, { plan, excludeOwners: ["Asha", "Ravi"] }).effective.epf, 0);
});

test("college matching respects goal type and excludes non-college goals even with college keywords", () => {
  // Negative cases: other goal types must NEVER match college
  for (const goal of [
    { name: "360-degree camera", type: "Gadget" },
    { name: "College reunion trip", type: "Travel" },
    { name: "College laptop", type: "Gadget" },
    { name: "Degree celebration", type: "Family Function" },
    { name: "Home near university", type: "Home" },
    { name: "Car for college commute", type: "Car" },
    { name: "MBBS jacket", type: "Shopping" },
  ]) {
    assert.strictEqual(Fire.isCollegeGoal(goal), false, `must not match: ${JSON.stringify(goal)}`);
  }

  // Negative cases: Education type that is school, tuition, admission to school, or adult short course
  for (const goal of [
    { name: "School admission", type: "Education" },
    { name: "Admission to school", type: "Education" },
    { name: "High school fund", type: "Education" },
    { name: "Preschool deposit", type: "Education" },
    { name: "Math tuition", type: "Education" },
    { name: "Tuition fees", type: "Education" },
    { name: "Adult short course", type: "Education" },
    { name: "Short course in design", type: "Education" },
    { name: "Python bootcamp", type: "Education" },
    { name: "Certification course", type: "Education" },
    { name: "Weekend workshop", type: "Education" },
    { name: "Adult coding course", type: "Education" },
  ]) {
    assert.strictEqual(Fire.isCollegeGoal(goal), false, `education exclusion failed: ${JSON.stringify(goal)}`);
  }

  // Positive cases: Education type matches regardless of date or name
  // (explicit college/university/mbbs/med school/medical school/law school/business school/grad school/graduate school/school of engineering beats school/tuition exclusion)
  for (const goal of [
    { name: "Child future", type: "Education", estimatedDate: "2048-06-01" },
    { name: "MBA", type: "Education", estimatedDate: "" },
    { name: "Study abroad", type: "Education", estimatedDate: "2027-01-01" },
    { name: "College admission", type: "Education", estimatedDate: "2035-06-01" },
    { name: "College tuition fund", type: "Education" },
    { name: "Medical school", type: "Education" },
    { name: "Med school", type: "Education" },
    { name: "Law school abroad", type: "Education" },
    { name: "Business school MBA", type: "Education" },
    { name: "Graduate school fund", type: "Education" },
    { name: "Grad school", type: "Education" },
    { name: "School of Engineering", type: "Education" },
    { name: "Ananya MBBS tuition", type: "Education" },
  ]) {
    assert.strictEqual(Fire.isCollegeGoal(goal), true, `education goal missed: ${JSON.stringify(goal)}`);
  }

  // Untyped or Other matches explicit college terms, bare degree (except 360 degree), or medical/engineering with an education word
  for (const goal of [
    { name: "College fund", type: "" },
    { name: "University abroad", type: "Other" },
    { name: "Engineering degree", type: "" },
    { name: "Engineering degree", type: "Other" },
    { name: "Priya's degree", type: "" },
    { name: "Priya's degree", type: "Other" },
    { name: "Degree", type: "Other" },
    { name: "Degree program", type: "" },
    { name: "Degree course", type: "Other" },
    { name: "Engineering studies", type: "Other" },
    { name: "Engineering college", type: "" },
    { name: "Daughter MBBS", type: "" },
    { name: "Ananya MBBS tuition", type: "" },
    { name: "Medical seat", type: "Other" },
    { name: "Medical studies", type: "" },
    { name: "Higher studies", type: "" },
    { name: "Higher education fund", type: "Other" },
    { name: "School of Engineering", type: "Other" },
    { name: "Medical school", type: "" },
    { name: "Med school", type: "" },
    { name: "Law school abroad", type: "Other" },
    { name: "Business school MBA", type: "" },
    { name: "Graduate school fund", type: "" },
    { name: "Graduate school fund", type: "Other" },
  ]) {
    assert.strictEqual(Fire.isCollegeGoal(goal), true, `untyped/other college missed: ${JSON.stringify(goal)}`);
  }

  // Negative untyped/Other cases (including 360 degree, bare medical/engineering, and reunion/gift/wedding/hoodie)
  for (const goal of [
    { name: "Emergency fund", type: "" },
    { name: "School fees", type: "Other" },
    { name: "Adult short course", type: "" },
    { name: "Medical short course", type: "Other" },
    { name: "Engineering bootcamp", type: "" },
    { name: "Medical emergency fund", type: "" },
    { name: "Medical emergency fund", type: "Other" },
    { name: "Medical treatment", type: "" },
    { name: "Medical treatment", type: "Other" },
    { name: "Medical equipment for dad", type: "" },
    { name: "Medical equipment for dad", type: "Other" },
    { name: "Engineering toolkit", type: "" },
    { name: "Engineering toolkit", type: "Other" },
    { name: "360 degree camera", type: "" },
    { name: "360 degree camera", type: "Other" },
    { name: "360-degree camera", type: "" },
    { name: "Engineering", type: "Other" },
    { name: "Medical", type: "" },
    { name: "College reunion", type: "" },
    { name: "College reunion", type: "Education" },
    { name: "College friends wedding gift", type: "" },
    { name: "College friends wedding gift", type: "Education" },
    { name: "University hoodie", type: "Other" },
    { name: "University hoodie", type: "Education" },
  ]) {
    assert.strictEqual(Fire.isCollegeGoal(goal), false, `untyped/other false positive: ${JSON.stringify(goal)}`);
  }

  // Explicit countsAsCollege override always beats Auto (both ways); missing / "auto" falls back to Auto
  assert.strictEqual(Fire.isCollegeGoal({ name: "College reunion", type: "Travel", countsAsCollege: "yes" }), true);
  assert.strictEqual(Fire.isCollegeGoal({ name: "360 degree camera", type: "Gadget", countsAsCollege: "yes" }), true);
  assert.strictEqual(Fire.isCollegeGoal({ name: "School admission", type: "Education", countsAsCollege: "yes" }), true);
  assert.strictEqual(Fire.isCollegeGoal({ name: "Med school", type: "Education", countsAsCollege: "no" }), false);
  assert.strictEqual(Fire.isCollegeGoal({ name: "Ananya MBBS tuition", type: "Education", countsAsCollege: "no" }), false);
  assert.strictEqual(Fire.isCollegeGoal({ name: "Priya's degree", type: "", countsAsCollege: "no" }), false);
  assert.strictEqual(Fire.isCollegeGoal({ name: "Graduate school fund", type: "Other", countsAsCollege: "auto" }), true);
  assert.strictEqual(Fire.isCollegeGoal({ name: "University hoodie", type: "Other", countsAsCollege: "" }), false);
});

test("buildFirePlan never double-counts college goals without ids and exposes loan cash-share details", () => {
  const db = {
    income: { persons: [] },
    expenses: [],
    portfolio: [],
    goals: [
      { name: "360-degree camera", type: "Gadget", value: 80000 },
      { name: "College trip", type: "Travel", value: 120000 },
      { name: "Child future", type: "Education", value: 3000000, loanAmount: 1000000, estimatedDate: "2045-06-01" },
      { name: "Daughter MBBS", type: "", value: 2500000 },
      { name: "School admission", type: "Education", value: 200000 },
    ],
  };
  const fire = Fire.buildFirePlan(db, { plan: { collegeCost: 900000 } }, { asOf: "2026-01-01" });
  // collegeCost = (3M - 1M loan) + 2.5M = 4.5M
  assert.strictEqual(fire.effective.collegeCost, 4500000);
  // otherGoals = 80k + 120k + 200k = 400k (no college goal leaked into otherGoals)
  assert.strictEqual(fire.effective.otherGoals, 400000);
  assert.strictEqual(fire.sources.college.source, "goals");
  assert.strictEqual(fire.sources.college.plannerIgnored, true);
  assert.strictEqual(fire.sources.college.hasLoan, true);
  assert.deepStrictEqual(
    fire.sources.college.goals.map(g => [g.name, g.amount, g.loanAmount]),
    [["Child future", 2000000, 1000000], ["Daughter MBBS", 2500000, 0]]
  );
});

test("when only an excluded person holds the EPF/NPS row, source is 'excluded' (never 'portfolio') and value stays 0", () => {
  const db = {
    income: { persons: [{ name: "Asha" }, { name: "Ravi" }] },
    expenses: [],
    goals: [],
    portfolio: [
      { category: "EPF - Ravi", owner: "Ravi", subCategory: "Debt", currentValue: 400000 },
      { category: "NPS Tier 1", owner: "Ravi", subCategory: "Fixed", currentValue: 250000 },
    ],
  };
  const fire = Fire.buildFirePlan(db, { plan: { epf: 900000, nps: 500000 }, excludeOwners: ["Ravi"] });
  assert.strictEqual(fire.effective.epf, 0);
  assert.strictEqual(fire.sources.epf.source, "excluded");
  assert.deepStrictEqual(fire.sources.epf.excludedOwners, ["Ravi"]);
  assert.strictEqual(fire.sources.epf.typedIgnored, true);
  assert.strictEqual(fire.sources.epf.typedValue, 900000);
  assert.strictEqual(fire.effective.nps, 0);
  assert.strictEqual(fire.sources.nps.source, "excluded");
  assert.deepStrictEqual(fire.sources.nps.excludedOwners, ["Ravi"]);

  // Negative case: when Ravi is NOT excluded, source is 'portfolio'
  const incl = Fire.buildFirePlan(db, { plan: { epf: 900000, nps: 500000 } });
  assert.strictEqual(incl.sources.epf.source, "portfolio");
  assert.strictEqual(incl.effective.epf, 400000);
});

test("school fee source captures matching Expense categories for the warning text", () => {
  const listed = run(demo, { plan: { schoolNowYearly: 90000 } });
  assert.strictEqual(listed.sources.school.differs, true);
  assert.deepStrictEqual(listed.sources.school.categories, ["Kids → School Fees"]);
});
