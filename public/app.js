const $ = id => document.getElementById(id);
let info; let inboxes = []; let currentInbox = null; let rows = []; let selected = null; let record = null; let tab = 'body'; let loading = false; let demoBusy = false; let deleteBusy = false; let clearBusy = false; let inboxBusy = false; let lastSignature = ''; let messageTimer;
const time = value => new Date(value).toLocaleTimeString('th-TH', { hour12:false });
function rowTime(value,now=new Date()) {
  const date=new Date(value);
  if(date.toDateString()===now.toDateString())return time(value);
  const options={day:'numeric',month:'short'};
  if(date.getFullYear()!==now.getFullYear())options.year='numeric';
  return `${date.toLocaleDateString('th-TH',options)} · ${time(value)}`;
}
function notify(text) { $('message').textContent=text; $('message').hidden=false; clearTimeout(messageTimer); messageTimer=setTimeout(()=>$('message').hidden=true,3500); }
function fail(error) { $('error').textContent=error.message ?? 'เชื่อมต่อไม่ได้'; $('error').hidden=false; }
async function json(url,options) {
  const response=await fetch(url,{cache:'no-store',...options});
  const data=await response.json();
  if(!response.ok) throw new Error(data.error ?? 'โหลดข้อมูลไม่สำเร็จ');
  return data;
}
function renderInboxes() {
  if(!currentInbox)return;
  const fragment=document.createDocumentFragment();
  for(const item of inboxes) {
    const option=document.createElement('option');
    option.value=item.id; option.textContent=item.name;
    fragment.append(option);
  }
  $('inbox-select').replaceChildren(fragment);
  $('inbox-select').value=currentInbox.id;
  $('inbox-select').disabled=inboxBusy;
  $('toggle-new-inbox').disabled=inboxBusy;
  $('delete-inbox').hidden=inboxes.length<=1;
  $('delete-inbox').disabled=inboxBusy;
  $('capture-url').value=currentInbox.captureUrl;
  $('copy-url').disabled=false;
  $('response-status').value=String(currentInbox.responseStatus??200);
  $('response-status').disabled=inboxBusy;
  $('curl-example').textContent=`curl -X POST '${currentInbox.captureUrl}' \\\n  -H 'Content-Type: application/json' \\\n  -d '{"event":"hello","source":"n8n"}'`;
}
function renderList() {
  const focusedId=document.activeElement?.closest('.request-row')?.dataset.requestId;
  const search=$('search').value.trim().toLowerCase();
  const status=$('status-filter').value;
  const visible=rows.filter(row=>{
    const matchesSearch=search.startsWith('#')?String(row.id)===search.slice(1):`${row.method} ${row.id}`.toLowerCase().includes(search);
    return matchesSearch&&(!status||String(row.responseStatus??200).startsWith(status));
  });
  if($('sort-order').value==='oldest')visible.reverse();
  $('request-count').textContent=search||status?`${visible.length} / ${rows.length}` : String(rows.length);
  $('clear-requests').hidden=rows.length===0;
  $('clear-requests').disabled=clearBusy||rows.length===0;
  const fragment=document.createDocumentFragment();
  for(const row of visible) {
    const item=document.createElement('li'); const button=document.createElement('button');
    button.type='button'; button.className='request-row'; button.dataset.requestId=String(row.id); button.setAttribute('aria-pressed',String(row.id===selected));
    button.setAttribute('aria-label',`${row.method} request ${row.id} เวลา ${new Date(row.receivedAt).toLocaleString('th-TH',{hour12:false})}`);
    const top=document.createElement('div');top.className='row-top';
    const method=document.createElement('span');method.className=`method method-${row.method.toLowerCase()}`;method.textContent=row.method;
    const timestamp=document.createElement('span');timestamp.className='row-time';timestamp.textContent=rowTime(row.receivedAt);timestamp.title=new Date(row.receivedAt).toLocaleString('th-TH',{hour12:false});
    top.append(method,timestamp);
    const bottom=document.createElement('div');bottom.className='row-bottom';
    const id=document.createElement('span');id.className='request-id';id.textContent=`#${row.id}`;
    const summary=document.createElement('span');summary.textContent=`${row.responseStatus??200} · ${row.kind} · ${row.bytes.toLocaleString()} B`;
    bottom.append(id,summary);button.append(top,bottom);button.addEventListener('click',()=>select(row.id));item.append(button);fragment.append(item);
  }
  $('request-list').replaceChildren(fragment);
  if(focusedId)$('request-list').querySelector(`[data-request-id="${focusedId}"]`)?.focus({preventScroll:true});
  $('list-empty').hidden=visible.length>0;
  $('list-empty').textContent=search||status?'ไม่พบรายการที่ตรงกับตัวกรอง':'ยังไม่มี request เข้ามา';
}
function renderPayload() {
  if(!record)return;
  $('payload').textContent=JSON.stringify(record[tab],null,2);
  $('export-request').href=`/api/requests/${record.id}/export`;
  $('payload-label').textContent=tab==='body'?record.kind.toUpperCase():'JSON';
  $('payload').setAttribute('aria-labelledby',`tab-${tab}`);
  for(const button of document.querySelectorAll('[data-tab]')){
    const active=button.dataset.tab===tab;
    button.setAttribute('aria-selected',String(active));
    button.tabIndex=active?0:-1;
  }
}
async function select(id) {
  selected=id;
  for(const button of $('request-list').querySelectorAll('.request-row'))button.setAttribute('aria-pressed',String(button.dataset.requestId===String(id)));
  $('error').hidden=true;
  try {
    const data=await json(`/api/requests/${id}`);
    if(selected!==id)return;
    record=data;$('welcome').hidden=true;$('detail').hidden=false;
    const statusCode=record.responseStatus??200;
    $('detail-title').textContent=`Request #${record.id}`;
    $('detail-method').textContent=record.method;$('detail-method').className=`method method-${record.method.toLowerCase()}`;
    $('detail-status').textContent=`${statusCode} · received`;
    $('detail-status').classList.toggle('is-error',statusCode>=400);
    $('detail-time').textContent=new Date(record.receivedAt).toLocaleString('th-TH',{hour12:false});
    $('detail-size').textContent=`${record.bytes.toLocaleString()} bytes`;$('detail-kind').textContent=record.kind;
    renderPayload();
  }catch(error){if(selected===id){record=null;$('detail').hidden=true;$('welcome').hidden=false;fail(error);}}
}
async function refresh() {
  if(loading)return;loading=true;
  try {
    if(!info){
      info=await json('/api/info');
      inboxes=info.inboxes;
      currentInbox=info.inbox;
    }else{
      const inboxState=await json('/api/inboxes');
      inboxes=inboxState.inboxes;
      const matched=currentInbox?inboxes.find(item=>item.id===currentInbox.id):null;
      if(matched){currentInbox=matched;}
      else{
        currentInbox=inboxes.find(item=>item.id===inboxState.activeInboxId)??inboxes[0];
        selected=null;record=null;lastSignature='';$('detail').hidden=true;$('welcome').hidden=false;
        notify('inbox ที่เลือกไว้ถูกลบจากอีกแท็บแล้ว');
      }
    }
    renderInboxes();
    const result=await json(`/api/requests?inbox=${encodeURIComponent(currentInbox.id)}`);rows=result.requests;
    const signature=`${currentInbox.id}:${rows.map(row=>row.id).join(',')}`;
    if(signature!==lastSignature){lastSignature=signature;renderList();}
    if(selected!==null&&!rows.some(row=>row.id===selected)){const missingId=selected;selected=null;record=null;$('detail').hidden=true;$('welcome').hidden=false;renderList();notify(`รายการ #${missingId} ถูกลบหรือหลุดจากประวัติแล้ว`);}
    $('connection').textContent='พร้อมรับข้อมูล';$('connection').classList.remove('offline');$('send-demo').disabled=demoBusy;
    if(!selected&&rows.length)await select(rows[0].id);
  }catch(error){$('connection').textContent='ออฟไลน์';$('connection').classList.add('offline');$('send-demo').disabled=true;fail(error);}
  finally{loading=false;}
}
async function copy(text,notice) {try{await navigator.clipboard.writeText(text);notify(notice);}catch{fail(new Error('คัดลอกอัตโนมัติไม่ได้ กรุณาเลือกข้อความแล้วคัดลอกเอง'));}}
async function deleteSelected() {
  if(!record||deleteBusy)return;
  const targetId=record.id;
  if(!window.confirm(`ลบ request #${targetId} ออกจากประวัติใช่ไหม?`))return;
  deleteBusy=true;$('delete-request').disabled=true;$('error').hidden=true;
  try {
    const response=await fetch(`/api/requests/${targetId}`,{method:'DELETE',cache:'no-store'});
    const data=await response.json().catch(()=>({}));
    if(response.ok){selected=null;record=null;$('detail').hidden=true;$('welcome').hidden=false;await refresh();notify(`ลบ request #${targetId} แล้ว`);}
    else if(response.status===404){selected=null;record=null;$('detail').hidden=true;$('welcome').hidden=false;await refresh();fail(new Error(data.error??`รายการ #${targetId} ถูกลบไปแล้วจากอีกแท็บ`));}
    else{throw new Error(data.error??'ลบรายการไม่สำเร็จ');}
  }catch(error){fail(error);}
  finally{deleteBusy=false;$('delete-request').disabled=false;}
}
async function clearInboxRequests() {
  if(!currentInbox||rows.length===0||clearBusy)return;
  const target=currentInbox;
  if(!window.confirm(`ล้างประวัติทั้ง ${rows.length} รายการใน inbox "${target.name}" ใช่ไหม?`))return;
  clearBusy=true;renderList();$('error').hidden=true;
  try {
    const result=await json(`/api/requests?inbox=${encodeURIComponent(target.id)}`,{method:'DELETE'});
    if(currentInbox?.id===target.id){selected=null;record=null;lastSignature='';$('detail').hidden=true;$('welcome').hidden=false;}
    clearBusy=false;await refresh();
    notify(result.deleted>0?`ล้างประวัติ ${result.deleted} รายการแล้ว`:'ไม่มีรายการในประวัติแล้ว');
  }catch(error){clearBusy=false;renderList();fail(error);}
}
$('copy-url').addEventListener('click',()=>currentInbox&&copy(currentInbox.captureUrl,'คัดลอก URL แล้ว'));
$('inbox-select').addEventListener('change',async()=>{
  const nextId=$('inbox-select').value;
  const matched=inboxes.find(item=>item.id===nextId);
  if(!matched)return;
  inboxBusy=true;renderInboxes();$('error').hidden=true;
  try{
    const result=await json('/api/settings/active-inbox',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({inboxId:nextId})});
    currentInbox=result.inbox;selected=null;record=null;lastSignature='';$('detail').hidden=true;$('welcome').hidden=false;
    inboxBusy=false;await refresh();notify(`สลับเป็น inbox "${currentInbox.name}" แล้ว`);
  }catch(error){inboxBusy=false;renderInboxes();fail(error);}
});
$('toggle-new-inbox').addEventListener('click',()=>{
  const form=$('new-inbox-form');form.hidden=!form.hidden;
  if(!form.hidden){$('new-inbox-name').focus();}else{$('new-inbox-name').value='';}
});
$('cancel-new-inbox').addEventListener('click',()=>{$('new-inbox-name').value='';$('new-inbox-form').hidden=true;});
$('new-inbox-form').addEventListener('submit',async event=>{
  event.preventDefault();
  const name=$('new-inbox-name').value.trim();
  if(!name){$('new-inbox-name').focus();return;}
  inboxBusy=true;renderInboxes();$('error').hidden=true;
  try{
    const created=await json('/api/inboxes',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name})});
    await json('/api/settings/active-inbox',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({inboxId:created.inbox.id})});
    currentInbox=created.inbox;selected=null;record=null;lastSignature='';$('detail').hidden=true;$('welcome').hidden=false;
    $('new-inbox-name').value='';$('new-inbox-form').hidden=true;
    inboxBusy=false;await refresh();notify(`สร้าง inbox "${created.inbox.name}" แล้ว`);
  }catch(error){inboxBusy=false;renderInboxes();fail(error);}
});
$('delete-inbox').addEventListener('click',async()=>{
  if(!currentInbox||inboxes.length<=1||inboxBusy)return;
  const target=currentInbox;
  if(!window.confirm(`ลบ inbox "${target.name}" และประวัติทั้งหมดใน inbox นี้ใช่ไหม?`))return;
  inboxBusy=true;renderInboxes();$('error').hidden=true;
  try{
    const result=await json(`/api/inboxes/${encodeURIComponent(target.id)}`,{method:'DELETE'});
    currentInbox=inboxes.find(item=>item.id===result.activeInboxId)??null;
    selected=null;record=null;lastSignature='';$('detail').hidden=true;$('welcome').hidden=false;
    inboxBusy=false;await refresh();notify(`ลบ inbox "${target.name}" แล้ว`);
  }catch(error){inboxBusy=false;renderInboxes();fail(error);}
});
$('response-status').addEventListener('change',async()=>{
  if(!currentInbox)return;
  const nextStatus=Number($('response-status').value);
  $('response-status').disabled=true;$('error').hidden=true;
  try{const result=await json('/api/settings/response-status',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({status:nextStatus,inboxId:currentInbox.id})});currentInbox.responseStatus=result.responseStatus;notify(`ตั้งค่าสถานะตอบกลับเป็น ${result.responseStatus} แล้ว`);}
  catch(error){$('response-status').value=String(currentInbox.responseStatus??200);fail(error);}
  finally{$('response-status').disabled=false;}
});
$('copy-payload').addEventListener('click',()=>record&&copy(JSON.stringify(record[tab],null,2),'คัดลอกข้อมูลแล้ว'));
$('delete-request').addEventListener('click',()=>void deleteSelected());
$('clear-requests').addEventListener('click',()=>void clearInboxRequests());
$('status-filter').addEventListener('change',renderList);
$('sort-order').addEventListener('change',renderList);
$('search').addEventListener('input',renderList);$('refresh').addEventListener('click',()=>{ $('error').hidden=true;void refresh(); });
const payloadTabs=[...document.querySelectorAll('[data-tab]')];
function activateTab(button) {
  tab=button.dataset.tab;
  renderPayload();
}
for(const [index,button] of payloadTabs.entries()) {
  button.addEventListener('click',()=>activateTab(button));
  button.addEventListener('keydown',event=>{
    let next;
    if(event.key==='ArrowRight')next=(index+1)%payloadTabs.length;
    else if(event.key==='ArrowLeft')next=(index-1+payloadTabs.length)%payloadTabs.length;
    else if(event.key==='Home')next=0;
    else if(event.key==='End')next=payloadTabs.length-1;
    else return;
    event.preventDefault();
    activateTab(payloadTabs[next]);
    payloadTabs[next].focus();
  });
}
$('send-demo').addEventListener('click',async()=>{
  if(!currentInbox||demoBusy)return;demoBusy=true;$('send-demo').disabled=true;$('send-demo').textContent='กำลังส่ง…';$('error').hidden=true;
  try{
    const response=await fetch(currentInbox.captureUrl,{
      method:'POST',cache:'no-store',headers:{'Content-Type':'application/json','X-Api-Key':'demo-key-not-a-real-secret'},
      body:JSON.stringify({event:'order.created',source:'hooklab-demo',order:{id:'DEMO-001',total:399,currency:'THB'},customer:{name:'Demo User',access_token:'example-token'}})
    });
    const result=response.status===204?null:await response.json().catch(()=>null);
    if(response.status!==204&&!result?.received)throw new Error(result?.error??`ส่งตัวอย่างไม่สำเร็จ · HTTP ${response.status}`);
    await refresh();
    if(result?.id)await select(result.id);
    notify(`รับตัวอย่างแล้ว · HTTP ${response.status}${result?.id?` · request #${result.id}`:''}`);
  }
  catch(error){fail(error);}finally{demoBusy=false;$('send-demo').disabled=false;$('send-demo').textContent='↗ ส่งตัวอย่าง';}
});
void refresh();setInterval(()=>{if(!document.hidden&&$('auto-refresh').checked)void refresh();},2000);
document.addEventListener('visibilitychange',()=>{if(!document.hidden&&$('auto-refresh').checked)void refresh();});
$('auto-refresh').addEventListener('change',()=>{if($('auto-refresh').checked)void refresh();});

