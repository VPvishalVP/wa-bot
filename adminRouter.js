const express = require('express');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { db } = require('./db');

const router = express.Router();
const whatsappStatuses = new Map();

const cleanPhone = v => String(v || '').replace(/\D/g, '');
const isOwnerMatch = (inputPhone, ownerPhone) => {
  const p = cleanPhone(inputPhone);
  const o = cleanPhone(ownerPhone);
  if (!p || !o) return false;
  if (p === o) return true;
  const p10 = (p.length === 12 && p.startsWith('91')) ? p.slice(2) : p;
  const o10 = (o.length === 12 && o.startsWith('91')) ? o.slice(2) : o;
  return p10 === o10;
};

router.setWhatsAppStatus = async (phone, status) => {
  phone = cleanPhone(phone);
  whatsappStatuses.set(phone, status);
  try {
    await db.execute({
      sql: `INSERT INTO aaira_account_settings (phone, whatsapp_status, updated_at) VALUES (?, ?, datetime('now'))
            ON CONFLICT(phone) DO UPDATE SET whatsapp_status = excluded.whatsapp_status, updated_at = excluded.updated_at`,
      args: [phone, status]
    });
  } catch (err) {
    console.error('[ADMIN] WhatsApp status persistence failed:', err.message);
  }
};

router.getWhatsAppStatus = phone => whatsappStatuses.get(cleanPhone(phone)) || 'Disconnected';
router.cleanupAccountRuntime = null;

function adminSession(req) {
  const token = (req.headers.cookie || '').split(';').map(s => s.trim()).find(s => s.startsWith('aaira_admin='))?.slice('aaira_admin='.length);
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const issued = Number(parts[0]);
  if (!Number.isFinite(issued) || Date.now() - issued > 8 * 60 * 60 * 1000 || issued > Date.now() + 60000) return null;
  const secret = process.env.ADMIN_PASSWORD;
  if (!secret) return null;
  const expected = crypto.createHmac('sha256', secret).update(parts[0]).digest('hex');
  return equalSecret(parts[1], expected) ? { expires: issued + 8 * 60 * 60 * 1000 } : null;
}

function requireAdmin(req, res, next) {
  if (!adminSession(req)) return res.status(401).json({ error: 'Admin login required' });
  next();
}

function equalSecret(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

async function isBlocked(phone) {
  const res = await db.execute({
    sql: 'SELECT phone FROM aaira_admin_blocked_users WHERE phone = ?',
    args: [cleanPhone(phone)]
  });
  return res.rows.length > 0;
}

const page = `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>AAIRA Admin</title><style>*{box-sizing:border-box}body{margin:0;background:linear-gradient(rgba(0,0,0,.44),rgba(0,0,0,.62)),url('/anime-bg.jpg') center center/cover fixed,radial-gradient(ellipse at top,#3b3b3b 0,#090909 48%,#000 100%);color:#f5f5f5;font:14px system-ui,-apple-system,'Segoe UI',Roboto,Arial,sans-serif;padding:16px}main{max-width:1120px;margin:auto}h1{letter-spacing:3px;font-weight:900;text-transform:uppercase;background:linear-gradient(110deg,#ffffff 0%,#d8d8d8 38%,#8e8e8e 68%,#ffffff 100%);-webkit-background-clip:text;background-clip:text;color:transparent;text-shadow:0 0 18px #ffffff44}h3{margin-top:0;font-weight:800;letter-spacing:.6px;color:#f8fafc}.card{background:linear-gradient(145deg,rgba(12,14,18,.78),rgba(20,22,28,.72));backdrop-filter:blur(12px);-webkit-backdrop-filter:blur(12px);border:1px solid rgba(255,255,255,.16);border-radius:18px;padding:18px;margin:14px 0;box-shadow:0 12px 32px rgba(0,0,0,.55)}.card:hover{border-color:rgba(255,255,255,.32)}input,select,button{padding:10px 12px;border-radius:10px;border:1px solid #475569;background:rgba(10,12,16,.9);color:white;margin:3px;max-width:100%}input:focus,select:focus{outline:2px solid #10b981}button{cursor:pointer;font-weight:700;font-size:13px;background:linear-gradient(135deg,#334155,#0f172a);transition:transform .12s,border-color .15s,filter .15s}button:hover{transform:translateY(-1px);border-color:#e2e8f0;filter:brightness(1.12)}button.danger{background:linear-gradient(135deg,#7f1d1d,#450a0a);border-color:#ef4444;color:#fecaca}button.good{background:linear-gradient(135deg,#065f46,#047857);border-color:#10b981;color:#ecfdf5}.tools{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:12px 0}.tools input{flex:1;min-width:180px}.scroll{overflow:auto;border-radius:12px;border:1px solid rgba(255,255,255,.1)}table{width:100%;border-collapse:collapse;min-width:620px}td,th{text-align:left;padding:12px;border-bottom:1px solid rgba(255,255,255,.09);vertical-align:top;overflow-wrap:anywhere}th{color:#cbd5e1;font-size:12px;text-transform:uppercase;letter-spacing:.6px;background:rgba(10,12,16,.88)}tbody tr:hover{background:rgba(255,255,255,.04)}.muted{color:#94a3b8}.pill{display:inline-block;padding:4px 9px;border-radius:99px;font-size:11px;font-weight:700;border:1px solid #475569;background:rgba(51,65,85,.35);color:#e2e8f0}.pill.active{background:rgba(16,185,129,.2);border-color:#10b981;color:#6ee7b7}.pill.blocked{background:rgba(239,68,68,.2);border-color:#ef4444;color:#fca5a5}.statline{font-size:15px;line-height:1.7;color:#f1f5f9}.stat-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:10px;margin-bottom:12px}.stat-box{background:rgba(8,10,14,.72);border:1px solid rgba(255,255,255,.12);border-radius:12px;padding:11px 13px}.stat-box b{display:block;font-size:20px;margin-top:3px;color:#6ee7b7}.small{font-size:12px;color:#94a3b8}.bot-switch{display:flex;gap:10px;flex-wrap:wrap;align-items:center}.bot-tab{flex:1;min-width:150px;padding:13px 16px;font-size:14px;border:1px solid rgba(255,255,255,.18)}.bot-tab.active-bot{background:linear-gradient(135deg,#065f46,#022c22);border-color:#10b981;color:#6ee7b7;box-shadow:0 0 16px rgba(16,185,129,0.28)}.uopt-bar{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:7px;padding-bottom:6px;border-bottom:1px solid rgba(255,255,255,.08)}.uopt-btn{padding:6px 11px;font-size:12px;border-radius:8px;margin:0;flex:1}.uopt-btn.on{background:linear-gradient(135deg,#065f46,#022c22);border-color:#10b981;color:#6ee7b7}td:nth-child(4) button:not(.uopt-btn){padding:7px 10px;font-size:12px;border-radius:8px;margin:2px}@media(max-width:680px){body{padding:10px}h1{font-size:22px}.card{padding:13px}button,input,select{padding:10px}.tools{display:grid;grid-template-columns:1fr}.tools input,.tools select{width:100%;margin:2px}.scroll{overflow:visible;border:0}table{min-width:0;width:100%}thead{display:none}tbody tr{display:block;border:1px solid rgba(255,255,255,.18);border-radius:14px;margin:12px 0;padding:10px;background:rgba(10,12,16,.78)}tbody td{display:block;padding:7px 4px;border:0;overflow-wrap:anywhere}tbody td:nth-child(1){font-weight:700;font-size:16px;color:#fff}tbody td:nth-child(1):before{content:'USER: ';color:#38bdf8;font-size:11px;display:block}tbody td:nth-child(2):before{content:'PLATFORMS: ';color:#38bdf8;font-size:11px;display:block;margin-bottom:4px}tbody td:nth-child(3):before{content:'ACCESS: ';color:#38bdf8;font-size:11px;display:block;margin-bottom:4px}tbody td:nth-child(4):before{content:'ACTIONS: ';display:block;color:#38bdf8;font-size:11px;font-weight:700;margin-bottom:6px}.uopt-bar{display:grid;grid-template-columns:1fr 1fr}tbody td:nth-child(4) button:not(.uopt-btn){display:block;width:100%;margin:5px 0;white-space:normal}}</style></head><body><main><h1>✦ AAIRA ADMIN</h1><section class="card" id="login"><h3>Owner Admin Login</h3><form id="loginForm" action="/admin/login" method="POST" autocomplete="on" onsubmit="adminLogin(event)"><input id="phone" name="phone" inputmode="numeric" autocomplete="username" placeholder="Owner mobile number" required><div style="display:flex;gap:8px;align-items:center"><input id="password" name="password" type="password" autocomplete="current-password" placeholder="Admin password" required style="flex:1;min-width:0"><button type="button" onclick="var i=document.getElementById('password');var s=i.type==='password';i.type=s?'text':'password';this.textContent=s?'🙈':'👁';" aria-label="Show or hide admin password" style="min-width:48px;padding:12px 10px">👁</button></div><button id="loginBtn" type="submit">LOGIN</button></form><p id="msg" role="status" aria-live="polite" style="color:#fca5a5;white-space:pre-wrap"></p></section><div id="panel" style="display:none"><section class="card" style="padding:12px 16px"><div class="bot-switch"><button type="button" id="tabWaBot" class="bot-tab active-bot" onclick="switchAdminBot('wa')">👥 USERS (WA + TG)</button><button type="button" id="tabTgBot" class="bot-tab" onclick="switchAdminBot('tg')">✈️ TELEGRAM MASTER</button><button type="button" class="danger" onclick="adminLogout()">🚪 LOGOUT</button></div></section><div id="waAdminView"><section class="card"><h3>Unified Bot Overview (WhatsApp + Telegram)</h3><p id="stats">Loading...</p><button onclick="load()">↻ Refresh</button><button class="good" onclick="master('on')">ALL WA BOT ON</button><button class="danger" onclick="master('off')">ALL WA BOT OFF</button><button class="good" onclick="masterAutoReply('on')">ALL WA AUTO-REPLY ON</button><button class="danger" onclick="masterAutoReply('off')">ALL WA AUTO-REPLY OFF</button></section><section class="card"><h3>Registered Users (WhatsApp + Telegram Options)</h3><div class="tools"><input id="userSearch" placeholder="Search mobile number or @username..." oninput="renderUsers()"><select id="userFilter" onchange="renderUsers()"><option value="all">All users</option><option value="active">Active only</option><option value="blocked">Blocked only</option><option value="pending">Pending authorization</option><option value="tg_linked">Telegram Linked</option></select><button onclick="exportUsers()">Export CSV</button></div><p class="small" id="userCount">Showing users</p><div class="scroll"><table><thead><tr><th>User / Mobile</th><th>WhatsApp &amp; Telegram</th><th>Access</th><th>Actions (2 Options)</th></tr></thead><tbody id="users"></tbody></table></div></section><section class="card"><h3>🎧 WhatsApp Support Tickets</h3><div class="tools"><select id="supportStatusFilter" onchange="adminLoadTickets()"><option value="all">All tickets</option><option value="open">Open</option><option value="in_progress">In Progress</option><option value="resolved">Resolved</option><option value="closed">Closed</option></select><button onclick="adminLoadTickets()">↻ Refresh Tickets</button></div><p id="adminSupportCount" class="small">Tickets load...</p><div id="adminSupportTickets"></div><div id="adminSupportThread" style="display:none;border:1px solid #555;border-radius:12px;padding:12px;margin-top:12px"><h3 id="adminSupportThreadTitle"></h3><div id="adminSupportMessages" style="max-height:340px;overflow:auto;white-space:pre-wrap"></div><label>Reply to user</label><textarea id="adminSupportReply" rows="3" maxlength="3000" style="width:100%;background:#080808;color:white;border:1px solid #555;border-radius:10px;padding:12px"></textarea><button class="good" onclick="adminSendSupportReply()">SEND REPLY</button><label>Ticket status</label><select id="adminSupportStatus"><option value="open">Open</option><option value="in_progress">In Progress</option><option value="resolved">Resolved</option><option value="closed">Closed</option></select><button onclick="adminUpdateSupportStatus()">UPDATE STATUS</button></div></section></div><div id="tgAdminView" style="display:none"><section class="card"><h3>Telegram Bot Overview</h3><p id="tgStats">Loading...</p><p id="tgHealthLine" class="small">Checking Telegram service...</p><button onclick="tgLoad()">↻ Refresh</button><button class="good" onclick="tgMasterToggle('botActive',true)">ALL BOT ON</button><button class="danger" onclick="tgMasterToggle('botActive',false)">ALL BOT OFF</button><button class="good" onclick="tgMasterToggle('autoReply',true)">ALL AUTO-REPLY ON</button><button class="danger" onclick="tgMasterToggle('autoReply',false)">ALL AUTO-REPLY OFF</button><button class="good" onclick="tgMasterToggle('groqAIEnabled',true)">ALL GROQ AI ON</button><button class="danger" onclick="tgMasterToggle('groqAIEnabled',false)">ALL GROQ AI OFF</button><button class="good" onclick="tgMasterToggle('savedModelEnabled',true)">ALL SAVED MODEL ON</button><button class="danger" onclick="tgMasterToggle('savedModelEnabled',false)">ALL SAVED MODEL OFF</button></section><section class="card"><h3>Telegram Registered users</h3><div class="tools"><input id="tgSearch" placeholder="Search name, username, or mobile..." oninput="tgLoadDebounced()"><select id="tgFilter" onchange="tgLoad()"><option value="all">All users</option><option value="connected">Telegram Connected</option><option value="autoreply">Auto-Reply ON</option><option value="blocked">Blocked only</option><option value="pending">Pending authorization</option></select><button onclick="tgExportUsers()">Export CSV</button></div><p class="small" id="tgUserCount">Showing users</p><div class="scroll"><table><thead><tr><th>User / Mobile</th><th>Telegram</th><th>Access</th><th>Actions</th></tr></thead><tbody id="tgUsers"></tbody></table></div></section><section class="card"><h3>🎧 Telegram Support Tickets</h3><div class="tools"><select id="tgSupportStatusFilter" onchange="tgLoadTickets()"><option value="all">All tickets</option><option value="open">Open</option><option value="resolved">Resolved</option></select><button onclick="tgLoadTickets()">↻ Refresh Tickets</button></div><p id="tgAdminSupportCount" class="small">Tickets load...</p><div id="tgAdminSupportTickets"></div><div id="tgAdminSupportThread" style="display:none;border:1px solid #555;border-radius:12px;padding:12px;margin-top:12px"><h3 id="tgAdminSupportThreadTitle"></h3><div id="tgAdminSupportMessages" style="max-height:340px;overflow:auto;white-space:pre-wrap"></div><label>Reply to user</label><textarea id="tgAdminSupportReply" rows="3" maxlength="2000" style="width:100%;background:#080808;color:white;border:1px solid #555;border-radius:10px;padding:12px"></textarea><button class="good" onclick="tgSendSupportReply()">SEND REPLY</button><label>Ticket status</label><select id="tgAdminSupportStatus"><option value="open">Open</option><option value="resolved">Resolved</option></select><button onclick="tgUpdateSupportStatus()">UPDATE STATUS</button></div></section></div><section id="tgChatsDrawer" class="card" style="display:none"><div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap"><h3 id="tgChatsDrawerTitle" style="margin:0">💬 Telegram User Chats</h3><button type="button" class="danger" onclick="document.getElementById('tgChatsDrawer').style.display='none'">× CLOSE</button></div><div class="tools" style="margin-top:10px"><button type="button" onclick="tgFilterDrawerChats('direct')">👤 PERSONAL</button><button type="button" onclick="tgFilterDrawerChats('unmuted_channels')">🔔 UNMUTED CHANNELS</button><button type="button" onclick="tgFilterDrawerChats('groups')">👥 GROUPS</button><button type="button" onclick="tgFilterDrawerChats('all')">ALL</button></div><div id="tgChatsDrawerList" style="max-height:360px;overflow:auto"></div></section></div></main><script>
let cachedUsers=[];let userOptMode={};
async function api(path,body){const r=await fetch('/admin/api/'+path,{method:body?'POST':'GET',credentials:'same-origin',cache:'no-store',headers:body?{'Content-Type':'application/json'}:{},body:body?JSON.stringify(body):undefined});let d;try{d=await r.json()}catch(_){throw Error('Server ne valid JSON response nahi diya (HTTP '+r.status+').')}if(r.status===401){document.getElementById('panel').style.display='none';document.getElementById('login').style.display='block';document.getElementById('msg').textContent='Admin session expire hua. Dobara login karein.';throw Error('Admin session expire hua. Dobara login karein.')}if(!r.ok)throw Error(d.error||('Request failed (HTTP '+r.status+')'));return d}
async function adminLogin(event){event.preventDefault();const phoneInput=document.getElementById('phone');const passwordInput=document.getElementById('password');const loginSection=document.getElementById('login');const panelSection=document.getElementById('panel');const message=document.getElementById('msg');const button=document.getElementById('loginBtn');button.disabled=true;button.textContent='PLEASE WAIT...';message.textContent='Connecting to admin server...';try{const r=await fetch('/admin/api/login',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json'},body:JSON.stringify({phone:phoneInput.value,password:passwordInput.value})});let d;try{d=await r.json()}catch(_){throw Error('Server response is not valid. Please refresh and try again.')}if(!r.ok)throw Error(d.error||('Login failed (HTTP '+r.status+')'));message.textContent='Login successful. Loading dashboard...';loginSection.style.display='none';panelSection.style.display='block';await load();await adminLoadTickets()}catch(e){message.textContent='Login error: '+(e.message||'Please try again.')}finally{button.disabled=false;button.textContent='LOGIN'}}
async function adminLogout(){if(!confirm('Logout from admin dashboard?'))return;try{const r=await fetch('/admin/api/logout',{method:'POST',credentials:'same-origin',cache:'no-store'});if(!r.ok)throw Error('Logout HTTP '+r.status);location.replace('/admin?logout='+Date.now())}catch(e){alert('Logout request failed: '+(e.message||'unknown error'));location.replace('/admin?logout='+Date.now())}}
async function load(){const stats=document.getElementById('stats'),tbody=document.getElementById('users'),count=document.getElementById('userCount');stats.textContent='Users load ho rahe hain...';try{const d=await api('users');if(!Array.isArray(d.users))throw Error('API response mein users list nahi mili.');cachedUsers=d.users;stats.innerHTML='<div class="stat-grid"><div class="stat-box"><span class="small">Total Registered</span><b>'+Number(d.total||cachedUsers.length)+'</b></div><div class="stat-box"><span class="small">💬 WA Connected</span><b>'+Number(d.waConnectedCount||0)+'</b></div><div class="stat-box"><span class="small">✈️ TG Linked (Live)</span><b>'+Number(d.tgConnectedCount||0)+' ('+Number(d.tgLiveCount||0)+')</b></div><div class="stat-box"><span class="small">🚫 Blocked</span><b style="color:#fca5a5">'+Number(d.blocked||0)+'</b></div></div>';renderUsers()}catch(e){stats.textContent='List error: '+e.message;count.textContent='Users list load nahi hui';tbody.innerHTML='<tr><td colspan="4">'+String(e.message).replace(/[&<>\"']/g,ch=>({'&':'&amp;','<':'&lt;','>':'&gt;','\"':'&quot;',"'":'&#39;'}[ch]))+'</td></tr>'}}
function setUserOptMode(phone,mode){userOptMode[phone]=mode==='tg'?'tg':'wa';renderUsers();}
async function tgProvisionUser(phone){try{await api('tg/provision',{phone});alert('Telegram option enabled for '+phone+'!');await load();}catch(e){alert(e.message);}}
async function authorizeUser(p,approve){if(!confirm((approve?'APPROVE':'REJECT')+' registration for '+p+'?'))return;try{await api('authorization',{phone:p,approve});alert(approve?'User approved. Ab login kar sakta hai.':'Registration rejected and account removed.');await load()}catch(e){alert(e.message)}}
function renderUsers(){
  const rawQ=(document.getElementById('userSearch').value||'').trim().toLowerCase();
  const numQ=rawQ.replace(/\\D/g,'');
  const f=document.getElementById('userFilter').value;
  const list=cachedUsers.filter(u=>{
    const hit=!rawQ||String(u.phone).includes(numQ||rawQ)||(u.tg&&((u.tg.username||'').toLowerCase().includes(rawQ)||(u.tg.displayName||'').toLowerCase().includes(rawQ)));
    if(!hit)return false;
    if(f==='blocked')return u.blocked;
    if(f==='pending')return !u.approved;
    if(f==='tg_linked')return !!(u.tg&&u.tg.telegram&&u.tg.telegram.connected);
    if(f==='active')return !u.blocked&&u.approved;
    return true;
  });
  document.getElementById('userCount').textContent='Showing '+list.length+' of '+cachedUsers.length+' users';
  const tbody=document.getElementById('users');
  tbody.replaceChildren();
  if(!list.length){
    const tr=document.createElement('tr'),td=document.createElement('td');td.colSpan=4;td.textContent='No matching users found.';tr.appendChild(td);tbody.appendChild(tr);return;
  }
  function mkBtn(lbl,cls,fn){const b=document.createElement('button');b.type='button';if(cls)b.className=cls;b.textContent=lbl;b.onclick=fn;return b;}
  function mkPill(lbl,cls){const s=document.createElement('span');s.className='pill'+(cls?' '+cls:'');s.textContent=lbl;return s;}
  list.forEach(function(u){
    const tr=document.createElement('tr');
    const td1=document.createElement('td');
    const pDiv=document.createElement('div');pDiv.textContent=u.phone;td1.appendChild(pDiv);
    if(u.password){const sm=document.createElement('small');sm.className='muted';sm.textContent='Pass: '+u.password;td1.appendChild(sm);}
    if(u.tg){const sm2=document.createElement('div');sm2.className='small';sm2.textContent='TG: @'+u.tg.username+' · '+(u.tg.displayName||'VIHUHUHU');td1.appendChild(sm2);}

    const td2=document.createElement('td');
    const waLine=document.createElement('div');waLine.style.marginBottom='6px';
    waLine.append(document.createTextNode('💬 '),mkPill(u.whatsapp_status,u.whatsapp_status==='Connected'?'active':u.whatsapp_status==='Connecting'?'':'blocked'));
    const waSub=document.createElement('div');waSub.className='small';waSub.textContent='WA Bot '+(u.bot_active?'ON':'OFF')+' · Auto '+(u.auto_reply_enabled?'ON':'OFF');
    td2.append(waLine,waSub);

    const tgLine=document.createElement('div');tgLine.style.marginTop='8px';
    if(u.tg){
      const tgConn=!!(u.tg.telegram&&u.tg.telegram.connected),tgLive=!!(u.tg.telegram&&u.tg.telegram.live);
      tgLine.append(document.createTextNode('✈️ '),mkPill(tgConn?(tgLive?'TG Live ✅':'TG Saved ⏳'):'TG Disconnected',tgConn?(tgLive?'active':''):'blocked'));
      const tgSub=document.createElement('div');tgSub.className='small';
      const handle=(u.tg.telegram&&u.tg.telegram.username)?('@'+u.tg.telegram.username+' · '):'';
      tgSub.textContent=handle+'TG Bot '+(u.tg.botActive?'ON':'OFF')+' · Auto '+(u.tg.autoReply?'ON':'OFF')+' · Chats '+(u.tg.chatCount||0);
      td2.append(tgLine,tgSub);
    }else{
      tgLine.append(document.createTextNode('✈️ '),mkPill('TG Not Provisioned',''));
      td2.append(tgLine);
    }

    const td3=document.createElement('td');
    td3.append(mkPill(u.blocked?'BLOCKED':'ACTIVE',u.blocked?'blocked':'active'),document.createTextNode(' '),mkPill(u.approved?'AUTHORIZED':'PENDING',u.approved?'active':'blocked'));

    const td4=document.createElement('td');
    const mode=userOptMode[u.phone]==='tg'?'tg':'wa';
    const optBar=document.createElement('div');optBar.className='uopt-bar';
    optBar.append(
      mkBtn('💬 WHATSAPP','uopt-btn'+(mode==='wa'?' on':''),()=>setUserOptMode(u.phone,'wa')),
      mkBtn('✈️ TELEGRAM','uopt-btn'+(mode==='tg'?' on':''),()=>setUserOptMode(u.phone,'tg'))
    );
    td4.appendChild(optBar);
    if(mode==='wa'){
      if(!u.approved){
        td4.append(mkBtn('APPROVE','good',()=>authorizeUser(u.phone,true)),mkBtn('REJECT','danger',()=>authorizeUser(u.phone,false)));
      }
      td4.append(
        mkBtn('WA BOT '+(u.bot_active?'ON':'OFF'),u.bot_active?'good':'danger',()=>userBot(u.phone,!u.bot_active)),
        mkBtn('WA AUTO REPLY '+(u.auto_reply_enabled?'ON':'OFF'),u.auto_reply_enabled?'good':'danger',()=>userAutoReply(u.phone,!u.auto_reply_enabled)),
        mkBtn('OFFLINE ONLY '+(u.offline_only_enabled!==false?'ON':'OFF'),u.offline_only_enabled!==false?'good':'danger',()=>userOfflineOnly(u.phone,!(u.offline_only_enabled!==false))),
        mkBtn('WA GROQ AI '+(u.groq_ai_enabled?'ON':'OFF'),u.groq_ai_enabled?'good':'danger',()=>userAI(u.phone,'groq_ai_enabled',!u.groq_ai_enabled)),
        mkBtn('WA SAVED MODEL '+(u.saved_model_enabled?'ON':'OFF'),u.saved_model_enabled?'good':'danger',()=>userAI(u.phone,'saved_model_enabled',!u.saved_model_enabled)),
        mkBtn(u.blocked?'UNBLOCK':'BLOCK',u.blocked?'good':'danger',()=>blockUser(u.phone,!u.blocked)),
        mkBtn('RESET PASSWORD','',()=>reset(u.phone)),
        mkBtn('FORGET','danger',()=>forgetUser(u.phone))
      );
    }else if(u.tg){
      const tu=u.tg;
      const tgConn=!!(tu.telegram&&tu.telegram.connected),tgLive=!!(tu.telegram&&tu.telegram.live);
      if(tgConn&&!tgLive)td4.append(mkBtn('↻ RECONNECT TG','good',()=>tgReconnectUser(tu)));
      if(tgConn)td4.append(mkBtn('🔌 DISCONNECT TG','danger',()=>tgDisconnectUser(tu)));
      td4.append(
        mkBtn('💬 VIEW CHATS ('+(tu.chatCount||0)+')','',()=>tgViewUserChats(tu)),
        mkBtn('✏️ GREETING NAME','',()=>tgEditDisplayName(tu)),
        mkBtn('TG BOT '+(tu.botActive?'ON':'OFF'),tu.botActive?'good':'danger',()=>tgToggleUser(tu.id,'botActive',!tu.botActive)),
        mkBtn('TG AUTO REPLY '+(tu.autoReply?'ON':'OFF'),tu.autoReply?'good':'danger',()=>tgToggleUser(tu.id,'autoReply',!tu.autoReply)),
        mkBtn('TG OFFLINE ONLY '+(tu.offlineOnly!==false?'ON':'OFF'),tu.offlineOnly!==false?'good':'danger',()=>tgToggleUser(tu.id,'offlineOnly',!(tu.offlineOnly!==false))),
        mkBtn('TG GROQ AI '+(tu.groqAIEnabled?'ON':'OFF'),tu.groqAIEnabled?'good':'danger',()=>tgToggleUser(tu.id,'groqAIEnabled',!tu.groqAIEnabled)),
        mkBtn('TG SAVED MODEL '+(tu.savedModelEnabled?'ON':'OFF'),tu.savedModelEnabled?'good':'danger',()=>tgToggleUser(tu.id,'savedModelEnabled',!tu.savedModelEnabled)),
        mkBtn(tu.blocked?'TG UNBLOCK':'TG BLOCK',tu.blocked?'good':'danger',()=>tgToggleUser(tu.id,'blocked',!tu.blocked)),
        mkBtn('RESET TG PASS','',()=>tgResetPassword(tu)),
        mkBtn('FORGET TG','danger',()=>tgForgetUser(tu))
      );
    }else{
      td4.append(mkBtn('⚡ ENABLE TELEGRAM FOR USER','good',()=>tgProvisionUser(u.phone)));
    }
    tr.append(td1,td2,td3,td4);
    tbody.appendChild(tr);
  });
}
async function forgetUser(p){if(!confirm('PERMANENTLY delete account, login, WhatsApp session and settings for '+p+'? Other users stay safe.'))return;if(prompt('Type DELETE to confirm for '+p)!=='DELETE')return;try{await api('forget',{phone:p});alert('Data deleted for '+p);await load()}catch(e){alert(e.message)}}function exportUsers(){const rows=[['Phone','Password','WA_Status','TG_Username','TG_Status','Access'],...cachedUsers.map(u=>[u.phone,u.password||'',u.whatsapp_status,u.tg?u.tg.username:'',u.tg&&u.tg.telegram&&u.tg.telegram.connected?(u.tg.telegram.live?'Live':'Saved'):'Not Linked',u.blocked?'Blocked':'Active'])];const csv=rows.map(r=>r.map(v=>'"'+String(v).replace(/"/g,'""')+'"').join(',')).join('\\r\\n');const blob=new Blob([csv],{type:'text/csv;charset=utf-8;'});const a=document.createElement('a');a.href=URL.createObjectURL(blob);a.download='aaira-users.csv';a.click();URL.revokeObjectURL(a.href)}
async function userBot(p,active){if(!confirm('Set BOT '+(active?'ON':'OFF')+' for '+p+'?'))return;try{await api('userbot',{phone:p,active});await load()}catch(e){alert(e.message)}}
async function userAI(p,setting,enabled){if(!confirm('Set '+(setting==='groq_ai_enabled'?'GROQ AI':'SAVED MODEL')+' '+(enabled?'ON':'OFF')+' for '+p+'?'))return;try{await api('userai',{phone:p,setting,enabled});await load()}catch(e){alert(e.message)}}
async function userAutoReply(p,active){if(!confirm('Set AUTO REPLY '+(active?'ON':'OFF')+' for '+p+'?'))return;try{await api('userautoreply',{phone:p,active});await load()}catch(e){alert(e.message)}}
async function userOfflineOnly(p,active){if(!confirm('Set WA OFFLINE-ONLY mode '+(active?'ON (Pause while online)':'OFF (Always reply)')+' for '+p+'?'))return;try{await api('userofflineonly',{phone:p,active});await load()}catch(e){alert(e.message)}}
async function blockUser(p,b){const reason=b?(prompt('Block reason (optional):')||'') :'';try{await api('block',{phone:p,blocked:b,reason});load()}catch(e){alert(e.message)}}
async function reset(p){const pw=prompt('New password (6-64 characters):');if(!pw)return;if(pw.length<6||pw.length>64){alert('Password length 6-64');return}if(!confirm('Reset password for '+p+'?'))return;try{await api('reset',{phone:p,password:pw});alert('Password reset complete');}catch(e){alert(e.message)}}
async function master(action){const raw=prompt('Kis user ka BOT '+action.toUpperCase()+' karna hai? Mobile number(s) comma se likhein. Sabhi users ke liye ALL likhein.');if(raw===null||!raw.trim())return;const phones=raw.trim().toUpperCase()==='ALL'?[]:raw.split(',').map(p=>p.replace(/\\D/g,'')).filter(Boolean);if(raw.trim().toUpperCase()!=='ALL'&&!phones.length){alert('Valid mobile number enter karein.');return}if(!confirm((raw.trim().toUpperCase()==='ALL'?'ALL USERS':phones.join(', '))+' ka BOT '+action.toUpperCase()+' karein?'))return;try{await api('master',{action,phones});alert('Bot status updated');load()}catch(e){alert(e.message)}}
async function masterAutoReply(action){const raw=prompt('Kis user ka AUTO REPLY '+action.toUpperCase()+' karna hai? Mobile number(s) comma se likhein. Sabhi users ke liye ALL likhein.');if(raw===null||!raw.trim())return;const phones=raw.trim().toUpperCase()==='ALL'?[]:raw.split(',').map(p=>p.replace(/\\D/g,'')).filter(Boolean);if(raw.trim().toUpperCase()!=='ALL'&&!phones.length){alert('Valid mobile number enter karein.');return}if(!confirm((raw.trim().toUpperCase()==='ALL'?'ALL USERS':phones.join(', '))+' ka AUTO REPLY '+action.toUpperCase()+' karein?'))return;try{await api('masterautoreply',{action,phones});alert('Auto Reply status updated');load()}catch(e){alert(e.message)}}
let activeAdminSupportTicket=null;async function adminLoadTickets(){const box=document.getElementById('adminSupportTickets'),filter=document.getElementById('supportStatusFilter').value;try{const d=await api('support/tickets');const list=(d.tickets||[]).filter(t=>filter==='all'||t.status===filter);document.getElementById('adminSupportCount').textContent='Showing '+list.length+' of '+(d.tickets||[]).length+' tickets';box.innerHTML=list.map(t=>'<div style="border:1px solid #555;border-radius:12px;padding:12px;margin:8px 0;background:#080808aa"><b>'+adminEsc(t.ticket_ref)+' — '+adminEsc(t.title)+'</b><p class="small">User: '+adminEsc(t.user_phone)+' | Priority: '+adminEsc(t.priority.toUpperCase())+' | Status: '+adminEsc(t.status.toUpperCase())+' | '+new Date(t.created_at).toLocaleString()+'</p><button class="good" onclick="adminOpenSupportTicket('+Number(t.id)+',this.dataset.title,this.dataset.status)" data-title="'+adminEsc(t.title)+'" data-status="'+adminEsc(t.status)+'" style="width:100%">OPEN / REPLY</button><button class="danger" onclick="adminDeleteSupportTicket('+Number(t.id)+')" style="width:100%;margin-top:6px">🗑 DELETE TICKET</button></div>').join('')||'<p class="small">No tickets in this filter.</p>'}catch(e){box.textContent=e.message}}function adminEsc(v){return String(v||'').replace(/[&<>\\"']/g,ch=>({'&':'&amp;','<':'&lt;','>':'&gt;','\\\"':'&quot;',\"'\":'&#39;'}[ch]))}async function adminSupportApi(path,body){return api('support/'+path,body)}async function adminOpenSupportTicket(id,title,status){activeAdminSupportTicket=id;document.getElementById('adminSupportThread').style.display='block';document.getElementById('adminSupportThreadTitle').textContent='Ticket '+id+': '+title;document.getElementById('adminSupportStatus').value=String(status||'open').trim();try{const d=await adminSupportApi('messages/'+id);document.getElementById('adminSupportMessages').innerHTML=(d.messages||[]).map(m=>'<div style="border:1px solid #555;border-radius:10px;padding:10px;margin:7px 0"><b>'+adminEsc(m.sender_role==='admin'?'ADMIN':'USER')+'</b><p>'+adminEsc(m.message)+'</p><small>'+new Date(m.created_at).toLocaleString()+'</small></div>').join('')||'No messages'}catch(e){alert(e.message)}}async function adminDeleteSupportTicket(id){if(!confirm('Ticket '+id+' aur uske saare messages permanently delete karein?'))return;try{await api('support/delete',{id});if(activeAdminSupportTicket===id){activeAdminSupportTicket=null;document.getElementById('adminSupportThread').style.display='none';document.getElementById('adminSupportMessages').innerHTML=''}await adminLoadTickets();alert('Ticket deleted.')}catch(e){alert(e.message||'Ticket delete failed')}}async function adminSendSupportReply(){const message=document.getElementById('adminSupportReply').value.trim();if(!activeAdminSupportTicket||!message)return;try{await adminSupportApi('messages/'+activeAdminSupportTicket,{message});document.getElementById('adminSupportReply').value='';await adminOpenSupportTicket(activeAdminSupportTicket,document.getElementById('adminSupportThreadTitle').textContent.split(': ').slice(1).join(': '),document.getElementById('adminSupportStatus').value);await adminLoadTickets()}catch(e){alert(e.message)}}async function adminUpdateSupportStatus(){if(!activeAdminSupportTicket)return;try{await adminSupportApi('status',{id:activeAdminSupportTicket,status:document.getElementById('adminSupportStatus').value});alert('Ticket status updated');await adminLoadTickets()}catch(e){alert(e.message)}}
let tgUsersCache=[];let tgTicketsCache=[];let tgActiveTicketId=null;let tgSearchTimer=null;
function switchAdminBot(target){
  const isTg=target==='tg';
  document.getElementById('waAdminView').style.display=isTg?'none':'block';
  document.getElementById('tgAdminView').style.display=isTg?'block':'none';
  document.getElementById('tabWaBot').classList.toggle('active-bot',!isTg);
  document.getElementById('tabTgBot').classList.toggle('active-bot',isTg);
  if(isTg){tgLoadHealth();tgLoad();tgLoadTickets();}else{load();adminLoadTickets();}
}
function tgLoadDebounced(){clearTimeout(tgSearchTimer);tgSearchTimer=setTimeout(tgLoad,250);}
async function tgLoadHealth(){
  try{
    const h=await api('tg/health');
    document.getElementById('tgHealthLine').textContent='Telegram OTP: '+(h.telegramConfigured?'Ready ✅':'Missing Keys ❌')+' | Groq AI: '+(h.groqConfigured?'Ready ✅':'OFF');
  }catch(e){document.getElementById('tgHealthLine').textContent='Telegram health error: '+e.message;}
}
async function tgLoad(){
  const stats=document.getElementById('tgStats'),tbody=document.getElementById('tgUsers'),cnt=document.getElementById('tgUserCount');
  stats.textContent='Telegram users load ho rahe hain...';
  try{
    const q=encodeURIComponent(document.getElementById('tgSearch').value||'');
    const f=encodeURIComponent(document.getElementById('tgFilter').value||'all');
    const d=await api('tg/users?q='+q+'&filter='+f);
    tgUsersCache=d.users||[];
    stats.innerHTML='<div class="stat-grid"><div class="stat-box"><span class="small">TG Accounts</span><b>'+Number(d.total||0)+'</b></div><div class="stat-box"><span class="small">Linked (Live)</span><b>'+Number(d.connectedCount||0)+' ('+Number(d.liveCount||0)+')</b></div><div class="stat-box"><span class="small">Auto-Reply ON</span><b>'+Number(d.autoReplyCount||0)+'</b></div><div class="stat-box"><span class="small">Total Chats</span><b>'+Number(d.totalChats||0)+'</b></div><div class="stat-box"><span class="small">Blocked / Tickets</span><b style="color:#fca5a5">'+Number(d.blockedCount||0)+' / '+Number(d.openTickets||0)+'</b></div></div>';
    cnt.textContent='Showing '+Number(d.shown||0)+' of '+Number(d.total||0)+' Telegram users';
    tbody.replaceChildren();
    if(!tgUsersCache.length){
      const tr=document.createElement('tr'),td=document.createElement('td');
      td.colSpan=4;
      td.textContent=d.total===0?'Abhi Telegram bot par 0 users registered hain.':'No matching Telegram users found.';
      tr.appendChild(td);tbody.appendChild(tr);return;
    }
    tgUsersCache.forEach(function(u){
      const tr=document.createElement('tr');
      const td1=document.createElement('td');
      const t1=document.createElement('div');t1.textContent=(u.phone||'@'+u.username)+' — '+(u.name||u.username);
      const s1=document.createElement('small');s1.className='muted';
      const createdStr=u.createdAt?new Date(u.createdAt).toLocaleDateString('en-IN'):'';
      s1.textContent='@'+u.username+' · Greeting: '+(u.displayName||'VIHUHUHU')+' · Chats: '+(u.chatCount||0)+' (👤'+(u.personalCount||0)+' 🔔'+(u.unmutedChannelCount||0)+' 👥'+(u.groupCount||0)+')'+(createdStr?' · Joined '+createdStr:'');
      td1.append(t1,s1);
      const td2=document.createElement('td');
      const tgConn=!!(u.telegram&&u.telegram.connected);
      const tgLive=!!(u.telegram&&u.telegram.live);
      const tgP=document.createElement('span');
      tgP.className='pill '+(tgConn?(tgLive?'active':''):'blocked');
      tgP.textContent=tgConn?(tgLive?'Connected (Live ✅)':'Saved (Offline ⏳)'):'Disconnected';
      td2.appendChild(tgP);
      if(u.telegram&&(u.telegram.username||u.telegram.phone||u.telegram.firstName)){
        const br=document.createElement('br'),ts=document.createElement('small');ts.className='muted';
        ts.textContent=[u.telegram.firstName,u.telegram.username?'@'+u.telegram.username:'',u.telegram.phone].filter(Boolean).join(' · ');
        td2.append(br,ts);
      }
      const td3=document.createElement('td');
      const bP=document.createElement('span');bP.className='pill '+(u.blocked?'blocked':'active');bP.textContent=u.blocked?'BLOCKED':'ACTIVE';
      const aP=document.createElement('span');aP.className='pill '+(u.approved?'active':'blocked');aP.textContent=u.approved?'AUTHORIZED':'PENDING';
      td3.append(bP,document.createTextNode(' '),aP);
      const td4=document.createElement('td');
      function mkBtn(lbl,cls,fn){const b=document.createElement('button');b.type='button';if(cls)b.className=cls;b.textContent=lbl;b.onclick=fn;return b;}
      if(!u.approved){
        td4.append(mkBtn('APPROVE','good',()=>tgToggleUser(u.id,'approved',true)),mkBtn('REJECT','danger',()=>tgForgetUser(u)));
      }
      if(tgConn&&!tgLive){
        td4.append(mkBtn('↻ RECONNECT TG','good',()=>tgReconnectUser(u)));
      }
      if(tgConn){
        td4.append(mkBtn('🔌 DISCONNECT TG','danger',()=>tgDisconnectUser(u)));
      }
      td4.append(
        mkBtn('💬 VIEW CHATS ('+(u.chatCount||0)+')','',()=>tgViewUserChats(u)),
        mkBtn('✏️ GREETING NAME','',()=>tgEditDisplayName(u)),
        mkBtn('BOT '+(u.botActive?'ON':'OFF'),u.botActive?'good':'danger',()=>tgToggleUser(u.id,'botActive',!u.botActive)),
        mkBtn('AUTO REPLY '+(u.autoReply?'ON':'OFF'),u.autoReply?'good':'danger',()=>tgToggleUser(u.id,'autoReply',!u.autoReply)),
        mkBtn('OFFLINE ONLY '+(u.offlineOnly!==false?'ON':'OFF'),u.offlineOnly!==false?'good':'danger',()=>tgToggleUser(u.id,'offlineOnly',!(u.offlineOnly!==false))),
        mkBtn('GROQ AI '+(u.groqAIEnabled?'ON':'OFF'),u.groqAIEnabled?'good':'danger',()=>tgToggleUser(u.id,'groqAIEnabled',!u.groqAIEnabled)),
        mkBtn('SAVED MODEL '+(u.savedModelEnabled?'ON':'OFF'),u.savedModelEnabled?'good':'danger',()=>tgToggleUser(u.id,'savedModelEnabled',!u.savedModelEnabled)),
        mkBtn(u.blocked?'UNBLOCK':'BLOCK',u.blocked?'good':'danger',()=>tgToggleUser(u.id,'blocked',!u.blocked)),
        mkBtn('RESET PASSWORD','',()=>tgResetPassword(u)),
        mkBtn('FORGET','danger',()=>tgForgetUser(u))
      );
      tr.append(td1,td2,td3,td4);
      tbody.appendChild(tr);
    });
  }catch(e){
    stats.textContent='Telegram list error: '+e.message;
    cnt.textContent='Telegram users load nahi hue';
    tbody.replaceChildren();
  }
}
let tgDrawerChatsCache=[];
async function tgReconnectUser(u){try{const d=await api('tg/user/reconnect',{userId:u.id});alert(d.message||'Reconnected!');await Promise.all([tgLoad(),load()]);}catch(e){alert(e.message);}}
async function tgDisconnectUser(u){if(!confirm('Unlink Telegram session for @'+u.username+'? (Account safe rahega)'))return;try{await api('tg/user/disconnect',{userId:u.id});alert('Telegram session disconnected.');await Promise.all([tgLoad(),load()]);}catch(e){alert(e.message);}}
async function tgEditDisplayName(u){const dn=prompt('Greeting name for @'+u.username+' (1-40 chars):',u.displayName||'VIHUHUHU');if(!dn)return;try{await api('tg/user/display-name',{userId:u.id,displayName:dn.trim()});alert('Greeting name updated!');await Promise.all([tgLoad(),load()]);}catch(e){alert(e.message);}}
async function tgViewUserChats(u){
  const drawer=document.getElementById('tgChatsDrawer'),listBox=document.getElementById('tgChatsDrawerList');
  document.getElementById('tgChatsDrawerTitle').textContent='💬 @'+u.username+' Chats ('+(u.chatCount||0)+')';
  listBox.textContent='Chats load ho rahe hain...';drawer.style.display='block';
  try{
    const d=await api('tg/user/chats/'+encodeURIComponent(u.id));
    tgDrawerChatsCache=d.chats||[];
    tgFilterDrawerChats('direct');
    drawer.scrollIntoView({behavior:'smooth',block:'nearest'});
  }catch(e){listBox.textContent=e.message;}
}
function tgFilterDrawerChats(filter){
  const box=document.getElementById('tgChatsDrawerList');box.replaceChildren();
  const list=tgDrawerChatsCache.filter(c=>{
    if(filter==='direct')return c.chatType==='personal';
    if(filter==='unmuted_channels')return c.chatType==='channel'&&!c.isMuted;
    if(filter==='groups')return c.chatType==='group';
    return true;
  });
  if(!list.length){const p=document.createElement('p');p.className='small';p.textContent='Is folder me koi chat nahi hai.';box.appendChild(p);return;}
  list.forEach(function(c){
    const card=document.createElement('div');card.style.cssText='border:1px solid #444;border-radius:10px;padding:10px;margin:6px 0;background:rgba(10,10,12,0.85)';
    const icon=c.chatType==='personal'?'👤 ':c.chatType==='channel'?(c.isMuted?'📢🔇 ':'📢🔔 '):'👥 ';
    const hd=document.createElement('b');hd.textContent=icon+c.title+(c.username?' (@'+c.username+')':'')+' · '+c.count+' msgs';
    card.appendChild(hd);
    (c.recent||[]).slice(-5).forEach(function(m){
      const ln=document.createElement('div');ln.className='small';ln.style.marginTop='4px';
      ln.textContent=(m.from==='me'?(m.botReply?'🤖 AAIRA: ':'You: '):'Them: ')+m.text;
      card.appendChild(ln);
    });
    box.appendChild(card);
  });
}
async function tgToggleUser(userId,field,enabled){try{await api('tg/user/toggle',{userId,field,enabled});await Promise.all([tgLoad(),load()]);}catch(e){alert(e.message);}}
async function tgResetPassword(u){const pw=prompt('New password for @'+u.username+' (8-128 chars):');if(!pw)return;if(pw.length<8||pw.length>128){alert('Password length 8-128 characters honi chahiye.');return;}if(!confirm('Reset password for @'+u.username+'?'))return;try{await api('tg/user/reset-password',{userId:u.id,password:pw});alert('Password reset complete.');}catch(e){alert(e.message);}}
async function tgForgetUser(u){if(!confirm('PERMANENTLY delete Telegram account @'+u.username+'?'))return;if(prompt('Type DELETE to confirm for @'+u.username)!=='DELETE')return;try{await api('tg/user/delete',{userId:u.id});alert('Deleted @'+u.username);await Promise.all([tgLoad(),load()]);}catch(e){alert(e.message);}}
async function tgMasterToggle(target,enabled){const labels={botActive:'BOT',autoReply:'AUTO-REPLY',groqAIEnabled:'GROQ AI',savedModelEnabled:'SAVED MODEL'};const lbl=labels[target]||target;if(!confirm('Set ALL TELEGRAM USERS '+lbl+' '+(enabled?'ON':'OFF')+'?'))return;try{const d=await api('tg/master',{target,enabled});alert(lbl+' updated for '+d.affected+' user(s).');await tgLoad();}catch(e){alert(e.message);}}
function tgExportUsers(){const rows=[['Name','Username','Phone','Telegram','Status','Bot','AutoReply','Chats'],...tgUsersCache.map(u=>[u.name,u.username,u.phone,u.telegram&&u.telegram.connected?'Connected':'Disconnected',u.blocked?'Blocked':'Active',u.botActive?'ON':'OFF',u.autoReply?'ON':'OFF',u.chatCount||0])];const csv=rows.map(r=>r.map(v=>'"'+String(v??'').replace(/"/g,'""')+'"').join(',')).join('\\r\\n');const blob=new Blob([csv],{type:'text/csv;charset=utf-8;'});const a=document.createElement('a');a.href=URL.createObjectURL(blob);a.download='aaira-telegram-users.csv';a.click();URL.revokeObjectURL(a.href);}
async function tgLoadTickets(){
  const box=document.getElementById('tgAdminSupportTickets'),f=document.getElementById('tgSupportStatusFilter').value;
  try{
    const d=await api('tg/support/tickets');tgTicketsCache=d.tickets||[];
    const list=tgTicketsCache.filter(t=>f==='all'||t.status===f);
    document.getElementById('tgAdminSupportCount').textContent='Showing '+list.length+' of '+tgTicketsCache.length+' tickets';
    box.replaceChildren();
    if(!list.length){const p=document.createElement('p');p.className='small';p.textContent='No tickets in this filter.';box.appendChild(p);return;}
    list.forEach(function(t){
      const card=document.createElement('div');card.style.cssText='border:1px solid #555;border-radius:12px;padding:12px;margin:8px 0;background:#080808aa';
      const hd=document.createElement('b');hd.textContent=t.ticketRef+' — '+(t.title||'AAIRA Support');
      const mt=document.createElement('p');mt.className='small';mt.textContent='User: @'+t.username+' ('+(t.phone||'—')+') | Status: '+String(t.status||'open').toUpperCase()+' | '+new Date(t.createdAt).toLocaleString('en-IN');
      const ob=document.createElement('button');ob.className='good';ob.style.width='100%';ob.textContent='OPEN / REPLY';ob.onclick=()=>tgRenderThread(t);
      const db=document.createElement('button');db.className='danger';db.style.cssText='width:100%;margin-top:6px';db.textContent='🗑 DELETE TICKET';
      db.onclick=async()=>{if(!confirm('Delete ticket '+t.ticketRef+'?'))return;try{await api('tg/support/delete',{ticketId:t.id});if(tgActiveTicketId===t.id){tgActiveTicketId=null;document.getElementById('tgAdminSupportThread').style.display='none';}await tgLoadTickets();await tgLoad();}catch(e){alert(e.message);}};
      card.append(hd,mt,ob,db);box.appendChild(card);
    });
    if(tgActiveTicketId){const cur=tgTicketsCache.find(x=>x.id===tgActiveTicketId);if(cur)tgRenderThread(cur);}
  }catch(e){box.textContent=e.message;}
}
function tgRenderThread(t){
  tgActiveTicketId=t.id;
  document.getElementById('tgAdminSupportThread').style.display='block';
  document.getElementById('tgAdminSupportThreadTitle').textContent=t.ticketRef+': @'+t.username+' ('+(t.phone||'—')+')';
  document.getElementById('tgAdminSupportStatus').value=t.status==='resolved'?'resolved':'open';
  const box=document.getElementById('tgAdminSupportMessages');box.replaceChildren();
  (t.messages||[]).forEach(function(m){
    const dv=document.createElement('div');dv.style.cssText='border:1px solid #555;border-radius:10px;padding:10px;margin:7px 0';
    const rl=document.createElement('b');rl.textContent=m.senderRole==='admin'?'ADMIN':'USER';
    const pg=document.createElement('p');pg.textContent=m.message;
    const tm=document.createElement('small');tm.textContent=new Date(m.createdAt).toLocaleString('en-IN');
    dv.append(rl,pg,tm);box.appendChild(dv);
  });
}
async function tgSendSupportReply(){const msg=document.getElementById('tgAdminSupportReply').value.trim();if(!tgActiveTicketId||!msg)return;try{await api('tg/support/reply/'+encodeURIComponent(tgActiveTicketId),{message:msg});document.getElementById('tgAdminSupportReply').value='';await tgLoadTickets();}catch(e){alert(e.message);}}
async function tgUpdateSupportStatus(){if(!tgActiveTicketId)return;try{await api('tg/support/status',{ticketId:tgActiveTicketId,status:document.getElementById('tgAdminSupportStatus').value});alert('Ticket status updated');await tgLoadTickets();await tgLoad();}catch(e){alert(e.message);}}
if(document.getElementById('panel').style.display==='block')load();if(document.getElementById('panel').style.display==='block')adminLoadTickets();
</script></body></html>`;

router.get('/admin', async (req, res) => {
  const loggedIn = !!adminSession(req);
  let html = loggedIn
    ? page.replace('<section class="card" id="login">', '<section class="card" id="login" style="display:none">').replace('<div id="panel" style="display:none">', '<div id="panel" style="display:block">')
    : page;

  if (loggedIn) {
    try {
      const [accountsRes, blockedRes, settingsRes] = await Promise.all([
        db.execute("SELECT phone, approved, password_plain FROM aaira_user_credentials ORDER BY created_at DESC"),
        db.execute("SELECT phone FROM aaira_admin_blocked_users"),
        db.execute("SELECT phone, bot_active, auto_reply_enabled, whatsapp_status, groq_ai_enabled, saved_model_enabled FROM aaira_account_settings")
      ]);

      const accounts = accountsRes.rows;
      const blocked = blockedRes.rows;
      const settings = settingsRes.rows;

      const banned = new Set(blocked.map(x => String(x.phone)));
      const status = new Map(settings.map(x => [String(x.phone), x.bot_active !== 0 && x.bot_active !== false]));
      const autoStatus = new Map(settings.map(x => [String(x.phone), x.auto_reply_enabled !== 0 && x.auto_reply_enabled !== false]));
      const waStatus = new Map(settings.map(x => [String(x.phone), x.whatsapp_status || 'Disconnected']));
      const groqStatus = new Map(settings.map(x => [String(x.phone), x.groq_ai_enabled !== 0 && x.groq_ai_enabled !== false]));
      const savedModelStatus = new Map(settings.map(x => [String(x.phone), x.saved_model_enabled !== 0 && x.saved_model_enabled !== false]));

      const users = accounts.map(x => {
        const ph = cleanPhone(x.phone);
        return {
          phone: ph,
          password: x.password_plain || '',
          approved: x.approved === 1 || x.approved === true,
          whatsapp_status: waStatus.get(ph) || router.getWhatsAppStatus(ph),
          blocked: banned.has(ph),
          bot_active: status.get(ph) !== false,
          auto_reply_enabled: autoStatus.get(ph) !== false,
          groq_ai_enabled: groqStatus.get(ph) !== false,
          saved_model_enabled: savedModelStatus.get(ph) !== false
        };
      });

      const safe = JSON.stringify(users).replace(/</g, '\\u003c');
      const rows = users.map(u =>
        '<tr><td>' + u.phone + (u.password ? '<br><small class="muted">Pass: ' + String(u.password).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch])) + '</small>' : '') + '</td><td><span class="pill ' + (u.whatsapp_status === 'Connected' ? 'active' : u.whatsapp_status === 'Connecting' ? '' : 'blocked') + '">' + u.whatsapp_status + '</span></td><td><span class="pill ' + (u.blocked ? 'blocked' : 'active') + '">' + (u.blocked ? 'BLOCKED' : 'ACTIVE') + '</span></td><td><button class="' + (u.bot_active ? 'good' : 'danger') + '" onclick="userBot(this.dataset.phone,' + (!u.bot_active) + ')" data-phone="' + u.phone + '">BOT ' + (u.bot_active ? 'ON' : 'OFF') + '</button><button class="' + (u.auto_reply_enabled ? 'good' : 'danger') + '" onclick="userAutoReply(this.dataset.phone,' + (!u.auto_reply_enabled) + ')" data-phone="' + u.phone + '">AUTO REPLY ' + (u.auto_reply_enabled ? 'ON' : 'OFF') + '</button><button class="' + (u.groq_ai_enabled ? 'good' : 'danger') + '" onclick="userAI(this.dataset.phone,\'groq_ai_enabled\',' + (!u.groq_ai_enabled) + ')" data-phone="' + u.phone + '">GROQ AI ' + (u.groq_ai_enabled ? 'ON' : 'OFF') + '</button><button class="' + (u.saved_model_enabled ? 'good' : 'danger') + '" onclick="userAI(this.dataset.phone,\'saved_model_enabled\',' + (!u.saved_model_enabled) + ')" data-phone="' + u.phone + '">SAVED MODEL ' + (u.saved_model_enabled ? 'ON' : 'OFF') + '</button></td></tr>'
      ).join('') || '<tr><td colspan="4">No registered users found.</td></tr>';

      html = html
        .replace('let cachedUsers=[];', 'let cachedUsers=' + safe + ';')
        .replace('<tbody id="users"></tbody>', '<tbody id="users">' + rows + '</tbody>')
        .replace('<p id="stats">Loading...</p>', '<p id="stats">Total users: <b>' + users.length + '</b> | Blocked: <b>' + banned.size + '</b></p>');
    } catch (e) {
      console.error('[ADMIN] Server-render users failed:', e.message);
      html = html.replace('<tbody id="users"></tbody>', '<tr><td colspan="4">User list query failed: ' + String(e.message || 'database error').replace(/[&<>]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[ch])) + '</td></tr>');
    }
  }

  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.set('Pragma', 'no-cache');
  res.set('Expires', '0');
  res.type('html').send(html);
});

router.post('/admin/login', (req, res) => {
  const owner = cleanPhone(process.env.ADMIN_PHONE);
  const secret = process.env.ADMIN_PASSWORD;
  const phone = cleanPhone(req.body.phone);
  if (!owner || !secret || !isOwnerMatch(phone, owner) || !equalSecret(req.body.password, secret)) {
    return res.status(401).type('html').send('<p style="color:red">Owner number or password incorrect. <a href="/admin">Try again</a></p>');
  }
  const issued = String(Date.now());
  const token = issued + '.' + crypto.createHmac('sha256', secret).update(issued).digest('hex');
  res.setHeader('Set-Cookie', 'aaira_admin=' + token + '; HttpOnly; Secure; SameSite=Strict; Path=/admin; Max-Age=28800');
  res.redirect(303, '/admin');
});

router.post('/admin/api/login', (req, res) => {
  const owner = cleanPhone(process.env.ADMIN_PHONE);
  const secret = process.env.ADMIN_PASSWORD;
  const phone = cleanPhone(req.body.phone);
  if (!owner || !secret || !isOwnerMatch(phone, owner) || !equalSecret(req.body.password, secret)) {
    return res.status(401).json({ error: 'Owner number or password incorrect' });
  }
  const issued = String(Date.now());
  const token = issued + '.' + crypto.createHmac('sha256', secret).update(issued).digest('hex');
  res.setHeader('Set-Cookie', 'aaira_admin=' + token + '; HttpOnly; Secure; SameSite=Strict; Path=/admin; Max-Age=28800');
  res.json({ success: true });
});

router.post('/admin/api/logout', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.setHeader('Set-Cookie', 'aaira_admin=; HttpOnly; Secure; SameSite=Strict; Path=/admin; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT');
  res.json({ success: true });
});

router.get('/admin/api/users', requireAdmin, async (req, res) => {
  try {
    const [accountsRes, blockedRes, settingsRes, tgRes] = await Promise.all([
      db.execute("SELECT phone, approved, password_plain FROM aaira_user_credentials ORDER BY created_at DESC"),
      db.execute("SELECT phone FROM aaira_admin_blocked_users"),
      db.execute("SELECT phone, bot_active, auto_reply_enabled, offline_only_mode, whatsapp_status, groq_ai_enabled, saved_model_enabled FROM aaira_account_settings"),
      tgProxyRequest('/api/admin/users?filter=all', 'GET').catch(() => null)
    ]);

    const accounts = accountsRes.rows;
    const blocked = blockedRes.rows;
    const settings = settingsRes.rows;
    const tgUsers = Array.isArray(tgRes?.data?.users) ? tgRes.data.users : [];
    const tgByPhone = new Map();
    for (const tu of tgUsers) {
      for (const candidate of [tu.phone, tu.telegram?.phone]) {
        const cp = cleanPhone(candidate);
        if (cp) {
          tgByPhone.set(cp, tu);
          if (cp.length === 12 && cp.startsWith('91')) tgByPhone.set(cp.slice(2), tu);
          else if (cp.length === 10) tgByPhone.set('91' + cp, tu);
        }
      }
    }

    const banned = new Set(blocked.map(x => String(x.phone)));
    const status = new Map(settings.map(x => [String(x.phone), x.bot_active !== 0 && x.bot_active !== false]));
    const autoStatus = new Map(settings.map(x => [String(x.phone), x.auto_reply_enabled !== 0 && x.auto_reply_enabled !== false]));
    const offlineOnlyStatus = new Map(settings.map(x => [String(x.phone), x.offline_only_mode !== 0 && x.offline_only_mode !== false]));
    const waStatus = new Map(settings.map(x => [String(x.phone), x.whatsapp_status || 'Disconnected']));
    const groqStatus = new Map(settings.map(x => [String(x.phone), x.groq_ai_enabled !== 0 && x.groq_ai_enabled !== false]));
    const savedStatus = new Map(settings.map(x => [String(x.phone), x.saved_model_enabled !== 0 && x.saved_model_enabled !== false]));

    const list = accounts.map(x => {
      const ph = cleanPhone(x.phone);
      const p10 = (ph.length === 12 && ph.startsWith('91')) ? ph.slice(2) : ph;
      const waSt = waStatus.get(ph) || router.getWhatsAppStatus(ph);
      return {
        phone: ph,
        password: x.password_plain || '',
        approved: x.approved === 1 || x.approved === true,
        whatsapp_status: waSt,
        blocked: banned.has(ph),
        bot_active: status.get(ph) !== false,
        auto_reply_enabled: autoStatus.get(ph) !== false,
        offline_only_enabled: offlineOnlyStatus.get(ph) !== false,
        groq_ai_enabled: groqStatus.get(ph) !== false,
        saved_model_enabled: savedStatus.get(ph) !== false,
        tg: tgByPhone.get(ph) || tgByPhone.get(p10) || null
      };
    });

    res.json({
      total: list.length,
      blocked: banned.size,
      waConnectedCount: list.filter(u => u.whatsapp_status === 'Connected').length,
      tgConnectedCount: Number(tgRes?.data?.connectedCount || 0),
      tgLiveCount: Number(tgRes?.data?.liveCount || 0),
      users: list
    });
  } catch (e) {
    console.error('[ADMIN] Users list query failed:', e.message);
    res.status(500).json({ error: 'Users list load failed: ' + String(e.message || 'database error').slice(0, 180) });
  }
});

router.post('/admin/api/authorization', requireAdmin, async (req, res) => {
  try {
    const phone = cleanPhone(req.body.phone);
    const approve = req.body.approve;
    if (!/^\d{8,15}$/.test(phone) || (approve !== true && approve !== false)) {
      return res.status(400).json({ error: 'Invalid authorization request format' });
    }
    if (approve) {
      const result = await db.execute({
        sql: "UPDATE aaira_user_credentials SET approved = 1, updated_at = datetime('now') WHERE phone = ?",
        args: [phone]
      });
      if (result.rowsAffected === 0) return res.status(404).json({ error: 'Pending account not found' });
      res.json({ success: true, approved: true });
    } else {
      const result = await db.execute({
        sql: "DELETE FROM aaira_user_credentials WHERE phone = ? AND (approved = 0 OR approved = false)",
        args: [phone]
      });
      if (result.rowsAffected === 0) return res.status(404).json({ error: 'Pending account not found' });
      res.json({ success: true, rejected: true });
    }
  } catch (e) {
    console.error('[ADMIN] Authorization action failed:', e.message);
    res.status(500).json({ error: 'Authorization update failed: ' + String(e.message || 'database error').slice(0, 160) });
  }
});

router.post('/admin/api/forget', requireAdmin, async (req, res) => {
  try {
    const phone = cleanPhone(req.body.phone);
    if (!/^\d{10,15}$/.test(phone) || isOwnerMatch(phone, process.env.ADMIN_PHONE)) {
      return res.status(400).json({ error: 'Invalid user / owner cannot be deleted' });
    }
    if (typeof router.cleanupAccountRuntime === 'function') {
      await router.cleanupAccountRuntime(phone);
    }
    await db.execute({ sql: 'DELETE FROM sessions WHERE session_id = ?', args: ['account_' + phone] });
    await db.execute({ sql: 'DELETE FROM whatsapp_session_locks WHERE account_phone = ?', args: [phone] });
    await db.execute({ sql: 'DELETE FROM aaira_account_settings WHERE phone = ?', args: [phone] });
    await db.execute({ sql: 'DELETE FROM aaira_admin_blocked_users WHERE phone = ?', args: [phone] });
    await db.execute({ sql: 'DELETE FROM aaira_login_attempts WHERE phone = ?', args: [phone] });
    const del = await db.execute({ sql: 'DELETE FROM aaira_user_credentials WHERE phone = ?', args: [phone] });
    res.json({ success: true, deleted: del.rowsAffected });
  } catch (e) {
    console.error('[ADMIN] User data deletion failed:', e.message);
    res.status(500).json({ error: 'User data deletion failed: ' + String(e.message || 'database error').slice(0, 220) });
  }
});

router.post('/admin/api/userbot', requireAdmin, async (req, res) => {
  try {
    const phone = cleanPhone(req.body.phone);
    const activeRaw = req.body.active;
    const active = activeRaw === true || activeRaw === 'true';
    if (!/^\d{10,15}$/.test(phone)) return res.status(400).json({ error: 'Invalid user phone number' });

    const aairaAuth = require('./aairaAuth');
    await aairaAuth.setBotSetting(phone, 'botActive', active);
    res.json({ success: true, bot_active: active });
  } catch (e) {
    console.error('[ADMIN] Bot toggle failed:', e.message);
    res.status(500).json({ error: 'Bot status update failed' });
  }
});

router.post('/admin/api/userai', requireAdmin, async (req, res) => {
  try {
    const phone = cleanPhone(req.body.phone);
    const setting = String(req.body.setting || '');
    const enabled = req.body.enabled === true || req.body.enabled === 'true';
    if (!/^\d{10,15}$/.test(phone) || !['groq_ai_enabled', 'saved_model_enabled'].includes(setting)) {
      return res.status(400).json({ error: 'Invalid AI setting' });
    }
    const aairaAuth = require('./aairaAuth');
    await aairaAuth.setAISetting(phone, setting, enabled);
    res.json({ success: true, [setting]: enabled });
  } catch (e) {
    console.error('[ADMIN] AI setting update failed:', e.message);
    res.status(500).json({ error: 'AI setting update failed' });
  }
});

router.post('/admin/api/userautoreply', requireAdmin, async (req, res) => {
  try {
    const phone = cleanPhone(req.body.phone);
    const activeRaw = req.body.active;
    const active = activeRaw === true || activeRaw === 'true';
    if (!/^\d{10,15}$/.test(phone)) return res.status(400).json({ error: 'Invalid user phone number' });

    const aairaAuth = require('./aairaAuth');
    await aairaAuth.setBotSetting(phone, 'autoReply', active);
    res.json({ success: true, auto_reply_enabled: active });
  } catch (e) {
    console.error('[ADMIN] Auto reply toggle failed:', e.message);
    res.status(500).json({ error: 'Auto reply status update failed' });
  }
});

router.post('/admin/api/userofflineonly', requireAdmin, async (req, res) => {
  try {
    const phone = cleanPhone(req.body.phone);
    const activeRaw = req.body.active;
    const active = activeRaw === true || activeRaw === 'true';
    if (!/^\d{10,15}$/.test(phone)) return res.status(400).json({ error: 'Invalid user phone number' });

    const aairaAuth = require('./aairaAuth');
    await aairaAuth.setBotSetting(phone, 'offlineOnly', active);
    res.json({ success: true, offline_only_enabled: active });
  } catch (e) {
    console.error('[ADMIN] Offline-only toggle failed:', e.message);
    res.status(500).json({ error: 'Offline-only status update failed' });
  }
});

router.post('/admin/api/block', requireAdmin, async (req, res) => {
  try {
    const phone = cleanPhone(req.body.phone);
    if (!/^\d{10,15}$/.test(phone) || isOwnerMatch(phone, process.env.ADMIN_PHONE)) {
      return res.status(400).json({ error: 'Invalid phone / owner cannot be blocked' });
    }
    if (req.body.blocked) {
      await db.execute({
        sql: `INSERT INTO aaira_admin_blocked_users (phone, reason, created_at) VALUES (?, ?, datetime('now'))
              ON CONFLICT(phone) DO UPDATE SET reason = excluded.reason`,
        args: [phone, String(req.body.reason || '').slice(0, 300)]
      });
    } else {
      await db.execute({
        sql: 'DELETE FROM aaira_admin_blocked_users WHERE phone = ?',
        args: [phone]
      });
    }
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: 'Block update failed' });
  }
});

router.post('/admin/api/reset', requireAdmin, async (req, res) => {
  try {
    const phone = cleanPhone(req.body.phone);
    const password = String(req.body.password || '');
    if (!/^\d{10,15}$/.test(phone) || isOwnerMatch(phone, process.env.ADMIN_PHONE) || !/^\S{6,64}$/.test(password)) {
      return res.status(400).json({ error: 'Invalid user or password format' });
    }
    const hash = bcrypt.hashSync(password, 10);
    const result = await db.execute({
      sql: "UPDATE aaira_user_credentials SET password_hash = ?, password_plain = ?, updated_at = datetime('now') WHERE phone = ?",
      args: [hash, password, phone]
    });
    await db.execute({
      sql: 'DELETE FROM aaira_login_attempts WHERE phone = ?',
      args: [phone]
    });
    if (result.rowsAffected === 0) return res.status(400).json({ error: 'Reset failed: account may not exist' });
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: 'Password reset failed' });
  }
});

router.post('/admin/api/master', requireAdmin, async (req, res) => {
  try {
    const action = String(req.body.action || '');
    if (!['on', 'off'].includes(action)) return res.status(400).json({ error: 'Invalid action' });
    if (!Array.isArray(req.body.phones)) return res.status(400).json({ error: 'Phone list must be an array; use [] only for ALL users' });
    const requested = req.body.phones.map(cleanPhone);
    const val = action === 'on' ? 1 : 0;

    let phonesToUpdate = [];
    if (requested.length > 0) {
      phonesToUpdate = requested;
    } else {
      const allRes = await db.execute('SELECT phone FROM aaira_user_credentials');
      phonesToUpdate = allRes.rows.map(r => cleanPhone(r.phone));
    }

    const ownerPhone = cleanPhone(process.env.ADMIN_PHONE);
    for (const ph of phonesToUpdate) {
      if (ph === ownerPhone) continue;
      await db.execute({
        sql: `INSERT INTO aaira_account_settings (phone, bot_active, updated_at) VALUES (?, ?, datetime('now'))
              ON CONFLICT(phone) DO UPDATE SET bot_active = excluded.bot_active, updated_at = excluded.updated_at`,
        args: [ph, val]
      });
    }
    res.json({ success: true, updated: phonesToUpdate.length });
  } catch (e) {
    console.error('[ADMIN] Bot switch failed:', e.message);
    res.status(500).json({ error: 'Bot status update failed' });
  }
});

router.post('/admin/api/masterautoreply', requireAdmin, async (req, res) => {
  try {
    const action = String(req.body.action || '');
    if (!['on', 'off'].includes(action)) return res.status(400).json({ error: 'Invalid action' });
    if (!Array.isArray(req.body.phones)) return res.status(400).json({ error: 'Phone list must be an array; use [] only for ALL users' });
    const requested = req.body.phones.map(cleanPhone);
    const val = action === 'on' ? 1 : 0;

    let phonesToUpdate = [];
    if (requested.length > 0) {
      phonesToUpdate = requested;
    } else {
      const allRes = await db.execute('SELECT phone FROM aaira_user_credentials');
      phonesToUpdate = allRes.rows.map(r => cleanPhone(r.phone));
    }

    const ownerPhone = cleanPhone(process.env.ADMIN_PHONE);
    for (const ph of phonesToUpdate) {
      if (ph === ownerPhone) continue;
      await db.execute({
        sql: `INSERT INTO aaira_account_settings (phone, auto_reply_enabled, updated_at) VALUES (?, ?, datetime('now'))
              ON CONFLICT(phone) DO UPDATE SET auto_reply_enabled = excluded.auto_reply_enabled, updated_at = excluded.updated_at`,
        args: [ph, val]
      });
    }
    res.json({ success: true, updated: phonesToUpdate.length });
  } catch (e) {
    console.error('[ADMIN] Global auto reply switch failed:', e.message);
    res.status(500).json({ error: 'Auto reply status update failed' });
  }
});

router.get('/admin/api/support/tickets', requireAdmin, async (req, res) => {
  try {
    const result = await db.execute('SELECT id, ticket_ref, user_phone, title, description, priority, status, created_at, updated_at FROM aaira_support_tickets ORDER BY created_at DESC');
    res.set('Cache-Control', 'no-store');
    res.json({ tickets: result.rows });
  } catch (e) {
    console.error('[ADMIN SUPPORT] Ticket list failed:', e.message);
    res.status(500).json({ error: 'Support tickets load failed' });
  }
});

router.get('/admin/api/support/messages/:id', requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: 'Invalid ticket ID' });

    const ticketRes = await db.execute({
      sql: 'SELECT id FROM aaira_support_tickets WHERE id = ?',
      args: [id]
    });
    if (ticketRes.rows.length === 0) return res.status(404).json({ error: 'Ticket not found' });

    const msgRes = await db.execute({
      sql: 'SELECT id, sender_role, message, created_at FROM aaira_support_messages WHERE ticket_id = ? ORDER BY created_at ASC',
      args: [id]
    });
    res.json({ messages: msgRes.rows });
  } catch (e) {
    console.error('[ADMIN SUPPORT] Messages failed:', e.message);
    res.status(500).json({ error: 'Ticket chat load failed' });
  }
});

router.post('/admin/api/support/messages/:id', requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const message = String(req.body.message || '').trim();
    if (!Number.isSafeInteger(id) || id < 1 || message.length < 1 || message.length > 3000) {
      return res.status(400).json({ error: 'Invalid ticket/message' });
    }
    const ticketRes = await db.execute({
      sql: 'SELECT id, status FROM aaira_support_tickets WHERE id = ?',
      args: [id]
    });
    const ticket = ticketRes.rows[0];
    if (!ticket) return res.status(404).json({ error: 'Ticket not found' });
    if (ticket.status === 'closed') return res.status(409).json({ error: 'Ticket closed. Reopen it to reply.' });

    const insertRes = await db.execute({
      sql: `INSERT INTO aaira_support_messages (ticket_id, sender_role, message, created_at)
            VALUES (?, 'admin', ?, datetime('now')) RETURNING id, sender_role, message, created_at`,
      args: [id, message]
    });
    await db.execute({
      sql: "UPDATE aaira_support_tickets SET status = 'in_progress', updated_at = datetime('now') WHERE id = ?",
      args: [id]
    });
    res.status(201).json({ success: true, message: insertRes.rows[0] });
  } catch (e) {
    console.error('[ADMIN SUPPORT] Reply failed:', e.message);
    res.status(500).json({ error: 'Reply send failed' });
  }
});

router.post('/admin/api/support/delete', requireAdmin, async (req, res) => {
  try {
    const id = Number(req.body.id);
    if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: 'Invalid ticket ID' });
    await db.execute({ sql: 'DELETE FROM aaira_support_messages WHERE ticket_id = ?', args: [id] });
    const del = await db.execute({ sql: 'DELETE FROM aaira_support_tickets WHERE id = ?', args: [id] });
    res.json({ success: true, deleted: id });
  } catch (e) {
    console.error('[ADMIN SUPPORT] Ticket delete failed:', e.message);
    res.status(500).json({ error: 'Ticket delete failed: ' + String(e.message || 'database error').slice(0, 160) });
  }
});

router.post('/admin/api/support/status', requireAdmin, async (req, res) => {
  try {
    const id = Number(req.body.id);
    const status = String(req.body.status || '');
    if (!Number.isSafeInteger(id) || id < 1 || !['open', 'in_progress', 'resolved', 'closed'].includes(status)) {
      return res.status(400).json({ error: 'Invalid ticket/status' });
    }
    await db.execute({
      sql: "UPDATE aaira_support_tickets SET status = ?, updated_at = datetime('now') WHERE id = ?",
      args: [status, id]
    });
    res.json({ success: true, ticket: { id, status } });
  } catch (e) {
    console.error('[ADMIN SUPPORT] Status update failed:', e.message);
    res.status(500).json({ error: 'Ticket status update failed' });
  }
});

// Unified Telegram Bot admin proxy routes (reuses Railway tg-bot service cleanly server-side)
const TG_BOT_BASE = String(
  process.env.TG_BOT_URL ||
  (process.env.RAILWAY_SERVICE_TG_BOT_URL ? 'https://' + process.env.RAILWAY_SERVICE_TG_BOT_URL : 'https://tg-bot-production-6a0d1da5.up.railway.app')
).replace(/\/+$/, '');
let tgAdminCookie = '';

async function refreshTgAdminCookie() {
  const password = process.env.TG_ADMIN_PASSWORD || process.env.ADMIN_PASSWORD || '';
  if (!password) throw new Error('Telegram admin password env not configured.');
  const r = await fetch(TG_BOT_BASE + '/api/admin/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password }),
    signal: AbortSignal.timeout(12000)
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || 'Telegram admin login failed');
  const setCookie = typeof r.headers.getSetCookie === 'function'
    ? r.headers.getSetCookie().join('; ')
    : (r.headers.get('set-cookie') || '');
  const m = /aaira_admin=[^;]+/.exec(setCookie);
  if (!m) throw new Error('Telegram admin cookie missing');
  tgAdminCookie = m[0];
  return tgAdminCookie;
}

async function tgProxyRequest(tgPath, method = 'GET', bodyObj = undefined) {
  if (!tgAdminCookie) await refreshTgAdminCookie();
  const doFetch = () => fetch(TG_BOT_BASE + tgPath, {
    method,
    headers: {
      cookie: tgAdminCookie,
      ...(bodyObj !== undefined ? { 'Content-Type': 'application/json' } : {})
    },
    body: bodyObj !== undefined ? JSON.stringify(bodyObj) : undefined,
    signal: AbortSignal.timeout(15000)
  });
  let r = await doFetch();
  if (r.status === 401) {
    tgAdminCookie = '';
    await refreshTgAdminCookie();
    r = await doFetch();
  }
  const d = await r.json().catch(() => ({}));
  return { status: r.status, data: d };
}

async function handleTgProxy(req, res, tgPath, method = 'GET') {
  try {
    const out = await tgProxyRequest(tgPath, method, method === 'POST' ? (req.body || {}) : undefined);
    res.status(out.status).json(out.data);
  } catch (e) {
    console.error('[ADMIN TG PROXY]', tgPath, e.message);
    res.status(502).json({ error: e.message || 'Telegram bot admin unreachable' });
  }
}

router.get('/admin/api/tg/health', requireAdmin, (req, res) => handleTgProxy(req, res, '/api/health', 'GET'));
router.get('/admin/api/tg/users', requireAdmin, (req, res) => {
  const q = encodeURIComponent(String(req.query.q || ''));
  const f = encodeURIComponent(String(req.query.filter || 'all'));
  return handleTgProxy(req, res, `/api/admin/users?q=${q}&filter=${f}`, 'GET');
});
router.post('/admin/api/tg/provision', requireAdmin, async (req, res) => {
  try {
    const phone = cleanPhone(req.body.phone);
    if (!/^\d{10,15}$/.test(phone)) return res.status(400).json({ error: 'Valid user phone required' });
    const ssoSecret = String(process.env.AAIRA_SSO_SECRET || '').trim();
    if (ssoSecret.length < 32) return res.status(503).json({ error: 'AAIRA_SSO_SECRET missing' });
    const normPhone = phone.length === 10 ? '91' + phone : phone;
    const setRes = await db.execute({ sql: 'SELECT display_name FROM aaira_account_settings WHERE phone = ?', args: [normPhone] }).catch(() => ({ rows: [] }));
    const displayName = String(setRes.rows[0]?.display_name || 'VIHUHUHU').trim().slice(0, 40) || 'VIHUHUHU';
    const ts = String(Date.now());
    const sig = crypto.createHmac('sha256', ssoSecret).update(`${ts}:${normPhone}:${displayName}`).digest('hex');
    const r = await fetch(TG_BOT_BASE + '/api/sso/bridge', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-aaira-sso-ts': ts, 'x-aaira-sso-sig': sig },
      body: JSON.stringify({ phone: normPhone, displayName }),
      signal: AbortSignal.timeout(15000)
    });
    const d = await r.json().catch(() => ({}));
    return res.status(r.status).json(d);
  } catch (e) {
    res.status(502).json({ error: e.message || 'Telegram provision failed' });
  }
});
router.post('/admin/api/tg/user/toggle', requireAdmin, (req, res) => handleTgProxy(req, res, '/api/admin/user/toggle', 'POST'));
router.post('/admin/api/tg/user/reconnect', requireAdmin, (req, res) => handleTgProxy(req, res, '/api/admin/user/reconnect', 'POST'));
router.post('/admin/api/tg/user/disconnect', requireAdmin, (req, res) => handleTgProxy(req, res, '/api/admin/user/disconnect', 'POST'));
router.post('/admin/api/tg/user/display-name', requireAdmin, (req, res) => handleTgProxy(req, res, '/api/admin/user/display-name', 'POST'));
router.get('/admin/api/tg/user/chats/:userId', requireAdmin, (req, res) => handleTgProxy(req, res, `/api/admin/user/chats/${encodeURIComponent(req.params.userId)}`, 'GET'));
router.post('/admin/api/tg/user/reset-password', requireAdmin, (req, res) => handleTgProxy(req, res, '/api/admin/user/reset-password', 'POST'));
router.post('/admin/api/tg/user/delete', requireAdmin, (req, res) => handleTgProxy(req, res, '/api/admin/user/delete', 'POST'));
router.post('/admin/api/tg/master', requireAdmin, (req, res) => handleTgProxy(req, res, '/api/admin/master', 'POST'));
router.get('/admin/api/tg/support/tickets', requireAdmin, (req, res) => handleTgProxy(req, res, '/api/admin/support/tickets', 'GET'));
router.post('/admin/api/tg/support/reply/:id', requireAdmin, (req, res) => handleTgProxy(req, res, `/api/admin/support/reply/${encodeURIComponent(req.params.id)}`, 'POST'));
router.post('/admin/api/tg/support/status', requireAdmin, (req, res) => handleTgProxy(req, res, '/api/admin/support/status', 'POST'));
router.post('/admin/api/tg/support/delete', requireAdmin, (req, res) => handleTgProxy(req, res, '/api/admin/support/delete', 'POST'));

router.isBlocked = isBlocked;
module.exports = router;
