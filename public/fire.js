(function(){
  "use strict";
  const embedded=document.documentElement.dataset.embed==="1";
  let db=null,settings=FireModel.normalizeFireSettings(),hideValues=localStorage.getItem("ffa_hideValues")==="1",view=null,planner=null,saveTimer=null,redrawTimer=null;
  const el=id=>document.getElementById(id);
  const esc=value=>String(value??"").replace(/[&<>"']/g,ch=>({"&":"&amp;","<":"&lt;",">":"&gt;","\"":"&quot;","'":"&#39;"}[ch]));
  const fmtMoney=value=>hideValues?"••••":new Intl.NumberFormat((db&&db.settings&&db.settings.locale)||"en-IN",{style:"currency",currency:(db&&db.settings&&db.settings.currency)||"INR",maximumFractionDigits:0}).format(Number(value)||0);
  function route(page){if(embedded)parent.postMessage({type:"fire-navigate",page},location.origin);else location.href="/?page="+encodeURIComponent(page);}
  function say(text){el("status").textContent=text;el("status").hidden=!text;}

  function download(name,data){
    const link=document.createElement("a");
    link.href=URL.createObjectURL(new Blob([JSON.stringify(data,null,1)],{type:"application/json"}));
    link.download=name;document.body.append(link);link.click();link.remove();
    setTimeout(()=>URL.revokeObjectURL(link.href),1000);
  }
  function importPlan(text){
    let plan={};
    try{plan=FireModel.cleanPlan(JSON.parse(text));}catch(error){plan={};}
    if(!Object.keys(plan).length){say("That file has no plan assumptions, so nothing changed.");return;}
    settings={...settings,plan,edits:{}};say("Plan assumptions imported.");scheduleSave();render();
  }
  function monthly(fire){
    const entry=FireModel.fireHistoryEntry(fire);
    const rows=(db.fireHistory||[]).filter(row=>!entry||row.month<entry.month).concat(entry?[entry]:[]);
    return{title:"Month by month",
      note:entry?FireModel.movementText(FireModel.compareFireHistory(db.fireHistory,entry)):"",
      rows:rows.map(row=>({month:row.month,retireDate:row.fiMonth,corpusToday:row.target,assets:row.netAssets})),
      actions:[
        {label:"Import plan assumptions",accept:"application/json,.json",onFile:importPlan},
        {label:"Export history",onClick:()=>download("fire-history.json",{type:"family-finance-fire-history",rows})},
      ]};
  }
  /* Sliders answer at once; the heavier plan below catches up when they rest. */
  function edit(patch){
    settings={...settings,edits:FireModel.cleanPlan({...settings.edits,...patch})};scheduleSave();
    clearTimeout(redrawTimer);redrawTimer=setTimeout(render,400);
  }
  function countOwner(name,counted){
    const left=new Set(settings.excludeOwners);
    if(counted)left.delete(name);else left.add(name);
    settings={...settings,excludeOwners:[...left]};scheduleSave();render();
  }
  function resetSliders(keys){
    const edits={...settings.edits};
    for(const key of keys)delete edits[key];
    settings={...settings,edits};scheduleSave();render();
  }
  function plannerState(fire){
    return{inputs:{...fire.effective},owners:fire.owners,hidden:hideValues,investingNow:Math.round(fire.mapping.cashInvestment)};
  }
  function renderPlanner(fire){
    el("planner-root").hidden=!fire.ready;
    if(!fire.ready)return;
    if(planner)planner.update(plannerState(fire));
    else planner=FirePlanner.mount(el("planner-root"),{...plannerState(fire),onEdit:edit,onOwner:countOwner,onReset:resetSliders});
  }
  function renderPlan(fire){
    el("plan-root").hidden=!fire.ready;
    if(!fire.ready)return;
    const next={inputs:fire.inputs,overrides:settings.edits,live:[...FireModel.LIVE_KEYS],badge:"Live from your records",hidden:hideValues,monthly:monthly(fire)};
    if(view){view.update(next);return;}
    view=FirePlanUI.mount(el("plan-root"),{...next,model:FirePlanModel,onChange:edits=>{
      settings={...settings,edits:FireModel.cleanPlan(edits)};scheduleSave();
      const fire=FireModel.computeFirePlan(db,settings);
      view.update({monthly:monthly(fire)});renderPlanner(fire);
    }});
  }
  function render(){
    if(!db)return;
    const fire=FireModel.computeFirePlan(db,settings);
    el("missing").hidden=!fire.missing.length;
    el("missing").innerHTML=fire.missing.length?`<h2>${fire.ready?"Some optional records are missing":"Add the required records"}</h2><p>${esc(fire.ready?"The plan runs, but these would make it more accurate.":"No projection is shown until income and recurring expenses exist.")}</p><div class="notice-links">${fire.missing.map(item=>`<button type="button" data-route="${esc(item.route)}">Add ${esc(item.label)}</button>`).join("")}</div>`:"";
    el("missing").querySelectorAll("[data-route]").forEach(button=>button.onclick=()=>route(button.dataset.route));
    renderPlanner(fire);
    renderPlan(fire);
    el("toggles").innerHTML=fire.toggles.map(t=>`<label class="toggle"><input type="checkbox" data-toggle="${esc(t.key)}" ${t.value?"checked":""}><span>${esc(t.label)}</span></label>`).join("");
    el("toggles").querySelectorAll("[data-toggle]").forEach(input=>input.onchange=()=>{settings[input.dataset.toggle]=input.checked;scheduleSave();render();});
    el("loansCard").hidden=!fire.loans.length;
    el("loans").innerHTML=fire.loans.map(loan=>`<div class="data-row"><b>${esc(loan.name)}</b><span>Balance ${esc(fmtMoney(loan.balance))}</span><span>Rate ${esc(hideValues?"••••":(loan.rate*100).toFixed(2))}%</span><span>EMI ${esc(fmtMoney(loan.emi))}</span><span class="source">live</span></div>`).join("");
    el("goalsCard").hidden=!fire.goalItems.length;
    el("goals").innerHTML=fire.goalItems.map(goal=>`<div class="data-row"><b>${esc(goal.name)}</b><span>${esc(goal.treatment)}</span><span>${esc(fmtMoney(goal.amount))}</span><span class="source">app</span></div>`).join("");
    el("hideToggle").textContent=hideValues?"Show values":"Hide values";
  }
  function scheduleSave(){clearTimeout(saveTimer);saveTimer=setTimeout(saveSettings,350);}
  async function saveSettings(){
    const next=FireModel.normalizeFireSettings(settings);
    if(embedded){parent.postMessage({type:"fire-save-settings",settings:next},location.origin);return;}
    try{const get=await fetch("/api/data");if(!get.ok)throw new Error("Could not load current data");const current=await get.json();current.settings=current.settings||{};current.settings.fire=next;const put=await fetch("/api/data",{method:"PUT",headers:{"Content-Type":"application/json","If-Match":get.headers.get("ETag")},body:JSON.stringify(current)});if(!put.ok)throw new Error((await put.json()).error||"Save failed");db.settings=current.settings;}catch(error){say("Could not save: "+error.message);}
  }
  async function start(){if(embedded){parent.postMessage({type:"fire-ready"},location.origin);return;}const response=await fetch("/api/data");if(!response.ok)throw new Error("Could not load app data");db=await response.json();settings=FireModel.normalizeFireSettings(db.settings&&db.settings.fire);render();}
  window.addEventListener("message",event=>{if(event.origin!==location.origin||!event.data)return;if(event.data.type==="fire-data"){db=event.data.db;hideValues=Boolean(event.data.hideValues);settings=FireModel.normalizeFireSettings(db.settings&&db.settings.fire);render();}if(event.data.type==="fire-saved")settings=FireModel.normalizeFireSettings(event.data.settings);});
  window.addEventListener("storage",event=>{if(event.key==="ffa_hideValues"){hideValues=event.newValue==="1";render();}});
  el("themeToggle").onclick=()=>FFATheme.toggle();
  el("hideToggle").onclick=()=>{hideValues=!hideValues;localStorage.setItem("ffa_hideValues",hideValues?"1":"0");render();};
  start().catch(error=>say(error.message));
})();
