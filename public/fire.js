(function(){
  "use strict";
  const embedded=document.documentElement.dataset.embed==="1";
  let db=null,settings=FireModel.normalizeFireSettings(),hideValues=localStorage.getItem("ffa_hideValues")==="1",scene=null,saveTimer=null;
  const el=id=>document.getElementById(id);
  const esc=value=>String(value??"").replace(/[&<>"']/g,ch=>({"&":"&amp;","<":"&lt;",">":"&gt;","\"":"&quot;","'":"&#39;"}[ch]));
  const fmtMoney=value=>hideValues?"••••":new Intl.NumberFormat((db&&db.settings&&db.settings.locale)||"en-IN",{style:"currency",currency:(db&&db.settings&&db.settings.currency)||"INR",maximumFractionDigits:0}).format(Number(value)||0);
  const fmtNumber=(value,digits)=>hideValues?"••••":new Intl.NumberFormat((db&&db.settings&&db.settings.locale)||"en-IN",{maximumFractionDigits:digits??1}).format(Number(value)||0);
  function route(page){if(embedded)parent.postMessage({type:"fire-navigate",page},location.origin);else location.href="/?page="+encodeURIComponent(page);}
  function inputDisplay(field){if(hideValues)return"";const scale=field.scale||1;return Number.isFinite(field.value)?String(Math.round(field.value*scale*100)/100):"";}
  function statusText(result){if(!result)return"Waiting for required inputs";return({funded:"Projected path reaches FI","not-reached":"FI is beyond the 60-year horizon","bridge-shortfall":"Target reached, but the access-age bridge is short","cash-deficit":"Monthly cash flow is negative","liquidity-deficit":"Education reserve creates a liquidity shortfall",invalid:"Review invalid inputs"})[result.status]||"Review projection";}
  function renderJourney(fire){
    const show=fire.ready&&!hideValues,result=fire.result;
    el("journey-hero").hidden=!show;
    el("stageHidden").hidden=!(fire.ready&&hideValues);
    if(!show){el("journey-labels").innerHTML="";el("journey-milestones").innerHTML="";return;}
    FireJourney.setMoneyFormat(fmtMoney);
    const marks=FireJourney.milestones(fire.plan,result,fire.current);
    const mark=(m,i,attr)=>`<button type="button" ${attr?`data-scene-label="${i}" `:""}data-journey-progress="${m.progress.toFixed(5)}" aria-label="${esc(m.label)}: ${esc(m.detail)}"><i aria-hidden="true"></i><span>${esc(m.label)}</span><small>${esc(m.when)}</small></button>`;
    el("journey-milestones").innerHTML=marks.map((m,i)=>mark(m,i,false)).join("");
    el("journey-labels").innerHTML=marks.map((m,i)=>mark(m,i,true)).join("")+'<div class="traveller-tag" data-traveller-label><i aria-hidden="true"></i><span>YOU ARE HERE</span></div>';
    el("asof").textContent=fire.plan.asOf;
    el("hero-fire-number").textContent=fmtMoney(fire.current.target);
    el("hero-years").textContent=result.month?fmtNumber(result.years,1):"—";
    el("hero-age").textContent=result.month?`Around age ${Math.round(result.age)}`:"Check the planning inputs";
    el("hero-date").textContent=result.month?FireJourney.dateAt(fire.plan.asOf,result.month):"No funded date yet";
    el("overview-intro").textContent="Built from your income, expenses, investments, loans and goals.";
    el("hero-note").textContent=result.status==="funded"?"A projection, not a promise. It depends on the assumptions below.":statusText(result);
    if(!scene)scene=FireJourney.mount();
    scene.update(fire.plan,result,fire.current);
  }
  function render(){
    if(!db)return;
    const fire=FireModel.computeFirePlan(db,settings),result=fire.result;
    const missing=fire.missing;
    el("missing").hidden=!missing.length;
    el("missing").innerHTML=missing.length?`<h2>${fire.ready?"Some optional inputs are missing":"Complete the required app data"}</h2><p>${esc(fire.ready?"The planner can run, but these records would make it more useful.":"No projection is shown until income and recurring expenses exist or are overridden here.")}</p><div class="notice-links">${missing.map(item=>`<button type="button" data-route="${esc(item.route)}">Add ${esc(item.label)}</button>`).join("")}</div>`:"";
    el("missing").querySelectorAll("[data-route]").forEach(button=>button.onclick=()=>route(button.dataset.route));
    const years=result&&result.status==="funded"?`${fmtNumber(result.years,1)} years`:statusText(result);
    const target=fire.current?fmtMoney(fire.current.target):"—";
    const assets=fire.current?fmtMoney(fire.current.net):"—";
    el("summary").innerHTML=`<article class="metric"><span>Time to financial independence</span><strong>${esc(hideValues&&fire.ready?"••••":years)}</strong><small>${esc(statusText(result))}</small></article><article class="metric"><span>Target corpus today</span><strong>${esc(target)}</strong><small>Current-expense target plus visible reserves</small></article><article class="metric"><span>Net retirement assets</span><strong>${esc(assets)}</strong><small>Included assets less active loan balances</small></article>`;
    renderJourney(fire);
    renderMovement(fire);
    el("toggles").innerHTML=fire.toggles.map(t=>`<label class="toggle"><input type="checkbox" data-toggle="${esc(t.key)}" ${t.value?"checked":""}><span>${esc(t.label)}</span><small class="source ${esc(t.source)}">${esc(t.source)}</small></label>`).join("");
    el("toggles").querySelectorAll("[data-toggle]").forEach(input=>input.onchange=()=>{settings[input.dataset.toggle]=input.checked;scheduleSave();render();});
    const groups={};fire.fields.forEach(field=>(groups[field.group]||(groups[field.group]=[])).push(field));
    el("inputGroups").innerHTML=Object.entries(groups).map(([name,fields])=>`<section class="input-group"><h3>${esc(name)}</h3><div class="input-grid">${fields.map(field=>`<div class="field"><div class="field-top"><label for="fire-${esc(field.key)}">${esc(field.label)}</label><span class="source ${esc(field.source)}">${esc(field.live?"live":field.source)}</span></div><div class="field-control"><input id="fire-${esc(field.key)}" ${field.live?"readonly":`data-field="${esc(field.key)}"`} type="${hideValues?"text":"number"}" ${hideValues?"disabled placeholder=\"Hidden\"":""} step="${esc(field.step||"any")}" value="${esc(inputDisplay(field))}"><span class="field-unit">${esc(field.unit)}</span></div><small class="field-detail">${esc(field.detail)}</small>${field.live&&field.route?`<button class="override-clear" data-route="${esc(field.route)}" type="button">Change in ${esc(field.route)}</button>`:""}${field.source==="override"?`<button class="override-clear" data-clear="${esc(field.key)}" type="button">Use ${esc(field.detail.replace(/^User override; reset to return to /,""))}</button>`:""}</div>`).join("")}</div></section>`).join("");
    el("inputGroups").querySelectorAll("[data-route]").forEach(button=>button.onclick=()=>route(button.dataset.route));
    el("inputGroups").querySelectorAll("[data-field]").forEach(input=>input.onchange=()=>{const meta=FireModel.FIELD_META.find(f=>f.key===input.dataset.field),raw=Number(input.value);if(Number.isFinite(raw)){settings.overrides[input.dataset.field]=raw/(meta.scale||1);scheduleSave();render();}});
    el("inputGroups").querySelectorAll("[data-clear]").forEach(button=>button.onclick=()=>{delete settings.overrides[button.dataset.clear];scheduleSave();render();});
    el("loansCard").hidden=!fire.loanFields.length;
    el("loans").innerHTML=fire.loanFields.map(loan=>`<div class="data-row"><b>${esc(loan.name)}</b><span>Balance ${esc(fmtMoney(loan.values.balance))}</span><span>Rate ${esc(fmtNumber(loan.values.rate*100,2))}%</span><span>EMI ${esc(fmtMoney(loan.values.emi))}</span><span class="source">live</span></div>`).join("");
    el("goalsCard").hidden=!fire.goalItems.length;
    el("goals").innerHTML=fire.goalItems.map(goal=>`<div class="data-row"><b>${esc(goal.name)}</b><span>${esc(goal.treatment)}</span><span>${esc(fmtMoney(goal.amount))}</span><span class="source">app</span></div>`).join("");
    const history=result&&Array.isArray(result.history)?result.history.filter(row=>row.month%12===0).slice(0,20):[];
    el("projection").innerHTML=history.length?`<div class="table-wrap"><table><thead><tr><th>Year</th><th>Age</th><th>Assets</th><th>Debt</th><th>Target</th></tr></thead><tbody>${history.map(row=>`<tr><td>${esc(hideValues?"••••":fmtNumber(row.years,0))}</td><td>${esc(hideValues?"••••":fmtNumber(row.age,1))}</td><td>${esc(fmtMoney(row.assets))}</td><td>${esc(fmtMoney(row.debt))}</td><td>${esc(fmtMoney(row.target))}</td></tr>`).join("")}</tbody></table></div>`:`<div class="empty">${esc(fire.ready?statusText(result):"Add required data to create a projection.")}</div>`;
    el("hideToggle").textContent=hideValues?"Show values":"Hide values";
  }
  function monthName(month){if(!month)return"No date";const[y,m]=month.split("-").map(Number);return new Date(y,m-1,1).toLocaleDateString((db.settings&&db.settings.locale)||"en-IN",{month:"short",year:"numeric"});}
  function renderMovement(fire){
    const entry=FireModel.fireHistoryEntry(fire);
    el("movementCard").hidden=!entry;
    if(!entry)return;
    const comparison=FireModel.compareFireHistory(db.fireHistory,entry);
    const tone={sooner:"good",gained:"good",later:"watch",lost:"watch"}[comparison.state]||"neutral";
    const change=(key,label)=>{const value=comparison.changes[key];return`<span>${esc(label)} <b>${esc(hideValues?"••••":(value>0?"+":value<0?"−":"")+fmtMoney(Math.abs(value)))}</b></span>`;};
    const rows=(db.fireHistory||[]).filter(row=>row.month<entry.month).concat(entry).slice(-12).reverse();
    el("movement").innerHTML=`<p class="movement-headline ${tone}">${esc(hideValues?"Movement hidden while values are hidden.":FireModel.movementText(comparison))}</p>${comparison.changes&&!hideValues?`<div class="movement-changes">${change("liabilities","Loans")}${change("netAssets","Net assets")}${change("invested","Monthly investing")}${change("expenses","Monthly expenses")}${change("cashLeft","Cash left each month")}</div>`:""}${hideValues?"":`<div class="table-wrap"><table><thead><tr><th>Month</th><th>FIRE date</th><th>Target today</th><th>Loans</th><th>Invested / month</th><th>Expenses</th></tr></thead><tbody>${rows.map(row=>`<tr><td>${esc(monthName(row.month))}</td><td>${esc(monthName(row.fiMonth))}</td><td>${esc(fmtMoney(row.target))}</td><td>${esc(fmtMoney(row.liabilities))}</td><td>${esc(fmtMoney(row.invested))}</td><td>${esc(fmtMoney(row.expenses))}</td></tr>`).join("")}</tbody></table></div>`}`;
  }
  function scheduleSave(){clearTimeout(saveTimer);saveTimer=setTimeout(saveSettings,350);}
  async function saveSettings(){
    settings=FireModel.normalizeFireSettings(settings);
    if(embedded){parent.postMessage({type:"fire-save-settings",settings},location.origin);return;}
    try{const get=await fetch("/api/data");if(!get.ok)throw new Error("Could not load current data");const current=await get.json();current.settings=current.settings||{};current.settings.fire=settings;const put=await fetch("/api/data",{method:"PUT",headers:{"Content-Type":"application/json","If-Match":get.headers.get("ETag")},body:JSON.stringify(current)});if(!put.ok)throw new Error((await put.json()).error||"Save failed");}catch(error){el("journeyStatus").textContent="Could not save: "+error.message;}
  }
  function reset(){settings=FireModel.normalizeFireSettings();scheduleSave();render();}
  async function start(){if(embedded){parent.postMessage({type:"fire-ready"},location.origin);return;}const response=await fetch("/api/data");if(!response.ok)throw new Error("Could not load app data");db=await response.json();settings=FireModel.normalizeFireSettings(db.settings&&db.settings.fire);render();}
  window.addEventListener("message",event=>{if(event.origin!==location.origin||!event.data)return;if(event.data.type==="fire-data"){db=event.data.db;hideValues=Boolean(event.data.hideValues);settings=FireModel.normalizeFireSettings(db.settings&&db.settings.fire);render();}if(event.data.type==="fire-saved")settings=FireModel.normalizeFireSettings(event.data.settings);});
  window.addEventListener("storage",event=>{if(event.key==="ffa_hideValues"){hideValues=event.newValue==="1";render();}});
  el("reset").onclick=reset;el("themeToggle").onclick=()=>FFATheme.toggle();el("hideToggle").onclick=()=>{hideValues=!hideValues;localStorage.setItem("ffa_hideValues",hideValues?"1":"0");render();};
  start().catch(error=>{el("missing").hidden=false;el("missing").textContent=error.message;});
})();
