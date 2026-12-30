/* Family Finance — app-data adapter for the phased FIRE plan.
   All money maths lives in fire-plan-model.js. This file maps the app's own
   records onto its inputs and keeps the month-by-month history. */
(function (root) {
  "use strict";

  const isNode = typeof module !== "undefined" && module.exports && typeof require === "function";
  const fm = isNode ? require("./finance-math.js") : { num, isCashBalance, loanState, incomeTotalsForYear, expenseTotal, externalHelpTotal, expenseGroupTotals, computeGoldTotals };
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
  const CORPUS_MODEL_VERSION = 5;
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

  /* Goal types offered by the app include Car, Home, Family Function, Travel, Education
     (plus blank/untyped or user-added types like Other or Gadget).
     An explicit countsAsCollege override ("yes" | "no") always beats the Auto guess;
     missing / empty / "auto" uses the guess below. */
  const EXPLICIT_COLLEGE_RE = /\b(?:college|universit(?:y|ies)|mbbs|med(?:ical)?\s+school|law\s+school|business\s+school|grad(?:uate)?\s+school|school\s+of\s+engineering|higher\s+studies|higher\s+education)\b/i;
  const NON_COLLEGE_SCHOOL_TUITION_RE = /\b(?:school(?:ing)?|pre-?\s*school|play\s*school|kindergarten|nursery|lkg|ukg|tuitions?|admission\s+to\s+school)\b/i;
  const ADULT_SHORT_COURSE_RE = /\b(?:short\s+course|crash\s+course|refresher\s+course|certificate\s+course|certification(?:\s+course)?|bootcamp|boot\s*camp|workshop|adult\s+(?:[\w-]+\s+){0,2}course)\b/i;
  const NEVER_COLLEGE_NAME_RE = /\b(?:reunion|gifts?|weddings?|hoodies?)\b/i;
  const DEGREE_RE = /\bdegree\b/i;
  const DEGREE_360_RE = /\b360[\s-]+degrees?\b/i;
  const UNTYPED_BARE_EDU_RE = /\b(?:engineering|medical)\b/i;
  const UNTYPED_EDU_CONTEXT_RE = /\b(?:college|universit(?:y|ies)|studies|study|course|program(?:me)?|seat|school\s+of|mbbs|higher\s+education|higher\s+studies|admission)\b/i;

  function isCollegeGoal(goal) {
    if (!goal) return false;
    const rawOverride = goal.countsAsCollege;
    const override = typeof rawOverride === "boolean"
      ? (rawOverride ? "yes" : "no")
      : String(rawOverride || "").trim().toLowerCase();
    if (override === "yes") return true;
    if (override === "no") return false;
    const type = String(goal.type || "").trim().toLowerCase();
    const name = String(goal.name || "").trim();
    if (NEVER_COLLEGE_NAME_RE.test(name) || ADULT_SHORT_COURSE_RE.test(name)) return false;
    if (type === "education") {
      if (EXPLICIT_COLLEGE_RE.test(name)) return true;
      return !NON_COLLEGE_SCHOOL_TUITION_RE.test(name);
    }
    if (type === "" || type === "other") {
      if (EXPLICIT_COLLEGE_RE.test(name)) return true;
      if (DEGREE_RE.test(name) && !DEGREE_360_RE.test(name)) return true;
      return UNTYPED_BARE_EDU_RE.test(name) && UNTYPED_EDU_CONTEXT_RE.test(name);
    }
    return false;
  }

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
    const schoolRows = inSchool ? expenses.filter(isSchoolFee) : [];
    const schoolCategories = [...new Set(schoolRows.map(r => [r.group, r.category].filter(Boolean).join(" → ")).filter(Boolean))];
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
    const keptGoldRows = (Array.isArray(doc.gold) ? doc.gold : []).filter(row => !left.has(String((row && row.person) || "")));
    const goldStats = fm.computeGoldTotals(keptGoldRows);
    const physicalGold = goldStats.cur;
    if (settings.includeGold) financialAssets += physicalGold;

    /* An education goal and the college pot are the same money. When a college goal
       exists (and open goals are included), Goals beats the planner Education pot;
       it is never counted in both. Match directly per goal (never by id alone) so
       un-id'd goals cannot collide. */
    const rawGoals = (Array.isArray(doc.goals) ? doc.goals : []).filter(goal => goal && !goal.fulfilled);
    const taggedGoals = rawGoals.map(goal => ({
      id: String(goal.id || ""),
      name: String(goal.name || "Goal"),
      amount: goalReserve(goal),
      loanAmount: clamp0(goal.loanAmount),
      treatment: clamp0(goal.loanAmount) ? "planned cash share" : "full current target",
      _isCollege: isCollegeGoal(goal),
    })).filter(item => item.amount > 0);
    const goalItems = taggedGoals.map(({ _isCollege, ...item }) => item);
    const collegeGoals = settings.includeGoals ? taggedGoals.filter(item => item._isCollege) : [];
    const collegeGoalsTotal = collegeGoals.reduce((sum, item) => sum + item.amount, 0);
    const otherGoals = !settings.includeGoals ? 0 : taggedGoals
      .filter(item => !item._isCollege).reduce((sum, item) => sum + item.amount, 0);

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
      /* School fee: planner figure beats the Expenses row; warn when the two differ; never count both. */
      const hasTypedSchool = Boolean(chosen && own(chosen, "schoolNowYearly"));
      const typedSchoolYearly = hasTypedSchool ? clamp0(chosen.schoolNowYearly) : null;
      const listedSchoolYearly = inSchool && schoolListed > 0 ? schoolListed * 12 : 0;
      let schoolSource;
      if (inSchool && schoolListed > 0) {
        if (hasTypedSchool) {
          a.schoolNowYearly = typedSchoolYearly;
          schoolSource = {
            source: "planner",
            value: typedSchoolYearly,
            typedValue: typedSchoolYearly,
            expensesMonthly: schoolListed,
            expensesYearly: listedSchoolYearly,
            categories: schoolCategories,
            differs: Math.abs(typedSchoolYearly - listedSchoolYearly) > 1,
          };
        } else {
          a.schoolNowYearly = listedSchoolYearly;
          schoolSource = {
            source: "expenses",
            value: listedSchoolYearly,
            typedValue: null,
            expensesMonthly: schoolListed,
            expensesYearly: listedSchoolYearly,
            categories: schoolCategories,
            differs: false,
          };
        }
      } else {
        a.schoolNowYearly = hasTypedSchool ? typedSchoolYearly : 0;
        schoolSource = {
          source: hasTypedSchool ? "planner" : "none",
          value: a.schoolNowYearly,
          typedValue: typedSchoolYearly,
          expensesMonthly: 0,
          expensesYearly: 0,
          categories: [],
          differs: false,
        };
      }
      /* College: an open matching entry in Goals beats the planner Education pot; never count both. */
      const plannerCollege = clamp0(chosen && chosen.collegeCost);
      const useCollegeGoals = settings.includeGoals && collegeGoals.length > 0;
      a.collegeCost = useCollegeGoals ? collegeGoalsTotal : plannerCollege;
      const collegeSource = useCollegeGoals
        ? {
            source: "goals",
            value: collegeGoalsTotal,
            plannerValue: plannerCollege,
            plannerIgnored: plannerCollege > 0,
            hasLoan: collegeGoals.some(item => item.loanAmount > 0),
            goals: collegeGoals.map(item => ({
              id: item.id,
              name: item.name,
              amount: item.amount,
              loanAmount: item.loanAmount,
              treatment: item.treatment,
            })),
          }
        : {
            source: plannerCollege > 0 ? "planner" : "none",
            value: plannerCollege,
            plannerValue: plannerCollege,
            plannerIgnored: false,
            hasLoan: false,
            goals: [],
          };
      /* EPF and NPS: a Portfolio row beats a figure typed in the planner; use the typed
         figure only when there is no row; never count both. */
      const epfRow = /\be?pf\b|\bvpf\b|provident/i, npsRow = /\bnps\b/i;
      const eligibleRows = (Array.isArray(doc.portfolio) ? doc.portfolio : [])
        .filter(row => row && !isLiquidity(row) && (settings.includeRealEstate || !isRealEstate(row)) && clamp0(row.currentValue) > 0);
      const sumRows = rows => rows.reduce((sum, row) => sum + clamp0(row.currentValue), 0);
      const kept = row => !left.has(holder(row));
      const other = row => !epfRow.test(String(row.category || "")) && !npsRow.test(String(row.category || ""));
      const goldBy = test => !settings.includeGold ? 0 : (Array.isArray(doc.gold) ? doc.gold : [])
        .filter(row => row && test(String(row.person || "")))
        .reduce((sum, row) => sum + clamp0(row.grams) * clamp0(row.perGramValue), 0);
      const allOther = sumRows(eligibleRows.filter(other)) + goldBy(() => true);
      /* Nothing to take a share by: the figure stays while anyone is still counted. */
      const keptShare = allOther > 0
        ? (sumRows(eligibleRows.filter(row => other(row) && kept(row))) + goldBy(name => !left.has(name))) / allOther
        : (owners.some(name => !left.has(name)) ? 1 : 0);
      const resolveLocked = (typed, pattern) => {
        const typedValue = clamp0(typed);
        const matches = eligibleRows.filter(row => pattern.test(String(row.category || "")));
        if (matches.length > 0) {
          const keptMatches = matches.filter(kept);
          const excludedMatches = matches.filter(r => !kept(r));
          const allRows = [...new Set(matches.map(r => String(r.category || "")).filter(Boolean))];
          const excludedOwners = [...new Set(excludedMatches.map(holder))];
          if (keptMatches.length === 0) {
            return {
              source: "excluded",
              value: 0,
              typedValue,
              portfolioValue: 0,
              typedIgnored: typedValue > 0,
              rows: [],
              allRows,
              excludedOwners,
            };
          }
          const used = sumRows(keptMatches);
          return {
            source: "portfolio",
            value: used,
            typedValue,
            portfolioValue: used,
            typedIgnored: typedValue > 0,
            rows: [...new Set(keptMatches.map(r => String(r.category || "")).filter(Boolean))],
            allRows,
            excludedOwners,
          };
        }
        const used = left.size ? typedValue * keptShare : typedValue;
        return {
          source: typedValue > 0 ? "typed" : "none",
          value: used,
          typedValue,
          portfolioValue: 0,
          typedIgnored: false,
          rows: [],
          allRows: [],
        };
      };
      const epfSource = resolveLocked(a.epf, epfRow);
      const npsSource = resolveLocked(a.nps, npsRow);
      a.epf = epfSource.value;
      a.nps = npsSource.value;
      a.otherGoals = chosen && "otherGoals" in chosen ? chosen.otherGoals : otherGoals;
      if (ages.length) a.age = Math.round(Math.max(...ages) * 100) / 100;
      const locked = Math.min(financialAssets, clamp0(a.epf) + clamp0(a.nps));
      const share = Math.min(1, clamp0(a.npsShare));
      return {
        values: { ...Plan.DEFAULTS, ...a, startMonth: asOf.slice(0, 7), loans, takeHome, nowMonthly: spending, otherMonthly: 0,
          investments: financialAssets - locked, cash: Math.max(0, ownCash - clamp0(a.protectedLiabilities)),
          investMonthly: cashInvestment, epfMonthly: payrollInvestment * (1 - share), npsMonthly: payrollInvestment * share },
        sources: { epf: epfSource, nps: npsSource, school: schoolSource, college: collegeSource },
      };
    };
    const inputs = assumed(settings.plan).values;
    const budget = Object.values(settings.retireSplit).reduce((sum, value) => sum + value, 0);
    const effectiveBuilt = assumed({ ...settings.plan, ...settings.edits, ...(Object.keys(settings.retireSplit).length ? { retireMonthly: budget, stayMonthly: budget } : {}) });
    const effective = effectiveBuilt.values;
    const sources = effectiveBuilt.sources;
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
      asOf, inputs, effective, sources, loans, goalItems, missing, settings,
      owners: owners.map(name => ({ name, counted: !left.has(name), value: heldBy(name) }))
        .filter(owner => owner.value > 0 || !owner.counted || allPersons.some(person => person && person.name === owner.name)),
      spendGroups,
      toggles: [
        { key: "includeGold", label: "Include physical gold", value: settings.includeGold },
        { key: "includeRealEstate", label: "Include real estate", value: settings.includeRealEstate },
        { key: "includeGoals", label: "Include open app goals", value: settings.includeGoals },
      ],
      mapping: { takeHome, householdExpense, outsideHelp, cashInvestment, payrollInvestment, financialAssets, ownCash, physicalGold, unpricedGoldCount: goldStats.unpricedCount, excludedRealEstate, otherGoals },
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
    ageAt, isRealEstate, isLiquidity, isCollegeGoal, goalReserve, buildFirePlan, computeFirePlan,
  };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.FireModel = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
