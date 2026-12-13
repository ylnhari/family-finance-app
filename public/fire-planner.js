/* "Your path to FIRE": the sliders and pictures at the top of the FIRE page.
   The maths is FirePlanModel.planner(); this file only draws it. Every slider
   writes the same assumption the rest of the page reads. */
(function (global) {
  "use strict";
  const NS = "http://www.w3.org/2000/svg";
  const ASSETS = [["equity", "Equity"], ["debt", "Debt"], ["gold", "Gold"], ["epf", "EPF"], ["nps", "NPS"]];
  const KEYS = ["planInvest", "investStepUp", "targetAge", "retireMonthly", "stayMonthly", "inflCpi", "inflRetireCity", "retEquity", "retDebt", "retGold", "retEpf", "retNps"];

  function mount(root, initial) {
    const model = global.FirePlanModel;
    let state = { ...initial }, result = null, timer = null, picked = null, geometry = null;
    const onEdit = initial.onEdit, onOwner = initial.onOwner;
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
    const exact = value => value.toLocaleString("en-IN", { maximumFractionDigits: 1 });
    const span = months => {
      const n = Math.abs(months), y = Math.floor(n / 12), m = n % 12;
      return [y ? y + (y === 1 ? " year" : " years") : "", m ? m + (m === 1 ? " month" : " months") : ""].filter(Boolean).join(" ");
    };

    root.classList.add("pl-root");
    root.replaceChildren();
    const head = el("div", "pl-head", root);
    el("p", "pl-eyebrow", head, "Your path to FIRE");
    el("h2", "", head, "Move a slider, see when you can stop.");
    el("p", "pl-muted", head, "Starts from your records. Every change also updates the plan further down.");

    const tiles = el("div", "pl-tiles", root);
    function tile(title) {
      const box = el("div", "pl-tile", tiles);
      const label = el("p", "pl-label", box, title);
      return { box, label, value: el("p", "pl-value", box), note: el("p", "pl-note", box) };
    }
    const fireTile = tile("You can retire at");
    const targetTile = tile("At your chosen age");
    const meter = el("div", "pl-meter", targetTile.box);
    const meterFill = el("span", "", meter);
    const needTile = tile("To retire then, invest");
    const lastsTile = tile("If you stop then, money lasts");

    const body = el("div", "pl-body", root);
    const controls = el("div", "pl-controls", body);
    const sliders = [];
    function group(title, parent) {
      const box = el("fieldset", "pl-group", parent || controls);
      el("legend", "", box, title);
      return box;
    }
    function slider(parent, key, title, read, write, format) {
      const box = el("div", "pl-control", parent);
      const top = el("label", "", box);
      top.htmlFor = "pl-" + key;
      const name = el("span", "", top, title);
      const out = el("output", "", top);
      const input = el("input", "", box);
      input.type = "range";
      input.id = "pl-" + key;
      input.addEventListener("input", () => {
        const patch = write(Number(input.value));
        Object.assign(state.inputs, patch);
        out.textContent = format(Number(input.value));
        onEdit(patch);
        schedule();
      });
      sliders.push({ input, out, name, read, format, title });
      return box;
    }
    const range = key => model.CONTROLS.find(control => control.key === key);
    const bounds = {};
    function setBounds(key, min, max, step) { bounds[key] = [min, max, step]; }

    const saving = group("Saving");
    slider(saving, "planInvest", "Invest each month",
      () => state.inputs.planInvest < 0 ? Math.max(0, result.spare) : state.inputs.planInvest,
      value => ({ planInvest: value }), money);
    const quick = el("div", "pl-quick", saving);
    function quickButton(text, value) {
      const button = el("button", "", quick, text);
      button.type = "button";
      button.addEventListener("click", () => {
        const patch = { planInvest: value() };
        Object.assign(state.inputs, patch);
        onEdit(patch);
        calculate();
      });
      return button;
    }
    const spareButton = quickButton("All spare money", () => -1);
    const nowButton = quickButton("What I invest now", () => state.investingNow);
    const investNote = el("p", "pl-hint", saving);
    slider(saving, "investStepUp", "Raise it every year by", () => state.inputs.investStepUp,
      value => ({ investStepUp: value, ...(state.inputs.planInvest < 0 ? { planInvest: Math.max(0, Math.round(result.spare / 1000) * 1000) } : {}) }), percent);

    const goal = group("Goal");
    slider(goal, "targetAge", "Retire at age", () => state.inputs.targetAge, value => ({ targetAge: value }), value => String(value));
    slider(goal, "retire", "Monthly budget in retirement, today's money",
      () => state.inputs.stayPut ? state.inputs.stayMonthly : state.inputs.retireMonthly,
      value => state.inputs.stayPut ? { stayMonthly: value } : { retireMonthly: value }, money);
    slider(goal, "inflCpi", "Inflation", () => state.inputs.inflCpi, value => ({ inflCpi: value, inflRetireCity: value }), percent);

    const growth = el("details", "pl-group pl-returns", controls);
    el("summary", "", growth, "Yearly returns: equity, debt, gold, EPF, NPS");
    [["retEquity", "Equity"], ["retDebt", "Debt"], ["retGold", "Gold"], ["retEpf", "EPF"], ["retNps", "NPS"]].forEach(([key, title]) =>
      slider(growth, key, title, () => state.inputs[key], value => ({ [key]: value }), percent));

    const who = group("Whose money counts");
    const whoList = el("div", "pl-who", who);
    el("p", "pl-hint", who, "Turning someone off leaves out their income, investing, holdings and gold. Household spending and loans stay whole.");

    const reset = el("button", "pl-reset", controls, "Reset these sliders");
    reset.type = "button";
    reset.addEventListener("click", () => initial.onReset(KEYS));

    const views = el("div", "pl-views", body);
    const chartCard = el("div", "pl-card", views);
    el("h3", "", chartCard, "How your money grows, then pays you");
    el("p", "pl-hint", chartCard, "In today's money. Grows until your chosen age, then the middle outcome while spending.");
    const legend = el("div", "pl-legend", chartCard);
    ASSETS.forEach(([key, title]) => { const item = el("span", "", legend); el("i", "pl-" + key, item); el("span", "", item, title); });
    { const item = el("span", "", legend); el("i", "pl-need-key", item); el("span", "", item, "Needed to stop"); }
    const svg = document.createElementNS(NS, "svg");
    svg.classList.add("pl-chart");
    svg.setAttribute("role", "img");
    svg.setAttribute("tabindex", "0");
    svg.setAttribute("aria-label", "Money by asset at each age. Use left and right arrow keys to move through the years.");
    chartCard.append(svg);
    const readout = el("p", "pl-readout", chartCard);
    readout.setAttribute("aria-live", "polite");
    const tableBox = el("details", "pl-table", chartCard);
    el("summary", "", tableBox, "Year by year in numbers");
    const tableScroll = el("div", "pl-scroll", tableBox);

    const leverCard = el("div", "pl-card", views);
    el("h3", "", leverCard, "What moves your date");
    const leverList = el("ul", "pl-levers", leverCard);

    const dock = el("div", "pl-dock", root);
    dock.setAttribute("aria-hidden", "true");

    function shape(tag, attrs, text) {
      const node = document.createElementNS(NS, tag);
      for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
      if (text !== undefined) node.textContent = text;
      svg.append(node);
      return node;
    }
    function draw() {
      if (!result) return;
      svg.replaceChildren();
      const width = Math.max(260, svg.clientWidth || 600), height = svg.clientHeight || 300;
      svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
      const rows = result.series, left = state.hidden ? 34 : 62, right = width - 8, top = 10, bottom = height - 22;
      const first = rows[0].age, last = Math.max(first + 1, rows[rows.length - 1].age);
      const total = row => ASSETS.reduce((sum, [key]) => sum + row[key], 0);
      const max = 1.08 * Math.max(1, ...rows.map(total), ...rows.map(row => row.need || 0));
      const x = age => left + (age - first) / (last - first) * (right - left);
      const y = value => bottom - Math.max(0, value) / max * (bottom - top);
      for (let i = 0; i <= 4; i++) {
        const value = max * i / 4;
        shape("line", { x1: left, x2: right, y1: y(value), y2: y(value), class: "pl-grid" });
        shape("text", { x: left - 6, y: y(value) + 4, "text-anchor": "end" }, money(value));
      }
      for (let i = 0; i <= 4; i++) {
        const age = first + (last - first) * i / 4;
        shape("text", { x: x(age), y: height - 6, "text-anchor": i === 0 ? "start" : i === 4 ? "end" : "middle" }, years(age));
      }
      /* Two separate stacks: at retirement the house and loans are paid, and EPF
         and NPS move into the retirement mix. */
      const retired = rows.filter(row => row.phase === "retired");
      [rows.filter(row => row.phase === "work"), retired.length ? [result.retireStart, ...retired] : []].forEach(part => {
        if (part.length < 2) return;
        const under = part.map(() => 0);
        ASSETS.forEach(([key]) => {
          const floor = under.slice();
          part.forEach((row, i) => { under[i] += row[key]; });
          const up = part.map((row, i) => `${x(row.age).toFixed(1)},${y(under[i]).toFixed(1)}`);
          const down = part.map((row, i) => `${x(row.age).toFixed(1)},${y(floor[i]).toFixed(1)}`).reverse();
          shape("polygon", { points: up.concat(down).join(" "), class: "pl-" + key });
        });
      });
      const needed = rows.filter(row => row.phase === "work");
      if (needed.length > 1) shape("polyline", { points: needed.map(row => `${x(row.age).toFixed(1)},${y(row.need).toFixed(1)}`).join(" "), class: "pl-need" });
      shape("line", { x1: x(result.target.age), x2: x(result.target.age), y1: top, y2: bottom, class: "pl-target" });
      shape("text", { x: x(result.target.age) + (x(result.target.age) > width * .7 ? -5 : 5), y: top + 10, "text-anchor": x(result.target.age) > width * .7 ? "end" : "start", class: "pl-target-label" }, "Stop at " + years(result.target.age));
      const marker = shape("line", { x1: 0, x2: 0, y1: top, y2: bottom, class: "pl-marker" });
      geometry = { rows, x, marker, total };
      show(picked === null ? rows.findIndex(row => row.phase === "work" && row.age >= result.target.age - 1e-6) : picked);
    }
    function show(index) {
      if (!geometry) return;
      const i = Math.max(0, Math.min(geometry.rows.length - 1, index < 0 ? 0 : index)), row = geometry.rows[i];
      geometry.marker.setAttribute("x1", geometry.x(row.age));
      geometry.marker.setAttribute("x2", geometry.x(row.age));
      readout.replaceChildren();
      el("strong", "", readout, `Age ${years(row.age)} (${month(row.date)}): ${money(geometry.total(row))}`);
      ASSETS.forEach(([key, title]) => { if (row[key] > 0) el("span", "", readout, `${title} ${money(row[key])}`); });
      if (row.need) el("span", "", readout, "Needed " + money(row.need));
      return i;
    }
    function pointer(event) {
      if (!geometry || (event.type === "pointermove" && event.pointerType === "touch" && !event.buttons)) return;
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
      const now = picked === null ? 0 : picked;
      picked = show(now + (event.key === "ArrowRight" ? 1 : -1));
    });

    function table() {
      tableScroll.replaceChildren();
      const node = el("table", "", tableScroll);
      const head = el("tr", "", el("thead", "", node));
      ["Age", ...ASSETS.map(asset => asset[1]), "Total"].forEach(text => { el("th", "", head, text).scope = "col"; });
      const rows = el("tbody", "", node);
      result.series.forEach(row => {
        const line = el("tr", row.phase === "retired" ? "pl-retired" : "", rows);
        el("th", "", line, years(row.age)).scope = "row";
        ASSETS.forEach(([key]) => el("td", "", line, money(row[key])));
        el("td", "", line, money(ASSETS.reduce((sum, [key]) => sum + row[key], 0)));
      });
    }

    function render() {
      const { inputs, fire, target, lasts, spare } = result;
      fireTile.value.textContent = fire ? "Age " + exact(fire.age) : "Not yet";
      fireTile.note.textContent = fire ? `${month(fire.date)}, ${fire.month ? span(fire.month) + " from now" : "today"}`
        : result.status === "cash-deficit" ? "Money runs short while you are still working" : "Not reached by 75 on these settings";

      targetTile.label.textContent = `At age ${years(target.age)} you would have`;
      targetTile.value.textContent = money(target.have);
      const gap = target.need - target.have;
      targetTile.note.textContent = target.ok ? `Needed ${money(target.need)}. Covered, with ${money(-gap)} to spare.`
        : target.bridgeShort ? `Needed ${money(target.need)}. Enough in total, but too much of it is locked until 60.`
          : `Needed ${money(target.need)}. Short by ${money(Math.max(0, gap))}.`;
      meterFill.style.width = (state.hidden ? 0 : Math.max(0, Math.min(1, target.have / Math.max(1, target.need))) * 100) + "%";
      targetTile.box.classList.toggle("pl-good", target.ok);

      needTile.label.textContent = `To retire at ${years(target.age)}, invest`;
      needTile.value.textContent = target.monthly === null ? "—" : money(target.monthly) + " / month";
      needTile.note.textContent = target.monthly === null ? "No monthly amount gets there on these settings."
        : `${inputs.investStepUp ? "Rising " + percent(inputs.investStepUp) + " a year. " : ""}${target.monthly > spare
          ? money(target.monthly - spare) + " more than you have spare today." : "Within the " + money(Math.max(0, spare)) + " you have spare today."}`;

      const until = value => value === null ? `past ${lasts.upTo}` : `to ${years(value)}`;
      lastsTile.value.textContent = lasts.typical === null ? `Past ${lasts.upTo}` : "Age " + years(lasts.typical);
      lastsTile.note.textContent = `Middle outcome. In a bad 1-in-10 run it lasts ${until(lasts.unlucky)}.`;

      setBounds("planInvest", 0, Math.max(200000, Math.ceil(Math.max(spare * 1.5, target.monthly || 0, inputs.planInvest) / 50000) * 50000), 1000);
      setBounds("investStepUp", 0, 0.2, 0.01);
      setBounds("targetAge", Math.min(70, Math.ceil(inputs.age) + 1), 70, 1);
      const budget = range("retireMonthly");
      setBounds("retire", budget.min, budget.max, budget.step);
      ["inflCpi", "retEquity", "retDebt", "retGold", "retEpf", "retNps"].forEach(key => { const c = range(key); setBounds(key, c.min, c.max, c.step); });
      sliders.forEach(({ input, out, read, format }) => {
        const [min, max, step] = bounds[input.id.slice(3)];
        input.min = min; input.max = max; input.step = step;
        const value = read();
        if (document.activeElement !== input) input.value = value;
        out.textContent = format(value);
        input.setAttribute("aria-valuetext", out.textContent);
      });
      const planned = inputs.planInvest >= 0;
      spareButton.setAttribute("aria-pressed", String(!planned));
      nowButton.textContent = "What I invest now: " + money(state.investingNow);
      nowButton.setAttribute("aria-pressed", String(planned && inputs.planInvest === state.investingNow));
      const over = planned && inputs.planInvest > spare ? `That is ${money(inputs.planInvest - Math.max(0, spare))} more than you have spare today. ` : "";
      investNote.textContent = over + (planned
        ? "Only this amount is invested. Loans run to schedule and anything left over is treated as spent. EPF and NPS from your pay are added on top."
        : "Everything left after spending and EMIs is invested, and spare money clears loans early. EPF and NPS from your pay are added on top.");

      whoList.replaceChildren();
      (state.owners || []).forEach(owner => {
        const label = el("label", "", whoList);
        const box = el("input", "", label);
        box.type = "checkbox";
        box.checked = owner.counted;
        box.addEventListener("change", () => onOwner(owner.name, box.checked));
        el("span", "", label, owner.name);
      });
      who.hidden = (state.owners || []).length < 2;

      leverList.replaceChildren();
      result.levers.forEach(lever => {
        const item = el("li", "", leverList);
        el("span", "", item, lever.label);
        const months = lever.months;
        const effect = el("strong", "", item, months === null ? (lever.age === null ? "Not reached" : "Age " + years(lever.age))
          : months === 0 ? "No change" : span(months) + (months < 0 ? " sooner" : " later"));
        effect.className = months < 0 ? "pl-sooner" : months > 0 ? "pl-later" : "";
      });

      dock.replaceChildren();
      el("span", "", dock, fire ? "Retire at " + exact(fire.age) : "Not reached");
      el("span", "", dock, `For ${years(target.age)}: ${target.monthly === null ? "—" : money(target.monthly) + "/mo"}`);
      draw();
      table();
    }

    function calculate() {
      clearTimeout(timer);
      result = model.planner(state.inputs);
      render();
    }
    function schedule() { clearTimeout(timer); timer = setTimeout(calculate, 90); }
    const resize = new ResizeObserver(() => draw());
    resize.observe(svg);
    calculate();
    return {
      update(next) {
        state = { ...state, ...next, inputs: { ...next.inputs } };
        schedule();
      },
    };
  }

  global.FirePlanner = { mount, KEYS };
})(globalThis);
