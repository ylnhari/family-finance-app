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

/* ---------------- audit regression tests ---------------- */
const math = require("../public/finance-math.js");
const styleCss = fs.readFileSync(path.join(__dirname, "../public/style.css"), "utf8").replace(/\r\n/g, "\n");

test("income Family Total excludes earners missing the selected year", () => {
  const context = {
    PAGES: {},
    incomeYear: 2024,
    DB: {
      income: {
        persons: [
          { name: "Member A", salaryYears: [{ year: 2024, components: [{ component: "BASIC", amount: 100000, scope: "gross" }], deductions: [] }] },
          { name: "Member B", salaryYears: [{ year: 2026, components: [{ component: "BASIC", amount: 250000, scope: "gross" }], deductions: [] }] },
        ],
      },
    },
    predList: () => [],
    fmtMoney: v => "Rs " + v,
    pageHead: (t, s, a) => t + s + a,
    incomeEarnerHTML: () => "",
    salaryGrowthChart: () => "",
    incomeTotalsForYear: math.incomeTotalsForYear,
  };
  vm.runInNewContext([
    block("const esc ="), block("function latestYearEntry"), block("function selectedYearEntry"),
    block("PAGES.income = () => {"),
  ].join("\n"), context);
  const html = context.PAGES.income();
  assert.match(html, /Family Total \(2024\)/);
  assert.match(html, /Rs 100000/);
  assert.ok(!/Rs 350000/.test(html), "must not mix Member B's 2026 salary into 2024 total");
  assert.match(html, /no 2024 data for Member B/);
});

test("portfolio counts no-buy-price gold as estimate, keeps no-current-value gold unpriced, and preserves return %", () => {
  const context = {
    PAGES: {},
    hideValues: false,
    PALETTE: ["#111", "#222", "#333"],
    DB: {
      portfolio: [{ id: "p1", category: "Index Fund", subCategory: "Equity", owner: "Member A", invested: 100000, currentValue: 120000 }],
      gold: [
        { id: "g1", person: "Member A", grams: 10, perGramValue: 7000, purchasePrice: 5000 },
        { id: "g2", person: "Member A", grams: 5, perGramValue: 7000, purchasePrice: null },
        { id: "g3", person: "Member A", grams: 2, perGramValue: null, purchasePrice: null },
      ],
      liveRowsError: null,
    },
    num: math.num,
    countedHoldings: math.countedHoldings,
    isCashBalance: math.isCashBalance,
    findLikelyDuplicateRows: math.findLikelyDuplicateRows,
    maturityInfo: math.maturityInfo,
    goldRowStatus: math.goldRowStatus,
    computeGoldTotals: math.computeGoldTotals,
    portfolioTotals: () => ({ inv: 100000, cur: 120000 }),
    goldTotal: () => math.computeGoldTotals(context.DB.gold).cur,
    goldGain: () => math.computeGoldGain(context.DB.gold),
    fmtMoney: v => "Rs " + v,
    fmtNum: v => String(v),
    fmtPct: v => (v * 100).toFixed(1) + "%",
    hiddenAttrs: () => 'type="number"',
    info: () => "",
    personBirthYear: () => null,
    liveSyncBadge: () => "",
    foldBadge: () => "",
    balanceDate: () => "",
    pageHead: (t, s, a) => `<header>${s}</header>`,
    donutChart: () => "",
    compareBars: () => "",
    signedBars: () => "",
    pagedRows: (k, items, fn) => ({ html: items.map(fn).join(""), footer: "" }),
  };
  vm.runInNewContext([block("const esc ="), block("PAGES.portfolio = () => {")].join("\n"), context);
  const html = context.PAGES.portfolio();
  assert.match(html, /Rs 225000/); // totCur = 120k + 70k + 35k
  assert.match(html, /Rs 185000/); // totInv = 100k + 50k + 35k (estimated)
  assert.match(html, /Rs 40000/);  // totGain = 20k + 20k + 0
  assert.match(html, /26\.7% return on known cost/); // 40k / 150k, NOT 40k / 185k
  assert.match(html, /est\./);
  assert.match(html, /unpriced/);
});

test("income leaves one-time bonus out of yearly pay everywhere and shows it separately", () => {
  const yr = {
    year: 2026,
    components: [{ component: "BASIC", amount: 100000, scope: "gross" }],
    deductions: [{ component: "TAX", amount: 20000 }],
    variablePctEligible: 10,
    variablePctEarned: null,
    oneTimeBonus: 250000,
  };
  const context = {
    PAGES: {},
    incomeYear: 2026,
    DB: { income: { persons: [{ name: "Member A", salaryYears: [yr] }] } },
    predList: () => [],
    hideValues: false,
    fmtMoney: v => "Rs " + v,
    amountCell: v => `<td>${v}</td>`,
    hiddenAttrs: () => 'type="number"',
    pageHead: (t, s, a) => `<header>${s}</header>`,
    salaryGrowthChart: () => "",
    incomeTotalsForYear: math.incomeTotalsForYear,
    num: math.num,
  };
  vm.runInNewContext([
    block("const esc ="), block("function latestYearEntry"), block("function selectedYearEntry"),
    block("PAGES.income = () => {"), block("function incomeEarnerHTML"),
  ].join("\n"), context);
  const html = context.PAGES.income();
  assert.match(html, /Yearly Pay \(CTC\)<\/div><div class="value">Rs 1320000/);
  assert.match(html, /One-Time Bonus<\/div><div class="value">Rs 250000/);
  assert.ok(!/Rs 1570000/.test(html), "one-time bonus must never be added into yearly pay");
  assert.ok(!/Total CTC \+ bonus/.test(html));
  assert.match(html, /One-time bonus \(separate\)/);
});

test("expenses page renders a dedicated editable External Help section even when empty", () => {
  const makeCtx = expenses => ({
    PAGES: {},
    PALETTE: ["#111", "#222"],
    DIM_LABEL: { location: "Location", person: "Person", none: "" },
    expenseSearchQuery: "",
    DB: {
      settings: { predefined: { expenseGroupMeta: { "External Help": { dim: "none", kind: "externalHelp", created: true } } } },
      expenses,
      monthlyInvestments: [],
      loans: [],
    },
    num: math.num,
    isExternalHelpEntry: math.isExternalHelpEntry,
    expenseGroupTotals: math.expenseGroupTotals,
    withExternalHelpSummary: math.withExternalHelpSummary,
    expenseGroupMeta: () => ({ "External Help": { dim: "none", kind: "externalHelp", created: true } }),
    groupKind: g => (g === "External Help" ? "externalHelp" : "expense"),
    groupDim: () => "none",
    pureExpenses: () => 0,
    outsideHelpTotal: () => math.externalHelpTotal(expenses, { "External Help": { kind: "externalHelp" } }),
    activeLoans: () => [],
    loanState: math.loanState,
    totalInHand: () => 50000,
    fmtMoney: v => "Rs " + Math.round(v),
    fmtPct: v => (v * 100).toFixed(1) + "%",
    stackedBar: () => "",
    gaugeArc: () => "",
    donutChart: () => "",
    barChart: () => "",
    externalHelpComparisonCard: (withHelp, details = "") => `<section class="cmp">${details}</section>`,
    expenseMatchesQuery: () => true,
    amountCell: v => `<td>${v}</td>`,
    pagedRows: (k, items, fn) => ({ html: items.map(fn).join(""), footer: "" }),
    pageHead: () => "",
  });
  const ctxEmpty = makeCtx([]);
  vm.runInNewContext([block("const esc ="), block("const jsArg ="), block("PAGES.expenses = () => {")].join("\n"), ctxEmpty);
  const emptyHtml = ctxEmpty.PAGES.expenses();
  assert.match(emptyHtml, /external-help-section/);
  assert.match(emptyHtml, /addExternalHelp\(\)/);

  const ctxRow = makeCtx([{ id: "eh1", group: "External Help", category: "Family gift", amount: 5000 }]);
  vm.runInNewContext([block("const esc ="), block("const jsArg ="), block("PAGES.expenses = () => {")].join("\n"), ctxRow);
  const rowHtml = ctxRow.PAGES.expenses();
  assert.match(rowHtml, /external-help-section[\s\S]*Family gift[\s\S]*editExternalHelp\(0\)[\s\S]*delExpense\(0\)/);
  assert.match(rowHtml, /comparison above/);
  assert.ok(!/comparison below/.test(rowHtml), "comparison card is above the External Help section");
  assert.ok(!/<section class="cmp">.+Family gift/.test(rowHtml), "help entries live once in their own section");
});

test("external help dialog only creates/edits external help and never flips ordinary expenses or sections", () => {
  const toasts = [];
  let modalSpec = null;
  let saved = 0;
  const context = {
    DB: {
      settings: {
        predefined: {
          expenseGroups: ["Housing", "External Help"],
          expenseCategories: { Housing: ["Rent"], "External Help": ["Family support"] },
          expenseGroupMeta: {
            Housing: { dim: "none", kind: "expense", created: true },
            "External Help": { dim: "none", kind: "externalHelp", created: true },
          },
        },
        persons: [],
        locations: [],
      },
      expenses: [
        { id: "e1", group: "Housing", category: "Rent", amount: 30000 },
        { id: "h1", group: "External Help", category: "Family support", amount: 5000 },
      ],
    },
    num: math.num,
    isExternalHelpGroup: math.isExternalHelpGroup,
    isExternalHelpEntry: math.isExternalHelpEntry,
    expenseGroupMeta: () => context.DB.settings.predefined.expenseGroupMeta || {},
    predList: key => {
      if (key === "expenseGroups") return context.DB.settings.predefined.expenseGroups;
      if (key.startsWith("expenseCategories:")) return context.DB.settings.predefined.expenseCategories[key.slice(18)] || [];
      return [];
    },
    addPred: (key, val) => {
      const list = context.predList(key);
      if (key === "expenseGroups" && !list.includes(val)) list.push(val);
    },
    uid: () => "new1",
    toast: (m, err) => toasts.push({ m, err }),
    formModal: (title, fields, onSubmit, opts) => { modalSpec = { title, fields, onSubmit, opts }; },
    wireExpenseModal() {},
    wireExternalHelpModal() {},
    closeModal() {},
    save() { saved++; },
    render() {},
  };
  vm.runInNewContext([
    block("function groupKind"),
    block("function groupDim"),
    block("function addExpenseSection"),
    block("function externalHelpGroupNames"),
    block("function ordinaryExpenseGroupNames"),
    block("function expenseFields"),
    block("function externalHelpFields"),
    block("function expenseVals"),
    block("function saveExpenseMeta"),
    block("function saveExternalHelpMeta"),
    block("function addExpense"),
    block("function defaultExternalHelpGroup"),
    block("function addExternalHelp"),
    block("function editExternalHelp"),
    block("function editExpense"),
  ].join("\n"), context);

  // Add external help dialog hides section picker when only one help section exists
  context.addExternalHelp();
  assert.ok(!modalSpec.fields.some(f => f.name === "group"), "must not offer choosing another section");
  modalSpec.onSubmit({ category: "Scholarship", dimMode: "none", amount: "4000", notes: "" });
  assert.equal(context.DB.expenses[2].group, "External Help");
  assert.equal(context.DB.settings.predefined.expenseGroupMeta.Housing.kind, "expense");

  // Negative: cannot add external help into an ordinary expense section
  assert.equal(context.saveExternalHelpMeta("Housing", "none"), false);
  assert.equal(context.DB.settings.predefined.expenseGroupMeta.Housing.kind, "expense");
  context.addExternalHelp("Housing");
  assert.equal(toasts[toasts.length - 1].err, true);

  // Negative: cannot edit an ordinary expense through editExternalHelp
  context.editExternalHelp(0);
  assert.equal(toasts[toasts.length - 1].err, true);
  assert.equal(context.DB.expenses[0].group, "Housing");

  // Negative: cannot move an ordinary expense into an external help section via saveExpenseMeta
  assert.equal(context.saveExpenseMeta({ group: "External Help", dimMode: "none" }), false);
  assert.equal(context.DB.settings.predefined.expenseGroupMeta["External Help"].kind, "externalHelp");

  // Negative: editing existing section settings has no 'kind' selector and never flips kind
  context.addExpenseSection("Housing");
  assert.ok(!modalSpec.fields.some(f => f.name === "kind"), "existing section must not flip kind");
  modalSpec.onSubmit({ dim: "location", kind: "externalHelp" });
  assert.equal(context.DB.settings.predefined.expenseGroupMeta.Housing.kind, "expense");
  assert.equal(context.DB.settings.predefined.expenseGroupMeta.Housing.dim, "location");

  context.addExpenseSection("External Help");
  assert.ok(!modalSpec.fields.some(f => f.name === "kind"));
  modalSpec.onSubmit({ dim: "person", kind: "expense" });
  assert.equal(context.DB.settings.predefined.expenseGroupMeta["External Help"].kind, "externalHelp");
  assert.equal(context.DB.settings.predefined.expenseGroupMeta["External Help"].dim, "person");

  // Negative: expenseFields never lists External Help as an ordinary expense section
  const ordinaryField = context.expenseFields().find(f => f.name === "group");
  assert.deepEqual(ordinaryField.options, ["Housing"]);
  assert.ok(saved >= 3);
});

test("fire-planner shows excluded EPF source, college loan cash share, and school fee edit locations", () => {
  const plannerSrc = fs.readFileSync(path.join(__dirname, "../public/fire-planner.js"), "utf8");
  assert.match(plannerSrc, /Excluded \(/);
  assert.match(plannerSrc, /cash share only \(loan /);
  assert.match(plannerSrc, /Only the cash share is counted when a goal has a loan\./);
  assert.match(plannerSrc, /You can change which goals count in Goals\./);
  assert.match(plannerSrc, /Change the planner figure in "School fees a year, now" below, or change the Expenses figure/);
  assert.match(plannerSrc, /if \(info\.source === "excluded"\)/);
});

test("goal editor exposes optional Counts as college cost override (Auto, Yes, No) and leaves Auto omitted", () => {
  let modalSpec = null;
  const context = {
    DB: { goals: [] },
    num: math.num,
    uid: () => "g-test",
    formModal: (title, fields, onSubmit) => { modalSpec = { title, fields, onSubmit }; },
    closeModal() {},
    save() {},
    render() {},
  };
  vm.runInNewContext([block("function goalFields"), block("function addGoal"), block("function editGoal")].join("\n"), context);

  const flat = modalSpec => modalSpec.fields.flatMap(f => (f.type === "row" ? f.fields : [f]));
  context.addGoal();
  const field = flat(modalSpec).find(f => f.name === "countsAsCollege");
  assert.ok(field, "countsAsCollege field exists");
  assert.equal(field.label, "Counts as college cost");
  assert.deepEqual(JSON.parse(JSON.stringify(field.options)), [["", "Auto"], ["yes", "Yes"], ["no", "No"]]);
  assert.equal(field.value, "");

  modalSpec.onSubmit({ name: "My Goal", type: "Other", value: "1000", savedSoFar: "", downPayment: "0", loanAmount: "0", interest: "0", tenureMonths: "0", estimatedDate: "", countsAsCollege: "" });
  assert.equal("countsAsCollege" in context.DB.goals[0], false, "Auto leaves field absent");

  context.editGoal(0);
  modalSpec.onSubmit({ name: "My Goal", type: "Other", value: "1000", savedSoFar: "", downPayment: "0", loanAmount: "0", interest: "0", tenureMonths: "0", estimatedDate: "", countsAsCollege: "yes" });
  assert.equal(context.DB.goals[0].countsAsCollege, "yes");

  context.editGoal(0);
  assert.equal(flat(modalSpec).find(f => f.name === "countsAsCollege").value, "yes");
  modalSpec.onSubmit({ name: "My Goal", type: "Other", value: "1000", savedSoFar: "", downPayment: "0", loanAmount: "0", interest: "0", tenureMonths: "0", estimatedDate: "", countsAsCollege: "" });
  assert.equal("countsAsCollege" in context.DB.goals[0], false, "switching back to Auto removes override");
});

test("invest.html includes gold in hero totals, allocation bar, people cards, and read-only gold row", () => {
  assert.match(invest, /gold: "#d97706"/);
  assert.match(invest, /perClass\.gold = \(perClass\.gold \|\| 0\) \+ ov\.gold\.current/);
  assert.match(invest, /incl\. est\./);
  assert.match(invest, /Physical Gold/);
  assert.match(invest, /on known cost/);
});

test("lending warns on old repayment extras, hides fields for repayments, and preserves stored values", () => {
  const existing = { date: "2026-01-05", type: "credit", instrument: "Demo Card", amount: 5000, cashbackMode: "percent", cashback: 5, extraCharges: 40, cancelled: false, notes: "" };
  const context = {
    PAGES: {},
    DB: { ledgers: [{ id: "l1", person: "Ravi", transactions: [existing] }] },
    lendingPerson: "l1",
    lendingYear: "2026",
    hideValues: false,
    num: math.num,
    isLedgerRepayment: math.isLedgerRepayment,
    ledgerHasIgnoredRepaymentExtras: math.ledgerHasIgnoredRepaymentExtras,
    ledgerCashback: math.ledgerCashback,
    ledgerExtraCharges: math.ledgerExtraCharges,
    ledgerNet: math.ledgerNet,
    ledgerYear: math.ledgerYear,
    ledgerTotals: math.ledgerTotals,
    ledgerById: () => context.DB.ledgers[0],
    activeLedger: () => context.DB.ledgers[0],
    ledgerSigned: n => (n >= 0 ? "+" : "-") + Math.abs(n),
    fmtMoney: v => "Rs " + v,
    fmtNum: v => String(v),
    fmtDate: d => d,
    pageHead: () => "",
    pagedRows: (k, items, fn) => ({ html: items.map(fn).join(""), footer: "" }),
  };
  vm.runInNewContext([block("const esc ="), block("const jsArg ="), block("PAGES.lending = () => {"), block("function ledgerTxVals")].join("\n"), context);
  const html = context.PAGES.lending();
  assert.match(html, /Old values on repayment rows/);
  assert.match(html, /old Rs 250 ignored/);
  assert.match(html, /old Rs 40 ignored/);
  const saved = context.ledgerTxVals({ date: "2026-01-05", type: "credit", instrument: "Demo Card", amount: "5000", cashbackMode: "fixed", cashback: "0", extraCharges: "0", cancelled: false, notes: "" }, existing);
  assert.equal(saved.cashbackMode, "percent");
  assert.equal(saved.cashback, 5);
  assert.equal(saved.extraCharges, 40);
});

test("home performance widget totals gold with portfolio and marks unpriced gold", () => {
  const context = {
    hideValues: false,
    DB: {
      portfolio: [{ id: "p1", category: "Fund", subCategory: "Equity", invested: 100000, currentValue: 120000 }],
      gold: [
        { id: "g1", person: "A", grams: 10, perGramValue: 7000, purchasePrice: 5000 },
        { id: "g2", person: "A", grams: 5, perGramValue: 7000, purchasePrice: null },
        { id: "g3", person: "A", grams: 2, perGramValue: null, purchasePrice: null },
      ],
    },
    num: math.num,
    computeGoldTotals: math.computeGoldTotals,
    portfolioTotals: () => ({ inv: 100000, cur: 120000 }),
    fmtMoney: v => "Rs " + v,
    fmtNum: v => String(v),
    fmtPct: v => (v * 100).toFixed(1) + "%",
    homeCard: (id, title, meta, body) => `<section>${body}</section>`,
    homeLink: () => "",
    homeEmpty: () => "",
  };
  vm.runInNewContext([block("const esc ="), block("function renderHomeWidget")].join("\n"), context);
  const html = context.renderHomeWidget("performance", {});
  assert.match(html, /Invested<\/span><b[^>]*>Rs 185000/);
  assert.match(html, /Value<\/span><b[^>]*>Rs 225000/);
  assert.match(html, /Gain<\/span><b[^>]*>Rs 40000/);
  assert.match(html, /26\.7% on known cost/);
  assert.match(html, /1 unpriced/);
});

test("card actions sit inside pc-top and are not absolutely positioned (layout asserted on source)", () => {
  const actionsRule = styleCss.match(/\.pay-card \.pc-actions\{([^}]+)\}/);
  assert.ok(actionsRule, "pc-actions rule exists");
  assert.ok(!/position\s*:\s*absolute/.test(actionsRule[1]), actionsRule[1]);
  assert.match(actionsRule[1], /flex-shrink\s*:\s*0/);
  const context = {
    PAGES: {},
    NO_BANK: "No Bank",
    cardFilter: { owner: "", type: "", bank: "", status: "active", q: "" },
    revealed: {},
    DB: {
      cards: [{ id: "c1", name: "Demo Card Long Name", bank: "Demo Bank", owner: "Member A", type: "Credit", variant: "VISA", number: "4111111111111234", expiry: "2028-05-01", cvv: "123", fees: 0, status: "" }],
    },
    num: math.num,
    cardColor: () => "#123456",
    maskNum: () => "•••• 1234",
    groupDigits: s => s,
    fmtCardExpiry: () => "May 2028",
    fmtMoney: v => "Rs " + v,
    pageHead: () => "",
    pagedRows: (k, items, fn) => ({ html: items.map(fn).join(""), footer: "" }),
  };
  vm.runInNewContext([block("const esc ="), block("const jsArg ="), block("PAGES.cards = () => {")].join("\n"), context);
  const html = context.PAGES.cards();
  assert.match(html, /<div class="pc-top">[\s\S]*?<div class="pc-actions">[\s\S]*?<\/div><\/div>/);
});

test("fmtCardExpiry omits day in any locale and setCardSearch restores focus and caret", () => {
  let focused = false;
  let range = null;
  let rendered = 0;
  const fakeInput = { focus() { focused = true; }, setSelectionRange(a, b) { range = [a, b]; } };
  const context = {
    cardFilter: { q: "" },
    render() { rendered++; },
    el: sel => (sel === "#cardSearch" ? fakeInput : null),
  };
  vm.runInNewContext([
    block("const esc ="), block("const MONTH_ABBR ="), block("function fmtCardExpiry"), block("function setCardSearch"),
  ].join("\n"), context);
  assert.equal(context.fmtCardExpiry("2028-05-01"), "May 2028");
  assert.equal(context.fmtCardExpiry("2027-11"), "Nov 2027");
  assert.equal(context.fmtCardExpiry(""), "–");
  context.setCardSearch("demo", 2);
  assert.equal(context.cardFilter.q, "demo");
  assert.equal(rendered, 1);
  assert.equal(focused, true);
  assert.deepEqual(range, [2, 2]);
});

test("inline edits on portfolio, gold and variable % reject invalid input via validAmount", () => {
  const toasts = [];
  let saves = 0;
  const context = {
    DB: {
      portfolio: [{ id: "p1", invested: 1000, currentValue: 1200 }],
      gold: [{ id: "g1", grams: 10, perGramValue: 7000, purchasePrice: 5000 }],
      income: { persons: [{ salaryYears: [{ variablePctEligible: 10, variablePctEarned: 12 }] }] },
    },
    validAmount: math.validAmount,
    todayStamp: () => "2026-12-01",
    toast: (m, err) => toasts.push({ m, err }),
    save() { saves++; },
    render() {},
  };
  vm.runInNewContext([block("function updHolding"), block("function updGold"), block("function updVariable")].join("\n"), context);

  context.updHolding(0, "currentValue", "abc");
  context.updHolding(0, "invested", "-500");
  assert.equal(context.DB.portfolio[0].currentValue, 1200);
  assert.equal(context.DB.portfolio[0].invested, 1000);

  context.updGold(0, "grams", "abc");
  context.updGold(0, "perGramValue", "-100");
  assert.equal(context.DB.gold[0].grams, 10);
  assert.equal(context.DB.gold[0].perGramValue, 7000);
  context.updGold(0, "purchasePrice", "");
  assert.equal(context.DB.gold[0].purchasePrice, null);

  context.updVariable(0, 0, "variablePctEligible", "-20");
  context.updVariable(0, 0, "variablePctEarned", "150");
  context.updVariable(0, 0, "variablePctEligible", "abc");
  assert.equal(context.DB.income.persons[0].salaryYears[0].variablePctEligible, 10);
  assert.equal(context.DB.income.persons[0].salaryYears[0].variablePctEarned, 12);
  assert.equal(saves, 1); // only clearing purchasePrice saved
  assert.ok(toasts.length === 7 && toasts.every(t => t.err));

  context.updVariable(0, 0, "variablePctEarned", "");
  assert.equal(context.DB.income.persons[0].salaryYears[0].variablePctEarned, null);
});

test("invest.html hides duplicate theme/hide controls in embed mode and stacks tables on mobile", () => {
  assert.match(invest, /:root\[data-embed="1"\] #hideToggle,\s*:root\[data-embed="1"\] #themeToggle\s*\{\s*display:\s*none;/);
  const mobileBlock = invest.match(/@media \(max-width: 760px\) \{([\s\S]*?)\n  \}/);
  assert.ok(mobileBlock, "760px media block exists");
  assert.match(mobileBlock[1], /\.t-scroll:has\(table\.stack\)\s*\{\s*overflow-x:\s*visible;/);
  assert.ok(!/(?<!:has\(table\.stack\))\.t-scroll\s*\{/.test(mobileBlock[1]),
    "unscoped .t-scroll must not lose horizontal scrolling (keeps #hm-table scrollable)");
  assert.match(mobileBlock[1], /table\.stack tbody td\[data-label\]::before/);
  const cells = [{ colSpan: 1, dataset: {} }, { colSpan: 1, dataset: {} }, { colSpan: 1, dataset: {} }];
  const dataTable = {
    classList: { added: [], add(c) { this.added.push(c); } },
    querySelectorAll: sel => sel === "thead th"
      ? ["Account", "Value", "Gain"].map(textContent => ({ textContent }))
      : [{ cells }],
  };
  const context = { document: { querySelectorAll: sel => { assert.match(sel, /:not\(#hm-table\)/); return [dataTable]; } } };
  vm.runInNewContext(investBlock("function labelInvestTables") + "\nthis.label = labelInvestTables;", context);
  context.label();
  assert.deepEqual(dataTable.classList.added, ["stack"]);
  assert.deepEqual(cells.map(c => c.dataset.label), [undefined, "Value", "Gain"]);
});

test("dashboard widgets surface duplicate warning, unassigned live amount and real-estate exclusion", () => {
  const FireModel = require("../public/fire-model.js");
  const FirePlanModel = require("../public/fire-plan-model.js");
  const context = {
    hideValues: false,
    DB: {
      settings: { fire: { includeRealEstate: false, includeGold: true, includeGoals: true, plan: { targetAge: 52 } }, persons: ["Member A"] },
      income: { persons: [{ name: "Member A", salaryYears: [{ year: 2026, components: [{ component: "BASIC", amount: 100000, scope: "gross" }], deductions: [] }] }] },
      expenses: [{ group: "Housing", category: "Rent", amount: 40000 }],
      monthlyInvestments: [{ category: "MF SIP", deductedFrom: "IN HAND", amount: 20000 }],
      portfolio: [
        { id: "m1", category: "Stocks", subCategory: "Equity", owner: "Member A", invested: 30000, currentValue: 33000 },
        { id: "live-k1", liveSync: true, category: "Kite Demo", subCategory: "Equity", owner: "Member A", invested: 31000, currentValue: 34000 },
        { id: "re1", category: "Plot", subCategory: "Real estate", owner: "Family", invested: 500000, currentValue: 800000 },
      ],
      gold: [],
      loans: [],
      goals: [],
      snapshots: [],
    },
    liveOverview: { accounts: [{ id: "manual-1", has_data: true, owner: "", value: 10100 }] },
    FireModel,
    FirePlanModel,
    num: math.num,
    findLikelyDuplicateRows: math.findLikelyDuplicateRows,
    computeNetWorthTrend: () => ({ hasTrend: false }),
    netWorthSpark: () => "",
    liveSyncBadge: () => "",
    fmtMoney: v => "Rs " + Math.round(v),
    fmtPct: v => (v * 100).toFixed(1) + "%",
    homeCard: (id, title, meta, body) => `<section data-w="${id}">${meta}|${body}</section>`,
    homeLink: () => "",
    homeEmpty: () => "",
    gaugeArc: (s, b, sub) => `<span>${sub}</span>`,
  };
  vm.runInNewContext([block("const esc ="), block("function renderHomeWidget")].join("\n"), context);
  const totals = { netWorth: 100, assets: 100, liabilities: 0, inHand: 100000, outflow: 60000, surplus: 40000, savingsRate: 0.4 };
  assert.match(context.renderHomeWidget("netWorthTrend", totals), /1 possible duplicate in Portfolio/);
  assert.match(context.renderHomeWidget("live", totals), /\+Rs 10100 unassigned in Live/);
  assert.match(context.renderHomeWidget("fire", totals), /excl\. real estate/);
});

test("style.css collapses modal form rows to one column on small phones", () => {
  const block520 = styleCss.match(/@media\(max-width:520px\)\{([\s\S]*?)\n\}/);
  assert.ok(block520, "520px media block exists");
  assert.match(block520[1], /\.fld-row\{grid-template-columns:1fr\}/);
  assert.match(block520[1], /\.modal\{padding:/);
});

test("showAmort warns on diverging loans and recordPrepayment toast reports new EMI in emi mode", () => {
  let modalHtml = "";
  const toasts = [];
  const context = {
    AMORT_PAGE: 120,
    amortLimit: 120,
    amortExtra: 0,
    amortKeepLimit: false,
    DB: {
      loans: [
        { name: "Diverging Loan", principal: 1000000, annualRate: 0.12, tenureMonths: 600, emi: 100, startDate: null, prepayments: [] },
        { name: "Normal Loan", principal: 1000000, annualRate: 0.09, tenureMonths: 120, emi: null, startDate: null, prepayments: [] },
      ],
    },
    num: math.num,
    loanState: math.loanState,
    amortSchedule: math.amortSchedule,
    fmtMoney: v => "Rs " + Math.round(v),
    openModal: html => { modalHtml = html; },
    el: () => ({ onclick() {} }),
    uid: () => "pp1",
    closeModal() {},
    save() {},
    render() {},
    toast: msg => toasts.push(msg),
    formModal: (t, fields, onSubmit) => { context._submit = onSubmit; },
  };
  vm.runInNewContext([block("const esc ="), block("function showAmort"), block("function recordPrepayment")].join("\n"), context);

  context.showAmort(0, 0);
  assert.match(modalHtml, /loan never pays off/i);
  assert.ok(!/Infinity/.test(modalHtml), modalHtml);

  context.recordPrepayment(1);
  context._submit({ amount: "200000", month: "1", adjustMode: "emi" });
  assert.match(toasts[0], /New EMI/);
  assert.ok(!/New payoff in/.test(toasts[0]));

  context._submit({ amount: "50000", month: "2", adjustMode: "tenure" });
  assert.match(toasts[1], /New payoff in/);
});

test("PAGES.expenses notes percentage of outflow when overspending", () => {
  const context = {
    PAGES: {},
    PALETTE: ["#111", "#222"],
    DIM_LABEL: { location: "Location", person: "Person", none: "" },
    expenseSearchQuery: "",
    DB: {
      settings: { predefined: { expenseGroupMeta: {} } },
      expenses: [{ group: "Housing", category: "Rent", amount: 80000 }],
      monthlyInvestments: [{ category: "MF SIP", deductedFrom: "IN HAND", amount: 10000 }],
      loans: [],
    },
    num: math.num,
    isExternalHelpEntry: math.isExternalHelpEntry,
    expenseGroupTotals: math.expenseGroupTotals,
    withExternalHelpSummary: math.withExternalHelpSummary,
    expenseGroupMeta: () => ({}),
    groupKind: () => "expense",
    groupDim: () => "none",
    pureExpenses: () => 80000,
    outsideHelpTotal: () => 0,
    activeLoans: () => [],
    loanState: math.loanState,
    totalInHand: () => 50000,
    fmtMoney: v => "Rs " + Math.round(v),
    fmtPct: v => (v * 100).toFixed(1) + "%",
    stackedBar: () => "",
    gaugeArc: () => "",
    donutChart: () => "",
    barChart: () => "",
    externalHelpComparisonCard: () => "",
    expenseMatchesQuery: () => true,
    amountCell: v => `<td>${v}</td>`,
    pagedRows: (k, items, fn) => ({ html: items.map(fn).join(""), footer: "" }),
    pageHead: () => "",
  };
  vm.runInNewContext([block("const esc ="), block("const jsArg ="), block("PAGES.expenses = () => {")].join("\n"), context);
  const html = context.PAGES.expenses();
  assert.match(html, /% of outflow/);
});

test("default local date/month sites use todayStamp instead of UTC toISOString", () => {
  const realDate = Date;
  class FakeDate extends realDate {
    constructor(...args) { super(...(args.length ? args : ["2026-12-31T20:00:00Z"])); }
    toLocaleDateString(loc) { return loc === "en-CA" ? "2027-01-01" : super.toLocaleDateString(loc); }
  }
  const context = { Date: FakeDate };
  vm.runInNewContext(block("const todayStamp") + "\nthis.stamp = todayStamp;", context);
  assert.equal(context.stamp(), "2027-01-01");
  for (const needle of [
    "value: todayStamp().slice(0, 7)",
    'startDate: todayStamp().slice(0, 7) + "-01"',
    "value: tx.date || todayStamp()",
    "g.lastPriceFetch = todayStamp();",
    '"finances-export-" + todayStamp() + ".json"',
    "As of ${fmtDate(new Date())}",
  ]) {
    assert.ok(source.includes(needle), `expected ${needle} in app.js`);
  }
  assert.ok(!/new Date\(\)\.toISOString\(\)\.slice\(/.test(source), "no UTC toISOString().slice defaults left");
});

test("deleteServerFile keeps record and toasts on failed DELETE; dead helper and hardcoded data/ paths removed", async () => {
  const run = async status => {
    let work, saves = 0;
    const toasts = [];
    const context = {
      DB: { documents: [{ id: "d1", type: "file", ref: "demo.pdf" }] },
      encodeURIComponent,
      confirmModal: (msg, fn) => { work = fn; },
      fetch: async () => ({ ok: status < 400, status, json: async () => ({ error: "boom" }) }),
      save() { saves++; },
      refreshDocList: async () => {},
      render() {},
      toast: (msg, err) => toasts.push({ msg, err }),
    };
    vm.runInNewContext(block("async function deleteServerFile") + "\nthis.del = deleteServerFile;", context);
    await context.del("demo.pdf");
    await work();
    return { docs: context.DB.documents.length, saves, toasts };
  };
  const fail = await run(500);
  assert.equal(fail.docs, 1);
  assert.equal(fail.saves, 0);
  assert.equal(fail.toasts[0].err, true);
  assert.match(fail.toasts[0].msg, /boom/);

  const ok = await run(200);
  assert.equal(ok.docs, 0);
  assert.equal(ok.saves, 1);

  assert.ok(!/const linkedLabel\s*=/.test(source), "dead linkedLabel helper removed");
  assert.ok(!/data\/files\/|data\/finances\.json|data\/backups\//.test(source), "no hardcoded data/ paths left");
});

test("personAge uses month/day, renamePersonEverywhere updates ledgers, fulfilled goal wording and narrow legend padding", () => {
  const context = {
    DB: {
      portfolio: [{ owner: "Member A" }],
      cards: [],
      gold: [],
      expenses: [],
      monthlyInvestments: [],
      ledgers: [{ person: "Member A", transactions: [] }],
      settings: { persons: ["Member A"], personMeta: { "Member A": { dob: "1990-06-15" } }, fire: { excludeOwners: ["Member A"] } },
      goals: [
        { name: "Goal Unfunded", value: 100000, savedSoFar: null, fulfilled: true, loanAmount: 0 },
        { name: "Goal Funded", value: 100000, savedSoFar: 100000, fulfilled: true, loanAmount: 0 },
      ],
    },
    PAGES: {},
    hideValues: false,
    window: { innerWidth: 375 },
    PALETTE: ["#111", "#222"],
    incomeTotalsForYear: math.incomeTotalsForYear,
    goalFunding: math.goalFunding,
    isGoalComplete: g => Boolean(g.fulfilled),
    calcEMI: math.calcEMI,
    num: math.num,
    fmtMoney: v => "Rs " + v,
    fmtPct: v => (v * 100).toFixed(1) + "%",
    fmtDate: d => d || "–",
    pageHead: () => "",
    pagedRows: (k, items, fn) => ({ html: items.map(fn).join(""), footer: "" }),
  };
  vm.runInNewContext([
    block("const esc ="), block("function personDob"), block("function personBirthYear"), block("function personAge"),
    block("function renamePersonEverywhere"), block("function salaryGrowthChart"), block("PAGES.goals = () => {"),
  ].join("\n"), context);

  assert.equal(context.personBirthYear("Member A"), 1990);
  assert.equal(context.personAge("1990-06-15", new Date(2026, 5, 14)), 35);
  assert.equal(context.personAge("1990-06-15", new Date(2026, 5, 15)), 36);

  context.renamePersonEverywhere("Member A", "Member B");
  assert.equal(context.DB.ledgers[0].person, "Member B");

  const goalsHtml = context.PAGES.goals();
  assert.match(goalsHtml, /Goal Unfunded[\s\S]*?>Fulfilled<\/div>/);
  assert.match(goalsHtml, /Goal Funded[\s\S]*?>100% funded<\/div>/);

  const earners = [{ name: "Member B", salaryYears: [{ year: 2025, components: [{ component: "B", amount: 100, scope: "gross" }], deductions: [] }, { year: 2026, components: [{ component: "B", amount: 120, scope: "gross" }], deductions: [] }] }];
  assert.match(context.salaryGrowthChart(earners), /padding-left:0px/);
  context.window.innerWidth = 1280;
  assert.match(context.salaryGrowthChart(earners), /padding-left:82px/);
});

test("onInvestSynced refreshes liveOverview and invest.html onOwnerChange notifies the parent", async () => {
  const order = [];
  const appCtx = {
    flushPendingSave: async () => { order.push("flush"); return true; },
    loadDB: async () => { order.push("loadDB"); },
    loadLiveOverview: async () => { order.push("loadLiveOverview"); },
    render: () => { order.push("render"); },
    saveIfFireHistoryMoved: () => { order.push("fire"); },
    toast: () => {},
  };
  vm.runInNewContext(block("async function onInvestSynced") + "\nthis.run = onInvestSynced;", appCtx);
  await appCtx.run();
  assert.deepEqual(order, ["flush", "loadDB", "loadLiveOverview", "render", "fire"]);

  const runOwner = async shouldFail => {
    const calls = [];
    const sel = { dataset: { id: "manual-1", prev: "" }, value: "Member A" };
    const investCtx = {
      LABELS: { "manual-1": "Demo manual" },
      prompt: () => "",
      post: async (url, body) => {
        if (shouldFail) throw new Error("nope");
        calls.push({ url, body });
      },
      toast: () => {},
      render: async () => { calls.push("render"); },
      notifyParentSynced: () => { calls.push("notify"); },
    };
    vm.runInNewContext(investBlock("async function onOwnerChange") + "\nthis.run = onOwnerChange;", investCtx);
    await investCtx.run(sel);
    return { calls, value: sel.value };
  };

  const ok = await runOwner(false);
  assert.deepEqual(JSON.parse(JSON.stringify(ok.calls)), [
    { url: "/api/invest/accounts/manual-1/owner", body: { owner: "Member A" } },
    "render",
    "notify",
  ]);

  const fail = await runOwner(true);
  assert.equal(fail.calls.length, 0);
  assert.equal(fail.value, "");
});
