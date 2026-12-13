/* Phased FIRE plan: working years in one city, retirement in another.
   Pure and deterministic: the Monte Carlo uses a fixed seed, so the same inputs
   always give the same answer. No DOM, no storage, no network. */
(function (root) {
  'use strict';

  const PATHS = 1000;
  const MAX_YEARS = 80;

  /* Fictional household. Every personal value is supplied by the caller. */
  const DEFAULTS = Object.freeze({
    startMonth: '2026-01', age: 30, planAge: 95, successPct: 90,
    cityNow: 'Work city', cityRetire: 'Home town',
    takeHome: 250000, salaryGrowth: 0.07, nowMonthly: 90000, otherMonthly: 10000,
    retireMonthly: 70000, stayMonthly: 85000,
    cash: 300000, investments: 1500000, epf: 800000, nps: 200000,
    investMonthly: 10000, epfMonthly: 24000, npsMonthly: 6000,
    loans: [{ name: 'Home loan', balance: 1000000, rate: 0.09, emi: 22000 }],
    childAge: 3, schoolStartAge: 3, schoolNowYearly: 120000, schoolRetireYearly: 80000, collegeCost: 2000000, collegeAge: 18,
    floaterYearly: 30000, parentsYearly: 100000, parentAge1: 62, parentAge2: 58, parentsUntil: 90, healthBuffer: 1000000,
    emergencyMonths: 12, houseCost: 4000000, otherGoals: 0,
    inflCpi: 0.06, inflRetireCity: 0.06, inflMedical: 0.09, inflEducation: 0.10,
    retEquity: 0.11, retDebt: 0.065, retGold: 0.075, retEpf: 0.08, retNps: 0.095,
    volEquity: 0.17, volDebt: 0.04, volGold: 0.15,
    workEquity: 0.75, workDebt: 0.20, retireEquity: 0.50, retireDebt: 0.40,
    partTimeMonthly: 40000, partTimeUntil: 60, passiveMonthly: 20000,
    usePartTime: false, usePassive: false, stayPut: false,
    /* -1 = every spare rupee is invested and clears loans early. 0 or more = only
       this much a month goes in, stepping up yearly, and loans run to schedule. */
    planInvest: -1, investStepUp: 0.05, targetAge: 45,
  });

  const pc = (key, label, min, max, step, group, guess) => ({ key, label, min, max, step, group, unit: 'pct', guess: !!guess });
  const rs = (key, label, min, max, step, group, guess) => ({ key, label, min, max, step, group, unit: 'money', guess: !!guess });
  const nu = (key, label, min, max, step, group, guess, unit) => ({ key, label, min, max, step, group, unit: unit || 'years', guess: !!guess });

  /* Labels may contain {now} and {retire}; replace them with the city names. */
  const CONTROLS = Object.freeze([
    pc('inflCpi', 'Cost of living (CPI)', 0.02, 0.12, 0.0025, 'inflation'),
    pc('inflRetireCity', '{retire} cost inflation', 0.02, 0.12, 0.0025, 'inflation'),
    pc('inflMedical', 'Medical inflation', 0.04, 0.16, 0.0025, 'inflation'),
    pc('inflEducation', 'Education inflation', 0.04, 0.16, 0.0025, 'inflation'),
    rs('retireMonthly', '{retire} living per month, today', 30000, 300000, 1000, 'guesses', true),
    nu('childAge', 'Child age now', 0, 17, 0.5, 'guesses', true),
    rs('collegeCost', 'College cost, today', 0, 10000000, 100000, 'guesses', true),
    nu('parentAge1', 'Parent age 1', 40, 89, 1, 'guesses', true),
    nu('parentAge2', 'Parent age 2', 40, 89, 1, 'guesses', true),
    rs('stayMonthly', 'Living per month if you stay in {now}', 30000, 400000, 1000, 'guesses', true),
    pc('salaryGrowth', 'Salary growth', 0, 0.15, 0.0025, 'money'),
    rs('takeHome', 'Take-home per month', 0, 1500000, 5000, 'money'),
    rs('nowMonthly', '{now} living per month', 0, 600000, 1000, 'money'),
    rs('houseCost', 'House build on the plot, today', 0, 30000000, 100000, 'money'),
    nu('emergencyMonths', 'Emergency pot', 0, 36, 1, 'money', false, 'months'),
    rs('floaterYearly', 'Family health cover per year', 0, 500000, 5000, 'money'),
    rs('parentsYearly', 'Parents health cover per year', 0, 1000000, 5000, 'money'),
    rs('healthBuffer', 'Health buffer', 0, 10000000, 100000, 'money'),
    rs('partTimeMonthly', 'Part-time income per month', 0, 300000, 5000, 'work'),
    rs('passiveMonthly', 'Passive income per month', 0, 300000, 5000, 'work'),
    pc('retEquity', 'Equity return', 0.05, 0.16, 0.0025, 'returns', true),
    pc('retDebt', 'Debt return', 0.03, 0.10, 0.0025, 'returns', true),
    pc('retGold', 'Gold return', 0.02, 0.14, 0.0025, 'returns', true),
    pc('retEpf', 'EPF return', 0.05, 0.10, 0.0025, 'returns', true),
    pc('retNps', 'NPS return', 0.05, 0.14, 0.0025, 'returns', true),
    nu('successPct', 'Monte Carlo success wanted', 50, 99, 1, 'returns', false, 'percent'),
  ]);

  const finite = x => typeof x === 'number' && Number.isFinite(x);

  function normalize(input) {
    const src = input && typeof input === 'object' ? input : {};
    const out = {};
    for (const [key, fallback] of Object.entries(DEFAULTS)) {
      const value = src[key];
      if (typeof fallback === 'number') out[key] = finite(value) ? value : fallback;
      else if (typeof fallback === 'boolean') out[key] = typeof value === 'boolean' ? value : fallback;
      else if (typeof fallback === 'string') out[key] = typeof value === 'string' && value ? value : fallback;
    }
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(out.startMonth)) out.startMonth = DEFAULTS.startMonth;
    const loans = Array.isArray(src.loans) ? src.loans : DEFAULTS.loans;
    out.loans = loans.filter(l => l && finite(l.balance) && finite(l.rate) && finite(l.emi) && l.balance > 0)
      .map(l => ({ name: String(l.name || 'Loan'), balance: l.balance, rate: Math.max(0, l.rate), emi: Math.max(0, l.emi) }));
    /* A money figure is whatever you say it is; only rates and ages are held to a range. */
    for (const c of CONTROLS) {
      const money = c.unit === 'money';
      out[c.key] = Math.min(Math.max(out[c.key], money ? 0 : c.min), money ? 1e10 : Math.max(c.max, c.min));
    }
    out.age = Math.min(Math.max(out.age, 18), 80);
    out.planAge = Math.min(Math.max(out.planAge, out.age + 5), 105);
    out.planInvest = out.planInvest < 0 ? -1 : Math.min(out.planInvest, 1e8);
    out.investStepUp = Math.min(Math.max(out.investStepUp, 0), 0.25);
    out.targetAge = Math.min(Math.max(out.targetAge, 25), 75);
    return out;
  }

  /* mulberry32 + Box-Muller, fixed seed: identical draws on every run. */
  let normals = null;
  function draws() {
    if (normals) return normals;
    let s = 20261213;
    const rand = () => {
      s = (s + 0x6D2B79F5) | 0;
      let t = Math.imul(s ^ (s >>> 15), 1 | s);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    normals = new Float64Array(PATHS * MAX_YEARS * 3);
    for (let i = 0; i < normals.length; i++) normals[i] = Math.sqrt(-2 * Math.log(1 - rand())) * Math.cos(2 * Math.PI * rand());
    return normals;
  }

  const mixReturn = (p, equity, debt) => equity * p.retEquity + debt * p.retDebt + Math.max(0, 1 - equity - debt) * p.retGold;

  /* One retirement-mix annual return per path and year. */
  function returnPaths(p) {
    const z = draws();
    const assets = [[p.retireEquity, p.retEquity, p.volEquity], [p.retireDebt, p.retDebt, p.volDebt],
      [Math.max(0, 1 - p.retireEquity - p.retireDebt), p.retGold, p.volGold]];
    const lognormal = assets.map(([w, mean, vol]) => {
      const sigma = Math.sqrt(Math.log(1 + (vol * vol) / ((1 + mean) * (1 + mean))));
      return [w, Math.log(1 + mean) - sigma * sigma / 2, sigma];
    });
    const out = new Float64Array(PATHS * MAX_YEARS);
    for (let i = 0; i < out.length; i++) {
      let r = 0;
      for (let a = 0; a < 3; a++) r += lognormal[a][0] * (Math.exp(lognormal[a][1] + lognormal[a][2] * z[i * 3 + a]) - 1);
      out[i] = r;
    }
    return out;
  }

  /* Living spend the portfolio must cover in retirement year k, when retiring t years from now. */
  function livingSpend(p, t, k) {
    const age = p.age + t + k;
    const monthly = p.stayPut ? p.stayMonthly : p.retireMonthly;
    const rate = p.stayPut ? p.inflCpi : p.inflRetireCity;
    let spend = monthly * 12 * Math.pow(1 + rate, t + k);
    let income = 0;
    if (p.usePassive) income += p.passiveMonthly * 12;
    if (p.usePartTime && age < p.partTimeUntil) income += p.partTimeMonthly * 12;
    return Math.max(0, spend - income * Math.pow(1 + p.inflCpi, t + k));
  }

  /* Capital needed at retirement so that successPct of paths never run out. */
  function requiredFor(p, returns, spend) {
    const need = new Float64Array(PATHS);
    for (let path = 0; path < PATHS; path++) {
      let discount = 1, total = 0;
      for (let k = 0; k < spend.length; k++) {
        total += spend[k] * discount;
        discount /= 1 + returns[path * MAX_YEARS + k];
      }
      need[path] = total;
    }
    need.sort();
    return need[Math.min(PATHS - 1, Math.ceil(PATHS * p.successPct / 100) - 1)];
  }

  function presentValue(rate, years, amount) {
    let total = 0;
    for (let k = 0; k < years; k++) total += amount(k) / Math.pow(1 + rate, k);
    return total;
  }

  function schoolFee(p, t, retired) {
    const childAge = p.childAge + t;
    if (childAge < p.schoolStartAge || childAge >= p.collegeAge) return 0;
    const yearly = retired && !p.stayPut ? p.schoolRetireYearly : p.schoolNowYearly;
    return yearly * Math.pow(1 + p.inflEducation, t);
  }

  /* Goal pots, in the rupees of the retirement date (t years from now). */
  function pots(p, returns, t) {
    const age = p.age + t;
    const horizon = Math.max(1, Math.min(MAX_YEARS, Math.ceil(p.planAge - age)));
    const discount = mixReturn(p, p.retireEquity, p.retireDebt);
    const spend = [];
    for (let k = 0; k < horizon; k++) spend.push(livingSpend(p, t, k));
    const living = requiredFor(p, returns, spend);

    const collegePaid = p.childAge + t >= p.collegeAge;
    let education = presentValue(discount, Math.max(0, Math.ceil(p.collegeAge - p.childAge - t)), k => schoolFee(p, t + k, true));
    if (!collegePaid) {
      const wait = p.collegeAge - p.childAge - t;
      education += p.collegeCost * Math.pow(1 + p.inflEducation, t + wait) / Math.pow(1 + discount, wait);
    }
    const medical = k => Math.pow(1 + p.inflMedical, t + k);
    let health = presentValue(discount, horizon, k => p.floaterYearly * medical(k)) + p.healthBuffer * medical(0);
    for (const parent of [p.parentAge1, p.parentAge2]) {
      const years = Math.max(0, Math.ceil(p.parentsUntil - parent - t));
      health += presentValue(discount, years, k => p.parentsYearly / 2 * medical(k));
    }
    const monthly = p.stayPut ? p.stayMonthly : p.retireMonthly;
    const emergency = monthly * p.emergencyMonths * Math.pow(1 + (p.stayPut ? p.inflCpi : p.inflRetireCity), t);
    const house = p.stayPut ? 0 : p.houseCost * Math.pow(1 + p.inflCpi, t);
    const other = p.otherGoals * Math.pow(1 + p.inflCpi, t);
    return { living, education, health, emergency, house, other };
  }

  const total = o => Object.values(o).reduce((a, b) => a + b, 0);

  /* Money that must be reachable before 60, when NPS is still locked. */
  function bridge(p, returns, t, goal) {
    const age = p.age + t;
    if (age >= 60) return 0;
    const spend = [];
    for (let k = 0; k < Math.ceil(60 - age); k++) {
      spend.push(livingSpend(p, t, k) + (p.floaterYearly + p.parentsYearly) * Math.pow(1 + p.inflMedical, t + k));
    }
    return requiredFor(p, returns, spend) + goal.education + goal.emergency + goal.house + goal.other + p.healthBuffer * Math.pow(1 + p.inflMedical, t);
  }

  /* Month-by-month working years. Returns one state per month. */
  function accumulate(p) {
    const monthly = r => Math.pow(1 + r, 1 / 12) - 1;
    const rInvest = monthly(mixReturn(p, p.workEquity, p.workDebt));
    const rEpf = monthly(p.retEpf), rNps = monthly(p.retNps);
    const loans = p.loans.map(l => ({ ...l }));
    let investments = p.investments + p.cash, epf = p.epf, nps = p.nps;
    const months = Math.ceil(Math.max(0, Math.min(MAX_YEARS - 1, 75 - p.age)) * 12);
    const states = [{ investments, epf, nps, debt: loans.reduce((s, l) => s + l.balance, 0), saved: 0 }];
    let deficitMonth = null;
    for (let m = 1; m <= months; m++) {
      const year = Math.floor((m - 1) / 12);
      const growth = Math.pow(1 + p.salaryGrowth, year);
      const living = p.nowMonthly * Math.pow(1 + p.inflCpi, year);
      let pool = p.takeHome * growth - living - p.otherMonthly - schoolFee(p, year, false) / 12;
      investments *= 1 + rInvest; epf *= 1 + rEpf; nps *= 1 + rNps;
      for (const loan of loans) {
        loan.balance *= 1 + loan.rate / 12;
        const pay = Math.min(loan.balance, loan.emi);
        loan.balance -= pay; pool -= pay;
      }
      /* Spare cash clears the dearest loan first, after the running SIP. */
      if (p.planInvest < 0) {
        for (const loan of [...loans].sort((a, b) => b.rate - a.rate)) {
          const extra = Math.min(loan.balance, Math.max(0, pool - p.investMonthly));
          loan.balance -= extra; pool -= extra;
        }
      } else pool = p.planInvest * Math.pow(1 + p.investStepUp, year);
      investments += pool;
      const collegeAt = Math.round((p.collegeAge - p.childAge) * 12);
      if (m === collegeAt) investments -= p.collegeCost * Math.pow(1 + p.inflEducation, m / 12);
      epf += p.epfMonthly * growth; nps += p.npsMonthly * growth;
      if (investments < 0 && deficitMonth === null) deficitMonth = m;
      states.push({ investments, epf, nps, debt: loans.reduce((s, l) => s + Math.max(0, l.balance), 0), saved: pool });
    }
    return { states, deficitMonth };
  }

  function addMonths(month, count) {
    const [y, m] = month.split('-').map(Number);
    const n = y * 12 + m - 1 + count;
    return `${Math.floor(n / 12)}-${String(n % 12 + 1).padStart(2, '0')}`;
  }

  /* Is this month's money enough to stop? With a fixed monthly amount, loans are
     not prepaid, so whatever is still owed has to come out of the corpus. */
  function evaluate(p, returns, s, m, known) {
    const t = m / 12, goal = known ? known.goal : pots(p, returns, t);
    const bridgeNeed = known ? known.bridgeNeed : bridge(p, returns, t, goal);
    const liquid = s.investments + s.epf;
    const assets = liquid + s.nps;
    const owed = p.planInvest < 0 ? 0 : s.debt;
    const required = total(goal) + owed;
    return { month: m, t, goal, assets, liquid, required, bridgeNeed, debt: s.debt,
      ok: assets >= required && liquid >= bridgeNeed + owed && (p.planInvest >= 0 || s.debt < 1) };
  }

  /* First month in which savings cover every pot (and the pre-60 bridge). */
  function solve(p) {
    const returns = returnPaths(p);
    const path = accumulate(p);
    const at = m => evaluate(p, returns, path.states[m], m);
    const last = path.deficitMonth === null ? path.states.length - 1 : path.deficitMonth - 1;
    let found = null, previous = 0;
    for (let m = 0; ; m = Math.min(last, m + 12)) {
      if (at(m).ok) {
        for (let n = m === 0 ? 0 : previous + 1; n <= m; n++) { const c = at(n); if (c.ok) { found = c; break; } }
        break;
      }
      if (m >= last) break;
      previous = m;
    }
    return { returns, path, at, found, last };
  }

  function outcome(p, run) {
    const status = run.found ? 'funded' : run.path.deficitMonth !== null ? 'cash-deficit' : 'not-reached';
    const point = run.found || run.at(run.last);
    const deflate = Math.pow(1 + p.inflCpi, point.t);
    return {
      status,
      retire: run.found ? { month: point.month, years: point.t, age: p.age + point.t, date: addMonths(p.startMonth, point.month) } : null,
      point, deflate,
    };
  }

  const SCENARIOS = Object.freeze([
    { key: 'base', label: 'Plan as set', patch: () => ({ usePartTime: false, usePassive: false, stayPut: false }) },
    { key: 'part', label: 'With part-time work', patch: () => ({ usePartTime: true, usePassive: false, stayPut: false }) },
    { key: 'passive', label: 'With passive income', patch: () => ({ usePartTime: false, usePassive: true, stayPut: false }) },
    { key: 'both', label: 'With both', patch: () => ({ usePartTime: true, usePassive: true, stayPut: false }) },
    { key: 'stay', label: 'Stay in {now}', patch: () => ({ usePartTime: false, usePassive: false, stayPut: true }) },
    { key: 'best', label: 'Kind decade', patch: p => ({ inflCpi: p.inflCpi - 0.01, inflRetireCity: p.inflRetireCity - 0.01,
      inflMedical: p.inflMedical - 0.02, inflEducation: p.inflEducation - 0.02, retEquity: p.retEquity + 0.015, salaryGrowth: p.salaryGrowth + 0.02 }) },
    { key: 'worst', label: 'Hard decade', patch: p => ({ inflCpi: p.inflCpi + 0.015, inflRetireCity: p.inflRetireCity + 0.015,
      inflMedical: p.inflMedical + 0.025, inflEducation: p.inflEducation + 0.02, retEquity: p.retEquity - 0.02, salaryGrowth: p.salaryGrowth - 0.03 }) },
  ]);

  const POT_LABELS = Object.freeze({ living: 'Living', education: 'Education', health: 'Health', emergency: 'Emergency', house: 'House build', other: 'Other goals' });

  /* Everything paid out in retirement year k, for a retirement t years from now. */
  function yearSpend(p, t, k) {
    let spend = livingSpend(p, t, k) + schoolFee(p, t + k, true) + p.floaterYearly * Math.pow(1 + p.inflMedical, t + k);
    for (const parent of [p.parentAge1, p.parentAge2]) {
      if (parent + t + k < p.parentsUntil) spend += p.parentsYearly / 2 * Math.pow(1 + p.inflMedical, t + k);
    }
    const wait = p.collegeAge - p.childAge - t;
    if (wait >= 0 && k === Math.floor(wait)) spend += p.collegeCost * Math.pow(1 + p.inflEducation, t + wait);
    return spend;
  }

  /* Year-by-year picture: saving up to retirement, then spending with a fan. */
  function seriesFor(p, run, head) {
    const rows = [];
    const stop = head.retire ? head.retire.month : run.last;
    const row = m => {
      const t = m / 12, s = run.path.states[m], c = run.at(m);
      return { month: m, age: p.age + t, date: addMonths(p.startMonth, m), phase: 'work', assets: s.investments + s.epf + s.nps,
        required: c.required, debt: s.debt, p10: null, p50: null, p90: null, spend: (p.nowMonthly * 12) * Math.pow(1 + p.inflCpi, t) };
    };
    for (let m = 0; m < stop; m += 12) rows.push(row(m));
    rows.push(row(stop));
    if (!head.retire) return { rows, successRate: null };

    const { t, goal, assets } = head.point;
    const wealth = new Float64Array(PATHS).fill(assets - goal.house - goal.other);
    const alive = new Uint8Array(PATHS).fill(1);
    const years = Math.max(0, Math.min(MAX_YEARS, Math.ceil(p.planAge - p.age - t)));
    for (let k = 0; k < years; k++) {
      const spend = yearSpend(p, t, k);
      for (let i = 0; i < PATHS; i++) {
        wealth[i] = (wealth[i] - spend) * (1 + run.returns[i * MAX_YEARS + k]);
        if (wealth[i] < 0) { wealth[i] = 0; alive[i] = 0; }
      }
      const sorted = Float64Array.from(wealth).sort();
      const q = f => sorted[Math.floor(f * (PATHS - 1))];
      const age = p.age + t + k + 1;
      rows.push({ month: stop + (k + 1) * 12, age, date: addMonths(p.startMonth, stop + (k + 1) * 12), phase: 'retired',
        assets: q(0.5), required: null, debt: 0, p10: q(0.1), p50: q(0.5), p90: q(0.9), spend });
    }
    return { rows, successRate: alive.reduce((a, b) => a + b, 0) / PATHS };
  }

  /* headlineOnly skips the chart series and scenarios for callers that only need the date. */
  function compute(input, options) {
    const p = normalize(input);
    const run = solve(p);
    const head = outcome(p, run);
    const { goal } = head.point;
    /* College can fall before retirement. It is then paid out of savings on the way,
       so it is not needed on the day, but it stays in the headline and its pot. */
    const collegeWait = p.collegeAge - p.childAge;
    const paidEducation = collegeWait > 0 && collegeWait <= head.point.t
      ? p.collegeCost * Math.pow(1 + p.inflEducation, collegeWait) / Math.pow(1 + p.inflCpi, collegeWait) : 0;
    const shown = { ...goal, education: goal.education + paidEducation * head.deflate };
    const corpus = {
      future: total(goal), today: total(shown) / head.deflate, paidOnTheWay: paidEducation,
      pots: Object.keys(POT_LABELS).filter(key => key !== 'other' || p.otherGoals > 0).map(key => ({ key, label: POT_LABELS[key], future: shown[key], today: shown[key] / head.deflate,
        note: key === 'education' && paidEducation ? 'College is paid from savings before you retire' : '' })),
    };
    const headline = !!(options && options.headlineOnly);
    const { rows, successRate } = headline ? { rows: [], successRate: null } : seriesFor(p, run, head);
    const scenarios = (headline ? [] : SCENARIOS).map(sc => {
      const q = normalize({ ...p, ...sc.patch(p) });
      const o = outcome(q, solve(q));
      return { key: sc.key, label: sc.label.replace('{now}', q.cityNow), status: o.status,
        age: o.retire && o.retire.age, date: o.retire && o.retire.date,
        corpusToday: total(o.point.goal) / o.deflate + (collegeWait > 0 && collegeWait <= o.point.t
          ? q.collegeCost * Math.pow((1 + q.inflEducation) / (1 + q.inflCpi), collegeWait) : 0) };
    });
    const goalsNow = pots(p, run.returns, 0);
    return {
      inputs: p, status: head.status, retire: head.retire, corpus,
      assetsNow: p.investments + p.cash + p.epf + p.nps,
      ifRetiredToday: total(goalsNow),
      bridge: { need: head.point.bridgeNeed, have: head.point.liquid },
      successRate, series: rows, scenarios,
    };
  }

  /* ---- "How do I get there" for a chosen retirement age ---- */

  const LASTS_TO = 105;

  /* Money spare for investing in the first month, after spending and EMIs. */
  function spareNow(p) {
    const emi = p.loans.reduce((s, l) => s + Math.min(l.emi, l.balance * (1 + l.rate / 12)), 0);
    return p.takeHome - p.nowMonthly - p.otherMonthly - emi - schoolFee(p, 0, false) / 12;
  }

  /* Smallest monthly amount (with the yearly step-up) that is enough at month m. */
  function neededMonthly(p, returns, m) {
    if (m <= 0) return null;
    const probe = { ...p, planInvest: 0 };
    const goal = pots(probe, returns, m / 12);
    const known = { goal, bridgeNeed: bridge(probe, returns, m / 12, goal) };
    const enough = amount => {
      const q = { ...p, planInvest: amount }, path = accumulate(q);
      if (path.deficitMonth !== null && path.deficitMonth <= m) return false;
      return evaluate(q, returns, path.states[m], m, known).ok;
    };
    if (enough(0)) return 0;
    let low = 0, high = 100000;
    while (!enough(high)) { low = high; high *= 2; if (high > 1e8) return null; }
    while (high - low > 500) { const mid = (low + high) / 2; if (enough(mid)) high = mid; else low = mid; }
    return Math.ceil(high / 500) * 500;
  }

  /* Stop working at month m and spend. Middle path for the chart, and the age the
     money runs out in the middle path and in a 1-in-10 bad one. null = never. */
  function drawdown(p, returns, state, m) {
    const t = m / 12, goal = pots(p, returns, t);
    const start = Math.max(0, state.investments + state.epf + state.nps - goal.house - goal.other - state.debt);
    const age = p.age + t;
    const years = Math.max(0, Math.min(MAX_YEARS, Math.ceil(LASTS_TO - age)));
    const wealth = new Float64Array(PATHS).fill(start);
    const endsAt = new Float64Array(PATHS).fill(Infinity);
    const median = [start];
    for (let k = 0; k < years; k++) {
      const spend = yearSpend(p, t, k);
      for (let i = 0; i < PATHS; i++) {
        if (endsAt[i] !== Infinity) continue;
        if (wealth[i] < spend) { endsAt[i] = age + k + (spend > 0 ? wealth[i] / spend : 0); wealth[i] = 0; continue; }
        wealth[i] = (wealth[i] - spend) * (1 + returns[i * MAX_YEARS + k]);
      }
      median.push(Float64Array.from(wealth).sort()[Math.floor((PATHS - 1) / 2)]);
    }
    endsAt.sort();
    const q = f => { const v = endsAt[Math.floor(f * (PATHS - 1))]; return v === Infinity ? null : v; };
    return { median, typical: q(0.5), unlucky: q(0.1), upTo: LASTS_TO };
  }

  const LEVERS = Object.freeze([
    { key: 'save', label: 'Put ₹10,000 more away each month', patch: p => p.planInvest < 0
      ? { takeHome: p.takeHome + 10000 } : { planInvest: p.planInvest + 10000 } },
    { key: 'spend', label: 'Plan to live on 10% less in retirement', patch: p => ({ retireMonthly: p.retireMonthly * 0.9, stayMonthly: p.stayMonthly * 0.9 }) },
    { key: 'raise', label: 'Salary grows 2 points faster a year', patch: p => ({ salaryGrowth: p.salaryGrowth + 0.02 }) },
    { key: 'markets', label: 'Risk: equity earns 2 points less', patch: p => ({ retEquity: p.retEquity - 0.02 }) },
    { key: 'prices', label: 'Risk: prices rise 1 point faster', patch: p => ({ inflCpi: p.inflCpi + 0.01, inflRetireCity: p.inflRetireCity + 0.01 }) },
  ]);

  /* The page's plain answers, all in today's money, for stopping at month m. */
  function report(p, run, m) {
    const t = m / 12, point = run.at(m), goal = point.goal;
    const deflate = Math.pow(1 + p.inflCpi, t);
    const today = v => v / deflate;
    const owed = p.planInvest < 0 ? 0 : point.debt;
    /* College can fall before the stopping date; it is then paid on the way. */
    const collegeIn = p.collegeAge - p.childAge;
    const planned = p.stayPut ? p.stayMonthly : p.retireMonthly;
    const rate = p.stayPut ? p.inflCpi : p.inflRetireCity;
    const firstYear = livingSpend(p, t, 0);
    const separate = goal.education + goal.health;
    const addOns = goal.emergency + goal.house + goal.other + owed;
    const forLiving = Math.max(0, point.assets - separate - addOns);
    const share = goal.living > 0 ? forLiving / goal.living : 0;
    const rWork = Math.pow(1 + mixReturn(p, p.workEquity, p.workDebt), 1 / 12) - 1;
    const months = Math.round(Math.max(0, collegeIn) * 12);
    const collegeThen = p.collegeCost * Math.pow(1 + p.inflEducation, Math.max(0, collegeIn));
    const monthlySave = !months || !collegeThen ? 0 : rWork > 0 ? collegeThen * rWork / (Math.pow(1 + rWork, months) - 1) : collegeThen / months;

    const growth = [];
    for (let from = 0, k = 0; from < m; from += 12, k++) {
      const to = Math.min(m, from + 12), f = Math.pow(1 + p.inflCpi, to / 12);
      let added = 0;
      for (let n = from + 1; n <= to; n++) {
        const pay = Math.pow(1 + p.salaryGrowth, Math.floor((n - 1) / 12));
        added += run.path.states[n].saved + (p.epfMonthly + p.npsMonthly) * pay;
      }
      const s = run.path.states[to];
      growth.push({ age: p.age + to / 12, date: addMonths(p.startMonth, to), added: added / f,
        total: (s.investments + s.epf + s.nps) / f, need: run.at(to).required / f });
    }

    return {
      planned, plannedThen: planned * Math.pow(1 + rate, t),
      /* Living-cost corpus: first year's spend times a multiple. */
      yearly: today(firstYear), multiple: firstYear > 0 ? goal.living / firstYear : null,
      living: today(goal.living), emergency: today(goal.emergency), house: today(goal.house), other: today(goal.other), owed: today(owed),
      education: today(goal.education), health: today(goal.health), total: today(point.required),
      have: today(point.assets),
      /* The monthly living spend that nine-in-ten futures (successPct) can carry. */
      canSpend: planned * share,
      college: { in: collegeIn, year: Number(p.startMonth.slice(0, 4)) + Math.round(collegeIn), cost: p.collegeCost,
        then: collegeThen, monthly: monthlySave, paidBefore: collegeIn > 0 && collegeIn <= t },
      medical: { floater: p.floaterYearly, parents: p.parentsYearly, buffer: p.healthBuffer,
        yearlyThen: (p.floaterYearly + p.parentsYearly) * Math.pow(1 + p.inflMedical, t), pot: today(goal.health) },
      growth,
    };
  }

  function planner(input) {
    const auto = !(input && finite(input.targetAge));
    const p = normalize(input);
    const run = solve(p);
    const head = outcome(p, run);
    /* No chosen age: show the earliest one the numbers allow. */
    if (auto) p.targetAge = head.retire ? Math.min(75, Math.ceil(head.retire.age - 1e-6)) : 60;
    const last = run.path.states.length - 1;
    /* A target already passed means "a year from now". */
    const wanted = p.targetAge > p.age ? p.targetAge : Math.ceil(p.age) + 1;
    const targetMonth = Math.max(0, Math.min(last, Math.round((wanted - p.age) * 12)));
    const target = run.at(targetMonth);
    const short = run.path.deficitMonth !== null && run.path.deficitMonth <= targetMonth;
    const money = drawdown(p, run.returns, run.path.states[targetMonth], targetMonth);
    const deflate = m => Math.pow(1 + p.inflCpi, m / 12);
    const split = (value, equity, debt) => ({ equity: value * equity, debt: value * debt, gold: value * Math.max(0, 1 - equity - debt) });

    const rows = [];
    const work = m => {
      const s = run.path.states[m], f = deflate(m);
      const mix = split(Math.max(0, s.investments) / f, p.workEquity, p.workDebt);
      rows.push({ age: p.age + m / 12, date: addMonths(p.startMonth, m), phase: 'work', ...mix, epf: s.epf / f, nps: s.nps / f,
        need: run.at(m).required / f });
    };
    for (let m = 0; m < targetMonth; m += 12) work(m);
    work(targetMonth);
    money.median.forEach((value, k) => {
      const m = targetMonth + k * 12, age = p.age + m / 12;
      if (k === 0 || age > p.planAge + 1) return;
      rows.push({ age, date: addMonths(p.startMonth, m), phase: 'retired', ...split(value / deflate(m), p.retireEquity, p.retireDebt), epf: 0, nps: 0, need: null });
    });

    const base = head.retire ? head.retire.month : null;
    const levers = LEVERS.map(lever => {
      const q = normalize({ ...p, ...lever.patch(p) });
      const o = outcome(q, solve(q));
      const month = o.retire ? o.retire.month : null;
      return { key: lever.key, label: lever.label, age: o.retire ? o.retire.age : null,
        months: month === null || base === null ? null : month - base };
    });

    return {
      inputs: p, status: head.status, fire: head.retire, spare: spareNow(p),
      target: { age: p.age + targetMonth / 12, date: addMonths(p.startMonth, targetMonth), ok: target.ok && !short,
        have: target.assets / deflate(targetMonth), need: target.required / deflate(targetMonth),
        bridgeShort: target.assets >= target.required && !target.ok, monthly: neededMonthly(p, run.returns, targetMonth) },
      lasts: { typical: money.typical, unlucky: money.unlucky, upTo: money.upTo },
      auto, report: report(p, run, targetMonth),
      retireStart: { age: p.age + targetMonth / 12, ...split(money.median[0] / deflate(targetMonth), p.retireEquity, p.retireDebt), epf: 0, nps: 0 },
      series: rows, levers,
    };
  }

  const api = { DEFAULTS, CONTROLS, normalize, compute, planner, addMonths };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.FirePlanModel = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
