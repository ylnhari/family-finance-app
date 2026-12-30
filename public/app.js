/* Family Finance — app logic. No personal data lives in this file. */
"use strict";

let DB = null;            // the whole data document
let dataRevision = null;  // server ETag for optimistic whole-document saves
let currentPage = "dashboard";
let saveTimer = null;
let incomeYear = null;          // null = auto-select latest year per earner
let hideValues = localStorage.getItem("ffa_hideValues") === "1";

/* ================= persistence ================= */
async function loadDB() {
  const r = await fetch("/api/data");
  if (!r.ok) throw new Error((await r.json()).error || r.status);
  dataRevision = r.headers.get("ETag");
  if (!dataRevision) throw new Error("Server did not provide a data version");
  DB = await r.json();
  savedCount = editCount;   // what is on screen is now what is saved
  migrate();
}
function migrate() {
  DB.settings = DB.settings || {};
  const d = { persons: [], locations: [], currency: "INR", locale: "en-IN", appName: "Family Finance" };
  for (const k in d) if (DB.settings[k] === undefined) DB.settings[k] = d[k];
  DB.income = DB.income || { persons: [] };
  for (const k of ["expenses","monthlyInvestments","portfolio","gold","loans","goals","cards","documents","ledgers","snapshots","fireHistory"])
    DB[k] = Array.isArray(DB[k]) ? DB[k] : [];
  DB.settings.homeWidgets = normalizeHomeWidgets(DB.settings.homeWidgets);
  DB.settings.fire = FireModel.normalizeFireSettings(DB.settings.fire);

  /* ---- predefined value lists (seeded once from existing data) ---- */
  DB.settings.predefined = DB.settings.predefined || {};
  const P = DB.settings.predefined;
  const seed = (key, vals, defaults) => {
    if (!Array.isArray(P[key])) P[key] = [];
    [...(defaults || []), ...vals].forEach(v => { v = (v || "").trim(); if (v && !P[key].includes(v)) P[key].push(v); });
  };
  seed("expenseGroups", DB.expenses.map(e => e.group));
  if (!P.expenseCategories || typeof P.expenseCategories !== "object") P.expenseCategories = {};
  DB.expenses.forEach(e => {
    const g = (e.group || "Other").trim();
    P.expenseCategories[g] = P.expenseCategories[g] || [];
    if (e.category && !P.expenseCategories[g].includes(e.category)) P.expenseCategories[g].push(e.category);
  });
  seed("locations", [...(DB.settings.locations || []), ...DB.expenses.map(e => e.location)]);
  seed("investmentInstruments", DB.monthlyInvestments.map(i => i.category), ["PF", "NPS", "MF SIP", "Gold Scheme", "RD"]);
  seed("assetClasses", DB.portfolio.map(p => p.subCategory), ["Equity", "Debt", "Fixed", "Real estate", "Liquidity", "Gold", "Other"]);
  seed("assetNames", DB.portfolio.map(p => p.category));
  seed("goalTypes", DB.goals.map(g => g.type), ["Car", "Home", "Family Function", "Travel", "Education"]);
  seed("banks", DB.cards.map(c => c.bank));
  seed("cardTypes", DB.cards.map(c => c.type), ["Credit", "Debit", "Credit Virtual", "Debit Virtual", "Food Card", "Priority Pass", "Other"]);
  seed("networks", DB.cards.map(c => c.variant), ["VISA", "MasterCard", "RuPay", "AmEx"]);
  seed("lenders", DB.loans.map(L => L.lender));
  /* instruments for the Lending page = your card names + any savings accounts already used */
  seed("ledgerInstruments",
    DB.cards.map(c => c.name).concat((DB.ledgers || []).flatMap(L => (L.transactions || []).map(t => t.instrument))),
    ["ICICI Savings", "IDFC Savings", "HDFC Savings", "Jupiter", "Cash / UPI"]);
  seed("incomeComponents",
    (DB.income.persons || []).flatMap(p =>
      (p.salaryYears || []).flatMap(yr => (yr.components || []).map(c => c.component))
      .concat((p.components || p.gross || []).map(c => c.component))),
    ["BASIC SALARY", "HOUSE RENT ALLOWANCE", "PERSONAL ALLOWANCE", "BONUS", "EMPLOYER PF", "EMPLOYER NPS", "SPECIAL ALLOWANCE"]);
  seed("deductionComponents",
    (DB.income.persons || []).flatMap(p =>
      (p.salaryYears || []).flatMap(yr => (yr.deductions || []).map(c => c.component))
      .concat((p.deductions || []).map(c => c.component))),
    ["INCOME TAX (TDS)", "EMPLOYEE PF", "PROFESSIONAL TAX", "EMPLOYEE NPS"]);

  /* which extra dimension each expense section tracks: location | person | none */
  if (!P.expenseGroupMeta || typeof P.expenseGroupMeta !== "object") P.expenseGroupMeta = {};
  P.expenseGroups.forEach(g => {
    if (!P.expenseGroupMeta[g]) {
      const items = DB.expenses.filter(e => (e.group || "Other") === g);
      P.expenseGroupMeta[g] = { dim: items.some(e => e.location) ? "location" : items.some(e => e.person) ? "person" : "none" };
    }
    if (!P.expenseGroupMeta[g].kind) {
      P.expenseGroupMeta[g].kind = isExternalHelpGroup(g) ? "externalHelp" : "expense";
    }
  });

  /* ---- schema migrations for new fields ---- */
  DB.settings.personMeta = DB.settings.personMeta || {};   // { name: { dob: "YYYY-MM-DD" } }
  DB.portfolio.forEach(p => { if (p.maturityAge === undefined) p.maturityAge = null; });
  DB.loans.forEach(L => { if (!L.prepayments) L.prepayments = []; });
  /* ledgers: ensure each person has a transactions array and each row has the newer fields */
  DB.ledgers.forEach(L => {
    L.transactions = L.transactions || [];
    L.transactions.forEach(t => {
      if (t.cashbackMode === undefined) t.cashbackMode = "fixed";
      if (t.cashback === undefined) t.cashback = 0;
      if (t.extraCharges === undefined) t.extraCharges = 0;
      if (t.cancelled === undefined) t.cancelled = false;
      if (t.instrument === undefined) t.instrument = "";
      if (t.notes === undefined) t.notes = "";
    });
  });
  DB.gold.forEach(g => { if (g.purchasePrice === undefined) g.purchasePrice = null; });
  DB.goals.forEach(g => {
    if (g.currentMarketValue === undefined) g.currentMarketValue = null;
    if (g.lastPriceFetch === undefined) g.lastPriceFetch = null;
    if (g.savedSoFar === undefined) g.savedSoFar = null;
  });

  /* ---- income schema v2: flatten gross/ctc/inHand into components array ---- */
  (DB.income.persons || []).forEach(p => {
    if (p.components || p.salaryYears) return;
    const gross = p.gross || [], ctc = p.ctc || [], ded = p.deductions || [], inHand = p.inHand || [];
    const grossNames = new Set(gross.map(c => (c.component || "").trim().toUpperCase()));
    p.components = gross.map(c => ({ component: c.component, amount: num(c.amount), scope: "gross" }))
      .concat(ctc.filter(c => !grossNames.has((c.component || "").trim().toUpperCase()))
        .map(c => ({ component: c.component, amount: num(c.amount), scope: "ctc" })));
    p.deductions = ded.map(c => ({ component: c.component, amount: num(c.amount) }));
    const grossTot = gross.reduce((s, c) => s + num(c.amount), 0);
    const dedTot = p.deductions.reduce((s, c) => s + num(c.amount), 0);
    const ihTot = inHand.reduce((s, c) => s + num(c.amount), 0);
    const gap = grossTot - dedTot - ihTot;
    if (ihTot && gap > 1) p.deductions.push({ component: "Other deductions (derived)", amount: Math.round(gap) });
    delete p.ctc; delete p.gross; delete p.inHand;
  });
  /* ---- income schema v3: wrap components/deductions into salaryYears array ---- */
  (DB.income.persons || []).forEach(p => {
    if (p.salaryYears) return;
    const curYear = new Date().getFullYear();
    p.salaryYears = [{
      year: curYear,
      components: p.components || [],
      deductions: p.deductions || [],
      variablePctEligible: 0,
      variablePctEarned: null,
      oneTimeBonus: 0
    }];
    delete p.components;
    delete p.deductions;
  });
}

/* ---- predefined-list helpers ---- */
function predList(key) {
  const P = DB.settings.predefined;
  if (key === "persons") return DB.settings.persons;
  if (key.startsWith("expenseCategories:")) {
    const g = key.slice("expenseCategories:".length);
    return P.expenseCategories[g] = P.expenseCategories[g] || [];
  }
  return P[key] = P[key] || [];
}
function addPred(key, val) {
  val = (val || "").trim();
  if (!val) return;
  const l = predList(key);
  if (!l.includes(val)) l.push(val);
}
let editCount = 0, savedCount = 0;   // edits made, and edits the server has confirmed
function save(immediate) {
  editCount++;
  setSaveStatus("saving");
  clearTimeout(saveTimer);
  saveTimer = setTimeout(doSave, immediate ? 0 : 600);
}
let saveChain = Promise.resolve();
/* One write at a time: two in flight would share a data version and the second be refused. */
function doSave() {
  saveChain = saveChain.then(writeData);
  return saveChain;
}
/* Resolves false when an edit could not be written, so nothing overwrites or reloads over it. */
function flushPendingSave() {
  clearTimeout(saveTimer);
  return saveChain
    .then(() => (editCount > savedCount ? doSave() : null))
    .then(() => savedCount >= editCount);
}
async function writeData() {
  const covers = editCount;
  try {
    if (!dataRevision) throw new Error("Data version unavailable; reload before saving");
    const snapRes = recordMonthlySnapshot(DB.snapshots, DB, new Date(), MAX_SNAPSHOTS);
    DB.fireHistory = FireModel.recordFireHistory(DB).history;
    const payload = snapRes.appended ? { ...DB, snapshots: snapRes.snapshots } : DB;
    const r = await fetch("/api/data", {
      method: "PUT",
      headers: { "Content-Type": "application/json", "If-Match": dataRevision },
      body: JSON.stringify(payload)
    });
    const j = await r.json();
    if (!r.ok) {
      if (r.status === 409 || r.status === 428)
        throw new Error("Data changed in another session. Reload this page before saving.");
      throw new Error(j.error || r.status);
    }
    dataRevision = r.headers.get("ETag");
    if (!dataRevision) throw new Error("Server did not return a data version");
    savedCount = covers;
    if (snapRes.appended) DB.snapshots = snapRes.snapshots;
    DB.settings.lastUpdated = j.lastUpdated;
    setSaveStatus(editCount > covers ? "saving" : "saved");
    el("#lastUpdated").textContent = "Updated " + fmtDateTime(j.lastUpdated);
    if (snapRes.appended && currentPage === "dashboard") render();
  } catch (e) {
    setSaveStatus("error");
    toast("Save failed: " + e.message, true);
  }
}
/* Loan balances fall with time, so a new month needs a record even with no edit. */
function saveIfFireHistoryMoved() {
  if (FireModel.recordFireHistory(DB).changed) save();
}
function setSaveStatus(s) {
  const n = el("#saveStatus");
  n.className = "save-status" + (s === "saving" ? " saving" : s === "error" ? " error" : "");
  n.textContent = s === "saving" ? "Saving…" : s === "error" ? "Save failed!" : "All changes saved";
}

/* ================= utilities ================= */
const el = (q, root) => (root || document).querySelector(q);
const els = (q, root) => [...(root || document).querySelectorAll(q)];
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
/* A value going into an inline handler: a JS string first, then safe for the attribute. */
const jsArg = v => esc(JSON.stringify(String(v ?? "")));
/* A link someone saved: web and mail addresses only; a bare path is fine, other schemes are dead. */
const safeHref = url => {
  const clean = String(url ?? "").replace(/[\u0000-\u0020]/g, "");
  return /^[a-z][a-z0-9+.-]*:/i.test(clean) && !/^(https?|mailto):/i.test(clean) ? "#" : esc(url);
};
/* An amount you can edit in place; only a mask while values are hidden. */
const amountCell = (value, onchange) => `<td class="num">${hideValues ? "••••"
  : `<input class="inline-input" value="${value}" onchange="${onchange}">`}</td>`;
const hiddenAttrs = () => hideValues ? 'type="password" readonly' : 'type="number"';
/* num() and validAmount() live in finance-math.js (loaded first) */
/* small ⓘ tooltip — explains a term/column without cluttering the page (native title) */
const info = t => `<span class="info" title="${esc(t)}">ⓘ</span>`;
/* date of birth helpers (DOB stored in DB.settings.personMeta[name].dob) */
function personDob(name) { return (DB.settings.personMeta && DB.settings.personMeta[name] || {}).dob || null; }
function personBirthYear(name) {
  const d = personDob(name);
  if (!d) return null;
  const m = /^(\d{4})(?:-(\d{2})-(\d{2}))?/.exec(String(d).trim());
  if (m) return parseInt(m[1], 10);
  const y = new Date(d).getFullYear();
  return isFinite(y) ? y : null;
}
function personAge(dob, asOf = new Date()) {
  if (!dob) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(dob).trim());
  if (!m) return null;
  const by = parseInt(m[1], 10), bm = parseInt(m[2], 10), bd = parseInt(m[3], 10);
  const now = asOf instanceof Date ? asOf : new Date(asOf);
  if (isNaN(now)) return null;
  let age = now.getFullYear() - by;
  const mo = now.getMonth() + 1;
  if (mo < bm || (mo === bm && now.getDate() < bd)) age--;
  return age >= 0 ? age : null;
}
const MONTH_ABBR = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/* Day / Month / Year dropdowns — reliable for far-past dates (native date pickers aren't).
   Keyed by the person's index so element ids stay safe regardless of name. */
function dobPickerHTML(i) {
  const dob = personDob(DB.settings.persons[i]) || "";
  const [y, m, d] = dob ? dob.split("-").map(n => parseInt(n, 10)) : ["", "", ""];
  const nowY = new Date().getFullYear();
  const opt = (v, lab, cur) => `<option value="${v}"${String(v) === String(cur) ? " selected" : ""}>${lab}</option>`;
  const days = Array.from({ length: 31 }, (_, k) => opt(k + 1, k + 1, d)).join("");
  const months = MONTH_ABBR.map((mn, k) => opt(k + 1, mn, m)).join("");
  const years = Array.from({ length: nowY - 1929 }, (_, k) => { const yy = nowY - k; return opt(yy, yy, y); }).join("");
  const sel = (id, ph, inner) => `<select id="dob_${id}_${i}" onchange="updPersonDobParts(${i})" style="width:auto;min-width:62px">
    <option value="">${ph}</option>${inner}</select>`;
  return `<div style="display:flex;gap:6px;flex-wrap:wrap">${sel("d", "Day", days)}${sel("m", "Mon", months)}${sel("y", "Year", years)}</div>`;
}
function updPersonDobParts(i) {
  const name = DB.settings.persons[i];
  const d = el("#dob_d_" + i).value, m = el("#dob_m_" + i).value, y = el("#dob_y_" + i).value;
  if (!y && !m && !d) { updPersonDob(name, ""); return; }   // cleared
  if (!y || !m || !d) return;                                // still choosing — wait for all three
  updPersonDob(name, `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`);
}

function fmtMoney(v, compact) {
  if (v === null || v === undefined || isNaN(v)) return "–";
  if (hideValues) return "••••";
  const cur = DB.settings.currency || "INR", loc = DB.settings.locale || "en-IN";
  try {
    return new Intl.NumberFormat(loc, {
      style: "currency", currency: cur, maximumFractionDigits: 0,
      ...(compact ? { notation: "compact", maximumFractionDigits: 2 } : {})
    }).format(v);
  } catch (e) { return cur + " " + Math.round(v).toLocaleString(); }
}
const fmtNum = v => isFinite(v) ? new Intl.NumberFormat(DB.settings.locale || "en-IN", { maximumFractionDigits: 1 }).format(v) : "–";
const fmtPct = v => hideValues ? "•••" : (isFinite(v) ? (v * 100).toFixed(1) + "%" : "–");
function fmtDate(d) {
  if (!d) return "–";
  const dt = new Date(d);
  return isNaN(dt) ? esc(d) : dt.toLocaleDateString(DB.settings.locale || "en-IN", { year: "numeric", month: "short", day: "numeric" });
}
function fmtDateTime(d) {
  if (!d) return "";
  const dt = new Date(d);
  return isNaN(dt) ? "" : dt.toLocaleString(DB.settings.locale || "en-IN", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}
function toast(msg, isErr) {
  const t = document.createElement("div");
  t.className = "toast" + (isErr ? " error" : "");
  t.textContent = msg;
  el("#toastRoot").appendChild(t);
  setTimeout(() => t.remove(), isErr ? 6000 : 2800);
}

/* ================= financial math ================= */
/* calcEMI, outstandingFromEMI, amortSchedule, monthsSince, loanState now live in
   finance-math.js (loaded before app.js) so they can be unit-tested under Node. */
function goldInvested() { return computeGoldInvested(DB.gold); }
function goldGain() { return computeGoldGain(DB.gold); }

/* ================= modal framework ================= */
function openModal(html, wide) {
  closeModal();
  const ov = document.createElement("div");
  ov.className = "modal-overlay";
  ov.innerHTML = `<div class="modal${wide ? " wide" : ""}">${html}</div>`;
  ov.addEventListener("mousedown", e => { if (e.target === ov) closeModal(); });
  el("#modalRoot").appendChild(ov);
  const first = el(".modal input,.modal select", ov);
  if (first) first.focus();
  return ov;
}
function closeModal() { el("#modalRoot").innerHTML = ""; }
document.addEventListener("keydown", e => { if (e.key === "Escape") closeModal(); });

/* build a form modal from field specs; onSubmit gets {name:value} */
function formModal(title, fields, onSubmit, opts) {
  const body = fields.map(f => {
    if (f.type === "row") return `<div class="fld-row">${f.fields.map(fieldHTML).join("")}</div>`;
    return fieldHTML(f);
  }).join("");
  const ov = openModal(`
    <h3>${esc(title)}</h3>
    <form id="mf">${body}
      ${opts && opts.note ? `<p class="muted small">${opts.note}</p>` : ""}
      <div class="modal-actions">
        <button type="button" class="btn ghost" onclick="closeModal()">Cancel</button>
        <button type="submit" class="btn">${esc((opts && opts.submitLabel) || "Save")}</button>
      </div>
    </form>`);
  const flat = fields.flatMap(f => f.type === "row" ? f.fields : [f]);
  el("#mf", ov).addEventListener("submit", e => {
    e.preventDefault();
    const vals = {};
    els("[name]", ov).forEach(i => {
      vals[i.name] = i.type === "checkbox" ? i.checked : i.value.trim();
    });
    /* required check (hidden combo inputs bypass native validation) */
    for (const f of flat) {
      if (f.required && f.name in vals && !String(vals[f.name]).trim()) {
        const fld = el(`[name="${f.name}"]`, ov).closest(".fld");
        if (!fld || fld.style.display !== "none") return toast(`Please fill in "${f.label}"`, true);
      }
    }
    /* persist combo values chosen via "Add new (save for reuse)" */
    els(".combo[data-mode=add]", ov).forEach(c => {
      if (c.dataset.list) addPred(c.dataset.list, el("input[type=hidden]", c).value);
    });
    onSubmit(vals);
  });
  initCombos(ov);
  if (opts && opts.onReady) opts.onReady(ov);
  return ov;
}
/* wire up combo fields: dropdown of predefined values + "add predefined" + "one-time custom" */
function initCombos(ov) {
  els(".combo", ov).forEach(c => {
    const sel = el(".combo-select", c), hid = el("input[type=hidden]", c),
          free = el(".combo-free", c), inp = el(".combo-input", c);
    const fire = () => c.dispatchEvent(new CustomEvent("combochange", { bubbles: true }));
    if (free.style.display === "none" && !hid.value) {
      if (["__add__", "__custom__"].includes(sel.value)) {
        /* empty predefined list: jump straight to free-text entry (saved as predefined) */
        c.dataset.mode = "add"; sel.style.display = "none"; free.style.display = "";
      } else hid.value = sel.value;
    }
    sel.addEventListener("change", () => {
      if (sel.value === "__add__" || sel.value === "__custom__") {
        c.dataset.mode = sel.value === "__add__" ? "add" : "custom";
        sel.style.display = "none"; free.style.display = "";
        hid.value = inp.value.trim(); inp.focus();
      } else { c.dataset.mode = ""; hid.value = sel.value; }
      fire();
    });
    inp.addEventListener("input", () => { hid.value = inp.value.trim(); fire(); });
    el(".combo-back", c).addEventListener("click", () => {
      free.style.display = "none"; sel.style.display = ""; c.dataset.mode = "";
      if (["__add__", "__custom__"].includes(sel.value)) sel.selectedIndex = 0;
      hid.value = ["__add__", "__custom__"].includes(sel.value) ? "" : sel.value;
      fire();
    });
  });
}
/* swap the option list of an existing combo (e.g. categories depend on selected group) */
function setComboOptions(c, options, listKey) {
  const sel = el(".combo-select", c), hid = el("input[type=hidden]", c);
  if (listKey !== undefined) c.dataset.list = listKey;
  const allowEmpty = sel.dataset.allowEmpty === "1";
  sel.innerHTML = (allowEmpty ? `<option value="">—</option>` : "") +
    options.map(o => `<option value="${esc(o)}">${esc(o)}</option>`).join("") +
    `<option value="__add__">➕ Add new (save for reuse)</option>
     <option value="__custom__">✏️ Custom (this entry only)</option>`;
  if (c.dataset.mode !== "add" && c.dataset.mode !== "custom") {
    if (options.includes(hid.value)) sel.value = hid.value;
    else { sel.selectedIndex = 0; hid.value = allowEmpty ? "" : (options[0] || ""); }
  }
}
function fieldHTML(f) {
  const v = f.value !== undefined && f.value !== null ? esc(f.value) : "";
  if (f.type === "combo") {
    const options = (f.options || (f.listKey ? predList(f.listKey) : [])).slice();
    const isCustom = !!f.value && !options.includes(f.value);
    return `<label class="fld combo" data-list="${esc(f.listKey || "")}" data-mode="${isCustom ? "custom" : ""}">
      <span>${esc(f.label)}</span>
      <input type="hidden" name="${f.name}" value="${v}">
      <select class="combo-select" data-allow-empty="${f.allowEmpty ? 1 : 0}" ${isCustom ? 'style="display:none"' : ""}>
        ${f.allowEmpty ? `<option value=""${!f.value ? " selected" : ""}>—</option>` : ""}
        ${options.map(o => `<option value="${esc(o)}"${String(o) === String(f.value) ? " selected" : ""}>${esc(o)}</option>`).join("")}
        <option value="__add__">➕ Add new (save for reuse)</option>
        <option value="__custom__">✏️ Custom (this entry only)</option>
      </select>
      <div class="combo-free" ${isCustom ? "" : 'style="display:none"'}>
        <input class="combo-input" type="text" value="${isCustom ? v : ""}" placeholder="Type a value…">
        <button type="button" class="icon-btn combo-back" title="Back to list">↩</button>
      </div></label>`;
  }
  if (f.type === "select")
    return `<label class="fld"><span>${esc(f.label)}</span><select name="${f.name}">${
      f.options.map(o => { const [val, lab] = Array.isArray(o) ? o : [o, o];
        return `<option value="${esc(val)}"${String(val) === String(f.value) ? " selected" : ""}>${esc(lab)}</option>`; }).join("")
    }</select></label>`;
  if (f.type === "textarea")
    return `<label class="fld"><span>${esc(f.label)}</span><textarea name="${f.name}" rows="2">${v}</textarea></label>`;
  if (f.type === "checkbox")
    return `<label class="fld"><span>${esc(f.label)}</span><input type="checkbox" name="${f.name}"${f.value ? " checked" : ""}></label>`;
  return `<label class="fld"><span>${esc(f.label)}</span><input name="${f.name}" type="${f.type || "text"}" value="${v}"
    ${f.type === "number" ? `min="${f.min ?? 0}"` : ""}
    ${f.step ? `step="${f.step}"` : ""} ${f.placeholder ? `placeholder="${esc(f.placeholder)}"` : ""} ${f.required ? "required" : ""}></label>`;
}
function confirmModal(msg, onYes, label) {
  const ov = openModal(`<h3>Confirm</h3><p>${esc(msg)}</p>
    <div class="modal-actions">
      <button class="btn ghost" onclick="closeModal()">Cancel</button>
      <button class="btn danger" id="cy">${esc(label || "Delete")}</button>
    </div>`);
  el("#cy", ov).onclick = () => { closeModal(); onYes(); };
}

/* ================= router ================= */
const PAGES = {};
/* "live" (Live Investments) is special: it's an embedded iframe, not an HTML string.
   Its DOM node lives outside #main (in #liveHost, a flex sibling — see index.html) so
   that the normal `#main.innerHTML = ...` render cycle never touches it. That keeps the
   iframe alive (unloaded/un-reset) across tab switches, preserving its scroll position
   and in-page state, per the spec's "persistent iframe" requirement. PAGES.live is kept
   as a router entry for consistency/discoverability even though render() special-cases it. */
PAGES.live = () => "";
PAGES.fire = () => "";
function navigate(page) {
  currentPage = page;
  if (typeof _pageLimits === "object") _pageLimits = {};  // fresh "show more" limits per page visit
  els("#nav button").forEach(b => b.classList.toggle("active", b.dataset.page === page));
  const current = el("#nav button.active");   // on a phone the menu is one scrolling row
  if (current && window.innerWidth <= 760) current.scrollIntoView({ block: "nearest", inline: "center" });
  render();
}
function render() {
  const isLive = currentPage === "live";
  const isFire = currentPage === "fire";
  const main = el("#main"), liveHost = el("#liveHost"), fireHost = el("#fireHost");
  if (liveHost) liveHost.hidden = !isLive;
  if (fireHost) fireHost.hidden = !isFire;
  if (main) main.hidden = isLive || isFire;
  if (isLive) {
    const frame = el("#liveFrame");
    if (frame && frame.getAttribute("src") === "about:blank") frame.src = "/invest?embed=1";
    return;
  }
  if (isFire) {
    const frame = el("#fireFrame");
    if (frame && frame.getAttribute("src") === "about:blank") frame.src = "/fire?embed=1";
    else if (frame && frame.contentWindow) frame.contentWindow.postMessage({ type: "fire-data", db: DB, hideValues }, location.origin);
    return;
  }
  main.innerHTML = PAGES[currentPage] ? PAGES[currentPage]() : "<p>Unknown page</p>";
  const hook = window["after_" + currentPage];
  if (typeof hook === "function") hook();
  labelTableCells(main);
}
/* On a phone each row is shown as a card, so every cell carries its column's heading. */
function labelTableCells(root) {
  root.querySelectorAll(".table-wrap table").forEach(table => {
    const heads = [...table.querySelectorAll("thead th")].map(th => th.textContent.replace("ⓘ", "").trim());
    if (!heads.length) return;
    table.classList.add("stack");
    table.querySelectorAll("tbody tr, tfoot tr").forEach(tr => {
      let column = 0;
      [...tr.cells].forEach(cell => {
        if (column && heads[column]) cell.dataset.label = heads[column];
        column += cell.colSpan;
      });
    });
  });
}

/* ---- freshness: the embedded invest tab tells us (via postMessage) when a broker/NSE
   sync completed, so the main app can pick up newly-synced liveSync portfolio rows —
   same idea as the gold-price auto-fetch refreshing just that one value. ---- */
window.addEventListener("message", e => {
  if (e.origin !== location.origin) return;
  if (!e.data) return;
  if (e.data.type === "invest-synced") return onInvestSynced();
  if (e.data.type === "flush-save") {   // a frame is about to change the file itself
    return flushPendingSave().then(ok => e.source.postMessage({ type: "flushed", ok }, location.origin));
  }
  if (e.data.type === "fire-ready") {
    e.source.postMessage({ type: "fire-data", db: DB, hideValues }, location.origin);
    return;
  }
  if (e.data.type === "fire-navigate" && typeof e.data.page === "string" && PAGES[e.data.page]) {
    navigate(e.data.page);
    return;
  }
  if (e.data.type === "fire-save-settings") {
    DB.settings.fire = FireModel.normalizeFireSettings(e.data.settings);
    save(true);
    /* The planner that sent this has already redrawn; rendering here would only echo it back. */
    e.source.postMessage({ type: "fire-saved", settings: DB.settings.fire }, location.origin);
    /* If the edit arrives after the user has left the planner, the page they are on shows the old figures. */
    if (currentPage !== "fire") render();
  }
});
async function onInvestSynced() {
  try {
    /* Flush only real edits: after a Fold import the file is newer than this page,
       and saving an unchanged copy over it would be refused as a conflict. */
    if (!await flushPendingSave()) throw new Error("unsaved changes could not be written; reload after checking them");
    await loadDB();          // re-fetch /api/data (server-owned liveSync rows included)
    await loadLiveOverview(); // keep unassigned Live total in sync with /api/invest/overview
    render();
    saveIfFireHistoryMoved();
    toast("Live investment values updated");
  } catch (e) {
    toast("Could not refresh live investment values: " + e.message, true);
  }
}
function pageHead(title, sub, actionsHTML) {
  return `<div class="page-head"><div><h1>${esc(title)}</h1>${sub ? `<div class="sub">${sub}</div>` : ""}</div>
    <div class="head-actions">${actionsHTML || ""}</div></div>`;
}

/* ================= shared chart helpers ================= */
const PALETTE = [
  "var(--chart-1)","var(--chart-2)","var(--chart-3)","var(--chart-4)","var(--chart-5)",
  "var(--chart-6)","var(--chart-7)","var(--chart-8)","var(--chart-9)","var(--chart-10)"
];
const HOME_PALETTE = [
  "var(--home-chart-1)","var(--home-chart-2)","var(--home-chart-3)",
  "var(--home-chart-4)","var(--home-chart-5)","var(--home-chart-6)",
  "var(--home-chart-7)","var(--home-chart-8)","var(--home-chart-9)","var(--home-chart-10)"
];
function barChart(items, opts) {
  const max = Math.max(...items.map(i => i.value), 1);
  return items.map((i, ix) => `
    <div class="bar-row">
      <div class="bar-label" title="${esc(i.label)}">${esc(i.label)}</div>
      <div class="bar-track"><div class="bar-fill" style="${hideValues ? "min-width:0;" : ""}width:${hideValues ? 0 : (i.value / max * 100).toFixed(1)}%;background:${i.color || PALETTE[ix % PALETTE.length]}"></div></div>
      <div class="bar-val">${esc((opts && opts.fmt ? opts.fmt : fmtMoney)(i.value))}</div>
    </div>`).join("") || '<div class="empty">No data</div>';
}
function donutChart(items, size, opts) {
  opts = opts || {};
  const total = items.reduce((s, i) => s + i.value, 0);
  if (!total) return '<div class="empty">No data</div>';
  size = size || 170;
  const r = size / 2 - 12, c = size / 2, circ = 2 * Math.PI * r;
  let off = 0;
  const segs = hideValues
    ? `<circle r="${r}" cx="${c}" cy="${c}" fill="none" stroke="var(--line)" stroke-width="20"/>`
    : items.map((i, ix) => {
    const frac = i.value / total, dash = frac * circ;
    const s = `<circle r="${r}" cx="${c}" cy="${c}" fill="none" stroke="${i.color || PALETTE[ix % PALETTE.length]}"
      stroke-width="20" stroke-dasharray="${dash} ${circ - dash}" stroke-dashoffset="${-off}" transform="rotate(-90 ${c} ${c})"/>`;
    off += dash;
    return s;
  }).join("");
  const legend = items.map((i, ix) => {
    const value = opts.showAmounts ? `${fmtMoney(i.value)} · ` : "";
    return `<span><i class="dot" style="background:${i.color || PALETTE[ix % PALETTE.length]}"></i>${esc(i.label)} <b>${esc(value + (hideValues ? "•••" : fmtPct(i.value / total)))}</b></span>`;
  }).join("");
  return `<div class="donut-wrap"><svg width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">${segs}
    <text x="${c}" y="${c - 3}" text-anchor="middle" font-size="15" font-weight="700" fill="var(--ink)">${esc(fmtMoney(total, true))}</text>
    <text x="${c}" y="${c + 14}" text-anchor="middle" font-size="10.5" fill="var(--muted)">total</text></svg>
    <div class="legend" style="flex-direction:column;align-items:flex-start">${legend}</div></div>`;
}

/* liveSync rows (see investlib/bridge.py live_rows()) are fed from the Investments
   module for EVERY holdings source — a real broker API sync, a manual entry, or a
   CSV/xlsx import — but only a broker API sync actually refreshes on its own. Badge
   wording must not tell a manual/imported row apart from a broker one as "live". */
const BROKER_SOURCE_RE = /\bapi\b/i;
function liveSyncSourceDesc(src, isBroker) {
  if (isBroker) return "broker sync via " + esc(src);
  if (src === "manual") return "manual entry";
  if (/\.(csv|xlsx)$/i.test(src)) return (src.endsWith(".csv") ? "CSV import" : "xlsx import") + " (" + esc(src) + ")";
  return "entered";
}
function liveSyncBadge(p) {
  const src = (p.source || "").trim();
  const isBroker = BROKER_SOURCE_RE.test(src);
  /* lastSynced is the holdings snapshot's own date (a bare YYYY-MM-DD), not "now" —
     a stale snapshot must never read as freshly updated. */
  const raw = String(p.lastSynced || "");
  const synced = raw ? (raw.length <= 10 ? fmtDate(raw) : fmtDateTime(raw)) : "—";
  const base = `${esc(p.category)} · ${liveSyncSourceDesc(src, isBroker)} · as of ${synced}`;
  const note = ` · this row is fed from the Investments tab — edit it there, not here`;
  if (p.stale) {
    const why = isBroker
      ? "the broker sync has not succeeded since — open Broker sync on the Investments tab"
      : "re-import a fresh statement on the Investments tab";
    return `<span class="chip amber" title="${base} · ${p.ageDays} days old: ${why}${note}">⚠ ${p.ageDays}d old</span>`;
  }
  const label = isBroker ? "⟳ live" : "⟳ synced";
  const cls = isBroker ? "live" : "synced";
  return `<span class="chip ${cls}" title="${base}${note}">${label}</span>`;
}

/* paired horizontal bars per row — e.g. Invested vs Current value, with return % */
function compareBars(items, aLabel, bLabel, aColor, bColor) {
  aColor = aColor || "var(--home-chart-8)"; bColor = bColor || "var(--green)";
  if (!items.length) return '<div class="empty">No data</div>';
  const max = Math.max(...items.flatMap(i => [i.a, i.b]), 1);
  const legend = `<div class="legend" style="margin-bottom:14px">
    <span><i class="dot" style="background:${aColor}"></i>${esc(aLabel)}</span>
    <span><i class="dot" style="background:${bColor}"></i>${esc(bLabel)}</span></div>`;
  const rows = items.map(i => {
    const ret = i.ret !== undefined ? i.ret : (i.a ? (i.b - i.a) / i.a : null);
    const hasRet = ret !== null && isFinite(ret);
    return `<div style="margin-bottom:14px">
      <div style="display:flex;justify-content:space-between;gap:10px;font-size:13px;margin-bottom:5px">
        <span title="${esc(i.label)}" style="font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(i.label)}</span>
        <span class="small muted" style="white-space:nowrap">${fmtMoney(i.a)} → <b style="color:var(--ink)">${fmtMoney(i.b)}</b>
          <span class="${hasRet ? (ret >= 0 ? "pos" : "neg") : ""}">${hasRet ? fmtPct(ret) : "–"}</span></span>
      </div>
      <div class="bar-track" style="height:11px;margin-bottom:4px"><div class="bar-fill" style="${hideValues ? "min-width:0;" : ""}width:${hideValues ? 0 : (i.a / max * 100).toFixed(1)}%;background:${aColor}"></div></div>
      <div class="bar-track" style="height:11px"><div class="bar-fill" style="${hideValues ? "min-width:0;" : ""}width:${hideValues ? 0 : (i.b / max * 100).toFixed(1)}%;background:${bColor}"></div></div>
    </div>`;
  }).join("");
  return legend + rows;
}

/* Whole percentages that add up to the rounded total (largest remainder). */
function roundedShares(values) {
  const whole = values.map(Math.floor);
  let left = Math.round(values.reduce((s, v) => s + v, 0)) - whole.reduce((s, v) => s + v, 0);
  values.map((v, i) => [v - whole[i], i]).sort((a, b) => b[0] - a[0])
    .forEach(([, i]) => { if (left > 0) { whole[i] += 1; left -= 1; } });
  return whole;
}

/* single horizontal bar split into proportional colored segments + legend */
function stackedBar(segments, opts) {
  opts = opts || {};
  segments = segments.filter(s => s.value > 0);
  const total = opts.total || segments.reduce((s, x) => s + x.value, 0);
  if (total <= 0) return '<div class="empty">No data</div>';
  const shown = roundedShares(segments.map(s => s.value / total * 100));
  const segs = segments.map((s, ix) => {
    const pct = s.value / total * 100;
    return `<div title="${esc(s.label)}: ${fmtMoney(s.value)}${hideValues ? "" : ` (${pct.toFixed(1)}%)`}"
      style="width:${(hideValues ? 100 / segments.length : pct).toFixed(2)}%;background:${s.color || PALETTE[ix % PALETTE.length]};display:flex;align-items:center;justify-content:center;color:var(--bar-ink);text-shadow:var(--bar-shadow);font-size:11px;font-weight:700;overflow:hidden;white-space:nowrap">${!hideValues && pct >= 9 ? shown[ix] + "%" : ""}</div>`;
  }).join("");
  const legend = segments.map((s, ix) =>
    `<span><i class="dot" style="background:${s.color || PALETTE[ix % PALETTE.length]}"></i>${esc(s.label)} <b>${fmtMoney(s.value)}</b></span>`).join("");
  return `<div style="display:flex;height:28px;border-radius:8px;overflow:hidden;box-shadow:var(--shadow)">${segs}</div>
    <div class="legend" style="margin-top:12px">${legend}</div>`;
}

/* semicircle gauge (0..1) with a big centre label */
function gaugeArc(frac, bigLabel, subLabel, color) {
  const p = hideValues ? 0 : Math.max(0, Math.min(1, frac || 0));
  color = color || "var(--accent)";
  const W = 200, H = 118, cx = 100, cy = 104, r = 80, sw = 18;
  const pt = a => [cx + r * Math.cos(a), cy - r * Math.sin(a)];
  const [lx, ly] = pt(Math.PI), [rx, ry] = pt(0), [ex, ey] = pt(Math.PI * (1 - p));
  return `<svg viewBox="0 0 ${W} ${H}" style="width:100%;max-width:${W}px;display:block;margin:0 auto">
    <path d="M ${lx.toFixed(1)} ${ly.toFixed(1)} A ${r} ${r} 0 0 1 ${rx.toFixed(1)} ${ry.toFixed(1)}" fill="none" stroke="var(--line)" stroke-width="${sw}" stroke-linecap="round"/>
    <path d="M ${lx.toFixed(1)} ${ly.toFixed(1)} A ${r} ${r} 0 0 1 ${ex.toFixed(1)} ${ey.toFixed(1)}" fill="none" stroke="${color}" stroke-width="${sw}" stroke-linecap="round"/>
    <text x="${cx}" y="${cy - 12}" text-anchor="middle" font-size="27" font-weight="700" fill="var(--ink)">${esc(bigLabel)}</text>
    <text x="${cx}" y="${cy + 7}" text-anchor="middle" font-size="11" fill="var(--muted)">${esc(subLabel || "")}</text>
  </svg>`;
}

/* diverging bars centred on zero — positive (gain) extends right/green, negative (loss) left/red */
function signedBars(items) {
  if (!items.length) return '<div class="empty">No data</div>';
  const max = Math.max(...items.map(i => Math.abs(i.value)), 1);
  return items.map(i => {
    const pct = hideValues ? 0 : Math.abs(i.value) / max * 50;
    const pos = i.value >= 0;
    return `<div class="bar-row" style="font-size:12.5px">
      <div class="bar-label" title="${esc(i.label)}">${esc(i.label)}</div>
      <div style="flex:1;display:flex;align-items:center;height:18px;position:relative">
        <div style="position:absolute;left:50%;top:1px;bottom:1px;border-left:1px solid var(--line)"></div>
        <div style="position:absolute;${pos ? "left" : "right"}:50%;width:${pct.toFixed(1)}%;height:11px;border-radius:4px;background:${pos ? "var(--green)" : "var(--red)"}"></div>
      </div>
      <div class="bar-val ${pos ? "pos" : "neg"}">${fmtMoney(i.value)}</div>
    </div>`;
  }).join("");
}

/* ================= aggregations ================= */
function latestYearEntry(p) {
  const yrs = p.salaryYears || [];
  if (!yrs.length) return null;
  return yrs.reduce((mx, y) => y.year > mx.year ? y : mx, yrs[0]);
}
function selectedYearEntry(p) {
  const yrs = p.salaryYears || [];
  if (!yrs.length) return null;
  if (incomeYear === null) return latestYearEntry(p);
  return yrs.find(y => y.year === incomeYear) || null;
}
/* incomeTotalsForYear(yr) lives in finance-math.js (loaded first) */
/* Uses latest year always — safe for dashboard regardless of income page filter */
function incomeTotals(p) { return incomeTotalsForYear(latestYearEntry(p)); }
function totalInHand() {
  return (DB.income.persons || []).reduce((s, p) => s + incomeTotals(p).inHand, 0);
}
function groupKind(g) {
  const meta = DB.settings.predefined.expenseGroupMeta || {};
  return (meta[g] && meta[g].kind) || (isExternalHelpGroup(g) ? "externalHelp" : "expense");
}
function expenseGroupMeta() { return DB.settings.predefined.expenseGroupMeta || {}; }
function outsideHelpTotal() { return externalHelpTotal(DB.expenses, expenseGroupMeta()); }
function externalHelpComparisonCard(withHelp, details = "") {
  const appliedNote = withHelp.appliedHelp > 0
    ? `${fmtMoney(withHelp.appliedHelp)} applied to expenses`
    : "no potential help applied";
  return `<div class="panel external-help-comparison"><h2>With external help</h2>
    <p class="small muted">Potential help covers expenses only. In-hand income stays unchanged; the figures below show the resulting monthly picture.</p>
    <div class="grid comparison-grid">
      <div class="kpi"><div class="label">Potential Help</div><div class="value pos">${fmtMoney(withHelp.outsideHelp)}</div><div class="delta muted">used for expenses only</div></div>
      <div class="kpi"><div class="label">In-hand Income</div><div class="value">${fmtMoney(withHelp.inHand)}</div><div class="delta muted">unchanged</div></div>
      <div class="kpi"><div class="label">Expenses After Help</div><div class="value">${fmtMoney(withHelp.expensesAfterHelp)}</div><div class="delta muted">${appliedNote}</div></div>
      <div class="kpi"><div class="label">Outflow After Help</div><div class="value">${fmtMoney(withHelp.outflow)}</div><div class="delta muted">EMIs &amp; investments unchanged</div></div>
      <div class="kpi"><div class="label">Savings / Surplus</div><div class="value ${withHelp.savings >= 0 ? "pos" : "neg"}">${fmtMoney(withHelp.savings)}</div><div class="delta muted">after covered expenses</div></div>
      <div class="kpi"><div class="label">Savings Rate</div><div class="value ${withHelp.savingsRate >= 0 ? "pos" : "neg"}">${fmtPct(withHelp.savingsRate)}</div><div class="delta muted">of in-hand income</div></div>
    </div>${details}
  </div>`;
}
function totalExpenses() {        // recurring monthly outflow incl. investments & loan EMIs
  return expenseTotal(DB.expenses, expenseGroupMeta())
       + DB.monthlyInvestments.filter(i => (i.deductedFrom || "IN HAND") === "IN HAND").reduce((s, i) => s + num(i.amount), 0)
       + activeLoans().reduce((s, L) => s + loanState(L).emi, 0);
}
function pureExpenses() { return expenseTotal(DB.expenses, expenseGroupMeta()); }
function activeLoans() { return DB.loans.filter(l => l.status !== "closed"); }
function rowDate(row) {
  const fromFold = row.foldAsOf || (String(row.notes || "").match(/as of (\d{4}-\d{2}-\d{2})/) || [])[1] || "";
  return [fromFold, row.updatedOn || ""].sort().pop();
}
function balanceDate(row) {
  const day = rowDate(row);
  return day ? "updated " + fmtDate(day) : "date not recorded";
}
function portfolioTotals() {
  let cur = 0, inv = 0;
  countedHoldings(DB.portfolio).forEach(p => { cur += num(p.currentValue); inv += num(p.invested); });
  return { cur, inv };
}
function goldTotal() { return computeGoldTotals(DB.gold).cur; }
function liabilitiesTotal() { return activeLoans().reduce((s, L) => s + loanState(L).balance, 0); }

/* ================= DASHBOARD (Fold-inspired home) ================= */
/* ---------- home cards ---------- */
const HOME_SPANS = { netWorthTrend: 12, monthlyCashflow: 12, spendBySection: 4, spendDonut: 4, investmentMix: 4,
  assetAllocation: 8, liquidity: 4, performance: 6, loans: 6, goalsProgress: 5, insights: 4, fire: 3,
  income: 4, family: 4, live: 4, cards: 4, lending: 4, documents: 4 };

function homeCard(id, title, meta, body, extraClass = "") {
  return `<section class="home-widget ${extraClass}" data-widget="${id}" style="--span:${HOME_SPANS[id] || 6}">
    <div class="home-widget-head"><h2>${esc(title)}</h2><div class="home-widget-meta">${meta || ""}</div></div>
    ${body}</section>`;
}
const homeLink = (page, label) => `<button class="home-link-btn" onclick="navigate(${jsArg(page)})">${esc(label)} →</button>`;
const homeEmpty = (text, page, action) => `<div class="home-empty-card"><div>${esc(text)}</div>
  <button class="btn small secondary" onclick="navigate(${jsArg(page)})">${esc(action)}</button></div>`;
const homeColored = items => items.map((item, ix) => ({ ...item, color: HOME_PALETTE[ix % HOME_PALETTE.length] }));

function netWorthSpark(points, label = "Net worth") {
  const W = 220, H = 34, values = points.map(p => num(p.netWorth));
  const min = Math.min(...values), span = (Math.max(...values) - min) || 1;
  const at = values.map((v, i) => [(3 + i / (values.length - 1) * (W - 6)).toFixed(1), (H - 4 - (v - min) / span * (H - 8)).toFixed(1)]);
  const line = at.map(p => p.join(",")).join(" ");
  const dots = at.map(([x, y]) => `<circle cx="${x}" cy="${y}" r="2.5" fill="var(--accent)"/>`).join("");
  return `<svg class="home-spark" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(label)}, ${values.length} points">
    <polyline points="${line}" fill="none" stroke="var(--accent)" stroke-width="2" vector-effect="non-scaling-stroke"/>${dots}</svg>`;
}

function slimBar(segments, total, label) {
  if (hideValues || total <= 0) return `<div class="home-bar" aria-label="${esc(label)} hidden"><i class="neutral" style="width:100%"></i></div>`;
  return `<div class="home-bar" role="img" aria-label="${esc(label)}">${segments.filter(s => s.value > 0).map(s => {
    const pct = s.value / total * 100;
    return `<i style="width:${pct.toFixed(2)}%;background:${s.color}" title="${esc(s.label)}: ${esc(fmtMoney(s.value))} (${pct.toFixed(1)}%)">${pct >= 8 ? Math.round(pct) + "%" : ""}</i>`;
  }).join("")}</div>`;
}

function renderHomeWidget(id, totals) {
  if (id === "netWorthTrend") {
    const trend = computeNetWorthTrend(DB.snapshots);
    let extra = "";
    if (trend.hasTrend && !hideValues) {
      const up = trend.delta >= 0;
      extra = (trend.delta ? `<span class="${up ? "pos" : "neg"} small">${up ? "▲" : "▼"} ${esc(fmtMoney(Math.abs(trend.delta), true))} on last month</span>`
        : `<span class="small muted">No change on last month</span>`) + netWorthSpark(trend.points);
    }
    const dupRows = findLikelyDuplicateRows(DB.portfolio);
    if (dupRows.length) {
      extra += `<span class="small home-stale">⚠ ${dupRows.length} possible duplicate${dupRows.length === 1 ? "" : "s"} in Portfolio</span>`;
    }
    const tile = (label, value, note, tone = "", more = "") => `<div class="home-stat"><span class="home-stat-label">${label}</span>
      <b class="${hideValues ? "" : tone}">${esc(value)}</b><span class="small muted">${note}</span>${more}</div>`;
    return `<section class="home-widget home-stats" data-widget="netWorthTrend" style="--span:12">
      ${tile("Net worth", fmtMoney(totals.netWorth), `${esc(fmtMoney(totals.assets, true))} assets · ${esc(fmtMoney(totals.liabilities, true))} debt`, totals.netWorth >= 0 ? "pos" : "neg", extra)}
      ${tile("Monthly in-hand", fmtMoney(totals.inHand), "take-home pay")}
      ${tile("Monthly outflow", fmtMoney(totals.outflow), "expenses, EMIs, investments")}
      ${tile("Monthly surplus", fmtMoney(totals.surplus), totals.surplus < 0 ? "spending more than in-hand" : "after all outflow", totals.surplus >= 0 ? "pos" : "neg")}
      ${tile("Savings rate", hideValues ? "••••" : fmtPct(totals.savingsRate), "invested + surplus", totals.savingsRate >= 0 ? "pos" : "neg")}
    </section>`;
  }

  if (id === "monthlyCashflow") {
    const split = computeSalarySplit(DB);
    if (split.inHand <= 0 && split.outflow <= 0)
      return homeCard(id, "Where your salary goes", "", homeEmpty("Add income and expenses to see where each month goes.", "income", "+ Add Income"));
    const color = { expenses: "var(--cash-spent)", emi: "var(--home-chart-3)", invested: "var(--cash-invested)", left: "var(--cash-left)" };
    const base = Math.max(split.inHand, split.outflow);
    const columns = split.buckets.map(b => {
      const top = b.items.slice(0, 5);
      const rest = b.items.slice(5).reduce((s, x) => s + x.value, 0);
      if (rest) top.push({ label: `${b.items.length - 5} more`, value: rest });
      const note = b.id === "left" ? (split.overspent ? `Overspent by ${fmtMoney(split.overspent)}` : "Not yet assigned to anything")
        : (top.length ? "" : "Nothing recorded");
      return `<div class="home-split-col">
        <span class="home-stat-label"><i class="dot" style="background:${color[b.id]}"></i>${esc(b.label)}</span>
        <b>${esc(fmtMoney(b.value))}</b><span class="small muted">${hideValues ? "••••" : esc(fmtPct(b.share)) + " of " + (split.overspent ? "outflow" : "in-hand")}</span>
        ${top.map(x => `<div class="home-line"><span>${esc(x.label)}</span><span>${esc(fmtMoney(x.value))}</span></div>`).join("")}
        ${note ? `<span class="small ${split.overspent && b.id === "left" ? "neg" : "muted"}">${esc(note)}</span>` : ""}
      </div>`;
    }).join("");
    const help = totals.outsideHelp > 0 ? withExternalHelpSummary({ inHand: totals.inHand, expenses: totals.pureExpenses,
      totalOutflow: totals.outflow, outsideHelp: totals.outsideHelp, investments: totals.invInHand }) : null;
    const notes = [
      help && !hideValues ? `Outflow after help: <b>${esc(fmtMoney(help.outflow))}</b>.` : "",
      split.atSource ? `Also invested before pay reaches you: <b>${esc(fmtMoney(split.atSource))}</b> (${esc(split.atSourceItems.map(x => x.label).join(", "))}).` : "",
      help ? `With potential outside help of <b>${esc(fmtMoney(help.outsideHelp))}</b>: expenses ${esc(fmtMoney(help.expensesAfterHelp))}, savings ${esc(fmtMoney(help.savings))}${hideValues ? "" : " (" + esc(fmtPct(help.savingsRate)) + " of in-hand)"}.` : "",
    ].filter(Boolean).map(text => `<p class="small muted">${text}</p>`).join("");
    return homeCard(id, "Where your salary goes",
      `<span>In-hand ${esc(fmtMoney(split.inHand))} a month</span>${homeLink("income", "Income")}${homeLink("expenses", "Expenses")}${homeLink("investments", "Investments")}`,
      `${slimBar(split.buckets.map(b => ({ ...b, color: color[b.id] })), base, "Monthly split")}<div class="home-split">${columns}</div>
      <div class="home-kept">${hideValues || split.inHand <= 0 ? "" : gaugeArc(Math.max(0, Math.min(1, totals.savingsRate)), fmtPct(totals.savingsRate), "of in-hand kept", totals.savingsRate >= 0 ? "var(--green)" : "var(--red)")}<div>${notes}</div></div>`);
  }

  if (id === "spendBySection") {
    const items = topSpendingGroups(totals.byGroup, 8);
    if (totals.emiTotal) items.push({ label: "Loan EMIs", value: totals.emiTotal });
    items.sort((a, b) => b.value - a.value);
    return homeCard(id, "Outflow by group", `<span>${esc(fmtMoney(totals.spent))}/mo</span>`,
      !items.length ? homeEmpty("No monthly expenses recorded yet.", "expenses", "+ Add Expense")
        : hideValues ? `<div class="home-chart-private">Spending chart hidden</div>` : barChart(homeColored(items)));
  }

  if (id === "spendDonut" || id === "investmentMix") {
    const spend = id === "spendDonut";
    const byKind = {};
    if (spend) Object.assign(byKind, totals.byGroup);
    else DB.monthlyInvestments.forEach(i => { const k = i.category || "Other"; byKind[k] = (byKind[k] || 0) + num(i.amount); });
    const items = homeColored(Object.entries(byKind).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1])
      .map(([label, value]) => ({ label, value })));
    const title = spend ? "Spend by section" : "Monthly investment mix";
    return homeCard(id, title, homeLink(spend ? "expenses" : "investments", spend ? "Expenses" : "Investments"),
      items.length ? donutChart(items, 140, { hideValues })
        : spend ? homeEmpty("No monthly expenses recorded yet.", "expenses", "+ Add Expense")
          : homeEmpty("No monthly investments recorded yet.", "investments", "+ Add Investment"));
  }

  if (id === "assetAllocation") {
    const all = computeAssetAllocation(DB);
    const items = homeColored(all.filter(x => x.label !== "Liquidity"));
    const total = items.reduce((s, x) => s + x.value, 0);
    if (!all.length && !totals.liabilities)
      return homeCard(id, "Allocation", "", homeEmpty("No holdings or gold recorded yet.", "portfolio", "+ Add Holding"));
    const legend = items.map(x => `<span><i class="dot" style="background:${x.color}"></i>${esc(x.label)} <b>${esc(fmtMoney(x.value, true))}${hideValues ? "" : " · " + esc(fmtPct(x.value / (total || 1)))}</b></span>`).join("");
    const holdings = countedHoldings(DB.portfolio).filter(p => num(p.currentValue) > 0)
      .sort((a, b) => num(b.currentValue) - num(a.currentValue));
    const detail = holdings.length ? `<details class="home-details"><summary>Largest holdings</summary>
      ${holdings.slice(0, 10).map(p => `<div class="home-line"><span>${esc(p.category)} <span class="muted">· ${esc(p.subCategory || "Other")}${p.owner ? " · " + esc(p.owner) : ""}</span> ${foldBadge(p)}</span><span>${esc(fmtMoney(num(p.currentValue)))}</span></div>`).join("")}</details>` : "";
    const worth = Math.max(0, totals.netWorth);
    const owe = [{ label: "Net worth", value: worth, color: "var(--accent)" }, { label: "Liabilities", value: totals.liabilities, color: "var(--red)" }];
    return homeCard(id, "Allocation", `<span>${esc(fmtMoney(total))} invested and property</span>${homeLink("portfolio", "Portfolio")}`,
      `${slimBar(items, total, "Allocation by class")}<div class="legend">${legend}</div>
       <div class="home-sub">What you own against what you owe</div>
       ${slimBar(owe, worth + totals.liabilities, "Net worth and liabilities")}
       <div class="legend"><span><i class="dot" style="background:var(--accent)"></i>Net worth <b>${esc(fmtMoney(totals.netWorth, true))}</b></span>
         <span>Assets <b>${esc(fmtMoney(totals.assets, true))}</b></span>
         <span><i class="dot" style="background:var(--red)"></i>Liabilities <b>${esc(fmtMoney(totals.liabilities, true))}</b></span></div>
       ${detail}`);
  }

  if (id === "liquidity") {
    const rows = DB.portfolio.filter(isCashBalance)
      .sort((a, b) => num(b.currentValue) - num(a.currentValue));
    const total = rows.reduce((s, p) => s + num(p.currentValue), 0);
    const list = rows.map(p => `<div class="home-line"><span>${esc(p.category)}${p.owner ? ` <span class="muted">· ${esc(p.owner)}</span>` : ""} ${p.source === "fold" ? foldBadge(p) : `<span class="small muted">· ${esc(balanceDate(p))}</span>`}</span><span>${esc(fmtMoney(num(p.currentValue)))}</span></div>`).join("");
    return homeCard(id, "Cash and bank", `<span title="Shown here only; left out of net worth and every total">${esc(fmtMoney(total))} · not counted elsewhere</span>${homeLink("portfolio", "Edit")}`,
      (rows.length ? `<div class="home-scroll">${list}</div>` : homeEmpty("No bank, wallet or cash balances recorded yet.", "portfolio", "+ Add Balance")) + foldUpdateControl());
  }

  if (id === "performance") {
    const pt = portfolioTotals(), gt = computeGoldTotals(DB.gold);
    const hasGold = DB.gold.length > 0;
    if (!pt.cur && !gt.cur && !hasGold) return homeCard(id, "Investment performance", "", homeEmpty("No holdings recorded yet.", "portfolio", "+ Add Holding"));
    const tile = (label, value, note = "", tone = "") => `<div class="home-stat"><span class="home-stat-label">${label}</span><b class="${hideValues ? "" : tone}">${esc(value)}</b><span class="small muted">${note}</span></div>`;
    const totInv = pt.inv + gt.inv;
    const totCur = pt.cur + gt.cur;
    const totGain = (pt.cur - pt.inv) + gt.gain;
    const returnBase = pt.inv + gt.pricedInv;
    const returnPct = returnBase > 0 ? totGain / returnBase : null;
    const invNote = [gt.cur > 0 ? "incl. gold" : "", gt.estimatedCount > 0 ? "est. cost" : ""].filter(Boolean).join(" · ");
    const valNote = [gt.cur > 0 ? "incl. gold" : "", gt.unpricedCount > 0 ? `${gt.unpricedCount} gold unpriced` : ""].filter(Boolean).join(" · ");
    const goldDisplay = gt.cur > 0 ? fmtMoney(gt.cur, true) : (gt.unpricedCount > 0 ? "unpriced" : fmtMoney(0, true));
    const goldNoteParts = [esc(fmtNum(gt.totalGrams)) + " g"];
    if (gt.pricedInv > 0 && !hideValues) goldNoteParts.push(`cost ${esc(fmtMoney(gt.pricedInv, true))} · gain ${esc(fmtMoney(gt.gain, true))} (${esc(fmtPct(gt.returnPct))})`);
    if (gt.estimatedCount > 0) goldNoteParts.push(`${gt.estimatedCount} est.`);
    if (gt.unpricedCount > 0) goldNoteParts.push(`${gt.unpricedCount} unpriced`);
    return homeCard(id, "Investment performance", homeLink("portfolio", "Portfolio"), `<div class="home-tiles">
      ${tile("Invested", fmtMoney(totInv, true), invNote)}
      ${tile("Value", fmtMoney(totCur, true), valNote)}
      ${tile("Gain", fmtMoney(totGain, true), returnPct !== null && !hideValues ? esc(fmtPct(returnPct)) + " on known cost" : "", totGain >= 0 ? "pos" : "neg")}
      ${hasGold ? tile("Gold", goldDisplay, goldNoteParts.join(" · ")) : ""}</div>`);
  }

  if (id === "loans") {
    const loans = activeLoans();
    const rows = loans.slice(0, 5).map(L => {
      const st = loanState(L);
      const pct = num(L.principal) ? st.paidPrincipal / num(L.principal) : 0;
      return `<div class="home-goal-row"><div class="home-goal-top"><b>${esc(L.name)} ${foldBadge(L)}</b><span>${esc(fmtMoney(st.balance))} left · EMI ${esc(fmtMoney(st.emi))}</span></div>
        <div class="home-goal-funding"><div class="home-goal-progress"><i style="width:${hideValues ? 0 : (pct * 100).toFixed(1)}%"></i></div>
        <span>${hideValues ? "Progress hidden" : `${esc(fmtPct(pct))} repaid · ${st.paidMonths}/${st.sched.rows.length} months`}</span></div></div>`;
    }).join("");
    return homeCard(id, "Active loans", `<span>${loans.length} active · ${esc(fmtMoney(totals.liabilities))}</span>${homeLink("loans", "Loans")}`,
      rows ? rows + (loans.length > 5 ? `<div class="small muted">+ ${loans.length - 5} more in Loans</div>` : "")
        : `<div class="muted small">No active loans.</div>`);
  }

  if (id === "goalsProgress") {
    const { goals, openGoals, goalProgress } = computeGoalsProgress(DB);
    const planned = openGoals.reduce((s, g) => s + num(g.currentMarketValue || g.value), 0);
    const open = goalProgress.filter(({ goal }) => !isGoalComplete(goal));
    const done = goalProgress.filter(({ goal }) => isGoalComplete(goal));
    const rows = open.slice(0, 5).map(({ goal: g, target, saved, hasSavings, funded }) => {
      const label = hideValues ? "Funding hidden" : (hasSavings ? `${fmtPct(funded)} funded · ${fmtMoney(saved, true)} saved` : "No savings recorded");
      const width = hideValues ? 0 : Math.max(0, Math.min(100, (funded || 0) * 100));
      return `<div class="home-goal-row"><div class="home-goal-top"><b>${esc(g.name)} <span class="muted small">${esc(g.type || "")}</span></b><span>${esc(fmtMoney(target))}${g.estimatedDate ? " · " + esc(fmtDate(g.estimatedDate)) : ""}</span></div>
        <div class="home-goal-funding"><div class="home-goal-progress"><i style="width:${width.toFixed(1)}%"></i></div><span>${esc(label)}</span></div></div>`;
    }).join("");
    const folded = done.length ? `<details class="home-details"><summary>Funded or fulfilled (${done.length})</summary>
      ${done.map(({ goal: g, target }) => `<div class="home-line"><span>${esc(g.name)}</span><span>${esc(fmtMoney(target))}</span></div>`).join("")}</details>` : "";
    return homeCard(id, "Goals",
      `${openGoals.length ? `<span>${openGoals.length} open · ${esc(fmtMoney(planned, true))} planned</span>` : ""}${homeLink("goals", "Goals")}`,
      !goals.length ? homeEmpty("No goals planned yet.", "goals", "+ Add Goal")
        : (rows || `<div class="muted small">No open goals.</div>`) + (open.length > 5 ? `<div class="small muted">+ ${open.length - 5} more in Goals</div>` : "") + folded);
  }

  if (id === "insights") {
    const cards = computeHomeInsights(DB, { formatMoney: value => fmtMoney(value), formatPct: value => fmtPct(value), hideValues });
    return homeCard(id, "Insights", "", cards.length
      ? `<div class="home-insights-grid">${cards.map(ins => `<article class="home-insight tone-${esc(ins.tone)}" data-insight="${esc(ins.id)}">
          <span class="home-insight-icon" aria-hidden="true">${esc(ins.icon)}</span><p>${esc(ins.sentence)}</p></article>`).join("")}</div>`
      : homeEmpty("Add income or expenses to unlock local insights.", "income", "+ Add Income"));
  }

  if (id === "income") {
    const persons = (DB.income && DB.income.persons) || [];
    const pay = persons.map(p => ({ label: p.name, years: (p.salaryYears || []).slice().sort((a, b) => a.year - b.year) }))
      .filter(p => p.years.length);
    if (!pay.length) return homeCard(id, "Income", "", homeEmpty("No income recorded yet.", "income", "+ Add Income"));
    const now = homeColored(pay.map(p => ({ label: p.label, value: incomeTotalsForYear(p.years[p.years.length - 1]).inHand })));
    const trends = hideValues ? "" : pay.filter(p => p.years.length > 1).map(p => {
      const ctc = p.years.map(y => ({ netWorth: incomeTotalsForYear(y).yearlyCtc }));
      const first = ctc[0].netWorth, last = ctc[ctc.length - 1].netWorth;
      return `<div class="home-trend"><span class="small muted">${esc(p.label)} yearly pay ${p.years[0].year}–${p.years[p.years.length - 1].year}${first ? " · " + (last >= first ? "+" : "") + esc(fmtPct(last / first - 1)) : ""}</span>${netWorthSpark(ctc, p.label + " yearly pay")}</div>`;
    }).join("");
    const latestOneTime = pay.reduce((s, p) => s + incomeTotalsForYear(p.years[p.years.length - 1]).oneTimeBonus, 0);
    const bonusNote = latestOneTime > 0 ? `<div class="small muted">One-time bonus (separate): ${esc(fmtMoney(latestOneTime))}</div>` : "";
    return homeCard(id, "Income", `<span>In-hand by person</span>${homeLink("income", "Income")}`,
      (hideValues ? `<div class="home-chart-private">Income chart hidden</div>` : barChart(now)) + trends + bonusNote);
  }

  if (id === "family") {
    const byOwner = {};
    countedHoldings(DB.portfolio).forEach(p => { const k = p.owner || "Family"; byOwner[k] = (byOwner[k] || 0) + Math.max(0, num(p.currentValue)); });
    DB.gold.forEach(g => { const k = g.person || "Family"; byOwner[k] = (byOwner[k] || 0) + num(g.grams) * num(g.perGramValue); });
    const items = homeColored(Object.entries(byOwner).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1])
      .map(([label, value]) => ({ label, value })));
    return homeCard(id, "Family", `<span>Who holds what</span>${homeLink("portfolio", "Portfolio")}`,
      items.length ? donutChart(items, 140, { hideValues }) : homeEmpty("No holdings recorded yet.", "portfolio", "+ Add Holding"));
  }

  if (id === "live") {
    const rows = DB.portfolio.filter(p => p.liveSync).sort((a, b) => num(b.currentValue) - num(a.currentValue));
    const total = rows.reduce((s, p) => s + num(p.currentValue), 0);
    const max = Math.max(...rows.map(p => num(p.currentValue)), 1);
    const unassignedValue = liveOverview && Array.isArray(liveOverview.accounts)
      ? liveOverview.accounts.filter(a => a.has_data && !a.owner).reduce((s, a) => s + num(a.value), 0)
      : 0;
    const unassignedNote = unassignedValue > 0 ? ` · +${esc(fmtMoney(unassignedValue))} unassigned in Live` : "";
    return homeCard(id, "Live investments", `<span>${esc(fmtMoney(total))}${unassignedNote}</span>${homeLink("live", "Open")}`,
      rows.length ? `<div class="home-scroll">${rows.map(p => `<div class="home-mini">
          <div class="home-line"><span>${esc(p.category)} ${liveSyncBadge(p)}</span><span>${esc(fmtMoney(num(p.currentValue)))}</span></div>
          <div class="home-goal-progress"><i style="width:${hideValues ? 0 : (num(p.currentValue) / max * 100).toFixed(1)}%"></i></div></div>`).join("")}</div>`
        : homeEmpty("No synced broker holdings yet.", "live", "Open Live Investments"));
  }

  if (id === "cards") {
    const active = DB.cards.filter(c => c.status !== "closed");
    const byBank = {};
    active.forEach(c => { const k = (c.bank || "").trim() || "Other"; byBank[k] = (byBank[k] || 0) + 1; });
    const items = homeColored(Object.entries(byBank).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([label, value]) => ({ label, value })));
    const fees = active.reduce((s, c) => s + num(c.fees), 0);
    return homeCard(id, "Cards", `<span>${active.length} active · fees ${esc(fmtMoney(fees))}/yr</span>${homeLink("cards", "Cards")}`,
      items.length ? barChart(items, { fmt: v => v + (v === 1 ? " card" : " cards") }) : homeEmpty("No cards recorded yet.", "cards", "+ Add Card"));
  }

  if (id === "lending") {
    /* Each year stands alone on the Lending page (carry-forwards are typed by hand), so show the latest one. */
    const people = DB.ledgers.map(p => {
      const years = ledgerTotals(p.transactions).byYear;
      const latest = years.find(y => y.year !== "—") || years[0];
      return { name: p.person, net: latest ? latest.net : 0, year: latest ? latest.year : "" };
    }).sort((a, b) => Math.abs(b.net) - Math.abs(a.net));
    const receive = people.reduce((s, p) => s + Math.max(0, p.net), 0);
    const owe = people.reduce((s, p) => s + Math.max(0, -p.net), 0);
    const max = Math.max(...people.map(p => Math.abs(p.net)), 1);
    return homeCard(id, "Lending", `<span>${esc(fmtMoney(receive))} to receive${owe ? " · " + esc(fmtMoney(owe)) + " to pay" : ""}</span>${homeLink("lending", "Lending")}`,
      people.length ? people.slice(0, 5).map(p => `<div class="home-mini">
          <div class="home-line"><span>${esc(p.name)} <span class="muted">· ${p.net > 0.5 ? "owes you" : p.net < -0.5 ? "you owe" : "settled"}${p.year ? " · " + esc(String(p.year)) : ""}</span></span><span>${esc(fmtMoney(Math.abs(p.net)))}</span></div>
          <div class="home-goal-progress"><i style="width:${hideValues ? 0 : (Math.abs(p.net) / max * 100).toFixed(1)}%;background:${p.net < 0 ? "var(--red)" : "var(--green)"}"></i></div></div>`).join("")
        : homeEmpty("Nothing lent or borrowed yet.", "lending", "+ Add Person"));
  }

  if (id === "documents") {
    const docs = DB.documents || [];
    const byType = {};
    docs.forEach(d => { const k = d.type === "link" ? "Links" : d.type === "file" ? "Files" : "Notes"; byType[k] = (byType[k] || 0) + 1; });
    const items = homeColored(Object.entries(byType).map(([label, value]) => ({ label, value })));
    return homeCard(id, "Documents", `<span>${docs.length} stored</span>${homeLink("documents", "Documents")}`,
      docs.length ? barChart(items, { fmt: v => String(v) }) + `<div>${docs.slice(-4).reverse().map(d => `<div class="home-line"><span>${esc(d.title || d.name || "Untitled")}</span></div>`).join("")}</div>`
        : homeEmpty("No files or links stored yet.", "documents", "+ Add Document"));
  }

  if (id === "fire") {
    const fire = FireModel.computeFirePlan(DB, DB.settings.fire);
    let primary = "Add income and expenses", secondary = "Open the planner to complete the required inputs.", ring = "";
    if (fire.ready) {
      /* The same calculation as the FIRE page, so the two can never disagree. */
      const inputs = { ...fire.effective };
      if (!("targetAge" in fire.settings.plan) && !("targetAge" in fire.settings.edits)) delete inputs.targetAge;
      const out = FirePlanModel.planner(inputs), r = out.report, age = Math.round(out.target.age);
      primary = hideValues ? "Projection hidden" : out.fire ? `Free at ${Math.ceil(out.fire.age - 1e-6)}` : "Not reached by age 75";
      const exclRE = !fire.settings.includeRealEstate && fire.mapping.excludedRealEstate > 0;
      secondary = hideValues ? "Target hidden" : `${fmtMoney(r.total)} needed to stop at ${age}, in today's money${exclRE ? " · excl. real estate" : ""}`;
      if (!hideValues && r.total > 0) {
        /* Held today, after loans: the FIRE page's "What is yours after loans". */
        const p = out.inputs;
        const held = p.investments + p.cash + num(inputs.epf) + num(inputs.nps) - p.loans.reduce((sum, loan) => sum + loan.balance, 0);
        const share = Math.max(0, Math.min(1, held / r.total));
        ring = gaugeArc(share, fmtPct(share), "held today, after loans", "var(--accent)");
      }
    }
    return homeCard(id, "FIRE", homeLink("fire", "Planner"), `${ring}<div class="home-fire-value">${esc(primary)}</div><div class="muted small">${esc(secondary)}</div>`);
  }
  return "";
}

/* ---------- Fold snapshot ---------- */
/* The app never calls Fold here: it only merges the snapshot file saved on this computer. */
let foldSnapshot = null;

function foldBadge(row) {
  if (!row || row.source !== "fold") return "";
  const asOf = rowDate(row);
  return `<span class="chip synced">From Fold${asOf ? " · updated " + esc(fmtDate(asOf)) : ""}</span>`;
}

function foldUpdateControl() {
  if (!foldSnapshot || !foldSnapshot.present) return "";
  const age = foldSnapshot.ageDays;
  const when = age <= 0 ? "today" : age === 1 ? "yesterday" : `${age} days ago`;
  const help = "Loads the Fold snapshot saved on this computer. The app does not contact Fold itself: to get newer figures, ask Claude to refresh the Fold snapshot, then press this button.";
  return `<div class="home-fold">
    <button class="btn small secondary" title="${esc(help)}" onclick="updateFromFold(this)">Update from Fold</button>
    <span class="small ${foldSnapshot.stale ? "home-stale" : "muted"}">Snapshot from ${esc(when)}${foldSnapshot.stale ? " — out of date" : ""}</span>
    <span class="home-help" tabindex="0" title="${esc(help)}" aria-label="${esc(help)}">?</span></div>`;
}

async function updateFromFold(button) {
  button.disabled = true;
  try {
    if (!await flushPendingSave()) throw new Error("Unsaved changes could not be written, so nothing was imported.");
    const response = await fetch("/api/fold/import", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    const report = await response.json();
    if (!response.ok) throw new Error(report.error || "The snapshot could not be imported.");
    if (!report.changed) { toast("Already up to date with the snapshot."); button.disabled = false; return; }
    location.reload();
  } catch (error) { toast(error.message, true); button.disabled = false; }
}

async function loadFoldSnapshot() {
  try {
    const response = await fetch("/api/fold/snapshot", { cache: "no-store" });
    if (!response.ok) return;
    foldSnapshot = await response.json();
    if (currentPage === "dashboard") render();
  } catch (_) { /* the Fold add-on is optional */ }
}

let liveOverview = null;
async function loadLiveOverview() {
  try {
    const response = await fetch("/api/invest/overview", { cache: "no-store" });
    if (!response.ok) return;
    liveOverview = await response.json();
    if (currentPage === "dashboard") render();
  } catch (_) { /* optional */ }
}

function customizeHomeWidgets() {
  const metaById = Object.fromEntries(HOME_WIDGET_META.map(m => [m.id, m]));
  let draft = normalizeHomeWidgets(DB.settings.homeWidgets).map(w => ({ ...w }));

  const drawList = ov => {
    const host = el("#hwList", ov);
    host.innerHTML = draft.map((w, idx) => {
      const meta = metaById[w.id] || { label: w.id, description: "" };
      return `<div class="hw-row" data-id="${esc(w.id)}">
        <label>
          <input type="checkbox" data-idx="${idx}" ${w.visible ? "checked" : ""}>
          <span class="hw-row-text"><b>${esc(meta.label)}</b><span>${esc(meta.description)}</span></span>
        </label>
        <div class="hw-order">
          <button type="button" class="btn ghost small" data-move="${idx}" data-dir="-1" ${idx === 0 ? "disabled" : ""} aria-label="Move ${esc(meta.label)} up">↑</button>
          <button type="button" class="btn ghost small" data-move="${idx}" data-dir="1" ${idx === draft.length - 1 ? "disabled" : ""} aria-label="Move ${esc(meta.label)} down">↓</button>
        </div>
      </div>`;
    }).join("");
    els('input[type="checkbox"]', host).forEach(cb => {
      cb.onchange = () => { draft[Number(cb.dataset.idx)].visible = cb.checked; };
    });
    els('[data-move]', host).forEach(btn => {
      btn.onclick = () => {
        const i = Number(btn.dataset.move), dir = Number(btn.dataset.dir), j = i + dir;
        if (j < 0 || j >= draft.length) return;
        const tmp = draft[i]; draft[i] = draft[j]; draft[j] = tmp;
        drawList(ov);
      };
    });
  };

  const ov = openModal(`
    <h3>Customize Home Widgets</h3>
    <p class="muted small mb">Choose which widgets appear on Home and adjust their order.</p>
    <div id="hwList" class="hw-list"></div>
    <div class="modal-actions" style="justify-content:space-between">
      <button type="button" class="btn ghost small" id="hwReset">Reset defaults</button>
      <div style="display:flex;gap:10px">
        <button type="button" class="btn ghost" onclick="closeModal()">Cancel</button>
        <button type="button" class="btn" id="hwSave">Save</button>
      </div>
    </div>`);
  drawList(ov);
  el("#hwReset", ov).onclick = () => {
    draft = normalizeHomeWidgets([]);
    drawList(ov);
  };
  el("#hwSave", ov).onclick = () => {
    DB.settings.homeWidgets = draft.map(w => ({ id: w.id, visible: Boolean(w.visible) }));
    closeModal();
    save();
    render();
  };
}

PAGES.dashboard = () => {
  const totals = computeHomeTotals(DB);
  const widgets = normalizeHomeWidgets(DB.settings.homeWidgets).filter(w => w.visible);
  const hasAnyData = totals.inHand > 0 || totals.outflow > 0 || totals.assets > 0 || totals.liabilities > 0
    || ["goals", "portfolio", "gold", "cards", "documents", "lending", "monthlyInvestments", "expenses", "loans"]
      .some(key => (DB[key] || []).length > 0);

  const emptyOnboarding = !hasAnyData ? `<div class="home-empty-card">
    <div>Start by adding your income, monthly expenses, or holdings — insights and charts update automatically.</div>
    <div class="home-empty-actions">
      <button class="btn small secondary" onclick="navigate('income')">+ Add Income</button>
      <button class="btn small secondary" onclick="navigate('expenses')">+ Add Expense</button>
      <button class="btn small secondary" onclick="navigate('portfolio')">+ Add Holding</button>
    </div>
  </div>` : "";

  const widgetsHTML = !hasAnyData ? "" : widgets.length
    ? `<div class="home-dashboard-grid">${widgets.map(w => renderHomeWidget(w.id, totals)).join("")}</div>`
    : `<div class="home-empty-card"><div>All home widgets are hidden.</div>
        <button class="btn small secondary" onclick="customizeHomeWidgets()">Customize widgets</button></div>`;

  const now = new Date();
  const hour = now.getHours();
  const greeting = hour < 12 ? "Good morning" : (hour < 18 ? "Good afternoon" : "Good evening");
  let today;
  try {
    today = new Intl.DateTimeFormat(DB.settings.locale || "en-IN", {
      weekday: "long", day: "numeric", month: "long",
    }).format(now);
  } catch (_) {
    today = new Intl.DateTimeFormat("en-IN", {
      weekday: "long", day: "numeric", month: "long",
    }).format(now);
  }

  return pageHead(greeting,
      esc(today),
      `<button class="btn secondary" onclick="customizeHomeWidgets()">Customize</button>`) +
    `<div class="home-shell">
      ${emptyOnboarding}
      ${widgetsHTML}
    </div>`;
};

/* ================= INCOME ================= */
PAGES.income = () => {
  const persons = DB.income.persons || [];
  const allYears = [...new Set(persons.flatMap(p => (p.salaryYears || []).map(y => y.year)))].sort((a, b) => b - a);
  const dl = k => predList(k).map(o => `<option value="${esc(o)}">`).join("");
  const hasMultiYear = persons.some(p => (p.salaryYears || []).length >= 2);
  const yearSel = allYears.length > 1 ? `<select onchange="incomeYear=this.value==='null'?null:+this.value;render()">
      <option value="null"${incomeYear === null ? " selected" : ""}>Latest year</option>
      ${allYears.map(y => `<option value="${y}"${incomeYear === y ? " selected" : ""}>${y}</option>`).join("")}
    </select>` : "";
  const controlBar = persons.length ? `<div class="filter-bar" style="margin-bottom:16px">${yearSel}</div>` : "";

  /* family-level totals */
  const familySummary = persons.length > 0 ? (() => {
    const included = persons.map(p => ({ p, yr: selectedYearEntry(p) })).filter(x => x.yr);
    const missing = persons.filter(p => !selectedYearEntry(p));
    const tots = included.map(x => incomeTotalsForYear(x.yr));
    const fMonthlyInHand = tots.reduce((s, t) => s + t.inHand, 0);
    const fMonthlyCtc    = tots.reduce((s, t) => s + t.monthlyCtc, 0);
    const fYearlyCtc     = tots.reduce((s, t) => s + t.yearlyCtc, 0);
    const fVariablePay   = tots.reduce((s, t) => s + t.variablePay, 0);
    const fOneTimeBonus  = tots.reduce((s, t) => s + t.oneTimeBonus, 0);
    const earnerNote = included.length
      ? included.map(x => esc(x.p.name)).join(" + ")
        + (missing.length ? ` (no ${incomeYear === null ? "salary" : esc(String(incomeYear))} data for ${missing.map(p => esc(p.name)).join(", ")})` : "")
      : `No salary data for ${incomeYear === null ? "any year" : esc(String(incomeYear))}`;
    return `<div class="panel earner-head" style="margin-bottom:18px">
      <h2 style="color:#fff;margin-bottom:12px">Family Total${incomeYear !== null ? ` (${esc(String(incomeYear))})` : ""}</h2>
      <div class="grid kpis" style="margin-bottom:0">
        <div class="kpi"><div class="label">Monthly In-Hand</div><div class="value">${fmtMoney(fMonthlyInHand)}</div>
          <div class="delta muted">${earnerNote}</div></div>
        <div class="kpi"><div class="label">Monthly CTC</div><div class="value">${fmtMoney(fMonthlyCtc)}</div></div>
        <div class="kpi"><div class="label">Yearly Pay (CTC)</div><div class="value">${fmtMoney(fYearlyCtc)}</div>
          <div class="delta muted">base + ${fmtMoney(fVariablePay)} variable · excl. one-time bonus</div></div>
        <div class="kpi"><div class="label">One-Time Bonus</div><div class="value">${fmtMoney(fOneTimeBonus)}</div>
          <div class="delta muted">shown separately from yearly pay</div></div>
      </div></div>`;
  })() : "";

  return pageHead("Income",
    "CTC = Gross + CTC-only · In-Hand = Gross − Deductions · Yearly pay includes variable pay; one-time bonus is shown separately",
    `<button class="btn" onclick="addEarner()">+ Add Earner</button>`) +
    `<datalist id="dlIncomeComp">${dl("incomeComponents")}</datalist>
     <datalist id="dlDedComp">${dl("deductionComponents")}</datalist>` +
    controlBar + familySummary +
    (persons.length ? persons.map((p, pi) => incomeEarnerHTML(p, pi)).join("")
      : '<div class="panel"><div class="empty">No earners yet — add one to start.</div></div>') +
    (hasMultiYear ? salaryGrowthChart(persons) : "");
};

function incomeEarnerHTML(p, pi) {
  const yr = selectedYearEntry(p);
  const yi = yr ? (p.salaryYears || []).indexOf(yr) : -1;
  const allPersonYears = (p.salaryYears || []).map(y => y.year).sort((a, b) => b - a);

  const yearPills = `
    <div style="margin-top:6px;display:flex;gap:6px;flex-wrap:wrap;align-items:center">
      ${allPersonYears.map(y => {
        const isActive = incomeYear === y || (incomeYear === null && y === allPersonYears[0]);
        return `<button class="chip${isActive ? " green" : ""}" onclick="incomeYear=${y};render()" style="cursor:pointer;border:0">${y}</button>`;
      }).join("")}
      <button class="btn small secondary" onclick="addSalaryYear(${pi})">+ Year</button>
    </div>`;

  const header = `<div class="panel earner-head">
    <h2 style="color:#fff">${esc(p.name)}
      <span>
        <button class="btn small secondary" onclick="renameEarner(${pi})">Rename</button>
        <button class="btn small danger" onclick="delEarner(${pi})">Delete</button>
      </span>
    </h2>${yearPills}`;

  if (!yr) {
    const lbl = incomeYear === null ? "any year" : String(incomeYear);
    return header + `</div><div class="panel"><div class="empty">No salary data for ${esc(lbl)}.
      <button class="btn small secondary" onclick="addSalaryYear(${pi})">+ Add salary for this year</button></div></div>`;
  }

  const t = incomeTotalsForYear(yr);

  const compRows = (yr.components || []).map((c, ci) => `
    <tr>
      <td><input class="inline-input wide" list="dlIncomeComp" value="${esc(c.component)}"
        onchange="updComp(${pi},${yi},${ci},'component',this.value)"></td>
      <td><select class="inline-select" onchange="updComp(${pi},${yi},${ci},'scope',this.value)">
        <option value="gross"${c.scope !== "ctc" ? " selected" : ""}>Gross</option>
        <option value="ctc"${c.scope === "ctc" ? " selected" : ""}>CTC only</option></select></td>
      ${amountCell(num(c.amount), `updComp(${pi},${yi},${ci},'amount',this.value)`)}
      <td class="num muted">${fmtMoney(num(c.amount) * 12)}</td>
      <td style="width:30px"><button class="icon-btn danger" onclick="delComp(${pi},${yi},${ci})">✕</button></td>
    </tr>`).join("");

  const dedRows = (yr.deductions || []).map((c, ci) => `
    <tr>
      <td><input class="inline-input wide" list="dlDedComp" value="${esc(c.component)}"
        onchange="updDed(${pi},${yi},${ci},'component',this.value)"></td>
      ${amountCell(num(c.amount), `updDed(${pi},${yi},${ci},'amount',this.value)`)}
      <td class="num muted">${fmtMoney(num(c.amount) * 12)}</td>
      <td style="width:30px"><button class="icon-btn danger" onclick="delDed(${pi},${yi},${ci})">✕</button></td>
    </tr>`).join("");

  const varLabel = t.earnedPct !== null
    ? `Earned: ${hideValues ? "•••" : t.earnedPct + "%"} (eligible: ${hideValues ? "•••" : t.eligiblePct + "%"})`
    : `Eligible: ${hideValues ? "•••" : t.eligiblePct + "%"}`;
  const varBadge = t.earnedPct !== null && t.eligiblePct > 0 && t.earnedPct < t.eligiblePct
    ? ` <span class="chip amber">below target</span>` : t.earnedPct !== null && t.earnedPct > t.eligiblePct
    ? ` <span class="chip green">above target</span>` : "";

  const summaryTable = `
    <div style="margin-top:20px">
      <h3 style="margin:0 0 10px;font-size:14px">Summary</h3>
      <div class="table-wrap"><table>
        <thead><tr><th>Item</th><th class="num">Monthly</th><th class="num">Yearly</th></tr></thead>
        <tbody>
          <tr><td>Gross</td><td class="num">${fmtMoney(t.gross)}</td><td class="num">${fmtMoney(t.gross * 12)}</td></tr>
          <tr><td>CTC base</td><td class="num">${fmtMoney(t.monthlyCtc)}</td><td class="num">${fmtMoney(t.yearlyCtcBase)}</td></tr>
          <tr><td class="muted" style="padding-left:12px">↳ Variable pay</td><td class="num muted">—</td><td class="num">${fmtMoney(t.variablePay)}</td></tr>
          <tr class="subtotal"><td>Yearly Pay (Total CTC)</td><td class="num">${fmtMoney(t.monthlyCtc)}</td><td class="num">${fmtMoney(t.yearlyCtc)}</td></tr>
          <tr><td class="muted">One-time bonus (separate)</td><td class="num muted">—</td><td class="num">${fmtMoney(t.oneTimeBonus)}</td></tr>
          <tr><td style="border-top:1px solid var(--line)">Deductions</td><td class="num neg" style="border-top:1px solid var(--line)">${fmtMoney(t.ded)}</td><td class="num neg" style="border-top:1px solid var(--line)">${fmtMoney(t.ded * 12)}</td></tr>
          <tr class="subtotal"><td>In-Hand</td>
            <td class="num ${t.inHand >= 0 ? "pos" : "neg"}">${fmtMoney(t.inHand)}</td>
            <td class="num ${t.inHand >= 0 ? "pos" : "neg"}">${fmtMoney(t.inHand * 12)}</td></tr>
        </tbody>
      </table></div>
    </div>`;

  return header + `
    <div class="grid kpis" style="margin-bottom:0;margin-top:12px">
      <div class="kpi"><div class="label">Monthly CTC</div><div class="value">${fmtMoney(t.monthlyCtc)}</div>
        <div class="delta muted">gross + ${fmtMoney(t.ctcOnly)} CTC-only</div></div>
      <div class="kpi"><div class="label">Yearly Pay (CTC)</div><div class="value">${fmtMoney(t.yearlyCtc)}</div>
        <div class="delta muted">${fmtMoney(t.yearlyCtcBase)} base + ${fmtMoney(t.variablePay)} variable · excl. one-time bonus</div></div>
      <div class="kpi"><div class="label">One-Time Bonus</div><div class="value">${fmtMoney(t.oneTimeBonus)}</div>
        <div class="delta muted">shown separately from yearly pay</div></div>
      <div class="kpi"><div class="label">Monthly In-Hand</div><div class="value pos">${fmtMoney(t.inHand)}</div>
        <div class="delta muted">gross − deductions only</div></div>
    </div>
  </div>
  <div class="grid two-col">
    <div class="panel">
      <h2>Salary Components
        <button class="btn small secondary" onclick="addComp(${pi},${yi})">+ Row</button>
        <button class="btn small secondary" onclick="importPayslip(${pi},${yi})" style="margin-left:6px">↑ Import</button>
      </h2>
      <div class="table-wrap"><table>
        <thead><tr><th>Component</th><th>Scope</th><th class="num">Monthly</th><th class="num">Annual</th><th></th></tr></thead>
        <tbody>${compRows}</tbody>
      </table></div>
      <p class="muted small mt">"CTC only" = employer-side money not in gross (e.g. Employer PF).</p>

      <h3 style="margin:16px 0 10px;font-size:14px">Variable Pay &amp; Bonus</h3>
      <div class="fld-row" style="gap:12px">
        <label class="fld"><span>Variable eligible (% of annual CTC)</span>
          <input ${hiddenAttrs()} step="any" min="0" max="100" style="width:100%"
            value="${t.eligiblePct || ""}" placeholder="0"
            onchange="updVariable(${pi},${yi},'variablePctEligible',this.value)">
        </label>
        <label class="fld"><span>Variable earned (% of CTC — blank = use eligible)</span>
          <input ${hiddenAttrs()} step="any" min="0" max="100" style="width:100%"
            value="${t.earnedPct !== null ? t.earnedPct : ""}" placeholder="same as eligible"
            onchange="updVariable(${pi},${yi},'variablePctEarned',this.value)">
        </label>
      </div>
      <div class="small muted" style="margin:-4px 0 10px">
        ${varLabel} × ${fmtMoney(t.yearlyCtcBase)}/yr = <b>${fmtMoney(t.variablePay)}</b>${varBadge}
      </div>
      <label class="fld"><span>One-time bonus (flat annual amount)</span>
        <input ${hiddenAttrs()} step="any" min="0" style="max-width:220px"
          value="${t.oneTimeBonus || ""}" placeholder="0"
          onchange="updOneTimeBonus(${pi},${yi},this.value)">
      </label>
    </div>
    <div class="panel">
      <h2>Deductions <button class="btn small secondary" onclick="addDed(${pi},${yi})">+ Row</button></h2>
      <div class="table-wrap"><table>
        <thead><tr><th>Deduction</th><th class="num">Monthly</th><th class="num">Annual</th><th></th></tr></thead>
        <tbody>${dedRows}</tbody>
      </table></div>
      ${t.inHand < 0 ? '<p class="small neg mt">⚠ Deductions exceed gross — check amounts.</p>' : ""}
      ${summaryTable}
    </div>
  </div>`;
}
function addEarner() {
  formModal("Add earning member", [{ name: "name", label: "Name", required: true }], v => {
    const curYear = new Date().getFullYear();
    DB.income.persons.push({ name: v.name, salaryYears: [{
      year: curYear, components: [], deductions: [],
      variablePctEligible: 0, variablePctEarned: null, oneTimeBonus: 0
    }]});
    if (!DB.settings.persons.includes(v.name)) DB.settings.persons.push(v.name);
    closeModal(); save(); render();
  });
}
function renameEarner(pi) {
  const p = DB.income.persons[pi];
  formModal("Rename earner", [{ name: "name", label: "Name", value: p.name, required: true }], v => {
    renamePersonEverywhere(p.name, v.name);
    p.name = v.name; closeModal(); save(); render();
  });
}
function personRecordCount(name) {
  const count = (rows, key) => (rows || []).filter(row => row && row[key] === name).length;
  return count(DB.portfolio, "owner") + count(DB.cards, "owner") + count(DB.gold, "person")
    + count(DB.expenses, "person") + count(DB.monthlyInvestments, "person") + count(DB.income.persons, "name");
}
/* The same person is named on holdings, cards, spending and settings; a rename follows them all. */
function renamePersonEverywhere(from, to) {
  if (!from || !to || from === to) return;
  const move = (rows, key) => (rows || []).forEach(row => { if (row && row[key] === from) row[key] = to; });
  move(DB.portfolio, "owner"); move(DB.cards, "owner"); move(DB.gold, "person");
  move(DB.expenses, "person"); move(DB.monthlyInvestments, "person"); move(DB.ledgers, "person");
  const s = DB.settings;
  s.persons = [...new Set((s.persons || []).map(name => name === from ? to : name))];
  if (s.personMeta && s.personMeta[from]) { s.personMeta[to] = s.personMeta[from]; delete s.personMeta[from]; }
  if (s.fire && s.fire.excludeOwners) s.fire.excludeOwners = s.fire.excludeOwners.map(name => name === from ? to : name);
}
function delEarner(pi) {
  confirmModal(`Delete ${DB.income.persons[pi].name} and all their income data?`, () => {
    DB.income.persons.splice(pi, 1); save(); render();
  });
}
function addComp(pi, yi) {
  DB.income.persons[pi].salaryYears[yi].components.push({ component: "New component", amount: 0, scope: "gross" });
  save(true); render();  // flush immediately so an unedited new row survives a quick navigate-away
}
function addDed(pi, yi) {
  DB.income.persons[pi].salaryYears[yi].deductions.push({ component: "New deduction", amount: 0 });
  save(true); render();  // flush immediately so an unedited new row survives a quick navigate-away
}
function updComp(pi, yi, ci, field, val) {
  const c = DB.income.persons[pi].salaryYears[yi].components[ci];
  if (field === "amount") {
    const r = validAmount(val);
    if (!r.ok) { toast("Enter a valid non-negative number", true); render(); return; }
    c.amount = r.n;
  } else if (field === "component") {
    if (!val.trim()) { toast("Component name can't be empty", true); render(); return; }
    c.component = val.trim(); addPred("incomeComponents", c.component);
  } else c[field] = val;
  save(); render();
}
function updDed(pi, yi, ci, field, val) {
  const c = DB.income.persons[pi].salaryYears[yi].deductions[ci];
  if (field === "amount") {
    const r = validAmount(val);
    if (!r.ok) { toast("Enter a valid non-negative number", true); render(); return; }
    c.amount = r.n;
  } else {
    if (!val.trim()) { toast("Deduction name can't be empty", true); render(); return; }
    c.component = val.trim(); addPred("deductionComponents", c.component);
  }
  save(); render();
}
function delComp(pi, yi, ci) { DB.income.persons[pi].salaryYears[yi].components.splice(ci, 1); save(); render(); }
function delDed(pi, yi, ci) { DB.income.persons[pi].salaryYears[yi].deductions.splice(ci, 1); save(); render(); }
function updVariable(pi, yi, field, val) {
  const yr = DB.income.persons[pi].salaryYears[yi];
  const raw = String(val == null ? "" : val).trim();
  if (field === "variablePctEarned" && raw === "") {
    yr.variablePctEarned = null;
    save(); render(); return;
  }
  const r = validAmount(raw);
  if (!r.ok || r.n > 100) {
    toast("Enter a valid percentage between 0 and 100", true);
    render();
    return;
  }
  yr[field] = r.n;
  save(); render();
}
function updOneTimeBonus(pi, yi, val) {
  const r = validAmount(val);
  if (!r.ok) { toast("Enter a valid non-negative number", true); render(); return; }
  DB.income.persons[pi].salaryYears[yi].oneTimeBonus = r.n;
  save(); render();
}
async function importPayslip(pi, yi) {
  let status;
  try {
    status = await fetch("/api/gemini-status").then(r => r.json());
  } catch {
    toast("Could not reach server", true); return;
  }
  if (!status.available) {
    toast("Gemini API key not set. Add GEMINI_API_KEY to your environment and restart the server.", true);
    return;
  }

  const ov = openModal(`
    <h3>Import from Payslip / Offer Letter</h3>
    <p class="muted small" style="margin:8px 0 16px">PDF, PNG, JPG accepted &middot; file sent to Google Gemini for AI extraction</p>
    <div class="drop-zone" id="psipDrop" style="cursor:pointer;padding:32px 20px;text-align:center;border:2px dashed var(--line);border-radius:var(--radius)">
      Click or drop file here<br><span class="small muted">PDF, PNG, JPG, WEBP &mdash; up to 20 MB</span>
    </div>
    <input type="file" id="psipFile" accept=".pdf,.png,.jpg,.jpeg,.webp" style="display:none">
    <div id="psipStatus" style="display:none;margin-top:14px" class="muted small"></div>
    <div class="modal-actions"><button class="btn ghost" onclick="closeModal()">Cancel</button></div>`);

  const dz = el("#psipDrop", ov);
  const fi = el("#psipFile", ov);
  dz.onclick = () => fi.click();
  dz.ondragover = e => { e.preventDefault(); dz.style.background = "var(--bg)"; };
  dz.ondragleave = () => { dz.style.background = ""; };
  dz.ondrop = e => { e.preventDefault(); dz.style.background = ""; doExtract(e.dataTransfer.files[0]); };
  fi.onchange = () => doExtract(fi.files[0]);

  async function setStatus(msg, isErr) {
    const s = el("#psipStatus", ov);
    s.style.display = "";
    s.textContent = msg;
    s.className = isErr ? "neg small" : "muted small";
  }

  async function doExtract(file) {
    if (!file) return;
    dz.style.display = "none";
    setStatus("Uploading…");
    try {
      const upR = await fetch("/api/upload?name=" + encodeURIComponent(file.name),
        { method: "POST", body: file });
      const upJ = await upR.json();
      if (!upR.ok) throw new Error(upJ.error || "Upload failed");

      setStatus("Extracting with Gemini " + (status.preferred || "flash") + "…");
      const exR = await fetch("/api/extract-payslip", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ filename: upJ.name }),
      });
      const exJ = await exR.json();
      if (!exR.ok) throw new Error(exJ.error || "Extraction failed");

      closeModal();
      showExtractionPreview(pi, yi, exJ.extracted, exJ.model);
    } catch (e) {
      setStatus("Failed: " + e.message + " — enter details manually.", true);
      dz.style.display = "";
    }
  }
}

function showExtractionPreview(pi, yi, data, modelUsed) {
  const p = DB.income.persons[pi];
  const comps  = (data.components  || []).map((c, i) => ({ ...c, _i: i }));
  const deds   = (data.deductions   || []).map((c, i) => ({ ...c, _i: i }));
  const varPct = data.variablePctEligible != null ? data.variablePctEligible : "";
  const bonus  = data.oneTimeBonus != null ? data.oneTimeBonus : "";
  const yr     = data.year || new Date().getFullYear();

  const compRows = comps.map((c, i) => `
    <tr>
      <td><input class="inline-input wide" id="ec_name_${i}" value="${esc(c.component)}"></td>
      <td><select class="inline-select" id="ec_scope_${i}">
        <option value="gross"${c.scope !== "ctc" ? " selected" : ""}>Gross</option>
        <option value="ctc"${c.scope === "ctc" ? " selected" : ""}>CTC only</option></select></td>
      <td class="num"><input class="inline-input" id="ec_amt_${i}" value="${num(c.amount)}"></td>
    </tr>`).join("");

  const dedRows = deds.map((c, i) => `
    <tr>
      <td><input class="inline-input wide" id="ed_name_${i}" value="${esc(c.component)}"></td>
      <td class="num"><input class="inline-input" id="ed_amt_${i}" value="${num(c.amount)}"></td>
    </tr>`).join("");

  openModal(`
    <h3>Review Extracted Data — ${esc(p.name)}</h3>
    <p class="muted small" style="margin:4px 0 16px">Extracted via ${esc(modelUsed || "Gemini")} &middot; Review and edit before applying &middot; All amounts monthly</p>
    ${comps.length ? `
      <h4 style="margin:0 0 8px;font-size:13px">Salary Components</h4>
      <div class="table-wrap" style="margin-bottom:16px"><table>
        <thead><tr><th>Component</th><th>Scope</th><th class="num">Monthly (₹)</th></tr></thead>
        <tbody>${compRows}</tbody>
      </table></div>` : '<p class="muted small">No salary components extracted.</p>'}
    ${deds.length ? `
      <h4 style="margin:0 0 8px;font-size:13px">Deductions</h4>
      <div class="table-wrap" style="margin-bottom:16px"><table>
        <thead><tr><th>Deduction</th><th class="num">Monthly (₹)</th></tr></thead>
        <tbody>${dedRows}</tbody>
      </table></div>` : ""}
    <div class="fld-row" style="gap:12px;margin-bottom:16px">
      <label class="fld"><span>Variable eligible (% of CTC)</span>
        <input type="number" step="any" min="0" max="100" id="ep_varPct" value="${varPct}" placeholder="0" style="width:100%"></label>
      <label class="fld"><span>One-time bonus (annual ₹)</span>
        <input type="number" step="any" min="0" id="ep_bonus" value="${bonus}" placeholder="0" style="width:100%"></label>
      <label class="fld"><span>Salary year</span>
        <input type="number" min="2000" max="2100" id="ep_year" value="${yr}" style="width:100%"></label>
    </div>
    <div class="modal-actions">
      <button class="btn ghost" onclick="closeModal()">Cancel</button>
      <button class="btn" onclick="applyExtraction(${pi})">Apply to ${esc(p.name)}</button>
    </div>
    <p class="muted small" style="margin-top:10px">Applying will replace the existing components &amp; deductions for the selected year.</p>`,
    { comps, deds, compLen: comps.length, dedLen: deds.length });
}

function applyExtraction(pi) {
  const year = parseInt(el("#ep_year").value, 10);
  if (!year) { toast("Invalid year", true); return; }

  const components = [];
  let i = 0;
  while (el("#ec_name_" + i)) {
    const name = (el("#ec_name_" + i).value || "").trim();
    const amt  = parseFloat(el("#ec_amt_"  + i).value) || 0;
    const scp  = el("#ec_scope_" + i).value;
    if (name) components.push({ component: name, amount: amt, scope: scp });
    i++;
  }

  const deductions = [];
  let j = 0;
  while (el("#ed_name_" + j)) {
    const name = (el("#ed_name_" + j).value || "").trim();
    const amt  = parseFloat(el("#ed_amt_"  + j).value) || 0;
    if (name) deductions.push({ component: name, amount: amt });
    j++;
  }

  const varPct  = el("#ep_varPct").value.trim();
  const bonus   = el("#ep_bonus").value.trim();
  const p       = DB.income.persons[pi];
  let yr        = (p.salaryYears || []).find(y => y.year === year);

  if (!yr) {
    yr = { year, components: [], deductions: [], variablePctEligible: 0, variablePctEarned: null, oneTimeBonus: 0 };
    (p.salaryYears = p.salaryYears || []).push(yr);
    p.salaryYears.sort((a, b) => b.year - a.year);
  }

  yr.components = components;
  yr.deductions = deductions;
  if (varPct !== "") yr.variablePctEligible = parseFloat(varPct) || 0;
  if (bonus  !== "") yr.oneTimeBonus        = parseFloat(bonus)  || 0;

  incomeYear = year;
  closeModal(); save(); render();
  toast("Applied extracted data for " + year);
}

function addSalaryYear(pi) {
  const p = DB.income.persons[pi];
  const existing = (p.salaryYears || []).map(y => y.year);
  const curYear = new Date().getFullYear();
  const nextYear = existing.length ? Math.max(...existing) + 1 : curYear;
  formModal(`Add salary year — ${p.name}`, [
    { name: "year", label: "Year", type: "number", value: nextYear, required: true, min: 2000 },
    { name: "copyFrom", label: "Copy from year (empty = start fresh)", type: "select",
      value: "", options: [["", "— Start fresh —"], ...(p.salaryYears || []).map(y => [String(y.year), String(y.year)])] },
  ], v => {
    const yr = num(v.year);
    if (existing.includes(yr)) { toast(`Year ${yr} already exists for ${p.name}`, true); return; }
    let entry;
    if (v.copyFrom) {
      const src = (p.salaryYears || []).find(y => y.year === num(v.copyFrom));
      if (src) entry = { ...JSON.parse(JSON.stringify(src)), year: yr, variablePctEarned: null, oneTimeBonus: 0 };
    }
    if (!entry) entry = { year: yr, components: [], deductions: [], variablePctEligible: 0, variablePctEarned: null, oneTimeBonus: 0 };
    p.salaryYears.push(entry);
    incomeYear = yr;
    closeModal(); save(); render();
  });
}
function salaryGrowthChart(persons) {
  const multi = persons.filter(p => (p.salaryYears || []).length >= 2);
  if (!multi.length) return "";
  const allYears = [...new Set(multi.flatMap(p => (p.salaryYears || []).map(y => y.year)))].sort((a, b) => a - b);
  if (allYears.length < 2) return "";
  if (hideValues) return `<div class="panel"><h2>Salary Growth</h2><div class="empty">Hidden while values are hidden.</div></div>`;
  const series = multi.map((p, i) => {
    const map = {};
    (p.salaryYears || []).forEach(yr => { map[yr.year] = incomeTotalsForYear(yr).yearlyCtc; });
    return { name: p.name, color: PALETTE[i % PALETTE.length], map };
  });
  const maxVal = Math.max(...series.flatMap(s => Object.values(s.map)), 1);
  const narrow = window.innerWidth < 760;
  const W = narrow ? 440 : 1180, H = 260, PL = 82, PR = 20, PT = 20, PB = 40;
  const cW = W - PL - PR, cH = H - PT - PB;
  const xStep = allYears.length > 1 ? cW / (allYears.length - 1) : cW;
  const xOf = i => PL + i * xStep;
  const yOf = v => PT + cH - (v / maxVal * cH);
  const grid = [0, 0.25, 0.5, 0.75, 1].map(pct => {
    const y = PT + cH * (1 - pct), v = maxVal * pct;
    return `<line x1="${PL}" y1="${y}" x2="${W - PR}" y2="${y}" stroke="var(--line)" stroke-dasharray="4,4"/>
      <text x="${PL - 6}" y="${y + 4}" text-anchor="end" font-size="11" fill="var(--muted)">${fmtMoney(v, true)}</text>`;
  }).join("");
  const xLabels = allYears.map((y, i) =>
    `<text x="${xOf(i)}" y="${H - 8}" text-anchor="middle" font-size="12" fill="var(--ink)">${y}</text>`).join("");
  const seriesSVG = series.map(s => {
    const pts = allYears.map((y, i) => s.map[y] !== undefined ? { x: xOf(i), y: yOf(s.map[y]), v: s.map[y] } : null).filter(Boolean);
    if (!pts.length) return "";
    const line = pts.length >= 2 ? `<polyline points="${pts.map(p => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ")}"
      fill="none" stroke="${s.color}" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round"/>` : "";
    const dots = pts.map(p => `<g><circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="5" fill="${s.color}" stroke="var(--panel)" stroke-width="2"/>
      <title>${esc(s.name)} ${fmtMoney(p.v)}/yr</title></g>`).join("");
    return line + dots;
  }).join("");
  const legend = series.map(s =>
    `<span style="display:flex;align-items:center;gap:5px;font-size:12.5px">
      <i class="dot" style="background:${s.color}"></i>${esc(s.name)}</span>`).join("");
  const growthKpis = series.map(s => {
    const yrs = allYears.filter(y => s.map[y] !== undefined);
    if (yrs.length < 2) return "";
    const first = s.map[yrs[0]], last = s.map[yrs[yrs.length - 1]];
    const totalGrowth = first ? (last - first) / first : 0;
    const yoy = s.map[yrs[yrs.length - 2]] ? (last / s.map[yrs[yrs.length - 2]]) - 1 : 0;
    return `<div class="kpi"><div class="label" style="display:flex;align-items:center;gap:6px">
      <i class="dot" style="background:${s.color}"></i>${esc(s.name)}</div>
      <div class="value">${fmtMoney(last, true)}/yr</div>
      <div class="delta muted">Total: ${fmtPct(totalGrowth)} · YoY: ${fmtPct(yoy)}</div></div>`;
  }).join("");
  return `<div class="panel"><h2>Salary Growth</h2>
    <div style="overflow-x:auto">
      <svg viewBox="0 0 ${W} ${H}" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;display:block;min-width:${narrow ? 0 : 560}px">
        ${grid}
        <line x1="${PL}" y1="${PT}" x2="${PL}" y2="${PT + cH}" stroke="var(--line)"/>
        ${xLabels}${seriesSVG}
      </svg>
    </div>
    <div class="legend" style="padding-left:${narrow ? 0 : PL}px">${legend}</div>
    <div class="grid kpis" style="margin-top:12px">${growthKpis}</div>
  </div>`;
}

/* ================= EXPENSES ================= */
function groupDim(g) {
  const meta = DB.settings.predefined.expenseGroupMeta || {};
  return (meta[g] && meta[g].dim) || "none";
}
const DIM_LABEL = { location: "Location", person: "Person", none: "" };
let expenseSearchQuery = "";
function setExpenseSearch(value, selectionStart = String(value || "").length) {
  expenseSearchQuery = String(value || "");
  Object.keys(_pageLimits).filter(key => key.startsWith("expenses:") || key.startsWith("external-help:"))
    .forEach(key => delete _pageLimits[key]);
  render();
  const input = el("#expenseSearch");
  if (input) {
    input.focus();
    input.setSelectionRange(selectionStart, selectionStart);
  }
}
PAGES.expenses = () => {
  const groups = {};
  const helpGroups = {};
  const groupMeta = expenseGroupMeta();
  const baseEntries = DB.expenses.filter(e => !isExternalHelpEntry(e, groupMeta));
  DB.expenses.forEach((e, i) => {
    const g = e.group || "Other";
    const target = isExternalHelpEntry(e, groupMeta) ? helpGroups : groups;
    (target[g] = target[g] || []).push([e, i]);
  });
  /* sections created explicitly but still empty */
  Object.entries(DB.settings.predefined.expenseGroupMeta || {}).forEach(([g, m]) => {
    if (!m.created) return;
    const target = groupKind(g) === "externalHelp" ? helpGroups : groups;
    if (!target[g]) target[g] = [];
  });
  const total = pureExpenses();
  const outsideHelp = outsideHelpTotal();
  const emiTotal = activeLoans().reduce((s, L) => s + loanState(L).emi, 0);
  const invTotal = DB.monthlyInvestments.filter(i => (i.deductedFrom || "IN HAND") === "IN HAND").reduce((s, i) => s + num(i.amount), 0);

  /* ---------- analytics ---------- */
  const inHand = totalInHand();
  const surplus = inHand - total - emiTotal - invTotal;
  const kept = invTotal + surplus;                 // money not consumed (saved/invested + leftover)
  const savingsRate = inHand > 0 ? kept / inHand : 0;
  const withHelp = withExternalHelpSummary({
    inHand,
    expenses: total,
    totalOutflow: total + emiTotal + invTotal,
    outsideHelp,
    investments: invTotal,
  });

  const byGroup = expenseGroupTotals(DB.expenses, groupMeta);
  const groupItems = Object.entries(byGroup).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1])
    .map(([label, value], ix) => ({ label, value, color: PALETTE[ix % PALETTE.length] }));

  const byCat = {};
  baseEntries.forEach(e => {
    const k = e.category || "Other";
    byCat[k] = (byCat[k] || 0) + num(e.amount);
  });
  const catItems = Object.entries(byCat).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]).slice(0, 8)
    .map(([label, value]) => ({ label, value }));
  const topCat = catItems[0];

  const byPerson = {}; let shared = 0;
  baseEntries.forEach(e => {
    const amt = num(e.amount);
    if (groupDim(e.group) === "person" && e.person) byPerson[e.person] = (byPerson[e.person] || 0) + amt;
    else shared += amt;
  });
  const personItems = [...Object.entries(byPerson).map(([label, value]) => ({ label, value })),
    ...(shared > 0 ? [{ label: "Household / Shared", value: shared, color: "var(--home-chart-8)" }] : [])]
    .sort((a, b) => b.value - a.value);

  const byLoc = {};
  baseEntries.forEach(e => {
    if (groupDim(e.group) === "location" && e.location) byLoc[e.location] = (byLoc[e.location] || 0) + num(e.amount);
  });
  const locItems = Object.entries(byLoc).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1])
    .map(([label, value], ix) => ({ label, value, color: PALETTE[(ix + 4) % PALETTE.length] }));

  const hasPerson = Object.keys(byPerson).length > 0;
  const hasLoc = locItems.length > 0;

  const allocSegs = [
    { label: "Living expenses", value: total, color: "var(--home-chart-4)" },
    { label: "Loan EMIs", value: emiTotal, color: "var(--home-chart-3)" },
    { label: "Investments", value: invTotal, color: "var(--home-chart-1)" },
    { label: "Surplus", value: Math.max(0, surplus), color: "var(--home-chart-2)" },
  ];
  const allocTotal = Math.max(inHand, total + emiTotal + invTotal) || 1;
  const gaugeColor = savingsRate >= 0.2 ? "var(--green)" : savingsRate >= 0 ? "var(--amber)" : "var(--red)";

  const sectionBreakdown = Object.entries(byGroup).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]).map(([g]) => {
    const cats = {};
    baseEntries.filter(e => (e.group || "Other") === g)
      .forEach(e => { cats[e.category || "Other"] = (cats[e.category || "Other"] || 0) + num(e.amount); });
    const segs = Object.entries(cats).sort((a, b) => b[1] - a[1]).map(([label, value], ix) => ({ label, value, color: PALETTE[ix % PALETTE.length] }));
    return `<div style="margin-bottom:18px">
      <div style="display:flex;justify-content:space-between;font-size:13px;font-weight:600;margin-bottom:7px">
        <span>${esc(g)}</span><span class="muted">${fmtMoney(byGroup[g])}</span></div>
      ${stackedBar(segs, { total: byGroup[g] })}</div>`;
  }).join("");

  const helpEntries = Object.entries(helpGroups);
  const helpDetails = helpEntries.map(([g, items]) => {
    const dim = groupDim(g);
    const colspan = dim === "none" ? 3 : 4;
    const visibleItems = items.filter(([entry]) => expenseMatchesQuery(entry, g, expenseSearchQuery));
    const paged = pagedRows(`external-help:${g}`, visibleItems, ([e, i]) => `
        <tr><td>${esc(e.category)}${e.notes ? `<div class="small muted">${esc(e.notes)}</div>` : ""}</td>${dim !== "none" ? `<td class="muted">${esc((dim === "location" ? e.location : e.person) || "—")}</td>` : ""}
        ${amountCell(num(e.amount), `updExpense(${i},this.value)`)}
        <td><button class="icon-btn" title="Edit" onclick="editExternalHelp(${i})">✎</button>
            <button class="icon-btn danger" title="Delete" onclick="delExpense(${i})">✕</button></td></tr>`);
    return `<div class="help-source"><h3><span>${esc(g)} <span class="chip green">${fmtMoney(items.reduce((s, [e]) => s + Math.max(0, num(e.amount)), 0))}</span></span>
      <span class="small muted">${visibleItems.length} of ${items.length} entries</span>
      <span class="help-source-actions">
        <button class="btn small ghost" title="Section settings" onclick="editExpenseSection(${jsArg(g)})">⚙</button>
        <button class="btn small secondary" onclick="addExternalHelp(${jsArg(g)})">+ Add</button></span></h3>
      <div class="table-wrap"><table><thead><tr><th>Category</th>${dim !== "none" ? `<th>${DIM_LABEL[dim]}</th>` : ""}<th class="num">Potential Help</th><th style="width:70px"></th></tr></thead>
      <tbody>${paged.html || `<tr><td colspan="${colspan}" class="muted">${items.length ? `No entries match “${esc(expenseSearchQuery)}”. <button class="btn ghost small" onclick="setExpenseSearch('')">Clear search</button>` : "No help entries yet — click + Add."}</td></tr>`}</tbody></table></div>${paged.footer}
    </div>`;
  }).join("");
  const externalHelpSection = `<div class="panel external-help-section">
    <h2><span>External Help <span class="chip green">${fmtMoney(outsideHelp)}</span></span>
      <button class="btn small secondary" onclick="addExternalHelp()">+ Add Help</button></h2>
    <p class="small muted mb">Potential monthly support from outside the household. Counted once in the comparison above and never added to expenses.</p>
    ${helpDetails || `<div class="empty">No external help entries yet. <button class="btn small secondary" onclick="addExternalHelp()">+ Add Help</button></div>`}
  </div>`;
  const comparisonCard = externalHelpComparisonCard(withHelp);

  const analytics = (total || inHand) ? `
  <div class="grid kpis">
    <div class="kpi"><div class="label">Recurring Spend</div><div class="value">${fmtMoney(total)}</div>
      <div class="delta muted">${inHand ? fmtPct(total / inHand) + " of in-hand" : ""}</div></div>
    <div class="kpi"><div class="label">Total Outflow</div><div class="value">${fmtMoney(total + emiTotal + invTotal)}</div>
      <div class="delta muted">incl. EMIs &amp; investments</div></div>
    <div class="kpi"><div class="label">Biggest Category</div><div class="value" style="font-size:18px">${topCat ? esc(topCat.label) : "—"}</div>
      <div class="delta muted">${topCat ? fmtMoney(topCat.value) + "/mo" : ""}</div></div>
    <div class="kpi"><div class="label">Monthly Surplus</div><div class="value ${surplus >= 0 ? "pos" : "neg"}">${fmtMoney(surplus)}</div>
      <div class="delta muted">${surplus < 0 ? "overspending in-hand" : "after all outflow"}</div></div>
  </div>
  <div class="panel"><h2>Where Your In-Hand Goes${surplus < 0 ? ' <span class="small muted" style="font-weight:400">(% of outflow)</span>' : ""}</h2>
    <div class="grid two-col" style="align-items:center">
      <div>${stackedBar(allocSegs, { total: allocTotal })}
        ${surplus < 0 ? `<p class="small neg mt">⚠ Outflow exceeds in-hand by ${fmtMoney(-surplus)} — bar shares are % of outflow.</p>` : ""}</div>
      <div style="text-align:center">${gaugeArc(savingsRate, fmtPct(savingsRate), "of in-hand kept", gaugeColor)}
        <div class="small muted" style="margin-top:4px">Investments + surplus vs in-hand income</div></div>
    </div>
  </div>
  <div class="grid two-col">
    <div class="panel"><h2>Spend by Section</h2>${donutChart(groupItems)}</div>
    <div class="panel"><h2>Top Categories</h2>${barChart(catItems)}</div>
  </div>
  ${(hasPerson || hasLoc) ? `<div class="grid two-col">
    ${hasPerson ? `<div class="panel"><h2>Spend by Person</h2>${barChart(personItems)}
      <p class="small muted mt">Sections that track a person are attributed; everything else counts as Household / Shared.</p></div>` : ""}
    ${hasLoc ? `<div class="panel"><h2>Spend by Location</h2>${donutChart(locItems)}</div>` : ""}
  </div>` : ""}
  <div class="panel"><h2>Section Breakdown by Category</h2>${sectionBreakdown || '<div class="empty">No data</div>'}</div>` : "";

  return pageHead("Monthly Expenses",
    `Recurring spend: <b>${fmtMoney(total)}</b> &nbsp;·&nbsp; + loan EMIs ${fmtMoney(emiTotal)} &nbsp;·&nbsp; + in-hand investments ${fmtMoney(invTotal)} &nbsp;=&nbsp; <b>${fmtMoney(total + emiTotal + invTotal)}</b> total outflow`,
    `<button class="btn" onclick="addExpense()">+ Add Expense</button>
     <button class="btn secondary" onclick="addExpenseSection()">+ Add Section</button>`) +
    `<div class="panel expense-search-panel"><label for="expenseSearch"><b>Find an expense or help entry</b><span class="small muted">Searches category, section, location and person. Summary totals keep using all entries.</span></label><div class="expense-search-controls"><input id="expenseSearch" type="search" value="${esc(expenseSearchQuery)}" placeholder="e.g. groceries, rent, location" oninput="setExpenseSearch(this.value,this.selectionStart)"><button class="btn ghost" type="button" onclick="setExpenseSearch('')" ${expenseSearchQuery ? "" : "disabled"}>Clear</button></div></div>` +
    analytics + comparisonCard + externalHelpSection +
    (Object.entries(groups).map(([g, items]) => {
      const sub = items.reduce((s, [e]) => s + num(e.amount), 0);
      const dim = groupDim(g);
      const colspan = dim === "none" ? 3 : 4;
      const visibleItems = items.filter(([entry]) => expenseMatchesQuery(entry, g, expenseSearchQuery));
      const paged = pagedRows(`expenses:${g}`, visibleItems, ([e, i]) => `
          <tr><td>${esc(e.category)}</td>${dim !== "none" ? `<td class="muted">${esc((dim === "location" ? e.location : e.person) || "—")}</td>` : ""}
          ${amountCell(num(e.amount), `updExpense(${i},this.value)`)}
          <td><button class="icon-btn" title="Edit" onclick="editExpense(${i})">✎</button>
              <button class="icon-btn danger" title="Delete" onclick="delExpense(${i})">✕</button></td></tr>`);
      return `<div class="panel"><h2>${esc(g)} <span class="chip">${fmtMoney(sub)}</span>
        <span class="small muted">${visibleItems.length} of ${items.length} entries</span>
        <span style="margin-left:auto;display:flex;gap:6px;align-items:center">
          <span class="chip gray" title="What each entry tracks besides category">${dim === "none" ? "category only" : "by " + dim}</span>
          <button class="btn small ghost" title="Section settings" onclick="editExpenseSection(${jsArg(g)})">⚙</button>
          <button class="btn small secondary" onclick="addExpense(${jsArg(g)})">+ Add</button></span></h2>
      <div class="table-wrap"><table>
        <thead><tr><th>Category</th>${dim !== "none" ? `<th>${DIM_LABEL[dim]}</th>` : ""}<th class="num">Monthly Cost</th><th style="width:70px"></th></tr></thead>
        <tbody>${paged.html || `<tr><td colspan="${colspan}" class="muted">${items.length ? `No entries match “${esc(expenseSearchQuery)}”. <button class="btn ghost small" onclick="setExpenseSearch('')">Clear search</button>` : "No entries yet — click + Add."}</td></tr>`}
        </tbody></table></div>${paged.footer}</div>`;
    }).join("") || '<div class="panel"><div class="empty">No expenses yet.</div></div>');
};
function addExpenseSection(g) {
  const meta = DB.settings.predefined.expenseGroupMeta;
  const existing = g ? meta[g] : null;
  formModal(g ? `Section settings — ${g}` : "Add expense section", [
    ...(g ? [] : [{ name: "name", label: "Section name (e.g. Housing, Food…)", required: true }]),
    ...(g ? [] : [{ name: "kind", label: "Section type", type: "select",
      value: "expense",
      options: [["expense", "Expense"], ["externalHelp", "External help received"]] }]),
    { name: "dim", label: "Besides category & amount, each entry tracks…", type: "select",
      value: existing ? existing.dim : "none",
      options: [["none", "Nothing — just category & amount"], ["location", "Location"], ["person", "Person"]] },
  ], v => {
    const name = g || v.name;
    if (!g && meta[name]) return toast(`Section "${name}" already exists.`, true);
    if (!g && v.kind === "expense" && isExternalHelpGroup(name)) {
      return toast(`"${name}" is reserved for external help. Choose External help received or pick another name.`, true);
    }
    addPred("expenseGroups", name);
    const kind = g ? groupKind(g) : (v.kind === "externalHelp" ? "externalHelp" : "expense");
    meta[name] = Object.assign(meta[name] || {}, { dim: v.dim, kind, created: true });
    closeModal(); save(); render();
  });
}
function editExpenseSection(g) { addExpenseSection(g); }
function externalHelpGroupNames() {
  const meta = expenseGroupMeta();
  const names = new Set(Object.keys(meta).filter(g => groupKind(g) === "externalHelp"));
  DB.expenses.forEach(e => {
    const g = (e && e.group || "").trim();
    if (g && isExternalHelpEntry(e, meta)) names.add(g);
  });
  return [...names];
}
function ordinaryExpenseGroupNames() {
  const meta = expenseGroupMeta();
  return predList("expenseGroups").filter(g => {
    const kind = (meta[g] && meta[g].kind) || (isExternalHelpGroup(g) ? "externalHelp" : "expense");
    return kind !== "externalHelp";
  });
}
function expenseFields(e, presetGroup) {
  e = e || {};
  const ordinary = ordinaryExpenseGroupNames();
  const g = e.group || presetGroup || ordinary[0] || "Other";
  return [
    { name: "group", label: "Section / Group", type: "combo", listKey: "expenseGroups", value: g, options: ordinary },
    { name: "category", label: "Category", type: "combo", listKey: "expenseCategories:" + g,
      value: e.category || "", options: predList("expenseCategories:" + g) },
    { name: "dimMode", label: "This section tracks", type: "select", value: groupDim(g),
      options: [["none", "Nothing — just category & amount"], ["location", "Location"], ["person", "Person"]] },
    { name: "location", label: "Location", type: "combo", listKey: "locations", value: e.location || "", allowEmpty: true },
    { name: "person", label: "Person", type: "combo", listKey: "persons", value: e.person || "", allowEmpty: true },
    { name: "amount", label: "Monthly amount", type: "number", step: "any", value: e.amount ?? "", required: true },
    { name: "notes", label: "Notes (optional)", value: e.notes || "" },
  ];
}
function externalHelpFields(e, presetGroup) {
  e = e || {};
  const helpGroups = externalHelpGroupNames();
  const g = (e.group && helpGroups.includes(e.group) ? e.group : null)
    || (presetGroup && helpGroups.includes(presetGroup) ? presetGroup : null)
    || defaultExternalHelpGroup();
  const fields = [];
  if (helpGroups.length > 1) {
    fields.push({ name: "group", label: "External help section", type: "select",
      value: g, options: helpGroups.map(name => [name, name]) });
  }
  fields.push(
    { name: "category", label: "Help category", type: "combo", listKey: "expenseCategories:" + g,
      value: e.category || "", options: predList("expenseCategories:" + g) },
    { name: "dimMode", label: "This section tracks", type: "select", value: groupDim(g),
      options: [["none", "Nothing — just category & amount"], ["location", "Location"], ["person", "Person"]] },
    { name: "location", label: "Location", type: "combo", listKey: "locations", value: e.location || "", allowEmpty: true },
    { name: "person", label: "Person", type: "combo", listKey: "persons", value: e.person || "", allowEmpty: true },
    { name: "amount", label: "Monthly amount", type: "number", step: "any", value: e.amount ?? "", required: true },
    { name: "notes", label: "Notes (optional)", value: e.notes || "" }
  );
  return { group: g, fields };
}
/* show/hide location & person fields based on the chosen group's dimension */
function wireExpenseModal(ov) {
  const groupCombo = els(".combo", ov).find(c => el("input[type=hidden]", c).name === "group");
  const catCombo = els(".combo", ov).find(c => el("input[type=hidden]", c).name === "category");
  const dimSel = el('[name="dimMode"]', ov);
  const fldOf = n => el(`[name="${n}"]`, ov).closest(".fld");
  const sync = () => {
    const dim = dimSel.value;
    fldOf("location").style.display = dim === "location" ? "" : "none";
    fldOf("person").style.display = dim === "person" ? "" : "none";
  };
  dimSel.addEventListener("change", sync);
  if (groupCombo) {
    groupCombo.addEventListener("combochange", () => {
      const g = el("input[type=hidden]", groupCombo).value || "Other";
      setComboOptions(catCombo, predList("expenseCategories:" + g), "expenseCategories:" + g);
      dimSel.value = groupDim(g);
      sync();
    });
  }
  sync();
}
function wireExternalHelpModal(ov, fixedGroup) {
  const groupSel = el('[name="group"]', ov);
  const catCombo = els(".combo", ov).find(c => el("input[type=hidden]", c).name === "category");
  const dimSel = el('[name="dimMode"]', ov);
  const fldOf = n => el(`[name="${n}"]`, ov).closest(".fld");
  const sync = () => {
    const dim = dimSel.value;
    fldOf("location").style.display = dim === "location" ? "" : "none";
    fldOf("person").style.display = dim === "person" ? "" : "none";
  };
  dimSel.addEventListener("change", sync);
  if (groupSel) {
    groupSel.addEventListener("change", () => {
      const g = groupSel.value || fixedGroup;
      setComboOptions(catCombo, predList("expenseCategories:" + g), "expenseCategories:" + g);
      dimSel.value = groupDim(g);
      sync();
    });
  }
  sync();
}
function expenseVals(v) {
  return { group: v.group || "Other", category: v.category,
    location: v.dimMode === "location" ? v.location : "",
    person: v.dimMode === "person" ? v.person : "",
    amount: num(v.amount), notes: v.notes };
}
function saveExpenseMeta(v) {
  const meta = DB.settings.predefined.expenseGroupMeta;
  const g = v.group || "Other";
  if (groupKind(g) === "externalHelp") return false;
  addPred("expenseGroups", g);
  const existingKind = meta[g] && meta[g].kind;
  meta[g] = Object.assign(meta[g] || {}, { dim: v.dimMode, kind: existingKind || "expense" });
  return true;
}
function saveExternalHelpMeta(g, dimMode) {
  const meta = DB.settings.predefined.expenseGroupMeta;
  if (meta[g] && meta[g].kind && meta[g].kind !== "externalHelp") return false;
  if (!meta[g] && !isExternalHelpGroup(g) && DB.expenses.some(e => (e.group || "Other") === g)) return false;
  addPred("expenseGroups", g);
  meta[g] = Object.assign(meta[g] || {}, { dim: dimMode, kind: "externalHelp", created: true });
  return true;
}
function addExpense(presetGroup) {
  if (presetGroup && groupKind(presetGroup) === "externalHelp") {
    return toast("Use + Add Help to add an external help entry.", true);
  }
  formModal("Add expense", expenseFields(null, presetGroup), v => {
    if (!v.category) return toast("Please choose or enter a category", true);
    if (!saveExpenseMeta(v)) return toast("Choose an expense section. Use External Help to add help entries.", true);
    DB.expenses.push({ id: uid(), ...expenseVals(v) });
    closeModal(); save(); render();
  }, { onReady: wireExpenseModal });
}
function defaultExternalHelpGroup() {
  const existing = externalHelpGroupNames();
  if (existing.length) return existing[0];
  const meta = expenseGroupMeta();
  const candidate = "External Help";
  if (meta[candidate] && meta[candidate].kind === "expense") return "External Help Received";
  return candidate;
}
function addExternalHelp(presetGroup) {
  const meta = expenseGroupMeta();
  if (presetGroup && meta[presetGroup] && meta[presetGroup].kind === "expense") {
    return toast("That section is an ordinary expense section, not external help.", true);
  }
  const { group, fields } = externalHelpFields(null, presetGroup);
  formModal("Add external help", fields, v => {
    if (!v.category) return toast("Please choose or enter a category", true);
    const targetGroup = v.group || group;
    if (!saveExternalHelpMeta(targetGroup, v.dimMode)) {
      return toast("External help can only be saved in an external help section.", true);
    }
    DB.expenses.push({ id: uid(), ...expenseVals({ ...v, group: targetGroup }) });
    closeModal(); save(); render();
  }, { onReady: ov => wireExternalHelpModal(ov, group), note: "External help is shown in its own section and never added to expenses." });
}
function editExternalHelp(i) {
  const existing = DB.expenses[i];
  if (!existing || !isExternalHelpEntry(existing, expenseGroupMeta())) {
    return toast("Only external help entries can be edited here.", true);
  }
  const { group, fields } = externalHelpFields(existing);
  formModal("Edit external help", fields, v => {
    if (!v.category) return toast("Please choose or enter a category", true);
    const targetGroup = v.group || group;
    if (!saveExternalHelpMeta(targetGroup, v.dimMode)) {
      return toast("External help can only be saved in an external help section.", true);
    }
    Object.assign(existing, expenseVals({ ...v, group: targetGroup }));
    closeModal(); save(); render();
  }, { onReady: ov => wireExternalHelpModal(ov, group), note: "External help is shown in its own section and never added to expenses." });
}
function editExpense(i) {
  const existing = DB.expenses[i];
  if (!existing) return;
  if (isExternalHelpEntry(existing, expenseGroupMeta())) return editExternalHelp(i);
  formModal("Edit expense", expenseFields(existing), v => {
    if (!v.category) return toast("Please choose or enter a category", true);
    if (!saveExpenseMeta(v)) return toast("Choose an expense section. An expense cannot be moved into external help.", true);
    Object.assign(existing, expenseVals(v));
    closeModal(); save(); render();
  }, { onReady: wireExpenseModal });
}
function updExpense(i, val) {
  const r = validAmount(val);
  if (!r.ok) { toast("Enter a valid non-negative number", true); render(); return; }
  DB.expenses[i].amount = r.n; save(); render();
}
function delExpense(i) {
  confirmModal(`Delete "${DB.expenses[i].category}"?`, () => { DB.expenses.splice(i, 1); save(); render(); });
}

/* ================= MONTHLY INVESTMENTS ================= */
PAGES.investments = () => {
  const total = DB.monthlyInvestments.reduce((s, i) => s + num(i.amount), 0);
  const byPerson = {};
  DB.monthlyInvestments.forEach(i => { const p = i.person || "—"; byPerson[p] = (byPerson[p] || 0) + num(i.amount); });
  const paged = pagedRows("minv", DB.monthlyInvestments.map((iv, i) => [iv, i]), ([iv, i]) => `
      <tr><td>${esc(iv.category)}</td><td>${esc(iv.person || "—")}</td>
      <td><span class="chip ${iv.deductedFrom === "CTC" ? "amber" : iv.deductedFrom === "GROSS" ? "gray" : "green"}">${esc(iv.deductedFrom || "IN HAND")}</span></td>
      ${amountCell(num(iv.amount), `updInvestment(${i},this.value)`)}
      <td><button class="icon-btn" onclick="editInvestment(${i})">✎</button>
          <button class="icon-btn danger" onclick="delInvestment(${i})">✕</button></td></tr>`);
  return pageHead("Monthly Investments / Savings",
    `Total committed per month: <b>${fmtMoney(total)}</b>`,
    `<button class="btn" onclick="addInvestment()">+ Add</button>`) + `
  <div class="page-note">ⓘ&nbsp;<div><b>These are family-level commitments.</b>
    <b>Person</b> is whose <i>name</i> the investment is held in — not who earns it.
    <b>Deducted From</b> says where the money leaves the <i>family's</i> salary:
    <b>IN HAND</b> reduces spendable income, while <b>GROSS</b> / <b>CTC</b> come out before in-hand (e.g. EPF, employer NPS).</div></div>
  <div class="grid kpis">${Object.entries(byPerson).map(([p, v]) =>
    `<div class="kpi"><div class="label">In ${esc(p)}'s name</div><div class="value">${fmtMoney(v)}</div></div>`).join("")}</div>
  <div class="panel"><div class="table-wrap"><table>
    <thead><tr><th>Instrument</th>
      <th>Held in name of${info("Whose name the investment is under — not necessarily the earner. Family-level commitment.")}</th>
      <th>Deducted From${info("Where it leaves the family salary: IN HAND = from spendable income; GROSS / CTC = before in-hand (e.g. EPF, employer NPS).")}</th>
      <th class="num">Monthly</th><th style="width:70px"></th></tr></thead>
    <tbody>${paged.html}
      <tr class="subtotal"><td colspan="3">Total</td><td class="num">${fmtMoney(total)}</td><td></td></tr>
    </tbody></table></div>${paged.footer}
  </div>`;
};
function investmentFields(iv) {
  iv = iv || {};
  return [
    { name: "category", label: "Instrument", type: "combo", listKey: "investmentInstruments", value: iv.category || "" },
    { type: "row", fields: [
      { name: "person", label: "Held in name of", type: "combo", listKey: "persons", value: iv.person || "", allowEmpty: true },
      { name: "deductedFrom", label: "Deducted from (family salary)", type: "select", value: iv.deductedFrom || "IN HAND", options: ["IN HAND", "GROSS", "CTC"] }]},
    { name: "amount", label: "Monthly amount", type: "number", step: "any", value: iv.amount ?? "", required: true },
  ];
}
function addInvestment() {
  formModal("Add monthly investment", investmentFields(), v => {
    if (!v.category) return toast("Please choose or enter an instrument", true);
    DB.monthlyInvestments.push({ id: uid(), category: v.category, person: v.person, deductedFrom: v.deductedFrom, amount: num(v.amount) });
    closeModal(); save(); render();
  });
}
function editInvestment(i) {
  formModal("Edit monthly investment", investmentFields(DB.monthlyInvestments[i]), v => {
    if (!v.category) return toast("Please choose or enter an instrument", true);
    Object.assign(DB.monthlyInvestments[i], { category: v.category, person: v.person, deductedFrom: v.deductedFrom, amount: num(v.amount) });
    closeModal(); save(); render();
  });
}
function updInvestment(i, val) {
  const r = validAmount(val);
  if (!r.ok) { toast("Enter a valid non-negative number", true); render(); return; }
  DB.monthlyInvestments[i].amount = r.n; save(); render();
}
function delInvestment(i) {
  confirmModal(`Delete "${DB.monthlyInvestments[i].category}"?`, () => { DB.monthlyInvestments.splice(i, 1); save(); render(); });
}

/* ================= PORTFOLIO ================= */
PAGES.portfolio = () => {
  const owners = [...new Set(DB.portfolio.map(p => p.owner || "Family"))];
  const dupRows = findLikelyDuplicateRows(DB.portfolio);
  const dupIds = new Set(dupRows.map(d => d.manualId));
  const pt = portfolioTotals(), gt = computeGoldTotals(DB.gold);
  const gold = gt.cur;
  const totalGrams = gt.totalGrams;

  /* ---- aggregate by asset class (invested vs current), gold = its own class ---- */
  const invByClass = {}, curByClass = {};
  countedHoldings(DB.portfolio).forEach(p => {
    const k = p.subCategory || "Other";
    invByClass[k] = (invByClass[k] || 0) + num(p.invested);
    curByClass[k] = (curByClass[k] || 0) + num(p.currentValue);
  });
  if (gt.cur > 0) curByClass["Physical Gold"] = (curByClass["Physical Gold"] || 0) + gt.cur;
  if (gt.inv > 0) invByClass["Physical Gold"] = (invByClass["Physical Gold"] || 0) + gt.inv;

  const classes = [...new Set([...Object.keys(invByClass), ...Object.keys(curByClass)])];
  const classColor = {};
  classes.forEach((c, ix) => { classColor[c] = PALETTE[ix % PALETTE.length]; });
  const investedItems = classes.map(c => ({ label: c, value: invByClass[c] || 0, color: classColor[c] }))
    .filter(x => x.value > 0).sort((a, b) => b.value - a.value);
  const currentItems = classes.map(c => ({ label: c, value: curByClass[c] || 0, color: classColor[c] }))
    .filter(x => x.value > 0).sort((a, b) => b.value - a.value);
  const classCompare = classes.map(c => ({ label: c, a: invByClass[c] || 0, b: curByClass[c] || 0,
    ...(c === "Physical Gold" ? { ret: gt.returnPct } : {}) }))
    .filter(x => x.a || x.b).sort((a, b) => b.b - a.b);

  /* ---- gold split by person (share of valued gold) ---- */
  const goldByPerson = {};
  DB.gold.forEach(g => {
    const s = goldRowStatus(g);
    if (s.status === "unpriced") return;
    goldByPerson[g.person || "—"] = (goldByPerson[g.person || "—"] || 0) + s.cur;
  });
  const goldPersonItems = Object.entries(goldByPerson).filter(([, v]) => v > 0)
    .map(([label, value], ix) => ({ label, value, color: PALETTE[(ix + 2) % PALETTE.length] }));

  /* ---- combined performance ---- */
  const totInv = pt.inv + gt.inv, totCur = pt.cur + gt.cur, totGain = (pt.cur - pt.inv) + gt.gain;
  const returnBase = pt.inv + gt.pricedInv;
  const totReturnPct = returnBase > 0 ? totGain / returnBase : null;
  const estGoldNote = gt.estimatedCount > 0
    ? `${fmtNum(gt.estimatedGrams)} g / ${fmtMoney(gt.estimatedCur, true)} without buy price counted at today's value (estimate, zero gain)`
    : "";
  const unpricedGoldNote = gt.unpricedCount > 0
    ? `${gt.unpricedCount} gold ${gt.unpricedCount === 1 ? "entry" : "entries"} (${fmtNum(gt.unpricedGrams)} g) unpriced — no current value`
    : "";
  const goldNotes = [estGoldNote, unpricedGoldNote].filter(Boolean).join(" · ");
  const holdingGains = countedHoldings(DB.portfolio).map(p => ({ label: p.category, value: num(p.currentValue) - num(p.invested) }))
    .filter(x => x.value !== 0).sort((a, b) => b.value - a.value);

  const goldPaged = pagedRows("gold", DB.gold.map((g, i) => [g, i]), ([g, i]) => {
    const s = goldRowStatus(g);
    const hasBuy = s.status === "priced";
    const hasCur = s.status !== "unpriced";
    /* Buy Price/g + Current/g are money (format like Total Value/Gain, which already use
       fmtMoney below); Grams is a quantity, left as a plain editable number. hideValues
       folds these into static formatted text so they match the already-masked Gain cell. */
    const buyCell = hideValues
      ? `<td class="num">${hasBuy ? fmtMoney(num(g.purchasePrice)) : "optional"}</td>`
      : `<td class="num"><input class="inline-input" value="${hasBuy ? num(g.purchasePrice).toLocaleString("en-IN") : ""}"
        placeholder="optional" onchange="updGold(${i},'purchasePrice',this.value||null)"></td>`;
    const curPriceCell = hideValues
      ? `<td class="num">${hasCur ? fmtMoney(num(g.perGramValue)) : "unpriced"}</td>`
      : `<td class="num"><input class="inline-input" value="${hasCur ? num(g.perGramValue).toLocaleString("en-IN") : ""}"
        placeholder="unpriced" onchange="updGold(${i},'perGramValue',this.value||null)"></td>`;
    const totalCell = !hasCur
      ? `<td class="num"><span class="chip amber">unpriced</span></td>`
      : s.status === "estimated"
      ? `<td class="num">${fmtMoney(s.cur)} <span class="chip gray" title="No buy price — counted at today's value with zero gain">est.</span></td>`
      : `<td class="num">${fmtMoney(s.cur)}</td>`;
    const gainCell = !hasCur
      ? `<td class="num muted">—</td>`
      : s.status === "estimated"
      ? `<td class="num muted">${fmtMoney(0)} <span class="small">est.</span></td>`
      : `<td class="num ${s.gain >= 0 ? "pos" : "neg"}">${fmtMoney(s.gain)}</td>`;
    return `<tr><td>${esc(g.person)}</td>
      <td class="num"><input class="inline-input" value="${num(g.grams)}" onchange="updGold(${i},'grams',this.value)"></td>
      ${buyCell}
      ${curPriceCell}
      ${totalCell}
      ${gainCell}
      <td><button class="icon-btn danger" onclick="delGold(${i})">✕</button></td></tr>`;
  });

  return pageHead("Portfolio",
    `Current <b>${fmtMoney(totCur)}</b> (incl. gold) on invested ${fmtMoney(totInv)}${gt.estimatedCount > 0 ? " (est.)" : ""}${goldNotes ? ` · <span class="muted">${goldNotes}</span>` : ""}`,
    `<button class="btn" onclick="addHolding()">+ Add Holding</button>
     <button class="btn secondary" onclick="addGold()">+ Add Gold</button>`) +
  (DB.liveRowsError ? `<div class="page-note warn">⚠&nbsp;<div><b>Live investment sync issue:</b> ${esc(DB.liveRowsError)} — showing the last values we have.</div></div>` : "") +
  (dupRows.length ? `<div class="page-note warn">⚠&nbsp;<div><b>Possible double count:</b> ${dupRows.map(d =>
      `“${esc(d.manualLabel)}” (${esc(d.owner)}, ${esc(d.subCategory)}) has nearly the same invested and current value as the synced account “${esc(d.liveLabel)}”`).join("; ")}. Totals and allocation count both. If the hand-typed row is the same holdings, delete it.</div></div>` : "") +
  `<div class="page-note">ⓘ&nbsp;<div>Holdings track <b>invested vs current value</b> per owner; <b>Maturity</b> shows the owner's age and the year an instrument unlocks (set a date of birth in Settings). Physical gold is included in investments: rows without a buy price count at today's value as an <b>estimate</b> (zero gain, never distorting returns), and rows without a current value stay labelled <b>unpriced</b>.</div></div>` +

  /* ---- TOP: family asset allocation by class ---- */
  `<div class="grid two-col">
    <div class="panel"><h2>Asset Allocation — Invested</h2>${donutChart(investedItems)}${gt.estimatedCount > 0 ? `<p class="small muted mt">Includes ${fmtMoney(gt.estimatedCur, true)} estimated gold cost (today's value).</p>` : ""}</div>
    <div class="panel"><h2>Asset Allocation — Current Value</h2>${donutChart(currentItems)}${unpricedGoldNote ? `<p class="small muted mt">${unpricedGoldNote}.</p>` : ""}</div>
  </div>
  <div class="grid two-col">
    <div class="panel"><h2>Physical Gold by Person</h2>${
      goldPersonItems.length ? donutChart(goldPersonItems) : '<div class="empty">No priced gold entries yet</div>'}${unpricedGoldNote ? `<p class="small muted mt">${unpricedGoldNote}.</p>` : ""}</div>
    <div class="panel"><h2>Invested vs Current by Class</h2>${
      compareBars(classCompare, "Invested", "Current value")}${goldNotes ? `<p class="small muted mt">${goldNotes}. Return % uses known cost basis only.</p>` : ""}</div>
  </div>` +

  owners.map(o => {
    const items = DB.portfolio.map((p, i) => [p, i]).filter(([p]) => (p.owner || "Family") === o);
    const cur = items.reduce((s, [p]) => s + (isCashBalance(p) ? 0 : num(p.currentValue)), 0);
    const inv = items.reduce((s, [p]) => s + (isCashBalance(p) ? 0 : num(p.invested)), 0);
    const birthYear = personBirthYear(o);
    const paged = pagedRows(`portfolio:${o}`, items, ([p, i]) => {
      const roi = num(p.invested) ? (num(p.currentValue) - num(p.invested)) / num(p.invested) : 0;
      const m = maturityInfo(p, birthYear, new Date().getFullYear());
      /* liveSync rows are server-injected from synced broker/NSE accounts (invest.html);
         client edits to invested/currentValue are discarded server-side on save, so show
         them read-only with a badge instead of editable inputs + edit/delete actions. */
      /* hideValues: fold into the same "static formatted" branch as liveSync so a hidden
         row matches its own (already-masked) Return% cell instead of leaking raw digits. */
      const invCell = (p.liveSync || hideValues) ? `<td class="num">${fmtMoney(num(p.invested))}</td>`
        : `<td class="num"><input class="inline-input" value="${num(p.invested).toLocaleString("en-IN")}" onchange="updHolding(${i},'invested',this.value)"></td>`;
      const curCell = (p.liveSync || hideValues) ? `<td class="num">${fmtMoney(num(p.currentValue))}</td>`
        : `<td class="num"><input class="inline-input" value="${num(p.currentValue).toLocaleString("en-IN")}" onchange="updHolding(${i},'currentValue',this.value)"></td>`;
      const actionsCell = p.liveSync
        ? `<td>${liveSyncBadge(p)}</td>`
        : `<td><button class="icon-btn" onclick="editHolding(${i})">✎</button>
              <button class="icon-btn danger" onclick="delHolding(${i})">✕</button></td>`;
      const dupChip = dupIds.has(p.id)
        ? ` <span class="chip amber" title="Nearly the same value as a synced account — see the note at the top of this page">possible duplicate</span>` : "";
      const foldChip = (p.source === "fold" ? " " + foldBadge(p) : "")
        + (isCashBalance(p) ? ` <span class="chip gray" title="Bank, wallet and cash balances are shown but left out of totals">not counted${p.source === "fold" ? "" : " · " + esc(balanceDate(p))}</span>` : "");
      return `<tr><td><b>${esc(p.category)}</b>${foldChip}${dupChip}${p.notes && !(p.source === "fold" && String(p.notes).startsWith("From Fold, as of")) ? `<div class="small muted">${esc(p.notes)}</div>` : ""}</td>
          <td><span class="chip gray">${esc(p.subCategory || "—")}</span></td>
          ${invCell}
          ${curCell}
          <td class="num ${roi >= 0 ? "pos" : "neg"}">${fmtPct(roi)}</td>
          <td class="num">${m.age != null ? m.age + " yrs" : "—"}</td>
          <td class="num">${m.year != null ? m.year : "—"}</td>
          ${actionsCell}</tr>`;
    });
    return `<div class="panel"><h2>${esc(o)}'s Holdings
      <span class="chip ${cur >= inv ? "green" : "red"}">${fmtMoney(cur)} · ${inv ? fmtPct((cur - inv) / inv) : "–"}</span></h2>
    <div class="table-wrap"><table>
      <thead><tr><th>Asset</th><th>Class</th><th class="num">Invested</th><th class="num">Current</th><th class="num">Return</th>
        <th class="num">Matures (age)${info("Owner's age when this holding matures/unlocks. Needs the owner's date of birth (set it in Settings).")}</th>
        <th class="num">Matures (year)</th><th style="width:70px"></th></tr></thead>
      <tbody>${paged.html}
      <tr class="subtotal"><td colspan="2">Subtotal</td><td class="num">${fmtMoney(inv)}</td><td class="num">${fmtMoney(cur)}</td>
        <td class="num">${inv ? fmtPct((cur - inv) / inv) : "–"}</td><td></td><td></td><td></td></tr>
      </tbody></table></div>${paged.footer}</div>`;
  }).join("") + `
  <div class="panel">
    <h2>Physical Gold <span class="chip amber">${gt.cur > 0 ? fmtMoney(gt.cur) : (gt.unpricedCount > 0 ? "unpriced" : fmtMoney(0))}</span>
      ${gt.estimatedCount > 0 ? `<span class="chip gray" style="font-size:12px">${gt.estimatedCount} est.</span>` : ""}
      ${gt.unpricedCount > 0 ? `<span class="chip amber" style="font-size:12px">${gt.unpricedCount} unpriced</span>` : ""}
      ${gt.pricedInv > 0 ? `<span class="chip ${gt.gain >= 0 ? "green" : "red"}" style="font-size:12px">gain ${fmtMoney(gt.gain)} (${fmtPct(gt.returnPct)})</span>` : ""}
    </h2>
    ${DB.gold.length ? `<div class="filter-bar" style="margin-bottom:14px;align-items:center">
      <span class="small muted">Current rate — applies to all entries:</span>
      <input id="goldRate" ${hiddenAttrs()} step="any" placeholder="₹ / gram" style="max-width:150px"
        value="${(() => { const v = [...new Set(DB.gold.map(g => num(g.perGramValue)).filter(x => x > 0))]; return v.length === 1 && v[0] ? v[0] : ""; })()}">
      <button class="btn small secondary" onclick="setGoldRateFromInput()">Apply to all</button>
      <button class="btn small" id="goldFetchBtn" onclick="fetchGoldPrice()">⟳ Auto-fetch (24K)</button>
    </div>` : ""}
    <div class="table-wrap"><table>
      <thead><tr><th>Person</th><th class="num">Grams</th><th class="num">Buy Price/g</th><th class="num">Current/g</th><th class="num">Total Value</th><th class="num">Gain/Loss</th><th style="width:50px"></th></tr></thead>
      <tbody>${goldPaged.html}
      <tr class="subtotal"><td>Total</td><td class="num">${fmtNum(totalGrams)} g</td><td></td>
        <td></td><td class="num">${gt.cur > 0 ? fmtMoney(gt.cur) : (gt.unpricedCount > 0 ? "unpriced" : fmtMoney(0))}${gt.unpricedCount > 0 && gt.cur > 0 ? ` <span class="chip amber">excl. ${gt.unpricedCount} unpriced</span>` : ""}</td>
        <td class="num ${gt.pricedInv > 0 ? (gt.gain >= 0 ? "pos" : "neg") : ""}">${gt.pricedInv > 0 ? fmtMoney(gt.gain) : (gt.estimatedCount > 0 ? fmtMoney(0) + " est." : "—")}</td><td></td></tr>
      </tbody></table></div>${goldPaged.footer}
    <p class="muted small mt">Buy Price/g is optional — blank rows with a current value count as an <b>estimate</b> at today's value (zero gain, not distorting return %). Rows without a current value stay <b>unpriced</b>.</p>
  </div>

  <div class="panel">
    <h2>Investment Performance</h2>
    <div class="grid kpis" style="margin-bottom:18px">
      <div class="kpi"><div class="label">Total Invested</div><div class="value">${fmtMoney(totInv)}</div>
        <div class="delta muted">portfolio + gold${gt.estimatedCount > 0 ? " (incl. est.)" : ""}${gt.unpricedCount > 0 ? " · unpriced excl." : ""}</div></div>
      <div class="kpi"><div class="label">Current Value</div><div class="value">${fmtMoney(totCur)}</div>
        <div class="delta muted">${gt.unpricedCount > 0 ? `${gt.unpricedCount} gold unpriced (not counted as zero)` : "portfolio + gold"}</div></div>
      <div class="kpi"><div class="label">Total Gain</div><div class="value ${totGain >= 0 ? "pos" : "neg"}">${fmtMoney(totGain)}</div>
        <div class="delta muted">${totReturnPct !== null ? fmtPct(totReturnPct) + " return on known cost" : ""}${gt.estimatedCount > 0 ? (totReturnPct !== null ? " · " : "") + "est. gold excluded from return %" : ""}</div></div>
      <div class="kpi"><div class="label">Gold Gain</div><div class="value ${gt.pricedInv > 0 ? (gt.gain >= 0 ? "pos" : "neg") : ""}">${gt.pricedInv > 0 ? fmtMoney(gt.gain) : "–"}</div>
        <div class="delta muted">${gt.pricedInv > 0 ? fmtPct(gt.returnPct) + " on priced gold" : (gt.unpricedCount > 0 && !gt.estimatedCount ? "unpriced" : "no buy price set")}</div></div>
    </div>
    <div>
      <h3 style="font-size:14px;margin-bottom:10px">Gain / Loss by Holding</h3>
      ${signedBars(holdingGains)}
    </div>
  </div>`;
};
function holdingFields(p) {
  p = p || {};
  return [
    { name: "category", label: "Asset name", type: "combo", listKey: "assetNames", value: p.category || "", required: true },
    { type: "row", fields: [
      { name: "subCategory", label: "Asset class", type: "combo", listKey: "assetClasses", value: p.subCategory || "Equity" },
      { name: "owner", label: "Owner", type: "select", value: p.owner || "", options: [...new Set(["", ...DB.settings.persons, "Family", p.owner || ""])] }]},
    { type: "row", fields: [
      { name: "invested", label: "Amount invested", type: "number", step: "any", value: p.invested ?? "", required: true },
      { name: "currentValue", label: "Current value", type: "number", step: "any", value: p.currentValue ?? "", required: true }]},
    { type: "row", fields: [
      { name: "maturityAge", label: "Matures at owner's age (e.g. 60 for PPF/NPS; 0 = none)", type: "number", value: p.maturityAge ?? 0 },
      { name: "maturityMonths", label: "…or lock-in from now (months)", type: "number", value: p.maturityMonths ?? 0 }]},
    { name: "notes", label: "Notes (optional)", value: p.notes || "" },
  ];
}
function addHolding() {
  formModal("Add holding", holdingFields(), v => {
    DB.portfolio.push({ id: uid(), updatedOn: todayStamp(), category: v.category, subCategory: v.subCategory, owner: v.owner,
      invested: num(v.invested), currentValue: num(v.currentValue), maturityAge: num(v.maturityAge) || null,
      maturityMonths: num(v.maturityMonths), notes: v.notes });
    closeModal(); save(); render();
  }, { note: "Maturity age needs the owner's date of birth (Settings → Family Members). Use lock-in months for Family-owned or undated holdings." });
}
function editHolding(i) {
  formModal("Edit holding", holdingFields(DB.portfolio[i]), v => {
    Object.assign(DB.portfolio[i], { updatedOn: todayStamp(), category: v.category, subCategory: v.subCategory, owner: v.owner,
      invested: num(v.invested), currentValue: num(v.currentValue), maturityAge: num(v.maturityAge) || null,
      maturityMonths: num(v.maturityMonths), notes: v.notes });
    closeModal(); save(); render();
  });
}
const todayStamp = () => new Date().toLocaleDateString("en-CA");
function updHolding(i, f, val) {
  const r = validAmount(val);
  if (!r.ok) { toast("Enter a valid non-negative number", true); render(); return; }
  DB.portfolio[i][f] = r.n; DB.portfolio[i].updatedOn = todayStamp(); save(); render();
}
function delHolding(i) {
  confirmModal(`Delete "${DB.portfolio[i].category}" (${DB.portfolio[i].owner || "Family"})?`, () => { DB.portfolio.splice(i, 1); save(); render(); });
}
function addGold() {
  formModal("Add physical gold", [
    { name: "person", label: "Person", type: "combo", listKey: "persons", required: true },
    { type: "row", fields: [
      { name: "grams", label: "Grams", type: "number", step: "any", required: true },
      { name: "perGramValue", label: "Current value / g (optional — blank = unpriced)", type: "number", step: "any" }]},
    { name: "purchasePrice", label: "Buy price / g (optional — blank = estimate at today's value)", type: "number", step: "any" },
  ], v => {
    const cur = String(v.perGramValue || "").trim();
    const buy = String(v.purchasePrice || "").trim();
    DB.gold.push({ id: uid(), person: v.person, grams: num(v.grams),
      perGramValue: cur ? num(cur) : null,
      purchasePrice: buy ? num(buy) : null });
    closeModal(); save(); render();
  });
}
function updGold(i, f, val) {
  if (val === null || val === "null" || String(val).trim() === "") {
    DB.gold[i][f] = null;
  } else {
    const r = validAmount(val);
    if (!r.ok) { toast("Enter a valid non-negative number", true); render(); return; }
    DB.gold[i][f] = r.n;
  }
  save(); render();
}
function delGold(i) { confirmModal(`Remove ${DB.gold[i].person}'s gold entry?`, () => { DB.gold.splice(i, 1); save(); render(); }); }
/* set the current per-gram value on EVERY gold row at once */
function applyGoldRate(rate) {
  if (!(rate > 0)) { toast("Enter a valid gold rate", true); return; }
  DB.gold.forEach(g => { g.perGramValue = rate; });
  save(); render();
  toast(`Updated ${DB.gold.length} gold ${DB.gold.length === 1 ? "entry" : "entries"} to ${fmtMoney(rate)}/g`);
}
function setGoldRateFromInput() {
  const r = validAmount((el("#goldRate") || {}).value);
  if (!r.ok || !r.n) { toast("Enter a valid gold rate per gram", true); return; }
  applyGoldRate(r.n);
}
async function fetchGoldPrice() {
  const btn = el("#goldFetchBtn");
  if (btn) { btn.textContent = "…"; btn.disabled = true; }
  try {
    const status = await fetch("/api/gemini-status").then(r => r.json());
    if (!status.available) { toast("Gemini API key not set — enter the rate manually instead", true); return; }
    const res = await fetch("/api/fetch-gold-price", { method: "POST" });
    const j = await res.json();
    if (!res.ok) throw new Error(j.error || "fetch failed");
    if (j.price === null || j.price === undefined) { toast("Could not determine today's gold rate — enter it manually", true); return; }
    applyGoldRate(j.price);   // applies to all rows + toasts + saves
    toast(`Gold rate ${fmtMoney(j.price)}/g via ${j.model} — applied to all`);
  } catch (e) {
    toast("Gold price fetch failed: " + e.message + " — enter manually", true);
  } finally {
    if (btn) { btn.textContent = "⟳ Auto-fetch (24K)"; btn.disabled = false; }
  }
}

/* ================= LOANS ================= */
PAGES.loans = () => {
  const act = DB.loans.map((L, i) => [L, i]).filter(([L]) => L.status !== "closed");
  const closed = DB.loans.map((L, i) => [L, i]).filter(([L]) => L.status === "closed");
  const totBal = act.reduce((s, [L]) => s + loanState(L).balance, 0);
  const totEMI = act.reduce((s, [L]) => s + loanState(L).emi, 0);
  return pageHead("Loans & Debts",
    `Outstanding <b>${fmtMoney(totBal)}</b> across ${act.length} active loan(s) · ${fmtMoney(totEMI)}/month in EMIs
     <br><span class="muted">As of ${fmtDate(new Date())} — EMIs paid, balances and months left update automatically from each loan's start date</span>`,
    `<button class="btn" onclick="addLoanFull()">+ New Loan</button>
     <button class="btn secondary" onclick="addLoanMidway()">+ Add Existing Loan (midway)</button>
     <button class="btn ghost" onclick="emiCalculator()">EMI Calculator</button>`) +
  `<div class="page-note">ⓘ&nbsp;<div>EMIs paid, outstanding balance and months left are computed automatically from each loan's start date. Use <b>Prepay</b> to record a lump-sum payment (shorten tenure or reduce EMI) — all numbers update. <b>Amortization</b> shows the full schedule with a what-if.</div></div>` +
  `<div class="panel">` +
  (act.length ? act.map(([L, i]) => loanCardHTML(L, i)).join("") : '<div class="empty">No active loans 🎉</div>') +
  `</div>` +
  (closed.length ? `<div class="section-title">Closed loans</div><div class="panel">${closed.map(([L, i]) => loanCardHTML(L, i)).join("")}</div>` : "");
};
function loanCardHTML(L, i) {
  const st = loanState(L);
  const pct = num(L.principal) ? st.paidPrincipal / num(L.principal) : 0;
  const docs = DB.documents.filter(d => d.linkedType === "loan" && d.linkedId === L.id);
  return `<div class="loan-card${L.status === "closed" ? '" style="opacity:.6' : ""}">
    <div class="loan-top"><div>
      <h3>${esc(L.name)} ${L.status === "closed" ? '<span class="chip gray">closed</span>' : ""}
        ${L.lender ? `<span class="chip">${esc(L.lender)}</span>` : ""}</h3>
      <div class="small muted">${fmtPct(num(L.annualRate))} p.a. · ${num(L.tenureMonths)} months${L.startDate ? " · started " + fmtDate(L.startDate) : ""}${L.notes ? " · " + esc(L.notes) : ""}</div>
    </div>
    <div>
      <button class="btn small secondary" onclick="showAmort(${i})">Amortization</button>
      ${L.status !== "closed" ? `<button class="btn small secondary" onclick="recordPrepayment(${i})">Prepay</button>` : ""}
      <button class="btn small ghost" onclick="editLoan(${i})">Edit</button>
      ${L.status !== "closed"
        ? `<button class="btn small ghost" onclick="closeLoan(${i})">Mark Closed</button>`
        : `<button class="btn small ghost" onclick="reopenLoan(${i})">Reopen</button>`}
      <button class="btn small danger" onclick="delLoan(${i})">Delete</button>
    </div></div>
    <div class="loan-meta">
      <div><span>EMI</span><b>${fmtMoney(st.emi)}</b></div>
      <div><span>Outstanding</span><b class="neg">${fmtMoney(st.balance)}</b></div>
      <div><span>Principal</span><b>${fmtMoney(num(L.principal))}</b></div>
      <div><span>Total Interest</span><b>${fmtMoney(st.totalInterest)}</b></div>
      <div><span>Total Payable</span><b>${fmtMoney(st.totalPayable)}</b></div>
      <div><span>EMIs Paid</span><b>${st.paidMonths}</b></div>
      <div><span>Months Left</span><b>${st.remMonths} / ${st.sched.rows.length}</b></div>
    </div>
    <div class="progress"><i style="width:${hideValues ? 0 : (pct * 100).toFixed(1)}%"></i></div>
    <div class="small muted mt" style="margin-top:6px">${fmtPct(pct)} of principal repaid · interest paid so far ${fmtMoney(st.paidInterest)}</div>
    ${(L.prepayments || []).length ? `<div class="small muted mt" style="margin-top:4px">
      Prepayments: ${(L.prepayments || []).map(p => `${fmtMoney(num(p.amount))} @ month ${p.month} (${p.adjustMode === "emi" ? "EMI adjusted" : "tenure shortened"})`).join(", ")}
    </div>` : ""}
    <div class="mt" style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
      ${docs.map(d => `<a class="chip" href="${d.type === "file" ? "/files/" + encodeURIComponent(d.ref) : safeHref(d.ref)}" target="_blank" title="${esc(d.title)}">📎 ${esc(d.title)}</a>`).join("")}
      <button class="btn small ghost" onclick="attachDocToLoan(${jsArg(L.id)})">+ Attach file / link</button>
    </div></div>`;
}
function recordPrepayment(i) {
  const L = DB.loans[i];
  const st = loanState(L);
  const curMonth = st.paidMonths;
  formModal(`Record Prepayment — ${L.name}`, [
    { name: "amount", label: "Prepayment amount (lump sum)", type: "number", step: "any", required: true,
      placeholder: "e.g. 100000" },
    { name: "month", label: `At end of which EMI month (current: ~${curMonth})`,
      type: "number", value: curMonth + 1, min: 1 },
    { name: "adjustMode", label: "After prepayment, adjust…", type: "select",
      value: "tenure",
      options: [["tenure", "Shorten tenure (keep same EMI)"], ["emi", "Reduce EMI (keep same remaining months)"]] },
  ], v => {
    const amt = num(v.amount);
    if (!amt) return toast("Enter a valid amount", true);
    if (!L.prepayments) L.prepayments = [];
    L.prepayments.push({ id: uid(), month: num(v.month), amount: amt, adjustMode: v.adjustMode });
    L.prepayments.sort((a, b) => a.month - b.month);
    closeModal(); save(); render();
    const newSt = loanState(L);
    const ppMonth = num(v.month);
    const savedInt = fmtMoney(st.totalInterest - newSt.totalInterest);
    const nextRow = newSt.sched.rows[ppMonth];
    const newEmi = nextRow ? nextRow.due : newSt.emi;
    toast(v.adjustMode === "emi"
      ? `Prepayment recorded. New EMI ~${fmtMoney(newEmi)}/mo, interest saved ~${savedInt}`
      : `Prepayment recorded. New payoff in ${newSt.remMonths} months, interest saved ~${savedInt}`);
  }, { note: "Prepayment is applied at the end of the specified EMI month. All schedules and balances update automatically." });
}
function addLoanFull() {
  formModal("New loan (from the beginning)", [
    { name: "name", label: "Loan name", required: true },
    { type: "row", fields: [
      { name: "lender", label: "Lender / bank (optional)", type: "combo", listKey: "lenders", allowEmpty: true },
      { name: "startDate", label: "First EMI month", type: "month", value: todayStamp().slice(0, 7) }]},
    { type: "row", fields: [
      { name: "principal", label: "Principal amount", type: "number", step: "any", required: true },
      { name: "annualRate", label: "Interest rate % p.a.", type: "number", step: "any", required: true }]},
    { type: "row", fields: [
      { name: "tenureMonths", label: "Tenure (months)", type: "number", required: true },
      { name: "emi", label: "EMI (leave blank to auto-calculate)", type: "number", step: "any" }]},
    { name: "notes", label: "Notes (optional)" },
  ], v => {
    DB.loans.push({ id: uid(), name: v.name, lender: v.lender, principal: num(v.principal),
      annualRate: num(v.annualRate) / 100, tenureMonths: num(v.tenureMonths),
      emi: v.emi ? num(v.emi) : null, startDate: v.startDate ? v.startDate + "-01" : null,
      status: "active", notes: v.notes, addedMidway: false });
    closeModal(); save(); render(); toast("Loan added");
  }, { note: "EMI auto-calculates from principal, rate and tenure if left blank." });
}
function addLoanMidway() {
  formModal("Add a loan you're already paying (midway)", [
    { name: "name", label: "Loan name", required: true },
    { name: "lender", label: "Lender / bank (optional)", type: "combo", listKey: "lenders", allowEmpty: true },
    { type: "row", fields: [
      { name: "emi", label: "Monthly EMI you pay", type: "number", step: "any", required: true },
      { name: "remMonths", label: "Months remaining", type: "number", required: true }]},
    { name: "annualRate", label: "Interest rate % p.a.", type: "number", step: "any", required: true },
    { name: "notes", label: "Notes (optional)" },
  ], v => {
    const rate = num(v.annualRate) / 100;
    const outstanding = outstandingFromEMI(num(v.emi), rate, num(v.remMonths));
    DB.loans.push({ id: uid(), name: v.name, lender: v.lender,
      principal: Math.round(outstanding), annualRate: rate, tenureMonths: num(v.remMonths),
      emi: num(v.emi), startDate: todayStamp().slice(0, 7) + "-01",
      status: "active", notes: v.notes, addedMidway: true });
    closeModal(); save(); render();
    toast("Outstanding principal computed: " + fmtMoney(outstanding));
  }, { note: "Just the EMI, months left and rate — the app derives the outstanding principal for you.", submitLabel: "Compute & Add" });
}
function editLoan(i) {
  const L = DB.loans[i];
  formModal("Edit loan", [
    { name: "name", label: "Loan name", value: L.name, required: true },
    { type: "row", fields: [
      { name: "lender", label: "Lender", type: "combo", listKey: "lenders", value: L.lender || "", allowEmpty: true },
      { name: "startDate", label: "First EMI month", type: "month", value: (L.startDate || "").slice(0, 7) }]},
    { type: "row", fields: [
      { name: "principal", label: "Principal", type: "number", step: "any", value: L.principal },
      { name: "annualRate", label: "Rate % p.a.", type: "number", step: "any", value: (num(L.annualRate) * 100).toFixed(2) }]},
    { type: "row", fields: [
      { name: "tenureMonths", label: "Tenure (months)", type: "number", value: L.tenureMonths },
      { name: "emi", label: "EMI (blank = auto)", type: "number", step: "any", value: L.emi || "" }]},
    { name: "notes", label: "Notes", value: L.notes || "" },
  ], v => {
    Object.assign(L, { name: v.name, lender: v.lender, principal: num(v.principal),
      annualRate: num(v.annualRate) / 100, tenureMonths: num(v.tenureMonths),
      emi: v.emi ? num(v.emi) : null, startDate: v.startDate ? v.startDate + "-01" : null, notes: v.notes });
    closeModal(); save(); render();
  });
}
function closeLoan(i) { DB.loans[i].status = "closed"; save(); render(); toast("Loan marked closed"); }
function reopenLoan(i) { DB.loans[i].status = "active"; save(); render(); }
function delLoan(i) {
  confirmModal(`Delete loan "${DB.loans[i].name}" permanently?`, () => { DB.loans.splice(i, 1); save(); render(); });
}
/* ── amortization modal: capped at AMORT_PAGE rows; render() doesn't rebuild
   modals, so "show more" here bumps amortLimit and re-invokes showAmort directly ── */
const AMORT_PAGE = 120;
let amortLimit = AMORT_PAGE;
let amortExtra = 0;          // stashed extra-payment value so amortMore() can re-invoke showAmort with it
let amortKeepLimit = false;  // true only while amortMore() is re-invoking showAmort, to preserve the bumped limit
function showAmort(i, extraMonthly) {
  const L = DB.loans[i];
  extraMonthly = extraMonthly || 0;
  amortExtra = extraMonthly;
  if (!amortKeepLimit) amortLimit = AMORT_PAGE;
  amortKeepLimit = false;
  const st = loanState(L);
  const base = amortSchedule(num(L.principal), num(L.annualRate), num(L.tenureMonths), st.baseEMI || null, 0, L.prepayments);
  const what = extraMonthly ? amortSchedule(num(L.principal), num(L.annualRate), num(L.tenureMonths), st.baseEMI || null, extraMonthly, L.prepayments) : base;
  const saved = !what.diverges && !base.diverges ? base.totalInterest - what.totalInterest : 0;
  const shownRows = what.rows.slice(0, amortLimit);
  const rest = what.rows.length - shownRows.length;
  const rows = shownRows.map(r => `
    <tr${r.m === st.paidMonths ? ' style="border-bottom:2px solid var(--accent)"' : ""}>
      <td class="num">${r.m}${r.m <= st.paidMonths ? ' <span class="chip green" style="font-size:10px">paid</span>' : ""}</td>
      <td class="num">${fmtMoney(r.emi)}</td><td class="num">${fmtMoney(r.principal)}</td>
      <td class="num">${fmtMoney(r.interest)}</td><td class="num">${fmtMoney(r.balance)}</td></tr>`).join("");
  const more = rest > 0
    ? `<div class="load-more"><button class="btn ghost" onclick="amortMore(${i})">Show ${Math.min(AMORT_PAGE, rest)} more · ${rest} remaining</button></div>`
    : "";
  const divergeWarn = what.diverges
    ? `<div class="page-note warn">⚠&nbsp;<div>EMI is lower than first month's interest — loan never pays off. Increase the EMI or add an extra monthly payment.</div></div>`
    : "";
  openModal(`
    <h3>Amortization — ${esc(L.name)}</h3>
    ${divergeWarn}
    <div class="loan-meta" style="margin-top:0">
      <div><span>EMI</span><b>${fmtMoney(st.emi)}</b></div>
      <div><span>Months</span><b>${what.diverges ? "—" : what.months}</b></div>
      <div><span>Total Interest</span><b>${what.diverges ? "—" : fmtMoney(what.totalInterest)}</b></div>
      <div><span>Total Paid</span><b>${what.diverges ? "—" : fmtMoney(num(L.principal) + what.totalInterest)}</b></div>
      ${extraMonthly && !what.diverges && !base.diverges ? `<div><span>Interest Saved</span><b class="pos">${fmtMoney(saved)}</b></div>
      <div><span>Months Saved</span><b class="pos">${base.months - what.months}</b></div>` : ""}
    </div>
    <div class="mb" style="display:flex;gap:8px;align-items:flex-end;flex-wrap:wrap">
      <label class="fld" style="margin:0;max-width:230px"><span>What-if: extra payment per month</span>
        <input id="extraIn" type="number" step="any" value="${extraMonthly || ""}" placeholder="e.g. 5000"></label>
      <button class="btn secondary" id="applyExtra">Recalculate</button>
      <button class="btn ghost" onclick="exportAmortCSV(${i},${extraMonthly})">Download CSV</button>
    </div>
    <div class="table-wrap" style="max-height:46vh;overflow-y:auto">
      <table><thead><tr><th class="num">#</th><th class="num">Payment</th><th class="num">Principal</th><th class="num">Interest</th><th class="num">Balance</th></tr></thead>
      <tbody>${rows}</tbody></table></div>
    ${more}
    <div class="modal-actions"><button class="btn ghost" onclick="closeModal()">Close</button></div>`, true);
  el("#applyExtra").onclick = () => showAmort(i, num(el("#extraIn").value));
}
function amortMore(i) {
  amortLimit += AMORT_PAGE;
  amortKeepLimit = true;
  showAmort(i, amortExtra);
}
function exportAmortCSV(i, extraMonthly) {
  const L = DB.loans[i];
  const st = loanState(L);
  const s = amortSchedule(num(L.principal), num(L.annualRate), num(L.tenureMonths), st.baseEMI || null, extraMonthly || 0, L.prepayments);
  let csv = "Month,Payment,Principal,Interest,Balance\n" +
    s.rows.map(r => [r.m, r.emi.toFixed(2), r.principal.toFixed(2), r.interest.toFixed(2), r.balance.toFixed(2)].join(",")).join("\n");
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
  a.download = L.name.replace(/\W+/g, "_") + "_amortization.csv";
  a.click();
}
function emiCalculator() {
  openModal(`
    <h3>EMI Calculator</h3>
    <div class="fld-row">
      <label class="fld"><span>Principal</span><input id="cP" type="number" step="any" value="1000000"></label>
      <label class="fld"><span>Rate % p.a.</span><input id="cR" type="number" step="any" value="9"></label>
    </div>
    <label class="fld"><span>Tenure (months)</span><input id="cN" type="number" value="60"></label>
    <div class="panel" style="margin:0;background:var(--accent-soft);box-shadow:none" id="cOut"></div>
    <div class="modal-actions"><button class="btn ghost" onclick="closeModal()">Close</button></div>`);
  const upd = () => {
    const P = num(el("#cP").value), R = num(el("#cR").value) / 100, N = num(el("#cN").value);
    const emi = calcEMI(P, R, N);
    el("#cOut").innerHTML = `<b style="font-size:19px">${fmtMoney(emi)}</b> / month
      <div class="small muted">Total interest ${fmtMoney(emi * N - P)} · total payable ${fmtMoney(emi * N)}</div>`;
  };
  ["cP", "cR", "cN"].forEach(id => el("#" + id).addEventListener("input", upd));
  upd();
}
function attachDocToLoan(loanId) { addDocument({ linkedType: "loan", linkedId: loanId }); }

/* ================= GOALS ================= */
/* ================= LENDING & BORROWING ================= */
/* Standalone tracker of money lent to / borrowed from specific people.
   Intentionally NOT added to net worth / liabilities — it lives only on this page. */
let lendingPerson = null;   // active person id
let lendingYear = null;     // active year tab (per selected person)

/* ── paged lists: no table renders more than PAGE_SIZE rows at once ──
   pagedRows(key, rows, renderRow) returns {html, footer}; the footer holds a
   "Show more" button that raises this key's limit. Limits reset on navigate(). */
const PAGE_SIZE = 25;
let _pageLimits = {};
function pagedRows(key, rows, renderRow) {
  const limit = _pageLimits[key] || PAGE_SIZE;
  const shown = rows.slice(0, limit);
  const rest = rows.length - shown.length;
  return {
    html: shown.map(renderRow).join(""),
    footer: rest > 0
      ? `<div class="load-more"><button class="btn ghost" onclick="loadMore(${jsArg(key)})">Show ${Math.min(rest, PAGE_SIZE)} more · ${rest} remaining</button></div>`
      : "",
  };
}
function loadMore(key) { _pageLimits[key] = (_pageLimits[key] || PAGE_SIZE) + PAGE_SIZE; render(); }

function ledgerById(id) { return DB.ledgers.find(L => L.id === id) || null; }
function activeLedger() {
  if (!DB.ledgers.length) return null;
  let L = ledgerById(lendingPerson);
  if (!L) { L = DB.ledgers[0]; lendingPerson = L.id; }
  return L;
}
const ledgerSigned = n => (n >= 0 ? "+" : "−") + fmtMoney(Math.abs(n));

PAGES.lending = () => {
  const head = pageHead("Lending & Borrowing",
    "Money you lend to / borrow from people · stays on this page, not added to net worth",
    `<button class="btn" onclick="addLedgerPerson()">+ Add Person</button>`);
  if (!DB.ledgers.length) {
    return head + `<div class="page-note">ⓘ&nbsp;<div>Add a person, then log each transaction: a <b>debit</b> is money you spent on their behalf (they owe you), a <b>credit</b> is a repayment. Mark a row <b>cancelled</b> to void it; record <b>cashback</b> as a flat amount or a % of the order — it reduces what they owe.</div></div>
      <div class="empty">No people yet — click <b>+ Add Person</b> to start a ledger.</div>`;
  }
  const L = activeLedger();
  const tabs = DB.ledgers.map(p => {
    const pt = ledgerTotals(p.transactions);
    const nzYears = pt.byYear.filter(y => Math.abs(y.net) > 0.5).length;
    return `<button class="ltab${p.id === L.id ? " active" : ""}" onclick="selectLedger(${jsArg(p.id)})">
      ${esc(p.person)} <span class="small muted">${p.transactions.length} txns${nzYears ? ` · ${nzYears} active yr${nzYears > 1 ? "s" : ""}` : ""}</span></button>`;
  }).join("");
  const rowsByYear = {};
  L.transactions.forEach((tx, i) => {
    const y = ledgerYear(tx.date) || "—";
    (rowsByYear[y] = rowsByYear[y] || []).push([tx, i]);
  });
  const years = Object.keys(rowsByYear).sort((a, b) => (a === "—" ? 1 : b === "—" ? -1 : b - a));
  // one year at a time: a tab per year (with its own aggregation), never merged
  const activeYear = years.includes(lendingYear) ? lendingYear : years[0];
  const yearTabs = years.map(y => {
    const yt = ledgerTotals(rowsByYear[y].map(([tx]) => tx));
    const nz = Math.abs(yt.net) > 0.5;
    const scls = !nz ? " zero" : yt.net > 0 ? " pos" : " neg";
    return `<button class="ltab year${scls}${y === activeYear ? " active" : ""}" onclick="selectLedgerYear(${jsArg(y)})">
      ${y} <span class="small muted">${nz ? ledgerSigned(yt.net) : "settled"} · ${yt.count}</span></button>`;
  }).join("");
  let yearView = "";
  if (activeYear !== undefined) {
    const list = rowsByYear[activeYear].slice().sort((a, b) => (String(a[0].date) < String(b[0].date) ? 1 : -1));
    const ytot = ledgerTotals(list.map(([tx]) => tx));
    const ysum = `<div class="ledger-kpis year">
      <div class="kpi"><div class="label">${activeYear} lent</div><div class="value">${fmtMoney(ytot.lent)}</div></div>
      <div class="kpi"><div class="label">${activeYear} repaid</div><div class="value">${fmtMoney(ytot.repaid)}</div></div>
      <div class="kpi"><div class="label">${activeYear} cashback</div><div class="value">${fmtMoney(ytot.cashback)}</div></div>
      <div class="kpi"><div class="label">${activeYear} net</div><div class="value">${ledgerSigned(ytot.net)}</div></div>
    </div>`;
    const paged = pagedRows(`lending:${L.id}:${activeYear}`, list, ([tx, i]) => {
      const isRepay = isLedgerRepayment(tx);
      const cb = ledgerCashback(tx), ex = ledgerExtraCharges(tx), net = ledgerNet(tx);
      const storedCb = (tx.cashbackMode || "fixed") === "percent" ? num(tx.amount) * num(tx.cashback) / 100 : num(tx.cashback);
      const cbCell = isRepay
        ? (num(tx.cashback) > 0
            ? `– <span class="chip amber" title="Old cashback stored on a repayment row — kept untouched, not applied in any total">old ${fmtMoney(storedCb)} ignored</span>`
            : "–")
        : (cb ? fmtMoney(cb) + (tx.cashbackMode === "percent" ? ` <span class="small muted">(${hideValues ? "•••" : fmtNum(num(tx.cashback)) + "%"})</span>` : "") : "–");
      const exCell = isRepay
        ? (num(tx.extraCharges) > 0
            ? `– <span class="chip amber" title="Old extra charges stored on a repayment row — kept untouched, not applied in any total">old ${fmtMoney(num(tx.extraCharges))} ignored</span>`
            : "–")
        : (num(tx.extraCharges) ? fmtMoney(num(tx.extraCharges)) : "–");
      return `<tr class="${tx.cancelled ? "row-cancelled" : ""}">
        <td>${fmtDate(tx.date)}</td>
        <td><span class="chip ${isRepay ? "green" : "amber"}">${isRepay ? "credit" : "debit"}</span></td>
        <td>${esc(tx.instrument || "—")}${tx.notes ? `<div class="small muted">${esc(tx.notes)}</div>` : ""}</td>
        <td class="num">${fmtMoney(num(tx.amount))}</td>
        <td class="num">${cbCell}</td>
        <td class="num">${exCell}</td>
        <td class="num">${tx.cancelled
          ? `<span class="chip gray">void</span>${!isRepay && ex ? " " + ledgerSigned(net) + '<div class="small muted">fee</div>' : ""}`
          : ledgerSigned(net)}</td>
        <td class="row-actions">
          <button class="icon-btn" title="Edit" onclick="editLedgerTx(${jsArg(L.id)},${i})">✎</button>
          <button class="icon-btn danger" title="Delete" onclick="delLedgerTx(${jsArg(L.id)},${i})">✕</button>
        </td></tr>`;
    });
    const ignoredWarn = ytot.ignoredExtrasCount > 0
      ? `<div class="page-note warn">⚠&nbsp;<div><b>Old values on repayment rows:</b> ${ytot.ignoredExtrasCount} repayment row${ytot.ignoredExtrasCount === 1 ? "" : "s"} in ${activeYear} still ${ytot.ignoredExtrasCount === 1 ? "has" : "have"} cashback or extra charges stored. Those values are kept untouched in your data, not applied in any total.</div></div>`
      : "";
    yearView = `<div class="section-title" style="margin-top:6px">Balance by year — ${esc(L.person)}
        <span class="small muted" style="font-weight:400">· each year stands alone (carried forward manually), so they're not summed · non-zero years highlighted</span></div>
      <div class="ltabs years">${yearTabs}</div>
      ${ignoredWarn}
      ${ysum}
      <div class="table-wrap"><table>
        <thead><tr><th>Date</th><th>Type</th><th>Instrument / note</th><th class="num">Amount</th><th class="num">Cashback</th><th class="num">Extra</th><th class="num">Net</th><th></th></tr></thead>
        <tbody>${paged.html}</tbody></table></div>${paged.footer}`;
  }
  const allTotals = ledgerTotals(L.transactions);
  const activeIgnored = activeYear !== undefined && rowsByYear[activeYear]
    ? ledgerTotals(rowsByYear[activeYear].map(([tx]) => tx)).ignoredExtrasCount : 0;
  const otherIgnored = Math.max(0, allTotals.ignoredExtrasCount - activeIgnored);
  const personIgnoredWarn = otherIgnored > 0
    ? `<div class="page-note warn">⚠&nbsp;<div>${otherIgnored} repayment row${otherIgnored === 1 ? "" : "s"} in other years for ${esc(L.person)} still ${otherIgnored === 1 ? "has" : "have"} old cashback or extra charges stored. They remain untouched and are ignored in every total.</div></div>`
    : "";
  return head + `
    <div class="ltabs">${tabs}</div>
    <div class="page-note">ⓘ&nbsp;<div><b>debit</b> = you paid on their behalf (they owe you) · <b>credit</b> = a loan or card repayment · <b>cancelled</b> voids the row. Cashback (flat or %) and extra charges apply only to spending (debit) rows — never to repayment (credit) rows. Balances are shown <b>per year</b> — not summed into one running total, since carry-forwards are entered by hand — and are standalone, not part of your net worth.</div></div>
    ${personIgnoredWarn}
    <div class="head-actions" style="margin:10px 0 4px">
      <button class="btn" onclick="addLedgerTx(${jsArg(L.id)})">+ Add Transaction</button>
      <button class="btn ghost" onclick="renameLedgerPerson(${jsArg(L.id)})">Rename</button>
      <button class="btn ghost danger" onclick="delLedgerPerson(${jsArg(L.id)})">Delete person</button>
    </div>
    ${L.transactions.length ? yearView : '<div class="empty">No transactions yet for ' + esc(L.person) + '.</div>'}`;
};

function selectLedger(id) { lendingPerson = id; lendingYear = null; render(); }
function selectLedgerYear(y) { lendingYear = y; render(); }
function addLedgerPerson() {
  formModal("Add person", [{ name: "person", label: "Person's name", required: true }], v => {
    const L = { id: uid(), person: v.person, transactions: [] };
    DB.ledgers.push(L); lendingPerson = L.id; closeModal(); save(); render();
  });
}
function renameLedgerPerson(id) {
  const L = ledgerById(id); if (!L) return;
  formModal("Rename person", [{ name: "person", label: "Person's name", value: L.person, required: true }], v => {
    L.person = v.person; closeModal(); save(); render();
  });
}
function delLedgerPerson(id) {
  const L = ledgerById(id); if (!L) return;
  confirmModal(`Delete "${L.person}" and all ${L.transactions.length} transaction(s)? This can't be undone.`, () => {
    DB.ledgers = DB.ledgers.filter(x => x.id !== id);
    if (lendingPerson === id) lendingPerson = DB.ledgers[0] ? DB.ledgers[0].id : null;
    save(); render();
  });
}
function ledgerTxFields(tx) {
  tx = tx || {};
  return [
    { type: "row", fields: [
      { name: "date", label: "Date", type: "date", value: tx.date || todayStamp(), required: true },
      { name: "type", label: "Type", type: "select", value: tx.type || "debit",
        options: [["debit", "Debit — I paid for them"], ["credit", "Credit — they repaid"]] }]},
    { type: "row", fields: [
      { name: "instrument", label: "Instrument (card / account)", type: "combo", listKey: "ledgerInstruments", value: tx.instrument || "", allowEmpty: true },
      { name: "amount", label: "Amount", type: "number", step: "any", value: tx.amount ?? "", required: true }]},
    { type: "row", fields: [
      { name: "cashbackMode", label: "Cashback type", type: "select", value: tx.cashbackMode || "fixed",
        options: [["fixed", "Flat amount (₹)"], ["percent", "% of amount"]] },
      { name: "cashback", label: "Cashback value", type: "number", step: "any", value: tx.cashback ?? 0 }]},
    { type: "row", fields: [
      { name: "extraCharges", label: "Extra charges (₹)", type: "number", step: "any", value: tx.extraCharges ?? 0 },
      { name: "cancelled", label: "Cancelled (void this row)", type: "checkbox", value: !!tx.cancelled }]},
    { name: "notes", label: "Note (optional)", value: tx.notes || "" },
  ];
}
function wireLedgerTxModal(ov, existing) {
  const typeSel = el('[name="type"]', ov);
  const cbModeFld = el('[name="cashbackMode"]', ov).closest(".fld");
  const cbRow = cbModeFld.closest(".fld-row");
  const extraFld = el('[name="extraCharges"]', ov).closest(".fld");
  const noteEl = document.createElement("p");
  noteEl.className = "small warn mb";
  noteEl.style.display = "none";
  cbRow.parentNode.insertBefore(noteEl, cbRow);
  const hasOld = existing && (num(existing.cashback) > 0 || num(existing.extraCharges) > 0);
  const sync = () => {
    const isRepay = typeSel.value === "credit";
    cbRow.style.display = isRepay ? "none" : "";
    extraFld.style.display = isRepay ? "none" : "";
    if (isRepay && hasOld) {
      noteEl.style.display = "";
      noteEl.textContent = "This repayment row still has old cashback or extra charges stored. They are kept untouched in your data and not applied in any total.";
    } else if (isRepay) {
      noteEl.style.display = "";
      noteEl.textContent = "Repayment rows do not take cashback or extra charges — those belong on the spending (debit) row.";
    } else {
      noteEl.style.display = "none";
    }
  };
  typeSel.addEventListener("change", sync);
  sync();
}
function ledgerTxVals(v, existing) {
  if (v.type === "credit") {
    return {
      date: v.date, type: v.type, instrument: v.instrument, amount: num(v.amount),
      cashbackMode: existing ? (existing.cashbackMode || "fixed") : "fixed",
      cashback: existing ? existing.cashback : 0,
      extraCharges: existing ? existing.extraCharges : 0,
      cancelled: !!v.cancelled, notes: v.notes,
    };
  }
  return { date: v.date, type: v.type, instrument: v.instrument,
    amount: num(v.amount), cashbackMode: v.cashbackMode, cashback: num(v.cashback),
    extraCharges: num(v.extraCharges), cancelled: !!v.cancelled, notes: v.notes };
}
function addLedgerTx(id) {
  const L = ledgerById(id); if (!L) return;
  formModal(`Add transaction — ${L.person}`, ledgerTxFields(), v => {
    L.transactions.push({ id: uid(), ...ledgerTxVals(v) });
    addPred("ledgerInstruments", v.instrument);
    closeModal(); save(); render();
  }, { onReady: ov => wireLedgerTxModal(ov, null), note: "Cashback (flat or %) and extra charges apply only to spending (debit) rows. Cancelled rows count as zero." });
}
function editLedgerTx(id, i) {
  const L = ledgerById(id); if (!L) return;
  const existing = L.transactions[i];
  formModal(`Edit transaction — ${L.person}`, ledgerTxFields(existing), v => {
    Object.assign(existing, ledgerTxVals(v, existing));
    addPred("ledgerInstruments", v.instrument);
    closeModal(); save(); render();
  }, { onReady: ov => wireLedgerTxModal(ov, existing) });
}
function delLedgerTx(id, i) {
  const L = ledgerById(id); if (!L) return;
  const tx = L.transactions[i];
  confirmModal(`Delete this ${esc(tx.type)} of ${fmtMoney(num(tx.amount))} on ${fmtDate(tx.date)}?`, () => {
    L.transactions.splice(i, 1); save(); render();
  });
}

PAGES.goals = () => {
  const open = DB.goals.map((g, i) => [g, i]).filter(([g]) => !isGoalComplete(g));
  const done = DB.goals.map((g, i) => [g, i]).filter(([g]) => isGoalComplete(g));
  const totOpen = open.reduce((s, [g]) => s + num(g.currentMarketValue || g.value), 0);
  const row = ([g, i]) => {
    const emi = num(g.emi) || (num(g.loanAmount) && num(g.tenureMonths) ? calcEMI(num(g.loanAmount), num(g.interest), num(g.tenureMonths)) : 0);
    const funding = goalFunding(g);
    const fundingText = g.fulfilled
      ? (funding.hasSavings && funding.target > 0 && funding.saved >= funding.target ? "100% funded" : "Fulfilled")
      : (funding.hasSavings ? `${fmtPct(funding.funded)} funded` : "No savings recorded");
    return `<tr>
      <td><b>${esc(g.name)}</b><div class="small muted">${esc(g.type || "")}${g.countsAsCollege === "yes" ? `${g.type ? " · " : ""}college: yes` : g.countsAsCollege === "no" ? `${g.type ? " · " : ""}college: no` : ""}</div></td>
      <td class="num">
        ${g.currentMarketValue ? `<b>${fmtMoney(num(g.currentMarketValue))}</b><div class="small muted">market · goal: ${fmtMoney(num(g.value))}</div>` : fmtMoney(num(g.value))}
      </td>
      <td class="num">${num(g.downPayment) ? fmtMoney(num(g.downPayment)) : "—"}</td>
      <td class="num">${funding.hasSavings ? esc(fmtMoney(funding.saved)) : "—"}<div class="small muted">${esc(fundingText)}</div></td>
      <td class="num">${num(g.loanAmount) ? fmtMoney(num(g.loanAmount)) + `<div class="small muted">${fmtPct(num(g.interest))} · ${num(g.tenureMonths)}mo</div>` : "—"}</td>
      <td class="num">${emi ? fmtMoney(emi) : "—"}</td>
      <td>${fmtDate(g.estimatedDate)}
        ${g.lastPriceFetch ? `<div class="small muted">price as of ${fmtDate(g.lastPriceFetch)}</div>` : ""}</td>
      <td><span class="chip ${isGoalComplete(g) ? "green" : "amber"}">${g.fulfilled ? "Fulfilled" : isGoalComplete(g) ? "Funded" : "Planned"}</span></td>
      <td style="white-space:nowrap">
        <button class="icon-btn" title="Toggle fulfilled" onclick="toggleGoal(${i})">${g.fulfilled ? "↩" : "✓"}</button>
        ${!g.fulfilled && num(g.loanAmount) ? `<button class="icon-btn" title="Convert to loan" onclick="goalToLoan(${i})">⇒</button>` : ""}
        <button class="icon-btn" title="Edit" onclick="editGoal(${i})">✎</button>
        <button class="icon-btn" title="Refresh market price via AI" id="gpBtn${i}" onclick="refreshGoalPrice(${i})">⟳</button>
        <button class="icon-btn danger" onclick="delGoal(${i})">✕</button></td></tr>`;
  };
  const tbl = (items, key) => {
    const paged = pagedRows(key, items, row);
    return `<div class="table-wrap"><table>
    <thead><tr><th>Goal</th><th class="num">Value</th><th class="num">Down Payment</th><th class="num">Saved / Funded</th><th class="num">Loan</th><th class="num">EMI</th><th>Target</th><th>Status</th><th></th></tr></thead>
    <tbody>${paged.html}</tbody></table></div>${paged.footer}`;
  };
  return pageHead("Goals & Future Purchases", `Planned spending ahead: <b>${fmtMoney(totOpen)}</b>`,
    `<button class="btn" onclick="addGoal()">+ Add Goal</button>`) +
    `<div class="page-note">ⓘ&nbsp;<div>Plan future purchases with down-payment / loan / EMI. The <b>⟳</b> button fetches today's market price via AI (when a Gemini key is set); otherwise the value you entered is kept. <b>⇒</b> turns a goal into a live loan.</div></div>` +
    `<div class="panel"><h2>Planned</h2>${open.length ? tbl(open, "goals:open") : '<div class="empty">Nothing planned.</div>'}</div>` +
    (done.length ? `<div class="panel"><h2>Funded or fulfilled</h2>${tbl(done, "goals:done")}</div>` : "");
};
function goalFields(g) {
  g = g || {};
  const countsAsCollege = g.countsAsCollege === "yes" || g.countsAsCollege === "no" ? g.countsAsCollege : "";
  return [
    { name: "name", label: "Goal name", value: g.name || "", required: true },
    { type: "row", fields: [
      { name: "type", label: "Type", type: "combo", listKey: "goalTypes", value: g.type || "", allowEmpty: true },
      { name: "estimatedDate", label: "Estimated date", type: "date", value: (g.estimatedDate || "").slice(0, 10) }]},
    { name: "countsAsCollege", label: "Counts as college cost", type: "select", value: countsAsCollege,
      options: [["", "Auto"], ["yes", "Yes"], ["no", "No"]] },
    { type: "row", fields: [
      { name: "value", label: "Total value", type: "number", step: "any", value: g.value ?? "", required: true },
      { name: "savedSoFar", label: "Saved so far (optional)", type: "number", step: "any", min: "0", value: g.savedSoFar ?? "", placeholder: "Optional" }]},
    { name: "downPayment", label: "Planned down payment", type: "number", step: "any", value: g.downPayment ?? 0 },
    { type: "row", fields: [
      { name: "loanAmount", label: "Loan amount (0 = no loan)", type: "number", step: "any", value: g.loanAmount ?? 0 },
      { name: "interest", label: "Loan rate % p.a.", type: "number", step: "any", value: g.interest != null ? (num(g.interest) * 100).toFixed(2) : 0 }]},
    { name: "tenureMonths", label: "Loan tenure (months)", type: "number", value: g.tenureMonths ?? 0 },
  ];
}
function addGoal() {
  formModal("Add goal", goalFields(), v => {
    const goal = { id: uid(), name: v.name, type: v.type, value: num(v.value), downPayment: num(v.downPayment),
      savedSoFar: v.savedSoFar === "" ? null : Math.max(0, num(v.savedSoFar)),
      loanAmount: num(v.loanAmount), interest: num(v.interest) / 100, tenureMonths: num(v.tenureMonths),
      emi: 0, fulfilled: false, estimatedDate: v.estimatedDate };
    if (v.countsAsCollege === "yes" || v.countsAsCollege === "no") goal.countsAsCollege = v.countsAsCollege;
    DB.goals.push(goal);
    closeModal(); save(); render();
  }, { note: "EMI is auto-computed from loan amount, rate and tenure." });
}
function editGoal(i) {
  formModal("Edit goal", goalFields(DB.goals[i]), v => {
    Object.assign(DB.goals[i], { name: v.name, type: v.type, value: num(v.value), downPayment: num(v.downPayment),
      savedSoFar: v.savedSoFar === "" ? null : Math.max(0, num(v.savedSoFar)),
      loanAmount: num(v.loanAmount), interest: num(v.interest) / 100, tenureMonths: num(v.tenureMonths), estimatedDate: v.estimatedDate });
    if (v.countsAsCollege === "yes" || v.countsAsCollege === "no") DB.goals[i].countsAsCollege = v.countsAsCollege;
    else delete DB.goals[i].countsAsCollege;
    closeModal(); save(); render();
  });
}
function toggleGoal(i) { DB.goals[i].fulfilled = !DB.goals[i].fulfilled; save(); render(); }
function delGoal(i) { confirmModal(`Delete goal "${DB.goals[i].name}"?`, () => { DB.goals.splice(i, 1); save(); render(); }); }
async function refreshGoalPrice(i) {
  const g = DB.goals[i];
  const btn = el("#gpBtn" + i);
  if (btn) { btn.textContent = "…"; btn.disabled = true; }
  try {
    const r = await fetch("/api/gemini-status").then(x => x.json());
    if (!r.available) { toast("Gemini API key not set — cannot fetch price", true); return; }
    const res = await fetch("/api/fetch-goal-price", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: g.name, type: g.type || "" })
    });
    const j = await res.json();
    if (!res.ok) throw new Error(j.error || "fetch failed");
    if (j.price === null || j.price === undefined) {
      toast(`Could not determine market price for "${g.name}" — using existing value`, true);
      return;
    }
    g.currentMarketValue = j.price;
    g.lastPriceFetch = todayStamp();
    save(); render();
    toast(`Price updated to ${fmtMoney(j.price)} via ${j.model}`);
  } catch (e) {
    toast("Price fetch failed: " + e.message + " — using last value", true);
  } finally {
    if (btn) { btn.textContent = "⟳"; btn.disabled = false; }
  }
}
function goalToLoan(i) {
  const g = DB.goals[i];
  DB.loans.push({ id: uid(), name: g.name, principal: num(g.loanAmount), annualRate: num(g.interest),
    tenureMonths: num(g.tenureMonths), emi: null, startDate: todayStamp().slice(0, 7) + "-01",
    status: "active", notes: "Created from goal", addedMidway: false });
  g.fulfilled = true;
  save(); navigate("loans"); toast("Loan created from goal");
}

/* ================= CARDS ================= */
let cardFilter = { owner: "", type: "", bank: "", status: "active", q: "" };
const NO_BANK = "No Bank / Other";   // category for cards where a bank doesn't apply (Priority Pass, food cards…)
let revealed = {};   // cardId -> bool (session only, never persisted)
const CARD_COLORS = ["linear-gradient(135deg,#243b80,#3a5fd0)","linear-gradient(135deg,#5b2580,#9347c9)",
  "linear-gradient(135deg,#0e6e52,#19b285)","linear-gradient(135deg,#8a3324,#d2693a)",
  "linear-gradient(135deg,#1c5d80,#2ba0c9)","linear-gradient(135deg,#6d1f45,#c14a7e)"];
function cardColor(c) { let h = 0; for (const ch of (c.bank || c.name || "")) h = (h * 31 + ch.charCodeAt(0)) % 997; return CARD_COLORS[h % CARD_COLORS.length]; }
function maskNum(n) {
  const digits = String(n || "").replace(/\s+/g, "");
  if (digits.length < 4) return "••••";
  return "•••• •••• •••• " + digits.slice(-4);
}
function groupDigits(n) { return String(n || "").replace(/\s+/g, "").replace(/(.{4})/g, "$1 ").trim(); }
function fmtCardExpiry(expiry) {
  const m = /^(\d{4})-(\d{2})/.exec(String(expiry || "").trim());
  if (m) {
    const mo = parseInt(m[2], 10);
    if (mo >= 1 && mo <= 12) return `${MONTH_ABBR[mo - 1]} ${m[1]}`;
  }
  return expiry ? esc(expiry) : "–";
}
function setCardSearch(value, selectionStart = String(value || "").length) {
  cardFilter.q = String(value || "");
  render();
  const input = el("#cardSearch");
  if (input) {
    input.focus();
    input.setSelectionRange(selectionStart, selectionStart);
  }
}
PAGES.cards = () => {
  const owners = [...new Set(DB.cards.map(c => c.owner).filter(Boolean))];
  const types = [...new Set(DB.cards.map(c => c.type).filter(Boolean))];
  const banks = [...new Set(DB.cards.map(c => (c.bank || "").trim()).filter(Boolean))].sort();
  const hasNoBank = DB.cards.some(c => !(c.bank || "").trim());
  const list = DB.cards.map((c, i) => [c, i]).filter(([c]) => {
    if (cardFilter.owner && c.owner !== cardFilter.owner) return false;
    if (cardFilter.type && c.type !== cardFilter.type) return false;
    if (cardFilter.bank) {
      const b = (c.bank || "").trim();
      if (cardFilter.bank === "__none__" ? !!b : b !== cardFilter.bank) return false;
    }
    const st = c.status === "closed" ? "closed" : "active";
    if (cardFilter.status && st !== cardFilter.status) return false;
    if (cardFilter.q && !(c.name + " " + c.bank + " " + (c.variant || "")).toLowerCase().includes(cardFilter.q.toLowerCase())) return false;
    return true;
  });
  const activeN = DB.cards.filter(c => c.status !== "closed").length;
  const feesTotal = DB.cards.filter(c => c.status !== "closed").reduce((s, c) => s + num(c.fees), 0);
  const cardsPaged = pagedRows("cards", list, ([c, i]) => {
    const r = revealed[c.id];
    return `<div class="pay-card${c.status === "closed" ? " closed" : ""}" style="background:${cardColor(c)}">
      <div class="pc-top"><div>
        <div class="pc-name">${esc(c.name)}</div>
        <div class="small" style="opacity:.85">${esc((c.bank || "").trim() || NO_BANK)} · ${esc(c.type || "")}${c.variant ? " · " + esc(c.variant) : ""}${c.variantSubType ? " " + esc(c.variantSubType) : ""}</div>
      </div>
      <div class="pc-actions">
        <button class="icon-btn" title="${r ? "Hide" : "Reveal"} details" onclick="toggleReveal(${jsArg(c.id)})">${r ? "🙈" : "👁"}</button>
        <button class="icon-btn" title="Copy number" onclick="copyCardNum(${i})">⧉</button>
        <button class="icon-btn" title="Edit" onclick="editCard(${i})">✎</button>
        <button class="icon-btn" title="${c.status === "closed" ? "Reactivate" : "Deactivate"}" onclick="toggleCardStatus(${i})">${c.status === "closed" ? "↺" : "⊘"}</button>
        <button class="icon-btn" title="Delete" onclick="delCard(${i})">✕</button>
      </div></div>
      <div>
        <div class="pc-num">${r ? esc(groupDigits(c.number)) : maskNum(c.number)}</div>
        <div class="pc-row">
          <span>EXP ${r ? fmtCardExpiry(c.expiry) : "••/••"}</span>
          <span>CVV ${r && c.cvv ? esc(c.cvv) : "•••"}</span>
          ${c.pin ? `<span>PIN ${r ? esc(c.pin) : "••••"}</span>` : ""}
          ${num(c.fees) ? `<span>Fee ${fmtMoney(num(c.fees))}</span>` : "<span>Free</span>"}
        </div>
        ${c.benefits ? `<div class="small mt" style="opacity:.85;margin-top:8px">🎁 ${esc(c.benefits)}</div>` : ""}
        ${c.lounge ? `<div class="small" style="opacity:.85">🛋 ${esc(c.lounge)}${c.loungeCriteria ? " — " + esc(c.loungeCriteria) : ""}</div>` : ""}
        <div class="small" style="opacity:.7;margin-top:4px">${esc(c.owner || "")}</div>
      </div></div>`;
  });
  return pageHead("Cards", `${activeN} active card(s) · annual fees ${fmtMoney(feesTotal)} · details stay in your local data file`,
    `<button class="btn" onclick="addCard()">+ Add Card</button>`) + `
  <div class="page-note">ⓘ&nbsp;<div>Card numbers, CVV and PIN are <b>masked by default</b> — click <b>👁</b> on a card to reveal. Everything stays in your local data file. Filter by bank, owner, type or status below.</div></div>
  <div class="filter-bar">
    <select onchange="cardFilter.bank=this.value;render()">
      <option value="">All banks</option>${banks.map(b => `<option value="${esc(b)}"${cardFilter.bank === b ? " selected" : ""}>${esc(b)}</option>`).join("")}
      ${hasNoBank ? `<option value="__none__"${cardFilter.bank === "__none__" ? " selected" : ""}>${NO_BANK}</option>` : ""}</select>
    <select onchange="cardFilter.owner=this.value;render()">
      <option value="">All owners</option>${owners.map(o => `<option${cardFilter.owner === o ? " selected" : ""}>${esc(o)}</option>`).join("")}</select>
    <select onchange="cardFilter.type=this.value;render()">
      <option value="">All types</option>${types.map(t => `<option${cardFilter.type === t ? " selected" : ""}>${esc(t)}</option>`).join("")}</select>
    <select onchange="cardFilter.status=this.value;render()">
      <option value="active"${cardFilter.status === "active" ? " selected" : ""}>Active</option>
      <option value="closed"${cardFilter.status === "closed" ? " selected" : ""}>Closed</option>
      <option value=""${cardFilter.status === "" ? " selected" : ""}>All</option></select>
    <input id="cardSearch" placeholder="Search…" value="${esc(cardFilter.q)}" oninput="setCardSearch(this.value,this.selectionStart)" style="max-width:180px">
  </div>
  <div class="grid card-grid">${cardsPaged.html || '<div class="empty">No cards match the filter.</div>'}</div>${cardsPaged.footer}`;
};
function toggleReveal(id) { revealed[id] = !revealed[id]; render(); }
async function copyCardNum(i) {
  try { await navigator.clipboard.writeText(String(DB.cards[i].number || "").replace(/\s+/g, "")); toast("Card number copied"); }
  catch (e) { toast("Copy failed — reveal and copy manually", true); }
}
function cardFields(c) {
  c = c || {};
  return [
    { name: "name", label: "Card name (e.g. HDFC Regalia Gold)", value: c.name || "", required: true },
    { type: "row", fields: [
      { name: "bank", label: "Bank (leave empty if not applicable)", type: "combo", listKey: "banks", value: c.bank || "", allowEmpty: true },
      { name: "owner", label: "Owner", type: "select", value: c.owner || "", options: [...new Set(["", ...DB.settings.persons, c.owner || ""])] }]},
    { type: "row", fields: [
      { name: "type", label: "Type", type: "combo", listKey: "cardTypes", value: c.type || "Credit" },
      { name: "variant", label: "Network", type: "combo", listKey: "networks", value: c.variant || "", allowEmpty: true }]},
    { name: "number", label: "Card number", value: c.number || "" },
    { type: "row", fields: [
      { name: "expiry", label: "Expiry", type: "month", value: (c.expiry || "").slice(0, 7) },
      { name: "cvv", label: "CVV", value: c.cvv || "" }]},
    { type: "row", fields: [
      { name: "pin", label: "PIN (optional)", value: c.pin || "" },
      { name: "fees", label: "Annual fee", type: "number", step: "any", value: c.fees ?? 0 }]},
    { name: "benefits", label: "Benefits / offers (e.g. BookMyShow 25% off…)", value: c.benefits || "" },
    { type: "row", fields: [
      { name: "lounge", label: "Lounge access", value: c.lounge || "" },
      { name: "loungeCriteria", label: "Lounge criteria", value: c.loungeCriteria || "" }]},
  ];
}
function addCard() {
  formModal("Add card", cardFields(), v => {
    DB.cards.push({ id: uid(), ...cardVals(v), status: "" });
    closeModal(); save(); render();
  }, { note: "Card details are saved only to your local data file — never inside the app code." });
}
function editCard(i) {
  formModal("Edit card", cardFields(DB.cards[i]), v => {
    Object.assign(DB.cards[i], cardVals(v)); closeModal(); save(); render();
  });
}
function cardVals(v) {
  return { name: v.name, bank: v.bank, owner: v.owner, type: v.type, variant: v.variant,
    number: v.number, expiry: v.expiry ? v.expiry + "-01" : "", cvv: v.cvv, pin: v.pin,
    fees: num(v.fees), benefits: v.benefits, lounge: v.lounge, loungeCriteria: v.loungeCriteria };
}
function toggleCardStatus(i) {
  DB.cards[i].status = DB.cards[i].status === "closed" ? "" : "closed";
  save(); render();
}
function delCard(i) {
  confirmModal(`Delete card "${DB.cards[i].name}" permanently? (Deactivating keeps it for records.)`,
    () => { DB.cards.splice(i, 1); save(); render(); });
}

/* ================= DOCUMENTS ================= */
let serverFiles = [];
PAGES.documents = () => {
  return pageHead("Documents & Links", "Store financial files (statements, policies, agreements) or links to them",
    `<button class="btn" onclick="addDocument()">+ Add Link / Note</button>`) + `
  <div class="panel">
    <div class="drop-zone" id="dropZone">📁 Click or drop files here to upload<br>
      <span class="small">Saved into your data folder (files/) — travels with your data</span></div>
    <input type="file" id="fileInput" multiple style="display:none">
    <div id="docList"></div>
  </div>`;
};
window.after_documents = async () => {
  const dz = el("#dropZone"), fi = el("#fileInput");
  if (dz) {
    dz.onclick = () => fi.click();
    dz.ondragover = e => { e.preventDefault(); dz.classList.add("drag"); };
    dz.ondragleave = () => dz.classList.remove("drag");
    dz.ondrop = e => { e.preventDefault(); dz.classList.remove("drag"); uploadFiles(e.dataTransfer.files); };
    fi.onchange = () => uploadFiles(fi.files);
  }
  await refreshDocList();
};
async function refreshDocList() {
  try { serverFiles = await (await fetch("/api/files")).json(); } catch (e) { serverFiles = []; }
  const box = el("#docList");
  if (!box) return;
  const filesPaged = pagedRows("docs:files", serverFiles, f => {
    const meta = DB.documents.find(d => d.type === "file" && d.ref === f.name);
    return `<div class="doc-row"><div class="doc-ico">📄</div>
      <div class="doc-main"><a href="/files/${encodeURIComponent(f.name)}" target="_blank">${esc(f.name)}</a>
      <div class="doc-sub">${(f.size / 1024).toFixed(1)} KB · ${fmtDate(f.modified)}${meta && meta.linkedId ? " · " + esc(docLinkedLabel(meta)) : ""}</div></div>
      <button class="icon-btn danger" title="Delete file" onclick="deleteServerFile(${jsArg(f.name)})">✕</button></div>`;
  });
  const linksPaged = pagedRows("docs:links", DB.documents.filter(d => d.type === "link"), d => `
    <div class="doc-row"><div class="doc-ico">🔗</div>
      <div class="doc-main"><a href="${safeHref(d.ref)}" target="_blank" rel="noopener">${esc(d.title || d.ref)}</a>
      <div class="doc-sub">${esc(d.ref)}${d.linkedId ? " · " + esc(docLinkedLabel(d)) : ""}${d.notes ? " · " + esc(d.notes) : ""}</div></div>
      <button class="icon-btn danger" onclick="delDocument(${jsArg(d.id)})">✕</button></div>`);
  const combined = filesPaged.html + filesPaged.footer + linksPaged.html + linksPaged.footer;
  box.innerHTML = combined || '<div class="empty">No documents yet.</div>';
}
function docLinkedLabel(d) {
  if (d.linkedType === "loan") { const L = DB.loans.find(x => x.id === d.linkedId); return L ? "Loan: " + L.name : ""; }
  return "";
}
async function uploadFiles(files) {
  for (const f of files) {
    try {
      const r = await fetch("/api/upload?name=" + encodeURIComponent(f.name), { method: "POST", body: f });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || "upload failed");
      DB.documents.push({ id: uid(), type: "file", title: j.name, ref: j.name, addedOn: new Date().toISOString() });
      toast("Uploaded " + j.name);
    } catch (e) { toast("Upload failed: " + e.message, true); }
  }
  save();
  await refreshDocList();
}
async function deleteServerFile(name) {
  confirmModal(`Delete file "${name}" from your data folder?`, async () => {
    try {
      const r = await fetch("/api/files/" + encodeURIComponent(name), { method: "DELETE" });
      if (!r.ok) {
        let err = r.status;
        try { const j = await r.json(); if (j && j.error) err = j.error; } catch (_) {}
        throw new Error(err);
      }
      DB.documents = DB.documents.filter(d => !(d.type === "file" && d.ref === name));
      save(); await refreshDocList(); render();
    } catch (e) {
      toast("Delete failed: " + e.message, true);
    }
  });
}
function addDocument(preset) {
  preset = preset || {};
  const loanOpts = [["", "— none —"], ...DB.loans.map(L => [L.id, "Loan: " + L.name])];
  formModal("Add link", [
    { name: "title", label: "Title", required: true },
    { name: "ref", label: "URL or path (https://… or a note about where it is)", required: true },
    { name: "linkedId", label: "Attach to", type: "select", value: preset.linkedId || "", options: loanOpts },
    { name: "notes", label: "Notes (optional)" },
  ], v => {
    DB.documents.push({ id: uid(), type: "link", title: v.title, ref: v.ref,
      linkedType: v.linkedId ? "loan" : "", linkedId: v.linkedId, notes: v.notes, addedOn: new Date().toISOString() });
    closeModal(); save(); render();
    if (currentPage === "documents") refreshDocList();
  });
}
function delDocument(id) {
  DB.documents = DB.documents.filter(d => d.id !== id);
  save(); refreshDocList(); render();
}

/* ================= SETTINGS ================= */
PAGES.settings = () => {
  return pageHead("Settings", "App preferences, people, and your data") + `
  <div class="grid two-col">
    <div class="panel"><h2>General</h2>
      <label class="fld"><span>App name</span><input value="${esc(DB.settings.appName)}" onchange="DB.settings.appName=this.value;save();el('#brandName').textContent=this.value"></label>
      <div class="fld-row">
        <label class="fld"><span>Currency code</span><input value="${esc(DB.settings.currency)}" onchange="DB.settings.currency=this.value.toUpperCase();save();render()"></label>
        <label class="fld"><span>Locale</span><input value="${esc(DB.settings.locale)}" onchange="DB.settings.locale=this.value;save();render()"></label>
      </div>
      <p class="muted small">Examples: INR / en-IN, USD / en-US, EUR / de-DE. Formatting updates everywhere instantly.</p>
    </div>
    <div class="panel"><h2>Family Members ${info("Date of birth powers age-based maturity (e.g. PPF/NPS maturing at 60). Optional.")}</h2>
      ${DB.settings.persons.length ? `<div class="table-wrap mb"><table>
        <thead><tr><th>Name</th><th>Date of birth</th><th class="num">Age</th><th style="width:40px"></th></tr></thead>
        <tbody>${DB.settings.persons.map((p, i) => {
          const dob = personDob(p);
          const age = personAge(dob);
          return `<tr><td><b>${esc(p)}</b></td>
            <td>${dobPickerHTML(i)}</td>
            <td class="num muted">${age != null ? age + " yrs" : "—"}</td>
            <td><button class="icon-btn danger" onclick="delPerson(${i})">✕</button></td></tr>`;
        }).join("")}</tbody></table></div>` : '<div class="mb"><span class="muted">None yet</span></div>'}
      <button class="btn secondary small" onclick="addPerson()">+ Add person</button>
      <p class="muted small mt">People appear as owners for portfolio, cards and investments. Add a date of birth to enable age-based maturities.</p>
    </div>
    <div class="panel"><h2>Backup & Restore <button class="btn small" onclick="backupNow()">🗄 Backup now</button></h2>
      <p class="muted small mb">All data lives in <b>finances.json</b> inside your data folder (plus uploaded files in its files/ subfolder).
      <b>Automatic:</b> the first time you save anything each day, a snapshot is stored in backups/ (last 14 daily backups kept).
      <b>Manual:</b> click "Backup now" anytime — manual backups are never auto-deleted. Restore replaces current data (a safety backup is taken first).</p>
      <div id="bakList" class="mb"><div class="empty">Loading backups…</div></div>
      <button class="btn secondary" onclick="exportData()">⬇ Export data (JSON)</button>
      <button class="btn ghost" onclick="el('#importFile').click()">⬆ Import data (replace)</button>
      <input type="file" id="importFile" accept=".json" style="display:none" onchange="importData(this.files[0])">
    </div>
    <div class="panel"><h2>Danger Zone</h2>
      <p class="muted small mb">Wipes every record from the data file (a dated backup is kept in your data folder's backups/).</p>
      <button class="btn danger" onclick="wipeData()">Erase all data</button>
    </div>
  </div>`;
};
window.after_settings = () => { refreshBackupList(); };
async function refreshBackupList() {
  const box = el("#bakList");
  if (!box) return;
  try {
    const items = await (await fetch("/api/backups")).json();
    const paged = pagedRows("backups", items, b => {
      const kind = b.name.includes("-manual-") ? "manual" : b.name.includes("-prerestore-") ? "pre-restore safety" : "auto (daily)";
      return `<div class="doc-row"><div class="doc-ico">🗄</div>
        <div class="doc-main"><a href="/backups/${encodeURIComponent(b.name)}" target="_blank">${esc(b.name)}</a>
        <div class="doc-sub">${(b.size / 1024).toFixed(1)} KB · ${fmtDateTime(b.modified)} · ${kind}</div></div>
        <button class="btn small secondary" onclick="restoreBackup(${jsArg(b.name)})">Restore</button>
        <button class="icon-btn danger" title="Delete backup" onclick="deleteBackup(${jsArg(b.name)})">✕</button></div>`;
    });
    box.innerHTML = items.length ? (paged.html + paged.footer) : '<div class="empty">No backups yet — one is created on your first save each day, or click "Backup now".</div>';
  } catch (e) { box.innerHTML = '<div class="empty">Could not load backups: ' + esc(e.message) + "</div>"; }
}
async function backupNow() {
  try {
    const r = await fetch("/api/backup", { method: "POST" });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || r.status);
    toast("Backup created: " + j.name);
    refreshBackupList();
  } catch (e) { toast("Backup failed: " + e.message, true); }
}
function restoreBackup(name) {
  confirmModal(`Restore "${name}"? Your current data will be replaced (a safety backup is taken first).`, async () => {
    try {
      clearTimeout(saveTimer);   // a pending edit belongs to the data being replaced
      await saveChain;
      const r = await fetch("/api/restore?name=" + encodeURIComponent(name), { method: "POST" });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || r.status);
      await loadDB(); setSaveStatus("saved"); render(); toast("Restored from " + name);
    } catch (e) {
      if (editCount > savedCount) save(true);   // nothing was replaced, so the pending edit is still wanted
      toast("Restore failed: " + e.message, true);
    }
  }, "Restore");
}
function deleteBackup(name) {
  confirmModal(`Delete backup "${name}"?`, async () => {
    try {
      const r = await fetch("/api/backups/" + encodeURIComponent(name), { method: "DELETE" });
      if (!r.ok) throw new Error((await r.json()).error || r.status);
      refreshBackupList();
    } catch (e) { toast("Delete failed: " + e.message, true); }
  });
}
function addPerson() {
  formModal("Add family member", [{ name: "name", label: "Name", required: true }], v => {
    if (!DB.settings.persons.includes(v.name)) DB.settings.persons.push(v.name);
    closeModal(); save(); render();
  }, { note: "Set their date of birth from the Day / Month / Year dropdowns in the members table." });
}
function updPersonDob(name, dob) {
  DB.settings.personMeta = DB.settings.personMeta || {};
  DB.settings.personMeta[name] = Object.assign(DB.settings.personMeta[name] || {}, { dob: dob || undefined });
  save(); render();
}
function delPerson(i) {
  const name = DB.settings.persons[i];
  /* Removing a name that records still carry would leave them pointing at nobody. */
  const used = personRecordCount(name);
  if (used) return toast(`${name} is still named on ${used} record(s). Rename them, or reassign or delete those records first.`, true);
  DB.settings.persons.splice(i, 1);
  if (DB.settings.personMeta) delete DB.settings.personMeta[name];
  const fire = DB.settings.fire;
  if (fire && fire.excludeOwners) fire.excludeOwners = fire.excludeOwners.filter(other => other !== name);
  save(); render();
}
function exportData() {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([JSON.stringify(DB, null, 2)], { type: "application/json" }));
  a.download = "finances-export-" + todayStamp() + ".json";
  a.click();
  toast("Exported");
}
function importData(file) {
  if (!file) return;
  const rd = new FileReader();
  rd.onload = () => {
    try {
      const d = JSON.parse(rd.result);
      if (!d || typeof d !== "object" || !("settings" in d || "loans" in d || "expenses" in d))
        throw new Error("Doesn't look like a Family Finance export");
      DB = d; migrate(); save(true); render(); toast("Data imported");
    } catch (e) { toast("Import failed: " + e.message, true); }
  };
  rd.readAsText(file);
}
function wipeData() {
  confirmModal("Erase ALL data? A dated backup will remain in your data folder's backups/.", () => {
    const name = DB.settings.appName;
    DB = { schemaVersion: 1, settings: { appName: name, currency: "INR", locale: "en-IN", persons: [], locations: [] },
      income: { persons: [] }, expenses: [], monthlyInvestments: [], portfolio: [], gold: [], loans: [], goals: [], cards: [], documents: [], snapshots: [], fireHistory: [] };
    migrate(); save(true); render();
  });
}

/* ================= hide values toggle ================= */
function toggleHideValues() {
  hideValues = !hideValues;
  localStorage.setItem("ffa_hideValues", hideValues ? "1" : "0");
  syncHideValuesBtn();
  render();
}
function syncHideValuesBtn() {
  const btn = el("#toggleValues");
  if (!btn) return;
  btn.querySelector(".hv-label").textContent = hideValues ? "Show values" : "Hide values";
  btn.title = hideValues ? "Values hidden — click to reveal" : "Click to hide all values";
  btn.classList.toggle("hv-hidden", hideValues);
}
// keep hide-values in sync when the embedded /invest page (or another tab)
// toggles it — the key is shared, so mirror the change here live.
window.addEventListener("storage", e => {
  if (e.key !== "ffa_hideValues" && e.key !== null) return;
  const now = localStorage.getItem("ffa_hideValues") === "1";
  if (now === hideValues) return;
  hideValues = now;
  syncHideValuesBtn();
  render();
});

/* ================= init ================= */
els("#nav button").forEach(b => b.onclick = () =>
  b.dataset.href ? (window.location.href = b.dataset.href) : navigate(b.dataset.page));
loadDB().then(() => {
  loadFoldSnapshot();
  loadLiveOverview();
  el("#brandName").textContent = DB.settings.appName || "Family Finance";
  if (DB.settings.lastUpdated) el("#lastUpdated").textContent = "Updated " + fmtDateTime(DB.settings.lastUpdated);
  syncHideValuesBtn();
  const wanted = new URLSearchParams(location.search).get("page");
  if (wanted && Object.prototype.hasOwnProperty.call(PAGES, wanted)) navigate(wanted); else render();
  saveIfFireHistoryMoved();
}).catch(e => {
  el("#main").innerHTML = `<div class="panel"><div class="empty">Could not load data: ${esc(e.message)}<br>Is the server running via <code>python server.py</code>?</div></div>`;
});
