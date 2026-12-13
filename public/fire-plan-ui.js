(function (global) {
  'use strict';
  const NS = 'http://www.w3.org/2000/svg';
  let serial = 0;
  function mount(root, initial) {
    if (!root || !initial || !initial.model) throw new Error('FirePlanUI needs a root element and model.');
    const model = initial.model, id = 'fp-' + (++serial) + '-';
    const state = { inputs: { ...model.DEFAULTS, ...initial.inputs }, overrides: { ...initial.overrides }, live: initial.live || [], badge: initial.badge || '', hidden: !!initial.hidden, monthly: initial.monthly || null };
    const onChange = typeof initial.onChange === 'function' ? initial.onChange : function () {};
    let result, saved, timer, index = 0, dead = false, playFrame = 0, lastTick = 0, playing = false, stageVisible = true;
    const motion = matchMedia('(prefers-reduced-motion: reduce)');
    const controls = [], toggleButtons = [], listeners = [];
    let colors = {};
    root.classList.add('fp-root'); root.replaceChildren();
    function el(tag, cls, text, parent) {
      const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined && text !== null) e.textContent = String(text); if (parent) parent.append(e); return e;
    }
    function listen(target, name, fn, opts) { target.addEventListener(name, fn, opts); listeners.push(() => target.removeEventListener(name, fn, opts)); }
    function button(text, parent, fn, cls) { const b = el('button', 'fp-button' + (cls ? ' ' + cls : ''), text, parent); b.type = 'button'; listen(b, 'click', fn); return b; }
    function money(value, signed) {
      if (state.hidden) return '••••';
      if (!Number.isFinite(value)) return '—';
      const abs = Math.abs(value), sign = value < 0 ? '−' : signed && value > 0 ? '+' : '';
      const unit = abs >= 1e7 ? ' Cr' : abs >= 1e5 ? ' L' : '';
      return sign + '₹' + (abs / (unit === ' Cr' ? 1e7 : unit === ' L' ? 1e5 : 1)).toLocaleString('en-IN', { maximumFractionDigits: unit ? 2 : 0 }) + unit;
    }
    function date(value) {
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(value || '')) return '—';
      const [y, m] = value.split('-').map(Number); return new Date(y, m - 1, 1).toLocaleDateString('en-IN', { month: 'short', year: 'numeric' });
    }
    function age(value) { return Number.isFinite(value) ? value.toLocaleString('en-IN', { maximumFractionDigits: 1 }) : '—'; }
    function status(value) { return value === 'cash-deficit' ? 'Spending exceeds income in this scenario' : value === 'not-reached' ? 'Not reached by 75' : 'All goals covered'; }
    function dateMove(a, b) {
      if (!a || !b) return a ? 'Now reached' : b ? 'No longer reached' : 'Not reached';
      const parts = s => { const p = s.split('-').map(Number); return p[0] * 12 + p[1]; };
      const n = parts(a) - parts(b); return n ? Math.abs(n) + ' month' + (Math.abs(n) === 1 ? '' : 's') + (n > 0 ? ' later' : ' earlier') : 'Date unchanged';
    }
    function label(c) { const p = result ? result.inputs : state.inputs; return c.label.replaceAll('{now}', p.cityNow).replaceAll('{retire}', p.cityRetire); }
    function controlValue(c, value) { return c.unit === 'money' ? money(value) : c.unit === 'pct' ? (value * 100).toLocaleString('en-IN', { maximumFractionDigits: 2 }) + '%' : value + (c.unit === 'percent' ? '%' : ' ' + c.unit); }
    function scrubLive() { for (const key of state.live) delete state.overrides[key]; }
    function effective() { return { ...state.inputs, ...state.overrides }; }
    const wrap = el('div', 'fp-wrap', null, root);
    const intro = el('div', 'fp-intro', null, wrap), introText = el('div', '', null, intro);
    el('div', 'fp-eyebrow', 'Your financial independence plan', introText); el('h1', '', 'Make room for living.', introText);
    el('p', '', 'One working chapter. One on your terms. Explore what it takes to get from here to there.', introText);
    const badge = el('span', 'fp-badge', '', intro);
    const hero = el('section', 'fp-hero', null, wrap); hero.setAttribute('aria-label', 'Retirement journey and inflation assumptions');
    const journey = el('div', 'fp-journey', null, hero), metrics = el('div', 'fp-metrics', null, journey);
    function metric(title) { const box = el('div', '', null, metrics); el('div', 'fp-metric-label', title, box); return { value: el('div', 'fp-metric-value', '', box), note: el('div', 'fp-metric-note', '', box) }; }
    const ageMetric = metric('Retire at age'), corpusMetric = metric('In today’s money'), successMetric = metric('Success rate');
    const statusLine = el('div', 'fp-status', '', journey); statusLine.setAttribute('role', 'status'); statusLine.setAttribute('aria-live', 'polite');
    const stage = el('div', 'fp-stage', null, journey);
    const captions = el('div', 'fp-scene-caption', null, journey), workCaption = el('span', '', '', captions), retireCaption = el('span', '', '', captions);
    const scrubber = el('div', 'fp-scrubber', null, journey), scrubHead = el('div', 'fp-scrub-head', null, scrubber);
    const timeLabel = el('span', 'fp-small', '', scrubHead);
    const playButton = button('▶ Play journey', scrubHead, () => { if (playing) stop(); else start(); }, 'fp-stage-button');
    const timeRange = el('input', '', null, scrubber); timeRange.type = 'range'; timeRange.min = '0'; timeRange.step = '1'; timeRange.setAttribute('aria-label', 'Journey timeline');
    listen(timeRange, 'input', () => { stop(); setTime(Number(timeRange.value)); });
    const timeEnds = el('div', 'fp-time-labels', null, scrubber), timeStart = el('span', '', '', timeEnds), timeEnd = el('span', '', '', timeEnds);
    const inflation = el('aside', 'fp-inflation', null, hero); el('div', 'fp-eyebrow', 'The inflation effect', inflation); el('h2', '', 'Small shifts. Big ripples.', inflation);
    el('p', '', 'Move an assumption. Watch your next chapter move with it.', inflation);
    const inflationControls = el('div', 'fp-inflation-controls', null, inflation);
    const livingNote = el('div', 'fp-living-note', '', inflation), delta = el('div', 'fp-delta', '', inflation); delta.setAttribute('aria-live', 'polite');
    function section(title, subtitle, parent) {
      const s = el('section', 'fp-section', null, parent || wrap), head = el('div', 'fp-section-head', null, s), text = el('div', '', null, head);
      el('h2', '', title, text); if (subtitle) el('p', '', subtitle, text); return { section: s, head };
    }
    const potsSection = section('A pot for every goal.', 'A purpose for every rupee, in today’s purchasing power.');
    const potsGrid = el('div', 'fp-pots', null, potsSection.section), today = el('div', 'fp-today', null, potsSection.section);
    const potCards = new Map();
    const scene = global.FirePlanScene.mount(stage, { onSelect(key) { potCards.forEach((card, k) => card.classList.toggle('fp-selected', k === key)); } });
    const chartSection = section('A life, in two chapters.', 'Build your assets while working. Explore the range of outcomes after retirement.');
    const legend = el('div', 'fp-legend', null, chartSection.head);
    [['Assets / median', '--accent'], ['Required corpus', '--coral'], ['10th–90th percentile', '--lavender']].forEach(([name, color]) => { const item = el('span', '', null, legend); el('i', 'fp-dot', '', item).style.background = 'var(' + color + ')'; el('span', '', name, item); });
    const chartPanel = el('div', 'fp-panel', null, chartSection.section), chart = document.createElementNS(NS, 'svg'); chart.classList.add('fp-chart'); chart.setAttribute('role', 'img'); chart.setAttribute('aria-label', 'Assets and required corpus while working, and retirement outcome range. Use arrow keys or touch to explore.'); chart.tabIndex = 0; chartPanel.append(chart);
    const readout = el('div', 'fp-chart-readout', '', chartPanel); readout.setAttribute('aria-live', 'off');
    el('p', 'fp-small fp-muted', 'Age along the horizontal axis · today’s money (general inflation removed) · shaded range is the 10th–90th percentile, clipped at the top, not a guarantee.', chartPanel);
    let chartGeometry, marker;
    const bottom = el('div', 'fp-two-column', null, wrap);
    const scenarioSection = section('More ways to get there.', 'Work a little. Add an income. Choose your place.', bottom); const scenarioPanel = el('div', 'fp-panel', null, scenarioSection.section);
    const toggles = el('div', 'fp-toggles', null, scenarioPanel);
    [['usePartTime', 'Part-time work'], ['usePassive', 'Passive income'], ['stayPut', 'Stay in work city']].forEach(([key, title]) => {
      const b = button(title, toggles, () => { if (state.live.includes(key)) return; state.overrides[key] = !effective()[key]; changed(); }, 'fp-toggle'); toggleButtons.push({ key, b, title });
    });
    const scenarioAxis = el('div', 'fp-scenario-axis', null, scenarioPanel), scenarioList = el('div', '', null, scenarioPanel);
    el('p', 'fp-small fp-muted', 'Retirement age on a shared axis · corpus in today’s money', scenarioPanel);
    const guessSection = section('Guesses to check.', 'A useful plan starts with honest assumptions.', bottom), guessPanel = el('div', 'fp-panel', null, guessSection.section), guessGrid = el('div', 'fp-guess-grid', null, guessPanel);
    const groups = { inflation: inflationControls, guesses: guessGrid };
    [['money', 'Money in & money out'], ['work', 'Work & passive income'], ['returns', 'Returns & confidence']].forEach(([key, title]) => { const d = el('details', 'fp-details', null, guessPanel); el('summary', '', title, d); groups[key] = el('div', 'fp-guess-grid', null, d); });
    function createControl(c) {
      const container = el('div', 'fp-control', null, groups[c.group] || guessGrid), head = el('div', 'fp-control-head', null, container);
      const text = el('label', '', '', head); text.htmlFor = id + c.key;
      const name = el('span', '', '', text), flag = el('span', 'fp-badge', '', text), out = el('output', 'fp-control-output', '', head); out.htmlFor = id + c.key;
      const input = el('input', '', null, container); input.id = id + c.key; input.type = 'range'; input.min = c.min; input.max = c.max; input.step = c.step;
      const limits = el('div', 'fp-control-limits', null, container), min = el('span', '', '', limits), max = el('span', '', '', limits);
      listen(input, 'input', () => {
        if (state.live.includes(c.key)) return;
        const value = Number(input.value); state.overrides[c.key] = value; out.textContent = controlValue(c, value); input.setAttribute('aria-valuetext', state.hidden && c.unit === 'money' ? 'Amount hidden' : controlValue(c, value));
        flag.textContent = c.guess ? 'Yours' : ''; flag.hidden = !c.guess; changed();
      });
      controls.push({ c, input, out, name, flag, min, max });
    }
    model.CONTROLS.forEach(createControl);
    button('Reset to saved plan', guessPanel, () => { clearTimeout(timer); state.overrides = {}; onChange({}); calculate(false); }, 'fp-reset');
    const monthlyPanel = el('section', 'fp-panel fp-monthly', null, wrap);
    const method = el('section', 'fp-method', null, wrap); el('h3', '', 'How this is worked out', method);
    const methodText = el('p', '', '', method);
    const footer = el('footer', 'fp-footer', null, wrap); el('span', '', 'A little clarity for a bigger life.', footer); el('span', '', 'Built to explore. Yours to question.', footer);
    const error = el('p', 'fp-small', '', wrap); error.setAttribute('role', 'alert'); error.hidden = true;
    function changed() {
      scrubLive(); onChange({ ...state.overrides }); clearTimeout(timer); statusLine.textContent = 'Updating your projection…';
      timer = setTimeout(() => calculate(false), 60);
    }
    function calculate(resetSaved) {
      if (dead) return;
      try {
        scrubLive(); if (!saved || resetSaved) saved = model.compute(state.inputs);
        result = Object.keys(state.overrides).length ? model.compute(effective()) : saved;
        error.hidden = true; index = Math.min(index, result.series.length - 1); render();
      } catch (e) { error.hidden = false; error.textContent = 'The projection could not be updated. Check the supplied inputs and try again.'; statusLine.textContent = 'Projection unavailable'; }
    }
    function renderControls() {
      controls.forEach(({ c, input, out, name, flag, min, max }) => {
        const value = result.inputs[c.key], live = state.live.includes(c.key), yours = Object.hasOwn(state.overrides, c.key);
        name.textContent = label(c); input.value = value; input.disabled = live; out.textContent = controlValue(c, value);
        input.setAttribute('aria-valuetext', state.hidden && c.unit === 'money' ? 'Amount hidden' : controlValue(c, value));
        flag.textContent = live ? 'Live' : c.guess ? yours ? 'Yours' : 'Guess' : ''; flag.hidden = !live && !c.guess;
        min.textContent = controlValue(c, c.min); max.textContent = controlValue(c, c.max);
      });
      toggleButtons.forEach(({ key, b, title }) => { const live = state.live.includes(key); b.setAttribute('aria-pressed', String(result.inputs[key])); b.disabled = live; b.textContent = (key === 'stayPut' ? 'Stay in ' + result.inputs.cityNow : title) + (live ? ' · Live' : ''); });
    }
    const notes = { living: 'Everyday life, with room to breathe.', education: 'School and college, when they’re needed.', health: 'Cover, care and a health buffer.', emergency: 'A cushion for the unexpected.', house: 'A home for the next chapter.', other: 'Open goals from your records.' };
    function renderPots() {
      potsGrid.replaceChildren(); potCards.clear();
      result.corpus.pots.forEach(p => {
        const card = el('article', 'fp-pot-card', null, potsGrid); potCards.set(p.key, card);
        const title = el('h3', '', null, card); el('i', 'fp-dot', '', title).style.background = 'var(--' + p.key + ')'; el('span', '', p.label, title);
        el('div', 'fp-pot-amount', money(p.today), card); el('div', 'fp-small fp-muted', 'in today’s money', card);
        el('div', 'fp-pot-future', money(p.future) + (result.retire ? ' at retirement' : ' at projection endpoint'), card);
        const share = result.corpus.today > 0 ? p.today / result.corpus.today : 0;
        const track = el('div', 'fp-share-track', null, card), fill = el('div', 'fp-share-fill', null, track); fill.style.width = (state.hidden ? 20 : Math.max(0, Math.min(100, share * 100))) + '%'; fill.style.background = 'var(--' + p.key + ')';
        el('div', 'fp-small fp-muted', state.hidden ? 'Share hidden' : (share * 100).toFixed(1) + '% of your plan', card);
        el('p', 'fp-pot-note', p.note || notes[p.key], card);
      });
      today.replaceChildren(); el('span', '', 'If you retired today, the model requires ', today); el('strong', '', money(result.ifRetiredToday), today); el('span', '', ' · current assets ' + money(result.assetsNow), today);
    }
    function svg(tag, attrs, text) { const e = document.createElementNS(NS, tag); for (const [k, v] of Object.entries(attrs || {})) e.setAttribute(k, v); if (text !== undefined) e.textContent = text; chart.append(e); return e; }
    function todayRow(r) {
      const f = Math.pow(1 + result.inputs.inflCpi, r.month / 12), out = { ...r };
      for (const k of ['assets', 'required', 'p10', 'p50', 'p90']) if (Number.isFinite(r[k])) out[k] = r[k] / f;
      return out;
    }
    function drawChart() {
      if (!result) return;
      chart.replaceChildren(); const width = Math.max(280, chart.clientWidth), height = chart.clientHeight || 300; chart.setAttribute('viewBox', `0 0 ${width} ${height}`);
      const left = state.hidden ? 37 : 60, right = width - 17, top = 39, bottom = height - 34;
      const rows = result.series.map(todayRow), first = rows[0], last = rows[rows.length - 1];
      // The top of the scale follows the plan and its median; the luckiest paths are clipped.
      const max = 1.15 * Math.max(1, result.corpus.today, ...rows.flatMap(r => [r.assets, r.required || 0]));
      const x = r => left + (r.month - first.month) / Math.max(1, last.month - first.month) * (right - left);
      const y = value => bottom - Math.min(1, Math.max(0, value) / max) * (bottom - top);
      const work = rows.filter(r => r.phase === 'work'), retired = rows.filter(r => r.phase === 'retired'), transition = x(work[work.length - 1]);
      svg('rect', { x: left, y: top, width: Math.max(0, transition - left), height: bottom - top, fill: colors['accent-soft'], opacity: '.65' });
      svg('rect', { x: transition, y: top, width: right - transition, height: bottom - top, fill: colors.lavender, opacity: '.07' });
      const short = (s, maxChars) => s.length > maxChars ? s.slice(0, maxChars - 1) + '…' : s;
      svg('text', { x: left, y: 18, fill: colors.muted }, short(result.inputs.cityNow, width < 500 ? 16 : 28) + ' · work');
      if (retired.length) svg('text', { x: right, y: 18, fill: colors.muted, 'text-anchor': 'end' }, short(result.inputs.stayPut ? result.inputs.cityNow : result.inputs.cityRetire, width < 500 ? 16 : 28) + ' · retire');
      for (let i = 0; i <= 4; i++) {
        const amount = max * i / 4, yy = y(amount);
        svg('line', { x1: left, x2: right, y1: yy, y2: yy, stroke: colors.line, 'stroke-dasharray': '3 5' });
        svg('text', { x: left - 8, y: yy + 4, fill: colors.muted, 'text-anchor': 'end' }, money(amount));
      }
      for (let i = 0; i <= 4; i++) { const idx = Math.round((rows.length - 1) * i / 4), row = rows[idx]; svg('text', { x: x(row), y: height - 10, fill: colors.muted, 'text-anchor': 'middle' }, age(row.age)); }
      const path = (points, key) => points.map((r, i) => (i ? 'L' : 'M') + x(r).toFixed(2) + ',' + y(r[key]).toFixed(2)).join(' ');
      if (retired.length) {
        const fan = path(retired, 'p90') + ' ' + [...retired].reverse().map(r => 'L' + x(r).toFixed(2) + ',' + y(r.p10).toFixed(2)).join(' ') + ' Z';
        svg('path', { d: fan, fill: colors.lavender, opacity: '.26' });
        svg('path', { d: path([{ ...work[work.length - 1], p50: work[work.length - 1].assets }, ...retired], 'p50'), fill: 'none', stroke: colors.accent, 'stroke-width': 2.5 });
      }
      svg('path', { d: path(work, 'assets'), fill: 'none', stroke: colors.accent, 'stroke-width': 2.5 });
      svg('path', { d: path(work, 'required'), fill: 'none', stroke: colors.coral, 'stroke-width': 2, 'stroke-dasharray': '6 5' });
      if (retired.length) svg('line', { x1: transition, x2: transition, y1: top, y2: bottom, stroke: colors.lavender, 'stroke-dasharray': '4 4' });
      marker = svg('line', { x1: x(rows[index]), x2: x(rows[index]), y1: top, y2: bottom, stroke: colors.ink, 'stroke-width': 1.5 });
      chartGeometry = { left, right, x, rows }; updateReadout();
    }
    function updateReadout() {
      if (!result.series[index]) return; const row = todayRow(result.series[index]);
      if (marker && chartGeometry) { const x = chartGeometry.x(row); marker.setAttribute('x1', x); marker.setAttribute('x2', x); }
      readout.replaceChildren();
      const texts = [date(row.date) + ' · age ' + age(row.age), row.phase === 'work' ? 'Working' : 'Retired', (row.phase === 'work' ? 'Assets ' : 'Median ') + money(row.assets)];
      if (row.phase === 'work') texts.push('Required ' + money(row.required)); else texts.push('10–90% range ' + money(row.p10) + ' – ' + money(row.p90));
      texts.forEach(text => el('span', '', text, readout));
      timeLabel.textContent = date(row.date) + ' · age ' + age(row.age); timeRange.value = index; timeRange.setAttribute('aria-valuetext', timeLabel.textContent + ', ' + (row.phase === 'work' ? 'working' : 'retired'));
    }
    function setTime(value) { if (!result) return; index = Math.max(0, Math.min(result.series.length - 1, Math.round(value))); updateReadout(); scene.setIndex(index); }
    function chartPointer(e) { if (!chartGeometry) return; const rect = chart.getBoundingClientRect(), x = e.clientX - rect.left, g = chartGeometry; let closest = 0, distance = Infinity; g.rows.forEach((r, i) => { const d = Math.abs(g.x(r) - x); if (d < distance) { closest = i; distance = d; } }); stop(); setTime(closest); }
    listen(chart, 'pointermove', e => { if (e.pointerType !== 'touch' || e.buttons) chartPointer(e); }); listen(chart, 'pointerdown', chartPointer);
    listen(chart, 'keydown', e => { if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) { e.preventDefault(); stop(); setTime(e.key === 'Home' ? 0 : e.key === 'End' ? result.series.length - 1 : index + (e.key === 'ArrowRight' ? 1 : -1)); } });
    function renderScenarios() {
      scenarioAxis.replaceChildren(); scenarioList.replaceChildren(); const minimum = Math.min(result.inputs.age, ...result.scenarios.filter(s => s.age !== null).map(s => s.age)), maximum = Math.max(75, minimum + 1);
      [minimum, (minimum + maximum) / 2, maximum].forEach(a => el('span', '', age(a), scenarioAxis));
      result.scenarios.forEach(s => {
        const row = el('div', 'fp-scenario', null, scenarioList); el('span', '', s.label, row);
        if (s.age !== null) { const track = el('div', 'fp-scenario-track', null, row), mark = el('span', 'fp-scenario-mark', age(s.age), track); mark.style.left = ((s.age - minimum) / (maximum - minimum) * 100) + '%'; mark.setAttribute('aria-label', 'Retirement age ' + age(s.age) + ', ' + date(s.date)); }
        else el('span', 'fp-scenario-status', status(s.status), row);
        el('span', 'fp-scenario-money', money(s.corpusToday), row);
      });
    }
    let monthlyCleanup = [];
    function renderMonthly() {
      monthlyCleanup.forEach(fn => fn()); monthlyCleanup = []; monthlyPanel.replaceChildren(); const m = state.monthly; monthlyPanel.hidden = !m; if (!m) return;
      el('h2', '', m.title || 'Monthly link', monthlyPanel); if (m.note) el('p', 'fp-small fp-muted', m.note, monthlyPanel);
      const rows = [...(m.rows || [])].sort((a, b) => String(b.month).localeCompare(String(a.month)));
      if (rows.length) {
        const table = el('table', '', null, monthlyPanel); const caption = el('caption', 'fp-sr-only', 'Monthly snapshots, newest first', table); caption.textContent = 'Monthly snapshots, newest first';
        const tr = el('tr', '', null, el('thead', '', null, table)); ['Month', 'Retirement', 'Date moved', 'Corpus today', 'Assets'].forEach(t => { const th = el('th', '', t, tr); th.scope = 'col'; });
        const body = el('tbody', '', null, table);
        rows.forEach((r, i) => { const row = el('tr', '', null, body); [date(r.month), r.retireDate ? date(r.retireDate) : 'Not reached', i + 1 < rows.length ? dateMove(r.retireDate, rows[i + 1].retireDate) : 'First snapshot', money(r.corpusToday), money(r.assets)].forEach(t => el('td', '', t, row)); });
      } else el('p', 'fp-empty', 'No monthly snapshots yet. Your next chapter starts here.', monthlyPanel);
      const area = el('div', 'fp-actions', null, monthlyPanel);
      if (m.href) {
        try { const u = new URL(m.href, document.baseURI); if (['https:', 'http:', 'file:'].includes(u.protocol)) { const a = el('a', '', m.linkText || 'Open monthly view', area); a.href = u.href; a.rel = 'noopener noreferrer'; } } catch (_) { /* Invalid links are not actionable. */ }
      }
      (m.actions || []).forEach(action => {
        const b = el('button', 'fp-button', action.label || 'Open', area); b.type = 'button';
        const feedback = el('span', 'fp-small fp-muted', '', area); feedback.setAttribute('role', 'status');
        let file;
        const handler = async () => {
          if (action.accept) file.click();
          else if (typeof action.onClick === 'function') { try { await action.onClick(); } catch (_) { feedback.textContent = 'Action could not be completed. Please try again.'; } }
        };
        if (action.accept) {
          file = el('input', '', null, area); file.type = 'file'; file.accept = action.accept; file.hidden = true;
          file.addEventListener('change', async () => { const selected = file.files[0]; if (!selected) return; try { const content = await selected.text(); if (!dead && typeof action.onFile === 'function') await action.onFile(content); feedback.textContent = 'File read.'; } catch (_) { feedback.textContent = 'File could not be read. Please try again.'; } file.value = ''; });
        }
        b.addEventListener('click', handler); monthlyCleanup.push(() => b.removeEventListener('click', handler));
      });
    }
    function render() {
      if (!result || dead) return;
      badge.textContent = state.badge; badge.hidden = !state.badge;
      const p = result.inputs, mix = (e, d) => [e, d, 1 - e - d].map(v => Math.round(v * 100)).join('/');
      methodText.textContent = 'Equity/debt/gold is ' + mix(p.workEquity, p.workDebt) + ' while working and ' + mix(p.retireEquity, p.retireDebt) + ' in retirement. NPS stays locked until 60. Working years use steady returns; retirement is sized with 1,000 randomised return paths to age ' + p.planAge + '. “Today’s money” removes general inflation, so raising only that rate can shrink the figure even as the date moves later. Taxes are not modelled. This is a projection, not financial advice.';
      ageMetric.value.textContent = result.retire ? age(result.retire.age) : '—'; ageMetric.note.textContent = result.retire ? date(result.retire.date) : 'No funded date';
      corpusMetric.value.textContent = money(result.corpus.today); corpusMetric.note.textContent = result.retire ? 'your corpus across every goal' : 'at projection endpoint';
      successMetric.value.textContent = result.successRate === null ? '—' : (result.successRate * 100).toFixed(1) + '%'; successMetric.note.textContent = '1,000 modelled paths';
      statusLine.textContent = status(result.status) + (result.status === 'funded' ? ' · a projection, not a promise' : '');
      workCaption.textContent = result.inputs.cityNow + ' · now → retirement'; retireCaption.textContent = (result.inputs.stayPut ? result.inputs.cityNow : result.inputs.cityRetire) + ' · retirement → age ' + result.inputs.planAge;
      timeStart.textContent = 'Now · age ' + age(result.inputs.age); timeEnd.textContent = 'Age ' + age(result.series[result.series.length - 1].age); timeRange.max = result.series.length - 1;
      livingNote.textContent = result.inputs.cityRetire + ' living: ' + money(result.inputs.retireMonthly) + ' / month today';
      delta.textContent = money(result.corpus.today - saved.corpus.today, true) + ' · ' + dateMove(result.retire && result.retire.date, saved.retire && saved.retire.date) + ' vs saved plan';
      renderControls(); renderPots(); drawChart(); renderScenarios(); renderMonthly(); scene.update({ result, hidden: state.hidden, index });
    }
    function palette() {
      const style = getComputedStyle(root); ['ink', 'muted', 'line', 'accent', 'accent-soft', 'coral', 'lavender'].forEach(k => { colors[k] = style.getPropertyValue('--' + k).trim(); });
      drawChart();
    }
    function stop() { playing = false; cancelAnimationFrame(playFrame); playFrame = 0; playButton.textContent = motion.matches ? 'Next year →' : '▶ Play journey'; playButton.setAttribute('aria-pressed', 'false'); }
    function tick(now) {
      playFrame = 0; if (!playing || dead || document.hidden || !stageVisible) return;
      if (now - lastTick > 650) { lastTick = now; if (index >= result.series.length - 1) { stop(); return; } setTime(index + 1); }
      playFrame = requestAnimationFrame(tick);
    }
    function start() {
      if (motion.matches) { setTime(index >= result.series.length - 1 ? 0 : index + 1); return; }
      if (index >= result.series.length - 1) setTime(0); playing = true; lastTick = performance.now(); playButton.textContent = 'Ⅱ Pause journey'; playButton.setAttribute('aria-pressed', 'true'); playFrame = requestAnimationFrame(tick);
    }
    function resume() { if (document.hidden || !stageVisible) { cancelAnimationFrame(playFrame); playFrame = 0; } else if (playing && !playFrame) { lastTick = performance.now(); playFrame = requestAnimationFrame(tick); } }
    const observer = new MutationObserver(palette); observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    const resize = new ResizeObserver(drawChart); resize.observe(chart);
    const intersection = new IntersectionObserver(entries => { stageVisible = entries[0].isIntersecting; resume(); }); intersection.observe(stage);
    listen(document, 'visibilitychange', resume); listen(motion, 'change', stop);
    palette(); scrubLive(); calculate(true); stop();
    return {
      update(patch) {
        if (dead || !patch) return;
        clearTimeout(timer); const recomputeSaved = Object.hasOwn(patch, 'inputs');
        if (recomputeSaved) state.inputs = { ...model.DEFAULTS, ...patch.inputs };
        for (const key of ['overrides', 'live', 'badge', 'hidden', 'monthly']) if (Object.hasOwn(patch, key)) state[key] = key === 'overrides' ? { ...patch[key] } : patch[key];
        state.live = state.live || []; scrubLive(); calculate(recomputeSaved);
      },
      destroy() { if (dead) return; dead = true; clearTimeout(timer); stop(); observer.disconnect(); resize.disconnect(); intersection.disconnect(); listeners.forEach(fn => fn()); monthlyCleanup.forEach(fn => fn()); scene.destroy(); root.replaceChildren(); root.classList.remove('fp-root'); }
    };
  }
  global.FirePlanUI = { mount };
})(globalThis);
