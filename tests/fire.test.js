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
  const changed = run(demo, { overrides: { householdExpense: 1000, investmentReturn: 0.1 } });
  assert.strictEqual(field(changed, "householdExpense").value, 1000);
  assert.strictEqual(field(changed, "householdExpense").source, "override");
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
