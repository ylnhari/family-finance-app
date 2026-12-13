"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const Fire = require("../public/fire-model.js");
const Journey = require("../public/fire-scene.js");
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
  assert.strictEqual(fire.summary.yearsToFi, null);
  assert.strictEqual(fire.summary.targetCorpus, null);
  assert.deepStrictEqual(fire.missing.filter(m => m.required).map(m => m.route), ["income", "expenses"]);
});

test("real estate is out and gold is in until toggled", () => {
  const base = run(demo, {}).mapping;
  const withHome = run(demo, { includeRealEstate: true }).mapping;
  const noGold = run(demo, { includeGold: false }).mapping;
  assert.ok(base.excludedRealEstate > 0);
  assert.strictEqual(withHome.financialAssets - base.financialAssets, base.excludedRealEstate);
  assert.strictEqual(base.financialAssets - noGold.financialAssets, base.physicalGold);
});

test("an override wins and is labelled; removing it returns to app data", () => {
  const field = (fire, key) => fire.fields.find(f => f.key === key);
  const changed = run(demo, { overrides: { retirementMonthly: 1000, investmentReturn: 0.1 } });
  assert.strictEqual(field(changed, "retirementMonthly").value, 1000);
  assert.strictEqual(field(changed, "retirementMonthly").source, "override");
  assert.strictEqual(field(run(demo, {}), "householdExpense").source, "app");
  assert.strictEqual(field(run(demo, {}), "investmentReturn").source, "assumption");
});

test("saved settings drop unknown keys and non-numbers", () => {
  const clean = Fire.normalizeFireSettings({ overrides: { nope: 1, currentAge: "40", inflation: 0.06 } });
  assert.deepStrictEqual(clean.overrides, { inflation: 0.06 });
});

test("journey omits unused education milestones and labels an unfunded end", () => {
  const fire = run(demo, {});
  const keys = Journey.milestones(fire.plan, fire.result, fire.current).map(m => m.key);
  assert.ok(!keys.includes("school") && !keys.includes("college"));
  const marks = Journey.milestones(fire.plan, { status: "not-reached", history: [] }, fire.current);
  assert.strictEqual(marks.at(-1).label, "End of horizon");
});

test("page is self-contained and every script it names exists", () => {
  const dir = path.join(__dirname, "..", "public");
  const html = fs.readFileSync(path.join(dir, "fire.html"), "utf8");
  assert.ok(!/(src|href)="https?:/.test(html));
  for (const [, file] of html.matchAll(/(?:src|href)="([\w-]+\.(?:js|css))"/g)) assert.ok(fs.existsSync(path.join(dir, file)), file);
});

const copy = value => JSON.parse(JSON.stringify(value));
const entryFor = (db, when = asOf) => Fire.fireHistoryEntry(Fire.computeFirePlan(db, db.settings.fire, { asOf: when }));

test("app records cannot be overridden by hand on the FIRE page", () => {
  const saved = { overrides: { householdExpense: 1, financialAssets: 1 }, loanOverrides: { x: { balance: 1 } } };
  assert.deepStrictEqual(Fire.normalizeFireSettings(saved).overrides, {});
  assert.strictEqual(Fire.normalizeFireSettings(saved).loanOverrides, undefined);
  assert.deepStrictEqual(run(demo, saved).mapping, run(demo, {}).mapping);
  assert.ok(run(demo, {}).fields.filter(f => Fire.LIVE_KEYS.includes(f.key)).every(f => f.live));
});

test("today's target and the simulation use the same corpus function", () => {
  const fire = run(demo, demo.settings.fire);
  assert.strictEqual(fire.current.target, Fire.corpusTarget(fire.plan.inputs, 0).total);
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
