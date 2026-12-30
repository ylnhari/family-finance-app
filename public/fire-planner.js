/* The FIRE page, section by section. The maths is FirePlanModel.planner(); this
   file only draws it. Every control writes a setting the model reads. Names and
   labels from the user's records go in as text, never as markup. */
(function (global) {
  "use strict";
  const NS = "http://www.w3.org/2000/svg";

  function mount(root, initial) {
    const model = global.FirePlanModel;
    let state = { ...initial }, result = null, timer = null, picked = null, geometry = null;

    const el = (tag, cls, parent, text) => {
      const node = document.createElement(tag);
      if (cls) node.className = cls;
      if (text !== undefined) node.textContent = String(text);
      if (parent) parent.append(node);
      return node;
    };
    const money = value => {
      if (state.hidden) return "••••";
      if (!Number.isFinite(value)) return "—";
      const abs = Math.abs(value), unit = abs >= 1e7 ? " Cr" : abs >= 1e5 ? " L" : "";
      return (value < 0 ? "−" : "") + "₹" + (abs / (unit === " Cr" ? 1e7 : unit === " L" ? 1e5 : 1))
        .toLocaleString("en-IN", { maximumFractionDigits: unit ? 2 : 0 }) + unit;
    };
    const percent = value => (value * 100).toLocaleString("en-IN", { maximumFractionDigits: 2 }) + "%";
    const month = value => new Date(value + "-01T12:00:00").toLocaleDateString("en-IN", { month: "short", year: "numeric" });
    const years = value => Math.floor(value + 1e-6);
    const earliestAge = fire => Math.ceil(fire.age - 1e-6);
    const span = months => {
      const n = Math.abs(months), y = Math.floor(n / 12), m = n % 12;
      return [y ? y + (y === 1 ? " year" : " years") : "", m ? m + (m === 1 ? " month" : " months") : ""].filter(Boolean).join(" ") || "no time";
    };

    root.classList.add("fx");
    root.replaceChildren();
    function section(id, title, hint) {
      const box = el("section", "fx-card", root);
      box.id = "fx-" + id;
      el("h2", "", box, title);
      if (hint) el("p", "fx-hint", box, hint);
      return box;
    }
    function figure(parent, label) {
      const box = el("div", "fx-figure", parent);
      return { box, label: el("p", "fx-label", box, label), value: el("p", "fx-value", box), note: el("p", "fx-note", box) };
    }
    function line(parent, label, value, cls, subLabel) {
      const row = el("div", "fx-line" + (cls ? " " + cls : ""), parent);
      const leftBox = el("div", "fx-line-label", row);
      el("span", "", leftBox, label);
      if (subLabel) el("small", "fx-source", leftBox, subLabel);
      el("strong", "", row, value);
      return row;
    }

    /* ---- inputs: built once, refreshed only when not being typed in ---- */
    const fields = [];
    function field(parent, key, title, read, write, options) {
      const o = { type: "number", min: 0, step: 1000, ...options };
      const box = el("label", "fx-field", parent);
      el("span", "", box, title);
      const input = el("input", "", box);
      input.type = o.type;
      input.id = "fx-" + key;
      input.min = o.min;
      input.step = o.step;
      if (o.max !== undefined) input.max = o.max;
      const out = o.type === "range" ? el("output", "", box) : null;
      if (out) input.addEventListener("input", () => { out.textContent = o.format(Number(input.value)); });
      input.addEventListener("change", () => {
        if (input.value === "" || !Number.isFinite(Number(input.value))) return;
        commit(write(Math.max(o.min, Number(input.value))));
      });
      fields.push({ input, out, read, options: o });
      return box;
    }
    function commit(patch) {
      Object.assign(state.inputs, patch);
      initial.onEdit(patch);
      schedule();
    }
    /* The value the model used, so clamping shows in the box. */
    const used = key => [() => result.inputs[key], value => ({ [key]: value })];
    /* Keys only this app has, which the model does not return. */
    const typed = key => [() => (state.household && key in state.household ? state.household[key] : state.inputs[key]) || 0,
      value => { if (state.household && key in state.household) state.household[key] = value; return { [key]: value }; }];

    /* 1. The answer */
    const answer = section("answer", "When can you stop working?");
    answer.classList.add("fx-hero");
    const headline = el("p", "fx-headline", answer);
    const why = el("p", "fx-lead", answer);
    const trio = el("div", "fx-grid", answer);
    const spendFig = figure(trio, "You would spend");
    const needFig = figure(trio, "You need");
    const lastsFig = figure(trio, "Your money lasts");
    const agebar = el("div", "fx-agebar", answer);
    field(agebar, "targetAge", "Retire at age", () => Math.round(result.target.age), value => ({ targetAge: value }), { min: 25, max: 75, step: 1 });
    const earliest = el("button", "fx-chip", agebar);
    earliest.type = "button";
    earliest.addEventListener("click", () => commit({ targetAge: earliestAge(result.fire) }));

    /* 2. Money today */
    const today = section("today", "Money you have today", "Tap a person to count or leave out their income and holdings.");
    const who = el("div", "fx-who", today);
    const todayCols = el("div", "fx-two", today);
    const whereBox = el("div", "", todayCols), owedBox = el("div", "", todayCols);

    /* 3. Spending in retirement */
    const spending = section("spending", "What you would spend in retirement",
      "Per month, in today's money. Change any line and everything below follows. Set a line to 0 if that cost will be gone by then, or if a separate pot below already covers it.");
    const splitList = el("div", "fx-split", spending);
    const splitTotal = el("div", "fx-total", spending);
    const splitReset = el("button", "fx-chip", spending, "Start again from my records");
    splitReset.type = "button";
    splitReset.addEventListener("click", () => { state.split = {}; splitKey = ""; initial.onSplit({}); });
    let splitKey = "", splitRows = [];

    /* 4. Why that number */
    const reason = section("why", "Why you need that much");
    const equation = el("div", "fx-equation", reason);
    const reasonNote = el("p", "fx-hint", reason);
    const sum = el("div", "fx-sum", reason);

    /* 5. Withdrawal */
    const draw = section("withdraw", "What you can take out");
    const drawGrid = el("div", "fx-grid fx-grid-2", draw);
    const monthFig = figure(drawGrid, "You can safely spend, per month");
    const yearFig = figure(drawGrid, "Per year");
    const drawNote = el("p", "fx-lead", draw);

    /* 6. Growth */
    const growth = section("growth", "How your money grows", "Year by year until you stop, in today's money.");
    const legend = el("div", "fx-legend", growth);
    [["", "Your money"], ["fx-key-need", "Enough to stop"]].forEach(([cls, text]) => {
      const item = el("span", "", legend); el("i", cls, item); el("span", "", item, text);
    });
    const svg = document.createElementNS(NS, "svg");
    svg.classList.add("fx-chart");
    svg.setAttribute("role", "img");
    svg.setAttribute("tabindex", "0");
    svg.setAttribute("aria-label", "Your money at each age until retirement, with the amount needed to stop. Arrow keys move through the years.");
    growth.append(svg);
    const readout = el("p", "fx-readout", growth);
    readout.setAttribute("aria-live", "polite");
    const tableBox = el("details", "", growth);
    el("summary", "", tableBox, "Year by year in numbers");
    const tableScroll = el("div", "fx-scroll", tableBox);

    /* 7 and 8. Separate pots */
    const pots = el("div", "fx-pots", root);
    function pot(id, title) {
      const box = el("section", "fx-card", pots);
      box.id = "fx-" + id;
      el("p", "fx-tag", box, "Separate pot, not living money");
      el("h2", "", box, title);
      const figures = el("div", "fx-grid fx-grid-2", box);
      const note = el("p", "fx-hint", box);
      const inputs = el("div", "fx-fields", box);
      return { figures, note, inputs };
    }
    const edu = pot("education", "Child's education");
    const eduSave = figure(edu.figures, "Put aside per month");
    const eduThen = figure(edu.figures, "It will cost");
    const eduSourceNote = el("p", "fx-source", edu.figures);
    const schoolWarnNote = el("p", "fx-warn", edu.figures);
    schoolWarnNote.hidden = true;
    const thisYear = () => Number(result.inputs.startMonth.slice(0, 4));
    field(edu.inputs, "collegeCost", "College cost in today's money (planner pot)", () => (state.household && "collegeCost" in state.household ? state.household.collegeCost : result.inputs.collegeCost) || 0,
      value => { if (state.household) state.household.collegeCost = value; return { collegeCost: value }; }, { step: 100000 });
    field(edu.inputs, "childAge", "Child's age now", ...used("childAge"), { step: 0.5, max: 17 });
    field(edu.inputs, "collegeYear", "Year the money is needed", () => result.report.college.year,
      value => ({ collegeAge: result.inputs.childAge + Math.max(0, Math.min(40, value - thisYear())) }), { min: 2000, step: 1 });
    field(edu.inputs, "schoolNowYearly", "School fees a year, now", ...used("schoolNowYearly"), { step: 5000 });
    field(edu.inputs, "schoolRetireYearly", "School fees a year after you stop", ...used("schoolRetireYearly"), { step: 5000 });

    const health = pot("health", "Health cover");
    const premium = figure(health.figures, "Premium per year, today");
    const medPot = figure(health.figures, "Medical money to hold");
    field(health.inputs, "healthCover", "Cover (sum insured)", ...typed("healthCover"), { step: 100000 });
    field(health.inputs, "floaterYearly", "Family premium per year", ...used("floaterYearly"));
    field(health.inputs, "parentsYearly", "Parents' premium per year", ...used("parentsYearly"));
    field(health.inputs, "healthBuffer", "Cash kept for bills insurance misses", ...used("healthBuffer"), { step: 100000 });
    field(health.inputs, "parentAge1", "First parent's age", ...used("parentAge1"), { step: 1, min: 40, max: 89 });
    field(health.inputs, "parentAge2", "Second parent's age", ...used("parentAge2"), { step: 1, min: 40, max: 89 });
    field(health.inputs, "parentsUntil", "Keep parents covered to age", ...used("parentsUntil"), { step: 1, min: 40, max: 110 });

    /* 9. Assumptions, folded away */
    const adjust = el("details", "fx-card fx-adjust", root);
    el("summary", "", adjust, "Adjust assumptions");
    const sliders = el("div", "fx-fields", adjust);
    const range = (key, title, min, max, step, format) =>
      field(sliders, key, title, ...used(key), { type: "range", min, max, step, format });
    field(sliders, "planInvest", "Invest each month (all spare money until you set it)",
      () => result.inputs.planInvest < 0 ? Math.max(0, Math.round(result.spare)) : result.inputs.planInvest,
      value => ({ planInvest: value }), { step: 1000 });
    range("investStepUp", "Raise that every year by", 0, 0.2, 0.01, percent);
    range("salaryGrowth", "Salary growth", 0, 0.15, 0.0025, percent);
    field(sliders, "inflCpi", "Inflation", () => result.inputs.inflCpi,
      value => ({ inflCpi: value, inflRetireCity: value }), { type: "range", min: 0.02, max: 0.12, step: 0.0025, format: percent });
    range("inflMedical", "Medical inflation", 0.04, 0.16, 0.0025, percent);
    range("inflEducation", "Education inflation", 0.04, 0.16, 0.0025, percent);
    range("retEquity", "Equity return", 0.05, 0.16, 0.0025, percent);
    range("retDebt", "Debt return", 0.03, 0.10, 0.0025, percent);
    range("retGold", "Gold return", 0.02, 0.14, 0.0025, percent);
    range("retEpf", "EPF return", 0.05, 0.10, 0.0025, percent);
    range("retNps", "NPS return", 0.05, 0.14, 0.0025, percent);
    range("planAge", "Money must last to age", 75, 105, 1, String);
    range("successPct", "In how many of 100 futures", 50, 99, 1, String);
    const balances = el("div", "fx-fields", adjust);
    field(balances, "epf", "EPF balance today (used if no Portfolio row)", ...typed("epf"), { step: 10000 });
    const epfSourceNote = el("p", "fx-source", balances);
    field(balances, "nps", "NPS balance today (used if no Portfolio row)", ...typed("nps"), { step: 10000 });
    const npsSourceNote = el("p", "fx-source", balances);
    field(balances, "houseCost", "House build still to pay, today's money", ...used("houseCost"), { step: 100000 });
    field(balances, "emergencyMonths", "Emergency fund, months of spending", ...used("emergencyMonths"), { step: 1, max: 36 });
    const investNow = el("button", "fx-chip", adjust);
    investNow.type = "button";
    investNow.addEventListener("click", () => commit({ planInvest: state.investingNow }));
    const reset = el("button", "fx-chip", adjust, "Reset what I changed here");
    reset.type = "button";
    reset.addEventListener("click", () => initial.onReset());
    el("h3", "", adjust, "What moves your date");
    const leverList = el("ul", "fx-levers", adjust);
    const extra = el("div", "fx-extra", adjust);

    function shape(tag, attrs, text) {
      const node = document.createElementNS(NS, tag);
      for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
      if (text !== undefined) node.textContent = text;
      svg.append(node);
      return node;
    }
    /* Today, then the end of each year up to the chosen age. */
    function chartRows() {
      const first = result.series[0];
      const now = ["equity", "debt", "gold", "epf", "nps"].reduce((total, key) => total + first[key], 0);
      return [{ age: first.age, date: first.date, total: now, need: first.need, added: 0 }, ...result.report.growth];
    }
    function chart() {
      if (!result) return;
      svg.replaceChildren();
      const width = Math.max(260, svg.clientWidth || 600), height = svg.clientHeight || 260;
      svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
      const rows = chartRows(), left = state.hidden ? 34 : 64, right = width - 10, top = 10, bottom = height - 22;
      const first = rows[0].age, last = Math.max(first + 1, rows[rows.length - 1].age);
      const max = 1.08 * Math.max(1, ...rows.map(row => Math.max(row.total, row.need)));
      const x = age => left + (age - first) / (last - first) * (right - left);
      const y = value => bottom - Math.max(0, value) / max * (bottom - top);
      for (let i = 0; i <= 3; i++) {
        const value = max * i / 3;
        shape("line", { x1: left, x2: right, y1: y(value), y2: y(value), class: "fx-grid-line" });
        shape("text", { x: left - 8, y: y(value) + 4, "text-anchor": "end" }, money(value));
      }
      for (let i = 0; i <= 4; i++) {
        const age = first + (last - first) * i / 4;
        shape("text", { x: x(age), y: height - 6, "text-anchor": i === 0 ? "start" : i === 4 ? "end" : "middle" }, "Age " + years(age));
      }
      const path = key => rows.map(row => `${x(row.age).toFixed(1)},${y(row[key]).toFixed(1)}`).join(" ");
      if (state.hidden) { geometry = null; readout.textContent = "The curves are hidden while values are hidden."; return; }   // the curves alone would show the funded ratio
      shape("polygon", { points: `${x(first)},${bottom} ${path("total")} ${x(rows[rows.length - 1].age)},${bottom}`, class: "fx-area" });
      shape("polyline", { points: path("total"), class: "fx-total-line" });
      shape("polyline", { points: path("need"), class: "fx-need-line" });
      const marker = shape("line", { x1: 0, x2: 0, y1: top, y2: bottom, class: "fx-marker" });
      geometry = { rows, x, marker };
      show(picked === null ? rows.length - 1 : picked);
    }
    function show(index) {
      if (!geometry) return 0;
      const i = Math.max(0, Math.min(geometry.rows.length - 1, index)), row = geometry.rows[i];
      geometry.marker.setAttribute("x1", geometry.x(row.age));
      geometry.marker.setAttribute("x2", geometry.x(row.age));
      readout.textContent = `Age ${years(row.age)} (${month(row.date)}): you have ${money(row.total)}; enough to stop would be ${money(row.need)}.`;
      return i;
    }
    function pointer(event) {
      if (!geometry) return;
      const at = event.clientX - svg.getBoundingClientRect().left;
      let best = 0, distance = Infinity;
      geometry.rows.forEach((row, i) => { const d = Math.abs(geometry.x(row.age) - at); if (d < distance) { best = i; distance = d; } });
      picked = show(best);
    }
    svg.addEventListener("pointerdown", pointer);
    svg.addEventListener("pointermove", pointer);
    svg.addEventListener("keydown", event => {
      if (!["ArrowLeft", "ArrowRight"].includes(event.key) || !geometry) return;
      event.preventDefault();
      picked = show((picked === null ? geometry.rows.length - 1 : picked) + (event.key === "ArrowRight" ? 1 : -1));
    });

    function table() {
      tableScroll.replaceChildren();
      const node = el("table", "", tableScroll);
      const head = el("tr", "", el("thead", "", node));
      ["Age", "Year", "You add", "You have", "Needed to stop"].forEach(text => { el("th", "", head, text).scope = "col"; });
      const body = el("tbody", "", node);
      chartRows().forEach((row, i) => {
        const tr = el("tr", "", body);
        el("th", "", tr, years(row.age)).scope = "row";
        [row.date.slice(0, 4), i ? money(row.added) : "—", money(row.total), money(row.need)].forEach(text => el("td", "", tr, text));
      });
    }

    /* The categories start as today's spending, scaled to the retirement budget. */
    function split(planned) {
      const own = state.split || {};
      if (Object.keys(own).length) return Object.entries(own).map(([name, amount]) => ({ name, amount }));
      const groups = state.spendGroups || [];
      const all = groups.reduce((total, group) => total + group.amount, 0);
      if (!all) return [{ name: "Living", amount: planned }];
      return groups.map(group => ({ name: group.name, amount: group.amount / all * planned }));
    }
    function renderSplit(r) {
      const rows = split(r.planned);
      const key = JSON.stringify([state.hidden, rows.map(row => row.name)]);
      if (key !== splitKey) {
        splitKey = key;
        splitList.replaceChildren();
        splitRows = rows.map(row => {
          const box = el("label", "fx-split-row", splitList);
          el("span", "", box, row.name);
          const fill = el("b", "", el("i", "fx-bar", box));
          const input = el("input", "", box);
          input.type = state.hidden ? "password" : "number";
          input.min = 0; input.step = 500; input.readOnly = state.hidden;
          input.setAttribute("aria-label", row.name + " per month in retirement");
          input.addEventListener("change", () => {
            const next = Object.fromEntries(splitRows.map(item => [item.name, Math.max(0, Math.round(Number(item.input.value) || 0))]));
            state.split = next;
            initial.onSplit(next);
          });
          return { name: row.name, input, fill };
        });
      }
      const max = Math.max(1, ...rows.map(row => row.amount));
      rows.forEach((row, i) => {
        const item = splitRows[i];
        if (document.activeElement !== item.input) item.input.value = Math.round(row.amount);
        item.fill.style.width = (state.hidden ? 0 : row.amount / max * 100) + "%";
      });
      splitTotal.replaceChildren();
      line(splitTotal, "Per month, today's money", money(r.planned));
      line(splitTotal, "Per year, today's money", money(r.planned * 12));
      line(splitTotal, `Per month at age ${years(result.target.age)}, after prices rise`, money(r.plannedThen));
      splitReset.hidden = !Object.keys(state.split || {}).length;
    }

    function render() {
      const { inputs, fire, target, lasts, report: r } = result;
      const age = years(target.age);

      headline.textContent = fire ? `Age ${earliestAge(fire)}` : "Not yet";
      why.textContent = fire
        ? `That is the earliest your numbers allow: ${month(fire.date)}, ${fire.month ? span(fire.month) + " from now" : "today"}.`
          + (earliestAge(fire) !== age ? ` Everything below is for your chosen age of ${age}.` : "")
        : result.status === "cash-deficit" ? "Money runs short while you are still working. Lower spending or raise income."
          : "Your numbers do not get there by 75. Try less spending or more saving.";
      spendFig.value.textContent = money(r.planned) + " a month";
      spendFig.note.textContent = "In today's money, after you stop.";
      needFig.label.textContent = `To stop at ${age} you need`;
      needFig.value.textContent = money(r.total);
      needFig.note.textContent = target.ok ? `You will have ${money(r.have)}. That covers it.`
        : target.bridgeShort ? `You will have ${money(r.have)}, but too much is locked until 60.`
          : `You will have ${money(r.have)}. Short by ${money(Math.max(0, r.total - r.have))}.`;
      needFig.box.classList.toggle("fx-good", target.ok);
      needFig.box.classList.toggle("fx-bad", !target.ok);
      const until = value => value === null ? `past ${lasts.upTo}` : `to age ${years(value)}`;
      lastsFig.value.textContent = lasts.typical === null ? `Past ${lasts.upTo}` : "To age " + years(lasts.typical);
      lastsFig.note.textContent = `Typical case, if you stop at ${age}. In a bad one (1 in 10): ${until(lasts.unlucky)}.`;
      earliest.hidden = !fire || earliestAge(fire) === age;
      if (fire) earliest.textContent = `Use the earliest: ${earliestAge(fire)}`;

      /* Money today */
      who.replaceChildren();
      (state.owners || []).forEach(owner => {
        const box = el("label", "fx-person" + (owner.counted ? " fx-on" : ""), who);
        const check = el("input", "", box);
        check.type = "checkbox";
        check.checked = owner.counted;
        check.addEventListener("change", () => initial.onOwner(owner.name, check.checked));
        el("span", "", box, owner.name);
        el("strong", "", box, money(owner.value));
      });
      who.hidden = !(state.owners || []).length;
      const src = state.sources || {};
      const lockedSourceText = (info, label) => {
        if (!info) return "";
        if (info.source === "excluded") {
          const names = (info.allRows || []).join(", ");
          const whoList = (info.excludedOwners || []).join(", ");
          const extra = info.typedIgnored ? `; typed ${money(info.typedValue)} not counted` : "";
          return `Excluded (${whoList ? whoList + "'s " : ""}${names || label} row in Portfolio is left out — ${money(0)} counted${extra})`;
        }
        if (info.source === "portfolio") {
          const names = (info.rows && info.rows.length ? info.rows : info.allRows || []).join(", ");
          const excl = info.excludedOwners && info.excludedOwners.length ? `; ${info.excludedOwners.join(", ")} excluded` : "";
          const extra = info.typedIgnored ? `; typed ${money(info.typedValue)} not counted` : "";
          return `From Portfolio${names ? " (" + names + ")" : ""}${excl}${extra}`;
        }
        if (info.source === "typed") return `Typed in planner (no ${label} row in Portfolio)`;
        return `No ${label} row in Portfolio or typed figure`;
      };
      const gold = Math.min(state.gold || 0, inputs.investments);
      whereBox.replaceChildren();
      el("h3", "", whereBox, "Where it is");
      [["Investments", inputs.investments - gold, ""],
       ["Gold", gold, state.unpricedGoldCount ? `${state.unpricedGoldCount} unpriced row(s) not included` : ""],
       ["EPF", state.inputs.epf || 0, lockedSourceText(src.epf, "EPF")],
       ["NPS", state.inputs.nps || 0, lockedSourceText(src.nps, "NPS")]]
        .filter(([, value]) => value > 0).forEach(([label, value, sub]) => line(whereBox, label, money(value), "", sub));
      const have = inputs.investments + (state.inputs.epf || 0) + (state.inputs.nps || 0);
      line(whereBox, "Total", money(have), "fx-strong");
      epfSourceNote.textContent = "EPF: " + (lockedSourceText(src.epf, "EPF") || "Not set");
      npsSourceNote.textContent = "NPS: " + (lockedSourceText(src.nps, "NPS") || "Not set");
      owedBox.replaceChildren();
      el("h3", "", owedBox, "What you owe");
      inputs.loans.forEach(loan => line(owedBox, loan.name, money(loan.balance)));
      const owed = inputs.loans.reduce((total, loan) => total + loan.balance, 0);
      if (!owed) el("p", "fx-hint", owedBox, "No open loans in your records.");
      line(owedBox, "What is yours after loans", money(have - owed), "fx-strong");

      renderSplit(r);

      /* Why */
      equation.replaceChildren();
      const term = (value, label, cls) => { const box = el("div", cls || "", equation); el("strong", "", box, value); el("span", "", box, label); };
      term(money(r.yearly), `to live on in your first year, at ${age}`);
      term("×", "", "fx-op");
      term(r.multiple === null ? "—" : r.multiple.toFixed(0), "years' worth");
      term("=", "", "fx-op");
      term(money(r.living), "living money");
      reasonNote.textContent = `Enough to last from ${age} to ${Math.round(inputs.planAge)}, with prices rising ${percent(inputs.inflRetireCity)} a year, in ${Math.round(inputs.successPct)} of 100 possible market futures. All in today's money.`;
      sum.replaceChildren();
      [["Living money", r.living, true], ["Emergency fund", r.emergency], ["House build", r.house], ["Open goals (education counted in its pot)", r.other], ["Loans still unpaid", r.owed],
        ["Child's education (separate pot)", r.education], ["Medical (separate pot)", r.health]]
        .filter(([, value, always]) => always || value > 0).forEach(([label, value]) => line(sum, label, money(value)));
      line(sum, `Total needed to stop at ${age}`, money(r.total), "fx-strong");

      /* Withdrawal */
      monthFig.value.textContent = money(r.canSpend);
      yearFig.value.textContent = money(r.canSpend * 12);
      monthFig.note.textContent = `From age ${age}, in today's money, rising with prices.`;
      yearFig.note.textContent = `Lasts to ${Math.round(inputs.planAge)} in ${Math.round(inputs.successPct)} of 100 futures.`;
      const gap = r.canSpend - r.planned;
      drawNote.textContent = gap >= 0 ? `You plan to spend ${money(r.planned)} a month, so you have ${money(gap)} to spare.`
        : `You plan to spend ${money(r.planned)} a month, which is ${money(-gap)} more than is safe at ${age}.`
          + (target.monthly > result.spare ? ` To close the gap, invest ${money(target.monthly)} a month.` : "");

      /* Pots */
      const c = r.college;
      eduSave.value.textContent = !c.cost ? "Not set" : c.in <= 0 ? "Due now" : money(c.monthly);
      eduSave.note.textContent = !c.cost ? "Add the cost below." : c.in > 0 ? `Out of what you invest, until ${c.year}.` : "The year has arrived.";
      eduThen.value.textContent = c.cost ? money(c.then) : "—";
      eduThen.note.textContent = c.cost ? `In ${c.year}, up from ${money(c.cost)} today.` : "";
      const cSrc = src.college;
      if (cSrc && cSrc.source === "goals") {
        const gText = (cSrc.goals || []).map(g =>
          g.loanAmount > 0
            ? `${g.name}: ${money(g.amount)} cash share only (loan ${money(g.loanAmount)} excluded)`
            : `${g.name}: ${money(g.amount)}`
        ).join(", ");
        const loanNote = cSrc.hasLoan ? " Only the cash share is counted when a goal has a loan." : "";
        eduSourceNote.textContent = `College source: Goals (${gText})${cSrc.plannerIgnored ? `; planner Education pot (${money(cSrc.plannerValue)}) is saved but not counted.` : "."}${loanNote} You can change which goals count in Goals.`;
      } else if (cSrc && cSrc.source === "planner") {
        eduSourceNote.textContent = `College source: planner Education pot (${money(cSrc.value)}) — no matching entry in Goals.`;
      } else {
        eduSourceNote.textContent = "College source: none set (add an Education goal or a planner cost).";
      }
      const sSrc = src.school;
      if (sSrc && sSrc.differs) {
        const expWhere = sSrc.categories && sSrc.categories.length
          ? `on the Expenses page (${sSrc.categories.join(", ")})`
          : "on the Expenses page";
        schoolWarnNote.hidden = false;
        schoolWarnNote.textContent = `Warning: planner school fee (${money(sSrc.typedValue)}/yr) differs from Expenses (${money(sSrc.expensesYearly)}/yr, ${money(sSrc.expensesMonthly)}/mo). Using the planner figure; the Expenses row is not counted separately. Change the planner figure in "School fees a year, now" below, or change the Expenses figure ${expWhere}.`;
      } else {
        schoolWarnNote.hidden = true;
        schoolWarnNote.textContent = "";
      }
      edu.note.textContent = !c.cost ? "" : c.paidBefore ? "Paid before you stop, so it comes out of your savings on the way." : "Due after you stop, so it is kept on top of living money.";
      if (sSrc && sSrc.source === "expenses") {
        edu.note.textContent = [edu.note.textContent, `School fee source: Expenses (${money(sSrc.expensesYearly)}/yr, ${money(sSrc.expensesMonthly)}/mo).`].filter(Boolean).join("\n");
      } else if (sSrc && sSrc.source === "planner" && !sSrc.differs) {
        edu.note.textContent = [edu.note.textContent, `School fee source: planner (${money(sSrc.value)}/yr).`].filter(Boolean).join("\n");
      }
      const med = r.medical;
      premium.value.textContent = med.floater + med.parents ? money(med.floater + med.parents) : "Not set";
      premium.note.textContent = med.floater + med.parents ? `About ${money(med.yearlyThen)} a year by age ${age}.` : "Add your premiums below.";
      medPot.value.textContent = money(med.pot);
      medPot.note.textContent = `Pays premiums after ${age}, plus the cash buffer. Today's money.`;
      health.note.textContent = state.inputs.healthCover ? `Your cover: ${money(state.inputs.healthCover)}.` : "Cover is for your own note; premiums drive the numbers.";
      /* Saved notes say what is an estimate and what came from a policy; amounts in them hide with the rest. */
      const noted = key => {
        const saved = (state.notes || {})[key] || [];
        if (state.hidden) return [];
        return saved.length ? saved : ["These are estimates from the amounts entered here. Change them to match your plans and policies."];
      };
      edu.note.textContent = [edu.note.textContent, ...noted("education")].filter(Boolean).join("\n");
      health.note.textContent = [health.note.textContent, ...noted("health")].filter(Boolean).join("\n");

      fields.forEach(({ input, out, read, options }) => {
        const value = read();
        if (options.type === "number") {
          const masked = state.hidden && options.step >= 1000;
          input.type = masked ? "password" : "number";
          input.readOnly = masked;
        }
        if (document.activeElement !== input) input.value = Math.round(value * 10000) / 10000;
        if (out) out.textContent = options.format(Number(input.value));
      });
      investNow.textContent = `Invest what I invest now: ${money(state.investingNow)} a month`;
      leverList.replaceChildren();
      result.levers.forEach(lever => {
        const item = el("li", "", leverList);
        el("span", "", item, lever.label);
        const months = lever.months;
        el("strong", months < 0 ? "fx-sooner" : months > 0 ? "fx-later" : "", item,
          months === null ? (lever.age === null ? "Not reached" : "Age " + years(lever.age))
            : months === 0 ? "No change" : span(months) + (months < 0 ? " sooner" : " later"));
      });
      chart();
      table();
    }

    function calculate() {
      clearTimeout(timer);
      result = model.planner(state.inputs);
      render();
    }
    function schedule() { clearTimeout(timer); timer = setTimeout(calculate, 90); }
    new ResizeObserver(() => chart()).observe(svg);
    calculate();
    return {
      extra,
      update(next) {
        state = { ...state, ...next, inputs: { ...next.inputs } };
        calculate();
      },
    };
  }

  global.FirePlanner = { mount };
})(globalThis);
