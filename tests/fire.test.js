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
  const { inputs } = run(demo, {});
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

test("locked retirement balances come out of the spendable investments", () => {
  const open = run(demo, {}).inputs;
  const locked = run(demo, { plan: { epf: 500000, nps: 100000 } }).inputs;
  assert.strictEqual(open.investments - locked.investments, 600000);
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
  assert.ok(after.cashLeft < before.cashLeft && after.target > before.target);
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
