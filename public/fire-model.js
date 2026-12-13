/* Family Finance — app-data adapter for the phased FIRE plan.
   All money maths lives in fire-plan-model.js. This file maps the app's own
   records onto its inputs and keeps the month-by-month history. */
(function (root) {
  "use strict";

  const isNode = typeof module !== "undefined" && module.exports && typeof require === "function";
  const fm = isNode ? require("./finance-math.js") : { num, isCashBalance, loanState, incomeTotalsForYear, expenseTotal, externalHelpTotal, expenseGroupTotals };
  const Plan = isNode ? require("./fire-plan-model.js") : root.FirePlanModel;

  const DEFAULT_TOGGLES = Object.freeze({ includeGold: true, includeRealEstate: false, includeGoals: true });
  /* Read from the app's own records on every calculation; never typed here. */
  const LIVE_KEYS = Object.freeze(["takeHome", "nowMonthly", "otherMonthly", "investments", "cash", "investMonthly", "epfMonthly", "npsMonthly"]);
  /* Amounts nobody has entered are zero: a new user gets no invented goals. */
  const BLANK = Object.freeze({
    epf: 0, nps: 0, npsShare: 0.25, protectedLiabilities: 0, salaryGrowth: 0.05,
    schoolNowYearly: 0, schoolRetireYearly: 0, collegeCost: 0, floaterYearly: 0, parentsYearly: 0,
    healthBuffer: 0, houseCost: 0, partTimeMonthly: 0, passiveMonthly: 0, emergencyMonths: 6,
    healthCover: 0, // shown on the page only; premiums drive the maths
  });
  const PLAN_KEYS = Object.freeze([...new Set([...Object.keys(Plan.DEFAULTS), ...Object.keys(BLANK)])]
    .filter(key => key !== "startMonth" && key !== "loans" && !LIVE_KEYS.includes(key)));
  /* Bump when the calculation changes, so history is not compared across formulas. */
  const CORPUS_MODEL_VERSION = 4;
  const HISTORY_LIMIT = 120;
  const finite = value => typeof value === "number" && Number.isFinite(value);
  const own = (obj, key) => Object.prototype.hasOwnProperty.call(obj || {}, key);
  const clamp0 = value => Math.max(0, fm.num(value));

  /* Only known assumption keys of the right type survive; live keys never do. */
  function cleanPlan(source) {
    const out = {};
    if (!source || typeof source !== "object") return out;
    for (const key of PLAN_KEYS) {
      if (!own(source, key)) continue;
      const value = source[key];
      const fallback = own(BLANK, key) ? BLANK[key] : Plan.DEFAULTS[key];
      if (typeof fallback === "number" && finite(value)) out[key] = value;
      else if (typeof fallback === "boolean" && typeof value === "boolean") out[key] = value;
      else if (typeof fallback === "string" && typeof value === "string" && value) out[key] = value.slice(0, 60);
    }
    return out;
  }

  /* Retirement spending by category, as typed on the FIRE page. Their sum is the budget. */
  function cleanSplit(source) {
    if (!source || typeof source !== "object" || Array.isArray(source)) return {};
    return Object.fromEntries(Object.entries(source).filter(([name, value]) => name && finite(value) && value >= 0)
      .slice(0, 30).map(([name, value]) => [name.slice(0, 60), Math.min(value, 1e8)]));
  }

  /* `plan` is the saved (or imported) assumption set; `edits` are changes on top. */
  /* Where an estimate or a policy figure came from, shown under each separate pot. */
  function cleanNotes(saved) {
    const src = saved && typeof saved === "object" ? saved : {};
    return Object.fromEntries(["education", "health"].map(key => [key,
      (Array.isArray(src[key]) ? src[key] : []).filter(text => typeof text === "string" && text.trim())
        .slice(0, 5).map(text => text.trim().slice(0, 240))]));
  }

  function normalizeFireSettings(saved) {
    const src = saved && typeof saved === "object" ? saved : {};
    const toggles = {};
    for (const [key, fallback] of Object.entries(DEFAULT_TOGGLES)) toggles[key] = typeof src[key] === "boolean" ? src[key] : fallback;
    const excludeOwners = [...new Set((Array.isArray(src.excludeOwners) ? src.excludeOwners : [])
      .filter(name => typeof name === "string" && name).map(name => name.slice(0, 60)))].slice(0, 30);
    return { ...toggles, excludeOwners, retireSplit: cleanSplit(src.retireSplit), plan: cleanPlan(src.plan), edits: cleanPlan(src.edits), potNotes: cleanNotes(src.potNotes) };
  }

  function latestSalaryYear(person) {
    const years = (person && person.salaryYears) || [];
    if (!years.length) return null;
    return years.reduce((latest, row) => fm.num(row.year) > fm.num(latest.year) ? row : latest, years[0]);
  }

  function ageAt(dob, asOf) {
    const born = new Date(String(dob || "") + "T12:00:00");
    const date = new Date(String(asOf || "") + "T12:00:00");
    if (Number.isNaN(+born) || Number.isNaN(+date) || date <= born) return null;
    return (date - born) / (365.2425 * 24 * 60 * 60 * 1000);
  }

  function isRealEstate(row) {
    return /(?:real\s*estate|property|\bland\b|\bplot\b)/i.test(String((row && row.subCategory) || "") + " " + String((row && row.category) || ""));
  }

  const isLiquidity = row => fm.isCashBalance(row);

  function goalReserve(goal) {
    if (!goal || goal.fulfilled) return 0;
    const hasMarket = goal.currentMarketValue !== null && goal.currentMarketValue !== undefined && String(goal.currentMarketValue).trim() !== "";
    const target = clamp0(hasMarket ? goal.currentMarketValue : goal.value);
    if (!target) return 0;
    const loanAmount = clamp0(goal.loanAmount);
    if (!loanAmount) return target;
    return Math.min(target, Math.max(clamp0(goal.downPayment), target - loanAmount));
  }

  function buildFirePlan(db, savedSettings, options) {
    const doc = db || {};
    const settings = normalizeFireSettings(savedSettings || (doc.settings && doc.settings.fire));
    const opts = options || {};
    const asOf = /^\d{4}-\d{2}-\d{2}$/.test(opts.asOf || "") ? opts.asOf : today();
    const allPersons = (doc.income && Array.isArray(doc.income.persons)) ? doc.income.persons : [];
    /* "Whose money counts": income, investing, holdings and gold follow the owner.
       Household spending and loans stay whole. */
    const left = new Set(settings.excludeOwners);
    const holder = row => String((row && row.owner) || "Family");
    const owners = [...new Set([
      ...allPersons.map(person => person && person.name),
      ...(Array.isArray(doc.portfolio) ? doc.portfolio : []).filter(row => clamp0(row && row.currentValue)).map(holder),
      ...(Array.isArray(doc.gold) ? doc.gold : []).map(row => row && row.person),
    ].filter(Boolean).map(String))];
    const persons = allPersons.filter(person => !left.has(String((person && person.name) || "")));
    const takeHome = persons.reduce((sum, person) => sum + fm.incomeTotalsForYear(latestSalaryYear(person)).inHand, 0);
    const groupMeta = (((doc.settings || {}).predefined || {}).expenseGroupMeta) || {};
    const expenses = Array.isArray(doc.expenses) ? doc.expenses : [];
    const householdExpense = fm.expenseTotal(expenses, groupMeta);
    const outsideHelp = fm.externalHelpTotal(expenses, groupMeta);
    /* School fees have their own pot and end with school, so a listed fee leaves general spending. */
    const chosenNow = { ...Plan.DEFAULTS, ...settings.plan, ...settings.edits };
    const inSchool = fm.num(chosenNow.childAge) >= fm.num(chosenNow.schoolStartAge) && fm.num(chosenNow.childAge) < fm.num(chosenNow.collegeAge);
    const isSchoolFee = row => /school ?fees?|tuition/i.test(String((row && row.category) || ""));
    const living = inSchool ? expenses.filter(row => !isSchoolFee(row)) : expenses;
    const spending = fm.expenseTotal(living, groupMeta);
    const schoolListed = householdExpense - spending;
    const monthlyInvestments = (Array.isArray(doc.monthlyInvestments) ? doc.monthlyInvestments : [])
      .filter(row => !left.has(String((row && row.person) || "")));
    const fromHand = row => (row && (row.deductedFrom || "IN HAND")) === "IN HAND";
    const sumAmounts = rows => rows.reduce((sum, row) => sum + clamp0(row && row.amount), 0);
    const cashInvestment = sumAmounts(monthlyInvestments.filter(fromHand));
    const payrollInvestment = sumAmounts(monthlyInvestments.filter(row => row && !fromHand(row)));

    let financialAssets = 0;
    let ownCash = 0;
    let excludedRealEstate = 0;
    for (const row of (Array.isArray(doc.portfolio) ? doc.portfolio : [])) {
      const value = clamp0(row && row.currentValue);
      if (!value || left.has(holder(row))) continue;
      if (isRealEstate(row) && !settings.includeRealEstate) { excludedRealEstate += value; continue; }
      if (isLiquidity(row)) continue; /* bank and wallet balances are never counted */
      financialAssets += value;
    }
    const physicalGold = (Array.isArray(doc.gold) ? doc.gold : []).filter(row => !left.has(String((row && row.person) || "")))
      .reduce((sum, row) => sum + clamp0(row && row.grams) * clamp0(row && row.perGramValue), 0);
    if (settings.includeGold) financialAssets += physicalGold;

    const goalItems = (Array.isArray(doc.goals) ? doc.goals : []).filter(goal => goal && !goal.fulfilled).map(goal => ({
      id: String(goal.id || ""),
      name: String(goal.name || "Goal"),
      amount: goalReserve(goal),
      treatment: clamp0(goal.loanAmount) ? "planned cash share" : "full current target",
    })).filter(item => item.amount > 0);
    /* An education goal and the college pot are the same money, so it is counted once, in the pot. */
    /* Only a goal that is plainly the college bill: named so, or an education goal dated near the college year. */
    const chosenPlan = { ...Plan.DEFAULTS, ...settings.plan, ...settings.edits };
    const collegeYear = Number(asOf.slice(0, 4)) + Math.round(fm.num(chosenPlan.collegeAge) - fm.num(chosenPlan.childAge));
    const isCollege = goal => /college|universit|degree|engineering|under-?grad/i.test(String(goal.name || ""))
      || (/educat/i.test(String(goal.type || "")) && Math.abs(Number(String(goal.estimatedDate || "").slice(0, 4)) - collegeYear) <= 3);
    const forSchooling = new Set((Array.isArray(doc.goals) ? doc.goals : [])
      .filter(goal => goal && isCollege(goal)).map(goal => String(goal.id || "")));
    const goalTotal = collegeCost => !settings.includeGoals ? 0 : goalItems
      .filter(item => !(collegeCost > 0 && forSchooling.has(item.id))).reduce((sum, item) => sum + item.amount, 0);
    const otherGoals = goalTotal(clamp0({ ...settings.plan, ...settings.edits }.collegeCost));

    const loans = [];
    for (const loan of (Array.isArray(doc.loans) ? doc.loans : [])) {
      if (!loan || loan.status === "closed") continue;
      const state = fm.loanState(loan);
      const mapped = { name: String(loan.name || "Loan"), balance: clamp0(state.balance), rate: clamp0(loan.annualRate), emi: clamp0(state.emi) };
      if (mapped.balance > 0.01) loans.push(mapped);
    }

    const ages = persons.map(person => {
      const meta = ((doc.settings || {}).personMeta || {})[person && person.name] || {};
      return ageAt(meta.dob, asOf);
    }).filter(finite);

    /* Saved plan first, then this session's edits, over blank-slate defaults. */
    const assumed = (chosen) => {
      const a = { ...BLANK, age: 35, retireMonthly: spending, stayMonthly: spending, ...chosen };
      if (schoolListed > 0 && !(chosen && "schoolNowYearly" in chosen)) a.schoolNowYearly = schoolListed * 12;
      /* EPF and NPS are typed for the whole household. With people left out, keep the kept
         owners' rows, and of the part no row explains, their share of the other money. */
      const epfRow = /\be?pf\b|\bvpf\b|provident/i, npsRow = /\bnps\b/i;
      const sumRows = test => (Array.isArray(doc.portfolio) ? doc.portfolio : [])
        .filter(row => row && test(row)).reduce((sum, row) => sum + clamp0(row.currentValue), 0);
      const kept = row => !left.has(holder(row));
      const other = row => !epfRow.test(String(row.category || "")) && !npsRow.test(String(row.category || ""))
        && !isLiquidity(row) && (settings.includeRealEstate || !isRealEstate(row));
      const goldBy = test => !settings.includeGold ? 0 : (Array.isArray(doc.gold) ? doc.gold : [])
        .filter(row => row && test(String(row.person || "")))
        .reduce((sum, row) => sum + clamp0(row.grams) * clamp0(row.perGramValue), 0);
      const allOther = sumRows(other) + goldBy(() => true);
      /* Nothing to take a share by: the figure stays while anyone is still counted. */
      const keptShare = allOther > 0
        ? (sumRows(row => other(row) && kept(row)) + goldBy(name => !left.has(name))) / allOther
        : (owners.some(name => !left.has(name)) ? 1 : 0);
      const ownPart = (typed, pattern) => {
        if (!left.size) return clamp0(typed);
        const match = row => pattern.test(String(row.category || ""));
        const unexplained = Math.max(0, clamp0(typed) - sumRows(match));
        return Math.min(clamp0(typed), sumRows(row => match(row) && kept(row)) + unexplained * keptShare);
      };
      a.epf = ownPart(a.epf, epfRow);
      a.nps = ownPart(a.nps, npsRow);
      a.otherGoals = chosen && "otherGoals" in chosen ? chosen.otherGoals : goalTotal(clamp0(a.collegeCost));
      if (ages.length) a.age = Math.round(Math.max(...ages) * 100) / 100;
      const locked = Math.min(financialAssets, clamp0(a.epf) + clamp0(a.nps));
      const share = Math.min(1, clamp0(a.npsShare));
      return { ...Plan.DEFAULTS, ...a, startMonth: asOf.slice(0, 7), loans, takeHome, nowMonthly: spending, otherMonthly: 0,
        investments: financialAssets - locked, cash: Math.max(0, ownCash - clamp0(a.protectedLiabilities)),
        investMonthly: cashInvestment, epfMonthly: payrollInvestment * (1 - share), npsMonthly: payrollInvestment * share };
    };
    const inputs = assumed(settings.plan);
    const budget = Object.values(settings.retireSplit).reduce((sum, value) => sum + value, 0);
    const effective = assumed({ ...settings.plan, ...settings.edits, ...(Object.keys(settings.retireSplit).length ? { retireMonthly: budget, stayMonthly: budget } : {}) });
    /* What each person holds, whether or not they are counted. */
    const heldBy = name => (Array.isArray(doc.portfolio) ? doc.portfolio : [])
      .filter(row => holder(row) === name && !isLiquidity(row) && (settings.includeRealEstate || !isRealEstate(row)))
      .reduce((sum, row) => sum + clamp0(row && row.currentValue), 0)
      + (settings.includeGold ? (Array.isArray(doc.gold) ? doc.gold : []).filter(row => row && String(row.person || "") === name)
        .reduce((sum, row) => sum + clamp0(row.grams) * clamp0(row.perGramValue), 0) : 0);
    const spendGroups = Object.entries(fm.expenseGroupTotals(living, groupMeta))
      .filter(([, amount]) => amount > 0).map(([name, amount]) => ({ name, amount })).sort((a, b) => b.amount - a.amount);

    const missing = [];
    if (!(takeHome > 0)) missing.push({ key: "income", label: "In-hand income", route: "income", required: true });
    if (!(householdExpense > 0)) missing.push({ key: "expenses", label: "Recurring expenses", route: "expenses", required: true });
    if (!(financialAssets + ownCash > 0)) missing.push({ key: "assets", label: "Portfolio or gold", route: "portfolio", required: false });
    if (!(cashInvestment + payrollInvestment > 0)) missing.push({ key: "investing", label: "Monthly investments", route: "investments", required: false });
    return {
      asOf, inputs, effective, loans, goalItems, missing, settings,
      owners: owners.map(name => ({ name, counted: !left.has(name), value: heldBy(name) }))
        .filter(owner => owner.value > 0 || !owner.counted || allPersons.some(person => person && person.name === owner.name)),
      spendGroups,
      toggles: [
        { key: "includeGold", label: "Include physical gold", value: settings.includeGold },
        { key: "includeRealEstate", label: "Include real estate", value: settings.includeRealEstate },
        { key: "includeGoals", label: "Include open app goals", value: settings.includeGoals },
      ],
      mapping: { takeHome, householdExpense, outsideHelp, cashInvestment, payrollInvestment, financialAssets, ownCash, physicalGold, excludedRealEstate, otherGoals },
    };
  }

  function computeFirePlan(db, savedSettings, options) {
    const built = buildFirePlan(db, savedSettings, options);
    if (built.missing.some(item => item.required)) {
      return { ...built, ready: false, result: null, current: null, summary: { status: "incomplete", yearsToFi: null, targetCorpus: null } };
    }
    const out = Plan.compute(built.effective, { headlineOnly: true });
    const p = out.inputs;
    const debt = p.loans.reduce((sum, loan) => sum + loan.balance, 0);
    const emi = p.loans.reduce((sum, loan) => sum + loan.emi, 0);
    const m = built.mapping;
    const current = {
      target: out.corpus.today, debt,
      net: out.assetsNow - debt,
      currentInvestment: m.cashInvestment + m.payrollInvestment,
      extra: m.takeHome - m.householdExpense - m.cashInvestment - emi,
    };
    const result = { status: out.status, month: out.retire ? out.retire.month : null, date: out.retire ? out.retire.date : null };
    return { ...built, ready: true, result, current,
      summary: { status: out.status, yearsToFi: out.retire ? out.retire.years : null, targetCorpus: current.target } };
  }

  function today() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }

  function addMonths(month, count) {
    const [y, m] = month.split("-").map(Number);
    const total = y * 12 + (m - 1) + count;
    return `${Math.floor(total / 12)}-${String(total % 12 + 1).padStart(2, "0")}`;
  }

  function monthsBetween(from, to) {
    const [a, b] = [from, to].map(value => value.split("-").map(Number));
    return (b[0] - a[0]) * 12 + b[1] - a[1];
  }

  /* One month's record of a computed plan; null until a projection exists. */
  function fireHistoryEntry(fire) {
    if (!fire || !fire.ready) return null;
    const round = value => Math.round(fm.num(value));
    const s = fire.settings;
    /* The chosen retirement age and the noted health cover only change what the planner shows, not the date. */
    const sorted = o => Object.keys(o).filter(key => key !== "targetAge" && key !== "healthCover").sort().map(key => [key, o[key]]);
    return {
      month: fire.asOf.slice(0, 7),
      model: CORPUS_MODEL_VERSION,
      assumptions: JSON.stringify([s.includeGold, s.includeRealEstate, s.includeGoals, sorted({ ...s.plan, ...s.edits })]
        .concat(s.excludeOwners.length ? [s.excludeOwners] : [])
        .concat(Object.keys(s.retireSplit).length ? [sorted(s.retireSplit)] : [])),
      status: fire.result.status,
      fiMonth: fire.result.date,
      target: round(fire.current.target),
      netAssets: round(fire.current.net),
      liabilities: round(fire.current.debt),
      invested: round(fire.current.currentInvestment),
      cashLeft: round(fire.current.extra),
      inHand: round(fire.mapping.takeHome),
      expenses: round(fire.mapping.householdExpense),
    };
  }

  function cleanHistory(history) {
    const byMonth = new Map();
    for (const row of (Array.isArray(history) ? history : [])) {
      if (row && /^\d{4}-\d{2}$/.test(row.month || "")) byMonth.set(row.month, row);
    }
    return [...byMonth.values()].sort((a, b) => a.month.localeCompare(b.month)).slice(-HISTORY_LIMIT);
  }

  /* The current month's row follows the latest app data; earlier rows are kept. */
  function recordFireHistory(db, options) {
    const history = cleanHistory(db && db.fireHistory);
    const entry = fireHistoryEntry(computeFirePlan(db, db && db.settings && db.settings.fire, options));
    if (!entry || JSON.stringify(history.find(row => row.month === entry.month)) === JSON.stringify(entry)) {
      return { history, changed: false };
    }
    return { history: cleanHistory([...history, entry]), changed: true };
  }

  /* How the FIRE date moved against the last recorded month before this one.
     months > 0 means later. */
  function compareFireHistory(history, entry) {
    if (!entry) return null;
    const previous = cleanHistory(history).filter(row => row.month < entry.month).pop();
    if (!previous) return { state: "first", months: 0, previous: null, changes: null, assumptionsChanged: false };
    const changes = {};
    for (const key of ["liabilities", "invested", "cashLeft", "expenses", "netAssets", "target"]) {
      changes[key] = fm.num(entry[key]) - fm.num(previous[key]);
    }
    let state;
    let months = 0;
    if (previous.model !== entry.model) state = "model";
    else if (previous.fiMonth && entry.fiMonth) {
      months = monthsBetween(previous.fiMonth, entry.fiMonth);
      state = months < 0 ? "sooner" : months > 0 ? "later" : "same";
    } else state = previous.fiMonth ? "lost" : entry.fiMonth ? "gained" : "none";
    return { state, months, previous, changes, assumptionsChanged: previous.assumptions !== entry.assumptions };
  }

  function movementText(comparison) {
    if (!comparison) return "";
    if (comparison.state === "first") return "First month recorded; movement shows from next month.";
    const since = comparison.previous.month;
    const count = Math.abs(comparison.months);
    const span = `${count} ${count === 1 ? "month" : "months"}`;
    const text = {
      sooner: `FIRE date moved ${span} sooner since ${since}.`,
      later: `FIRE date moved ${span} later since ${since}.`,
      same: `FIRE date unchanged since ${since}.`,
      lost: `There was a FIRE date in ${since}; there is none now.`,
      gained: `A FIRE date exists now; there was none in ${since}.`,
      none: `No FIRE date now or in ${since}.`,
      model: `The calculation changed since ${since}, so the dates are not compared.`,
    }[comparison.state];
    return comparison.assumptionsChanged && comparison.state !== "model" ? text + " Your assumptions also changed." : text;
  }

  const api = {
    CORPUS_MODEL_VERSION, LIVE_KEYS, PLAN_KEYS, DEFAULT_TOGGLES, cleanPlan, fireHistoryEntry, recordFireHistory,
    compareFireHistory, movementText, addMonths, normalizeFireSettings,
    ageAt, isRealEstate, isLiquidity, goalReserve, buildFirePlan, computeFirePlan,
  };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.FireModel = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
