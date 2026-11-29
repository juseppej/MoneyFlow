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

const API_URL = "https://script.google.com/macros/s/AKfycbyjsAlUTQh4Jpp5RooJk8x-gxLIbbzXX-WoO2wNuSHvbHTcTeWEs2bEKqyuY_TlXcTZAw/exec";
const API_KEY = "mf_9b6e2d8c4a7f1e5b3c0d9a6f2etdmamt";
const DB_NAME = "MoneyFlowDB";
const DB_VERSION = 2;
const STORE = "movements";
const DELETE_STORE = "deletions";

let db;
let categories = FALLBACK_CATEGORIES;
let movementType = "uscita";
let selectedMacro = "";
let selectedCategory = "";
let editingId = null;
let syncInProgress = false;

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
  return rows.sort((a,b) => (b.createdAt||0)-(a.createdAt||0));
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
    list.innerHTML=items.slice(0,12).map(item=>{
      const sign=item.type==="uscita"?"−":"+";
      const title=item.detail||item.category||item.macro||"Movimento";
      const date=item.date?new Date(`${item.date}T12:00:00`).toLocaleDateString("it-IT"):"";
      const subtitle=`${item.macro||""}${item.category?" · "+item.category:""}${date?" · "+date:""}`;
      const pending=item.syncStatus!=="synced";
      return `<article class="movement ${pending?"pending-sync":"synced"}${editingId===item.id?" editing":""}" data-id="${escapeHtml(item.id)}">
        <button type="button" class="movement-action delete-movement" aria-label="Elimina movimento" title="Elimina">🗑</button>
        <div class="movement-main">
          <div class="movement-title">${escapeHtml(title)}</div>
          <div class="movement-sub">${escapeHtml(subtitle)}</div>
        </div>
        <div class="movement-amount ${item.type}">${sign} ${money(Number(item.amount||0))}</div>
        <button type="button" class="movement-action edit-movement" aria-label="Modifica movimento" title="Modifica">✎</button>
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
        if(navigator.onLine)syncAll();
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
function loadForEdit(item){
  editingId=item.id; movementType=item.type; selectedMacro=item.macro||"";
  selectedCategory=item.category||"";
  $("amount").value=String(item.amount).replace(".",",");
  $("date").value=item.date||localDate(); updateDateLabel();
  $("detail").value=item.detail||"";$("notes").value=item.notes||"";
  setMovementType(movementType);populateMacros();populateCategories();
  const save=$("movementForm").querySelector(".save-btn");
  save.textContent="SALVA MODIFICHE";save.classList.add("edit-mode");
  $("cancelEditButton").hidden=false;
  window.scrollTo({top:0,behavior:"smooth"});$("amount").focus({preventScroll:true});
  showMessage("Modifica il movimento e premi SALVA MODIFICHE.");
}
async function loadCategoriesFromGoogle(){
  if(!navigator.onLine)return;
  try{
    const result=await jsonp({action:"categories"});
    if(result.success&&result.categories&&Object.keys(result.categories).length){
      const cleaned={};
      for(const [macro,values] of Object.entries(result.categories))
        cleaned[macro]=values.map(v=>String(v).trim()).filter(Boolean);
      categories=cleaned;populateMacros();populateCategories();
    }
  }catch(error){console.warn("Categorie Google non raggiungibili; uso quelle locali.",error);}
}

// JSONP avoids browser CORS restrictions with Apps Script ContentService.
// Each request contains one movement, keeping the URL short and the operation idempotent.
function jsonp(params){
  return new Promise((resolve,reject)=>{
    const callback="mfCallback_"+Date.now()+"_"+Math.random().toString(36).slice(2);
    const script=document.createElement("script");
    const query=new URLSearchParams({...params,key:API_KEY,callback});
    const timer=setTimeout(()=>finish(new Error("Tempo scaduto nella comunicazione con Google.")),20000);
    function finish(error,result){
      clearTimeout(timer);delete window[callback];script.remove();
      error?reject(error):resolve(result);
    }
    window[callback]=result=>finish(null,result);
    script.onerror=()=>finish(new Error("Google Sheets non raggiungibile."));
    script.src=`${API_URL}?${query.toString()}`;
    document.head.appendChild(script);
  });
}
async function syncOne(params){
  const result=await jsonp({action:"sync",payload:JSON.stringify(params)});
  if(!result||!result.success)throw new Error(result?.message||"Sincronizzazione non riuscita.");
  return result;
}
async function syncAll(){
  if(syncInProgress)return;
  if(!navigator.onLine){showMessage("Sei offline: i movimenti restano in attesa sul telefono.",true);return;}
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
document.querySelectorAll(".type-btn").forEach(button=>button.addEventListener("click",()=>setMovementType(button.dataset.type)));
$("movementForm").addEventListener("submit",async event=>{
  event.preventDefault();$("formMessage").classList.remove("error");
  const amount=Number($("amount").value.trim().replace(/\s/g,"").replace(",","."));
  if(!Number.isFinite(amount)||amount<=0){showMessage("Inserisci un importo valido.",true);$("amount").focus();return;}
  if(!selectedMacro){showMessage("Seleziona una macroarea.",true);return;}
  if(!db){showMessage("Archivio locale non disponibile. Ricarica la pagina.",true);return;}
  const existing=editingId?(await allMovements()).find(x=>x.id===editingId):null;
  const item={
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
    if(navigator.onLine)syncAll();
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
  resetForm();showMessage("Modifica annullata.");
});
window.addEventListener("online",()=>{showMessage("Connessione ripristinata: sincronizzazione in corso.");syncAll();});
(async function init(){
  $("date").value=localDate();updateDateLabel();populateMacros();populateCategories();
  try{db=await openDatabase();await refresh();await loadCategoriesFromGoogle();if(navigator.onLine)await syncAll();}
  catch(error){console.error(error);showMessage("Impossibile aprire l'archivio locale.",true);}
  if("serviceWorker"in navigator&&location.protocol!=="file:")navigator.serviceWorker.register("./sw.js").catch(console.warn);
})();
