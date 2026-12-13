(function(){
  "use strict";
  const el=id=>document.getElementById(id);
  let state=null,busy=false,notice="";
  async function call(path,body){
    const response=await fetch(path,body===undefined?undefined:{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
    const data=await response.json();
    if(!response.ok)throw new Error(data.error||"Request failed");
    return data;
  }
  function describe(){
    if(!state.connected)return "Not connected. Connect opens Fold’s own sign-in page, where you enter your phone number and the code Fold texts you.";
    if(!state.lastSync)return "Connected. Nothing synced yet.";
    const skipped=Object.keys(state.skipped).length;
    return "Last synced "+new Date(state.lastSync*1000).toLocaleString()+": "+state.syncedTools.length+" data sets"+(skipped?", "+skipped+" not available":"")+".";
  }
  function paint(){
    el("fold").hidden=!state;
    if(!state)return;
    el("foldEnabled").checked=state.enabled;
    el("foldEnabled").disabled=busy;
    el("foldActions").hidden=!state.enabled;
    el("foldImport").hidden=!state.enabled;
    if(!state.enabled){el("foldState").textContent=notice||"Fold is off. The app works fully without it.";el("foldState").className=notice?"negative":"";return;}
    const problem=notice||state.lastError||"";
    el("foldState").textContent=busy?"Working…":problem||describe();
    el("foldState").className=!busy&&problem?"negative":"";
    el("foldConnect").hidden=state.connected&&!state.lastError;
    el("foldConnect").textContent=state.connected?"Connect again":"Connect Fold";
    el("foldSync").hidden=!state.connected;
    el("foldDaily").parentElement.hidden=!state.connected;
    el("foldDaily").checked=state.daily;
    el("foldShape").hidden=!state.lastSync;
    el("foldShape").title="Field names and types only, no amounts. Look through the file before sharing it.";
    el("foldDisconnect").hidden=!state.connected&&!state.lastSync;
    ["foldConnect","foldSync","foldDaily","foldDisconnect"].forEach(id=>{el(id).disabled=busy;});
  }
  async function refresh(){state=await call("/api/fold/status");paint();}
  async function act(work){
    busy=true;notice="";paint();
    try{await work();}catch(error){notice=error.message;}
    busy=false;
    try{await refresh();}catch(error){paint();}
  }
  el("foldEnabled").onchange=()=>{const enabled=el("foldEnabled").checked;act(()=>call("/api/fold/enabled",{enabled}));};
  el("foldImportRun").onclick=async()=>{
    try{
      const done=await call("/api/fold/import",{});
      el("foldImportState").textContent=`Added ${done.added.length}, updated ${done.updated.length}, unchanged ${done.unchanged.length}, skipped ${done.skipped.length}. Reload the page to refresh the plan.`;
    }catch(error){el("foldImportState").textContent=error.message;}
  };
  el("foldConnect").onclick=()=>act(async()=>{
    const {url}=await call("/api/fold/connect",{});
    (window.top||window).location.assign(url);
  });
  el("foldSync").onclick=()=>act(()=>call("/api/fold/sync",{}));
  el("foldDaily").onchange=()=>{const enabled=el("foldDaily").checked;act(()=>call("/api/fold/daily",{enabled}));};
  el("foldDisconnect").onclick=()=>{if(confirm("Disconnect Fold and delete the synced data kept on this computer? Your own records are not changed."))act(()=>call("/api/fold/disconnect",{}));};
  el("foldShape").onclick=()=>act(async()=>{
    const data=await call("/api/fold/shape");
    const link=document.createElement("a");
    link.href=URL.createObjectURL(new Blob([JSON.stringify(data,null,1)],{type:"application/json"}));
    link.download="fold-field-names.json";document.body.append(link);link.click();link.remove();
    setTimeout(()=>URL.revokeObjectURL(link.href),1000);
  });
  if(new URLSearchParams(location.search).get("fold")==="failed")notice="Fold sign-in did not finish. Try again.";
  refresh().catch(()=>{});
})();
