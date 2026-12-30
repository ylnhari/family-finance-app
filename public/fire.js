(function(){
  "use strict";
  const embedded=document.documentElement.dataset.embed==="1";
  let db=null,settings=FireModel.normalizeFireSettings(),hideValues=localStorage.getItem("ffa_hideValues")==="1",planner=null,saveTimer=null,redrawTimer=null;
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
    settings={...settings,plan,edits:{},retireSplit:{}};say("Plan assumptions imported.");scheduleSave();render();
  }
  /* Import, export and month-by-month history sit under "Adjust assumptions". */
  function renderExtra(box,fire){
    const node=(tag,parent,text)=>{const item=document.createElement(tag);if(text!==undefined)item.textContent=text;parent.append(item);return item;};
    box.replaceChildren();
    node("h3",box,"What counts");
    fire.toggles.forEach(t=>{const label=node("label",box);label.className="toggle";const input=node("input",label);input.type="checkbox";input.checked=t.value;node("span",label,t.label);input.onchange=()=>{settings[t.key]=input.checked;scheduleSave();render();};});
    const entry=FireModel.fireHistoryEntry(fire);
    const rows=(db.fireHistory||[]).filter(row=>!entry||row.month<entry.month).concat(entry?[entry]:[]);
    node("h3",box,"Month by month");
    node("p",box,entry?FireModel.movementText(FireModel.compareFireHistory(db.fireHistory,entry)):"").className="fx-hint";
    const scroll=node("div",box);scroll.className="fx-scroll";const table=node("table",scroll);const head=node("tr",node("thead",table));
    ["Month","Retire","Corpus","Net assets"].forEach(text=>node("th",head,text));
    const body=node("tbody",table);
    rows.slice(-12).forEach(row=>{const tr=node("tr",body);[row.month,row.fiMonth||"—",fmtMoney(row.target),fmtMoney(row.netAssets)].forEach(text=>node("td",tr,text));});
    const file=node("label",box,"Import plan assumptions ");const input=node("input",file);input.type="file";input.accept="application/json,.json";
    input.onchange=async()=>{if(input.files[0])importPlan(await input.files[0].text());};
    const save=node("button",box,"Export history");save.type="button";save.className="fx-chip";
    save.onclick=()=>download("fire-history.json",{type:"family-finance-fire-history",rows});
  }
  /* The planner answers at once; the page's records catch up just after. */
  function refresh(){clearTimeout(redrawTimer);redrawTimer=setTimeout(render,200);}
  function edit(patch){
    settings={...settings,edits:FireModel.cleanPlan({...settings.edits,...patch})};scheduleSave();refresh();
  }
  function setSplit(retireSplit){settings={...settings,retireSplit};scheduleSave();refresh();}
  function countOwner(name,counted){
    const left=new Set(settings.excludeOwners);
    if(counted)left.delete(name);else left.add(name);
    settings={...settings,excludeOwners:[...left]};scheduleSave();render();
  }
  function resetEdits(){settings={...settings,edits:{}};scheduleSave();render();}
  function plannerState(fire){
    const inputs={...fire.effective};
    /* With no chosen age the planner shows the earliest one. */
    if(!("targetAge" in settings.plan)&&!("targetAge" in settings.edits))delete inputs.targetAge;
    const saved={...settings.plan,...settings.edits};
    return{inputs,household:{epf:saved.epf||0,nps:saved.nps||0,collegeCost:saved.collegeCost||0},sources:fire.sources,owners:fire.owners,hidden:hideValues,investingNow:Math.round(fire.mapping.cashInvestment),
      spendGroups:fire.spendGroups,split:settings.retireSplit,notes:settings.potNotes,gold:settings.includeGold?fire.mapping.physicalGold:0,unpricedGoldCount:fire.mapping.unpricedGoldCount||0};
  }
  function renderPlanner(fire){
    el("planner-root").hidden=!fire.ready;
    if(!fire.ready)return;
    if(planner)planner.update(plannerState(fire));
    else planner=FirePlanner.mount(el("planner-root"),{...plannerState(fire),onEdit:edit,onSplit:setSplit,onOwner:countOwner,onReset:resetEdits});
    renderExtra(planner.extra,fire);
  }
  function render(){
    if(!db)return;
    const fire=FireModel.computeFirePlan(db,settings);
    el("missing").hidden=!fire.missing.length;
    el("missing").innerHTML=fire.missing.length?`<h2>${fire.ready?"Some optional records are missing":"Add the required records"}</h2><p>${esc(fire.ready?"The plan runs, but these would make it more accurate.":"No projection is shown until income and recurring expenses exist.")}</p><div class="notice-links">${fire.missing.map(item=>`<button type="button" data-route="${esc(item.route)}">Add ${esc(item.label)}</button>`).join("")}</div>`:"";
    el("missing").querySelectorAll("[data-route]").forEach(button=>button.onclick=()=>route(button.dataset.route));
    renderPlanner(fire);
    el("hideToggle").textContent=hideValues?"Show values":"Hide values";
  }
  /* One write at a time; a failed one is reported to whoever is about to change the file. */
  let saveChain=Promise.resolve(true);
  function scheduleSave(){clearTimeout(saveTimer);saveTimer=setTimeout(saveNow,350);}
  function saveNow(){clearTimeout(saveTimer);saveTimer=null;saveChain=saveChain.then(saveSettings);return saveChain;}
  window.flushFireSettings=()=>saveTimer?saveNow():saveChain;
  async function saveSettings(){
    const next=FireModel.normalizeFireSettings(settings);
    if(embedded){parent.postMessage({type:"fire-save-settings",settings:next},location.origin);return true;}
    try{const get=await fetch("/api/data");if(!get.ok)throw new Error("Could not load current data");const current=await get.json();current.settings=current.settings||{};current.settings.fire=next;current.fireHistory=FireModel.recordFireHistory(current).history;const put=await fetch("/api/data",{method:"PUT",headers:{"Content-Type":"application/json","If-Match":get.headers.get("ETag")},body:JSON.stringify(current)});if(!put.ok)throw new Error((await put.json()).error||"Save failed");db.settings=current.settings;db.fireHistory=current.fireHistory;if(el("status").textContent.startsWith("Could not save"))say("");return true;}catch(error){say("Could not save: "+error.message);return false;}
  }
  async function start(){if(embedded){parent.postMessage({type:"fire-ready"},location.origin);return;}const response=await fetch("/api/data");if(!response.ok)throw new Error("Could not load app data");db=await response.json();settings=FireModel.normalizeFireSettings(db.settings&&db.settings.fire);render();}
  window.addEventListener("message",event=>{if(event.origin!==location.origin||!event.data)return;if(event.data.type==="fire-data"){db=event.data.db;hideValues=Boolean(event.data.hideValues);if(!saveTimer)settings=FireModel.normalizeFireSettings(db.settings&&db.settings.fire);render();}if(event.data.type==="fire-saved"&&!saveTimer)settings=FireModel.normalizeFireSettings(event.data.settings);});
  window.addEventListener("storage",event=>{if(event.key==="ffa_hideValues"){hideValues=event.newValue==="1";render();}});
  el("themeToggle").onclick=()=>FFATheme.toggle();
  el("hideToggle").onclick=()=>{hideValues=!hideValues;localStorage.setItem("ffa_hideValues",hideValues?"1":"0");render();};
  start().catch(error=>say(error.message));
})();
