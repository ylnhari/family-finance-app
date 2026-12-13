/* Family Finance — pure FIRE projection model and app-data adapter.
   The simulation is ported from a standalone planner. The only
   formula extension is the explicit extraReserves target bucket used for open
   app goals; it is named, visible in the UI, and covered by tests. */
(function (root) {
  "use strict";

  const fm = (typeof module !== "undefined" && module.exports && typeof require === "function")
    ? require("./finance-math.js")
    : { num, loanState, incomeTotalsForYear, expenseTotal, externalHelpTotal };

  const MAX_MONTHS = 720;
  const DEFAULT_TOGGLES = Object.freeze({ includeGold: true, includeRealEstate: false });
  const DEFAULT_ASSUMPTIONS = Object.freeze({
    currentAge: 35,
    restrictedAssets: 0,
    protectedLiabilities: 0,
    withdrawalRate: 0.04,
    homeCost: 0,
    schoolCost: 0,
    collegeCost: 0,
    schoolYears: 15,
    medicalReserve: 0,
    emergencyMonths: 6,
    salaryGrowth: 0.05,
    investmentReturn: 0.07,
    cashReturn: 0.03,
    inflation: 0.05,
    goalInflation: 0.05,
    accessAge: 60,
    bufferFirst: true,
  });

  const FIELD_META = Object.freeze([
    { group: "App cash flow", key: "takeHome", label: "Monthly in-hand income", unit: "₹ / month", route: "income" },
    { group: "App cash flow", key: "householdExpense", label: "Monthly living expenses", unit: "₹ / month", route: "expenses" },
    { group: "App cash flow", key: "goldSchemes", label: "Separate gold commitments", unit: "₹ / month", route: "investments" },
    { group: "App cash flow", key: "cashInvestment", label: "In-hand monthly investing", unit: "₹ / month", route: "investments" },
    { group: "App cash flow", key: "payrollInvestment", label: "Payroll monthly investing", unit: "₹ / month", route: "investments" },
    { group: "App balances", key: "financialAssets", label: "Included financial assets", unit: "₹", route: "portfolio" },
    { group: "App balances", key: "ownCash", label: "Liquidity assets", unit: "₹", route: "portfolio" },
    { group: "App balances", key: "extraReserves", label: "Open-goal reserves", unit: "₹", route: "goals" },
    { group: "Assumptions", key: "currentAge", label: "Current age", unit: "years", step: "0.1" },
    { group: "Assumptions", key: "retirementMonthly", label: "Retirement monthly spending", unit: "₹ / month" },
    { group: "Assumptions", key: "withdrawalRate", label: "Withdrawal rate", unit: "%", scale: 100, step: "0.01" },
    { group: "Assumptions", key: "salaryGrowth", label: "Salary / contribution growth", unit: "% / year", scale: 100, step: "0.01" },
    { group: "Assumptions", key: "investmentReturn", label: "Investment return", unit: "% / year", scale: 100, step: "0.01" },
    { group: "Assumptions", key: "cashReturn", label: "Cash return", unit: "% / year", scale: 100, step: "0.01" },
    { group: "Assumptions", key: "inflation", label: "Living-cost inflation", unit: "% / year", scale: 100, step: "0.01" },
    { group: "Assumptions", key: "goalInflation", label: "Goal / reserve inflation", unit: "% / year", scale: 100, step: "0.01" },
    { group: "Assumptions", key: "restrictedAssets", label: "Restricted part of financial assets", unit: "₹" },
    { group: "Assumptions", key: "protectedLiabilities", label: "Cash that is not yours to spend", unit: "₹" },
    { group: "Assumptions", key: "workingEmergency", label: "Working emergency-fund target", unit: "₹" },
    { group: "Assumptions", key: "emergencyMonths", label: "Retirement emergency reserve", unit: "months", step: "1" },
    { group: "Assumptions", key: "medicalReserve", label: "Medical reserve", unit: "₹" },
    { group: "Assumptions", key: "homeCost", label: "Additional home reserve", unit: "₹" },
    { group: "Assumptions", key: "schoolCost", label: "School reserve", unit: "₹" },
    { group: "Assumptions", key: "collegeCost", label: "College reserve", unit: "₹" },
    { group: "Assumptions", key: "schoolYears", label: "Years until education reserve is used", unit: "years", step: "1" },
    { group: "Assumptions", key: "accessAge", label: "Restricted-asset access age", unit: "years", step: "1" },
  ]);
  const FIELD_KEYS = new Set(FIELD_META.map(field => field.key));
  const finite = value => typeof value === "number" && Number.isFinite(value);
  const own = (obj, key) => Object.prototype.hasOwnProperty.call(obj || {}, key);
  const clamp0 = value => Math.max(0, fm.num(value));

  function normalizeFireSettings(saved) {
    const src = saved && typeof saved === "object" ? saved : {};
    const overrides = {};
    for (const key of FIELD_KEYS) {
      if (own(src.overrides, key) && finite(src.overrides[key])) overrides[key] = src.overrides[key];
    }
    if (own(src.overrides, "bufferFirst") && typeof src.overrides.bufferFirst === "boolean") {
      overrides.bufferFirst = src.overrides.bufferFirst;
    }
    const loanOverrides = {};
    if (src.loanOverrides && typeof src.loanOverrides === "object") {
      for (const [id, values] of Object.entries(src.loanOverrides)) {
        if (!id || !values || typeof values !== "object") continue;
        const clean = {};
        for (const key of ["balance", "rate", "emi"]) {
          if (own(values, key) && finite(values[key]) && values[key] >= 0) clean[key] = values[key];
        }
        if (Object.keys(clean).length) loanOverrides[String(id)] = clean;
      }
    }
    return {
      includeGold: typeof src.includeGold === "boolean" ? src.includeGold : DEFAULT_TOGGLES.includeGold,
      includeRealEstate: typeof src.includeRealEstate === "boolean" ? src.includeRealEstate : DEFAULT_TOGGLES.includeRealEstate,
      overrides,
      loanOverrides,
    };
  }

  function validate(plan) {
    const errors = [];
    if (!plan || plan.schemaVersion !== 1) return ["Unsupported plan schema. Expected version 1."];
    if (typeof plan.id !== "string" || !plan.id.trim()) errors.push("Missing plan identity.");
    if (typeof plan.asOf !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(plan.asOf) || Number.isNaN(Date.parse(plan.asOf))) errors.push("Invalid snapshot date.");
    if (typeof plan.isDemo !== "boolean") errors.push("Plan must explicitly declare whether it is a demo.");
    if (!plan.inputs || typeof plan.inputs !== "object") return ["Missing planning inputs."];
    const p = plan.inputs;
    const required = ["currentAge", "takeHome", "householdExpense", "goldSchemes", "cashInvestment", "payrollInvestment", "financialAssets", "restrictedAssets", "ownCash", "protectedLiabilities", "retirementMonthly", "withdrawalRate", "homeCost", "schoolCost", "collegeCost", "schoolYears", "medicalReserve", "extraReserves", "emergencyMonths", "workingEmergency", "salaryGrowth", "investmentReturn", "cashReturn", "inflation", "goalInflation", "accessAge"];
    for (const key of required) {
      if (!finite(p[key])) errors.push(key + " must be a finite number.");
      else if (!["salaryGrowth", "investmentReturn", "cashReturn", "inflation", "goalInflation"].includes(key) && p[key] < 0) errors.push(key + " cannot be negative.");
    }
    if (!(p.withdrawalRate > 0 && p.withdrawalRate <= 0.2)) errors.push("Withdrawal rate must be above 0 and at most 20%.");
    for (const key of ["salaryGrowth", "investmentReturn", "cashReturn", "inflation", "goalInflation"]) {
      if (p[key] <= -0.99 || p[key] > 0.5) errors.push(key + " must be between -99% and 50%.");
    }
    if (!(p.schoolYears >= 1 && p.schoolYears <= 40 && Number.isInteger(p.schoolYears))) errors.push("Education years must be a whole number between 1 and 40.");
    if (p.restrictedAssets > p.financialAssets) errors.push("Restricted assets cannot exceed financial assets.");
    if (p.currentAge > 100 || p.accessAge > 110) errors.push("Age is outside the supported range.");
    if (p.bufferFirst !== undefined && typeof p.bufferFirst !== "boolean") errors.push("Buffer-first must be true or false.");
    if (!Array.isArray(plan.loans)) errors.push("Loans must be an array.");
    else for (const loan of plan.loans) {
      if (!loan || typeof loan.name !== "string" || !finite(loan.balance) || !finite(loan.rate) || !finite(loan.emi) || loan.balance < 0 || loan.rate < 0 || loan.rate > 1 || loan.emi < 0) errors.push("A loan has invalid inputs.");
      else if (loan.balance > 0 && loan.emi <= loan.balance * loan.rate / 12) errors.push(loan.name + ": instalment does not cover opening interest.");
    }
    return errors;
  }

  function current(plan) {
    const p = plan.inputs;
    const debt = plan.loans.reduce((sum, loan) => sum + loan.balance, 0);
    const emi = plan.loans.reduce((sum, loan) => sum + (loan.balance > 0 ? loan.emi : 0), 0);
    const cash = Math.max(0, p.ownCash - p.protectedLiabilities);
    const core = p.retirementMonthly * 12 / p.withdrawalRate;
    const target = core + p.homeCost + p.schoolCost + p.collegeCost + p.medicalReserve + p.extraReserves + p.retirementMonthly * p.emergencyMonths;
    return {
      debt, emi, cash, core, target,
      net: p.financialAssets + p.ownCash - p.protectedLiabilities - debt,
      extra: p.takeHome - p.householdExpense - p.goldSchemes - p.cashInvestment - emi,
      currentInvestment: p.payrollInvestment + p.cashInvestment,
      afterLoanInvestment: p.payrollInvestment + p.takeHome - p.householdExpense - p.goldSchemes,
      bufferGap: Math.max(0, p.workingEmergency - cash),
      fundingGap: target - (p.financialAssets + cash - debt),
    };
  }

  function targetAt(p, month) {
    const years = month / 12;
    const remaining = Math.max(0, p.schoolYears - Math.floor(month / 12));
    const education = month < p.schoolYears * 12
      ? (p.collegeCost + remaining * p.schoolCost / p.schoolYears) * Math.pow(1 + p.goalInflation, years)
      : 0;
    const general = Math.pow(1 + p.inflation, years);
    const special = Math.pow(1 + p.goalInflation, years);
    const buckets = {
      living: p.retirementMonthly * 12 / p.withdrawalRate * general,
      home: p.homeCost * general,
      medical: p.medicalReserve * special,
      emergency: p.retirementMonthly * p.emergencyMonths * general,
      education,
      extra: p.extraReserves * special,
    };
    return { buckets, total: Object.values(buckets).reduce((a, b) => a + b, 0) };
  }

  function simulate(plan, overrides) {
    const p = { ...plan.inputs, ...(overrides || {}) };
    const errors = validate({ ...plan, inputs: p });
    if (errors.length) return { status: "invalid", errors, history: [] };
    const c = current({ ...plan, inputs: p });
    let portfolio = p.financialAssets;
    let restricted = p.restrictedAssets;
    let cash = c.cash;
    const debt = plan.loans.map(loan => ({ ...loan }));
    const monthlyReturn = Math.pow(1 + p.investmentReturn, 1 / 12) - 1;
    const monthlyCashReturn = Math.pow(1 + p.cashReturn, 1 / 12) - 1;
    let payoffMonth = c.debt <= 0.01 ? 0 : null;
    let bufferMonth = p.bufferFirst === false || c.cash >= p.workingEmergency ? 0 : null;
    let totalInterest = 0;
    let educationPaid = 0;
    const history = [];
    let result = { status: "not-reached", errors: [] };
    for (let month = 1; month <= MAX_MONTHS; month++) {
      const year = Math.floor((month - 1) / 12);
      const elapsedYears = month / 12;
      const growth = Math.pow(1 + p.salaryGrowth, year);
      const income = p.takeHome * growth;
      const spending = p.householdExpense * Math.pow(1 + p.inflation, year);
      let pool = income - spending - p.goldSchemes - p.cashInvestment;
      if (pool < -0.01) { result = { status: "cash-deficit", deficitMonth: month, deficit: -pool }; break; }
      pool = Math.max(0, pool);
      portfolio *= 1 + monthlyReturn;
      restricted *= 1 + monthlyReturn;
      cash *= 1 + monthlyCashReturn;
      let debtPayment = 0;
      let bufferContribution = 0;
      for (const loan of debt) {
        const interest = loan.balance * loan.rate / 12;
        loan.balance += interest;
        totalInterest += interest;
      }
      const minimum = debt.reduce((sum, loan) => sum + Math.min(loan.balance, loan.emi), 0);
      if (pool + 0.01 < minimum) { result = { status: "cash-deficit", deficitMonth: month, deficit: minimum - pool }; break; }
      for (const loan of debt) {
        const payment = Math.min(loan.balance, loan.emi, pool);
        loan.balance -= payment;
        pool -= payment;
        debtPayment += payment;
      }
      if (p.bufferFirst !== false) {
        const need = p.workingEmergency * Math.pow(1 + p.inflation, elapsedYears);
        bufferContribution = Math.min(pool, Math.max(0, need - cash));
        cash += bufferContribution;
        pool -= bufferContribution;
        if (bufferMonth === null && cash >= need - 0.01) bufferMonth = month;
      }
      const order = debt.map((loan, index) => index).sort((a, b) => debt[b].rate - debt[a].rate || debt[a].balance - debt[b].balance);
      for (const index of order) {
        const loan = debt[index];
        const payment = Math.min(loan.balance, pool);
        loan.balance -= payment;
        pool -= payment;
        debtPayment += payment;
      }
      const loanBalance = debt.reduce((sum, loan) => sum + Math.max(0, loan.balance), 0);
      if (payoffMonth === null && loanBalance < 0.01) payoffMonth = month;
      const contribution = p.payrollInvestment * growth + p.cashInvestment + pool;
      portfolio += contribution;
      restricted += p.payrollInvestment * growth;
      let educationOutflow = 0;
      if (month % 12 === 0 && month <= p.schoolYears * 12) educationOutflow += p.schoolCost / p.schoolYears * Math.pow(1 + p.goalInflation, elapsedYears);
      if (month === p.schoolYears * 12) educationOutflow += p.collegeCost * Math.pow(1 + p.goalInflation, elapsedYears);
      portfolio -= educationOutflow;
      educationPaid += educationOutflow;
      const available = portfolio - restricted;
      if (available < -0.01) { result = { status: "liquidity-deficit", deficitMonth: month, deficit: -available }; break; }
      const target = targetAt(p, month);
      const assets = portfolio + cash;
      const entry = { month, years: elapsedYears, age: p.currentAge + elapsedYears, income, spending, contribution, bufferContribution, debtPayment, debt: loanBalance, portfolio, restricted, cash, assets, target: target.total, buckets: target.buckets, educationPaid };
      if (month % 12 === 0 || month === payoffMonth || month === bufferMonth) history.push(entry);
      if (loanBalance < 0.01 && assets >= target.total) {
        if (history.at(-1)?.month !== month) history.push(entry);
        const bridgeYears = Math.max(0, p.accessAge - entry.age);
        const realReturn = (1 + p.investmentReturn) / (1 + p.inflation) - 1;
        const annual = p.retirementMonthly * 12 * Math.pow(1 + p.inflation, elapsedYears);
        const bridgeNeed = Math.abs(realReturn) < 1e-10
          ? annual * bridgeYears
          : annual * (1 - Math.pow(1 + realReturn, -bridgeYears)) / realReturn * (1 + realReturn);
        const nonLiving = target.total - target.buckets.living;
        const bridgeAssets = assets - restricted - nonLiving;
        result = { status: bridgeAssets + 0.01 >= bridgeNeed ? "funded" : "bridge-shortfall", ...entry, bridgeNeed, bridgeAssets, bridgeYears };
        break;
      }
    }
    return { ...result, history, payoffMonth, bufferMonth, totalInterest, educationPaid, current: c };
  }

  function scenarios(plan) {
    return [0.03, 0.05, 0.07, 0.10].map(salaryGrowth => ({ salaryGrowth, ...simulate(plan, { salaryGrowth }) }));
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

  function isLiquidity(row) {
    return /(?:liquidity|cash|savings?\s*(?:a\/?c|account)?)/i.test(String((row && row.subCategory) || "") + " " + String((row && row.category) || ""));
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

  function fieldValue(key, baseValue, source, detail, settings) {
    if (own(settings.overrides, key)) {
      return { key, baseValue, value: settings.overrides[key], source: "override", detail: "User override; reset to return to " + detail };
    }
    return { key, baseValue, value: baseValue, source, detail };
  }

  function buildFirePlan(db, savedSettings, options) {
    const doc = db || {};
    const settings = normalizeFireSettings(savedSettings || (doc.settings && doc.settings.fire));
    const opts = options || {};
    const asOf = /^\d{4}-\d{2}-\d{2}$/.test(opts.asOf || "") ? opts.asOf : new Date().toISOString().slice(0, 10);
    const persons = (doc.income && Array.isArray(doc.income.persons)) ? doc.income.persons : [];
    const takeHome = persons.reduce((sum, person) => sum + fm.incomeTotalsForYear(latestSalaryYear(person)).inHand, 0);
    const groupMeta = (((doc.settings || {}).predefined || {}).expenseGroupMeta) || {};
    const expenses = Array.isArray(doc.expenses) ? doc.expenses : [];
    const householdExpense = fm.expenseTotal(expenses, groupMeta);
    const outsideHelp = fm.externalHelpTotal(expenses, groupMeta);
    const monthlyInvestments = Array.isArray(doc.monthlyInvestments) ? doc.monthlyInvestments : [];
    const cashInvestment = monthlyInvestments.filter(row => (row && (row.deductedFrom || "IN HAND")) === "IN HAND").reduce((sum, row) => sum + clamp0(row && row.amount), 0);
    const payrollInvestment = monthlyInvestments.filter(row => row && (row.deductedFrom || "IN HAND") !== "IN HAND").reduce((sum, row) => sum + clamp0(row.amount), 0);

    let financialAssets = 0;
    let ownCash = 0;
    let excludedRealEstate = 0;
    let includedPortfolioRows = 0;
    for (const row of (Array.isArray(doc.portfolio) ? doc.portfolio : [])) {
      const value = clamp0(row && row.currentValue);
      if (!value) continue;
      if (isRealEstate(row) && !settings.includeRealEstate) { excludedRealEstate += value; continue; }
      includedPortfolioRows += 1;
      if (isLiquidity(row)) ownCash += value;
      else financialAssets += value;
    }
    const physicalGold = (Array.isArray(doc.gold) ? doc.gold : []).reduce((sum, row) => sum + clamp0(row && row.grams) * clamp0(row && row.perGramValue), 0);
    if (settings.includeGold) financialAssets += physicalGold;

    const openGoals = (Array.isArray(doc.goals) ? doc.goals : []).filter(goal => goal && !goal.fulfilled);
    const goalItems = openGoals.map(goal => ({
      id: String(goal.id || ""),
      name: String(goal.name || "Goal"),
      amount: goalReserve(goal),
      treatment: clamp0(goal.loanAmount) ? "planned cash share" : "full current target",
    })).filter(item => item.amount > 0);
    const extraReserves = goalItems.reduce((sum, item) => sum + item.amount, 0);

    const ages = persons.map(person => {
      const meta = ((doc.settings || {}).personMeta || {})[person && person.name] || {};
      return ageAt(meta.dob, asOf);
    }).filter(finite);
    const derivedAge = ages.length ? Math.max(...ages) : DEFAULT_ASSUMPTIONS.currentAge;
    const ageSource = ages.length ? "app" : "assumption";
    const ageDetail = ages.length ? "Oldest recorded income-earner date of birth" : "Default planning age; no income-earner date of birth is recorded";

    const base = {
      currentAge: derivedAge,
      takeHome,
      householdExpense,
      goldSchemes: 0,
      cashInvestment,
      payrollInvestment,
      financialAssets,
      restrictedAssets: DEFAULT_ASSUMPTIONS.restrictedAssets,
      ownCash,
      protectedLiabilities: DEFAULT_ASSUMPTIONS.protectedLiabilities,
      retirementMonthly: householdExpense,
      withdrawalRate: DEFAULT_ASSUMPTIONS.withdrawalRate,
      homeCost: DEFAULT_ASSUMPTIONS.homeCost,
      schoolCost: DEFAULT_ASSUMPTIONS.schoolCost,
      collegeCost: DEFAULT_ASSUMPTIONS.collegeCost,
      schoolYears: DEFAULT_ASSUMPTIONS.schoolYears,
      medicalReserve: DEFAULT_ASSUMPTIONS.medicalReserve,
      extraReserves,
      emergencyMonths: DEFAULT_ASSUMPTIONS.emergencyMonths,
      workingEmergency: householdExpense * DEFAULT_ASSUMPTIONS.emergencyMonths,
      salaryGrowth: DEFAULT_ASSUMPTIONS.salaryGrowth,
      investmentReturn: DEFAULT_ASSUMPTIONS.investmentReturn,
      cashReturn: DEFAULT_ASSUMPTIONS.cashReturn,
      inflation: DEFAULT_ASSUMPTIONS.inflation,
      goalInflation: DEFAULT_ASSUMPTIONS.goalInflation,
      accessAge: DEFAULT_ASSUMPTIONS.accessAge,
      bufferFirst: DEFAULT_ASSUMPTIONS.bufferFirst,
    };
    const sourceFor = {
      currentAge: [ageSource, ageDetail],
      takeHome: ["app", "Latest salary year for each recorded income earner"],
      householdExpense: ["app", "Recurring expenses only; external help, EMIs and investments excluded"],
      goldSchemes: ["app", "Zero: every monthly investment, including gold schemes, is already counted below"],
      cashInvestment: ["app", "Monthly investments deducted from in-hand income"],
      payrollInvestment: ["app", "Monthly investments deducted from gross pay or CTC"],
      financialAssets: ["app", "Current portfolio value" + (settings.includeGold ? " plus physical gold" : "") + (settings.includeRealEstate ? " including real estate" : " excluding real estate")],
      ownCash: ["app", "Portfolio rows classified as liquidity or savings"],
      extraReserves: ["app", "Unfulfilled goals; loan-backed goals use their planned cash share"],
      retirementMonthly: householdExpense > 0 ? ["app", "Starts at current recurring living expenses"] : ["assumption", "No recurring expenses are recorded"],
      workingEmergency: ["assumption", DEFAULT_ASSUMPTIONS.emergencyMonths + " months of current living expenses"],
    };
    for (const key of Object.keys(DEFAULT_ASSUMPTIONS)) {
      if (!sourceFor[key]) sourceFor[key] = ["assumption", "Planning default; review before relying on the projection"];
    }
    const fields = FIELD_META.map(meta => {
      const source = sourceFor[meta.key] || ["app", "App data"];
      return { ...meta, ...fieldValue(meta.key, base[meta.key], source[0], source[1], settings) };
    });
    const inputs = { ...base };
    for (const [key, value] of Object.entries(settings.overrides)) inputs[key] = value;

    const loans = [];
    const loanFields = [];
    for (const loan of (Array.isArray(doc.loans) ? doc.loans : [])) {
      if (!loan || loan.status === "closed") continue;
      const state = fm.loanState(loan);
      const id = String(loan.id || "loan-" + loans.length);
      const baseLoan = { balance: clamp0(state.balance), rate: clamp0(loan.annualRate), emi: clamp0(state.emi) };
      if (baseLoan.balance <= 0.01) continue;
      const override = settings.loanOverrides[id] || {};
      const mapped = {
        id,
        name: String(loan.name || "Loan"),
        balance: own(override, "balance") ? override.balance : baseLoan.balance,
        rate: own(override, "rate") ? override.rate : baseLoan.rate,
        emi: own(override, "emi") ? override.emi : baseLoan.emi,
      };
      loans.push(mapped);
      loanFields.push({ id, name: mapped.name, base: baseLoan, values: mapped, overridden: { balance: own(override, "balance"), rate: own(override, "rate"), emi: own(override, "emi") } });
    }

    const plan = { schemaVersion: 1, id: "family-finance-fire", asOf, isDemo: false, inputs, loans };
    const missing = [];
    if (!(takeHome > 0) && !own(settings.overrides, "takeHome")) missing.push({ key: "income", label: "In-hand income", route: "income", required: true });
    if (!(householdExpense > 0) && !own(settings.overrides, "householdExpense")) missing.push({ key: "expenses", label: "Recurring expenses", route: "expenses", required: true });
    if (!(financialAssets + ownCash > 0) && !own(settings.overrides, "financialAssets") && !own(settings.overrides, "ownCash")) missing.push({ key: "assets", label: "Portfolio or gold", route: "portfolio", required: false });
    if (!(cashInvestment + payrollInvestment > 0) && !own(settings.overrides, "cashInvestment") && !own(settings.overrides, "payrollInvestment")) missing.push({ key: "investing", label: "Monthly investments", route: "investments", required: false });
    return {
      plan, fields, loanFields, goalItems, missing, settings,
      toggles: [
        { key: "includeGold", label: "Include physical gold", value: settings.includeGold, source: settings.includeGold === DEFAULT_TOGGLES.includeGold ? "default" : "override" },
        { key: "includeRealEstate", label: "Include real estate", value: settings.includeRealEstate, source: settings.includeRealEstate === DEFAULT_TOGGLES.includeRealEstate ? "default" : "override" },
      ],
      mapping: { takeHome, householdExpense, outsideHelp, cashInvestment, payrollInvestment, financialAssets, ownCash, physicalGold, excludedRealEstate, includedPortfolioRows, extraReserves },
    };
  }

  function computeFirePlan(db, savedSettings, options) {
    const built = buildFirePlan(db, savedSettings, options);
    const requiredMissing = built.missing.filter(item => item.required);
    if (requiredMissing.length) {
      return { ...built, ready: false, result: null, current: null, summary: { status: "incomplete", yearsToFi: null, targetCorpus: null }, errors: [] };
    }
    const errors = validate(built.plan);
    if (errors.length) {
      return { ...built, ready: false, result: { status: "invalid", errors, history: [] }, current: null, summary: { status: "invalid", yearsToFi: null, targetCorpus: null }, errors };
    }
    const result = simulate(built.plan);
    const currentState = current(built.plan);
    const yearsToFi = result.status === "funded" && finite(result.years) ? result.years : null;
    return {
      ...built,
      ready: true,
      result,
      current: currentState,
      errors: result.errors || [],
      summary: { status: result.status, yearsToFi, targetCorpus: currentState.target },
    };
  }

  const api = {
    MAX_MONTHS, DEFAULT_TOGGLES, DEFAULT_ASSUMPTIONS, FIELD_META,
    normalizeFireSettings, validate, current, targetAt, simulate, scenarios,
    ageAt, isRealEstate, isLiquidity, goalReserve, buildFirePlan, computeFirePlan,
  };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.FireModel = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
