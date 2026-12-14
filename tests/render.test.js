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

test("hidden values leave no stub on the comparison bars", () => {
  const context = { hideValues: true, fmtMoney: () => "••••", fmtPct: () => "•••" };
  vm.runInNewContext(["const esc =", "function compareBars"].map(block).join("\n") + "\nthis.draw = compareBars;", context);
  const fills = context.draw([{ label: "A", a: 50, b: 100 }], "a", "b").match(/class="bar-fill" style="[^"]*/g);
  assert.equal(fills.length, 2);
  assert.ok(fills.every(fill => fill.includes("min-width:0;width:0%")), fills.join());
});

test("a hidden amount cell has no input and no figure", () => {
  const from = source.indexOf("const amountCell");
  const code = source.slice(from, source.indexOf("</td>`;", from) + 7);
  const cell = hideValues => {
    const context = { hideValues };
    vm.runInNewContext(code + "\nthis.cell = amountCell;", context);
    return context.cell(4321, "f()");
  };
  assert.ok(!/4321|<input/.test(cell(true)));
  assert.match(cell(false), /value="4321"/);
});

test("restoring a backup clears the save status, and a failed restore still writes the pending edit", async () => {
  const run = async ok => {
    const seen = [];
    let work;
    const context = { saveTimer: 1, saveChain: Promise.resolve(), editCount: 2, savedCount: 1, clearTimeout() {},
      encodeURIComponent, confirmModal: (text, action) => { work = action; },
      fetch: async () => ({ ok, status: 500, json: async () => ({ error: ok ? undefined : "no" }) }),
      loadDB: async () => {}, render() {}, toast() {}, setSaveStatus: s => seen.push(s), save: () => seen.push("write") };
    vm.runInNewContext(block("function restoreBackup") + "\nthis.restore = restoreBackup;", context);
    context.restore("x");
    await work();
    return seen;
  };
  assert.deepEqual(await run(true), ["saved"]);
  assert.deepEqual(await run(false), ["write"]);
});

const invest = fs.readFileSync(path.join(__dirname, "../public/invest.html"), "utf8").replace(/\r\n/g, "\n");
const investLine = start => invest.split("\n").find(text => text.startsWith(start));
const investBlock = start => invest.slice(invest.indexOf(start), invest.indexOf("\n}", invest.indexOf(start)) + 2);

test("hidden values replace both bond charts with a notice", () => {
  const host = {};
  const context = { hideValues: true, document: { getElementById: () => host } };
  vm.runInNewContext([investBlock("function drawBondCashflow"), investBlock("function drawRepayStyle"),
    "this.draw = [drawBondCashflow, drawRepayStyle];"].join("\n"), context);
  for (const draw of context.draw) {
    host.innerHTML = "";
    draw([{ symbol: "X" }]);
    assert.match(host.innerHTML, /Hidden while values are hidden/);
    assert.ok(!/<svg/.test(host.innerHTML));
  }
});

test("hidden values mask prices and gains in the allotment table", () => {
  const nodes = {};
  const node = key => (nodes[key] ||= {});
  const context = { hideValues: true, LABELS: {}, document: { getElementById: node, querySelector: node } };
  vm.runInNewContext([block("const esc ="), investLine("const inr ="), investLine("const signedInr ="),
    investLine("const signedPct ="), investBlock("function renderAllotments"), "this.draw = renderAllotments;"].join("\n"), context);
  context.draw([{ name: "Demo", status: "ALLOTTED", got_price: 111, last_price: 222, gain_pct: 33, gain_amount: 444 }]);
  assert.ok(!/111|222|33|444/.test(nodes["#allot tbody"].innerHTML), nodes["#allot tbody"].innerHTML);
});

test("app data arriving does not overwrite a planner edit still waiting to be saved", () => {
  let receive;
  const context = { location: { origin: "o" }, window: { addEventListener: (type, fn) => { receive = fn; } },
    FireModel: { normalizeFireSettings: value => value }, render() {}, saveTimer: 1, settings: "edited", db: null, hideValues: false };
  vm.runInNewContext(fireLine('window.addEventListener("message"'), context);
  const data = { origin: "o", data: { type: "fire-data", db: { settings: { fire: "stored" } } } };
  receive(data);
  assert.equal(context.settings, "edited");
  context.saveTimer = null;
  receive(data);
  assert.equal(context.settings, "stored");
});

test("a later successful planner save clears the earlier failure notice", async () => {
  const status = { textContent: "Could not save: offline" };
  const from = fire.indexOf("async function saveSettings()");
  const code = fire.slice(from, fire.indexOf("\n  }", from) + 4);
  const context = { settings: {}, embedded: false, db: {}, el: () => status, say: text => { status.textContent = text; },
    FireModel: { normalizeFireSettings: value => value, recordFireHistory: () => ({ history: [] }) },
    fetch: async () => ({ ok: true, json: async () => ({}), headers: { get: () => "1" } }) };
  vm.runInNewContext(code + "\nthis.run = saveSettings;", context);
  assert.equal(await context.run(), true);
  assert.equal(status.textContent, "");
});

test("the Fold import button is off while it runs, and a failed flush imports nothing", async () => {
  const fold = fs.readFileSync(path.join(__dirname, "../public/fold.js"), "utf8").replace(/\r\n/g, "\n");
  const from = fold.indexOf("const flushParent");
  const code = fold.slice(from, fold.indexOf("\n  };", fold.indexOf('el("foldImportRun").onclick')) + 5);
  const run = async flushOk => {
    const nodes = {}, calls = [], listeners = [];
    const el = id => (nodes[id] ||= { disabled: false });
    const parent = { postMessage: message => {
      if (message.type !== "flush-save") return;
      calls.push(el("foldImportRun").disabled ? "off" : "on");
      queueMicrotask(() => listeners[0]({ origin: "o", data: { type: "flushed", ok: flushOk } }));
    } };
    const context = { el, location: { origin: "o" }, setTimeout: () => 1, clearTimeout() {},
      window: { parent, addEventListener: (type, fn) => listeners.push(fn), removeEventListener() {} },
      call: async url => { calls.push(url); return { added: [], updated: [], unchanged: [], skipped: [] }; } };
    vm.runInNewContext(code, context);
    await el("foldImportRun").onclick();
    assert.equal(el("foldImportRun").disabled, false);
    return calls;
  };
  assert.deepEqual(await run(true), ["off", "/api/fold/import"]);
  assert.deepEqual(await run(false), ["off"]);
});
