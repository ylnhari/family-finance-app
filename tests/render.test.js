/* Render helpers that live in app.js: escaping of inline handlers and links, and
   chart geometry while values are hidden. Run: node --test tests/render.test.js */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "../public/app.js"), "utf8").replace(/\r\n/g, "\n");
/* One top-level declaration: from its first line to the closing brace in column one. */
const block = start => {
  const from = source.indexOf(start);
  assert.ok(from >= 0, start);
  const line = source.slice(from, source.indexOf("\n", from));
  if (/;\s*$/.test(line)) return line;
  return source.slice(from, source.indexOf("\n}", from) + 2) + (start.startsWith("const") ? ";" : "");
};

function load(hideValues) {
  const context = { hideValues, PALETTE: ["#111", "#222"], fmtMoney: v => (hideValues ? "••••" : "Rs " + v) };
  vm.runInNewContext([
    "const esc =", "const jsArg =", "const safeHref =", "function barChart", "function roundedShares",
    "function stackedBar", "function signedBars",
  ].map(block).join("\n") + "\nthis.api = { jsArg, safeHref, barChart, stackedBar, signedBars };", context);
  return context.api;
}

test("a quote or tag in a saved name cannot leave the handler's string", () => {
  const { jsArg } = load(false);
  const arg = jsArg(`a'); alert(1); ("<b>`);
  assert.ok(!/["'<>]/.test(arg));
});

test("only web, mail and relative links survive", () => {
  const { safeHref } = load(false);
  for (const bad of ["javascript:alert(1)", " JAVA\tscript:alert(1)", "data:text/html,x"]) {
    assert.equal(safeHref(bad), "#");
  }
  assert.equal(safeHref("https://example.test/a"), "https://example.test/a");
  assert.equal(safeHref("files/a.pdf"), "files/a.pdf");
});

test("hidden values leave no proportions in the bar charts", () => {
  const { barChart, stackedBar, signedBars } = load(true);
  const rows = [{ label: "A", value: 90 }, { label: "B", value: 10 }];
  const html = barChart(rows) + stackedBar(rows) + signedBars(rows);
  assert.ok(!/(90|10)\.0%|90%|10%|width:45\.0%/.test(html), html);
  assert.ok(load(false).stackedBar(rows).includes("90%"));
});

test("hidden values flatten the comparison bars, the gauge and the salary chart", () => {
  const context = { hideValues: true, window: { innerWidth: 1200 }, fmtMoney: () => "••••", fmtPct: () => "•••" };
  vm.runInNewContext(["const esc =", "function compareBars", "function gaugeArc", "function salaryGrowthChart"]
    .map(block).join("\n") + "\nthis.api = { compareBars, gaugeArc, salaryGrowthChart };", context);
  const { compareBars, gaugeArc, salaryGrowthChart } = context.api;
  assert.ok(!/width:(50|100)\.0%/.test(compareBars([{ label: "A", a: 50, b: 100 }], "a", "b")));
  assert.equal(gaugeArc(0.7, "x", "y"), gaugeArc(0, "x", "y"));
  assert.ok(!/<svg/.test(salaryGrowthChart([{ name: "A", salaryYears: [{ year: 1 }, { year: 2 }] }])));
});

test("each phone card cell takes its column heading", () => {
  const context = {};
  vm.runInNewContext(block("function labelTableCells") + "\nthis.label = labelTableCells;", context);
  const cells = [{ colSpan: 1, dataset: {} }, { colSpan: 2, dataset: {} }, { colSpan: 1, dataset: {} }];
  const table = {
    classList: { add() {} },
    querySelectorAll: selector => selector === "thead th"
      ? ["Name", "Invested", "Current", "Matures ⓘ"].map(textContent => ({ textContent }))
      : [{ cells }],
  };
  context.label({ querySelectorAll: () => [table] });
  assert.deepEqual(cells.map(cell => cell.dataset.label), [undefined, "Invested", "Matures"]);
});

test("hidden values leave the donut as one plain ring without shares", () => {
  const context = { hideValues: true, PALETTE: ["#111"], fmtMoney: () => "••••", fmtPct: v => Math.round(v * 100) + "%" };
  vm.runInNewContext(["const esc =", "function donutChart"].map(block).join("\n") + "\nthis.draw = donutChart;", context);
  const html = context.draw([{ label: "A", value: 70 }, { label: "B", value: 30 }]);
  assert.ok(!/stroke-dasharray|70%|30%/.test(html), html);
});

test("a flush reports whether every edit was written", async () => {
  const context = { clearTimeout() {}, saveTimer: null, saveChain: Promise.resolve(), editCount: 2, savedCount: 1 };
  vm.runInNewContext(block("function flushPendingSave") + "\nthis.flush = flushPendingSave;", context);
  context.doSave = async () => {};
  assert.equal(await context.flush(), false);
  context.doSave = async () => { context.savedCount = 2; };
  assert.equal(await context.flush(), true);
});

/* fire.js is one closure, so its few save lines are lifted out by name. */
const fire = fs.readFileSync(path.join(__dirname, "../public/fire.js"), "utf8");
const fireLine = start => fire.split(/\r?\n/).find(line => line.trim().startsWith(start));

test("the planner writes one save at a time and reports a failed one", async () => {
  const context = { saveTimer: null, window: {}, setTimeout: () => 1, clearTimeout() {} };
  const results = [false, true];
  context.saveSettings = async () => results.shift();
  vm.runInNewContext([fireLine("let saveChain"), fireLine("function scheduleSave"), fireLine("function saveNow"),
    fireLine("window.flushFireSettings"), "this.schedule = scheduleSave;"].join("\n"), context);
  context.schedule();
  assert.equal(await context.window.flushFireSettings(), false);
  assert.equal(context.saveTimer, null);
  context.schedule();
  assert.equal(await context.window.flushFireSettings(), true);
});

test("hidden values mask amount inputs and percentages on the investments page", () => {
  const context = { hideValues: true };
  const invest = fs.readFileSync(path.join(__dirname, "../public/invest.html"), "utf8").split(/\r?\n/);
  const line = start => invest.find(text => text.startsWith(start));
  vm.runInNewContext([block("const hiddenAttrs"), line("const inr ="), line("const signedInr ="), line("const signedPct ="),
    "this.api = { hiddenAttrs, signedInr, signedPct };"].join("\n"), context);
  assert.match(context.api.hiddenAttrs(), /type="password"/);
  assert.ok(!/\d/.test(context.api.signedInr(1234) + context.api.signedPct(12.5)));
});
