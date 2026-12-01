// MoneyFlow - archivio locale e sincronizzazione Google Sheets
const FALLBACK_CATEGORIES = {
  "SVAGO": ["colazione", "cappuccino", "aperitivo", "cena", "pranzo", "serata"],
  "CASA": ["bollette", "mutuo", "mobili", "accessori", "arredamento"],
  "SOSTENTAMENTO": ["frutt&verdura", "alimentari", "panificio", "macelleria", "pescheria"],
  "REGALI": ["evento", "familiari", "amici"],
  "SPORT": ["palestra", "abbigliamento", "integratori", "accessori", "tennis"],
  "SANITA": ["farmaci", "visite specialistiche", "trattamenti"],
  "TECH": ["cellulare", "accessori"],
  "AUTOTRASPORTI": ["benzina vespa", "benzina punto", "diesel bmw", "manut.bmw", "manut.punto", "manut.vespa", "ricambi", "accessori"]
};

const API_URL = "https://moneyflow-api.juseppej.workers.dev";
const BACKEND_CONFIGURED = !API_URL.includes("INSERIRE-URL-WORKER");
const PASSWORD_STORAGE_KEY = "moneyflow_worker_password";
const DB_NAME = "MoneyFlowDB_V12_DEV"; // Mantiene i dati locali già inseriti durante i test v12.
const DB_VERSION = 3;
const STORE = "movements";
const DELETE_STORE = "deletions";
const RECURRING_STORE = "recurring";

let db;
let categories = FALLBACK_CATEGORIES;
let movementType = "uscita";
let selectedMacro = "";
let selectedCategory = "";
let editingId = null;
let syncInProgress = false;
let editingRecurringId = null;
let recurringMacro = "";
let recurringCategory = "";

const $ = id => document.getElementById(id);
const money = value => new Intl.NumberFormat("it-IT", {style:"currency",currency:"EUR"}).format(value);
const localDate = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}-${String(d.getDate()).padStart(2,"0")}`;
};
const formatDate = value => {
  if(!value) return "";
  const [year,month,day]=value.split("-");
  return `${day}/${month}/${year}`;
};
function updateDateLabel(){
  $("dateLabel").textContent=formatDate($("date").value||localDate());
}
function openDatePicker(){
  const picker=$("datePicker");
  picker.value=$("date").value||localDate();
  try {
    if(typeof picker.showPicker==="function") picker.showPicker();
    else picker.click();
  } catch(error) {
    picker.click();
  }
}
const makeId = () => crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`;

function openDatabase() {
  return new Promise((resolve,reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const database = req.result;
      let store;
      if (!database.objectStoreNames.contains(STORE)) {
        store = database.createObjectStore(STORE,{keyPath:"id"});
        store.createIndex("date","date");
      }
      if (!database.objectStoreNames.contains(DELETE_STORE)) {
        database.createObjectStore(DELETE_STORE,{keyPath:"id"});
      }
      if (!database.objectStoreNames.contains(RECURRING_STORE)) {
        database.createObjectStore(RECURRING_STORE,{keyPath:"id"});
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
function requestResult(req) {
  return new Promise((resolve,reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function allMovements() {
  const rows = await requestResult(db.transaction(STORE,"readonly").objectStore(STORE).getAll());
  return rows.sort((a,b) =>
    String(b.date||"").localeCompare(String(a.date||"")) ||
    (b.createdAt||0)-(a.createdAt||0)
  );
}
async function allDeletions() {
  return requestResult(db.transaction(DELETE_STORE,"readonly").objectStore(DELETE_STORE).getAll());
}
async function putMovement(item) {
  const tx = db.transaction(STORE,"readwrite");
  tx.objectStore(STORE).put(item);
  return new Promise((resolve,reject)=>{tx.oncomplete=resolve;tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(tx.error);});
}
async function removeMovementLocal(item) {
  const tx = db.transaction([STORE,DELETE_STORE],"readwrite");
  tx.objectStore(STORE).delete(item.id);
  // A delete instruction is retained locally until Google confirms it.
  tx.objectStore(DELETE_STORE).put({id:item.id, createdAt:Date.now()});
  return new Promise((resolve,reject)=>{tx.oncomplete=resolve;tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(tx.error);});
}
async function removeTombstone(id) {
  const tx=db.transaction(DELETE_STORE,"readwrite");
  tx.objectStore(DELETE_STORE).delete(id);
  return new Promise((resolve,reject)=>{tx.oncomplete=resolve;tx.onerror=()=>reject(tx.error);});
}

function escapeHtml(value) {
  return String(value??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
}
function populateMacros() {
  $("macroGrid").innerHTML=Object.keys(categories).map(macro=>
    `<button type="button" class="macro-btn${selectedMacro===macro?" active":""}" data-macro="${escapeHtml(macro)}">${escapeHtml(macro)}</button>`
  ).join("");
  $("macroGrid").querySelectorAll(".macro-btn").forEach(button=>button.addEventListener("click",()=>{
    selectedMacro=button.dataset.macro; selectedCategory="";
    populateMacros(); populateCategories();
  }));
}
function populateCategories() {
  const grid=$("categoryGrid");
  const list=selectedMacro?(categories[selectedMacro]||[]):[];
  if(!selectedMacro){grid.innerHTML='<div class="category-placeholder">Seleziona una macroarea</div>';return;}
  if(!list.length){grid.innerHTML='<div class="category-placeholder">Nessuna categoria disponibile</div>';return;}
  grid.innerHTML=list.map(category=>
    `<button type="button" class="category-btn${selectedCategory===category?" active":""}" data-category="${escapeHtml(category)}">${escapeHtml(category)}</button>`
  ).join("");
  grid.querySelectorAll(".category-btn").forEach(button=>button.addEventListener("click",()=>{
    selectedCategory=selectedCategory===button.dataset.category?"":button.dataset.category;
    populateCategories();
  }));
}
function updateSyncStatus(items,deletions=[]) {
  const pending=items.some(x=>x.syncStatus!=="synced")||deletions.length>0;
  const btn=$("syncButton");
  const label=btn.querySelector("span:last-child");
  if(!BACKEND_CONFIGURED){
    btn.disabled=true;btn.classList.add("pending");btn.classList.remove("synced");
    if(label)label.textContent="LOCALE";
    btn.setAttribute("aria-label","Backend di sviluppo non configurato: dati solo su questo dispositivo");
    return;
  }
  btn.disabled=false;if(label)label.textContent="SINCRO";
  btn.classList.toggle("pending",pending);
  btn.classList.toggle("synced",!pending);
  btn.setAttribute("aria-label",pending?"Movimenti in attesa di sincronizzazione":"Tutti i movimenti sincronizzati");
}
function render(items) {
  const month=localDate().slice(0,7);
  const current=items.filter(x=>x.date?.startsWith(month));
  const out=current.filter(x=>x.type==="uscita").reduce((s,x)=>s+Number(x.amount||0),0);
  const inc=current.filter(x=>x.type==="entrata").reduce((s,x)=>s+Number(x.amount||0),0);
  const total=$("monthOut"); total.textContent=money(out);
  total.classList.toggle("good",inc>0&&out<=inc);
  total.classList.toggle("bad",inc>0&&out>inc);
  $("movementCount").textContent=items.length;
  const list=$("movementList");
  if(!items.length){list.innerHTML='<div class="empty-state">Ancora nessun movimento.</div>';}
  else {
    list.innerHTML=items.map(item=>{
      const sign=item.type==="uscita"?"−":"+";
      const title=item.detail||item.category||item.macro||"Movimento";
      const date=item.date?new Date(`${item.date}T12:00:00`).toLocaleDateString("it-IT"):"";
      const subtitle=`${item.macro||""}${item.category?" · "+item.category:""}${date?" · "+date:""}`;
      const pending=item.syncStatus!=="synced";
      return `<article class="movement ${pending?"pending-sync":"synced"}${editingId===item.id?" editing":""}" data-id="${escapeHtml(item.id)}">
        <div class="movement-main">
          <div class="movement-title">${escapeHtml(title)}</div>
          <div class="movement-sub">${escapeHtml(subtitle)}</div>
        </div>
        <div class="movement-amount ${item.type}">${sign} ${money(Number(item.amount||0))}</div>
        <div class="movement-actions">
          <button type="button" class="movement-action delete-movement" aria-label="Elimina movimento" title="Elimina">🗑</button>
          <button type="button" class="movement-action edit-movement" aria-label="Modifica movimento" title="Modifica">✎</button>
        </div>
      </article>`;
    }).join("");
    list.querySelectorAll(".delete-movement").forEach(btn=>btn.addEventListener("click",async()=>{
      const item=items.find(x=>x.id===btn.closest(".movement").dataset.id);
      if(!item)return;
      if(!confirm("Vuoi eliminare questo movimento?"))return;
      try{
        await removeMovementLocal(item);
        if(editingId===item.id)resetForm();
        await refresh();
        showMessage("Movimento eliminato. La cancellazione sarà sincronizzata con Google.");
        if(navigator.onLine&&BACKEND_CONFIGURED)syncAll();
      }catch(e){console.error(e);showMessage("Non è stato possibile eliminare il movimento.",true);}
    }));
    list.querySelectorAll(".edit-movement").forEach(btn=>btn.addEventListener("click",()=>{
      const item=items.find(x=>x.id===btn.closest(".movement").dataset.id);
      if(item)loadForEdit(item);
    }));
  }
}
async function refresh(){
  const [items,deletions]=await Promise.all([allMovements(),allDeletions()]);
  render(items); updateSyncStatus(items,deletions);
}
function setMovementType(type){
  movementType=type;
  document.querySelectorAll(".type-btn").forEach(button=>{
    const active=button.dataset.type===type;
    button.classList.toggle("active",active);
    button.classList.toggle("out",active&&type==="uscita");
    button.classList.toggle("in",active&&type==="entrata");
  });
}
function showMessage(message,isError=false){
  const el=$("formMessage");el.textContent=message;el.classList.toggle("error",isError);
}
function resetForm(){
  editingId=null; selectedMacro=""; selectedCategory="";
  $("movementForm").reset(); $("date").value=localDate(); updateDateLabel();
  setMovementType("uscita"); populateMacros(); populateCategories();
  const save=$("movementForm").querySelector(".save-btn");
  save.textContent="REGISTRA";save.classList.remove("edit-mode");
  $("cancelEditButton").hidden=true;
  $("formMessage").textContent="";
}
function chooseReplacement(label, options){
  if(!options.length)return null;
  const menu=options.map((value,index)=>`${index+1}. ${value}`).join("\n");
  const answer=window.prompt(`${label}\n\n${menu}\n\nDigita il numero della scelta:`,"1");
  if(answer===null)return null;
  const index=Number(answer.trim())-1;
  return Number.isInteger(index)&&index>=0&&index<options.length?options[index]:null;
}
function loadForEdit(item){
  let macro=item.macro||"";
  let category=item.category||"";
  const macroStillExists=Object.prototype.hasOwnProperty.call(categories,macro);
  if(!macroStillExists){
    const replacement=chooseReplacement(`La macroarea \"${macro}\" non esiste più. Scegli la nuova macroarea:`,Object.keys(categories));
    if(!replacement){showMessage("Modifica annullata: scegli una macroarea valida.",true);return;}
    macro=replacement;
  }
  const validCategories=categories[macro]||[];
  if(category&&(macro!==item.macro||!validCategories.includes(category))){
    const replacement=chooseReplacement(`La categoria \"${category}\" non è disponibile per \"${macro}\". Scegli la nuova categoria:`,validCategories);
    if(!replacement){showMessage("Modifica annullata: scegli una categoria valida.",true);return;}
    category=replacement;
  }else if(!category&&macro!==item.macro&&validCategories.length){
    const replacement=chooseReplacement(`Hai cambiato macroarea in \"${macro}\". Scegli la categoria:`,validCategories);
    if(!replacement){showMessage("Modifica annullata: scegli una categoria valida.",true);return;}
    category=replacement;
  }
  showPage("entry");
  editingId=item.id; movementType=item.type; selectedMacro=macro;
  selectedCategory=category;
  $("amount").value=String(item.amount).replace(".",",");
  $("date").value=item.date||localDate(); updateDateLabel();
  $("detail").value=item.detail||"";$("notes").value=item.notes||"";
  setMovementType(movementType);populateMacros();populateCategories();
  const save=$("movementForm").querySelector(".save-btn");
  save.textContent="SALVA MODIFICHE";save.classList.add("edit-mode");
  $("cancelEditButton").hidden=false;
  window.scrollTo({top:0,behavior:"smooth"});$("amount").focus({preventScroll:true});
  showMessage("Verifica i dati e premi SALVA MODIFICHE per aggiornare il movimento.");
}
async function loadCategoriesFromGoogle(){
  if(!navigator.onLine || !BACKEND_CONFIGURED)return;
  try{
    const result=await requestApi("categories");
    if(result.success&&result.categories&&Object.keys(result.categories).length){
      const cleaned={};
      for(const [macro,values] of Object.entries(result.categories))
        cleaned[macro]=values.map(v=>String(v).trim()).filter(Boolean);
      categories=cleaned;populateMacros();populateCategories();populateRecurringMacros();populateRecurringCategories();
    }
  }catch(error){console.warn("Categorie Google non raggiungibili; uso quelle locali.",error);}
}

// Requests go through the Cloudflare Worker. The access password is entered
// on this device and kept locally; it is never included in the published source.
function getWorkerPassword(){
  let password=localStorage.getItem(PASSWORD_STORAGE_KEY);
  if(!password){
    password=window.prompt("Inserisci la password di accesso a MoneyFlow:");
    if(!password) throw new Error("Password non inserita.");
    localStorage.setItem(PASSWORD_STORAGE_KEY,password);
  }
  return password;
}
async function requestApi(action,payload=null,retry=true){
  if(!BACKEND_CONFIGURED) throw new Error("Backend non configurato: uso solo l’archivio locale.");
  const password=getWorkerPassword();
  let response;
  try{
    response=await fetch(API_URL,{
      method:"POST",
      headers:{"Content-Type":"application/json"},
      body:JSON.stringify({action,payload,password})
    });
  }catch(error){
    throw new Error("Worker non raggiungibile. Verifica la connessione.");
  }
  let result;
  try{result=await response.json();}
  catch(error){throw new Error("Risposta non valida dal server.");}
  if(response.status===401 && retry){
    localStorage.removeItem(PASSWORD_STORAGE_KEY);
    return requestApi(action,payload,false);
  }
  if(!response.ok || !result.success){
    throw new Error(result.message||"Operazione non riuscita.");
  }
  return result;
}
async function syncOne(params){
  return requestApi("sync",params);
}

async function pullFromGoogle(){
  const result = await requestApi("list");
  if(!Array.isArray(result.items)) throw new Error("Il server non ha restituito l'elenco dei movimenti.");

  const [localItems,tombstones] = await Promise.all([allMovements(),allDeletions()]);
  const localById = new Map(localItems.map(item=>[String(item.id),item]));
  const deletedIds = new Set(tombstones.map(item=>String(item.id)));
  const remoteIds = new Set(result.items.map(item=>String(item.id)));

  for(const remote of result.items){
    const id=String(remote.id);
    if(deletedIds.has(id)) continue;
    const local=localById.get(id);
    if(local && local.syncStatus!=="synced") continue;
    await putMovement({
      ...remote,
      ...(local?.recurringId?{recurringId:local.recurringId,recurringDate:local.recurringDate}:{}),
      syncStatus:"synced",syncedAt:Date.now()
    });
  }

  for(const local of localItems){
    if(local.syncStatus==="synced" && !remoteIds.has(String(local.id))){
      const tx=db.transaction(STORE,"readwrite");
      tx.objectStore(STORE).delete(local.id);
      await new Promise((resolve,reject)=>{
        tx.oncomplete=resolve;tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(tx.error);
      });
    }
  }
}

async function syncAll(options={}){
  if(syncInProgress)return;
  if(!navigator.onLine){showMessage("Sei offline: i movimenti restano in attesa sul dispositivo.",true);return;}
  if(!BACKEND_CONFIGURED){showMessage("Backend non raggiungibile o non configurato. I dati restano sul dispositivo e verrà riprovato.",true);return;}
  syncInProgress=true;$("syncButton").disabled=true;
  try{
    const tombstones=await allDeletions();
    for(const tomb of tombstones){
      await syncOne({operation:"delete",id:tomb.id});
      await removeTombstone(tomb.id);
    }
    const items=await allMovements();
    for(const item of items){
      if(item.syncStatus==="synced")continue;
      await syncOne({operation:"upsert",item});
      item.syncStatus="synced";item.syncedAt=Date.now();
      await putMovement(item);
    }
    await pullFromGoogle();
    if(!options.skipRecurring) await syncRecurringRules();
    await refresh();
    showMessage("Sincronizzazione completata con Google Sheets.");
  }catch(error){
    console.error(error);
    showMessage("Sincronizzazione non completata: "+error.message+" I dati restano sul telefono e riproveremo.",true);
    await refresh();
  }finally{
    syncInProgress=false;$("syncButton").disabled=false;
  }
}

// Navigazione tra le tre schermate.
function showPage(name){
  document.querySelectorAll(".page").forEach(page=>{
    const active=page.dataset.page===name;
    page.hidden=!active;page.classList.toggle("active",active);
  });
  document.querySelectorAll(".nav-btn").forEach(button=>button.classList.toggle("active",button.dataset.target===name));
  window.scrollTo(0,0);
}
document.querySelectorAll(".nav-btn").forEach(button=>button.addEventListener("click",()=>showPage(button.dataset.target)));

function recurringRequest(mode, value){
  return new Promise((resolve,reject)=>{
    const tx=db.transaction(RECURRING_STORE,mode);
    const store=tx.objectStore(RECURRING_STORE);
    let req;
    if(mode==="readonly") req=store.getAll();
    else if(value===null) req=store.clear();
    else req=store.put(value);
    tx.oncomplete=()=>resolve(req?req.result:undefined);
    tx.onerror=()=>reject(tx.error);
    tx.onabort=()=>reject(tx.error);
  });
}
async function allRecurring(){
  const rows=await recurringRequest("readonly");
  return rows.sort((a,b)=>(a.nextDate||"").localeCompare(b.nextDate||""));
}

// Le regole ricorrenti sono condivise tramite il foglio Google "Ricorrenti".
// IndexedDB resta la copia locale e conserva le modifiche quando il dispositivo è offline.
async function syncRecurringRules(){
  if(!navigator.onLine || !BACKEND_CONFIGURED) return;
  const local=await allRecurring();
  for(const item of local){
    if(item.syncStatus!=="synced"){
      const payload={...item,active:item.active!==false};
      await requestApi("recurring-save",{item:payload});
      item.active=payload.active;item.syncStatus="synced";item.syncedAt=Date.now();
      await recurringRequest("readwrite",item);
    }
  }
  const result=await requestApi("recurring-list");
  if(!Array.isArray(result.items)) throw new Error("Elenco ricorrenti Google non valido.");
  const current=await allRecurring();
  const byId=new Map(current.map(item=>[String(item.id),item]));
  for(const remote of result.items){
    const id=String(remote.id);const cached=byId.get(id);
    if(cached&&cached.syncStatus!=="synced") continue;
    await recurringRequest("readwrite",{...remote,id,active:remote.active!==false,syncStatus:"synced",syncedAt:Date.now()});
  }
  await renderRecurring();
}
const addMonthsToDate=(iso,months,anchorDay=null)=>{
  const [y,m,d]=iso.split("-").map(Number);
  const targetMonth=m-1+months;
  const targetYear=y+Math.floor(targetMonth/12);
  const month=((targetMonth%12)+12)%12;
  const lastDay=new Date(targetYear,month+1,0).getDate();
  const day=Math.min(anchorDay||d,lastDay);
  return `${targetYear}-${String(month+1).padStart(2,"0")}-${String(day).padStart(2,"0")}`;
};
const frequencyMonths={monthly:1,quarterly:3,halfyearly:6,yearly:12};
function nextRecurringDate(date,frequency,anchorDay){
  if(frequency==="weekly"){
    const [y,m,d]=date.split("-").map(Number);
    const next=new Date(Date.UTC(y,m-1,d+7));
    return `${next.getUTCFullYear()}-${String(next.getUTCMonth()+1).padStart(2,"0")}-${String(next.getUTCDate()).padStart(2,"0")}`;
  }
  return addMonthsToDate(date,frequencyMonths[frequency]||1,anchorDay);
}
function populateRecurringMacros(){
  const grid=$("recurringMacroGrid");
  if(!grid)return;
  grid.innerHTML=Object.keys(categories).map(macro=>
    `<button type="button" class="macro-btn${recurringMacro===macro?" active":""}" data-macro="${escapeHtml(macro)}">${escapeHtml(macro)}</button>`
  ).join("");
  grid.querySelectorAll(".macro-btn").forEach(button=>button.addEventListener("click",()=>{
    recurringMacro=button.dataset.macro;recurringCategory="";
    populateRecurringMacros();populateRecurringCategories();
  }));
}
function populateRecurringCategories(){
  const grid=$("recurringCategoryGrid");
  if(!grid)return;
  const list=recurringMacro?(categories[recurringMacro]||[]):[];
  if(!recurringMacro){grid.innerHTML='<div class="category-placeholder">Seleziona una macroarea</div>';return;}
  if(!list.length){grid.innerHTML='<div class="category-placeholder">Nessuna categoria disponibile</div>';return;}
  grid.innerHTML=list.map(category=>
    `<button type="button" class="category-btn${recurringCategory===category?" active":""}" data-category="${escapeHtml(category)}">${escapeHtml(category)}</button>`
  ).join("");
  grid.querySelectorAll(".category-btn").forEach(button=>button.addEventListener("click",()=>{
    recurringCategory=button.dataset.category;populateRecurringCategories();
  }));
}
function frequencyLabel(value){
  return ({weekly:"Settimanale",monthly:"Mensile",quarterly:"Trimestrale",halfyearly:"Semestrale",yearly:"Annuale"})[value]||"Mensile";
}
async function renderRecurring(){
  const all=await allRecurring();
  const items=all.filter(item=>item.active!==false);
  const list=$("recurringList");
  if(!items.length){list.innerHTML='<div class="empty-state">Nessun pagamento ricorrente. Premi “Nuovo ricorrente” per aggiungerne uno.</div>';return;}
  list.innerHTML=items.map(item=>`
    <div class="recurring-row">
      <strong class="recurring-name" title="${escapeHtml(item.name)}">${escapeHtml(item.name)}</strong>
      <span class="recurring-frequency">${frequencyLabel(item.frequency)}</span>
      <span class="recurring-date">${formatDate(item.nextDate)}</span>
      <strong class="recurring-amount">${money(item.amount)}</strong>
      <button type="button" class="recurring-edit-btn" data-id="${escapeHtml(item.id)}" aria-label="Modifica ${escapeHtml(item.name)}" title="Modifica">✎</button>
    </div>`).join("");
  list.querySelectorAll(".recurring-edit-btn").forEach(btn=>btn.addEventListener("click",()=>openRecurringForm(items.find(x=>x.id===btn.dataset.id))));
}
function setRecurringMessage(message,isError=false){
  const el=$("recurringMessage");el.textContent=message;el.classList.toggle("error",isError);
}
function openRecurringForm(item=null){
  editingRecurringId=item?.id||null;
  recurringMacro=item?.macro||"";recurringCategory=item?.category||"";
  $("recurringForm").hidden=false;
  $("page-recurring").classList.add("form-open");
  // In modalità inserimento/modifica mostra soltanto la maschera.
  $("recurringHeading").hidden=true;
  $("recurringTableWrap").hidden=true;
  $("recurringFormTitle").textContent=item?"Modifica ricorrente":"Nuovo ricorrente";
  $("recurringName").value=item?.name||"";
  $("recurringDetail").value=item?.detail||"";
  $("recurringNotes").value=item?.notes||"";
  $("recurringAmount").value=item?String(item.amount).replace(".",","):"";
  $("recurringDateLabel").textContent=item?"PROSSIMO ADDEBITO *":"DATA INIZIO *";
  $("recurringFirstDate").value=item?.nextDate||localDate();
  $("recurringFrequency").value=item?.frequency||"monthly";
  $("recurringDeleteRow").hidden=!item;
  populateRecurringMacros();populateRecurringCategories();setRecurringMessage("");
  $("recurringForm").scrollIntoView({behavior:"smooth",block:"start"});
  $("recurringName").focus({preventScroll:true});
}
function closeRecurringForm(){
  $("recurringForm").hidden=true;
  $("page-recurring").classList.remove("form-open");
  $("recurringHeading").hidden=false;
  $("recurringTableWrap").hidden=false;
  editingRecurringId=null;recurringMacro="";recurringCategory="";
  $("recurringForm").reset();$("recurringDateLabel").textContent="DATA INIZIO *";setRecurringMessage("");
}
async function processDueRecurring(){
  const today=localDate();
  const items=await allRecurring();
  let created=0;
  for(const item of items){
    if(item.active===false) continue;
    let due=item.nextDate||item.firstDate;
    let guard=0;
    const anchorDay=item.anchorDay||Number((item.firstDate||due||today).slice(-2));
    let lastGenerated=item.lastGenerated||"";
    while(due&&due<=today&&guard<600){
      const occurrenceId=`rec-${item.id}-${due}`;
      const exists=await requestResult(db.transaction(STORE,"readonly").objectStore(STORE).get(occurrenceId));
      if(!exists){
        await putMovement({
          id:occurrenceId,type:"uscita",date:due,amount:Number(item.amount),macro:item.macro,category:item.category,
          detail:item.detail||"",notes:item.notes||"",
          createdAt:Date.now(),updatedAt:Date.now(),syncStatus:"pending",syncedAt:null,
          recurringId:item.id,recurringDate:due
        });
        created++;
      }
      lastGenerated=due;
      const next=nextRecurringDate(due,item.frequency,anchorDay);
      if(!next||next<=due)break;
      due=next;
      guard++;
    }
    if(due!==item.nextDate){
      item.nextDate=due;
      item.lastGenerated=lastGenerated;
      item.updatedAt=Date.now();item.syncStatus="pending";
      await recurringRequest("readwrite",item);
    }
  }
  if(created){
    await refresh();
    showMessage(`${created} addebito/i ricorrente/i registrato/i.`);
    if(navigator.onLine&&BACKEND_CONFIGURED)syncAll();
  }
  await renderRecurring();
}
$("newRecurringButton").addEventListener("click",()=>openRecurringForm());
$("closeRecurringForm").addEventListener("click",closeRecurringForm);
$("cancelRecurringButton").addEventListener("click",closeRecurringForm);
$("recurringForm").addEventListener("submit",async event=>{
  event.preventDefault();
  const amount=Number($("recurringAmount").value.trim().replace(/\s/g,"").replace(",","."));
  if(!Number.isFinite(amount)||amount<=0){setRecurringMessage("Inserisci un importo valido.",true);return;}
  if(!recurringMacro){setRecurringMessage("Seleziona una macroarea.",true);return;}
  if(!recurringCategory){setRecurringMessage("Seleziona una categoria.",true);return;}
  const firstDate=$("recurringFirstDate").value;
  if(!firstDate){setRecurringMessage("Indica la data del primo addebito.",true);return;}
  const old=editingRecurringId?(await allRecurring()).find(x=>x.id===editingRecurringId):null;
  const item={
    id:editingRecurringId||makeId(),name:$("recurringName").value.trim(),
    detail:$("recurringDetail").value.trim(),notes:$("recurringNotes").value.trim(),
    amount:Math.round(amount*100)/100,firstDate:old?.firstDate||firstDate,
    nextDate:old?old.nextDate:firstDate,anchorDay:old?.anchorDay||Number(firstDate.slice(-2)),frequency:$("recurringFrequency").value,
    macro:recurringMacro,category:recurringCategory,
    active:old?.active!==false,createdAt:old?.createdAt||Date.now(),updatedAt:Date.now(),
    lastGenerated:old?.lastGenerated||"",syncStatus:"pending"
  };
  if(old&&firstDate!==old.nextDate){
    item.nextDate=firstDate;
    item.firstDate=firstDate;
    item.anchorDay=Number(firstDate.slice(-2));
  }
  await recurringRequest("readwrite",item);
  closeRecurringForm();
  // Processa subito anche il primo pagamento: se la data è oggi o nel passato,
  // crea tutte le occorrenze dovute e aggiorna nextDate alla prossima scadenza.
  await processDueRecurring();
  await renderRecurring();
  if(navigator.onLine&&BACKEND_CONFIGURED) syncAll();
  setRecurringMessage("");
});
$("deleteRecurringButton").addEventListener("click",async()=>{
  if(!editingRecurringId)return;
  if(!confirm("Disattivare il pagamento ricorrente? I movimenti già registrati resteranno nell'archivio."))return;
  const items=await allRecurring();const item=items.find(x=>x.id===editingRecurringId);
  if(item){item.active=false;item.updatedAt=Date.now();item.syncStatus="pending";await recurringRequest("readwrite",item);}
  closeRecurringForm();await renderRecurring();
  if(navigator.onLine&&BACKEND_CONFIGURED) syncAll();
});

document.querySelectorAll(".type-btn").forEach(button=>button.addEventListener("click",()=>setMovementType(button.dataset.type)));
$("movementForm").addEventListener("submit",async event=>{
  event.preventDefault();$("formMessage").classList.remove("error");
  const amount=Number($("amount").value.trim().replace(/\s/g,"").replace(",","."));
  if(!Number.isFinite(amount)||amount<=0){showMessage("Inserisci un importo valido.",true);$("amount").focus();return;}
  if(!selectedMacro){showMessage("Seleziona una macroarea.",true);return;}
  if(!db){showMessage("Archivio locale non disponibile. Ricarica la pagina.",true);return;}
  const existing=editingId?(await allMovements()).find(x=>x.id===editingId):null;
  // Una modifica da Movimenti riguarda esclusivamente questa occorrenza.
  // Manteniamo l'eventuale collegamento alla regola ricorrente, senza modificarla.
  const item={
    ...(existing||{}),
    id:editingId||makeId(),type:movementType,date:$("date").value||localDate(),
    amount:Math.round(amount*100)/100,macro:selectedMacro,category:selectedCategory,
    detail:$("detail").value.trim(),notes:$("notes").value.trim(),
    createdAt:existing?.createdAt||Date.now(),updatedAt:Date.now(),
    syncStatus:"pending",syncedAt:existing?.syncedAt||null
  };
  try{
    const wasEditing=Boolean(editingId);
    await putMovement(item);resetForm();await refresh();
    showMessage(wasEditing?"Modifiche salvate sul dispositivo.":"Movimento salvato sul dispositivo.");
    $("amount").focus();
    if(navigator.onLine&&BACKEND_CONFIGURED)syncAll();
  }catch(error){console.error(error);showMessage("Non è stato possibile salvare il movimento.",true);}
});
$("dateButton").addEventListener("click",openDatePicker);
$("datePicker").addEventListener("change",()=>{
  if($("datePicker").value){
    $("date").value=$("datePicker").value;
    updateDateLabel();
  }
});
$("syncButton").addEventListener("click",syncAll);
$("cancelEditButton").addEventListener("click",()=>{
  resetForm();showPage("movements");showMessage("Modifica annullata: nessuna modifica salvata o sincronizzata.");
});
window.addEventListener("online",()=>{if(BACKEND_CONFIGURED){showMessage("Connessione ripristinata: sincronizzazione in corso.");syncAll();}});
(async function init(){
  $("date").value=localDate();updateDateLabel();populateMacros();populateCategories();
  try{db=await openDatabase();await refresh();await loadCategoriesFromGoogle();populateRecurringMacros();populateRecurringCategories();if(navigator.onLine&&BACKEND_CONFIGURED){try{await syncRecurringRules();}catch(error){console.warn("Ricorrenti Google non raggiungibili: uso la copia locale.",error);}}await processDueRecurring();await renderRecurring();if(navigator.onLine&&BACKEND_CONFIGURED)await syncAll({skipRecurring:true});}
  catch(error){console.error(error);showMessage("Impossibile aprire l'archivio locale.",true);}
  if("serviceWorker"in navigator&&location.protocol!=="file:")navigator.serviceWorker.register("./sw.js").catch(console.warn);
})();