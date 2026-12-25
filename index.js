require('dotenv').config();

process.on('uncaughtException', (err) => {
  console.error('[UNCAUGHT EXCEPTION]', err?.message || err);
});
process.on('unhandledRejection', (reason) => {
  console.error('[UNHANDLED REJECTION]', reason?.message || reason);
});

const express = require('express');
const { default: makeWASocket, DisconnectReason, fetchLatestWaWebVersion, downloadMediaMessage, Browsers, BufferJSON, jidNormalizedUser } = require('@whiskeysockets/baileys');
const { useSupabaseAuthState, clearSessionCache } = require('./supabaseAuth');
const { canonicalPhone } = require('./aairaAuth');
const pino = require('pino');
const http = require('http');

const app = express();
const server = http.createServer(app);
const PORT = process.env.PORT || 3000;

app.use('/api/live-chat/send-photo', express.json({ limit: '7mb' }));
app.use('/api/tg/telegram/send-photo', express.json({ limit: '7mb' }));
app.use(express.json());
app.use(express.urlencoded({ extended: false }));
const { db, initDb, getUserDb, initUserDb } = require('./db');
const adminRouter = require('./adminRouter');
app.use(adminRouter);
async function rejectBlockedAccount(req,res,next){try{const phone=canonicalPhone(req.body.phone);if(phone&&await adminRouter.isBlocked(phone))return res.status(403).json({error:'This AAIRA account has been blocked by admin.'});next();}catch(e){console.error('[ADMIN] Block check failed:',e.message);res.status(503).json({error:'Account access check unavailable.'});}}
app.use('/api/auth/register',rejectBlockedAccount);
app.use('/api/auth/login',rejectBlockedAccount);
// Serve dashboard background assets explicitly (the dashboard HTML is inline).
app.get('/background.jpg',(req,res)=>res.sendFile(require('path').join(__dirname,'background.jpg')));
app.get('/anime-bg.jpg',(req,res)=>res.sendFile(require('path').join(__dirname,'anime-bg.jpg')));
app.get('/background.svg',(req,res)=>res.type('image/svg+xml').sendFile(require('path').join(__dirname,'background.svg')));

let currentDashboardOwnerPhone = null;
const liveChatBuffers=new Map(),liveChatListeners=new Map(),liveContactNames=new Map(),liveWhatsAppNames=new Map(),liveContactNumbers=new Map(),lidToPhoneJid=new Map();
const waMediaCache = new Map();
const waRawMediaMsgs = new Map();
const waMediaInFlight = new Map();
const waLoggedMedia404 = new Set();
const waMediaDir = require('path').join(process.env.DATA_DIR || process.env.RAILWAY_VOLUME_MOUNT_PATH || require('path').join(__dirname, 'data'), 'media');
const fsPromises = require('fs').promises;

function safeMediaName(v) {
  return String(v || '').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
}

function unwrapWaMessage(message) {
  let m = message || null;
  for (let i = 0; i < 6 && m; i++) {
    if (m.ephemeralMessage?.message) m = m.ephemeralMessage.message;
    else if (m.viewOnceMessage?.message) m = m.viewOnceMessage.message;
    else if (m.viewOnceMessageV2?.message) m = m.viewOnceMessageV2.message;
    else if (m.viewOnceMessageV2Extension?.message) m = m.viewOnceMessageV2Extension.message;
    else if (m.documentWithCaptionMessage?.message) m = m.documentWithCaptionMessage.message;
    else if (m.deviceSentMessage?.message) m = m.deviceSentMessage.message;
    else if (m.botInvokeMessage?.message) m = m.botInvokeMessage.message;
    else if (m.associatedChildMessage?.message) m = m.associatedChildMessage.message;
    else if (m.editedMessage?.message?.protocolMessage?.editedMessage) m = m.editedMessage.message.protocolMessage.editedMessage;
    else if (m.editedMessage?.message) m = m.editedMessage.message;
    else break;
  }
  return m;
}

function notifyLiveChatRefresh(owner, jid = '') {
  for (const fn of liveChatListeners.get(owner) || []) {
    try { fn({ __event: 'refresh', jid }); } catch {}
  }
}

function isWaViewOnceMessage(message) {
  if (!message) return false;
  if (message.viewOnceMessage || message.viewOnceMessageV2 || message.viewOnceMessageV2Extension) return true;
  const unwrapped = unwrapWaMessage(message);
  return Boolean(
    unwrapped?.imageMessage?.viewOnce ||
    unwrapped?.videoMessage?.viewOnce ||
    unwrapped?.audioMessage?.viewOnce
  );
}

const MAX_WA_MEDIA_BYTES = 12 * 1024 * 1024;
const MAX_WA_RAM_CACHE_BYTES = 4 * 1024 * 1024;
const MAX_WA_MEDIA_DIR_BYTES = 240 * 1024 * 1024;
const TARGET_WA_MEDIA_DIR_BYTES = 190 * 1024 * 1024;

let waPruneRunning = false;
async function pruneWaMediaStorage(maxBytes = MAX_WA_MEDIA_DIR_BYTES, targetBytes = TARGET_WA_MEDIA_DIR_BYTES) {
  if (waPruneRunning) return { freedBytes: 0, deleted: 0 };
  waPruneRunning = true;
  try {
    const pathMod = require('path');
    const files = [];
    let total = 0;
    async function walk(dir) {
      let entries = [];
      try { entries = await fsPromises.readdir(dir, { withFileTypes: true }); } catch { return; }
      for (const ent of entries) {
        const full = pathMod.join(dir, ent.name);
        if (ent.isDirectory()) await walk(full);
        else if (ent.isFile()) {
          try {
            const st = await fsPromises.stat(full);
            total += st.size;
            files.push({ full, size: st.size, mtimeMs: st.mtimeMs });
          } catch {}
        }
      }
    }
    await walk(waMediaDir);
    if (total <= maxBytes) return { totalBytes: total, freedBytes: 0, deleted: 0 };
    files.sort((a, b) => a.mtimeMs - b.mtimeMs);
    let freed = 0;
    let deleted = 0;
    for (const f of files) {
      if (total - freed <= targetBytes) break;
      try {
        await fsPromises.unlink(f.full);
        freed += f.size;
        deleted++;
      } catch {}
    }
    console.log(`[STORAGE] Pruned ${deleted} old WA media files, freed ${(freed / 1048576).toFixed(1)} MB (remaining ~${((total - freed) / 1048576).toFixed(1)} MB)`);
    return { totalBytes: total - freed, freedBytes: freed, deleted };
  } finally {
    waPruneRunning = false;
  }
}

function getWaMediaDescriptor(message) {
  const m = unwrapWaMessage(message);
  if (!m) return null;
  if (m.imageMessage) {
    return { kind: 'image', msgObj: m.imageMessage, mime: String(m.imageMessage.mimetype || 'image/jpeg').split(';')[0] };
  }
  if (m.videoMessage) {
    return { kind: 'video', msgObj: m.videoMessage, mime: String(m.videoMessage.mimetype || 'video/mp4').split(';')[0] };
  }
  if (m.documentMessage && String(m.documentMessage.mimetype || '').toLowerCase().startsWith('image/')) {
    return { kind: 'image', msgObj: m.documentMessage, mime: String(m.documentMessage.mimetype || 'image/jpeg').split(';')[0] };
  }
  if (m.documentMessage && String(m.documentMessage.mimetype || '').toLowerCase().startsWith('video/')) {
    return { kind: 'video', msgObj: m.documentMessage, mime: String(m.documentMessage.mimetype || 'video/mp4').split(';')[0] };
  }
  if (m.stickerMessage) {
    return { kind: 'image', isSticker: true, msgObj: m.stickerMessage, mime: String(m.stickerMessage.mimetype || 'image/webp').split(';')[0] };
  }
  if (m.audioMessage) {
    return { kind: 'audio', isPtt: !!m.audioMessage.ptt, msgObj: m.audioMessage, mime: String(m.audioMessage.mimetype || 'audio/ogg').split(';')[0] };
  }
  if (m.documentMessage) {
    return { kind: 'document', fileName: String(m.documentMessage.fileName || 'file').slice(0, 120), msgObj: m.documentMessage, mime: String(m.documentMessage.mimetype || 'application/octet-stream').split(';')[0] };
  }
  return null;
}

function getWaPhotoDescriptor(message) {
  const desc = getWaMediaDescriptor(message);
  return desc?.kind === 'image' ? desc : null;
}

function getWaImageMessage(message) {
  return getWaPhotoDescriptor(message)?.msgObj || null;
}

function cacheWaMedia(owner, msgId, mime, buffer, skipDisk = false, isThumb = false) {
  if (!owner || !msgId || !buffer?.length || buffer.length > MAX_WA_MEDIA_BYTES) return;
  const k = `${owner}:${msgId}`;
  const cleanMime = String(mime || 'image/jpeg').split(';')[0];
  const buf = Buffer.from(buffer);
  const existing = waMediaCache.get(k);
  if (isThumb && existing && !existing.isThumb && existing.buffer?.length) return;
  if (buf.length <= MAX_WA_RAM_CACHE_BYTES) {
    waMediaCache.set(k, { mime: cleanMime, buffer: buf, isThumb: !!isThumb });
    if (waMediaCache.size > 60) {
      waMediaCache.delete(waMediaCache.keys().next().value);
    }
  }
  if (skipDisk) return;
  const dir = require('path').join(waMediaDir, safeMediaName(owner));
  const base = safeMediaName(msgId);
  const binName = isThumb ? base + '.thumb.bin' : base + '.bin';
  const mimeName = isThumb ? base + '.thumb.mime' : base + '.mime';
  fsPromises.mkdir(dir, { recursive: true })
    .then(() => Promise.all([
      fsPromises.writeFile(require('path').join(dir, binName), buf),
      fsPromises.writeFile(require('path').join(dir, mimeName), cleanMime)
    ]))
    .catch(() => {});
}

async function readWaMediaFromDisk(owner, msgId, allowThumb = true) {
  const dir = require('path').join(waMediaDir, safeMediaName(owner));
  const base = safeMediaName(msgId);
  try {
    const [buffer, mime] = await Promise.all([
      fsPromises.readFile(require('path').join(dir, base + '.bin')),
      fsPromises.readFile(require('path').join(dir, base + '.mime'), 'utf8').catch(() => 'image/jpeg')
    ]);
    return { buffer, mime: String(mime || 'image/jpeg').trim() || 'image/jpeg', isThumb: false };
  } catch {}
  if (!allowThumb) return null;
  try {
    const [buffer, mime] = await Promise.all([
      fsPromises.readFile(require('path').join(dir, base + '.thumb.bin')),
      fsPromises.readFile(require('path').join(dir, base + '.thumb.mime'), 'utf8').catch(() => 'image/jpeg')
    ]);
    return { buffer, mime: String(mime || 'image/jpeg').trim() || 'image/jpeg', isThumb: true };
  } catch {
    return null;
  }
}

function storeRawWaMediaMsg(owner, msgId, rawMsg) {
  if (!owner || !msgId || !rawMsg) return;
  const k = `${owner}:${msgId}`;
  waRawMediaMsgs.set(k, rawMsg);
  if (waRawMediaMsgs.size > 1500) {
    waRawMediaMsgs.delete(waRawMediaMsgs.keys().next().value);
  }
  try {
    const dir = require('path').join(waMediaDir, safeMediaName(owner));
    const file = require('path').join(dir, safeMediaName(msgId) + '.msg.json');
    const slim = { key: rawMsg.key, message: rawMsg.message };
    fsPromises.mkdir(dir, { recursive: true })
      .then(() => fsPromises.writeFile(file, JSON.stringify(slim, BufferJSON.replacer)))
      .catch(() => {});
  } catch {}
}

async function readRawWaMediaFromDisk(owner, msgId) {
  try {
    const file = require('path').join(waMediaDir, safeMediaName(owner), safeMediaName(msgId) + '.msg.json');
    const txt = await fsPromises.readFile(file, 'utf8');
    return JSON.parse(txt, BufferJSON.reviver);
  } catch {
    return null;
  }
}

function extractWaThumbnailBuffer(msgObj) {
  const thumb = msgObj?.jpegThumbnail;
  if (!thumb) return null;
  if (Buffer.isBuffer(thumb) || thumb instanceof Uint8Array) {
    const b = Buffer.from(thumb);
    return b.length ? b : null;
  }
  if (typeof thumb === 'string' && thumb.length > 0) {
    const b = Buffer.from(thumb, 'base64');
    return b.length ? b : null;
  }
  return null;
}

async function resolveAndCacheWaMedia(owner, msgId, rawMsg, socket) {
  const cacheKey = `${owner}:${msgId}`;
  const mem = waMediaCache.get(cacheKey);
  if (mem?.buffer?.length && !mem.isThumb) return mem;
  const diskFull = await readWaMediaFromDisk(owner, msgId, false);
  if (diskFull?.buffer?.length) {
    if (diskFull.buffer.length <= MAX_WA_RAM_CACHE_BYTES) {
      waMediaCache.set(cacheKey, diskFull);
      if (waMediaCache.size > 60) waMediaCache.delete(waMediaCache.keys().next().value);
    }
    return diskFull;
  }
  const sourceMsg = rawMsg || waRawMediaMsgs.get(cacheKey) || await readRawWaMediaFromDisk(owner, msgId);
  const desc = getWaMediaDescriptor(sourceMsg?.message);
  if (sourceMsg && desc) {
    if (waMediaInFlight.has(cacheKey)) return waMediaInFlight.get(cacheKey);

    const task = (async () => {
      try {
        const unwrapped = unwrapWaMessage(sourceMsg.message);
        const ctx = socket && typeof socket.updateMediaMessage === 'function'
          ? { logger: pino({ level: 'warn' }), reuploadRequest: socket.updateMediaMessage }
          : undefined;
        const buf = await downloadMediaMessage({ ...sourceMsg, message: unwrapped }, 'buffer', {}, ctx);
        if (buf && buf.length && buf.length <= MAX_WA_MEDIA_BYTES) {
          cacheWaMedia(owner, msgId, desc.mime, buf, false, false);
          return { mime: desc.mime, buffer: Buffer.from(buf), isThumb: false };
        }
      } catch (e) {
        console.warn('[LIVE CHAT] Full media download failed for', msgId, ':', e?.message || e);
      }
      if (mem?.buffer?.length) return mem;
      const thumbBuf = extractWaThumbnailBuffer(desc.msgObj);
      if (thumbBuf) {
        cacheWaMedia(owner, msgId, 'image/jpeg', thumbBuf, false, true);
        return { mime: 'image/jpeg', buffer: thumbBuf, isThumb: true };
      }
      return await readWaMediaFromDisk(owner, msgId, true);
    })().finally(() => waMediaInFlight.delete(cacheKey));

    waMediaInFlight.set(cacheKey, task);
    return task;
  }
  if (mem?.buffer?.length) return mem;
  const diskAny = await readWaMediaFromDisk(owner, msgId, true);
  if (diskAny?.buffer?.length) {
    waMediaCache.set(cacheKey, diskAny);
    return diskAny;
  }
  return null;
}
const liveChatSaveTimers = new Map();
const liveChatTrimTimers = new Map();
const liveChatIdMaps = new Map();
function getLiveChatIdMap(owner) {
  let map = liveChatIdMaps.get(owner);
  if (!map) {
    map = new Map();
    const buf = liveChatBuffers.get(owner) || [];
    for (const x of buf) {
      if (x && x.id) map.set(x.id, x);
    }
    liveChatIdMaps.set(owner, map);
  }
  return map;
}
function trimLiveChatBufferNow(owner) {
  let b = liveChatBuffers.get(owner);
  if (!b || !b.length) return;
  const counts = new Map();
  const latestByJid = new Map();
  for (let i = b.length - 1; i >= 0; i--) {
    const x = b[i];
    if (!x?.jid) continue;
    const prev = latestByJid.get(x.jid) || 0;
    if ((Number(x.timestamp) || 0) > prev) latestByJid.set(x.jid, Number(x.timestamp) || 0);
  }
  const keepJids = new Set([...latestByJid.entries()].sort((a, c) => c[1] - a[1]).slice(0, 2500).map(e => e[0]));
  const keptRev = [];
  for (let i = b.length - 1; i >= 0; i--) {
    const x = b[i];
    if (!x?.jid || !keepJids.has(x.jid)) continue;
    const cnt = counts.get(x.jid) || 0;
    if (cnt >= 1500) continue;
    counts.set(x.jid, cnt + 1);
    keptRev.push(x);
    if (keptRev.length >= 60000) break;
  }
  keptRev.reverse();
  if (keptRev.length !== b.length) {
    liveChatBuffers.set(owner, keptRev);
    const idMap = new Map();
    for (const x of keptRev) { if (x?.id) idMap.set(x.id, x); }
    liveChatIdMaps.set(owner, idMap);
  }
}
function scheduleTrimLiveChatBuffer(owner) {
  if (liveChatTrimTimers.has(owner)) return;
  const timer = setTimeout(() => {
    liveChatTrimTimers.delete(owner);
    trimLiveChatBufferNow(owner);
  }, 8000);
  if (timer.unref) timer.unref();
  liveChatTrimTimers.set(owner, timer);
}
function scheduleSaveLiveChatBuffer(owner) {
  if (liveChatSaveTimers.has(owner)) return;
  const timer = setTimeout(() => {
    liveChatSaveTimers.delete(owner);
    const b = liveChatBuffers.get(owner);
    if (b) {
      aairaAuth.saveLiveChatBuffer(owner, b.slice()).catch(e => console.error('[LIVE CHAT] Persistent save failed:', e.message));
    }
  }, 3500);
  liveChatSaveTimers.set(owner, timer);
}

function registerJidPair(primary,alternate){const p=String(primary||'').replace(/:\d+@/, '@'),a=String(alternate||'').replace(/:\d+@/, '@');if(p.endsWith('@lid')&&a.endsWith('@s.whatsapp.net'))lidToPhoneJid.set(p,a);else if(a.endsWith('@lid')&&p.endsWith('@s.whatsapp.net'))lidToPhoneJid.set(a,p);}
function preferredContactJid(primary,alternate){registerJidPair(primary,alternate);const p=String(primary||'').replace(/:\d+@/, '@'),a=String(alternate||'').replace(/:\d+@/, '@');const pn=/^\d{8,15}@s\.whatsapp\.net$/;if(pn.test(p))return p;if(pn.test(a))return a;if(p&&lidToPhoneJid.has(p))return lidToPhoneJid.get(p);if(a&&lidToPhoneJid.has(a))return lidToPhoneJid.get(a);return p||a||'';}
function liveMessageText(message){const m=unwrapWaMessage(message)||{};const t=m.conversation||m.extendedTextMessage?.text||m.imageMessage?.caption||m.videoMessage?.caption||m.documentMessage?.caption||m.buttonsResponseMessage?.selectedDisplayText||m.listResponseMessage?.title||m.templateButtonReplyMessage?.selectedDisplayText||m.pollCreationMessage?.name||m.pollCreationMessageV3?.name||m.locationMessage?.name||m.locationMessage?.address||m.contactMessage?.displayName||m.contactsArrayMessage?.displayName;if(t)return String(t);if(m.imageMessage)return '🖼️ Image'+(m.imageMessage.caption?' — '+m.imageMessage.caption:'');if(m.documentMessage&&String(m.documentMessage.mimetype||'').toLowerCase().startsWith('image/'))return '🖼️ Image'+(m.documentMessage.fileName?' — '+m.documentMessage.fileName:'');if(m.videoMessage)return '🎥 Video'+(m.videoMessage.caption?' — '+m.videoMessage.caption:'');if(m.audioMessage)return m.audioMessage.ptt?'🎤 Voice message':'🔊 Audio message';if(m.stickerMessage)return '🎭 Sticker';if(m.documentMessage)return '📎 Document: '+(m.documentMessage.fileName||'file');if(m.locationMessage)return '📍 Location';if(m.liveLocationMessage)return '📍 Live location';if(m.contactMessage||m.contactsArrayMessage)return '👤 Contact card';if(m.reactionMessage)return '😊 Reaction: '+(m.reactionMessage.text||'');if(m.pollUpdateMessage)return '📊 Poll vote';if(m.protocolMessage)return '';return '';}
function isRealSavedName(name){if(!name)return false;const s=String(name).replace(/[\u200E\u200F\u202A-\u202E]/g,'').trim();if(!s)return false;if(/^[\s\u200B-\u200D\uFEFF\u3164\uFFA0]+$/.test(s))return false;if(/^(whatsapp\s*(contact|user)|none|nõne|null|undefined|unknown|sender)$/i.test(s))return false;if(/^\+?\d{8,16}$/.test(s.replace(/[\s\-()]+/g,'')))return false;return true;}
function normalizeNameKey(name){
  return String(name||'').replace(/[\u200B-\u200F\u202A-\u202E\uFEFF\u3164\uFFA0]/g,'').replace(/\s+/g,' ').trim().toLowerCase();
}
function isOwnerSelfName(owner,name){
  const nk=normalizeNameKey(name);
  if(!nk)return false;
  const socket=accountSockets.get(canonicalPhone(owner));
  const candidates=[
    socket?.user?.name,
    socket?.user?.notify,
    socket?.authState?.creds?.me?.name,
    ...(waKnownOwnerNames.get(canonicalPhone(owner))||[])
  ];
  for(const c of candidates){
    const ck=normalizeNameKey(c);
    if(ck&&ck.length>=2&&ck===nk)return true;
  }
  return false;
}
const waKnownOwnerNames=new Map();
function getResolvedWaName(owner,jid,altJid,fallback){
  const savedMap=liveContactNames.get(owner);
  const waMap=liveWhatsAppNames.get(owner);
  const isSelf=jid===`${canonicalPhone(owner)}@s.whatsapp.net`;
  const clean=v=>String(v||'').replace(/[\u200E\u200F\u202A-\u202E]/g,'').trim();
  const ok=v=>isRealSavedName(v)&&(isSelf||!isOwnerSelfName(owner,v));
  const s1=savedMap?.get(jid)||savedMap?.get(altJid)||'';
  if(ok(s1))return clean(s1);
  const s2=waMap?.get(jid)||waMap?.get(altJid)||'';
  if(ok(s2))return clean(s2);
  if(ok(fallback))return clean(fallback);
  return '';
}
function scrubOwnerNameFromChats(owner,socket){
  owner=canonicalPhone(owner);
  if(!owner)return 0;
  const selfJid=`${owner}@s.whatsapp.net`;
  const known=waKnownOwnerNames.get(owner)||new Set();
  for(const c of [socket?.user?.name,socket?.user?.notify,socket?.authState?.creds?.me?.name]){
    const clean=String(c||'').replace(/[\u200B-\u200F\u202A-\u202E\uFEFF]/g,'').trim();
    if(clean&&clean.length>=2)known.add(clean);
  }
  // Heuristic: if the exact same name appears on >=3 different personal JIDs solely from our old fromMe pushName bug, mark it as owner name
  const nameToJids=new Map();
  const buf=liveChatBuffers.get(owner)||[];
  for(const x of buf){
    if(!x?.jid||x.jid.endsWith('@g.us')||x.jid===selfJid||!isRealSavedName(x.contactName))continue;
    const nk=normalizeNameKey(x.contactName);
    if(!nk)continue;
    let set=nameToJids.get(nk);
    if(!set){set=new Set();nameToJids.set(nk,set);}
    set.add(lidToPhoneJid.get(x.jid)||x.jid);
  }
  const fromMeOnlyNames=new Set();
  for(const [nk,jids] of nameToJids.entries()){
    if(jids.size>=3){
      fromMeOnlyNames.add(nk);
    }
  }
  const isPoisoned=(jid,nm)=>{
    if(!jid||jid.endsWith('@g.us')||jid===selfJid)return false;
    const nk=normalizeNameKey(nm);
    if(!nk)return false;
    return isOwnerSelfName(owner,nm)||fromMeOnlyNames.has(nk);
  };
  let scrubbed=0;
  const savedMap=liveContactNames.get(owner);
  if(savedMap){
    for(const [j,nm] of [...savedMap.entries()]){
      if(isPoisoned(j,nm)){savedMap.delete(j);scrubbed++;}
    }
  }
  const waMap=liveWhatsAppNames.get(owner);
  if(waMap){
    for(const [j,nm] of [...waMap.entries()]){
      if(isPoisoned(j,nm)){waMap.delete(j);scrubbed++;}
    }
  }
  let bufChanged=false;
  for(const x of buf){
    if(x?.contactName&&isPoisoned(x.jid,x.contactName)){
      x.contactName='';
      bufChanged=true;
      scrubbed++;
    }
  }
  waKnownOwnerNames.set(owner,known);
  if(scrubbed>0){
    console.log(`[WA NAMES] [${owner}] Scrubbed ${scrubbed} poisoned owner-name entries (ownerNames=${known.size}, multiJid=${fromMeOnlyNames.size})`);
    scheduleSaveWaContacts(owner);
    if(bufChanged)scheduleSaveLiveChatBuffer(owner);
    notifyLiveChatRefresh(owner);
  }
  return scrubbed;
}
function publishLiveChat(owner,item,opts){
  const silent=!!(opts&&opts.silent);
  if(!owner||!item?.jid)return;
  item.jid=String(item.jid).replace(/:\d+@/,'@');
  if(item.jid.endsWith('@lid')){
    if(lidToPhoneJid.has(item.jid)){
      item.jid=lidToPhoneJid.get(item.jid);
    }else if(item.phoneNumber&&/^\d{8,15}$/.test(item.phoneNumber)){
      const mapped=item.phoneNumber+'@s.whatsapp.net';
      lidToPhoneJid.set(item.jid,mapped);
      item.jid=mapped;
    }
  }
  let b=liveChatBuffers.get(owner);
  if(!b){b=[];liveChatBuffers.set(owner,b)}
  const idMap=getLiveChatIdMap(owner);
  const names=liveContactNames.get(owner)||new Map();
  liveContactNames.set(owner,names);
  const waNames=liveWhatsAppNames.get(owner)||new Map();
  liveWhatsAppNames.set(owner,waNames);
  const numbers=liveContactNumbers.get(owner)||new Map();
  liveContactNumbers.set(owner,numbers);

  const isGroup=item.jid.endsWith('@g.us');
  const isSelfChat=item.jid===`${canonicalPhone(owner)}@s.whatsapp.net`;
  const pnJid=/^(\d{8,15})@s\.whatsapp\.net$/.exec(item.jid);
  const suppliedNumber=String(item.phoneNumber||'').replace(/\D/g,'');
  const incomingNumber=isGroup?'':(pnJid?.[1]||(/^\d{8,15}$/.test(suppliedNumber)?suppliedNumber:''));
  if(incomingNumber)numbers.set(item.jid,incomingNumber);

  const cleanStr=v=>String(v||'').replace(/[\u200E\u200F\u202A-\u202E]/g,'').trim().slice(0,100);
  const rawSavedName=cleanStr(item.contactName);
  const rawWaName=cleanStr(item.whatsappName);
  const isGoodName=v=>Boolean(v)&&(isGroup||isRealSavedName(v))&&(isGroup||isSelfChat||!isOwnerSelfName(owner,v));

  let nameUpdated=false;
  const prevResolved=getResolvedWaName(owner,item.jid,item.jid,'');
  // 1) Saved phonebook name (contact.name / chat.name) — highest priority
  if(isGoodName(rawSavedName)&&!item.fromMe){
    if(names.get(item.jid)!==rawSavedName){names.set(item.jid,rawSavedName);nameUpdated=true;}
  }else if(isGroup&&rawSavedName&&names.get(item.jid)!==rawSavedName){
    names.set(item.jid,rawSavedName);nameUpdated=true;
  }
  // 2) Contact's own WhatsApp pushName / notify — ONLY from incoming (non-fromMe) events and never for groups
  if(!isGroup&&!item.fromMe&&isGoodName(rawWaName)){
    if(waNames.get(item.jid)!==rawWaName){waNames.set(item.jid,rawWaName);nameUpdated=true;}
  }

  const resolvedSavedName=getResolvedWaName(owner,item.jid,item.jid,'');
  if(nameUpdated&&resolvedSavedName&&resolvedSavedName!==prevResolved){
    let updatedAny=false;
    for(let i=b.length-1;i>=Math.max(0,b.length-3000);i--){
      const x=b[i];
      if(x.jid===item.jid&&x.contactName!==resolvedSavedName){
        x.contactName=resolvedSavedName;
        updatedAny=true;
      }
    }
    if(updatedAny){
      scheduleSaveLiveChatBuffer(owner);
    }
  }

  let cleanText=String(item.text||'').replace(/\u200B/g,'').trim();

  // Never create fake "💬 (Chat synced)" placeholder chats for contacts/chats without real messages.
  // Contact names, phone numbers, and LID mappings above have already been cached for real messages.
  if(!cleanText)return;

  const entry={
    id:item.id||require('crypto').randomUUID(),
    jid:item.jid,
    text:cleanText.slice(0,4000),
    contactName:resolvedSavedName,
    phoneNumber:incomingNumber||numbers.get(item.jid)||'',
    fromMe:!!item.fromMe,
    ...(item.hasPhoto?{hasPhoto:true}:{}),
    ...(item.hasVideo?{hasVideo:true}:{}),
    ...(item.hasAudio?{hasAudio:true}:{}),
    ...(item.hasDoc?{hasDoc:true}:{}),
    ...(item.docName?{docName:String(item.docName).slice(0,120)}:{}),
    ...(item.isSticker?{isSticker:true}:{}),
    ...(item.isViewOnce?{isViewOnce:true}:{}),
    ...(item.isDeleted?{isDeleted:true}:{}),
    ...(item.editedFrom?{editedFrom:String(item.editedFrom).slice(0,2000)}:{}),
    timestamp:Number(item.timestamp)||Date.now(),
    isGroup
  };

  if(item.id){
    const existing=idMap.get(item.id);
    if(existing){
      let upd=false;
      if(entry.hasPhoto&&!existing.hasPhoto){existing.hasPhoto=true;upd=true;}
      if(entry.hasVideo&&!existing.hasVideo){existing.hasVideo=true;upd=true;}
      if(entry.hasAudio&&!existing.hasAudio){existing.hasAudio=true;upd=true;}
      if(entry.hasDoc&&!existing.hasDoc){existing.hasDoc=true;upd=true;}
      if(entry.docName&&!existing.docName){existing.docName=entry.docName;upd=true;}
      if(entry.isSticker&&!existing.isSticker){existing.isSticker=true;upd=true;}
      if(entry.isViewOnce&&!existing.isViewOnce){existing.isViewOnce=true;upd=true;}
      if(entry.isDeleted&&!existing.isDeleted){existing.isDeleted=true;existing.deletedAt=Date.now();upd=true;}
      if(entry.editedFrom&&!existing.editedFrom){existing.editedFrom=entry.editedFrom;upd=true;}
      if(upd)scheduleSaveLiveChatBuffer(owner);
      return;
    }
  }
  const scanStart=Math.max(0,b.length-60);
  for(let i=b.length-1;i>=scanStart;i--){
    const x=b[i];
    if(x&&x.jid===entry.jid&&x.fromMe===entry.fromMe&&x.text===entry.text&&Math.abs(Number(x.timestamp)-Number(entry.timestamp))<4000)return;
  }

  b.push(entry);
  idMap.set(entry.id,entry);

  if(b.length>62000){
    trimLiveChatBufferNow(owner);
  }else if(b.length%250===0){
    scheduleTrimLiveChatBuffer(owner);
  }
  scheduleSaveLiveChatBuffer(owner);
  if(!silent){
    for(const fn of liveChatListeners.get(owner)||[]){try{fn(entry)}catch{}}
  }
}

function markWaMessageDeleted(owner, targetId, targetJid) {
  if (!owner || !targetId) return false;
  const b = liveChatBuffers.get(owner);
  if (!b) return false;
  let changed = false;
  for (const x of b) {
    if (x.id === targetId && !x.isDeleted) {
      x.isDeleted = true;
      x.deletedAt = Date.now();
      changed = true;
    }
  }
  if (changed) {
    scheduleSaveLiveChatBuffer(owner);
    notifyLiveChatRefresh(owner, targetJid || '');
  }
  return changed;
}

function markWaMessageEdited(owner, targetId, targetJid, newText) {
  if (!owner || !targetId) return false;
  const cleanNew = String(newText || '').replace(/\u200B/g, '').trim();
  if (!cleanNew) return false;
  const b = liveChatBuffers.get(owner);
  if (!b) return false;
  let changed = false;
  for (const x of b) {
    if (x.id === targetId && x.text !== cleanNew) {
      if (!x.editedFrom && x.text) x.editedFrom = x.text;
      x.text = cleanNew.slice(0, 4000);
      x.isEdited = true;
      x.editedAt = Date.now();
      changed = true;
    }
  }
  if (changed) {
    scheduleSaveLiveChatBuffer(owner);
    notifyLiveChatRefresh(owner, targetJid || '');
  }
  return changed;
}

function markWaChatDeleted(owner, targetJid) {
  if (!owner || !targetJid) return false;
  const cleanJid = String(targetJid).replace(/:\d+@/, '@');
  const resolved = lidToPhoneJid.get(cleanJid) || cleanJid;
  const b = liveChatBuffers.get(owner);
  if (!b) return false;
  let changed = false;
  for (const x of b) {
    if ((x.jid === cleanJid || x.jid === resolved) && !x.chatDeleted) {
      x.chatDeleted = true;
      changed = true;
    }
  }
  if (changed) {
    scheduleSaveLiveChatBuffer(owner);
    notifyLiveChatRefresh(owner, resolved);
  }
  return changed;
}

// Per-chat AI pause ("stop" / "start" by either sender or owner), persisted in account DB
const waPausedChatSets = new Map();
const waPausedChatLoaded = new Set();

function parseAairaPauseCommand(text) {
  const clean = String(text || '')
    .replace(/\u200B/g, '')
    .toLowerCase()
    .replace(/[.!?,;:]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return null;
  if (
    clean === 'stop' ||
    clean === '!stop' ||
    clean === '/stop' ||
    clean === '.stop' ||
    clean === 'aaira stop' ||
    clean === 'stop aaira'
  ) return 'stop';
  if (
    clean === 'start' ||
    clean === '!start' ||
    clean === '/start' ||
    clean === '.start' ||
    clean === 'resume' ||
    clean === '!resume' ||
    clean === '/resume' ||
    clean === 'aaira start' ||
    clean === 'start aaira'
  ) return 'start';
  return null;
}

async function ensureWaPausedLoaded(owner) {
  owner = canonicalPhone(owner);
  if (!owner) return new Set();
  if (waPausedChatLoaded.has(owner)) return waPausedChatSets.get(owner) || new Set();
  const set = new Set();
  try {
    await initUserDb(owner);
    const udb = getUserDb(owner);
    const r = await udb.execute({
      sql: "SELECT data FROM sessions WHERE session_id = ? AND key = 'paused_reply_chats'",
      args: ['account_' + owner]
    });
    const raw = r.rows?.[0]?.data;
    if (raw) {
      const arr = JSON.parse(raw);
      if (Array.isArray(arr)) {
        for (const j of arr) if (j) set.add(String(j));
      }
    }
  } catch {}
  waPausedChatSets.set(owner, set);
  waPausedChatLoaded.add(owner);
  return set;
}

async function saveWaPausedSet(owner, set) {
  owner = canonicalPhone(owner);
  try {
    await initUserDb(owner);
    const udb = getUserDb(owner);
    await udb.execute({
      sql: "INSERT INTO sessions (session_id, key, data) VALUES (?, 'paused_reply_chats', ?) ON CONFLICT(session_id, key) DO UPDATE SET data = excluded.data",
      args: ['account_' + owner, JSON.stringify([...set])]
    });
  } catch (e) {
    console.error('[WA PAUSE] Save failed:', e.message);
  }
}

async function setWaChatPaused(owner, jid, paused) {
  owner = canonicalPhone(owner);
  const cleanJid = String(jid || '').replace(/:\d+@/, '@');
  const resolved = lidToPhoneJid.get(cleanJid) || cleanJid;
  if (!owner || !resolved) return false;
  const set = await ensureWaPausedLoaded(owner);
  const changed = paused ? !set.has(resolved) : (set.has(resolved) || set.has(cleanJid));
  if (paused) {
    set.add(resolved);
    if (cleanJid !== resolved) set.add(cleanJid);
  } else {
    set.delete(resolved);
    set.delete(cleanJid);
  }
  waPausedChatSets.set(owner, set);
  if (changed) {
    await saveWaPausedSet(owner, set);
    notifyLiveChatRefresh(owner, resolved);
  }
  return changed;
}

async function isWaChatPaused(owner, jid) {
  owner = canonicalPhone(owner);
  const cleanJid = String(jid || '').replace(/:\d+@/, '@');
  const resolved = lidToPhoneJid.get(cleanJid) || cleanJid;
  const set = await ensureWaPausedLoaded(owner);
  return set.has(resolved) || set.has(cleanJid);
}

const dashboardHtml = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>AAIRA | WhatsApp &amp; Telegram Assistant</title>
<style>
*{box-sizing:border-box}
html,body{overflow-x:hidden}
body{margin:0;min-height:100vh;color:#f4f4f4;font-family:Arial,sans-serif;
background:linear-gradient(rgba(0,0,0,.30),rgba(0,0,0,.40)),url("/anime-bg.jpg") center center / cover no-repeat;background-color:#050505}
body:has(#authGate:target) #welcomeGate{display:none!important}#authGate:target{display:flex!important;visibility:visible!important;opacity:1!important;z-index:2147483647!important}body:before{content:"";position:fixed;inset:0;pointer-events:none;
background:linear-gradient(110deg,transparent 35%,rgba(255,255,255,.045) 50%,transparent 65%)}
.wrap{display:none;width:min(940px,94%);margin:30px auto}
header{text-align:center;padding:25px 10px}
.logo{font-size:38px;font-weight:900;letter-spacing:5px;text-shadow:0 0 18px #ddd}
.subtitle{color:#aaa;letter-spacing:2px;margin-top:8px}
.bot-switch-bar{display:flex;gap:10px;max-width:460px;margin:14px auto 8px}
.bot-switch-btn{flex:1;padding:12px 14px;font-size:14px;border:1px solid #555;border-radius:12px;background:rgba(10,10,12,.72);color:#ddd}
.bot-switch-btn.active-platform{background:rgba(16,185,129,0.22);border-color:#10b981;color:#6ee7b7;box-shadow:0 0 14px rgba(16,185,129,0.25)}
.tg-folder-btn{flex:1;padding:7px 9px;font-size:12px;margin:0}
.tg-folder-btn.active-folder{background:rgba(16,185,129,0.22);border-color:#10b981;color:#6ee7b7}
.pw-wrap{display:flex;gap:8px;align-items:center;margin:8px 0 12px}
.pw-wrap input{margin:0;flex:1;min-width:0}
.eye-btn{margin:0;min-width:48px;padding:12px 10px;font-size:15px}
.panel{background:rgba(15,15,15,.58);border:1px solid #555;border-radius:18px;
padding:22px;margin:16px 0;box-shadow:0 0 22px rgba(255,255,255,.06)}
h2{font-size:17px;letter-spacing:1.5px;margin:0 0 16px;color:#eee}
.status{display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap}
.pill{border:1px solid #777;border-radius:30px;padding:8px 14px;font-size:13px}
.green{color:#6ee7b7;border-color:#10b981;background:rgba(16,185,129,0.1)}.red{color:#999;border-color:#555}
input{width:100%;background:rgba(5,5,5,.58);color:white;border:1px solid #666;border-radius:10px;
padding:13px;margin:8px 0 12px;font-size:15px;outline:none}
input:focus{border-color:#eee;box-shadow:0 0 8px #777}
button{background:rgba(8,8,8,.58);color:#fff;border:1px solid #aaa;border-radius:10px;
padding:12px 16px;margin:4px;cursor:pointer;font-weight:bold;transition:.2s}
button:hover{background:#eee;color:#000;box-shadow:0 0 14px #aaa}
button:disabled{opacity:.45;cursor:not-allowed}
.row{display:flex;gap:10px;flex-wrap:wrap}.row button{flex:1}
.code{font-size:30px;letter-spacing:6px;text-align:center;padding:16px;color:#6ee7b7;
border:2px dashed #10b981;border-radius:14px;margin-top:14px;min-height:60px;background:#052e16;cursor:pointer;user-select:all;transition:all .2s}
.code:hover{background:#064e26;border-color:#34d399;box-shadow:0 0 16px rgba(16,185,129,0.3)}
.note{font-size:12px;color:#aaa;line-height:1.6}
.chat-layout{display:grid;grid-template-columns:minmax(140px,34%) 1fr;gap:12px;min-height:360px}.chat-contacts,.chat-messages{border:1px solid #444;border-radius:12px;padding:10px;min-width:0}.chat-contacts{max-height:480px;overflow-y:auto;background:rgba(8,8,8,0.65)}.chat-messages{display:flex;flex-direction:column;gap:10px;max-height:480px;overflow-y:auto;background:rgba(5,5,5,0.75);padding:14px}.chat-contacts::-webkit-scrollbar,.chat-messages::-webkit-scrollbar{width:6px}.chat-contacts::-webkit-scrollbar-thumb,.chat-messages::-webkit-scrollbar-thumb{background:#444;border-radius:3px}.bubble{max-width:85%;padding:10px 14px;border-radius:14px;white-space:pre-wrap;overflow-wrap:anywhere;font-size:14px;line-height:1.45}.bubble.in{align-self:flex-start;background:#202c33;color:#e9edef;border:1px solid #374151;border-bottom-left-radius:2px}.bubble.out{align-self:flex-end;background:#005c4b;color:#f0fdf4;border:1px solid #059669;border-bottom-right-radius:2px}.bot-tag{font-size:11px;font-weight:bold;color:#6ee7b7;margin-bottom:4px;display:flex;align-items:center;gap:4px}.message-time{font-size:10px;color:#a7f3d0;text-align:right;margin-top:5px;white-space:nowrap}.chat-compose{display:flex;gap:8px;margin-top:12px}.chat-compose input{margin:0;flex:1;min-width:0}
.chat-photo{display:block;max-width:240px;max-height:240px;width:100%;object-fit:cover;border-radius:10px;margin:4px 0 6px;cursor:zoom-in;border:1px solid rgba(255,255,255,.22);transition:transform .15s}
.chat-photo:hover{transform:scale(1.02);border-color:#10b981}
/* Authentic WhatsApp Web Dark Layout */
#liveChatPanel.wa-shell{width:min(1180px,98%);margin:12px auto;padding:0;overflow:hidden;border:1px solid #2a3942;border-radius:14px;background:#111b21;box-shadow:0 12px 42px rgba(0,0,0,.65)}
.wa-app{display:grid;grid-template-columns:360px 1fr;height:calc(100vh - 28px);min-height:560px;max-height:860px;background:#111b21}
.wa-sidebar{display:flex;flex-direction:column;border-right:1px solid #222e35;background:#111b21;min-width:0;overflow:hidden}
.wa-side-header{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:10px 12px;background:#202c33;border-bottom:1px solid #2a3942}
.wa-side-header h2{margin:0;font-size:15px;letter-spacing:.3px;color:#e9edef;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.wa-icon-btn{margin:0;padding:7px 10px;border-radius:9px;border:1px solid #2f3e46;background:#111b21;color:#aebac1;font-size:13px;font-weight:600;white-space:nowrap}
.wa-icon-btn:hover{background:#2a3942;color:#e9edef;box-shadow:none}
.wa-search-wrap{padding:8px 10px;background:#111b21;border-bottom:1px solid #222e35}
.wa-search-wrap input{margin:0;background:#202c33;border:1px solid #2a3942;border-radius:10px;padding:8px 12px;font-size:13px;color:#e9edef}
.wa-search-wrap input:focus{border-color:#00a884;box-shadow:none}
.wa-filter-row{display:flex;gap:6px;padding:8px 10px;border-bottom:1px solid #222e35;background:#111b21}
.wa-filter-btn{margin:0;flex:1;padding:6px 8px;font-size:12px;border-radius:16px;border:1px solid #2a3942;background:#202c33;color:#aebac1;font-weight:600}
.wa-filter-btn.active{background:rgba(0,168,132,.2);border-color:#00a884;color:#00e5b0}
.wa-filter-btn:hover{background:#2a3942;color:#fff;box-shadow:none}
.wa-contact-list{flex:1;overflow-y:auto;padding:4px 6px;background:#111b21;border:none;border-radius:0;max-height:none}
.wa-contact-row{display:flex;align-items:center;gap:11px;width:100%;margin:2px 0;padding:10px 10px;border:none;border-bottom:1px solid rgba(42,57,66,.55);border-radius:10px;background:transparent;text-align:left;cursor:pointer;color:#e9edef;font-weight:normal;transition:background .15s}
.wa-contact-row:hover{background:#202c33;color:#e9edef;box-shadow:none}
.wa-contact-row.active{background:#2a3942}
.wa-avatar-wrap{position:relative;width:42px;height:42px;flex-shrink:0}
.wa-avatar-wrap.sm{width:38px;height:38px}
.wa-avatar-wrap.xs{width:26px;height:26px}
.wa-avatar{width:42px;height:42px;border-radius:50%;display:flex;align-items:center;justify-content:center;font-weight:700;font-size:16px;color:#fff;flex-shrink:0;text-transform:uppercase;box-shadow:inset 0 0 0 1px rgba(255,255,255,.15);overflow:hidden;position:relative}
.wa-avatar.sm{width:38px;height:38px;font-size:15px}
.wa-avatar.xs{width:26px;height:26px;font-size:11px}
.wa-avatar-img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;border-radius:50%;display:block}
.wa-contact-meta{flex:1;min-width:0;display:flex;flex-direction:column;gap:3px}
.wa-chat-pane{display:flex;flex-direction:column;background:#0b141a;min-width:0;overflow:hidden}
.wa-chat-header{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px 14px;background:#202c33;border-bottom:1px solid #2a3942;min-height:62px}
.wa-wallpaper{flex:1;display:flex;flex-direction:column;gap:4px;overflow-y:auto;padding:14px 18px;border:none;border-radius:0;max-height:none;background-color:#0b141a;background-image:radial-gradient(rgba(134,150,160,.08) 1px,transparent 1px);background-size:20px 20px}
.wa-compose-bar{display:flex;align-items:center;gap:8px;margin:0;padding:10px 14px;background:#202c33;border-top:1px solid #2a3942}
.wa-compose-bar input{margin:0;flex:1;min-width:0;background:#2a3942;border:1px solid #35454f;border-radius:22px;padding:11px 16px;font-size:14px;color:#e9edef}
.wa-compose-bar input:focus{border-color:#00a884;box-shadow:none}
.wa-send-btn{margin:0;padding:10px 18px;border-radius:22px;border:none;background:#00a884;color:#0b141a;font-weight:700;font-size:13px}
.wa-send-btn:hover{background:#06cf9c;color:#0b141a;box-shadow:none}
.wa-mobile-back{display:none;margin:0;padding:6px 10px;border-radius:8px;border:1px solid #35454f;background:#111b21;color:#e9edef;font-size:15px}
.wa-pill-sm{font-size:10px;padding:2px 7px;border-radius:10px;font-weight:700;white-space:nowrap}
.wa-pill-stop{background:rgba(245,158,11,.18);border:1px solid #f59e0b;color:#fde68a}
.wa-pill-del{background:rgba(239,68,68,.18);border:1px solid #ef4444;color:#fca5a5}
.wa-online-dot{position:absolute;right:1px;bottom:1px;width:11px;height:11px;border-radius:50%;background:#22c55e;border:2px solid #111b21}
.wa-pres-drawer{background:#0f181e;border-bottom:1px solid #2a3942;padding:8px 10px;max-height:240px;overflow-y:auto;display:none}
.wa-pres-sec{font-size:10.5px;font-weight:700;letter-spacing:.4px;margin:4px 0 5px;color:#8696a0;text-transform:uppercase}
.wa-pres-row{display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;margin:3px 0;padding:7px 9px;border-radius:8px;border:1px solid #26353d;background:#18242b;color:#e9edef;text-align:left;cursor:pointer;font-size:12.5px}
.wa-pres-row:hover{background:#22323c;border-color:#00a884;box-shadow:none;color:#fff}
.wa-pres-btn{margin:0;padding:6px 9px;border-radius:9px;border:1px solid #22c55e;background:rgba(34,197,94,.14);color:#86efac;font-size:11.5px;font-weight:700;white-space:nowrap}
.wa-pres-btn:hover{background:rgba(34,197,94,.26);color:#fff;box-shadow:none}
@media(max-width:760px){
  #liveChatPanel.wa-shell{width:100%;margin:0;border-radius:0;border:none}
  .wa-app{grid-template-columns:1fr;height:100dvh;max-height:none;min-height:100vh}
  .wa-chat-pane{display:none}
  .wa-app.wa-mobile-chat-open .wa-sidebar{display:none}
  .wa-app.wa-mobile-chat-open .wa-chat-pane{display:flex}
  .wa-mobile-back{display:inline-flex;align-items:center}
  .wa-wallpaper{padding:10px 10px}
}
.wa-photo-modal{position:fixed;inset:0;z-index:2147483500;background:rgba(0,0,0,.85);display:none;align-items:center;justify-content:center;padding:18px}
.wa-photo-card{position:relative;width:min(760px,96%);background:rgba(12,12,14,.96);border:1px solid #555;border-radius:18px;padding:18px;text-align:center}
.wa-photo-img{max-width:100%;max-height:72vh;border-radius:12px;border:1px solid #444;object-fit:contain;background:#000}
@media(max-width:680px){
  .wrap{width:100%;padding:0 10px;margin:8px auto 22px}
  header{padding:14px 4px 8px}
  .logo{font-size:26px;letter-spacing:3px}
  .subtitle{font-size:10.5px;letter-spacing:1.2px;margin-top:4px}
  .bot-switch-bar{max-width:100%;gap:6px;margin:12px auto 6px}
  .bot-switch-btn{padding:10px 6px;font-size:12px;border-radius:10px;margin:0}
  .panel{padding:14px;margin:10px 0;border-radius:14px}
  h2{font-size:15px;letter-spacing:.7px;margin:0 0 10px}
  .status{font-size:13px;gap:6px}
  .pill{padding:5px 10px;font-size:11.5px}
  .row{gap:6px}
  .row button{padding:10px 8px;font-size:12.5px;min-width:0;margin:0}
  input,textarea,select{padding:10px 11px;font-size:14px}
  .code{font-size:24px;letter-spacing:4px;padding:12px}
  .chat-layout{grid-template-columns:1fr;min-height:auto;gap:8px}
  .chat-contacts{max-height:210px}
  .chat-messages{max-height:54vh;padding:10px}
  .bubble{max-width:90%;font-size:13.5px;padding:8px 11px}
  .chat-photo{max-width:100%;max-height:260px}
  .chat-compose{gap:6px;margin-top:8px}
  .chat-compose button{padding:10px 11px;font-size:12.5px;margin:0}
  .tg-folder-btn{font-size:11px;padding:7px 4px}
  .wa-photo-card{padding:12px}
}
pre{white-space:pre-wrap;color:#ddd;font-size:13px}
footer{text-align:center;color:#777;padding:20px;font-size:12px}
</style>
</head>
<body>
<section id="welcomeGate" style="position:fixed;inset:0;z-index:100;background:linear-gradient(rgba(0,0,0,.48),rgba(0,0,0,.68)),url('/anime-bg.jpg') center center / cover no-repeat;display:flex;align-items:center;justify-content:center;padding:18px"><div class="panel" style="width:min(440px,100%);margin:0;text-align:center"><div class="logo" style="font-size:30px;letter-spacing:3px">VIHUHUHU KA</div><h2 style="font-size:25px;margin:12px 0;text-shadow:0 0 14px #ddd">✦ AAIRA BOT ✦</h2><p class="note" style="font-size:14px">WELCOME TO AAIRA WHATSAPP BOT</p><a id="welcomeStartButton" href="#authGate" role="button" style="display:block;background:rgba(8,8,8,.58);color:#fff;border:1px solid #aaa;border-radius:10px;padding:12px 16px;margin:18px 4px 4px;cursor:pointer;font-weight:bold;text-decoration:none;font-size:16px;width:100%">✨ START / REGISTER</a></div></section>
<section id="authGate" style="position:fixed;inset:0;z-index:99;background:linear-gradient(rgba(0,0,0,.48),rgba(0,0,0,.62)),url('/anime-bg.jpg') center center / cover no-repeat;display:none;align-items:center;justify-content:center;padding:18px"><div class="panel" style="width:min(440px,100%);margin:0"><h2>🔐 AAIRA ACCOUNT</h2><p class="note">Mobile number aur password se login karein ya account banayein.</p><label>Mobile number (10 digit ya country code ke saath)</label><input id="authPhone" inputmode="numeric" placeholder="0123456789 ya 910123456789"><label>Password (minimum 6 characters)</label><div class="pw-wrap"><input id="authPassword" type="password" minlength="6" maxlength="64" placeholder="Password"><button type="button" class="eye-btn" onclick="togglePwEye('authPassword',this)" aria-label="Show or hide password">👁</button></div><div class="row"><button type="button" id="loginButton" onclick="window.authAction('login')">LOGIN</button><button type="button" id="registerButton" onclick="window.authAction('register')">REGISTER</button></div><button onclick="forgotAccount()" style="width:100%">FORGOT PASSWORD? DELETE ACCOUNT DATA</button><p id="authMessage" class="note"></p></div></section>
<div class="wrap">
<header id="mainHeader">
  <div class="logo">AAIRA ✦</div>
  <div class="subtitle">VIHUHUHU KA OFFLINE ASSISTANT</div>
  <div class="bot-switch-bar">
    <button type="button" id="userTabWa" class="bot-switch-btn active-platform" onclick="switchUserPlatform('wa')">💬 WHATSAPP BOT</button>
    <button type="button" id="userTabTg" class="bot-switch-btn" onclick="switchUserPlatform('tg')">✈️ TELEGRAM BOT</button>
  </div>
  <div id="waHeaderActions" class="row" style="max-width:440px;margin:10px auto 6px">
    <button id="openLiveDashboard" onclick="openLiveDashboard()" style="flex:1;font-size:15px">💬 LIVE WHATSAPP</button>
    <button type="button" onclick="openAairaSupport()" style="flex:1;font-size:15px">✨ AAIRA SUPPORT</button>
  </div>
  <button type="button" onclick="userLogout()" style="max-width:140px;margin:6px auto;font-size:12px;background:rgba(40,10,10,0.6);border-color:#7f1d1d;color:#fca5a5">🚪 LOGOUT</button>
</header>
<div id="waMainCards">
<section class="panel">
  <div class="status"><h2>WHATSAPP CONNECTION</h2><span id="connection" class="pill red">Disconnected ❌</span></div>
  <div id="waIdentity" class="note" style="margin-top:12px;display:none;background:#111;padding:12px;border-radius:10px;border-left:3px solid #10b981"><b id="waProfileName" style="color:#6ee7b7"></b><div id="waProfileNumber" style="margin-top:4px"></div><div id="waDeviceName" style="margin-top:4px;color:#aaa"></div></div>
  <div class="status" style="margin-top:10px"><span>Your Status</span><span id="waPresence" class="pill">Checking...</span></div>
  <div class="status" style="margin-top:10px"><span>Bot Status</span><span id="bot" class="pill">Checking...</span></div>
  <div class="status" style="margin-top:10px"><span>Auto Reply</span><span id="auto" class="pill">Checking...</span></div>
  <div class="status" style="margin-top:10px"><span>Reply Mode (Offline Only)</span><span id="offlineOnly" class="pill green">ON ✅</span></div>
  <div class="row" style="margin-top:15px"><button type="button" onclick="toggleBot('on')">BOT ON</button><button type="button" onclick="toggleBot('off')">BOT OFF</button></div>
  <div class="row"><button type="button" onclick="toggleAuto('on')">AUTO-REPLY ON</button><button type="button" onclick="toggleAuto('off')">AUTO-REPLY OFF</button></div>
  <div class="row"><button type="button" onclick="toggleOfflineOnly('on')">OFFLINE ONLY ON</button><button type="button" onclick="toggleOfflineOnly('off')">ALWAYS REPLY</button></div>
  <div class="row" style="margin-top:10px">
    <button onclick="refreshStatus()" style="width:100%">↻ REFRESH STATUS</button>
  </div>
</section>

<section class="panel" id="connectWhatsAppPanel">
  <div style="border:1px solid #555;border-radius:14px;padding:18px;background:rgba(10,10,10,0.5)">
    <h2 style="margin-bottom:8px">📱 CONNECT / LINK WHATSAPP</h2>
    <p class="note" id="connectIntroNote" style="margin-bottom:12px">Apna WhatsApp number enter karein aur direct pairing code se WhatsApp connect karein.</p>
    <label for="waPhone">WhatsApp number (10-digit mobile number)</label>
    <input id="waPhone" inputmode="numeric" placeholder="0123456789 ya 910123456789">
    <div class="row">
      <button onclick="connectWhatsApp(false)" id="pairBtn" style="flex:1">🔗 GET PAIRING CODE</button>
      <button onclick="connectWhatsApp(true)" id="forcePairBtn" style="flex:1;background:rgba(45,15,15,0.7);border-color:#dc2626">🔄 RESET & RE-LINK</button>
    </div>
    <p id="pairMessage" class="note" style="margin-top:14px;font-size:13px;color:#f0f0f0"></p>
    <div id="pairCodeContainer" style="display:none;margin-top:14px">
      <div id="pairCode" class="code" onclick="copyPairCode()" title="Click code to copy"></div>
      <button type="button" id="copyPairCodeBtn" onclick="copyPairCode()" style="display:none;width:100%;margin:10px 0 0;background:rgba(16,185,129,0.2);border:1px solid #10b981;color:#6ee7b7;font-size:15px;padding:12px;border-radius:10px;cursor:pointer;font-weight:bold">📋 CLICK TO COPY CODE</button>
    </div>
    <div id="pairInstructions" style="display:none;margin-top:14px;font-size:13px;color:#e2e8f0;line-height:1.8;background:#0f172a;padding:16px;border-radius:12px;border:1px solid #10b981">
      <b style="color:#6ee7b7;font-size:15px">👉 Apne Phone Me WhatsApp Kaise Link Karein:</b><br>
      1. Apne mobile me <b>WhatsApp</b> app open karein<br>
      2. Upar teen bindu (<b>⋮</b>) ya <b>Settings</b> → <b>Linked Devices</b> par tap karein<br>
      3. <b>Link a device</b> par click karein<br>
      4. Niche <b>"Link with phone number instead"</b> par click karein<br>
      5. Upar dikha hua 8-digit code (jaise <b>ABCD-1234</b>) daalein ya <b>Paste</b> karein!<br>
      <i style="color:#94a3b8">Code daalte hi ye page automatically Green "Connected ✅" ho jayega.</i>
    </div>
  </div>
</section>

<section class="panel">
  <h2>💗 GREETING NAME SETTINGS</h2>
  <label for="displayName">Greeting mein naam (VIHUHUHU ko badlein)</label>
  <input id="displayName" maxlength="40" placeholder="VIHUHUHU">
  <button onclick="saveDisplayName()" style="width:100%">SAVE GREETING NAME</button>
  <p id="nameMessage" class="note">Default: VIHUHUHU</p>
</section>

<section id="aairaSupportModal" class="panel" style="display:none;position:fixed;z-index:2147483000;inset:0;margin:auto;width:min(460px,94%);height:max-content;max-height:90vh;overflow:auto;background:rgba(8,8,8,.96);box-shadow:0 0 30px #000">
  <h2>✨ AAIRA SUPPORT</h2>
  <p class="note">Apni problem ka message bhejein. Admin aapka message dekh sakega.</p>
  <label for="aairaSupportMessage">Problem message</label>
  <textarea id="aairaSupportMessage" maxlength="2000" rows="5" style="width:100%;background:#080808;color:white;border:1px solid #666;border-radius:10px;padding:12px" placeholder="Yahan apni problem likhein..."></textarea>
  <p id="aairaSupportStatus" class="note" aria-live="polite"></p>
  <div class="row">
    <button type="button" onclick="sendAairaSupportMessage()">SEND MESSAGE</button>
    <button type="button" onclick="loadMySupportTickets()">↻ MY TICKETS / REPLIES</button>
    <button type="button" onclick="closeAairaSupport()">CLOSE</button>
  </div>
  <div id="myAairaSupportTickets" style="margin-top:12px;white-space:normal"></div>
</section>

<section class="panel">
  <h2>📋 AAIRA MENU / STATUS</h2>
  <pre>!ping  — Check bot reply
!menu  — Show commands
Welcome message — First message from each sender
AAIRA AI assistant smart replies</pre>
  <p class="note">Dashboard theme: Gothic Dark • Black & White • Silver glow</p>
</section>
</div>

<section class="panel wa-shell" id="liveChatPanel" style="display:none">
  <div id="waAppGrid" class="wa-app">
    <aside class="wa-sidebar">
      <div class="wa-side-header">
        <div style="display:flex;align-items:center;gap:8px;min-width:0">
          <button type="button" class="wa-icon-btn" onclick="backToMainDashboard()" title="Back to Dashboard">←</button>
          <h2 id="liveChatTitle">Chats (<span id="chatTotalCount">0</span>)</h2>
        </div>
        <div style="display:flex;align-items:center;gap:5px;flex-shrink:0">
          <button type="button" id="waPresMenuBtn" class="wa-pres-btn" onclick="toggleWaPresenceMenu()" title="Online & Offline <5m">🟢 <span id="waPresCount">0</span></button>
          <button type="button" id="refreshChatsBtn" class="wa-icon-btn" onclick="refreshLiveChatsFull()" title="Refresh & Sync All" style="border-color:#00a884;color:#00e5b0">↻ Sync</button>
        </div>
      </div>
      <div id="waPresenceDrawer" class="wa-pres-drawer">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px">
          <b style="font-size:12px;color:#86efac">👥 Live Online / Offline (&lt;5m)</b>
          <button type="button" onclick="loadWaPresence(true)" style="margin:0;padding:3px 8px;font-size:11px;border-radius:6px">↻</button>
        </div>
        <div id="waPresMeta" class="note" style="font-size:10.5px;margin:0 0 6px;color:#94a3b8"></div>
        <div id="waPresenceBody"><p class="note" style="margin:4px 0">Loading presence...</p></div>
      </div>
      <div class="wa-search-wrap">
        <input id="chatSearchInput" oninput="renderLiveChats()" placeholder="🔍 Search name or number...">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-top:6px">
          <span id="liveChatStatus" style="font-size:11px;color:#00a884">● Live auto-sync</span>
        </div>
      </div>
      <div class="wa-filter-row">
        <button type="button" id="tabAllChats" class="wa-filter-btn active" onclick="setChatFilter('all')">All (<span id="chatCountAll">0</span>)</button>
        <button type="button" id="tabDirectChats" class="wa-filter-btn" onclick="setChatFilter('direct')">Chats (<span id="chatCountDirect">0</span>)</button>
        <button type="button" id="tabGroupChats" class="wa-filter-btn" onclick="setChatFilter('groups')">Groups (<span id="chatCountGroups">0</span>)</button>
      </div>
      <div id="liveChatContacts" class="chat-contacts wa-contact-list"><p class="note" style="padding:12px">Live contacts yahan aayenge</p></div>
    </aside>
    <main class="wa-chat-pane">
      <div id="liveChatActiveHeader" class="wa-chat-header"><span class="note">Left se koi chat select karein</span></div>
      <div id="liveChatMessages" class="chat-messages wa-wallpaper"><p class="note" style="margin:auto">Select a chat to view messages</p></div>
      <div class="chat-compose wa-compose-bar">
        <input id="waPhotoFileInput" type="file" accept="image/*" style="display:none">
        <button type="button" id="waAttachPhotoBtn" class="wa-icon-btn" onclick="triggerWaPhotoPick()" title="Photo bhejein" style="border-radius:50%;width:40px;height:40px;padding:0;font-size:17px">📷</button>
        <button type="button" id="syncChatPhotosBtn" class="wa-icon-btn" onclick="syncSelectedChatOnDemand(selectedLiveJid, true)" title="Load older messages & photos" style="border-radius:50%;width:40px;height:40px;padding:0;font-size:15px">↻</button>
        <input id="liveChatReply" placeholder="Type a message..." maxlength="4000" onkeydown="if(event.key==='Enter')sendLiveChatReply()">
        <button type="button" id="waSendBtn" class="wa-send-btn" onclick="sendLiveChatReply()">SEND</button>
      </div>
    </main>
  </div>
</section>

<div id="waPhotoViewerModal" class="wa-photo-modal" onclick="if(event.target===this)closeWaPhotoViewer()">
  <div class="wa-photo-card">
    <button type="button" onclick="closeWaPhotoViewer()" style="position:absolute;right:14px;top:12px;margin:0;padding:6px 12px;font-size:18px">×</button>
    <img id="waPhotoViewerImg" class="wa-photo-img" alt="WhatsApp photo preview">
    <p id="waPhotoViewerCaption" class="note" style="margin:10px 0 8px;color:#fff"></p>
    <a id="waPhotoViewerDownload" download="whatsapp-photo.jpg" href="#" style="display:inline-block;width:100%;text-decoration:none;background:rgba(16,185,129,0.2);border:1px solid #10b981;color:#6ee7b7;padding:11px 14px;border-radius:10px;font-weight:bold;font-size:13px">⬇ DOWNLOAD PHOTO</a>
  </div>
</div>

<div id="tgUserView" style="display:none">
  <div id="tgMainPanel">
    <div id="tgMainCards">
      <section class="panel">
        <div class="row" style="margin-bottom:12px">
          <button type="button" onclick="openTgLiveDashboard()" style="flex:2;background:rgba(16,185,129,0.2);border-color:#10b981;color:#6ee7b7;font-size:15px">💬 LIVE TELEGRAM</button>
          <button type="button" onclick="tgRefreshStatus()" style="flex:1">↻ REFRESH</button>
        </div>
        <div class="status"><h2>TELEGRAM CONNECTION</h2><span id="tgConnPill" class="pill red">Disconnected ❌</span></div>
        <div id="tgIdentityBox" class="note" style="margin-top:12px;display:none;background:#111;padding:12px;border-radius:10px;border-left:3px solid #10b981">
          <b id="tgIdName" style="color:#6ee7b7"></b>
          <div id="tgIdHandle" style="margin-top:4px"></div>
          <div id="tgIdAccount" style="margin-top:4px;color:#aaa"></div>
        </div>
        <div class="status" style="margin-top:10px"><span>Your Status</span><span id="tgPresencePill" class="pill">Checking...</span></div>
        <div class="status" style="margin-top:10px"><span>Bot Status</span><span id="tgBotPill" class="pill red">OFF ❌</span></div>
        <div class="status" style="margin-top:10px"><span>Auto Reply</span><span id="tgAutoPill" class="pill red">OFF ❌</span></div>
        <div class="status" style="margin-top:10px"><span>Reply Mode (Offline Only)</span><span id="tgOfflinePill" class="pill green">ON ✅</span></div>
        <div class="row" style="margin-top:15px"><button type="button" onclick="tgSetBot(true)">BOT ON</button><button type="button" onclick="tgSetBot(false)">BOT OFF</button></div>
        <div class="row"><button type="button" onclick="tgSetAuto(true)">AUTO-REPLY ON</button><button type="button" onclick="tgSetAuto(false)">AUTO-REPLY OFF</button></div>
        <div class="row"><button type="button" onclick="tgSetOfflineOnly(true)">OFFLINE ONLY ON</button><button type="button" onclick="tgSetOfflineOnly(false)">ALWAYS REPLY</button></div>
        <div class="row" style="margin-top:10px">
          <button type="button" id="tgDisconnectBtn" onclick="tgDisconnectSession()" style="display:none;background:rgba(45,15,15,0.7);border-color:#dc2626;color:#fca5a5">🔌 DISCONNECT TELEGRAM</button>
        </div>
      </section>

      <section class="panel" id="tgConnectPanel">
        <h2>📱 CONNECT / LINK TELEGRAM</h2>
        <p class="note" id="tgConnectNote">Apna Telegram number enter karein aur 5-digit OTP code se connect karein.</p>
        <p id="tgCfgWarn" class="note" style="display:none;color:#fde68a;background:rgba(120,53,15,0.35);padding:10px;border-radius:10px;border:1px solid #f59e0b"></p>
        <div id="tgStepPhone">
          <label>Telegram number (10-digit ya +91)</label>
          <input id="tgPhoneInp" inputmode="tel" placeholder="9876543210 ya +919876543210">
          <div class="row">
            <button type="button" id="tgReqCodeBtn" onclick="tgRequestCode(false)">🔗 GET LOGIN CODE</button>
            <button type="button" id="tgForceCodeBtn" onclick="tgRequestCode(true)" style="background:rgba(45,15,15,0.7);border-color:#dc2626">🔄 RESET &amp; RE-LINK</button>
          </div>
        </div>
        <div id="tgStepCode" style="display:none">
          <label>Telegram 5-digit Login Code</label>
          <input id="tgOtpInp" inputmode="numeric" placeholder="Telegram app me aaya 5-digit code">
          <div class="row">
            <button type="button" id="tgVerifyCodeBtn" onclick="tgVerifyCode()" style="background:rgba(16,185,129,0.2);border-color:#10b981;color:#6ee7b7">✅ VERIFY CODE</button>
            <button type="button" id="tgResendBtn" onclick="tgResendCode()">↻ RESEND CODE</button>
            <button type="button" onclick="tgResetSteps()">← CHANGE</button>
          </div>
        </div>
        <div id="tgStep2fa" style="display:none">
          <label>Telegram Two-Step Verification (2FA) Password</label>
          <div class="pw-wrap"><input id="tg2faInp" type="password" placeholder="Telegram 2FA password"><button type="button" class="eye-btn" onclick="togglePwEye('tg2faInp',this)" aria-label="Show or hide 2FA password">👁</button></div>
          <div class="row">
            <button type="button" id="tgVerify2faBtn" onclick="tgVerify2fa()" style="background:rgba(16,185,129,0.2);border-color:#10b981;color:#6ee7b7">🔓 VERIFY 2FA</button>
            <button type="button" onclick="tgResetSteps()">← CANCEL</button>
          </div>
        </div>
        <p id="tgPairMsg" class="note" style="margin-top:10px;color:#6ee7b7"></p>
        <p id="tgPairErr" class="note" style="color:#fca5a5"></p>
      </section>

      <section class="panel">
        <h2>💗 TELEGRAM GREETING NAME</h2>
        <input id="tgDisplayNameInp" maxlength="40" placeholder="VIHUHUHU">
        <button type="button" onclick="tgSaveDisplayName()" style="width:100%">SAVE GREETING NAME</button>
        <p id="tgDisplayNameMsg" class="note">Default: VIHUHUHU</p>
      </section>
    </div>

    <section class="panel" id="tgLivePanel" style="display:none">
      <div class="row" style="margin-bottom:10px">
        <button type="button" onclick="backToTgDashboard()" style="flex:1">← BACK TO TELEGRAM</button>
        <button type="button" id="tgPresMenuBtn" class="wa-pres-btn" onclick="toggleTgPresenceMenu()" style="flex:0 0 auto;padding:10px 12px">🟢 Online (<span id="tgPresCount">0</span>)</button>
        <button type="button" id="tgRefreshChatsBtn" onclick="tgResyncChats()" style="flex:1;background:rgba(16,185,129,0.2);border-color:#10b981;color:#6ee7b7">↻ REFRESH / SYNC ALL</button>
      </div>
      <div id="tgPresenceDrawer" class="wa-pres-drawer" style="border:1px solid #2a3942;border-radius:10px;margin-bottom:10px">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px">
          <b style="font-size:12px;color:#86efac">👥 Telegram Online / Offline (&lt;5m)</b>
          <button type="button" onclick="loadTgPresence(true)" style="margin:0;padding:3px 8px;font-size:11px;border-radius:6px">↻</button>
        </div>
        <div id="tgPresenceBody"><p class="note" style="margin:4px 0">Loading presence...</p></div>
      </div>
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:6px">
        <h2 style="margin:0">💬 LIVE TELEGRAM CHAT (<span id="tgChatTotal">0</span>)</h2>
        <span id="tgStreamPill" class="pill green" style="font-size:11px;padding:4px 10px">Live auto-sync ready</span>
      </div>
      <div class="row" style="margin:8px 0 6px;gap:6px">
        <button type="button" id="tgTabPersonal" class="tg-folder-btn active-folder" onclick="setTgFolder('direct')">👤 PERSONAL (<span id="tgCntPersonal">0</span>)</button>
        <button type="button" id="tgTabChannels" class="tg-folder-btn" onclick="setTgFolder('unmuted_channels')">🔔 CHANNELS (<span id="tgCntChannels">0</span>)</button>
        <button type="button" id="tgTabGroups" class="tg-folder-btn" onclick="setTgFolder('groups')">👥 GROUPS (<span id="tgCntGroups">0</span>)</button>
        <button type="button" id="tgTabAll" class="tg-folder-btn" onclick="setTgFolder('all')">ALL (<span id="tgCntAll">0</span>)</button>
      </div>
      <input id="tgChatSearch" oninput="renderTgChats()" placeholder="🔍 Telegram chat naam ya username search karein..." style="margin:4px 0 10px;background:rgba(5,5,5,.75);font-size:13px;padding:9px 12px">
      <div id="tgActiveHeader" style="font-size:13px;font-weight:700;color:#6ee7b7;margin:4px 0 8px"></div>
      <div class="chat-layout">
        <div id="tgChatContacts" class="chat-contacts"><p class="note">Telegram chats yahan aayenge</p></div>
        <div id="tgChatMessages" class="chat-messages"><p class="note">Left se koi Telegram chat chunein.</p></div>
      </div>
      <div class="chat-compose">
        <input id="tgPhotoFileInp" type="file" accept="image/*" style="display:none">
        <button type="button" id="tgAttachPhotoBtn" onclick="triggerTgPhotoPick()" disabled title="Telegram Photo bhejein" style="margin:0;padding:12px 14px">📷</button>
        <input id="tgReplyInp" placeholder="Telegram reply likhein (Press Enter)..." maxlength="4000" disabled onkeydown="if(event.key==='Enter')tgSendMessage()">
        <button type="button" id="tgSendBtn" onclick="tgSendMessage()" disabled>SEND</button>
      </div>
    </section>
  </div>
</div>
<footer>AAIRA • Gothic Dark Theme</footer>
</div>
<script>
function togglePwEye(id,btn){const inp=document.getElementById(id);if(!inp)return;const show=inp.type==='password';inp.type=show?'text':'password';if(btn)btn.textContent=show?'🙈':'👁';}
function openRegister(){const welcome=document.getElementById("welcomeGate");const gate=document.getElementById("authGate");if(welcome){welcome.style.setProperty("display","none","important");welcome.setAttribute("aria-hidden","true");}if(gate){gate.style.setProperty("display","flex","important");gate.style.setProperty("visibility","visible","important");gate.style.setProperty("opacity","1","important");gate.setAttribute("aria-hidden","false");gate.style.zIndex="2147483647";}const phone=document.getElementById("authPhone");if(phone){phone.focus();}return false;}
window.openRegister=openRegister;
const welcomeStart=document.getElementById("welcomeStartButton");
if(welcomeStart){welcomeStart.addEventListener("click",openRegister);welcomeStart.onclick=openRegister;}

window.authAction=async function authAction(action){
  const phone=document.getElementById('authPhone').value.replace(/\\D/g,'');
  const password=document.getElementById('authPassword').value;
  const msg=document.getElementById('authMessage');
  const loginBtn=document.getElementById('loginButton'),registerBtn=document.getElementById('registerButton');
  msg.style.cssText='display:block!important;visibility:visible!important;color:#fff!important;background:#222!important;padding:12px!important;border-radius:8px!important';
  if(!/^\\d{10,15}$/.test(phone)){msg.textContent='Valid phone number enter karein.';return}
  if(!/^\\S{6,64}$/.test(password)){msg.textContent='Password 6-64 characters ka hona chahiye (spaces allowed nahi).';return}
  msg.textContent='⏳ '+(action==='login'?'Login request bhej rahe hain...':'Registration request bhej rahe hain...');
  if(loginBtn)loginBtn.disabled=true;if(registerBtn)registerBtn.disabled=true;
  try{
    const r=await fetch('/api/auth/'+action,{method:'POST',credentials:'same-origin',cache:'no-store',headers:{'Content-Type':'application/json','Accept':'application/json'},body:JSON.stringify({phone,password})});
    let d={};try{d=await r.json()}catch(e){d={error:'Server response read nahi hua (HTTP '+r.status+').'}}
    if(!r.ok){msg.textContent=d.error||d.message||'Login request fail hua (HTTP '+r.status+').';return}
    msg.textContent=d.message||'Request successful.';
    if(action==='login'){
      history.replaceState(null,'',location.pathname+location.search);
      const gate=document.getElementById('authGate'),welcome=document.getElementById('welcomeGate'),dashboard=document.querySelector('.wrap');
      if(gate){gate.setAttribute('aria-hidden','true');gate.style.setProperty('display','none','important');gate.style.setProperty('visibility','hidden','important')}
      if(welcome){welcome.setAttribute('aria-hidden','true');welcome.style.setProperty('display','none','important')}
      if(dashboard){dashboard.style.setProperty('display','block','important');dashboard.style.setProperty('visibility','visible','important')}
      if(typeof refreshStatus==='function')refreshStatus();
      if(typeof loadDisplayName==='function')loadDisplayName();
    }
  }catch(e){msg.textContent='Network/server error: '+(e?.message||'request failed')+'. Internet check karke retry karein.'}
  finally{if(loginBtn)loginBtn.disabled=false;if(registerBtn)registerBtn.disabled=false}
};
const loginButton=document.getElementById('loginButton'),registerButton=document.getElementById('registerButton');
if(loginButton)loginButton.addEventListener('click',()=>window.authAction('login'));
if(registerButton)registerButton.addEventListener('click',()=>window.authAction('register'));

async function forgotAccount(){const phone=document.getElementById('authPhone').value.replace(/\\D/g,'');const password=document.getElementById('authPassword').value;if(!/^\\d{10,15}$/.test(phone)){alert('Phone number enter karein.');return}if(!/^\\S{6,64}$/.test(password)){alert('Account delete karne ke liye apna password enter karein.');return}if(prompt('Account data permanently delete karne ke liye DELETE type karein:')!=='DELETE')return;try{const r=await fetch('/api/auth/forgot',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({phone,password,confirm:'DELETE'})});const d=await r.json();document.getElementById('authMessage').textContent=d.message||d.error||'Done';}catch(e){document.getElementById('authMessage').textContent='Server connection failed.'}}

function openAairaSupport(){const m=document.getElementById("aairaSupportModal");if(m)m.style.display="block";loadMySupportTickets();document.getElementById("aairaSupportMessage").focus()}
async function loadMySupportTickets(){const box=document.getElementById("myAairaSupportTickets");box.textContent="Tickets/replies load ho rahe hain...";try{const r=await fetch("/api/support/my-tickets",{credentials:"same-origin",cache:"no-store"}),d=await r.json();if(!r.ok)throw Error(d.error||"Tickets load nahi hue");box.innerHTML=(d.tickets||[]).map(t=>'<div style="border:1px solid #555;border-radius:10px;padding:10px;margin:8px 0;background:#111"><b>'+escSupport(t.ticket_ref)+' — '+escSupport(t.status.toUpperCase())+'</b><p>'+escSupport(t.description)+'</p>'+(t.messages||[]).map(m=>'<div style="border-left:3px solid '+(m.sender_role==="admin"?"#7dd3fc":"#777")+';padding:8px;margin:6px 0;background:#080808"><b>'+(m.sender_role==="admin"?"✨ ADMIN REPLY":"YOU")+': </b><p>'+escSupport(m.message)+'</p><small>'+new Date(m.created_at).toLocaleString()+'</small></div>').join("")+'</div>').join("")||'<p class="note">Abhi koi support ticket nahi hai.</p>'}catch(e){box.textContent=e.message||"Tickets load error"}}
function escSupport(v){return String(v||"").replace(/[&<>"]/g,ch=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[ch]))}
function closeAairaSupport(){const m=document.getElementById("aairaSupportModal");if(m)m.style.display="none"}
async function sendAairaSupportMessage(){const field=document.getElementById("aairaSupportMessage"),status=document.getElementById("aairaSupportStatus"),message=field.value.trim();if(message.length<10){status.textContent="Problem ko kam se kam 10 characters mein likhein.";return}if(message.length>2000){status.textContent="Message 2000 characters se chhota rakhein.";return}status.textContent="Message bheja ja raha hai...";try{const r=await fetch("/api/support/message",{method:"POST",credentials:"same-origin",cache:"no-store",headers:{"Content-Type":"application/json","Accept":"application/json"},body:JSON.stringify({message})});let d={};try{d=await r.json()}catch(e){}if(!r.ok)throw Error(d.error||"Message send nahi hua (HTTP "+r.status+")");status.textContent="✅ Aapka message admin ko bhej diya gaya.";field.value="";loadMySupportTickets();}catch(e){status.textContent=e.message||"Network/server error. Dobara try karein."}}

async function loadDisplayName(){try{const r=await fetch('/api/settings/display-name');const d=await r.json();if(r.ok){document.getElementById('displayName').value=d.displayName||'VIHUHUHU';document.getElementById('nameMessage').textContent='Current greeting name: '+(d.displayName||'VIHUHUHU');}}catch(e){document.getElementById('nameMessage').textContent='Settings load nahi hui.'}}
async function saveDisplayName(){const displayName=document.getElementById('displayName').value.trim();if(!displayName||displayName.length>40){document.getElementById('nameMessage').textContent='Naam 1-40 characters ka hona chahiye.';return}try{const r=await fetch('/api/settings/display-name',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({displayName})});const d=await r.json();document.getElementById('nameMessage').textContent=d.message||d.error||'Saved';if(r.ok)loadDisplayName();}catch(e){document.getElementById('nameMessage').textContent='Save failed.'}}

let pairPollTimer = null;
async function refreshStatus(){
  try{
    const r=await fetch('/api/status?refresh='+Date.now(),{cache:'no-store'});
    const d=await r.json();
    if(r.ok && d.success){
      const gate=document.getElementById('authGate'),welcome=document.getElementById('welcomeGate'),dashboard=document.querySelector('.wrap');
      if(gate){gate.style.setProperty('display','none','important');gate.setAttribute('aria-hidden','true');}
      if(welcome){welcome.style.setProperty('display','none','important');welcome.setAttribute('aria-hidden','true');}
      if(dashboard){dashboard.style.setProperty('display','block','important');dashboard.style.setProperty('visibility','visible','important');}
      const waInput=document.getElementById('waPhone');
      if(waInput && !waInput.value && d.ownerPhone) waInput.value=d.ownerPhone;
      if(d.ownerPhone){
        window.__waOwnerPhone=d.ownerPhone;
        const tp=document.getElementById('tgPhoneInp');
        if(tp&&!tp.value)tp.value=d.ownerPhone;
      }
    }
    const c=document.getElementById('connection');
    const isConn = (d.connection === 'Connected');
    c.textContent = isConn ? 'Connected ✅' : (d.connection === 'Connecting' ? 'Connecting ⏳' : 'Disconnected ❌');
    c.className = 'pill ' + (isConn ? 'green' : 'red');

    const connectPanel=document.getElementById('connectWhatsAppPanel');
    if(connectPanel) connectPanel.style.display = isConn ? 'none' : 'block';

    document.getElementById('bot').textContent=d.botActive?'ON ✅':'OFF ❌';
    document.getElementById('bot').className='pill '+(d.botActive?'green':'red');
    document.getElementById('auto').textContent=d.autoReplyEnabled?'ON ✅':'OFF ❌';
    document.getElementById('auto').className='pill '+(d.autoReplyEnabled?'green':'red');
    const waPr=document.getElementById('waPresence');
    if(waPr){waPr.textContent=!isConn?'Disconnected ❌':(d.ownerOnline?'Online 🟢 (Bot Paused)':'Offline ⚫ (Bot Ready)');waPr.className='pill '+(isConn&&!d.ownerOnline?'green':'red');}
    const offP=document.getElementById('offlineOnly');
    if(offP){const on=d.offlineOnlyEnabled!==false;offP.textContent=on?'ON ✅':'OFF (Always Reply)';offP.className='pill '+(on?'green':'red');}
    const identity=document.getElementById('waIdentity');
    if(isConn && (d.waProfileName || d.waPhoneNumber)){
      identity.style.display='block';
      document.getElementById('waProfileName').textContent='Linked Account: ' + (d.waProfileName || 'WhatsApp User');
      document.getElementById('waProfileNumber').textContent='Number: ' + (d.waPhoneNumber || d.ownerPhone || '');
      document.getElementById('waDeviceName').textContent=d.waDeviceName ? 'Device: ' + d.waDeviceName : 'Linked Companion Device';
    }else{
      identity.style.display='none';
    }
  }catch(e){
    document.getElementById('connection').textContent='Status unavailable';
  }
}

async function disconnectWhatsApp(){
  if(!confirm('Kya aap WhatsApp session disconnect aur unlink karna chahte hain?')) return;
  const msg=document.getElementById('pairMessage');
  const code=document.getElementById('pairCode');
  const inst=document.getElementById('pairInstructions');
  const container=document.getElementById('pairCodeContainer');
  const copyBtn=document.getElementById('copyPairCodeBtn');
  if(msg) msg.textContent='⏳ WhatsApp disconnect ho raha hai…';
  if(container) container.style.display='none';
  if(code) { code.style.display='none'; code.innerHTML=''; }
  if(copyBtn) copyBtn.style.display='none';
  if(inst) inst.style.display='none';
  currentPairingCode='';
  try{
    const r=await fetch('/api/whatsapp/disconnect',{method:'POST'});
    const d=await r.json();
    alert(d.message || 'WhatsApp session disconnected.');
    refreshStatus();
  }catch(e){
    alert('Disconnect failed: '+(e?.message||'error'));
  }
}

let currentPairingCode = '';
function copyPairCode(){
  const text = (currentPairingCode || document.getElementById('pairCode')?.innerText || '').replace(/[^A-Za-z0-9-]/g, '').trim();
  if(!text) return;
  const copyBtn = document.getElementById('copyPairCodeBtn');
  function onCopied(){
    if(copyBtn){
      const prev = copyBtn.innerHTML;
      copyBtn.innerHTML = '✅ COPIED TO CLIPBOARD!';
      copyBtn.style.background = '#10b981';
      copyBtn.style.color = '#000';
      setTimeout(()=>{
        copyBtn.innerHTML = prev;
        copyBtn.style.background = 'rgba(16,185,129,0.2)';
        copyBtn.style.color = '#6ee7b7';
      },2500);
    }
    const msg = document.getElementById('pairMessage');
    if(msg){
      msg.textContent = '✅ Code (' + text + ') copy ho gaya! WhatsApp me jakar paste karein.';
    }
  }
  if(navigator.clipboard && navigator.clipboard.writeText){
    navigator.clipboard.writeText(text).then(onCopied).catch(()=>{
      fallbackCopyText(text, onCopied);
    });
  }else{
    fallbackCopyText(text, onCopied);
  }
}

function fallbackCopyText(text, cb){
  try{
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.top = '0';
    ta.style.left = '0';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    const successful = document.execCommand('copy');
    document.body.removeChild(ta);
    if(successful && cb) cb();
    else alert('Pairing code: ' + text);
  }catch(_){
    alert('Pairing code: ' + text);
  }
}

async function connectWhatsApp(force = false){
  let phone=document.getElementById("waPhone").value.trim().replace(/\\D/g,"");
  const msg=document.getElementById("pairMessage");
  const code=document.getElementById("pairCode");
  const inst=document.getElementById("pairInstructions");
  const container=document.getElementById("pairCodeContainer");
  const copyBtn=document.getElementById("copyPairCodeBtn");
  const btn1=document.getElementById("pairBtn");
  const btn2=document.getElementById("forcePairBtn");

  if(container) container.style.display="none";
  if(copyBtn) copyBtn.style.display="none";
  code.style.display="none";
  code.innerHTML="";
  currentPairingCode="";
  if(inst) inst.style.display="none";

  if(phone.startsWith("00")) phone=phone.slice(2);
  if(phone.length===10) phone="91"+phone;
  if(phone.length===11 && phone.startsWith("0")) phone="91"+phone.slice(1);
  document.getElementById("waPhone").value=phone;

  if(!/^\\d{10,15}$/.test(phone)){
    msg.textContent="10 digit Indian mobile number ya country code ke saath number enter karein (example: 0123456789 ya 910123456789).";
    return;
  }

  msg.textContent=force ? "🔄 Session reset aur naya pairing code generate ho raha hai, kripya 3-5 second wait karein…" : "⏳ Pairing code generate ho raha hai, kripya 3-5 second wait karein…";
  if(btn1) btn1.disabled=true;
  if(btn2) btn2.disabled=true;

  try{
    const r=await fetch("/pair?phone="+encodeURIComponent(phone)+(force?"&force=true":""), {cache:"no-store"});
    const d=await r.json();
    if(!r.ok){
      msg.textContent="❌ "+(d.error||"WhatsApp connect nahi hua.");
      return;
    }
    if(d.pairingCode){
      currentPairingCode=d.pairingCode;
      code.innerHTML='<div style="font-weight:900;letter-spacing:8px">'+d.pairingCode+'</div><div style="font-size:12px;letter-spacing:1px;color:#a7f3d0;margin-top:6px;font-weight:normal">📋 Click code ya button to copy</div>';
      code.style.display="block";
      if(container) container.style.display="block";
      if(copyBtn) copyBtn.style.display="flex";
      if(inst) inst.style.display="block";
      msg.textContent="✅ Pairing code mil gaya! Code copy karke WhatsApp me link karein:";

      if(pairPollTimer) clearInterval(pairPollTimer);
      pairPollTimer=setInterval(async()=>{
        try{
          const st=await fetch('/api/status?refresh='+Date.now(),{cache:'no-store'});
          const std=await st.json();
          if(std.connection==='Connected'){
            clearInterval(pairPollTimer);
            pairPollTimer=null;
            if(container) container.style.display="none";
            if(copyBtn) copyBtn.style.display="none";
            code.style.display="none";
            code.innerHTML="";
            currentPairingCode="";
            if(inst) inst.style.display="none";
            msg.textContent="🎉 WhatsApp Successfully Connected!";
            refreshStatus();
          }
        }catch(_){}
      },3000);
    }else{
      msg.textContent=d.message||"WhatsApp session registered hai.";
      refreshStatus();
    }
  }catch(e){
    msg.textContent="❌ Server connection error: "+(e?.message||"Dobara try karein.");
  }finally{
    if(btn1) btn1.disabled=false;
    if(btn2) btn2.disabled=false;
  }
}

async function userLogout(){
  if(!confirm('Logout from AAIRA dashboard?')) return;
  try{
    await fetch('/api/auth/logout', { method: 'POST' });
  }catch(_){}
  location.reload();
}

function showAuthGate(){
  try{if(typeof stopLiveChatPolling==='function')stopLiveChatPolling();}catch(_){}
  try{if(typeof waPresPollTimer!=='undefined'&&waPresPollTimer){clearInterval(waPresPollTimer);waPresPollTimer=null;}}catch(_){}
  try{if(typeof tgPresPollTimer!=='undefined'&&tgPresPollTimer){clearInterval(tgPresPollTimer);tgPresPollTimer=null;}}catch(_){}
  try{if(typeof liveChatSource!=='undefined'&&liveChatSource){liveChatSource.close();liveChatSource=null;}}catch(_){}
  try{if(typeof tgStreamSource!=='undefined'&&tgStreamSource){tgStreamSource.close();tgStreamSource=null;}}catch(_){}
  const lp=document.getElementById('liveChatPanel');if(lp)lp.style.display='none';
  const tp=document.getElementById('tgUserView');if(tp)tp.style.display='none';
  const wrap=document.querySelector('.wrap');if(wrap)wrap.style.setProperty('display','none','important');
  const welcome=document.getElementById('welcomeGate');if(welcome){welcome.style.setProperty('display','none','important');welcome.setAttribute('aria-hidden','true');}
  const gate=document.getElementById('authGate');if(gate){gate.style.setProperty('display','flex','important');gate.style.setProperty('visibility','visible','important');gate.style.setProperty('opacity','1','important');gate.setAttribute('aria-hidden','false');gate.style.zIndex='2147483647';}
}
async function toggleBot(action){const r=await fetch('/toggle?action='+action);const d=await r.json().catch(()=>({}));if(r.status===401){showAuthGate();return;}alert(d.message||d.error||d.botStatus||('Request failed ('+r.status+')'));refreshStatus()}
async function toggleAuto(action){const r=await fetch('/auto-reply?action='+action);const d=await r.json().catch(()=>({}));if(r.status===401){showAuthGate();return;}alert(d.message||d.error||d.autoReply||('Request failed ('+r.status+')'));refreshStatus()}
async function toggleOfflineOnly(action){const r=await fetch('/offline-only?action='+action);const d=await r.json().catch(()=>({}));if(r.status===401){showAuthGate();return;}alert(d.message||d.error||d.offlineOnly||('Request failed ('+r.status+')'));refreshStatus()}

refreshStatus();loadDisplayName();

let liveChatSource=null,liveChatItems=[],selectedLiveJid=null,lastRenderedLiveJid=null,livePollTimer=null,currentChatFilter='all',syncedChatJids=new Set(),mediaRefreshTick=0,isSendingWaReply=false;

function setChatFilter(filter){
  currentChatFilter=filter;
  const tAll=document.getElementById('tabAllChats'),tDir=document.getElementById('tabDirectChats'),tGrp=document.getElementById('tabGroupChats');
  if(tAll)tAll.classList.toggle('active',filter==='all');
  if(tDir)tDir.classList.toggle('active',filter==='direct');
  if(tGrp)tGrp.classList.toggle('active',filter==='groups');
  renderLiveChats();
}

function waAvatarColor(seed){
  const colors=['#00a884','#0284c7','#7c3aed','#db2777','#d97706','#059669','#2563eb','#9333ea','#0d9488','#e11d48'];
  let h=0;const s=String(seed||'a');
  for(let i=0;i<s.length;i++)h=((h<<5)-h)+s.charCodeAt(i);
  return colors[Math.abs(h)%colors.length];
}
function waInitials(name,isGroup){
  if(isGroup)return '👥';
  const s=String(name||'').replace(/[^a-zA-Z0-9\s]/g,'').trim();
  if(!s)return '#';
  const parts=s.split(/\s+/).filter(Boolean);
  if(parts.length>=2)return (parts[0][0]+parts[1][0]).toUpperCase();
  return s.slice(0,2).toUpperCase();
}
function createWaAvatarEl(jid,displayName,isGroup,sizeClass,showOnlineDot){
  const wrap=document.createElement('div');
  wrap.className='wa-avatar-wrap'+(sizeClass?' '+sizeClass:'');
  const av=document.createElement('div');
  av.className='wa-avatar'+(sizeClass?' '+sizeClass:'');
  av.style.background=waAvatarColor(jid);
  av.textContent=waInitials(displayName,isGroup);
  if(jid){
    const img=document.createElement('img');
    img.className='wa-avatar-img';
    img.loading='lazy';
    img.alt='';
    img.src='/api/live-chat/avatar/'+encodeURIComponent(jid);
    img.onerror=function(){img.remove();};
    av.appendChild(img);
  }
  wrap.appendChild(av);
  if(showOnlineDot){
    const dot=document.createElement('span');
    dot.className='wa-online-dot';
    wrap.appendChild(dot);
  }
  return wrap;
}
function waIsBotText(t){
  const s=String(t||'').toLowerCase();
  return s.includes('offline assistant')||s.includes('mera name aaira')||s.includes('mera naam aaira')||s.startsWith('pong!')||s.startsWith('✨ aaira');
}
function waCloseMobileChat(){
  const g=document.getElementById('waAppGrid');
  if(g)g.classList.remove('wa-mobile-chat-open');
}
async function toggleWaChatPause(jid,currentlyPaused){
  if(!jid)return;
  try{
    const r=await fetch('/api/live-chat/toggle-pause',{
      method:'POST',
      headers:{'Content-Type':'application/json'},
      body:JSON.stringify({jid,paused:!currentlyPaused})
    });
    const d=await r.json().catch(()=>({}));
    if(!r.ok){alert(d.error||'Failed to toggle pause');return;}
    for(const x of liveChatItems){
      if(x.jid===jid)x.aiPaused=!!d.paused;
    }
    lastRenderedWaMsgSig='';
    renderLiveChats(false);
  }catch(_){alert('Server error');}
}
let lastRenderedWaMsgSig='';
let waOnlineJids=new Set(),waPresenceByJid=new Map(),waPresPollTimer=null,waPresOpen=false;
let tgPresPollTimer=null,tgPresOpen=false;

function formatPresAgo(ts){
  const sec=Math.max(0,Math.floor((Date.now()-Number(ts||0))/1000));
  if(sec<60)return sec+'s ago';
  const min=Math.floor(sec/60);
  return min+'m ago';
}
function toggleWaPresenceMenu(){
  waPresOpen=!waPresOpen;
  const el=document.getElementById('waPresenceDrawer');
  if(el)el.style.display=waPresOpen?'block':'none';
  if(waPresOpen)loadWaPresence(false);
}
async function loadWaPresence(refresh){
  try{
    const r=await fetch('/api/live-chat/presence'+(refresh?'?refresh=1&':'?')+'t='+Date.now(),{cache:'no-store'});
    if(!r.ok)return;
    const d=await r.json();
    const online=Array.isArray(d.online)?d.online:[];
    const recent=Array.isArray(d.recentOffline)?d.recentOffline:[];
    const prevSig=[...waOnlineJids].sort().join(',');
    waOnlineJids=new Set(online.map(function(x){return x.jid;}));
    waPresenceByJid=new Map();
    online.forEach(function(u){waPresenceByJid.set(u.jid,{online:true,status:u.status||'online',updatedAt:u.updatedAt});});
    recent.forEach(function(u){waPresenceByJid.set(u.jid,{online:false,status:'offline',lastSeenAt:u.lastSeenAt});});
    const nextSig=[...waOnlineJids].sort().join(',');
    const cnt=document.getElementById('waPresCount');
    if(cnt)cnt.textContent=String(online.length);
    const metaEl=document.getElementById('waPresMeta');
    if(metaEl&&typeof d.trackedCount==='number'){
      const sv=Number(d.savedCount||d.trackedCount||0);
      const ev=Number(d.presenceEvents||0);
      metaEl.textContent='Tracking '+d.trackedCount+' / '+sv+' saved • '+ev+' live events • Privacy ON wale WA nahi bhejta';
    }
    const body=document.getElementById('waPresenceBody');
    if(body){
      body.replaceChildren();
      const s1=document.createElement('div');s1.className='wa-pres-sec';s1.style.color='#86efac';s1.textContent='🟢 Abhi Online ('+online.length+')';
      body.appendChild(s1);
      if(!online.length){const p=document.createElement('div');p.className='note';p.textContent='Abhi koi online nahi dikha.';body.appendChild(p);}
      online.forEach(function(u){
        const b=document.createElement('button');b.type='button';b.className='wa-pres-row';
        const lw=document.createElement('span');lw.style.cssText='display:flex;align-items:center;gap:8px;min-width:0;flex:1';
        lw.appendChild(createWaAvatarEl(u.jid,u.name||u.phone,false,'xs',true));
        const nm=document.createElement('span');nm.style.cssText='overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1';nm.textContent=u.name||('+'+u.phone);
        lw.appendChild(nm);
        const st=document.createElement('span');st.style.cssText='font-size:10.5px;color:#86efac;white-space:nowrap';st.textContent=u.status==='composing'?'typing...':(u.status==='recording'?'recording...':'online');
        b.append(lw,st);
        b.onclick=function(){selectedLiveJid=u.jid;waPresOpen=false;document.getElementById('waPresenceDrawer').style.display='none';const g=document.getElementById('waAppGrid');if(g)g.classList.add('wa-mobile-chat-open');lastRenderedWaMsgSig='';renderLiveChats(true);syncSelectedChatOnDemand(u.jid,false);};
        body.appendChild(b);
      });
      const s2=document.createElement('div');s2.className='wa-pres-sec';s2.style.cssText='color:#fde68a;margin-top:8px';s2.textContent='🟡 Offline <5 Min ('+recent.length+')';
      body.appendChild(s2);
      if(!recent.length){const p=document.createElement('div');p.className='note';p.textContent='Pichhle 5 min mein koi offline nahi gaya.';body.appendChild(p);}
      recent.forEach(function(u){
        const b=document.createElement('button');b.type='button';b.className='wa-pres-row';
        const lw=document.createElement('span');lw.style.cssText='display:flex;align-items:center;gap:8px;min-width:0;flex:1';
        lw.appendChild(createWaAvatarEl(u.jid,u.name||u.phone,false,'xs',false));
        const nm=document.createElement('span');nm.style.cssText='overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1';nm.textContent=u.name||('+'+u.phone);
        lw.appendChild(nm);
        const st=document.createElement('span');st.style.cssText='font-size:10.5px;color:#fde68a;white-space:nowrap';st.textContent=formatPresAgo(u.lastSeenAt);
        b.append(lw,st);
        b.onclick=function(){selectedLiveJid=u.jid;waPresOpen=false;document.getElementById('waPresenceDrawer').style.display='none';const g=document.getElementById('waAppGrid');if(g)g.classList.add('wa-mobile-chat-open');lastRenderedWaMsgSig='';renderLiveChats(true);syncSelectedChatOnDemand(u.jid,false);};
        body.appendChild(b);
      });
    }
    if(prevSig!==nextSig)renderLiveChats(false);
  }catch(_){}
}
function toggleTgPresenceMenu(){
  tgPresOpen=!tgPresOpen;
  const el=document.getElementById('tgPresenceDrawer');
  if(el)el.style.display=tgPresOpen?'block':'none';
  if(tgPresOpen)loadTgPresence(false);
}
async function loadTgPresence(refresh){
  try{
    const d=await tgApi('/telegram/presence'+(refresh?'?refresh=1':''));
    const online=Array.isArray(d.online)?d.online:[];
    const recent=Array.isArray(d.recentOffline)?d.recentOffline:[];
    const cnt=document.getElementById('tgPresCount');
    if(cnt)cnt.textContent=String(online.length);
    const body=document.getElementById('tgPresenceBody');
    if(!body)return;
    body.replaceChildren();
    const s1=document.createElement('div');s1.className='wa-pres-sec';s1.style.color='#86efac';s1.textContent='🟢 Abhi Online ('+online.length+')';
    body.appendChild(s1);
    if(!online.length){const p=document.createElement('div');p.className='note';p.textContent='Abhi koi online nahi dikha.';body.appendChild(p);}
    online.forEach(function(u){
      const b=document.createElement('button');b.type='button';b.className='wa-pres-row';
      const nm=document.createElement('span');nm.style.cssText='overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1';nm.textContent='🟢 '+(u.name||u.username||u.id);
      const st=document.createElement('span');st.style.cssText='font-size:10.5px;color:#86efac;white-space:nowrap';st.textContent='online';
      b.append(nm,st);
      b.onclick=function(){tgPresOpen=false;document.getElementById('tgPresenceDrawer').style.display='none';tgOpenChat(u.id,true);};
      body.appendChild(b);
    });
    const s2=document.createElement('div');s2.className='wa-pres-sec';s2.style.cssText='color:#fde68a;margin-top:8px';s2.textContent='🟡 Offline <5 Min ('+recent.length+')';
    body.appendChild(s2);
    if(!recent.length){const p=document.createElement('div');p.className='note';p.textContent='Pichhle 5 min mein koi offline nahi gaya.';body.appendChild(p);}
    recent.forEach(function(u){
      const b=document.createElement('button');b.type='button';b.className='wa-pres-row';
      const nm=document.createElement('span');nm.style.cssText='overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1';nm.textContent='🟡 '+(u.name||u.username||u.id);
      const st=document.createElement('span');st.style.cssText='font-size:10.5px;color:#fde68a;white-space:nowrap';st.textContent=formatPresAgo(u.lastSeenAt);
      b.append(nm,st);
      b.onclick=function(){tgPresOpen=false;document.getElementById('tgPresenceDrawer').style.display='none';tgOpenChat(u.id,true);};
      body.appendChild(b);
    });
  }catch(_){}
}

async function syncSelectedChatOnDemand(jid,manual){
  if(!jid)return;
  if(!manual&&syncedChatJids.has(jid))return;
  syncedChatJids.add(jid);
  const btn=document.getElementById('syncChatPhotosBtn');
  if(manual&&btn){btn.disabled=true;btn.textContent='⏳';}
  try{
    await fetch('/api/live-chat/sync-chat',{
      method:'POST',
      headers:{'Content-Type':'application/json'},
      body:JSON.stringify({jid:jid})
    });
    if(manual){
      setTimeout(function(){mediaRefreshTick++;syncLiveChatHistory(true);},2200);
      setTimeout(function(){mediaRefreshTick++;syncLiveChatHistory(true);},5500);
    }
  }catch(_){}
  finally{
    if(manual&&btn){btn.disabled=false;btn.textContent='↻';}
  }
}

async function refreshLiveChatsFull(){
  const btn=document.getElementById('refreshChatsBtn');
  if(btn){btn.disabled=true;btn.textContent='⏳';}
  try{
    await fetch('/api/live-chat/resync',{method:'POST',cache:'no-store'});
    if(selectedLiveJid){
      await syncSelectedChatOnDemand(selectedLiveJid,false);
    }
  }catch(_){}
  mediaRefreshTick++;
  await syncLiveChatHistory(true);
  loadWaPresence(false);
  setTimeout(function(){mediaRefreshTick++;syncLiveChatHistory(true);loadWaPresence(false);},2500);
  setTimeout(function(){mediaRefreshTick++;syncLiveChatHistory(true);loadWaPresence(false);},6000);
  if(btn){btn.disabled=false;btn.textContent='↻ Sync';}
}

let isSyncingWaHistory=false,livePollTick=0;
async function syncLiveChatHistory(forceRender){
  if(isSyncingWaHistory&&!forceRender)return;
  isSyncingWaHistory=true;
  try{
    const r=await fetch('/api/live-chat/history?t='+Date.now(),{cache:'no-store'});
    if(r.status===401){showAuthGate();return;}
    if(!r.ok)return;
    const d=await r.json();
    const statusEl=document.getElementById('liveChatStatus');
    if(statusEl){
      if(d.waConnected)statusEl.textContent='🟢 Live connected • WhatsApp active';
      else if(d.waStatus==='Connecting'||d.waStatus==='Pairing')statusEl.textContent='🟡 WhatsApp '+String(d.waStatus||'Connecting').toLowerCase()+'...';
      else statusEl.textContent='🔴 WhatsApp disconnected';
    }
    if(d.success&&Array.isArray(d.items)){
      const oldLen=liveChatItems.length;
      const newLen=d.items.length;
      const oldLast=liveChatItems[oldLen-1]?.id;
      const newLast=d.items[newLen-1]?.id;
      const oldPhotoCnt=liveChatItems.reduce(function(n,x){return n+(x?.hasPhoto?1:0)+(x?.hasVideo?2:0)+(x?.hasAudio?4:0)+(x?.hasDoc?8:0);},0);
      const newPhotoCnt=d.items.reduce(function(n,x){return n+(x?.hasPhoto?1:0)+(x?.hasVideo?2:0)+(x?.hasAudio?4:0)+(x?.hasDoc?8:0);},0);
      if(forceRender||oldLen!==newLen||oldLast!==newLast||oldPhotoCnt!==newPhotoCnt||d.items.some(function(x,i){return x?.isDeleted!==liveChatItems[i]?.isDeleted||x?.chatDeleted!==liveChatItems[i]?.chatDeleted||x?.aiPaused!==liveChatItems[i]?.aiPaused||x?.text!==liveChatItems[i]?.text||x?.isEdited!==liveChatItems[i]?.isEdited;})){
        liveChatItems=d.items;
        if(liveChatItems.length>60000)liveChatItems=liveChatItems.slice(-60000);
        renderLiveChats();
      }
    }
  }catch(_){}
  finally{isSyncingWaHistory=false;}
}

function startLiveChatPolling(){
  if(livePollTimer)clearInterval(livePollTimer);
  livePollTick=0;
  livePollTimer=setInterval(function(){
    const p=document.getElementById('liveChatPanel');
    if(!p||p.style.display==='none')return;
    livePollTick++;
    const sseOpen=liveChatSource&&liveChatSource.readyState===1;
    // SSE pushes live messages instantly; poll every ~10s when SSE is open, else ~3.5s
    if(sseOpen&&livePollTick%3!==0)return;
    syncLiveChatHistory();
  },3500);
}

function stopLiveChatPolling(){
  if(livePollTimer){clearInterval(livePollTimer);livePollTimer=null;}
}

async function openLiveDashboard(){
  document.getElementById('mainHeader').style.display='none';
  document.getElementById('waMainCards').style.display='none';
  document.getElementById('tgUserView').style.display='none';
  document.getElementById('liveChatPanel').style.display='block';
  document.getElementById('liveChatPanel').scrollIntoView({behavior:'smooth',block:'start'});
  await syncLiveChatHistory();
  renderLiveChats(true);
  if(selectedLiveJid)syncSelectedChatOnDemand(selectedLiveJid,false);
  connectLiveChat();
  startLiveChatPolling();
  loadWaPresence();
  if(waPresPollTimer)clearInterval(waPresPollTimer);
  waPresPollTimer=setInterval(function(){
    const p=document.getElementById('liveChatPanel');
    if(p&&p.style.display!=='none')loadWaPresence();
  },10000);
}

function backToMainDashboard(){
  stopLiveChatPolling();
  if(waPresPollTimer){clearInterval(waPresPollTimer);waPresPollTimer=null;}
  if(liveChatSource){
    try{liveChatSource.close();}catch(_){}
    liveChatSource=null;
  }
  document.getElementById('mainHeader').style.display='';
  document.getElementById('liveChatPanel').style.display='none';
  document.getElementById('waMainCards').style.display='block';
  document.getElementById('tgUserView').style.display='none';
  window.scrollTo({top:0,behavior:'smooth'});
}

function connectLiveChat(){
  if(liveChatSource){
    try{liveChatSource.close();}catch(_){}
  }
  const skipSnap=liveChatItems.length>0?'?skipSnapshot=1':'';
  liveChatSource=new EventSource('/api/live-chat/stream'+skipSnap);
  let sseHadOpen=false;
  liveChatSource.onopen=function(){
    if(sseHadOpen)syncLiveChatHistory(false);
    sseHadOpen=true;
  };
  liveChatSource.onerror=function(){
    const statusEl=document.getElementById('liveChatStatus');
    if(statusEl)statusEl.textContent='🟡 Live stream reconnecting...';
  };
  liveChatSource.addEventListener('snapshot',function(e){
    try{
      const snap=JSON.parse(e.data);
      if(Array.isArray(snap)&&snap.length){
        liveChatItems=snap;
        if(liveChatItems.length>60000)liveChatItems=liveChatItems.slice(-60000);
        renderLiveChats();
      }
    }catch(_){}
  });
  liveChatSource.addEventListener('message',function(e){
    try{
      const item=JSON.parse(e.data);
      if(item&&item.text){
        const idx=liveChatItems.findIndex(function(x){return x.id===item.id;});
        if(idx>=0){
          if((item.hasPhoto&&!liveChatItems[idx].hasPhoto)||(item.hasVideo&&!liveChatItems[idx].hasVideo)){
            if(item.hasPhoto)liveChatItems[idx].hasPhoto=true;
            if(item.hasVideo)liveChatItems[idx].hasVideo=true;
            renderLiveChats();
          }
        }else{
          liveChatItems.push(item);
          if(liveChatItems.length>60000)liveChatItems=liveChatItems.slice(-60000);
          renderLiveChats();
        }
      }
    }catch(_){}
  });
  let sseRefreshTimer=null;
  liveChatSource.addEventListener('refresh',function(){
    if(sseRefreshTimer)return;
    sseRefreshTimer=setTimeout(function(){
      sseRefreshTimer=null;
      syncLiveChatHistory(false);
    },1500);
  });
  liveChatSource.addEventListener('presence',function(e){
    try{
      const p=JSON.parse(e.data);
      if(!p||!p.jid)return;
      if(p.online){
        waOnlineJids.add(p.jid);
        waPresenceByJid.set(p.jid,{online:true,status:p.status||'online',updatedAt:p.updatedAt||Date.now()});
      }else{
        waOnlineJids.delete(p.jid);
        waPresenceByJid.set(p.jid,{online:false,status:'offline',lastSeenAt:p.lastSeenAt||Date.now()});
      }
      const cnt=document.getElementById('waPresCount');
      if(cnt)cnt.textContent=String(waOnlineJids.size);
      if(waPresOpen)loadWaPresence(false);
      renderLiveChats(false);
    }catch(_){}
  });
}

function cleanContactName(name){
  if(!name)return '';
  let res='';
  for(let i=0;i<name.length;i++){
    const code=name.charCodeAt(i);
    if(code!==0x200B&&code!==0x200C&&code!==0x200D&&code!==0x200E&&code!==0x200F&&code!==0xFEFF&&code!==0x3164&&code!==0xFFA0){
      res+=name[i];
    }
  }
  return res.trim();
}

function extractDigits(str){
  if(!str)return '';
  let res='';
  for(let i=0;i<str.length;i++){
    const ch=str[i];
    if(ch>='0'&&ch<='9') res+=ch;
  }
  return res;
}

function isRealSavedName(name){
  if(!name)return false;
  const s=String(name).trim();
  if(!s)return false;
  const lower=s.toLowerCase();
  if(lower==='whatsapp contact'||lower==='whatsapp user'||lower==='none'||lower==='nõne'||lower==='null'||lower==='undefined'||lower==='unknown'||lower==='sender')return false;
  let digits='',nonDigits='',visible='';
  for(let i=0;i<s.length;i++){
    const code=s.charCodeAt(i);
    const ch=s[i];
    if(ch>='0'&&ch<='9') digits+=ch;
    else if(ch!=='+'&&ch!=='-'&&ch!=='('&&ch!==')'&&ch!==' ') nonDigits+=ch;
    if(code>32&&code!==0x200B&&code!==0x200C&&code!==0x200D&&code!==0x200E&&code!==0x200F&&code!==0xFEFF&&code!==0x3164&&code!==0xFFA0){
      visible+=ch;
    }
  }
  if(!nonDigits&&digits.length>=7)return false;
  if(!visible)return false;
  return true;
}

function aairaDayKey(ts){
  const d=new Date(Number(ts)||Date.now());
  return new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Kolkata',year:'numeric',month:'2-digit',day:'2-digit'}).format(d);
}
function aairaDateHeading(ts){
  const d=new Date(Number(ts)||Date.now());
  const key=aairaDayKey(d.getTime());
  const todayKey=aairaDayKey(Date.now());
  const yestKey=aairaDayKey(Date.now()-86400000);
  if(key===todayKey)return 'Today';
  if(key===yestKey)return 'Yesterday';
  return new Intl.DateTimeFormat('en-IN',{timeZone:'Asia/Kolkata',day:'2-digit',month:'short',year:'numeric'}).format(d);
}
function aairaFormatDateTime(ts){
  const d=new Date(Number(ts)||Date.now());
  const datePart=aairaDateHeading(d.getTime());
  const timePart=new Intl.DateTimeFormat('en-IN',{timeZone:'Asia/Kolkata',hour:'2-digit',minute:'2-digit',hour12:true}).format(d);
  return datePart+', '+timePart;
}
function aairaFormatListTime(ts){
  const d=new Date(Number(ts)||Date.now());
  const key=aairaDayKey(d.getTime());
  const todayKey=aairaDayKey(Date.now());
  const yestKey=aairaDayKey(Date.now()-86400000);
  const timePart=new Intl.DateTimeFormat('en-IN',{timeZone:'Asia/Kolkata',hour:'2-digit',minute:'2-digit',hour12:true}).format(d);
  if(key===todayKey)return 'Today · '+timePart;
  if(key===yestKey)return 'Yesterday';
  return new Intl.DateTimeFormat('en-IN',{timeZone:'Asia/Kolkata',day:'2-digit',month:'short',year:'numeric'}).format(d);
}

function renderLiveChats(forceScroll){
  const contacts=document.getElementById('liveChatContacts'),messages=document.getElementById('liveChatMessages');
  const activeHeader=document.getElementById('liveChatActiveHeader');
  if(!contacts||!messages)return;
  const wasNearBottom=(messages.scrollHeight-messages.scrollTop-messages.clientHeight)<140;

  const isRealWaItem=function(x){
    if(!x||!x.text||!x.jid)return false;
    if(x.isPlaceholder||String(x.id||'').startsWith('chat_'))return false;
    if(x.text==='ℹ️ Message update'||x.text==='💬 (Chat synced)')return false;
    if(x.jid==='status@broadcast'||x.jid==='0@s.whatsapp.net'||x.jid.endsWith('@newsletter')||x.jid.endsWith('@broadcast'))return false;
    return true;
  };
  const validItemsRaw=liveChatItems.filter(isRealWaItem);
  // Deduplicate @lid chats into matching @s.whatsapp.net phone JIDs so contacts never appear twice
  const phoneToPnJid=new Map();
  for(const item of validItemsRaw){
    if(item.jid.endsWith('@s.whatsapp.net')){
      const num=item.jid.split('@')[0];
      if(/^\d{8,15}$/.test(num))phoneToPnJid.set(num,item.jid);
    }
  }
  const validItems=validItemsRaw.map(function(item){
    if(item.jid.endsWith('@lid')){
      const pn=extractDigits(item.phoneNumber);
      if(pn&&phoneToPnJid.has(pn))return Object.assign({},item,{jid:phoneToPnJid.get(pn)});
    }
    return item;
  });

  const contactMap=new Map();
  const contactNames=new Map();
  for(const item of validItems){
    const jid=item.jid;
    if(isRealSavedName(item.contactName)){
      contactNames.set(jid,item.contactName.replace(/[\u200E\u200F\u202A-\u202E]/g,'').trim());
    }
    const existing=contactMap.get(jid);
    if(!existing||Number(item.timestamp||0)>=Number(existing.timestamp||0)){
      contactMap.set(jid,item);
    }
  }

  const allJids=Array.from(contactMap.keys()).sort(function(a,b){
    const tA=Number(contactMap.get(a)?.timestamp||0);
    const tB=Number(contactMap.get(b)?.timestamp||0);
    return tB-tA;
  });

  // Calculate counts
  let countDirect=0,countGroups=0;
  for(const jid of allJids){
    if(jid.endsWith('@g.us'))countGroups++;
    else countDirect++;
  }
  const elTot=document.getElementById('chatTotalCount'),elAll=document.getElementById('chatCountAll'),elDir=document.getElementById('chatCountDirect'),elGrp=document.getElementById('chatCountGroups');
  if(elTot)elTot.textContent=allJids.length;
  if(elAll)elAll.textContent=allJids.length;
  if(elDir)elDir.textContent=countDirect;
  if(elGrp)elGrp.textContent=countGroups;

  // Filter by category
  let filteredJids=allJids;
  if(currentChatFilter==='direct'){
    filteredJids=filteredJids.filter(function(j){return !j.endsWith('@g.us');});
  }else if(currentChatFilter==='groups'){
    filteredJids=filteredJids.filter(function(j){return j.endsWith('@g.us');});
  }

  // Filter by search query
  const query=(document.getElementById('chatSearchInput')?.value||'').trim().toLowerCase();
  if(query){
    filteredJids=filteredJids.filter(function(jid){
      const item=contactMap.get(jid);
      const name=(contactNames.get(jid)||(item?.contactName)||'').toLowerCase();
      const phone=(item?.phoneNumber||(jid.indexOf('@s.whatsapp.net')>0?jid.split('@')[0]:'')).toLowerCase();
      const lastText=String(item?.text||'').toLowerCase();
      return name.includes(query)||phone.includes(query)||lastText.includes(query);
    });
  }

  if((!selectedLiveJid||!allJids.includes(selectedLiveJid))&&allJids.length>0){
    selectedLiveJid=filteredJids[0]||allJids[0];
  }

  contacts.replaceChildren();
  if(!filteredJids.length){
    const p=document.createElement('p');
    p.className='note';
    p.style.padding='16px 12px';
    p.textContent=query?'Search ke mutabiq koi chat nahi mili.':'WhatsApp chats sync hone ka intezar hai...';
    contacts.appendChild(p);
  }

  // Precompute deleted/paused stats once per chat
  const delCntByJid=new Map(),chatDelSet=new Set(),pausedSetUi=new Set();
  for(const x of validItems){
    if(x.isDeleted)delCntByJid.set(x.jid,(delCntByJid.get(x.jid)||0)+1);
    if(x.chatDeleted)chatDelSet.add(x.jid);
    if(x.aiPaused)pausedSetUi.add(x.jid);
  }

  filteredJids.forEach(function(jid){
    const lastItem=contactMap.get(jid);
    const isSelected=(jid===selectedLiveJid);
    const isGroup=jid.endsWith('@g.us');
    const b=document.createElement('button');
    b.type='button';
    b.className='contact wa-contact-row'+(isSelected?' active':'');

    const phone=(jid&&jid.indexOf('@s.whatsapp.net')>0)
      ?jid.replace('@s.whatsapp.net','').replace(/[^0-9]/g,'')
      :(String(lastItem?.phoneNumber||'').replace(/[^0-9]/g,''));
    const rawSaved=contactNames.get(jid)||(isRealSavedName(lastItem?.contactName)?lastItem.contactName:'');
    const isSaved=isRealSavedName(rawSaved)||(isGroup&&rawSaved);
    const displayName=isSaved?rawSaved.replace(/[\u200E\u200F\u202A-\u202E]/g,'').trim():(phone?'+'+phone:(isGroup?'WhatsApp Group':'Unknown'));

    b.appendChild(createWaAvatarEl(jid,displayName,isGroup,'',!isGroup&&waOnlineJids.has(jid)));

    const meta=document.createElement('div');
    meta.className='wa-contact-meta';

    const timeStr=aairaFormatListTime(Number(lastItem?.timestamp)||Date.now());
    const fromBot=!!lastItem?.fromMe;
    const isPlaceholder=!!lastItem?.isPlaceholder;
    const snippet=isPlaceholder?'':String(lastItem?.text||'').replace(/\s+/g,' ').slice(0,42);

    const topRow=document.createElement('div');
    topRow.style.cssText='display:flex;justify-content:space-between;align-items:center;gap:6px';
    const nameEl=document.createElement('b');
    nameEl.style.cssText='color:#e9edef;font-size:14px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1';
    nameEl.textContent=displayName;
    const timeEl=document.createElement('span');
    timeEl.style.cssText='font-size:11px;color:#8696a0;white-space:nowrap';
    timeEl.textContent=timeStr;
    topRow.append(nameEl,timeEl);
    meta.appendChild(topRow);

    const botRow=document.createElement('div');
    botRow.style.cssText='display:flex;justify-content:space-between;align-items:center;gap:6px';
    const livePr=waPresenceByJid.get(jid);
    const snippetEl=document.createElement('span');
    if(!isGroup&&livePr&&livePr.online&&(livePr.status==='composing'||livePr.status==='recording')){
      snippetEl.style.cssText='font-size:12.5px;color:#00e5b0;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1';
      snippetEl.textContent=livePr.status==='composing'?'✍️ typing...':'🎤 recording...';
    }else{
      snippetEl.style.cssText='font-size:12.5px;color:'+(fromBot?'#8696a0':'#aebac1')+';overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1';
      snippetEl.textContent=(fromBot?'✓✓ ':'')+snippet;
    }
    botRow.appendChild(snippetEl);

    const badges=document.createElement('span');
    badges.style.cssText='display:flex;gap:4px;align-items:center;flex-shrink:0';
    if(pausedSetUi.has(jid)){
      const pb=document.createElement('span');pb.className='wa-pill-sm wa-pill-stop';pb.textContent='⏸ STOP';badges.appendChild(pb);
    }
    if(chatDelSet.has(jid)){
      const cd=document.createElement('span');cd.className='wa-pill-sm wa-pill-del';cd.textContent='🗑️';badges.appendChild(cd);
    }
    const waDelCnt=delCntByJid.get(jid)||0;
    if(waDelCnt){
      const db=document.createElement('span');db.className='wa-pill-sm wa-pill-del';db.textContent=waDelCnt+' saved';badges.appendChild(db);
    }
    if(badges.childNodes.length)botRow.appendChild(badges);
    meta.appendChild(botRow);
    b.appendChild(meta);

    b.onclick=function(){
      selectedLiveJid=jid;
      const g=document.getElementById('waAppGrid');
      if(g)g.classList.add('wa-mobile-chat-open');
      lastRenderedWaMsgSig='';
      renderLiveChats(true);
      syncSelectedChatOnDemand(jid,false);
    };
    contacts.appendChild(b);
  });

  const activeIsPaused=selectedLiveJid?pausedSetUi.has(selectedLiveJid):false;
  if(activeHeader){
    activeHeader.replaceChildren();
    if(selectedLiveJid){
      const activeItem=contactMap.get(selectedLiveJid);
      const isGroup=selectedLiveJid.endsWith('@g.us');
      const activePhone=(selectedLiveJid&&selectedLiveJid.indexOf('@s.whatsapp.net')>0)
        ?selectedLiveJid.replace('@s.whatsapp.net','').replace(/[^0-9]/g,'')
        :(String(activeItem?.phoneNumber||'').replace(/[^0-9]/g,''));
      const rawActiveSaved=contactNames.get(selectedLiveJid)||(isRealSavedName(activeItem?.contactName)?activeItem.contactName:'');
      const isSavedActive=isRealSavedName(rawActiveSaved)||(isGroup&&rawActiveSaved);
      const activeTitle=isSavedActive?rawActiveSaved.replace(/[\u200E\u200F\u202A-\u202E]/g,'').trim():(activePhone?'+'+activePhone:(isGroup?'WhatsApp Group':'Unknown'));

      const left=document.createElement('div');
      left.style.cssText='display:flex;align-items:center;gap:10px;min-width:0;flex:1';
      const backBtn=document.createElement('button');
      backBtn.type='button';backBtn.className='wa-mobile-back';backBtn.textContent='←';
      backBtn.onclick=waCloseMobileChat;
      left.appendChild(backBtn);
      left.appendChild(createWaAvatarEl(selectedLiveJid,activeTitle,isGroup,'sm',!isGroup&&waOnlineJids.has(selectedLiveJid)));
      const infoBox=document.createElement('div');
      infoBox.style.cssText='min-width:0;display:flex;flex-direction:column';
      const titleEl=document.createElement('b');
      titleEl.style.cssText='font-size:15px;color:#e9edef;overflow:hidden;text-overflow:ellipsis;white-space:nowrap';
      titleEl.textContent=activeTitle;
      infoBox.appendChild(titleEl);
      const subEl=document.createElement('span');
      const activePr=waPresenceByJid.get(selectedLiveJid);
      if(isGroup){
        subEl.style.cssText='font-size:11.5px;color:#8696a0';
        subEl.textContent='Group Chat';
      }else if(activeIsPaused){
        subEl.style.cssText='font-size:11.5px;color:#fde68a';
        subEl.textContent='⏸️ AAIRA paused (send "start" to resume)';
      }else if(activePr&&activePr.online){
        subEl.style.cssText='font-size:11.5px;color:#00e5b0;font-weight:600';
        subEl.textContent=activePr.status==='composing'?'✍️ typing...':(activePr.status==='recording'?'🎤 recording...':'🟢 online');
      }else if(activePr&&activePr.lastSeenAt){
        subEl.style.cssText='font-size:11.5px;color:#fde68a';
        subEl.textContent='last seen '+formatPresAgo(activePr.lastSeenAt);
      }else{
        subEl.style.cssText='font-size:11.5px;color:#8696a0';
        subEl.textContent=isSavedActive&&activePhone?'+'+activePhone:'WhatsApp Chat';
      }
      infoBox.appendChild(subEl);
      left.appendChild(infoBox);

      const right=document.createElement('div');
      right.style.cssText='display:flex;align-items:center;gap:6px;flex-shrink:0';
      const pauseBtn=document.createElement('button');
      pauseBtn.type='button';
      pauseBtn.className='wa-icon-btn';
      pauseBtn.style.cssText=activeIsPaused
        ?'border-color:#00a884;color:#00e5b0;background:rgba(0,168,132,0.16);font-size:12px;padding:6px 10px'
        :'border-color:#f59e0b;color:#fde68a;background:rgba(245,158,11,0.14);font-size:12px;padding:6px 10px';
      pauseBtn.textContent=activeIsPaused?'▶ START':'⏸ STOP';
      pauseBtn.title=activeIsPaused?'Resume AAIRA replies in this chat':'Pause AAIRA replies in this chat';
      pauseBtn.onclick=function(){toggleWaChatPause(selectedLiveJid,activeIsPaused);};
      right.appendChild(pauseBtn);
      activeHeader.append(left,right);
    }else{
      const emptyH=document.createElement('span');emptyH.className='note';emptyH.textContent='Left se koi chat select karein';
      activeHeader.appendChild(emptyH);
    }
  }

  const selectedItem=contactMap.get(selectedLiveJid);
  const selectedPhone=selectedItem?.phoneNumber||(selectedLiveJid?.endsWith('@s.whatsapp.net')?selectedLiveJid.split('@')[0]:'');

  const shown=validItems.filter(function(x){
    if(!x||!x.text)return false;
    if(x.isPlaceholder)return false;
    if(x.jid===selectedLiveJid)return true;
    if(selectedPhone&&x.phoneNumber&&x.phoneNumber===selectedPhone)return true;
    return false;
  }).sort(function(a,b){return Number(a.timestamp||0)-Number(b.timestamp||0);}).slice(-1500);

  // Skip rebuilding messages DOM if active chat didn't change (prevents video/audio playback resetting)
  const msgSig=selectedLiveJid+'|'+shown.length+'|'+(shown[shown.length-1]?.id||'')+'|'+shown.reduce(function(a,x){return a+(x.isDeleted?'D':'')+(x.isEdited?'E':'')+(x.hasPhoto?'P':'')+(x.hasVideo?'V':'')+(x.hasAudio?'A':'')+(x.hasDoc?'F':'');},'')+'|'+mediaRefreshTick;
  if(!forceScroll&&msgSig===lastRenderedWaMsgSig&&selectedLiveJid===lastRenderedLiveJid){
    return;
  }
  lastRenderedWaMsgSig=msgSig;

  messages.replaceChildren();

  if(!shown.length){
    const p=document.createElement('p');
    p.className='note';
    p.textContent=selectedLiveJid?'WhatsApp chat sync ho chuki hai. Naye messages yahan aayenge, ya niche se message bhejein.':'Pehle kisi contact par click karein.';
    messages.appendChild(p);
  }

  const activeSavedName=contactNames.get(selectedLiveJid)||(isRealSavedName(selectedItem?.contactName)?selectedItem.contactName:'');
  let lastWaDayKey='';

  shown.forEach(function(x){
    const msgDayKey=aairaDayKey(Number(x.timestamp)||Date.now());
    if(msgDayKey!==lastWaDayKey){
      lastWaDayKey=msgDayKey;
      const sep=document.createElement('div');
      sep.style.cssText='align-self:center;margin:10px 0 6px;padding:3px 12px;font-size:11px;font-weight:bold;color:#e5e7eb;background:rgba(17,24,39,0.88);border:1px solid #374151;border-radius:12px;letter-spacing:0.2px';
      sep.textContent='📅 '+aairaDateHeading(Number(x.timestamp)||Date.now());
      messages.appendChild(sep);
    }
    const d=document.createElement('div');
    const isOut=!!x.fromMe;
    d.className='bubble '+(isOut?'out':'in');
    d.style.cssText=isOut
      ?'align-self:flex-end;background:#005c4b;color:#f0fdf4;border:1px solid #059669;border-radius:12px 12px 2px 12px;padding:8px 12px;max-width:82%;margin:3px 0;box-shadow:0 1px 3px rgba(0,0,0,0.4);'
      :'align-self:flex-start;background:#202c33;color:#e9edef;border:1px solid #374151;border-radius:12px 12px 12px 2px;padding:8px 12px;max-width:82%;margin:3px 0;box-shadow:0 1px 3px rgba(0,0,0,0.4);';

    if(isOut){
      if(waIsBotText(x.text)){
        const tag=document.createElement('div');
        tag.style.cssText='font-size:11px;font-weight:bold;color:#6ee7b7;margin-bottom:4px;display:flex;align-items:center;gap:4px';
        tag.textContent='🤖 AAIRA';
        d.appendChild(tag);
      }
    }else if(x.jid&&x.jid.endsWith('@g.us')){
      const tag=document.createElement('div');
      tag.style.cssText='font-size:11px;font-weight:bold;color:#53bdeb;margin-bottom:3px';
      const msgSaved=isRealSavedName(x.contactName)?x.contactName:'';
      const phone=(x&&x.phoneNumber)?extractDigits(x.phoneNumber):((x&&x.jid&&x.jid.indexOf('@s.whatsapp.net')>0)?extractDigits(x.jid.replace('@s.whatsapp.net','')):'');
      tag.textContent=isRealSavedName(msgSaved)?cleanContactName(msgSaved):(phone?'+'+phone:'Member');
      d.appendChild(tag);
    }

    if(x.isDeleted){
      d.style.border='1px dashed #ef4444';
      const delB=document.createElement('div');
      delB.style.cssText='font-size:10px;font-weight:bold;color:#fca5a5;background:rgba(127,29,29,0.55);border:1px solid #ef4444;border-radius:6px;padding:2px 7px;margin-bottom:5px;display:inline-block';
      delB.textContent='🗑️ Deleted (Saved by AAIRA)';
      d.appendChild(delB);
    }
    if(x.isViewOnce){
      const voB=document.createElement('div');
      voB.style.cssText='font-size:10px;font-weight:bold;color:#67e8f9;background:rgba(8,51,68,0.65);border:1px solid #06b6d4;border-radius:6px;padding:2px 7px;margin-bottom:5px;margin-left:4px;display:inline-block';
      voB.textContent='👁️ View-Once Saved';
      d.appendChild(voB);
    }

    const isWaVideo=!!(x.hasVideo||(x.text&&(x.text.indexOf('🎥 Video')===0||x.text.indexOf('👁️ View-Once Video')===0)));
    const isWaAudio=!isWaVideo&&!!(x.hasAudio||(x.text&&(x.text.indexOf('🎤 Voice message')===0||x.text.indexOf('🔊 Audio message')===0||x.text.indexOf('👁️ View-Once Voice')===0)));
    const isWaDoc=!isWaVideo&&!isWaAudio&&!!(x.hasDoc||(x.text&&x.text.indexOf('📎 Document:')===0));
    const isWaPhoto=!isWaVideo&&!isWaAudio&&!isWaDoc&&!!(x.hasPhoto||(x.text&&(x.text.indexOf('🖼️ Image')===0||x.text.indexOf('🎭 Sticker')===0||x.text.indexOf('👁️ View-Once Photo')===0)));
    if(x.isEdited&&x.editedFrom){
      const edB=document.createElement('div');
      edB.style.cssText='font-size:10px;color:#fde68a;background:rgba(120,53,15,0.45);border:1px solid #f59e0b;border-radius:6px;padding:3px 7px;margin-bottom:5px';
      edB.textContent='✏️ Edited — Pehle tha: '+x.editedFrom;
      d.appendChild(edB);
    }
    if(isWaAudio&&x.id){
      const auUrl='/api/live-chat/media/'+encodeURIComponent(x.id)+'?full=1'+(mediaRefreshTick?'&v='+mediaRefreshTick:'');
      const auWrap=document.createElement('div');auWrap.style.cssText='margin:4px 0 6px';
      const au=document.createElement('audio');au.controls=true;au.preload='metadata';au.src=auUrl;au.style.cssText='max-width:100%;height:34px;display:block';
      auWrap.appendChild(au);
      const adl=document.createElement('a');adl.href=auUrl;adl.download='whatsapp-audio.ogg';adl.textContent='⬇ Save Audio';adl.style.cssText='display:inline-block;margin-top:4px;font-size:11px;color:#6ee7b7;text-decoration:none;background:rgba(16,185,129,0.14);border:1px solid #10b981;border-radius:6px;padding:2px 8px';
      auWrap.appendChild(adl);
      d.appendChild(auWrap);
    }else if(isWaDoc&&x.id){
      const docUrl='/api/live-chat/media/'+encodeURIComponent(x.id)+'?full=1';
      const docName=x.docName||String(x.text||'').replace(/^📎 Document:\s*/,'')||'file';
      const ddl=document.createElement('a');ddl.href=docUrl;ddl.download=docName;ddl.textContent='⬇ Save File: '+docName;
      ddl.style.cssText='display:inline-block;margin:4px 0 6px;font-size:12px;color:#93c5fd;text-decoration:none;background:rgba(30,58,138,0.4);border:1px solid #3b82f6;border-radius:8px;padding:5px 10px';
      d.appendChild(ddl);
    }else if(isWaVideo&&x.id){
      const vidWrap=document.createElement('div');
      vidWrap.style.cssText='margin:4px 0 6px';
      const vid=document.createElement('video');
      vid.className='chat-photo';
      vid.controls=true;
      vid.playsInline=true;
      vid.preload='metadata';
      vid.style.background='#000';
      vid.style.cursor='pointer';
      vid.poster='/api/live-chat/media/'+encodeURIComponent(x.id)+'?thumb=1'+(mediaRefreshTick?'&v='+mediaRefreshTick:'');
      vid.src='/api/live-chat/media/'+encodeURIComponent(x.id)+'?full=1'+(mediaRefreshTick?'&v='+mediaRefreshTick:'');
      vid.onerror=function(){
        const tries=Number(vid.dataset.retries||'0');
        if(tries<1){
          vid.dataset.retries=String(tries+1);
          setTimeout(function(){vid.src='/api/live-chat/media/'+encodeURIComponent(x.id)+'?full=1&r='+Date.now();vid.load();},2500);
          return;
        }
        vidWrap.remove();
        if(d.querySelector('[data-wa-fallback]'))return;
        const fb=document.createElement('div');
        fb.dataset.waFallback='1';
        fb.style.cssText='white-space:pre-wrap;overflow-wrap:anywhere;font-size:13px;line-height:1.45';
        const reloadBtn=document.createElement('button');
        reloadBtn.type='button';
        reloadBtn.textContent='🎥 Video reload (Click)';
        reloadBtn.style.cssText='margin:4px 0;padding:5px 10px;font-size:12px;border-radius:8px;border:1px solid #10b981;background:rgba(16,185,129,0.16);color:#6ee7b7';
        reloadBtn.onclick=function(){syncSelectedChatOnDemand(x.jid||selectedLiveJid,true);};
        fb.appendChild(reloadBtn);
        if(x.text&&x.text!=='🎥 Video'&&x.text!=='👁️ View-Once Video'){
          const cap=document.createElement('div');cap.textContent=x.text;cap.style.marginTop='4px';fb.appendChild(cap);
        }
        d.insertBefore(fb,d.lastChild);
      };
      vidWrap.appendChild(vid);
      const dl=document.createElement('a');
      dl.href='/api/live-chat/media/'+encodeURIComponent(x.id)+'?full=1';
      dl.download='whatsapp-video.mp4';
      dl.textContent='⬇ Save Video';
      dl.style.cssText='display:inline-block;margin-top:4px;font-size:11px;color:#6ee7b7;text-decoration:none;background:rgba(16,185,129,0.14);border:1px solid #10b981;border-radius:6px;padding:2px 8px';
      vidWrap.appendChild(dl);
      d.appendChild(vidWrap);
    }else if(isWaPhoto&&x.id){
      const mediaUrl='/api/live-chat/media/'+encodeURIComponent(x.id)+(mediaRefreshTick?'?v='+mediaRefreshTick:'');
      const img=document.createElement('img');
      img.className='chat-photo';
      img.loading='lazy';
      img.alt='WhatsApp photo';
      img.src=mediaUrl;
      img.title='Click to view full photo';
      img.onclick=function(){openWaPhotoViewer(img.src,x.text);};
      img.onerror=function(){
        const tries=Number(img.dataset.retries||'0');
        if(tries<1){
          img.dataset.retries=String(tries+1);
          setTimeout(function(){img.src='/api/live-chat/media/'+encodeURIComponent(x.id)+'?r='+Date.now();},2000);
          return;
        }
        img.remove();
        if(d.querySelector('[data-wa-fallback]'))return;
        const fb=document.createElement('div');
        fb.dataset.waFallback='1';
        fb.style.cssText='white-space:pre-wrap;overflow-wrap:anywhere;font-size:13px;line-height:1.45';
        const reloadBtn=document.createElement('button');
        reloadBtn.type='button';
        reloadBtn.textContent='🖼️ Photo reload (Click)';
        reloadBtn.style.cssText='margin:4px 0;padding:5px 10px;font-size:12px;border-radius:8px;border:1px solid #10b981;background:rgba(16,185,129,0.16);color:#6ee7b7';
        reloadBtn.onclick=function(){syncSelectedChatOnDemand(x.jid||selectedLiveJid,true);};
        fb.appendChild(reloadBtn);
        if(x.text&&x.text!=='🖼️ Image'){
          const cap=document.createElement('div');cap.textContent=x.text;cap.style.marginTop='4px';fb.appendChild(cap);
        }
        d.insertBefore(fb,d.lastChild);
      };
      d.appendChild(img);
    }

    const hideMediaLabel=(isWaPhoto&&(x.text==='🖼️ Image'||x.text==='👁️ View-Once Photo'))||(isWaVideo&&(x.text==='🎥 Video'||x.text==='👁️ View-Once Video'));
    if(!hideMediaLabel){
      const body=document.createElement('div');
      body.dataset.waFallback='1';
      body.style.cssText='white-space:pre-wrap;overflow-wrap:anywhere;font-size:14px;line-height:1.45';
      body.textContent=x.text;
      d.appendChild(body);
    }

    const time=document.createElement('div');
    time.style.cssText=isOut
      ?'font-size:10px;color:#a7f3d0;text-align:right;margin-top:4px;white-space:nowrap'
      :'font-size:10px;color:#9ca3af;text-align:right;margin-top:4px;white-space:nowrap';
    const timeStr=aairaFormatDateTime(Number(x.timestamp)||Date.now());
    time.textContent=timeStr+(isOut?' ✓✓':'');
    d.appendChild(time);

    messages.appendChild(d);
  });

  if(forceScroll||selectedLiveJid!==lastRenderedLiveJid||wasNearBottom){
    messages.scrollTop=messages.scrollHeight;
  }
  lastRenderedLiveJid=selectedLiveJid;
}

async function sendLiveChatReply(){
  if(isSendingWaReply)return;
  if(!selectedLiveJid){alert('Pehle contact select karein');return;}
  const input=document.getElementById('liveChatReply'),btn=document.getElementById('waSendBtn'),text=input.value.trim();
  if(!text)return;
  isSendingWaReply=true;
  if(btn)btn.disabled=true;
  try{
    const r=await fetch('/api/live-chat/send',{
      method:'POST',
      headers:{'Content-Type':'application/json'},
      body:JSON.stringify({jid:selectedLiveJid,text:text})
    });
    const d=await r.json().catch(()=>({}));
    if(!r.ok){alert(d.error||'Message send nahi hua');return;}
    const currentItem=[...liveChatItems].reverse().find(function(x){return x.jid===selectedLiveJid;});
    const currentPhone=currentItem?.phoneNumber||(selectedLiveJid?.endsWith('@s.whatsapp.net')?selectedLiveJid.split('@')[0]:'');
    const currentContactName=currentItem?.contactName||'';
    const item=d.item||{
      id:'local_'+Date.now(),
      jid:selectedLiveJid,
      phoneNumber:currentPhone,
      contactName:currentContactName,
      text:text,
      fromMe:true,
      timestamp:Date.now()
    };
    if(!item.phoneNumber&&currentPhone)item.phoneNumber=currentPhone;
    if(!item.contactName&&currentContactName)item.contactName=currentContactName;
    if(!liveChatItems.some(function(x){return x.id===item.id;})){
      liveChatItems.push(item);
    }
    input.value='';
    renderLiveChats(true);
  }catch(e){alert('Server connection failed');}
  finally{isSendingWaReply=false;if(btn)btn.disabled=false;}
}
function openWaPhotoViewer(src,caption){
  const m=document.getElementById('waPhotoViewerModal');
  document.getElementById('waPhotoViewerImg').src=src;
  document.getElementById('waPhotoViewerDownload').href=src;
  document.getElementById('waPhotoViewerCaption').textContent=(caption&&caption!=='🖼️ Image')?caption:'';
  m.style.display='flex';
}
function closeWaPhotoViewer(){
  const m=document.getElementById('waPhotoViewerModal');
  m.style.display='none';
  document.getElementById('waPhotoViewerImg').src='';
}
document.addEventListener('keydown',function(e){if(e.key==='Escape')closeWaPhotoViewer();});
function triggerWaPhotoPick(){
  if(!selectedLiveJid){alert('Pehle contact select karein');return;}
  document.getElementById('waPhotoFileInput').click();
}
async function readFileAsCompressedDataUrl(file){
  const rawUrl=await new Promise(function(resolve,reject){
    const reader=new FileReader();
    reader.onload=function(){resolve(String(reader.result||''));};
    reader.onerror=function(){reject(new Error('Photo read nahi hua.'));};
    reader.readAsDataURL(file);
  });
  const supportedMime=new RegExp('^data:image/(png|jpeg|jpg|webp|gif);base64,','i').test(rawUrl);
  if(file.size<=1400*1024&&supportedMime){
    return rawUrl;
  }
  return await new Promise(function(resolve){
    const img=new Image();
    img.onload=function(){
      const maxDim=1600;
      let w=img.naturalWidth||img.width||800;
      let h=img.naturalHeight||img.height||800;
      if(w>maxDim||h>maxDim){
        if(w>=h){h=Math.round((h*maxDim)/w);w=maxDim;}
        else{w=Math.round((w*maxDim)/h);h=maxDim;}
      }
      const canvas=document.createElement('canvas');
      canvas.width=w;canvas.height=h;
      const ctx=canvas.getContext('2d');
      ctx.drawImage(img,0,0,w,h);
      resolve(canvas.toDataURL('image/jpeg',0.85));
    };
    img.onerror=function(){resolve(rawUrl);};
    img.src=rawUrl;
  });
}
document.getElementById('waPhotoFileInput').addEventListener('change',async function(e){
  const file=e.target.files&&e.target.files[0];
  e.target.value='';
  if(!file||!selectedLiveJid)return;
  const btn=document.getElementById('waAttachPhotoBtn');
  const captionInput=document.getElementById('liveChatReply');
  btn.disabled=true;
  try{
    const imageDataUrl=await readFileAsCompressedDataUrl(file);
    const r=await fetch('/api/live-chat/send-photo',{
      method:'POST',
      headers:{'Content-Type':'application/json'},
      body:JSON.stringify({jid:selectedLiveJid,imageDataUrl:imageDataUrl,caption:captionInput.value.trim()})
    });
    const d=await r.json();
    if(!r.ok){alert(d.error||'Photo send nahi hua');return;}
    captionInput.value='';
    if(d.item&&!liveChatItems.some(function(x){return x.id===d.item.id;})){
      liveChatItems.push(d.item);
      renderLiveChats();
    }
  }catch(err){alert('Photo send failed: '+(err&&err.message?err.message:'error'));}
  finally{btn.disabled=false;}
});
syncLiveChatHistory();

let activePlatform='wa',tgCachedChats=[],tgSelectedChatId=null,tgFolder='direct',tgStreamSource=null,tgReconnectTried=false;
function switchUserPlatform(platform){
  activePlatform=platform==='tg'?'tg':'wa';
  const isTg=activePlatform==='tg';
  document.getElementById('userTabWa').classList.toggle('active-platform',!isTg);
  document.getElementById('userTabTg').classList.toggle('active-platform',isTg);
  document.getElementById('waHeaderActions').style.display=isTg?'none':'flex';
  document.getElementById('waMainCards').style.display=isTg?'none':'block';
  document.getElementById('liveChatPanel').style.display='none';
  document.getElementById('tgUserView').style.display=isTg?'block':'none';
  if(isTg){tgRefreshStatus();}else{if(tgStreamSource){try{tgStreamSource.close();}catch(_){}tgStreamSource=null;}backToMainDashboard();}
}
async function tgApi(path,body){
  const r=await fetch('/api/tg'+path,{
    method:body!==undefined?'POST':'GET',
    credentials:'same-origin',
    cache:'no-store',
    headers:body!==undefined?{'Content-Type':'application/json'}:{},
    body:body!==undefined?JSON.stringify(body):undefined
  });
  const d=await r.json().catch(()=>({}));
  if(!r.ok)throw new Error(d.error||('Request failed ('+r.status+')'));
  return d;
}
async function tgRefreshStatus(){
  try{
    const d=await tgApi('/me');
    document.getElementById('tgMainPanel').style.display='block';
    const u=d.user||{};
    document.getElementById('tgDisplayNameInp').value=d.displayName||u.name||u.username||'VIHUHUHU';
    document.getElementById('tgDisplayNameMsg').textContent='Current greeting name: '+(d.displayName||'VIHUHUHU');
    const warn=document.getElementById('tgCfgWarn');
    warn.style.display=d.telegramConfigured===false?'block':'none';
    if(d.telegramConfigured===false)warn.textContent='⚠️ TELEGRAM_API_ID aur TELEGRAM_API_HASH configure nahi hain.';
    const connected=!!(u.telegram&&u.telegram.connected);
    const live=!!(u.telegram&&u.telegram.live);
    const cp=document.getElementById('tgConnPill');
    if(connected&&live){cp.textContent='Connected ✅';cp.className='pill green';}
    else if(connected){cp.textContent='Reconnecting ⏳';cp.className='pill red';if(!tgReconnectTried&&d.telegramConfigured!==false){tgReconnectTried=true;tgApi('/telegram/reconnect',{}).then(()=>tgRefreshStatus()).catch(()=>{});}}
    else{cp.textContent='Disconnected ❌';cp.className='pill red';}
    document.getElementById('tgConnectPanel').style.display=(connected&&live)?'none':'block';
    document.getElementById('tgDisconnectBtn').style.display=connected?'block':'none';
    document.getElementById('tgIdentityBox').style.display=connected?'block':'none';
    if(connected){
      document.getElementById('tgIdName').textContent='Linked Account: '+(u.telegram.firstName||u.name||'Telegram User');
      document.getElementById('tgIdHandle').textContent=(u.telegram.username?'@'+u.telegram.username+' · ':'')+(u.telegram.phone||'');
      document.getElementById('tgIdAccount').textContent='AAIRA Account: +'+(window.__waOwnerPhone||u.phone||'');
    }else if(!document.getElementById('tgPhoneInp').value&&(u.phone||window.__waOwnerPhone)){
      document.getElementById('tgPhoneInp').value=u.phone||window.__waOwnerPhone;
    }
    const bp=document.getElementById('tgBotPill');bp.textContent=d.botActive!==false?'ON ✅':'OFF ❌';bp.className='pill '+(d.botActive!==false?'green':'red');
    const ap=document.getElementById('tgAutoPill');ap.textContent=d.autoReply?'ON ✅':'OFF ❌';ap.className='pill '+(d.autoReply?'green':'red');
    const tp=document.getElementById('tgPresencePill');if(tp){tp.textContent=!(connected&&live)?'Disconnected ❌':(d.ownerOnline?'Online 🟢 (Bot Paused)':'Offline ⚫ (Bot Ready)');tp.className='pill '+(connected&&live&&!d.ownerOnline?'green':'red');}
    const top=document.getElementById('tgOfflinePill');if(top){const on=d.offlineOnly!==false;top.textContent=on?'ON ✅':'OFF (Always Reply)';top.className='pill '+(on?'green':'red');}
    await tgLoadChats();
  }catch(e){
    document.getElementById('tgMainPanel').style.display='block';
    document.getElementById('tgPairErr').textContent='Telegram status error: '+(e&&e.message?e.message:'Retry');
  }
}
async function tgSetBot(enabled){try{await tgApi('/telegram/bot-toggle',{enabled});await tgRefreshStatus();}catch(e){alert(e.message);}}
async function tgSetAuto(enabled){try{await tgApi('/telegram/auto-reply',{enabled});await tgRefreshStatus();}catch(e){alert(e.message);}}
async function tgSetOfflineOnly(enabled){try{await tgApi('/telegram/offline-only',{enabled});await tgRefreshStatus();}catch(e){alert(e.message);}}
async function tgSaveDisplayName(){try{const dn=document.getElementById('tgDisplayNameInp').value.trim();const d=await tgApi('/settings/display-name',{displayName:dn});document.getElementById('tgDisplayNameMsg').textContent=d.message||'Saved 💗';}catch(e){document.getElementById('tgDisplayNameMsg').textContent=e.message;}}
function tgResetSteps(){document.getElementById('tgStepPhone').style.display='block';document.getElementById('tgStepCode').style.display='none';document.getElementById('tgStep2fa').style.display='none';document.getElementById('tgPairMsg').textContent='';document.getElementById('tgPairErr').textContent='';}
async function tgRequestCode(force){
  const err=document.getElementById('tgPairErr'),msg=document.getElementById('tgPairMsg');
  const b1=document.getElementById('tgReqCodeBtn'),b2=document.getElementById('tgForceCodeBtn');
  err.textContent='';msg.textContent='⏳ Telegram login code bheja ja raha hai...';b1.disabled=true;b2.disabled=true;
  try{
    const d=await tgApi('/telegram/send-code',{phone:document.getElementById('tgPhoneInp').value.trim(),force:!!force});
    document.getElementById('tgStepPhone').style.display='none';
    document.getElementById('tgStepCode').style.display='block';
    msg.textContent='✅ '+(d.message||'Telegram app me aaya 5-digit code daalein.');
  }catch(e){msg.textContent='';err.textContent='❌ '+e.message;}
  finally{b1.disabled=false;b2.disabled=false;}
}
async function tgResendCode(){
  const err=document.getElementById('tgPairErr'),msg=document.getElementById('tgPairMsg');
  err.textContent='';msg.textContent='⏳ Code resend ho raha hai...';
  try{const d=await tgApi('/telegram/resend-code',{});msg.textContent='✅ '+(d.message||'Code dobara bhej diya.');}catch(e){msg.textContent='';err.textContent='❌ '+e.message;}
}
async function tgVerifyCode(){
  const btn=document.getElementById('tgVerifyCodeBtn'),err=document.getElementById('tgPairErr'),msg=document.getElementById('tgPairMsg');
  err.textContent='';btn.disabled=true;
  try{
    const d=await tgApi('/telegram/verify-code',{code:document.getElementById('tgOtpInp').value.trim()});
    if(d.needsPassword){
      document.getElementById('tgStepCode').style.display='none';
      document.getElementById('tgStep2fa').style.display='block';
      msg.textContent='🔐 Telegram 2FA Password daalein:';
    }else{tgResetSteps();await tgRefreshStatus();}
  }catch(e){err.textContent='❌ '+e.message;}
  finally{btn.disabled=false;}
}
async function tgVerify2fa(){
  const btn=document.getElementById('tgVerify2faBtn'),err=document.getElementById('tgPairErr');
  err.textContent='';btn.disabled=true;
  try{
    await tgApi('/telegram/verify-password',{password:document.getElementById('tg2faInp').value});
    document.getElementById('tg2faInp').value='';tgResetSteps();await tgRefreshStatus();
  }catch(e){err.textContent='❌ '+e.message;}
  finally{btn.disabled=false;}
}
async function tgDisconnectSession(){if(!confirm('Telegram account disconnect karein?'))return;try{await tgApi('/telegram/disconnect',{});tgSelectedChatId=null;await tgRefreshStatus();}catch(e){alert(e.message);}}
function openTgLiveDashboard(){
  document.getElementById('mainHeader').style.display='none';
  document.getElementById('tgMainCards').style.display='none';
  document.getElementById('tgLivePanel').style.display='block';
  tgLoadChats();
  loadTgPresence(true);
  if(tgPresPollTimer)clearInterval(tgPresPollTimer);
  tgPresPollTimer=setInterval(function(){
    const p=document.getElementById('tgLivePanel');
    if(p&&p.style.display!=='none')loadTgPresence(false);
  },10000);
  tgConnectStream();
}
function backToTgDashboard(){
  if(tgPresPollTimer){clearInterval(tgPresPollTimer);tgPresPollTimer=null;}
  if(tgStreamSource){try{tgStreamSource.close();}catch(_){}tgStreamSource=null;}
  document.getElementById('mainHeader').style.display='';
  document.getElementById('tgLivePanel').style.display='none';
  document.getElementById('tgMainCards').style.display='block';
}
function tgConnectStream(){
  if(tgStreamSource){try{tgStreamSource.close();}catch(_){}tgStreamSource=null;}
  if(typeof EventSource==='undefined')return;
  tgStreamSource=new EventSource('/api/tg/telegram/stream');
  const sp=document.getElementById('tgStreamPill');
  tgStreamSource.addEventListener('ready',()=>{if(sp){sp.textContent='Live auto-sync active';sp.className='pill green';}});
  tgStreamSource.addEventListener('message',async(ev)=>{
    try{const d=JSON.parse(ev.data);await tgLoadChats();if(tgSelectedChatId&&d.chatId===tgSelectedChatId){tgAppendBubble(d.message);const box=document.getElementById('tgChatMessages');box.scrollTop=box.scrollHeight;}}catch(_){}
  });
  tgStreamSource.addEventListener('refresh',async(ev)=>{
    try{const d=JSON.parse(ev.data||'{}');await tgLoadChats();if(tgSelectedChatId&&(!d.chatId||d.chatId===tgSelectedChatId))await tgOpenChat(tgSelectedChatId,false);}catch(_){}
  });
  tgStreamSource.onerror=()=>{if(sp){sp.textContent='Reconnecting…';sp.className='pill red';}};
}
function tgGetType(c){if(c&&(c.chatType==='personal'||c.chatType==='group'||c.chatType==='channel'))return c.chatType;return c&&c.isPrivate!==false?'personal':'group';}
function setTgFolder(f){
  tgFolder=f;
  document.getElementById('tgTabPersonal').classList.toggle('active-folder',f==='direct');
  document.getElementById('tgTabChannels').classList.toggle('active-folder',f==='unmuted_channels');
  document.getElementById('tgTabGroups').classList.toggle('active-folder',f==='groups');
  document.getElementById('tgTabAll').classList.toggle('active-folder',f==='all');
  renderTgChats();
}
async function tgLoadChats(){try{const d=await tgApi('/telegram/chats');tgCachedChats=d.chats||[];renderTgChats();}catch(_){}}
async function tgResyncChats(){const b=document.getElementById('tgRefreshChatsBtn');b.disabled=true;b.textContent='⏳ SYNCING...';try{await tgApi('/telegram/resync',{});await tgLoadChats();}catch(e){alert(e.message);}finally{b.disabled=false;b.textContent='↻ REFRESH / SYNC ALL';}}
function renderTgChats(){
  const all=tgCachedChats||[];
  const pCnt=all.filter(c=>tgGetType(c)==='personal').length;
  const cCnt=all.filter(c=>tgGetType(c)==='channel'&&!c.isMuted).length;
  const gCnt=all.filter(c=>tgGetType(c)==='group').length;
  document.getElementById('tgChatTotal').textContent=String(all.length);
  document.getElementById('tgCntPersonal').textContent=String(pCnt);
  document.getElementById('tgCntChannels').textContent=String(cCnt);
  document.getElementById('tgCntGroups').textContent=String(gCnt);
  document.getElementById('tgCntAll').textContent=String(all.length);
  const q=(document.getElementById('tgChatSearch').value||'').trim().toLowerCase();
  const vis=all.filter(c=>{
    const t=tgGetType(c);
    if(tgFolder==='direct'&&t!=='personal')return false;
    if(tgFolder==='unmuted_channels'&&(t!=='channel'||c.isMuted))return false;
    if(tgFolder==='groups'&&t!=='group')return false;
    if(q){const hay=((c.title||'')+' '+(c.username||'')+' '+(c.id||'')).toLowerCase();if(!hay.includes(q))return false;}
    return true;
  });
  const root=document.getElementById('tgChatContacts');root.replaceChildren();
  if(!vis.length){const p=document.createElement('p');p.className='note';p.textContent=tgFolder==='direct'?'Koi personal Telegram chat nahi mila.':tgFolder==='unmuted_channels'?'Koi unmuted channel nahi mila.':'Koi Telegram chat nahi mila.';root.appendChild(p);return;}
  vis.forEach(c=>{
    const t=tgGetType(c);
    const icon=t==='personal'?'👤 ':t==='channel'?(c.isMuted?'📢🔇 ':'📢🔔 '):'👥 ';
    const b=document.createElement('button');b.type='button';
    b.style.cssText='display:grid;gap:3px;width:100%;text-align:left;padding:10px 11px;margin:4px 0;background:'+(tgSelectedChatId===c.id?'rgba(16,185,129,0.16)':'rgba(16,16,20,0.85)')+';border:1px solid '+(tgSelectedChatId===c.id?'#10b981':'#444');
    const topRow=document.createElement('div');
    topRow.style.cssText='display:flex;justify-content:space-between;align-items:center;gap:6px';
    const st=document.createElement('strong');st.style.cssText='overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1';st.textContent=icon+(c.aiPaused?'⏸️ ':'')+(c.chatDeleted?'🗑️ ':'')+(c.title||c.id)+(c.deletedCount?' ['+c.deletedCount+' saved]':'')+(c.aiPaused?' [STOP]':'');
    const td=document.createElement('span');td.style.cssText='font-size:10px;color:#9ca3af;white-space:nowrap';td.textContent=c.updatedAt?aairaFormatListTime(c.updatedAt):'';
    topRow.append(st,td);
    const sm=document.createElement('small');sm.style.cssText='font-size:11px;color:#aaa;overflow:hidden;text-overflow:ellipsis;white-space:nowrap';sm.textContent=c.lastMessage||'No messages';
    b.append(topRow,sm);b.onclick=()=>tgOpenChat(c.id,true);root.appendChild(b);
  });
}
function tgAppendBubble(m){
  const box=document.getElementById('tgChatMessages');
  if(!m||box.querySelector('[data-tg-mid="'+String(m.id)+'"]'))return;
  const isMe=m.from==='me';
  const el=document.createElement('div');
  el.className='bubble '+(isMe?'out':'in');
  el.dataset.tgMid=String(m.id||'');
  if(m.isDeleted){
    el.style.border='1px dashed #ef4444';
    const delB=document.createElement('div');
    delB.style.cssText='font-size:10px;font-weight:bold;color:#fca5a5;background:rgba(127,29,29,0.55);border:1px solid #ef4444;border-radius:6px;padding:2px 7px;margin-bottom:5px;display:inline-block';
    delB.textContent='🗑️ Deleted (Saved by AAIRA)';
    el.appendChild(delB);
  }
  if(m.isViewOnce){
    const voB=document.createElement('div');
    voB.style.cssText='font-size:10px;font-weight:bold;color:#67e8f9;background:rgba(8,51,68,0.65);border:1px solid #06b6d4;border-radius:6px;padding:2px 7px;margin-bottom:5px;margin-left:4px;display:inline-block';
    voB.textContent='👁️ View-Once Saved';
    el.appendChild(voB);
  }
  if(m.botReply){const tg=document.createElement('div');tg.className='bot-tag';tg.textContent='✦ AAIRA Bot';el.appendChild(tg);}
  const isTgVideo=!!(m.hasVideo||m.text==='🎥 Video'||m.text==='👁️ View-Once Video'||(m.text&&(m.text.indexOf('🎥 Video')===0||m.text.indexOf('👁️ View-Once Video')===0)));
  const isTgAudio=!isTgVideo&&!!(m.hasAudio||m.text==='🎤 Voice message'||m.text==='🔊 Audio message'||m.text==='👁️ View-Once Voice');
  const isTgDoc=!isTgVideo&&!isTgAudio&&!!(m.hasDoc||(m.text&&m.text.indexOf('📎 Document')===0));
  const isTgPhoto=!isTgVideo&&!isTgAudio&&!isTgDoc&&!!(m.hasPhoto||m.isSticker||m.text==='🖼️ Photo'||m.text==='🎭 Sticker'||m.text==='👁️ View-Once Photo');
  if(m.isEdited&&m.editedFrom){
    const edB=document.createElement('div');
    edB.style.cssText='font-size:10px;color:#fde68a;background:rgba(120,53,15,0.45);border:1px solid #f59e0b;border-radius:6px;padding:3px 7px;margin-bottom:5px';
    edB.textContent='✏️ Edited — Pehle tha: '+m.editedFrom;
    el.appendChild(edB);
  }
  if(isTgAudio&&tgSelectedChatId&&m.id&&new RegExp('^[0-9]+$').test(String(m.id))){
    const url='/api/tg/telegram/media/'+encodeURIComponent(tgSelectedChatId)+'/'+encodeURIComponent(m.id);
    const wrap=document.createElement('div');wrap.style.cssText='margin:4px 0 6px';
    const au=document.createElement('audio');au.controls=true;au.preload='metadata';au.src=url;au.style.cssText='max-width:100%;height:34px;display:block';
    wrap.appendChild(au);
    const dl=document.createElement('a');dl.href=url;dl.download='telegram-audio.ogg';dl.textContent='⬇ Save Audio';dl.style.cssText='display:inline-block;margin-top:4px;font-size:11px;color:#6ee7b7;text-decoration:none;background:rgba(16,185,129,0.14);border:1px solid #10b981;border-radius:6px;padding:2px 8px';
    wrap.appendChild(dl);
    el.appendChild(wrap);
  }else if(isTgDoc&&tgSelectedChatId&&m.id&&new RegExp('^[0-9]+$').test(String(m.id))){
    const url='/api/tg/telegram/media/'+encodeURIComponent(tgSelectedChatId)+'/'+encodeURIComponent(m.id);
    const fn=m.docName||String(m.text||'').replace(/^📎 Document:\s*/,'')||'file';
    const dl=document.createElement('a');dl.href=url;dl.download=fn;dl.textContent='⬇ Save File: '+fn;
    dl.style.cssText='display:inline-block;margin:4px 0 6px;font-size:12px;color:#93c5fd;text-decoration:none;background:rgba(30,58,138,0.4);border:1px solid #3b82f6;border-radius:8px;padding:5px 10px';
    el.appendChild(dl);
  }else if(isTgVideo&&tgSelectedChatId&&m.id&&new RegExp('^[0-9]+$').test(String(m.id))){
    const url='/api/tg/telegram/media/'+encodeURIComponent(tgSelectedChatId)+'/'+encodeURIComponent(m.id);
    const wrap=document.createElement('div');wrap.style.cssText='margin:4px 0 6px';
    const vd=document.createElement('video');vd.className='chat-photo';vd.controls=true;vd.playsInline=true;vd.preload='metadata';vd.style.background='#000';vd.style.cursor='pointer';vd.src=url;
    vd.onerror=()=>{
      const tries=Number(vd.dataset.retries||'0');
      if(tries<2){vd.dataset.retries=String(tries+1);setTimeout(()=>{vd.src=url+'?r='+Date.now();vd.load();},2000);return;}
      wrap.remove();
      if(!el.querySelector('[data-tg-fb]')&&(!m.text||m.text==='🎥 Video'||m.text==='👁️ View-Once Video')){const fb=document.createElement('div');fb.dataset.tgFb='1';fb.textContent=m.text||'🎥 Video';el.appendChild(fb);}
    };
    wrap.appendChild(vd);
    const dl=document.createElement('a');dl.href=url;dl.download='telegram-video.mp4';dl.textContent='⬇ Save Video';dl.style.cssText='display:inline-block;margin-top:4px;font-size:11px;color:#6ee7b7;text-decoration:none;background:rgba(16,185,129,0.14);border:1px solid #10b981;border-radius:6px;padding:2px 8px';
    wrap.appendChild(dl);
    el.appendChild(wrap);
  }else if(isTgPhoto&&tgSelectedChatId&&m.id&&new RegExp('^[0-9]+$').test(String(m.id))){
    const url='/api/tg/telegram/media/'+encodeURIComponent(tgSelectedChatId)+'/'+encodeURIComponent(m.id);
    const im=document.createElement('img');im.className='chat-photo';im.loading='lazy';im.alt='Telegram photo';im.src=url;im.title='Click to view full photo';
    im.onclick=()=>openWaPhotoViewer(url,m.text);
    im.onerror=()=>{im.remove();if(!el.querySelector('[data-tg-fb]')&&(!m.text||m.text==='🖼️ Photo'||m.text==='👁️ View-Once Photo')){const fb=document.createElement('div');fb.dataset.tgFb='1';fb.textContent=m.text||'🖼️ Photo';el.appendChild(fb);}};
    el.appendChild(im);
  }
  const hideTgLabel=(isTgPhoto&&(m.text==='🖼️ Photo'||m.text==='👁️ View-Once Photo'))||(isTgVideo&&(m.text==='🎥 Video'||m.text==='👁️ View-Once Video'));
  if(m.text&&!hideTgLabel){const bd=document.createElement('div');bd.textContent=m.text;el.appendChild(bd);}
  if(m.at){
    const dKey=aairaDayKey(m.at);
    const existingSeps=box.querySelectorAll('[data-tg-day]');
    const lastSep=existingSeps.length?existingSeps[existingSeps.length-1].dataset.tgDay:'';
    if(dKey!==lastSep){
      const sep=document.createElement('div');
      sep.dataset.tgDay=dKey;
      sep.style.cssText='align-self:center;margin:10px 0 6px;padding:3px 12px;font-size:11px;font-weight:bold;color:#e5e7eb;background:rgba(17,24,39,0.88);border:1px solid #374151;border-radius:12px';
      sep.textContent='📅 '+aairaDateHeading(m.at);
      box.appendChild(sep);
    }
    const tm=document.createElement('div');tm.className='message-time';tm.textContent=aairaFormatDateTime(m.at);el.appendChild(tm);
  }
  box.appendChild(el);
}
async function tgOpenChat(id,scroll){
  try{
    const d=await tgApi('/telegram/chat/'+encodeURIComponent(id));
    tgSelectedChatId=id;renderTgChats();
    const t=tgGetType(d.chat),px=t==='channel'?'📢 Channel: ':t==='group'?'👥 Group: ':'👤 Personal: ';
    document.getElementById('tgActiveHeader').textContent=px+(d.chat.title||id)+(d.chat.username?' (@'+d.chat.username+')':'');
    const box=document.getElementById('tgChatMessages');box.replaceChildren();
    const msgs=d.chat.messages||[];
    if(!msgs.length){const p=document.createElement('p');p.className='note';p.textContent='Is chat me abhi koi message nahi hai.';box.appendChild(p);}
    else{
      const olderId=msgs.map(m=>Number(m.id)).filter(n=>Number.isFinite(n)&&n>0).sort((a,b)=>a-b)[0];
      if(olderId){
        const ob=document.createElement('button');ob.type='button';ob.textContent='⬆ Load Older Messages & Photos';
        ob.style.cssText='width:100%;margin:0 0 8px;padding:7px;font-size:12px;border-radius:8px;border:1px solid #10b981;background:rgba(16,185,129,0.14);color:#6ee7b7;cursor:pointer';
        ob.onclick=async()=>{ob.disabled=true;ob.textContent='⏳ Loading...';try{await tgApi('/telegram/chat/'+encodeURIComponent(id)+'?limit=200&beforeId='+olderId);await tgOpenChat(id,false);}catch(e){ob.textContent='Retry: Load Older';ob.disabled=false;}};
        box.appendChild(ob);
      }
      msgs.forEach(tgAppendBubble);
    }
    document.getElementById('tgReplyInp').disabled=false;
    document.getElementById('tgSendBtn').disabled=false;
    document.getElementById('tgAttachPhotoBtn').disabled=false;
    if(scroll)box.scrollTop=box.scrollHeight;
  }catch(e){alert(e.message);}
}
async function tgSendMessage(){
  const inp=document.getElementById('tgReplyInp'),txt=inp.value.trim();
  if(!tgSelectedChatId||!txt)return;
  try{await tgApi('/telegram/send',{chatId:tgSelectedChatId,text:txt});inp.value='';await tgOpenChat(tgSelectedChatId,true);}catch(e){alert(e.message);}
}
function triggerTgPhotoPick(){if(!tgSelectedChatId){alert('Pehle Telegram chat select karein');return;}document.getElementById('tgPhotoFileInp').click();}
document.getElementById('tgPhotoFileInp').addEventListener('change',async function(e){
  const f=e.target.files&&e.target.files[0];e.target.value='';if(!f||!tgSelectedChatId)return;
  const btn=document.getElementById('tgAttachPhotoBtn'),cap=document.getElementById('tgReplyInp');btn.disabled=true;
  try{
    const imageDataUrl=await readFileAsCompressedDataUrl(f);
    await tgApi('/telegram/send-photo',{chatId:tgSelectedChatId,imageDataUrl,caption:cap.value.trim()});
    cap.value='';await tgOpenChat(tgSelectedChatId,true);
  }catch(err){alert(err.message||'Telegram photo send failed');}
  finally{btn.disabled=false;}
});
</script>
</body></html>`;

const WEB_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const webSessions=new Map();
async function loadWebSessionsFromDb(){
  try{
    const r=await db.execute({sql:"SELECT key, data FROM sessions WHERE session_id = 'aaira_web_sessions'",args:[]});
    const now=Date.now();
    for(const row of r.rows||[]){
      try{
        const s=JSON.parse(row.data||'{}');
        if(row.key&&s.phone&&Number(s.expiresAt)>now){
          webSessions.set(row.key,{phone:canonicalPhone(s.phone),expiresAt:Number(s.expiresAt)});
        }
      }catch(_){}
    }
    if(webSessions.size)console.log('[AUTH] Restored active dashboard sessions:',webSessions.size);
  }catch(e){console.warn('[AUTH] Session restore failed:',e.message);}
}
function persistWebSession(token,session){
  db.execute({
    sql:"INSERT INTO sessions (session_id, key, data) VALUES ('aaira_web_sessions', ?, ?) ON CONFLICT(session_id, key) DO UPDATE SET data = excluded.data",
    args:[token,JSON.stringify(session)]
  }).catch(()=>{});
}
function deletePersistedWebSession(token){
  if(!token)return;
  db.execute({sql:"DELETE FROM sessions WHERE session_id = 'aaira_web_sessions' AND key = ?",args:[token]}).catch(()=>{});
}
function getWebSession(req){
  const token=(req.headers.cookie||'').split(';').map(x=>x.trim()).find(x=>x.startsWith('aaira_session='))?.slice(14);
  const session=token&&webSessions.get(token);
  if(session&&session.expiresAt>Date.now()) {
    session.phone = canonicalPhone(session.phone);
    return session;
  }
  if(token){webSessions.delete(token);deletePersistedWebSession(token);}
  return null;
}
function requireWebLogin(req,res,next){if(!getWebSession(req))return res.status(401).json({error:'Please login first.'});next();}
function createWebSession(phone,res){
  phone = canonicalPhone(phone);
  const token=require('crypto').randomBytes(32).toString('hex');
  const session={phone,expiresAt:Date.now()+WEB_SESSION_TTL_MS};
  webSessions.set(token,session);
  persistWebSession(token,session);
  res.setHeader('Set-Cookie','aaira_session='+token+'; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=604800');
}

app.post('/api/auth/register',async(req,res)=>{
  try{
    const rawPhone=String(req.body.phone||'').replace(/\D/g,'');
    const password=String(req.body.password||'');
    if(!/^\d{10,15}$/.test(rawPhone)||!/\S{6,64}$/.test(password))return res.status(400).json({error:'Phone valid karein aur password 6 se 64 characters ka rakhein (spaces nahi).'});
    const phone=canonicalPhone(rawPhone);
    const result=await aairaAuth.register(phone,password);
    if(result!=='created')return res.status(409).json({error:'Account already exists. Login karein.'});
    ensureTgSsoCookie(phone).catch(()=>{});
    res.json({success:true,message:'Registration successful! Ab aap turant login kar sakte hain.'});
  }catch(e){
    console.error('Register error:',e.message);
    res.status(500).json({error:'Account create nahi hua. Try again.'});
  }
});

app.post('/api/auth/login',async(req,res)=>{
  try{
    const rawPhone=String(req.body.phone||'').replace(/\D/g,'');
    const password=String(req.body.password||'');
    if(!/^\d{10,15}$/.test(rawPhone)||!/\S{6,64}$/.test(password))return res.status(400).json({error:'Phone/password format invalid. Password 6-64 characters ka hona chahiye (spaces nahi).'});
    const phone=canonicalPhone(rawPhone);
    const result=await aairaAuth.verify(phone,password);
    if(result!=='ok')return res.status(result==='pending'?403:result==='locked'?429:401).json({error:result==='pending'?'Account Pending Authorization hai. Admin approval ka wait karein.':result==='locked'?'5 galat password attempts ke baad account 15 minutes ke liye locked hai.':'Phone number ya password galat hai.'});
    createWebSession(phone,res);
    currentDashboardOwnerPhone=phone;
    ensureTgSsoCookie(phone).catch(()=>{});
    res.json({success:true,phone,message:'Login successful.'});
  }catch(e){
    console.error('Login error:',e.message);
    res.status(500).json({error:'Login failed. Try again.'});
  }
});

app.post('/api/auth/logout',(req,res)=>{
  const token=(req.headers.cookie||'').split(';').map(x=>x.trim()).find(x=>x.startsWith('aaira_session='))?.slice(14);
  if(token){webSessions.delete(token);deletePersistedWebSession(token);}
  res.setHeader('Set-Cookie','aaira_session=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT');
  res.json({success:true,message:'Logged out successfully.'});
});

app.post('/api/auth/forgot',async(req,res)=>{
  try{
    const rawPhone=String(req.body.phone||'').replace(/\D/g,'');
    const password=String(req.body.password||'');
    if(!/^\d{10,15}$/.test(rawPhone)||!/\S{6,64}$/.test(password)||req.body.confirm!=='DELETE')return res.status(400).json({error:'Phone, password, and DELETE confirmation required.'});
    const phone=canonicalPhone(rawPhone);
    const verified=await aairaAuth.verify(phone,password);
    if(verified!=='ok')return res.status(401).json({error:verified==='locked'?'Account 15 minutes locked hai.':'Phone number ya password galat hai.'});
    const result=await aairaAuth.deleteAccount(phone);
    await cleanupAccountRuntime(phone);
    await aairaAuth.deleteWhatsAppSession(phone);
    await aairaAuth.deleteAccountSettings(phone);
    res.json({success:true,message:result==='deleted'?'Account and stored WhatsApp session data deleted. You can register again.':'Account not found for this number.'});
  }catch(e){
    console.error('Delete account error:',e.message);
    res.status(500).json({error:'Account data delete failed.'});
  }
});

app.get('/api/settings/display-name',requireWebLogin,async(req,res)=>{
  try{
    const session=getWebSession(req);
    const displayName=await aairaAuth.getDisplayName(session.phone);
    res.json({success:true,displayName});
  }catch(e){
    console.error('Get greeting name error:',e.message);
    res.status(500).json({error:'Greeting name load nahi hua.'});
  }
});

app.post('/api/settings/display-name',requireWebLogin,async(req,res)=>{
  try{
    const session=getWebSession(req);
    const displayName=String(req.body.displayName||'').trim();
    if(!displayName||displayName.length>40)return res.status(400).json({error:'Naam 1-40 characters ka hona chahiye.'});
    await aairaAuth.setDisplayName(session.phone,displayName);
    currentDashboardOwnerPhone=session.phone;
    res.json({success:true,message:'Greeting name save ho gaya! 💗'});
  }catch(e){
    console.error('Save greeting name error:',e.message);
    res.status(500).json({error:'Greeting name save nahi hua.'});
  }
});

app.get('/', (req, res) => { res.setHeader('Cache-Control', 'no-store'); res.type('html').send(dashboardHtml); });

app.get('/api/live-chat/presence',requireWebLogin,async(req,res)=>{
  try{
    const owner=canonicalPhone(getWebSession(req).phone);
    await ensureWaSavedContactsLoaded(owner);
    const socket=accountSockets.get(owner);
    if(req.query.refresh==='1'&&socket&&accountStatus.get(owner)==='Connected'){
      if(typeof socket.sendPresenceUpdate==='function'){
        waBotLastSendAt.set(owner,Date.now());
        socket.sendPresenceUpdate('available').catch(()=>{});
      }
      enqueueAllSavedWaContacts(owner,socket,true);
    }
    const pMap=waContactPresence.get(owner)||new Map();
    const names=liveContactNames.get(owner)||new Map();
    const nums=liveContactNumbers.get(owner)||new Map();
    const subSet=waPresenceSubscribed.get(owner)||new Set();
    const savedSet=getOwnerSavedPersonalJids(owner);
    const now=Date.now();
    const online=[],recentOffline=[];
    const WINDOW_MS=5*60*1000;
    const STALE_ONLINE_MS=10*60*1000;
    for(const [jid,st] of pMap.entries()){
      if(!st||jid.endsWith('@g.us'))continue;
      const resolved=lidToPhoneJid.get(jid)||jid;
      const phone=nums.get(resolved)||nums.get(jid)||(resolved.endsWith('@s.whatsapp.net')?resolved.split('@')[0]:'');
      const rawName=names.get(resolved)||names.get(jid)||'';
      const name=isRealSavedName(rawName)?rawName:(phone?'+'+phone:resolved);
      if(st.online&&(now-st.updatedAt<=STALE_ONLINE_MS)){
        online.push({jid:resolved,name,phone,status:st.status||'online',updatedAt:st.updatedAt});
      }else{
        const offAt=st.online?st.updatedAt:(st.lastSeenAt||st.updatedAt||0);
        if(offAt>0&&now-offAt<=WINDOW_MS){
          recentOffline.push({jid:resolved,name,phone,status:'offline',lastSeenAt:offAt});
        }
      }
    }
    online.sort((a,b)=>b.updatedAt-a.updatedAt);
    recentOffline.sort((a,b)=>b.lastSeenAt-a.lastSeenAt);
    const stats=waPresenceStats.get(owner)||{events:0,lastEventAt:0,rawNodes:0,subErrors:0};
    res.json({
      success:true,
      online,
      recentOffline,
      windowMinutes:5,
      trackedCount:subSet.size,
      savedCount:savedSet.size,
      presenceEvents:stats.events,
      lastPresenceEventAt:stats.lastEventAt,
      rawPresenceNodes:stats.rawNodes,
      subscribeErrors:stats.subErrors,
      now
    });
  }catch(e){
    res.status(500).json({error:'Presence load failed.'});
  }
});

app.get('/api/live-chat/history',requireWebLogin,async(req,res)=>{
  try{
    const owner=canonicalPhone(getWebSession(req).phone);
    let b=liveChatBuffers.get(owner);
    if(!b||!b.length){
      b=await aairaAuth.loadLiveChatBuffer(owner);
      liveChatBuffers.set(owner,b||[]);
    }
    const names=liveContactNames.get(owner)||new Map();
    liveContactNames.set(owner,names);
    for(const x of b||[]){
      if(isRealSavedName(x.contactName)&&!names.has(x.jid)){
        names.set(x.jid,x.contactName.replace(/[\u200E\u200F\u202A-\u202E]/g,'').trim());
      }
    }
    const pausedSet=await ensureWaPausedLoaded(owner);
    const cleaned=(b||[]).filter(x=>x&&x.text&&!x.isPlaceholder&&!String(x.id||'').startsWith('chat_')&&x.text!=='ℹ️ Message update'&&x.text!=='💬 (Chat synced)'&&x.jid!=='status@broadcast'&&x.jid!=='0@s.whatsapp.net'&&!String(x.jid||'').endsWith('@newsletter')&&!String(x.jid||'').endsWith('@broadcast')).map(x=>{
      const rJid=lidToPhoneJid.get(x.jid)||x.jid;
      const saved=getResolvedWaName(owner,rJid,x.jid,x.contactName);
      const rPhone=x.phoneNumber||(rJid.endsWith('@s.whatsapp.net')?rJid.split('@')[0]:'');
      return {
        ...x,
        jid:rJid,
        ...(rPhone?{phoneNumber:rPhone}:{}),
        ...(pausedSet.has(rJid)||pausedSet.has(x.jid)?{aiPaused:true}:{}),
        contactName:saved
      };
    });
    const waStatus=accountStatus.get(owner)||'Disconnected';
    const waConnected=waStatus==='Connected'&&!!accountSockets.get(owner);
    const payload=JSON.stringify({success:true,items:cleaned,waConnected,waStatus});
    const acceptEnc=String(req.headers['accept-encoding']||'');
    if(payload.length>20480&&acceptEnc.includes('gzip')){
      const gz=await new Promise((resolve,reject)=>require('zlib').gzip(payload,(err,buf)=>err?reject(err):resolve(buf)));
      res.setHeader('Content-Type','application/json; charset=utf-8');
      res.setHeader('Content-Encoding','gzip');
      res.setHeader('Vary','Accept-Encoding');
      return res.send(gz);
    }
    res.setHeader('Content-Type','application/json; charset=utf-8');
    res.send(payload);
  }catch(e){
    console.error('[LIVE CHAT] History load failed:',e.message);
    res.status(500).json({error:'Live chat load failed'});
  }
});

app.get('/api/live-chat/stream',async(req,res)=>{
  const session=getWebSession(req);
  if(!session)return res.status(401).end('Login required');
  const owner=session.phone;
  let b=liveChatBuffers.get(owner);
  if(!b||!b.length){
    try{
      b=await aairaAuth.loadLiveChatBuffer(owner);
      liveChatBuffers.set(owner,b||[]);
    }catch(_){}
  }
  const names=liveContactNames.get(owner)||new Map();
  liveContactNames.set(owner,names);
  for(const x of b||[]){
    if(isRealSavedName(x.contactName)&&!names.has(x.jid)){
      names.set(x.jid,x.contactName.replace(/[\u200E\u200F\u202A-\u202E]/g,'').trim());
    }
  }
  const pausedSet=await ensureWaPausedLoaded(owner);
  const cleaned=(b||[]).filter(x=>x&&x.text&&!x.isPlaceholder&&!String(x.id||'').startsWith('chat_')&&x.text!=='ℹ️ Message update'&&x.text!=='💬 (Chat synced)'&&x.jid!=='status@broadcast'&&x.jid!=='0@s.whatsapp.net'&&!String(x.jid||'').endsWith('@newsletter')&&!String(x.jid||'').endsWith('@broadcast')).map(x=>{
    const rJid=lidToPhoneJid.get(x.jid)||x.jid;
    const saved=getResolvedWaName(owner,rJid,x.jid,x.contactName);
    const rPhone=x.phoneNumber||(rJid.endsWith('@s.whatsapp.net')?rJid.split('@')[0]:'');
    return {
      ...x,
      jid:rJid,
      ...(rPhone?{phoneNumber:rPhone}:{}),
      ...(pausedSet.has(rJid)||pausedSet.has(x.jid)?{aiPaused:true}:{}),
      contactName:saved
    };
  });
  res.setHeader('Content-Type','text/event-stream');
  res.setHeader('Cache-Control','no-cache, no-transform');
  res.setHeader('Connection','keep-alive');
  res.flushHeaders?.();
  const send=(event,data)=>res.write('event: '+event+'\ndata: '+JSON.stringify(data)+'\n\n');
  if(req.query.skipSnapshot!=='1'){
    send('snapshot',cleaned);
  }else{
    send('ready',{ok:true});
  }
  let listeners=liveChatListeners.get(owner);
  if(!listeners){listeners=new Set();liveChatListeners.set(owner,listeners)}
  const listener=item=>{
    if(item&&item.__event==='refresh'){
      send('refresh',{jid:item.jid||''});
      return;
    }
    if(item&&item.__event==='presence'){
      send('presence',{jid:item.jid,online:!!item.online,status:item.status||'offline',lastSeenAt:item.lastSeenAt||0,updatedAt:item.updatedAt||Date.now()});
      return;
    }
    const rJid=lidToPhoneJid.get(item.jid)||item.jid;
    const saved=getResolvedWaName(owner,rJid,item.jid,item.contactName);
    const rPhone=item.phoneNumber||(rJid.endsWith('@s.whatsapp.net')?rJid.split('@')[0]:'');
    const safeItem={
      ...item,
      jid:rJid,
      ...(rPhone?{phoneNumber:rPhone}:{}),
      ...(pausedSet.has(rJid)||pausedSet.has(item.jid)?{aiPaused:true}:{}),
      contactName:saved
    };
    send('message',safeItem);
  };
  listeners.add(listener);
  // While the user actively views Live WhatsApp, briefly mark companion active so WhatsApp pushes live contact presence nodes
  const actSock=accountSockets.get(owner);
  if(actSock&&accountStatus.get(owner)==='Connected'){
    if(typeof actSock.sendPresenceUpdate==='function'){
      waBotLastSendAt.set(owner,Date.now());
      actSock.sendPresenceUpdate('available').catch(()=>{});
    }
    enqueueAllSavedWaContacts(owner,actSock,false);
  }
  const keepAlive=setInterval(()=>res.write(': keep-alive\n\n'),25000);
  req.on('close',()=>{
    clearInterval(keepAlive);
    listeners.delete(listener);
    if(!listeners.size){
      liveChatListeners.delete(owner);
      const s=accountSockets.get(owner);
      if(s&&typeof s.sendPresenceUpdate==='function')s.sendPresenceUpdate('unavailable').catch(()=>{});
    }
  });
});

app.post('/api/live-chat/toggle-pause',requireWebLogin,async(req,res)=>{
  try{
    const owner=canonicalPhone(getWebSession(req).phone);
    const jid=String(req.body.jid||'').replace(/:\d+@/,'@');
    if(!/^(\d{8,20}@(s\.whatsapp\.net|lid)|[0-9_\-]+@g\.us)$/.test(jid)){
      return res.status(400).json({error:'Contact address invalid.'});
    }
    const paused=!!req.body.paused;
    await setWaChatPaused(owner,jid,paused);
    res.json({success:true,jid,paused});
  }catch(e){
    res.status(500).json({error:'Failed to update chat pause state.'});
  }
});

app.post('/api/live-chat/send',requireWebLogin,async(req,res)=>{
  const owner=canonicalPhone(getWebSession(req).phone),jid=String(req.body.jid||'').replace(/:\d+@/,'@'),text=String(req.body.text||'').trim();
  if(!/^(\d{8,20}@(s\.whatsapp\.net|lid)|[0-9_\-]+@g\.us)$/.test(jid))return res.status(400).json({error:'Contact address invalid.'});
  if(!text||text.length>4000)return res.status(400).json({error:'Message 1-4000 characters ka hona chahiye.'});
  const socket=accountSockets.get(owner);
  if(!socket||accountStatus.get(owner)!=='Connected')return res.status(503).json({error:'WhatsApp disconnected.'});
  beginWaBotSend(owner);
  let sent=null;
  try{
    sent=await socket.sendMessage(jid,{text});
    const pauseCmd=parseAairaPauseCommand(text);
    if(pauseCmd==='stop')await setWaChatPaused(owner,jid,true);
    else if(pauseCmd==='start')await setWaChatPaused(owner,jid,false);
    const item={id:sent?.key?.id||require('crypto').randomUUID(),jid,text,fromMe:true,timestamp:Date.now()};
    publishLiveChat(owner,item);
    res.json({success:true,item});
  }catch(e){
    console.error('[LIVE CHAT] Send failed:',e.message);
    res.status(500).json({error:'Message send failed.'});
  }finally{
    await finishWaBotSend(owner,socket,sent?.key?.id);
  }
});

function sendBufferWithRange(req,res,buffer,mime,cacheControl='private, max-age=3600'){
  const total=buffer.length;
  res.setHeader('Content-Type',mime||'application/octet-stream');
  res.setHeader('Accept-Ranges','bytes');
  res.setHeader('Cache-Control',cacheControl);
  const range=String(req.headers.range||'');
  const m=/bytes=(\d*)-(\d*)/i.exec(range);
  if(m&&total>0){
    let start=m[1]===''?0:parseInt(m[1],10);
    let end=m[2]===''?total-1:parseInt(m[2],10);
    if(m[1]===''&&m[2]!==''){
      start=Math.max(0,total-parseInt(m[2],10));
      end=total-1;
    }
    if(Number.isFinite(start)&&Number.isFinite(end)&&start>=0&&start<=end&&end<total){
      res.status(206);
      res.setHeader('Content-Range',`bytes ${start}-${end}/${total}`);
      res.setHeader('Content-Length',end-start+1);
      return res.send(buffer.subarray(start,end+1));
    }
  }
  res.setHeader('Content-Length',total);
  return res.send(buffer);
}

const waAvatarCache=new Map();
const WA_AVATAR_HIT_TTL_MS=6*60*60*1000;
const WA_AVATAR_MISS_TTL_MS=30*60*1000;

app.get('/api/live-chat/avatar/:jid',requireWebLogin,async(req,res)=>{
  try{
    const owner=canonicalPhone(getWebSession(req).phone);
    const rawJid=decodeURIComponent(String(req.params.jid||'')).replace(/:\d+@/,'@');
    if(!/^(\d{8,20}@(s\.whatsapp\.net|lid)|[0-9_\-]+@g\.us)$/.test(rawJid)){
      return res.status(400).end();
    }
    const targetJid=lidToPhoneJid.get(rawJid)||rawJid;
    const cacheKey=`${owner}:${targetJid}`;
    const now=Date.now();
    const cached=waAvatarCache.get(cacheKey);
    if(cached){
      if(cached.missing&&(now-cached.at<WA_AVATAR_MISS_TTL_MS))return res.status(404).end();
      if(!cached.missing&&cached.buf?.length&&(now-cached.at<WA_AVATAR_HIT_TTL_MS)){
        res.setHeader('Content-Type',cached.mime||'image/jpeg');
        res.setHeader('Cache-Control','private, max-age=3600');
        return res.send(cached.buf);
      }
    }
    const pathMod=require('path');
    const avatarDir=pathMod.join(waMediaDir,safeMediaName(owner),'avatars');
    const avatarFile=pathMod.join(avatarDir,safeMediaName(targetJid)+'.jpg');
    const socket=accountSockets.get(owner);
    if(!socket||accountStatus.get(owner)!=='Connected'||typeof socket.profilePictureUrl!=='function'){
      try{
        const diskBuf=await fsPromises.readFile(avatarFile);
        if(diskBuf?.length){
          res.setHeader('Content-Type','image/jpeg');
          res.setHeader('Cache-Control','private, max-age=3600');
          return res.send(diskBuf);
        }
      }catch{}
      return res.status(404).end();
    }
    let picUrl='';
    const tryJids=[targetJid];
    if(rawJid!==targetJid)tryJids.push(rawJid);
    if(targetJid.endsWith('@s.whatsapp.net')&&socket.signalRepository?.lidMapping?.getLIDForPN){
      try{const lid=await socket.signalRepository.lidMapping.getLIDForPN(targetJid);if(lid){const nl=String(lid).replace(/:\d+@/,'@');if(!tryJids.includes(nl))tryJids.push(nl);}}catch{}
    }
    for(const tj of tryJids){
      try{
        picUrl=await socket.profilePictureUrl(tj,'preview');
        if(picUrl)break;
      }catch{}
    }
    if(!picUrl){
      try{
        const diskBuf=await fsPromises.readFile(avatarFile);
        if(diskBuf?.length){
          waAvatarCache.set(cacheKey,{buf:diskBuf,mime:'image/jpeg',at:now,missing:false});
          res.setHeader('Content-Type','image/jpeg');
          res.setHeader('Cache-Control','private, max-age=3600');
          return res.send(diskBuf);
        }
      }catch{}
      waAvatarCache.set(cacheKey,{missing:true,at:now});
      if(waAvatarCache.size>500)waAvatarCache.delete(waAvatarCache.keys().next().value);
      return res.status(404).end();
    }
    const imgRes=await fetch(picUrl,{signal:AbortSignal.timeout(6000)});
    if(!imgRes.ok){
      waAvatarCache.set(cacheKey,{missing:true,at:now});
      return res.status(404).end();
    }
    const mime=String(imgRes.headers.get('content-type')||'image/jpeg').split(';')[0];
    const buf=Buffer.from(await imgRes.arrayBuffer());
    if(!buf.length||buf.length>512*1024)return res.status(404).end();
    waAvatarCache.set(cacheKey,{buf,mime,at:now,missing:false});
    if(waAvatarCache.size>300)waAvatarCache.delete(waAvatarCache.keys().next().value);
    fsPromises.mkdir(avatarDir,{recursive:true}).then(()=>fsPromises.writeFile(avatarFile,buf)).catch(()=>{});
    res.setHeader('Content-Type',mime);
    res.setHeader('Cache-Control','private, max-age=3600');
    return res.send(buf);
  }catch(_){
    return res.status(404).end();
  }
});

app.get('/api/live-chat/media/:msgId',requireWebLogin,async(req,res)=>{
  try{
    const owner=canonicalPhone(getWebSession(req).phone);
    const msgId=String(req.params.msgId||'');
    if(!msgId)return res.status(400).json({error:'Invalid media id.'});
    if(req.query.thumb==='1'){
      const tMedia=await readWaMediaFromDisk(owner,msgId,true);
      const mem=waMediaCache.get(`${owner}:${msgId}`);
      const candidate=(tMedia&&tMedia.mime?.startsWith('image/'))?tMedia:(mem&&mem.mime?.startsWith('image/')?mem:null);
      if(!candidate?.buffer?.length)return res.status(404).end();
      return sendBufferWithRange(req,res,candidate.buffer,candidate.mime||'image/jpeg');
    }
    const wantFullOnly=req.query.full==='1';
    const media=await resolveAndCacheWaMedia(owner,msgId,null,accountSockets.get(owner));
    if(!media||!media.buffer?.length||(wantFullOnly&&media.isThumb)){
      const logKey=`${owner}:${msgId}`;
      const hasRaw=waRawMediaMsgs.has(logKey);
      if(!waLoggedMedia404.has(logKey)){
        waLoggedMedia404.add(logKey);
        if(waLoggedMedia404.size>500)waLoggedMedia404.clear();
        console.warn('[LIVE CHAT] Media missing owner=',owner,'msgId=',msgId,'hasRaw=',hasRaw,'wantFull=',wantFullOnly);
      }
      return res.status(hasRaw?404:410).json({error:hasRaw?'Media still downloading.':'Old media not on server.',missing:!hasRaw});
    }
    return sendBufferWithRange(req,res,media.buffer,media.mime||'image/jpeg');
  }catch(e){
    console.error('[LIVE CHAT] Media load failed:',e.message);
    res.status(502).json({error:'Media load failed.'});
  }
});

app.post('/api/live-chat/sync-chat',requireWebLogin,async(req,res)=>{
  try{
    const owner=canonicalPhone(getWebSession(req).phone);
    const jid=String(req.body.jid||'').replace(/:\d+@/,'@');
    if(!/^(\d{8,20}@(s\.whatsapp\.net|lid)|[0-9_\-]+@g\.us)$/.test(jid)){
      return res.status(400).json({error:'Contact address invalid.'});
    }
    const socket=accountSockets.get(owner);
    if(!socket||accountStatus.get(owner)!=='Connected'||typeof socket.fetchMessageHistory!=='function'){
      return res.status(503).json({error:'WhatsApp disconnected.'});
    }
    if(!jid.endsWith('@g.us'))subscribeWaContactsPresence(owner,socket,[jid]).catch(()=>{});
    const buf=liveChatBuffers.get(owner)||[];
    const chatMsgs=buf
      .filter(x=>x&&!x.isPlaceholder&&x.id&&!String(x.id).startsWith('chat_')&&x.jid===jid)
      .sort((a,b)=>Number(a.timestamp||0)-Number(b.timestamp||0));
    const photoItems=chatMsgs.filter(x=>x.hasPhoto||x.hasVideo||x.hasAudio||x.hasDoc||(x.text&&(x.text.startsWith('🖼️')||x.text.startsWith('🎭')||x.text.startsWith('🎥')||x.text.startsWith('🎤')||x.text.startsWith('🔊')||x.text.startsWith('📎')||x.text.startsWith('👁️ View-Once'))));
    const mediaReqs=[];
    const resendKeys=[];
    for(const x of photoItems.slice(-60)){
      if(waRawMediaMsgs.has(`${owner}:${x.id}`)){
        mediaReqs.push(resolveAndCacheWaMedia(owner,x.id,null,socket).catch(()=>null));
      }else{
        const cached=await readWaMediaFromDisk(owner,x.id,false);
        if(!cached){
          const rawDisk=await readRawWaMediaFromDisk(owner,x.id);
          if(rawDisk){
            mediaReqs.push(resolveAndCacheWaMedia(owner,x.id,rawDisk,socket).catch(()=>null));
          }else{
            resendKeys.push({remoteJid:jid,fromMe:!!x.fromMe,id:x.id});
          }
        }
      }
    }
    if(mediaReqs.length){
      Promise.allSettled(mediaReqs).then(()=>notifyLiveChatRefresh(owner,jid));
    }
    if(resendKeys.length&&typeof socket.requestPlaceholderResend==='function'){
      for(const k of resendKeys.slice(-25)){
        socket.requestPlaceholderResend(k).catch(()=>{});
      }
    }
    // Use the oldest saved message as anchor so WhatsApp returns earlier messages & photos too
    const anchor=chatMsgs[0]||null;
    if(!anchor){
      return res.json({success:true,queued:mediaReqs.length>0||resendKeys.length>0,reason:mediaReqs.length?'Re-downloading cached media':'No anchor message yet'});
    }
    await socket.fetchMessageHistory(
      100,
      {remoteJid:jid,fromMe:!!anchor.fromMe,id:anchor.id},
      Number(anchor.timestamp||Date.now())
    );
    res.json({success:true,queued:true});
  }catch(e){
    console.warn('[LIVE CHAT] sync-chat failed:',e.message);
    res.json({success:false,error:e.message});
  }
});

app.post('/api/live-chat/send-photo',requireWebLogin,async(req,res)=>{
  const owner=canonicalPhone(getWebSession(req).phone);
  const jid=String(req.body.jid||'');
  const caption=String(req.body.caption||'').trim().slice(0,1000);
  if(!/^(\d{8,20}@(s\.whatsapp\.net|lid)|[0-9_\-]+@g\.us)$/.test(jid))return res.status(400).json({error:'Contact address invalid.'});
  const dataUrl=String(req.body.imageDataUrl||'');
  const match=/^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,([A-Za-z0-9+/=]+)$/i.exec(dataUrl);
  if(!match)return res.status(400).json({error:'Valid image (PNG/JPG/WEBP/GIF) chunein.'});
  const mime=match[1].toLowerCase()==='image/jpg'?'image/jpeg':match[1].toLowerCase();
  const buf=Buffer.from(match[2],'base64');
  if(!buf.length||buf.length>5*1024*1024)return res.status(400).json({error:'Photo 5 MB se kam hona chahiye.'});
  const socket=accountSockets.get(owner);
  if(!socket||accountStatus.get(owner)!=='Connected')return res.status(503).json({error:'WhatsApp disconnected.'});
  beginWaBotSend(owner);
  let sent=null;
  try{
    sent=await socket.sendMessage(jid,{image:buf,mimetype:mime,caption:caption||undefined});
    const msgId=sent?.key?.id||require('crypto').randomUUID();
    cacheWaMedia(owner,msgId,mime,buf);
    const item={id:msgId,jid,text:caption||'🖼️ Image',hasPhoto:true,fromMe:true,timestamp:Date.now()};
    publishLiveChat(owner,item);
    res.json({success:true,item});
  }catch(e){
    console.error('[LIVE CHAT] Photo send failed:',e.message);
    res.status(500).json({error:'Photo send failed.'});
  }finally{
    await finishWaBotSend(owner,socket,sent?.key?.id);
  }
});

app.post('/api/live-chat/resync',requireWebLogin,async(req,res)=>{
  try{
    const owner=canonicalPhone(getWebSession(req).phone);
    const socket=accountSockets.get(owner);
    const b=liveChatBuffers.get(owner)||(await aairaAuth.loadLiveChatBuffer(owner))||[];
    if(socket&&accountStatus.get(owner)==='Connected'){
      try{
        const { ALL_WA_PATCH_NAMES } = require('@whiskeysockets/baileys');
        if(typeof socket.resyncAppState==='function'&&Array.isArray(ALL_WA_PATCH_NAMES)){
          socket.resyncAppState(ALL_WA_PATCH_NAMES,false).catch(()=>{});
        }
      }catch(_){}
      try{
        enqueueAllSavedWaContacts(owner,socket,true);
      }catch(_){}
    }
    res.json({success:true,count:b.length,waConnected:accountStatus.get(owner)==='Connected'&&!!socket});
  }catch(e){
    res.status(500).json({error:e.message});
  }
});

app.get('/api/support/my-tickets',requireWebLogin,async(req,res)=>{
  try{
    const owner=getWebSession(req).phone;
    const ticketsRes=await db.execute({sql:'SELECT id,ticket_ref,title,description,status,created_at,updated_at FROM aaira_support_tickets WHERE user_phone = ? ORDER BY created_at DESC',args:[owner]});
    const tickets=ticketsRes.rows;
    const result=[];
    for(const t of tickets||[]){
      const messagesRes=await db.execute({sql:'SELECT id,sender_role,message,created_at FROM aaira_support_messages WHERE ticket_id = ? ORDER BY created_at ASC',args:[t.id]});
      result.push({...t,messages:messagesRes.rows||[]});
    }
    res.set('Cache-Control','no-store');
    res.json({tickets:result});
  }catch(e){
    console.error('[AAIRA SUPPORT] User tickets load failed:',e.message);
    res.status(500).json({error:'Support replies load nahi hue.'});
  }
});

app.post('/api/support/message',requireWebLogin,async(req,res)=>{
  try{
    const owner=getWebSession(req).phone,message=String(req.body.message||'').trim();
    if(message.length<10||message.length>2000)return res.status(400).json({error:'Problem message kam se kam 10 aur adhiktam 2000 characters ka hona chahiye.'});
    const ticketRef='TCK-'+Date.now().toString(36).toUpperCase();
    const ticketInsert=await db.execute({sql:`INSERT INTO aaira_support_tickets (ticket_ref,user_phone,title,description,priority,status,created_at,updated_at) VALUES (?,?,'AAIRA Support Message',?,'medium','open',datetime('now'),datetime('now')) RETURNING id,ticket_ref`,args:[ticketRef,owner,message]});
    const ticket=ticketInsert.rows[0];
    await db.execute({sql:`INSERT INTO aaira_support_messages (ticket_id,sender_role,message,created_at) VALUES (?,'user',?,datetime('now'))`,args:[ticket.id,message]});
    res.status(201).json({success:true,message:'Support message sent.',ticket});
  }catch(e){
    console.error('[AAIRA SUPPORT] Message submit failed:',e.message);
    res.status(500).json({error:'Support message send nahi hua. Thodi der baad try karein.'});
  }
});

// Unified Telegram Bot User Panel Proxy (/api/tg/* -> Railway tg-bot)
const TG_BOT_USER_BASE = String(
  process.env.TG_BOT_URL ||
  (process.env.RAILWAY_SERVICE_TG_BOT_URL ? 'https://' + process.env.RAILWAY_SERVICE_TG_BOT_URL : 'https://tg-bot-production-6a0d1da5.up.railway.app')
).replace(/\/+$/, '');
const tgUserCookies = new Map();

async function getTgUserCookie(owner) {
  owner = canonicalPhone(owner);
  if (tgUserCookies.has(owner)) return tgUserCookies.get(owner);
  try {
    await initUserDb(owner);
    const udb = getUserDb(owner);
    const r = await udb.execute({
      sql: "SELECT data FROM sessions WHERE session_id = ? AND key = 'tg_web_cookie'",
      args: ['account_' + owner]
    });
    const cookie = String(r.rows[0]?.data || '').trim();
    if (cookie) tgUserCookies.set(owner, cookie);
    return cookie;
  } catch {
    return '';
  }
}

async function setTgUserCookie(owner, cookie) {
  owner = canonicalPhone(owner);
  if (!owner || !cookie) return;
  tgUserCookies.set(owner, cookie);
  try {
    await initUserDb(owner);
    const udb = getUserDb(owner);
    await udb.execute({
      sql: `INSERT INTO sessions (session_id, key, data) VALUES (?, 'tg_web_cookie', ?)
            ON CONFLICT(session_id, key) DO UPDATE SET data = excluded.data`,
      args: ['account_' + owner, cookie]
    });
  } catch {}
}

async function clearTgUserCookie(owner) {
  owner = canonicalPhone(owner);
  tgUserCookies.delete(owner);
  try {
    const udb = getUserDb(owner);
    await udb.execute({
      sql: "DELETE FROM sessions WHERE session_id = ? AND key = 'tg_web_cookie'",
      args: ['account_' + owner]
    });
  } catch {}
}

async function ensureTgSsoCookie(owner, forceRefresh = false) {
  owner = canonicalPhone(owner);
  if (!forceRefresh) {
    const existing = await getTgUserCookie(owner);
    if (existing) return existing;
  }
  const ssoSecret = String(process.env.AAIRA_SSO_SECRET || '').trim();
  if (ssoSecret.length < 32) {
    throw new Error('Telegram dashboard SSO secret missing (AAIRA_SSO_SECRET).');
  }
  const displayName = String(await aairaAuth.getDisplayName(owner).catch(() => 'VIHUHUHU')).trim().slice(0, 40) || 'VIHUHUHU';
  const ts = String(Date.now());
  const sig = require('crypto').createHmac('sha256', ssoSecret).update(`${ts}:${owner}:${displayName}`).digest('hex');
  const r = await fetch(TG_BOT_USER_BASE + '/api/sso/bridge', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-aaira-sso-ts': ts,
      'x-aaira-sso-sig': sig
    },
    body: JSON.stringify({ phone: owner, displayName }),
    signal: AbortSignal.timeout(15000)
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) {
    throw new Error(d.error || 'Telegram dashboard SSO failed');
  }
  const setCookie = typeof r.headers.getSetCookie === 'function'
    ? r.headers.getSetCookie().join('; ')
    : (r.headers.get('set-cookie') || '');
  const m = /aaira_session=([^;]+)/.exec(setCookie);
  if (!m || !m[1]) throw new Error('Telegram session cookie missing from SSO bridge');
  const cookie = 'aaira_session=' + m[1];
  await setTgUserCookie(owner, cookie);
  return cookie;
}

async function proxyTgJson(req, res, tgPath, method = 'GET') {
  try {
    const owner = canonicalPhone(getWebSession(req).phone);
    let cookie = await ensureTgSsoCookie(owner, false);
    const sendReq = (ck) => {
      const headers = { cookie: ck };
      if (method === 'POST') headers['Content-Type'] = 'application/json';
      return fetch(TG_BOT_USER_BASE + tgPath, {
        method,
        headers,
        body: method === 'POST' ? JSON.stringify(req.body || {}) : undefined,
        signal: AbortSignal.timeout(25000)
      });
    };
    let r = await sendReq(cookie);
    if (r.status === 401) {
      await clearTgUserCookie(owner);
      cookie = await ensureTgSsoCookie(owner, true);
      r = await sendReq(cookie);
    }
    const d = await r.json().catch(() => ({}));
    res.status(r.status).json(d);
  } catch (e) {
    console.error('[TG USER PROXY]', tgPath, e.message);
    res.status(502).json({ error: e.message || 'Telegram service unreachable' });
  }
}

app.get('/api/tg/me', requireWebLogin, (req, res) => proxyTgJson(req, res, '/api/me', 'GET'));
app.post('/api/tg/settings/display-name', requireWebLogin, (req, res) => proxyTgJson(req, res, '/api/settings/display-name', 'POST'));
app.post('/api/tg/telegram/send-code', requireWebLogin, (req, res) => proxyTgJson(req, res, '/api/telegram/send-code', 'POST'));
app.post('/api/tg/telegram/resend-code', requireWebLogin, (req, res) => proxyTgJson(req, res, '/api/telegram/resend-code', 'POST'));
app.post('/api/tg/telegram/verify-code', requireWebLogin, (req, res) => proxyTgJson(req, res, '/api/telegram/verify-code', 'POST'));
app.post('/api/tg/telegram/verify-password', requireWebLogin, (req, res) => proxyTgJson(req, res, '/api/telegram/verify-password', 'POST'));
app.post('/api/tg/telegram/reconnect', requireWebLogin, (req, res) => proxyTgJson(req, res, '/api/telegram/reconnect', 'POST'));
app.post('/api/tg/telegram/disconnect', requireWebLogin, (req, res) => proxyTgJson(req, res, '/api/telegram/disconnect', 'POST'));
app.post('/api/tg/telegram/bot-toggle', requireWebLogin, (req, res) => proxyTgJson(req, res, '/api/telegram/bot-toggle', 'POST'));
app.post('/api/tg/telegram/auto-reply', requireWebLogin, (req, res) => proxyTgJson(req, res, '/api/telegram/auto-reply', 'POST'));
app.post('/api/tg/telegram/offline-only', requireWebLogin, (req, res) => proxyTgJson(req, res, '/api/telegram/offline-only', 'POST'));
app.get('/api/tg/telegram/chats', requireWebLogin, (req, res) => proxyTgJson(req, res, '/api/telegram/chats' + (req.query.sync === '1' ? '?sync=1' : ''), 'GET'));
app.get('/api/tg/telegram/presence', requireWebLogin, (req, res) => proxyTgJson(req, res, '/api/telegram/presence' + (req.query.refresh === '1' ? '?refresh=1' : ''), 'GET'));
app.post('/api/tg/telegram/resync', requireWebLogin, (req, res) => proxyTgJson(req, res, '/api/telegram/resync', 'POST'));
app.get('/api/tg/telegram/chat/:id', requireWebLogin, (req, res) => {
  const qs = new URLSearchParams();
  if (req.query.limit) qs.set('limit', String(req.query.limit));
  if (req.query.beforeId) qs.set('beforeId', String(req.query.beforeId));
  const suffix = qs.toString() ? '?' + qs.toString() : '';
  return proxyTgJson(req, res, `/api/telegram/chat/${encodeURIComponent(req.params.id)}${suffix}`, 'GET');
});
app.post('/api/tg/telegram/send', requireWebLogin, (req, res) => proxyTgJson(req, res, '/api/telegram/send', 'POST'));
app.post('/api/tg/telegram/send-photo', requireWebLogin, (req, res) => proxyTgJson(req, res, '/api/telegram/send-photo', 'POST'));

app.get('/api/tg/telegram/media/:chatId/:msgId', requireWebLogin, async (req, res) => {
  try {
    const owner = canonicalPhone(getWebSession(req).phone);
    let cookie = await ensureTgSsoCookie(owner, false);
    const tgPath = `/api/telegram/media/${encodeURIComponent(req.params.chatId)}/${encodeURIComponent(req.params.msgId)}`;
    const fwdHeaders = { cookie };
    if (req.headers.range) fwdHeaders.range = String(req.headers.range);
    let r = await fetch(TG_BOT_USER_BASE + tgPath, {
      headers: fwdHeaders,
      signal: AbortSignal.timeout(45000)
    });
    if (r.status === 401) {
      await clearTgUserCookie(owner);
      cookie = await ensureTgSsoCookie(owner, true);
      const retryHeaders = { cookie };
      if (req.headers.range) retryHeaders.range = String(req.headers.range);
      r = await fetch(TG_BOT_USER_BASE + tgPath, { headers: retryHeaders, signal: AbortSignal.timeout(45000) });
    }
    if (!r.ok) return res.status(r.status).end();
    const buf = Buffer.from(await r.arrayBuffer());
    res.status(r.status);
    res.setHeader('Content-Type', r.headers.get('content-type') || 'application/octet-stream');
    const cr = r.headers.get('content-range');
    if (cr) res.setHeader('Content-Range', cr);
    const ar = r.headers.get('accept-ranges');
    if (ar) res.setHeader('Accept-Ranges', ar);
    res.setHeader('Content-Length', buf.length);
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.send(buf);
  } catch (e) {
    res.status(502).end();
  }
});

app.get('/api/tg/telegram/stream', async (req, res) => {
  const session = getWebSession(req);
  if (!session) return res.status(401).end('Login required');
  const owner = canonicalPhone(session.phone);
  const ac = new AbortController();
  req.on('close', () => ac.abort());
  try {
    let cookie = await ensureTgSsoCookie(owner, false);
    let r = await fetch(TG_BOT_USER_BASE + '/api/telegram/stream', {
      headers: { cookie },
      signal: ac.signal
    });
    if (r.status === 401) {
      await clearTgUserCookie(owner);
      cookie = await ensureTgSsoCookie(owner, true);
      r = await fetch(TG_BOT_USER_BASE + '/api/telegram/stream', { headers: { cookie }, signal: ac.signal });
    }
    if (!r.ok || !r.body) return res.status(r.status || 502).end();
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();
    const reader = r.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) res.write(Buffer.from(value));
    }
    res.end();
  } catch (_) {
    try { res.end(); } catch {}
  }
});

app.get('/api/status', requireWebLogin, async (req,res)=>{
  res.setHeader('Cache-Control','no-store, no-cache, must-revalidate, private');
  res.setHeader('Pragma','no-cache');
  try{
    const owner=canonicalPhone(getWebSession(req).phone);
    const settings=await aairaAuth.getBotSettings(owner);
    const aiSettings=await aairaAuth.getAISettings(owner);
    const socket=accountSockets.get(owner);
    const isReallyConnected = !!(socket && accountStatus.get(owner)==='Connected' && socket.authState?.creds?.registered && socket.authState?.creds?.account);
    const state=accountStatus.get(owner)||'Disconnected';
    const connection=isReallyConnected ? 'Connected' : (state==='Pairing'||state==='Connecting') ? 'Connecting' : 'Disconnected';
    const me=socket?.authState?.creds?.me||{};
    const waProfileName=String(me.name||me.notify||'').trim();
    const rawJid=String(me.id||'').split(':')[0];
    const waPhoneNumber=rawJid ? '+'+rawJid.replace('@s.whatsapp.net','') : '';
    const waDeviceName=String(socket?.user?.name||me.name||'').trim();
    res.json({
      success:true,
      connection,
      botActive:settings.botActive,
      autoReplyEnabled:settings.autoReplyEnabled,
      offlineOnlyEnabled:settings.offlineOnly!==false,
      ownerOnline:isReallyConnected ? isWaOwnerOnline(owner) : false,
      groqAIEnabled:aiSettings.groqAIEnabled,
      savedModelEnabled:aiSettings.savedModelEnabled,
      socketReady:!!socket,
      waProfileName: isReallyConnected ? waProfileName : '',
      waPhoneNumber: isReallyConnected ? waPhoneNumber : '',
      waDeviceName: isReallyConnected ? waDeviceName : '',
      ownerPhone:owner
    });
  }catch(e){
    res.status(500).json({error:'Status load failed'});
  }
});

app.post('/api/whatsapp/disconnect', requireWebLogin, async(req,res)=>{
  try{
    const owner=canonicalPhone(getWebSession(req).phone);
    console.log('[WA DISCONNECT] User requested full disconnect & reset for', owner);
    await cleanupAccountRuntime(owner);
    await aairaAuth.deleteWhatsAppSession(owner);
    await aairaAuth.releaseWhatsAppSessionLock(owner);
    await adminRouter.setWhatsAppStatus(owner, 'Disconnected');
    res.json({success:true, message:'WhatsApp session disconnected successfully. Ab aap fresh pairing code le sakte hain.'});
  }catch(e){
    console.error('[WA DISCONNECT] Failed:', e.message);
    res.status(500).json({error:'Disconnect failed: '+e.message});
  }
});

app.get('/toggle', requireWebLogin, async(req,res)=>{
  try{
    const owner=canonicalPhone(getWebSession(req).phone);
    const action=String(req.query.action||'').toLowerCase();
    if(!['on','off'].includes(action))return res.status(400).json({error:'Invalid action'});
    const value=action==='on';
    await aairaAuth.setBotSetting(owner,'botActive',value);
    res.json({success:true,message:value?'Bot is now ON ✅':'Bot is now OFF ❌',botStatus:value?'ON':'OFF'});
  }catch(e){
    console.error('Bot setting error:',e.message);
    res.status(500).json({error:'Bot setting save failed'});
  }
});

app.get('/auto-reply', requireWebLogin, async(req,res)=>{
  try{
    const owner=canonicalPhone(getWebSession(req).phone);
    const action=String(req.query.action||'').toLowerCase();
    if(!['on','off'].includes(action))return res.status(400).json({error:'Invalid action'});
    const value=action==='on';
    await aairaAuth.setBotSetting(owner,'autoReplyEnabled',value);
    res.json({success:true,message:value?'Auto-reply is now ON ✅':'Auto-reply is now OFF ❌',autoReply:value?'ON':'OFF'});
  }catch(e){
    console.error('Auto-reply setting error:',e.message);
    res.status(500).json({error:'Auto-reply setting save failed'});
  }
});

app.get('/offline-only', requireWebLogin, async(req,res)=>{
  try{
    const owner=canonicalPhone(getWebSession(req).phone);
    const action=String(req.query.action||'').toLowerCase();
    if(!['on','off'].includes(action))return res.status(400).json({error:'Invalid action'});
    const value=action==='on';
    await aairaAuth.setBotSetting(owner,'offlineOnly',value);
    res.json({success:true,message:value?'Offline-Only mode ON ✅ (Online par bot reply nahi karega)':'Offline-Only mode OFF (Bot hamesha reply karega)',offlineOnly:value?'ON':'OFF'});
  }catch(e){
    console.error('Offline-only setting error:',e.message);
    res.status(500).json({error:'Offline-only setting save failed'});
  }
});

app.get('/toggle-ai', requireWebLogin, async(req,res)=>{
  try{
    const owner=canonicalPhone(getWebSession(req).phone);
    const type=String(req.query.type||'').toLowerCase();
    const action=String(req.query.action||'').toLowerCase();
    if(!['groq','saved'].includes(type)||!['on','off'].includes(action))return res.status(400).json({error:'Invalid parameter'});
    const settingName = type === 'groq' ? 'groq_ai_enabled' : 'saved_model_enabled';
    const value = action === 'on';
    await aairaAuth.setAISetting(owner, settingName, value);
    const label = type === 'groq' ? 'Groq AI Smart Replies' : 'Saved Message (Offline Bank)';
    res.json({
      success: true,
      message: `${label} is now ${value ? 'ON ✅' : 'OFF ❌'}`,
      [settingName]: value
    });
  }catch(e){
    console.error('AI setting toggle error:', e.message);
    res.status(500).json({error:'AI setting save failed: '+e.message});
  }
});

app.get('/pair', requireWebLogin, async(req,res)=>{
  const owner=canonicalPhone(getWebSession(req).phone);
  const phoneNumber=canonicalPhone(req.query.phone);
  const force = req.query.force === 'true' || req.query.force === '1';

  if(!/^\d{8,15}$/.test(phoneNumber))return res.status(400).json({error:'Valid phone number enter karein (e.g. 0123456789 ya 910123456789)'});
  if(phoneNumber!==owner)return res.status(403).json({error:`AAIRA account (${owner}) aur WhatsApp number (${phoneNumber}) same hone chahiye. Apne registered number ka WhatsApp connect karein.`});

  try{
    let socket=accountSockets.get(owner);
    const status=accountStatus.get(owner);

    if(!force && status==='Connected' && socket?.authState?.creds?.registered){
      return res.json({success:true,message:'WhatsApp session already connected and active ✅'});
    }

    console.log(`[PAIR] Generating fresh pairing code for ${owner} (force=${force}, prevStatus=${status})`);

    // Clean existing broken socket, locks, and session creds
    await cleanupAccountRuntime(owner);
    await aairaAuth.deleteWhatsAppSession(owner);
    await aairaAuth.releaseWhatsAppSessionLock(owner);

    // Launch clean socket for owner
    socket = await startAccountBot(owner);
    if(!socket){
      return res.status(503).json({error:'WhatsApp socket initialize nahi hua. Kripya refresh karke dobara try karein.'});
    }

    // Wait 2.5 - 3 seconds for WebSocket handshake with WhatsApp gateway
    res.setHeader('Cache-Control','no-store');
    await new Promise(resolve=>setTimeout(resolve,3000));

    socket=accountSockets.get(owner)||socket;
    let code=await socket.requestPairingCode(owner);
    code=code?.match(/.{1,4}/g)?.join('-')||code;
    if(!code)throw new Error('Empty pairing code received from WhatsApp');

    console.log(`[PAIR] Generated pairing code for ${owner}: ${code}`);
    res.json({success:true,pairingCode:code});
  }catch(err){
    console.error('[PAIR] Pairing error for',owner,err.message);
    res.status(500).json({error:'Pairing code generate nahi hua: '+String(err?.message||'Connection error').slice(0,120)});
  }
});

const { getChatReply } = require('./chatBank');
const { getGroqReply, hasAIConfigured } = require('./groqAI');
const crypto = require('crypto');
const aairaAuth = require('./aairaAuth');
const WELCOME_COOLDOWN_MS = 6 * 3600 * 1000;
const greetedSenders = new Map();
function hasRecentWaWelcomeGreeting(owner, senderJid, cooldownMs = WELCOME_COOLDOWN_MS) {
  const buf = liveChatBuffers.get(owner);
  if (!Array.isArray(buf) || buf.length === 0) return false;
  const resolvedJid = lidToPhoneJid.get(senderJid) || senderJid;
  const now = Date.now();
  for (let i = buf.length - 1; i >= 0; i--) {
    const item = buf[i];
    if (!item || !item.fromMe || (item.jid !== senderJid && item.jid !== resolvedJid)) continue;
    const lower = String(item.text || '').toLowerCase();
    if (!(lower.includes('offline assistant') && lower.includes('aaira')) && !lower.includes('mera name aaira hai')) {
      continue;
    }
    const sentAt = Number(item.timestamp || 0);
    if (sentAt > 0 && now - sentAt < cooldownMs) return true;
    break;
  }
  return false;
}

// Multi-layer Bot Guard: prevents any two AAIRA bots from ever messaging or auto-replying to each other.
const BOT_WATERMARK = '\u200B'; // Zero-width space embedded in every bot message
const recentMessagesStore = new Map();
function storeMessage(id, message) {
  if (!id || !message) return;
  recentMessagesStore.set(id, message);
  if (recentMessagesStore.size > 600) {
    const oldest = recentMessagesStore.keys().next().value;
    recentMessagesStore.delete(oldest);
  }
}

function isBotMessageContent(text) {
  if (!text || typeof text !== 'string') return false;
  if (text.includes(BOT_WATERMARK)) return true;
  const lower = text.toLowerCase().trim();
  if (lower.includes('offline assistant') && lower.includes('aaira')) return true;
  if (lower.includes('mera name aaira hai') || lower.includes('mera naam aaira hai')) return true;
  if (lower.includes('heyy! 💗 mai') || lower.includes('heyy! mai') || lower.includes('heyy! 💗')) return true;
  if (lower.startsWith('!ping') || lower.startsWith('!menu') || lower.startsWith('!help')) return true;
  return false;
}

const senderMessageTimestamps = new Map();
function isSenderLooping(senderKey) {
  const now = Date.now();
  let history = senderMessageTimestamps.get(senderKey) || [];
  history = history.filter(ts => now - ts < 30000); // 30 second sliding window
  if (history.length >= 4) {
    return true; // 4 or more messages in 30 seconds -> loop breaker!
  }
  history.push(now);
  senderMessageTimestamps.set(senderKey, history);
  return false;
}

function isGroupMessage(msg) {
  if (!msg?.key) return false;
  const rJid = String(msg.key.remoteJid || '');
  const rAlt = String(msg.key.remoteJidAlt || '');
  const part = String(msg.key.participant || '');
  if (rJid.endsWith('@g.us') || rAlt.endsWith('@g.us') || part.endsWith('@g.us')) return true;
  if (part && (rJid.includes('-') || rAlt.includes('-'))) return true;
  return false;
}

function isStatusRelatedMessage(msg) {
  if (!msg?.key) return false;
  const rJid = String(msg.key.remoteJid || '');
  const rAlt = String(msg.key.remoteJidAlt || '');
  if (rJid === 'status@broadcast' || rJid.endsWith('@broadcast') || rAlt === 'status@broadcast' || rAlt.endsWith('@broadcast')) return true;

  let m = msg.message;
  if (!m) return false;
  for (let depth = 0; depth < 5; depth++) {
    if (m?.ephemeralMessage?.message) m = m.ephemeralMessage.message;
    else if (m?.viewOnceMessage?.message) m = m.viewOnceMessage.message;
    else if (m?.viewOnceMessageV2?.message) m = m.viewOnceMessageV2.message;
    else if (m?.documentWithCaptionMessage?.message) m = m.documentWithCaptionMessage.message;
    else break;
  }
  if (!m) return false;

  if (m.reactionMessage?.key?.remoteJid === 'status@broadcast') return true;

  const ctx = m.extendedTextMessage?.contextInfo ||
              m.imageMessage?.contextInfo ||
              m.videoMessage?.contextInfo ||
              m.buttonsResponseMessage?.contextInfo ||
              m.listResponseMessage?.contextInfo ||
              m.templateButtonReplyMessage?.contextInfo;

  if (ctx) {
    if (ctx.remoteJid === 'status@broadcast' || ctx.participant === 'status@broadcast') return true;
    if (ctx.quotedMessage?.statusMentionMessage || ctx.quotedMessage?.protocolMessage) return true;
  }
  return false;
}

function isNewsletterMessage(msg) {
  if (!msg?.key) return false;
  const rJid = String(msg.key.remoteJid || '');
  const rAlt = String(msg.key.remoteJidAlt || '');
  return rJid.endsWith('@newsletter') || rAlt.endsWith('@newsletter');
}

const recentChatContexts = new Map(); // transient per-sender context in RAM only
const accountSockets = new Map();
const accountStatus = new Map();
const accountStarting = new Map();
const accountReconnectTimers = new Map();
const accountReconnectAttempts = new Map();
const accountLockTimers = new Map();
const waOwnerPresence = new Map();
const waContactPresence = new Map();
const waPresenceSubscribed = new Map();
const waPresenceLastSubAt = new Map();
const waPresenceQueues = new Map();
const waPresenceWorkers = new Set();
const waSavedContactsLoaded = new Set();
const waContactsSaveTimers = new Map();
const waPresenceRefreshTimers = new Map();
const waPresenceStats = new Map();
const MAX_WA_PRESENCE_CONTACTS = 250;
const WA_PRESENCE_RESUB_MS = 10 * 60 * 1000;
function getWaPresStats(ownerPhone) {
  ownerPhone = canonicalPhone(ownerPhone);
  let s = waPresenceStats.get(ownerPhone);
  if (!s) { s = { events: 0, lastEventAt: 0, rawNodes: 0, subErrors: 0 }; waPresenceStats.set(ownerPhone, s); }
  return s;
}

async function ensureWaSavedContactsLoaded(ownerPhone) {
  ownerPhone = canonicalPhone(ownerPhone);
  if (!ownerPhone || waSavedContactsLoaded.has(ownerPhone)) return;
  waSavedContactsLoaded.add(ownerPhone);
  try {
    await initUserDb(ownerPhone);
    const udb = getUserDb(ownerPhone);
    const r = await udb.execute({
      sql: "SELECT data FROM sessions WHERE session_id = ? AND key = 'saved_contacts_map'",
      args: ['account_' + ownerPhone]
    });
    const raw = r.rows?.[0]?.data;
    if (raw) {
      const parsed = JSON.parse(raw);
      const names = liveContactNames.get(ownerPhone) || new Map();
      const waNames = liveWhatsAppNames.get(ownerPhone) || new Map();
      const nums = liveContactNumbers.get(ownerPhone) || new Map();
      if (parsed && typeof parsed === 'object') {
        for (const [j, nm] of Object.entries(parsed.names || {})) {
          if (j && nm && isRealSavedName(nm) && !names.has(j)) names.set(j, String(nm));
        }
        for (const [j, nm] of Object.entries(parsed.waNames || {})) {
          if (j && nm && isRealSavedName(nm) && !waNames.has(j)) waNames.set(j, String(nm));
        }
        for (const [j, num] of Object.entries(parsed.numbers || {})) {
          if (j && num && !nums.has(j)) nums.set(j, String(num));
        }
        for (const [lid, pn] of Object.entries(parsed.lids || {})) {
          if (lid && pn && !lidToPhoneJid.has(lid)) lidToPhoneJid.set(lid, String(pn));
        }
      }
      liveContactNames.set(ownerPhone, names);
      liveWhatsAppNames.set(ownerPhone, waNames);
      liveContactNumbers.set(ownerPhone, nums);
    }
  } catch (e) {
    console.warn('[WA CONTACTS] Load failed for', ownerPhone, e.message);
  }
}

function scheduleSaveWaContacts(ownerPhone) {
  ownerPhone = canonicalPhone(ownerPhone);
  if (!ownerPhone || waContactsSaveTimers.has(ownerPhone)) return;
  const timer = setTimeout(async () => {
    waContactsSaveTimers.delete(ownerPhone);
    try {
      const names = liveContactNames.get(ownerPhone);
      const waNames = liveWhatsAppNames.get(ownerPhone);
      const nums = liveContactNumbers.get(ownerPhone);
      const namesObj = {};
      if (names) {
        let c = 0;
        for (const [k, v] of names.entries()) {
          if (k && v && !k.endsWith('@g.us') && isRealSavedName(v)) {
            namesObj[k] = String(v).slice(0, 100);
            if (++c >= 1500) break;
          }
        }
      }
      const waNamesObj = {};
      if (waNames) {
        let c = 0;
        for (const [k, v] of waNames.entries()) {
          if (k && v && !k.endsWith('@g.us') && isRealSavedName(v)) {
            waNamesObj[k] = String(v).slice(0, 100);
            if (++c >= 1500) break;
          }
        }
      }
      const numsObj = {};
      if (nums) {
        let c = 0;
        for (const [k, v] of nums.entries()) {
          if (k && v && !k.endsWith('@g.us')) {
            numsObj[k] = String(v).slice(0, 20);
            if (++c >= 1500) break;
          }
        }
      }
      const lidsObj = {};
      let lc = 0;
      for (const [k, v] of lidToPhoneJid.entries()) {
        if (k && v) {
          lidsObj[k] = v;
          if (++lc >= 1500) break;
        }
      }
      await initUserDb(ownerPhone);
      const udb = getUserDb(ownerPhone);
      await udb.execute({
        sql: "INSERT INTO sessions (session_id, key, data) VALUES (?, 'saved_contacts_map', ?) ON CONFLICT(session_id, key) DO UPDATE SET data = excluded.data",
        args: ['account_' + ownerPhone, JSON.stringify({ names: namesObj, waNames: waNamesObj, numbers: numsObj, lids: lidsObj })]
      });
    } catch (e) {
      console.warn('[WA CONTACTS] Save failed for', ownerPhone, e.message);
    }
  }, 5000);
  if (timer.unref) timer.unref();
  waContactsSaveTimers.set(ownerPhone, timer);
}

function getOwnerSavedPersonalJids(ownerPhone) {
  ownerPhone = canonicalPhone(ownerPhone);
  const socket = accountSockets.get(ownerPhone);
  const selfJid = `${ownerPhone}@s.whatsapp.net`;
  const selfLid = socket?.authState?.creds?.me?.lid ? jidNormalizedUser(String(socket.authState.creds.me.lid)) : '';
  const result = new Set();
  const names = liveContactNames.get(ownerPhone);
  const nums = liveContactNumbers.get(ownerPhone);
  const addJid = (raw) => {
    const j = String(raw || '').replace(/:\d+@/, '@');
    const resolved = lidToPhoneJid.get(j) || j;
    if (!resolved || resolved === selfJid || (selfLid && resolved === selfLid) || resolved === '0@s.whatsapp.net' || resolved === 'status@broadcast') return;
    if (resolved.endsWith('@s.whatsapp.net') || resolved.endsWith('@lid')) {
      result.add(resolved);
    }
  };
  if (names) for (const j of names.keys()) addJid(j);
  if (nums) for (const j of nums.keys()) addJid(j);
  const buf = liveChatBuffers.get(ownerPhone) || [];
  for (const x of buf) { if (x?.jid) addJid(x.jid); }
  return result;
}

function recordWaContactPresence(ownerPhone, jid, p) {
  ownerPhone = canonicalPhone(ownerPhone);
  const cleanJid = String(jid || '').replace(/:\d+@/, '@');
  if (!ownerPhone || !cleanJid || cleanJid.endsWith('@g.us') || cleanJid === 'status@broadcast' || cleanJid.endsWith('@newsletter') || cleanJid.endsWith('@broadcast')) return;
  const resolved = lidToPhoneJid.get(cleanJid) || cleanJid;
  let map = waContactPresence.get(ownerPhone);
  if (!map) { map = new Map(); waContactPresence.set(ownerPhone, map); }
  const prev = map.get(resolved) || {};
  const lp = String(p?.lastKnownPresence || '');
  const now = Date.now();
  const isOnline = ['available', 'composing', 'recording'].includes(lp);
  const entry = isOnline
    ? { jid: resolved, online: true, status: lp, lastSeenAt: prev.lastSeenAt || 0, updatedAt: now }
    : { jid: resolved, online: false, status: 'offline', lastSeenAt: (p?.lastSeen ? Number(p.lastSeen) * 1000 : (prev.online ? now : (prev.lastSeenAt || now))), updatedAt: now };
  map.set(resolved, entry);
  if (map.size > 1000) map.delete(map.keys().next().value);
  const st = getWaPresStats(ownerPhone);
  st.events++;
  st.lastEventAt = now;
  if (st.events <= 15) {
    console.log(`[WA PRESENCE] [${ownerPhone}] Contact ${resolved} -> ${lp}${p?.lastSeen ? ' (lastSeen:' + p.lastSeen + ')' : ''}`);
  }
  for (const fn of liveChatListeners.get(ownerPhone) || []) {
    try { fn({ __event: 'presence', ...entry }); } catch {}
  }
}

function runWaPresenceWorker(ownerPhone, socket) {
  if (waPresenceWorkers.has(ownerPhone)) return;
  waPresenceWorkers.add(ownerPhone);
  (async () => {
    let sent = 0;
    const selfJid = `${ownerPhone}@s.whatsapp.net`;
    const selfLid = socket?.authState?.creds?.me?.lid ? jidNormalizedUser(String(socket.authState.creds.me.lid)) : '';
    try {
      while (accountSockets.get(ownerPhone) === socket && accountStatus.get(ownerPhone) === 'Connected') {
        const q = waPresenceQueues.get(ownerPhone);
        if (!q || !q.length) break;
        const target = q.shift();
        if (!target || target === selfJid || (selfLid && target === selfLid)) continue;
        let subSet = waPresenceSubscribed.get(ownerPhone);
        if (!subSet) { subSet = new Set(); waPresenceSubscribed.set(ownerPhone, subSet); }
        let lastAt = waPresenceLastSubAt.get(ownerPhone);
        if (!lastAt) { lastAt = new Map(); waPresenceLastSubAt.set(ownerPhone, lastAt); }
        const now = Date.now();
        if (lastAt.has(target) && now - lastAt.get(target) < WA_PRESENCE_RESUB_MS) continue;
        if (!subSet.has(target) && subSet.size >= MAX_WA_PRESENCE_CONTACTS) continue;
        subSet.add(target);
        lastAt.set(target, now);
        socket.presenceSubscribe(target).catch((err) => {
          const st = getWaPresStats(ownerPhone);
          st.subErrors++;
          if (st.subErrors <= 8) console.warn(`[WA PRESENCE] [${ownerPhone}] presenceSubscribe error for ${target}:`, err?.message || err);
        });
        // WhatsApp 2025/2026 also routes presence over @lid; subscribe to mapped LID when available
        if (target.endsWith('@s.whatsapp.net') && socket.signalRepository?.lidMapping?.getLIDForPN) {
          socket.signalRepository.lidMapping.getLIDForPN(target).then((lid) => {
            if (!lid) return;
            const normLid = String(lid).replace(/:\d+@/, '@');
            if (normLid.endsWith('@lid') && normLid !== selfLid) {
              lidToPhoneJid.set(normLid, target);
              socket.presenceSubscribe(normLid).catch(() => {});
            }
          }).catch(() => {});
        }
        sent++;
        // First 25 fast (~450ms), then calm pacing (~950ms) so WhatsApp never rate-limits the account
        await new Promise(r => setTimeout(r, sent < 25 ? 450 : 950));
      }
      if (sent > 0) {
        const total = waPresenceSubscribed.get(ownerPhone)?.size || sent;
        console.log(`[WA PRESENCE] [${ownerPhone}] Subscribed ${sent} contacts (PN+LID total tracked: ${total})`);
      }
    } finally {
      waPresenceWorkers.delete(ownerPhone);
    }
  })().catch(() => {});
}

async function subscribeWaContactsPresence(ownerPhone, socket, jids, forceRefresh = false) {
  ownerPhone = canonicalPhone(ownerPhone);
  if (!ownerPhone || !socket || typeof socket.presenceSubscribe !== 'function') return;
  let lastAt = waPresenceLastSubAt.get(ownerPhone);
  if (!lastAt) { lastAt = new Map(); waPresenceLastSubAt.set(ownerPhone, lastAt); }
  let q = waPresenceQueues.get(ownerPhone);
  if (!q) { q = []; waPresenceQueues.set(ownerPhone, q); }
  const qSet = new Set(q);
  const now = Date.now();
  const selfJid = `${ownerPhone}@s.whatsapp.net`;
  const selfLid = socket?.authState?.creds?.me?.lid ? jidNormalizedUser(String(socket.authState.creds.me.lid)) : '';
  for (const raw of jids || []) {
    const j = String(raw || '').replace(/:\d+@/, '@');
    let resolved = lidToPhoneJid.get(j) || j;
    if (resolved.endsWith('@lid') && socket.signalRepository?.lidMapping?.getPNForLID) {
      try {
        const pn = await socket.signalRepository.lidMapping.getPNForLID(resolved);
        if (pn) {
          const normPn = String(pn).replace(/:\d+@/, '@');
          if (normPn.endsWith('@s.whatsapp.net')) {
            lidToPhoneJid.set(resolved, normPn);
            resolved = normPn;
          }
        }
      } catch (_) {}
    }
    if (!resolved || resolved === selfJid || (selfLid && resolved === selfLid) || resolved === '0@s.whatsapp.net' || resolved === 'status@broadcast') continue;
    // Baileys presenceSubscribe supports BOTH @s.whatsapp.net (PN) and @lid user JIDs
    if (!resolved.endsWith('@s.whatsapp.net') && !resolved.endsWith('@lid')) continue;
    if (qSet.has(resolved)) continue;
    if (!forceRefresh && lastAt.has(resolved) && now - lastAt.get(resolved) < WA_PRESENCE_RESUB_MS) continue;
    if (forceRefresh) lastAt.delete(resolved);
    q.push(resolved);
    qSet.add(resolved);
    if (q.length >= MAX_WA_PRESENCE_CONTACTS) break;
  }
  if (q.length && accountStatus.get(ownerPhone) === 'Connected') {
    runWaPresenceWorker(ownerPhone, socket);
  }
}

const waPresenceLastForceAt = new Map();
function enqueueAllSavedWaContacts(ownerPhone, socket, forceRefresh = false) {
  ownerPhone = canonicalPhone(ownerPhone);
  if (!ownerPhone || !socket || accountStatus.get(ownerPhone) !== 'Connected') return;
  if (forceRefresh) {
    const lastForce = waPresenceLastForceAt.get(ownerPhone) || 0;
    if (Date.now() - lastForce < 60000) forceRefresh = false;
    else waPresenceLastForceAt.set(ownerPhone, Date.now());
  }
  const buf = liveChatBuffers.get(ownerPhone) || [];
  const latestByJ = new Map();
  for (const x of buf) {
    if (!x?.jid) continue;
    const resolved = lidToPhoneJid.get(x.jid) || x.jid;
    if (!resolved.endsWith('@s.whatsapp.net') && !resolved.endsWith('@lid')) continue;
    const ts = Number(x.timestamp || 0);
    if (ts > (latestByJ.get(resolved) || 0)) latestByJ.set(resolved, ts);
  }
  const savedSet = getOwnerSavedPersonalJids(ownerPhone);
  const names = liveContactNames.get(ownerPhone) || new Map();
  // Priority: 1) recently chatted contacts (PN + LID), 2) all saved named contacts, 3) remaining known personal JIDs
  const ordered = [...savedSet].sort((a, b) => {
    const tA = latestByJ.get(a) || 0;
    const tB = latestByJ.get(b) || 0;
    if (tA !== tB) return tB - tA;
    const sA = isRealSavedName(names.get(a)) ? 1 : 0;
    const sB = isRealSavedName(names.get(b)) ? 1 : 0;
    return sB - sA;
  }).slice(0, MAX_WA_PRESENCE_CONTACTS);
  if (ordered.length) subscribeWaContactsPresence(ownerPhone, socket, ordered, forceRefresh).catch(() => {});
}
const waOwnerManualActiveAt = new Map();
const waBotSentMsgIds = new Map();
const waBotLastSendAt = new Map();
const waBotPendingSends = new Map();
const waPresenceTimers = new Map();
const instanceToken = crypto.randomBytes(24).toString('hex');

function recordWaBotSentId(ownerPhone, msgId) {
  if (!ownerPhone || !msgId) return;
  let set = waBotSentMsgIds.get(ownerPhone);
  if (!set) { set = new Set(); waBotSentMsgIds.set(ownerPhone, set); }
  set.add(String(msgId));
  if (set.size > 500) set.delete(set.values().next().value);
}

function beginWaBotSend(ownerPhone) {
  ownerPhone = canonicalPhone(ownerPhone);
  if (!ownerPhone) return;
  waBotPendingSends.set(ownerPhone, (waBotPendingSends.get(ownerPhone) || 0) + 1);
  waBotLastSendAt.set(ownerPhone, Date.now());
}

async function finishWaBotSend(ownerPhone, socket, msgId) {
  ownerPhone = canonicalPhone(ownerPhone);
  if (!ownerPhone) return;
  if (msgId) recordWaBotSentId(ownerPhone, msgId);
  waBotLastSendAt.set(ownerPhone, Date.now());
  const cur = waBotPendingSends.get(ownerPhone) || 0;
  waBotPendingSends.set(ownerPhone, Math.max(0, cur - 1));
  if (socket && typeof socket.sendPresenceUpdate === 'function') {
    await socket.sendPresenceUpdate('unavailable').catch(() => {});
  }
}

const OWNER_ONLINE_TTL_MS = 180000; // 3 min: never leave owner permanently stuck ONLINE if WhatsApp drops 'unavailable'
function isWaOwnerOnline(ownerPhone) {
  ownerPhone = canonicalPhone(ownerPhone);
  const pres = waOwnerPresence.get(ownerPhone);
  const manualAt = waOwnerManualActiveAt.get(ownerPhone) || 0;
  const manualFresh = manualAt > 0 && (Date.now() - manualAt < 120000);
  if (pres) {
    const presFresh = (Date.now() - Number(pres.updatedAt || 0)) < OWNER_ONLINE_TTL_MS;
    if (pres.online && presFresh) return true;
    if (manualFresh && manualAt > Number(pres.updatedAt || 0)) return true;
    return false;
  }
  return manualFresh;
}

async function subscribeOwnerPresence(ownerPhone, socket) {
  if (!socket || typeof socket.presenceSubscribe !== 'function') return;
  const targets = new Set();
  const meId = socket.user?.id || socket.authState?.creds?.me?.id;
  const meLid = socket.authState?.creds?.me?.lid;
  if (meId) targets.add(jidNormalizedUser(meId));
  if (ownerPhone) targets.add(`${canonicalPhone(ownerPhone)}@s.whatsapp.net`);
  if (meLid) targets.add(jidNormalizedUser(meLid));
  for (const t of targets) {
    await socket.presenceSubscribe(t).catch(() => {});
  }
}

async function cleanupAccountRuntime(phone){
  phone=canonicalPhone(phone);
  const socket=accountSockets.get(phone);
  if(socket){try{socket.end(undefined);}catch(e){}}
  accountSockets.delete(phone);
  accountStatus.set(phone,'Disconnected');
  const reconnect=accountReconnectTimers.get(phone);
  if(reconnect){clearTimeout(reconnect);accountReconnectTimers.delete(phone);}
  const lockTimer=accountLockTimers.get(phone);
  if(lockTimer){clearInterval(lockTimer);accountLockTimers.delete(phone);}
  const presTimer=waPresenceTimers.get(phone);
  if(presTimer){clearInterval(presTimer);waPresenceTimers.delete(phone);}
  waOwnerPresence.delete(phone);
  waContactPresence.delete(phone);
  waPresenceSubscribed.delete(phone);
  waPresenceLastSubAt.delete(phone);
  waPresenceQueues.delete(phone);
  waPresenceWorkers.delete(phone);
  waPresenceStats.delete(phone);
  waSavedContactsLoaded.delete(phone);
  const cSaveTimer=waContactsSaveTimers.get(phone);
  if(cSaveTimer){clearTimeout(cSaveTimer);waContactsSaveTimers.delete(phone);}
  const pRefTimer=waPresenceRefreshTimers.get(phone);
  if(pRefTimer){clearInterval(pRefTimer);waPresenceRefreshTimers.delete(phone);}
  waOwnerManualActiveAt.delete(phone);
  waBotSentMsgIds.delete(phone);
  waBotLastSendAt.delete(phone);
  waBotPendingSends.delete(phone);
  accountStarting.delete(phone);
  clearSessionCache('account_' + phone);
  try{await aairaAuth.releaseWhatsAppSessionLock(phone);}catch(e){console.warn('[ACCOUNT DELETE] Lock release failed:',e.message);}
  liveChatBuffers.delete(phone);
  liveChatIdMaps.delete(phone);
  const trimTimer=liveChatTrimTimers.get(phone);
  if(trimTimer){clearTimeout(trimTimer);liveChatTrimTimers.delete(phone);}
  const saveTimer=liveChatSaveTimers.get(phone);
  if(saveTimer){clearTimeout(saveTimer);liveChatSaveTimers.delete(phone);}
  liveContactNames.delete(phone);
  liveWhatsAppNames.delete(phone);
  liveContactNumbers.delete(phone);
  liveChatListeners.delete(phone);
  for(const key of greetedSenders.keys()){if(key.startsWith(phone+':'))greetedSenders.delete(key);}
  for(const key of recentChatContexts.keys()){if(key.startsWith(phone+':'))recentChatContexts.delete(key);}
  await adminRouter.setWhatsAppStatus(phone,'Disconnected');
}
adminRouter.cleanupAccountRuntime=cleanupAccountRuntime;

async function startAccountBot(ownerPhone){
  ownerPhone=canonicalPhone(ownerPhone);
  if(!/^\d{10,20}$/.test(ownerPhone))throw new Error('Invalid account owner phone');
  if(accountStarting.has(ownerPhone))return accountStarting.get(ownerPhone);
  if(accountSockets.has(ownerPhone))return accountSockets.get(ownerPhone);
  const promise=(async()=>{
    let lock=false;
    for(let lockAttempt=0;lockAttempt<3;lockAttempt++){
      lock=await aairaAuth.claimWhatsAppSessionLock(ownerPhone,instanceToken,120);
      if(lock===true || lock==='claimed' || lock?.claimed===true)break;
      if(lockAttempt<2)await new Promise(resolve=>setTimeout(resolve,1000));
    }
    if(!lock){
      await aairaAuth.releaseWhatsAppSessionLock(ownerPhone);
      lock = await aairaAuth.claimWhatsAppSessionLock(ownerPhone, instanceToken, 120);
    }
    if(lock!==true && lock!=='claimed' && lock?.claimed!==true)throw new Error('WhatsApp account session lock could not be acquired');
    await ensureWaSavedContactsLoaded(ownerPhone);
    try{
      const savedChats=await aairaAuth.loadLiveChatBuffer(ownerPhone);
      const cleanSaved=(savedChats||[]).filter(x=>x&&x.text&&!x.isPlaceholder&&!String(x.id||'').startsWith('chat_')&&x.text!=='💬 (Chat synced)'&&x.jid!=='status@broadcast'&&x.jid!=='0@s.whatsapp.net'&&!String(x.jid||'').endsWith('@newsletter')&&!String(x.jid||'').endsWith('@broadcast'));
      const trimmed=cleanSaved.slice(-60000);
      liveChatBuffers.set(ownerPhone,trimmed);
      const idMap=new Map();
      for(const x of trimmed){if(x?.id)idMap.set(x.id,x);}
      liveChatIdMaps.set(ownerPhone,idMap);
    }catch(e){console.error('[LIVE CHAT] Restore failed:',e.message);}
    const {state,saveCreds,clearAuthState}=await useSupabaseAuthState('account_'+ownerPhone, ownerPhone);
    let waVersion;try{const live=await fetchLatestWaWebVersion();if(Array.isArray(live?.version)&&live.version.length===3)waVersion=live.version;}catch(e){console.warn('[WA] Version lookup:',e.message);}
    const socket=makeWASocket({
      ...(waVersion?{version:waVersion}:{}),
      auth:state,
      printQRInTerminal:false,
      logger:pino({level:'warn'}),
      connectTimeoutMs:60000,
      keepAliveIntervalMs:15000,
      defaultQueryTimeoutMs:60000,
      retryRequestDelayMs:300,
      maxMsgRetryCount:3,
      markOnlineOnConnect:false,
      syncFullHistory:true,
      browser:Browsers.ubuntu('Chrome'),
      getMessage: async (key) => {
        return recentMessagesStore.get(key.id) || undefined;
      }
    });
    const oldLockTimer=accountLockTimers.get(ownerPhone);if(oldLockTimer)clearInterval(oldLockTimer);
    const lockTimer=setInterval(()=>{aairaAuth.claimWhatsAppSessionLock(ownerPhone,instanceToken,120).then(ok=>{if(!ok){console.error('[WA] Session lock lost for account',ownerPhone);const active=accountSockets.get(ownerPhone);if(active===socket){accountSockets.delete(ownerPhone);accountStatus.set(ownerPhone,'Disconnected');adminRouter.setWhatsAppStatus(ownerPhone,'Disconnected');try{socket.end(undefined);}catch(e){}}}}).catch(e=>console.error('[WA] Session lock renewal failed:',e.message));},45000);
    accountLockTimers.set(ownerPhone,lockTimer);
    accountSockets.set(ownerPhone,socket);
    accountStatus.set(ownerPhone,'Connecting');
    adminRouter.setWhatsAppStatus(ownerPhone,'Connecting');

    // Persist WhatsApp credentials whenever Baileys updates them (debounced).
    let credsSaveTimer = null;
    socket.ev.on('creds.update',async()=>{
      try{
        const isVerifiedLinked = !!(socket.authState?.creds?.registered && socket.authState?.creds?.account);
        if(isVerifiedLinked && accountStatus.get(ownerPhone) !== 'Connected'){
          accountStatus.set(ownerPhone,'Connected');
          adminRouter.setWhatsAppStatus(ownerPhone,'Connected');
          console.log('[WA] 🎉 Mobile pairing confirmed! Account now fully Connected:',ownerPhone);
        }
        if(credsSaveTimer) clearTimeout(credsSaveTimer);
        credsSaveTimer = setTimeout(async () => {
          try {
            await saveCreds();
            console.log('[WA] Session credentials saved for account',ownerPhone);
          } catch(err) {
            console.error('[WA] Session credentials save failed for account',ownerPhone,err.message);
          }
        }, 1500);
      }catch(err){
        console.error('[WA] creds.update error:',ownerPhone,err.message);
      }
    });

    socket.ev.on('connection.update',async(update)=>{
      const {connection,lastDisconnect}=update;
      if(connection==='open'){
        accountReconnectAttempts.delete(ownerPhone);
        const pendingReconnect=accountReconnectTimers.get(ownerPhone);
        if(pendingReconnect){clearTimeout(pendingReconnect);accountReconnectTimers.delete(ownerPhone);}

        const isVerifiedLinked = !!(socket.authState?.creds?.registered && socket.authState?.creds?.account);
        if(isVerifiedLinked){
          accountStatus.set(ownerPhone,'Connected');
          adminRouter.setWhatsAppStatus(ownerPhone,'Connected');

          const myJid = socket.user?.id || '';
          const myLid = socket.authState?.creds?.me?.lid;
          console.log('[WA] Connected and verified account',ownerPhone,'LID:',myLid||'none');
          scrubOwnerNameFromChats(ownerPhone, socket);
          subscribeOwnerPresence(ownerPhone, socket).catch(() => {});
          // Resolve @lid -> real @s.whatsapp.net phone numbers in background so chats don't show "Unknown"
          if (socket.signalRepository?.lidMapping?.getPNForLID) {
            (async () => {
              const buf = liveChatBuffers.get(ownerPhone) || [];
              const lids = new Set();
              for (const x of buf) { if (x?.jid && x.jid.endsWith('@lid') && !lidToPhoneJid.has(x.jid)) lids.add(x.jid); }
              const nums = liveContactNumbers.get(ownerPhone) || new Map();
              liveContactNumbers.set(ownerPhone, nums);
              let resolvedCnt = 0;
              for (const lid of lids) {
                if (accountSockets.get(ownerPhone) !== socket) break;
                try {
                  const pn = await socket.signalRepository.lidMapping.getPNForLID(lid);
                  if (pn) {
                    const normPn = String(pn).replace(/:\d+@/, '@');
                    if (normPn.endsWith('@s.whatsapp.net')) {
                      lidToPhoneJid.set(lid, normPn);
                      const digits = normPn.split('@')[0];
                      nums.set(lid, digits);
                      nums.set(normPn, digits);
                      for (const x of buf) {
                        if (x.jid === lid && !x.phoneNumber) x.phoneNumber = digits;
                      }
                      resolvedCnt++;
                    }
                  }
                } catch (_) {}
              }
              if (resolvedCnt > 0) {
                console.log(`[WA LID] [${ownerPhone}] Resolved ${resolvedCnt}/${lids.size} @lid chats to phone numbers`);
                scheduleSaveWaContacts(ownerPhone);
                scheduleSaveLiveChatBuffer(ownerPhone);
                notifyLiveChatRefresh(ownerPhone);
              }
            })().catch(() => {});
          }
          try {
            enqueueAllSavedWaContacts(ownerPhone, socket, false);
          } catch (_) {}
          const prevRefT = waPresenceRefreshTimers.get(ownerPhone);
          if (prevRefT) clearInterval(prevRefT);
          waPresenceRefreshTimers.set(ownerPhone, setInterval(() => {
            if (accountSockets.get(ownerPhone) === socket && accountStatus.get(ownerPhone) === 'Connected') {
              enqueueAllSavedWaContacts(ownerPhone, socket, false);
            }
          }, 5 * 60 * 1000));
          const prevPT = waPresenceTimers.get(ownerPhone);
          if (prevPT) clearInterval(prevPT);
          waPresenceTimers.set(ownerPhone, setInterval(() => {
            if (accountSockets.get(ownerPhone) === socket && accountStatus.get(ownerPhone) === 'Connected') {
              subscribeOwnerPresence(ownerPhone, socket).catch(() => {});
            }
          }, 240000));
        } else {
          accountStatus.set(ownerPhone,'Pairing');
          adminRouter.setWhatsAppStatus(ownerPhone,'Disconnected');
          console.log('[WA] Gateway open for pairing (awaiting user to enter code in phone):',ownerPhone);
        }
      }
      if(connection==='connecting'){
        accountStatus.set(ownerPhone,'Connecting');
        adminRouter.setWhatsAppStatus(ownerPhone,'Connecting');
      }
      if(connection==='close'){
        if(accountSockets.get(ownerPhone)!==socket)return;
        accountSockets.delete(ownerPhone);
        accountStatus.set(ownerPhone,'Disconnected');
        adminRouter.setWhatsAppStatus(ownerPhone,'Disconnected');
        const lockTimer=accountLockTimers.get(ownerPhone);
        if(lockTimer){clearInterval(lockTimer);accountLockTimers.delete(ownerPhone);}
        const presTimer=waPresenceTimers.get(ownerPhone);
        if(presTimer){clearInterval(presTimer);waPresenceTimers.delete(ownerPhone);}
        const pRefTimer=waPresenceRefreshTimers.get(ownerPhone);
        if(pRefTimer){clearInterval(pRefTimer);waPresenceRefreshTimers.delete(ownerPhone);}
        waPresenceWorkers.delete(ownerPhone);
        waOwnerPresence.delete(ownerPhone);
        const statusCode=lastDisconnect?.error?.output?.statusCode;
        console.log('[WA] Closed account',ownerPhone,'statusCode:',statusCode,'reason:',lastDisconnect?.error?.message||lastDisconnect?.error);

        // ONLY DisconnectReason.loggedOut (401) is a true logout by the user on their phone!
        // NEVER clear auth state on 500 (badSession/stream error), 515 (restartRequired), 428, 408, 440, etc.!
        const isExplicitLogout = statusCode === DisconnectReason.loggedOut || statusCode === 401;
        if(isExplicitLogout){
          try{await clearAuthState();}catch(e){console.error('[WA] Clear auth failed:',e.message);}
          try{await aairaAuth.releaseWhatsAppSessionLock(ownerPhone);}catch(e){}
          console.log('[WA] Account explicitly logged out by phone (401); session cleared.');
        }else if(!accountReconnectTimers.has(ownerPhone)){
          // Restart required (515) -> reconnect immediately in 1s!
          const isImmediateRestart = statusCode === DisconnectReason.restartRequired || statusCode === 515;
          const attempt = isImmediateRestart ? 0 : (accountReconnectAttempts.get(ownerPhone)||0)+1;
          if(!isImmediateRestart) accountReconnectAttempts.set(ownerPhone,attempt);

          // Fast, responsive reconnect backoff: 1s for 515, otherwise 2s..30s max
          const delay = isImmediateRestart ? 1000 : Math.min(2000 * Math.pow(1.35, Math.min(attempt - 1, 6)), 30000);
          console.log('[WA] Reconnect scheduled for account',ownerPhone,'attempt',attempt,'in',Math.round(delay/1000),'seconds');

          const timer=setTimeout(()=>{
            accountReconnectTimers.delete(ownerPhone);
            startAccountBot(ownerPhone).catch(e=>console.error('[WA] Reconnect failed:',e.message));
          },delay);
          accountReconnectTimers.set(ownerPhone,timer);
        }
      }
    });

    if (socket.ws && typeof socket.ws.on === 'function') {
      const logRawNode = (kind) => (node) => {
        const st = getWaPresStats(ownerPhone);
        st.rawNodes++;
        if (st.rawNodes <= 15) {
          console.log(`[WA RAW ${kind}] [${ownerPhone}] from=${node?.attrs?.from || ''} type=${node?.attrs?.type || ''} last=${node?.attrs?.last || ''} participant=${node?.attrs?.participant || ''}`);
        }
      };
      socket.ws.on('CB:presence', logRawNode('PRESENCE'));
      socket.ws.on('CB:chatstate', logRawNode('CHATSTATE'));
      socket.ws.on('CB:message', (node) => {
        console.log(`[WA CB:MSG] [${ownerPhone}] from=${node?.attrs?.from || ''} type=${node?.attrs?.type || ''} id=${node?.attrs?.id || ''} part=${node?.attrs?.participant || ''}`);
      });
    }

    socket.ev.on('presence.update',({id,presences})=>{
      try{
        const normId=jidNormalizedUser(String(id||''));
        const meId=jidNormalizedUser(String(socket.user?.id||socket.authState?.creds?.me?.id||`${ownerPhone}@s.whatsapp.net`));
        const meLid=socket.authState?.creds?.me?.lid?jidNormalizedUser(String(socket.authState.creds.me.lid)):'';
        const matchOwn=(k)=>{
          const nk=jidNormalizedUser(String(k||''));
          return nk===meId||(meLid&&nk===meLid)||nk===`${ownerPhone}@s.whatsapp.net`;
        };
        let p=null;
        if(matchOwn(normId))p=presences?.[id]||presences?.[normId]||Object.values(presences||{})[0];
        if(!p&&presences){
          for(const [k,v] of Object.entries(presences)){if(matchOwn(k)){p=v;break;}}
        }
        if(p&&p.lastKnownPresence){
          const isOnline=['available','composing','recording'].includes(p.lastKnownPresence);
          const recentBotSend=Date.now()-(waBotLastSendAt.get(ownerPhone)||0)<12000;
          if(p.lastKnownPresence==='available'&&recentBotSend){
            if(typeof socket.sendPresenceUpdate==='function')socket.sendPresenceUpdate('unavailable').catch(()=>{});
            return;
          }
          waOwnerPresence.set(ownerPhone,{online:isOnline,updatedAt:Date.now(),source:p.lastKnownPresence});
          console.log(`[WA PRESENCE] [${ownerPhone}] Owner is now ${isOnline?'ONLINE':'OFFLINE'} (${p.lastKnownPresence})`);
        }else if(presences&&!matchOwn(normId)&&!normId.endsWith('@g.us')){
          for(const [rk,rv] of Object.entries(presences)){
            if(!matchOwn(rk)&&rv&&rv.lastKnownPresence){
              const targetJid=preferredContactJid(normId,rk);
              recordWaContactPresence(ownerPhone,targetJid,rv);
            }
          }
        }
      }catch(_){}
    });

    socket.ev.on('contacts.upsert',contacts=>{
      const subBatch=[];
      let savedAny=false;
      for(const contact of contacts||[]){
        const jid=contact.id||contact.jid;
        if(jid&&jid!=='status@broadcast'&&!jid.endsWith('@newsletter')&&!jid.endsWith('@broadcast')){
          const savedNm=contact.name||'';
          const waNm=contact.notify||contact.verifiedName||'';
          const cPhone=contact.phoneNumber||(jid.endsWith('@s.whatsapp.net')?jid.split('@')[0]:'');
          if(contact.lid&&cPhone)registerJidPair(contact.lid,cPhone+'@s.whatsapp.net');
          publishLiveChat(ownerPhone,{jid,contactName:savedNm,whatsappName:waNm,phoneNumber:cPhone});
          if(!jid.endsWith('@g.us'))subBatch.push(jid);
          if(isRealSavedName(savedNm)||isRealSavedName(waNm))savedAny=true;
        }
      }
      if(savedAny)scheduleSaveWaContacts(ownerPhone);
      if(subBatch.length)subscribeWaContactsPresence(ownerPhone,socket,subBatch).catch(()=>{});
    });

    socket.ev.on('contacts.update',updates=>{
      const subBatch=[];
      let savedAny=false;
      for(const contact of updates||[]){
        const jid=contact.id||contact.jid;
        if(jid&&jid!=='status@broadcast'&&!jid.endsWith('@newsletter')&&!jid.endsWith('@broadcast')&&(contact.name||contact.notify||contact.verifiedName)){
          const savedNm=contact.name||'';
          const waNm=contact.notify||contact.verifiedName||'';
          const cPhone=contact.phoneNumber||(jid.endsWith('@s.whatsapp.net')?jid.split('@')[0]:'');
          if(contact.lid&&cPhone)registerJidPair(contact.lid,cPhone+'@s.whatsapp.net');
          publishLiveChat(ownerPhone,{jid,contactName:savedNm,whatsappName:waNm,phoneNumber:cPhone});
          if(!jid.endsWith('@g.us'))subBatch.push(jid);
          if(isRealSavedName(savedNm)||isRealSavedName(waNm))savedAny=true;
        }
      }
      if(savedAny)scheduleSaveWaContacts(ownerPhone);
      if(subBatch.length)subscribeWaContactsPresence(ownerPhone,socket,subBatch).catch(()=>{});
    });

    socket.ev.on('chats.upsert',chats=>{
      for(const chat of chats||[]){
        const jid=chat.id||chat.jid;
        if(jid&&jid!=='status@broadcast'&&!jid.endsWith('@newsletter')&&!jid.endsWith('@broadcast')){
          const chatTime=chat.conversationTimestamp?Number(chat.conversationTimestamp)*1000:Date.now();
          publishLiveChat(ownerPhone,{jid,contactName:chat.name||'',phoneNumber:chat.phoneNumber||(jid.endsWith('@s.whatsapp.net')?jid.split('@')[0]:''),timestamp:chatTime});
        }
      }
    });

    socket.ev.on('chats.update',updates=>{
      for(const chat of updates||[]){
        const jid=chat.id||chat.jid;
        if(jid&&jid!=='status@broadcast'&&!jid.endsWith('@newsletter')&&!jid.endsWith('@broadcast')){
          const chatTime=chat.conversationTimestamp?Number(chat.conversationTimestamp)*1000:Date.now();
          publishLiveChat(ownerPhone,{jid,contactName:chat.name||'',phoneNumber:chat.phoneNumber||(jid.endsWith('@s.whatsapp.net')?jid.split('@')[0]:''),timestamp:chatTime});
        }
      }
    });

    socket.ev.on('chats.delete',deletedJids=>{
      for(const dj of deletedJids||[]){
        const jid=typeof dj==='string'?dj:(dj?.id||dj?.jid||'');
        if(jid)markWaChatDeleted(ownerPhone,jid);
      }
    });

    socket.ev.on('messages.delete',item=>{
      if(!item)return;
      if(item.all&&item.jid){
        markWaChatDeleted(ownerPhone,item.jid);
        return;
      }
      if(Array.isArray(item.keys)){
        for(const k of item.keys){
          if(k?.id)markWaMessageDeleted(ownerPhone,k.id,preferredContactJid(k.remoteJid,k.remoteJidAlt));
        }
      }
    });

    socket.ev.on('messages.update',updates=>{
      for(const item of updates||[]){
        const k=item?.key,u=item?.update;
        if(!k?.id||!u)continue;
        const stub=Number(u.messageStubType);
        const isRevoke=stub===1||(u.message===null&&u.messageStubType!==undefined)||u.message?.protocolMessage?.type===0||u.message?.protocolMessage?.type==='REVOKE';
        if(isRevoke){
          const targetId=u.message?.protocolMessage?.key?.id||k.id;
          const targetJid=preferredContactJid(k.remoteJid,k.remoteJidAlt);
          markWaMessageDeleted(ownerPhone,targetId,targetJid);
          continue;
        }
        const editProto=u.message?.protocolMessage;
        if(editProto&&(editProto.type===14||editProto.type==='MESSAGE_EDIT')&&editProto.editedMessage&&editProto.key?.id){
          const newTxt=liveMessageText(editProto.editedMessage);
          if(newTxt)markWaMessageEdited(ownerPhone,editProto.key.id,preferredContactJid(k.remoteJid,k.remoteJidAlt),newTxt);
        }
      }
    });

    socket.ev.on('messaging-history.set',({contacts,chats,messages})=>{
      for(const contact of contacts||[]){
        const jid=contact.id||contact.jid;
        if(jid&&jid!=='status@broadcast'&&!jid.endsWith('@newsletter')&&!jid.endsWith('@broadcast')){
          publishLiveChat(ownerPhone,{jid,contactName:contact.name||'',whatsappName:contact.notify||contact.verifiedName||'',phoneNumber:contact.phoneNumber||(jid.endsWith('@s.whatsapp.net')?jid.split('@')[0]:'')},{silent:true});
        }
      }
      for(const chat of chats||[]){
        const jid=chat.id||chat.jid;
        if(jid&&jid!=='status@broadcast'&&!jid.endsWith('@newsletter')&&!jid.endsWith('@broadcast')){
          const chatTime=chat.conversationTimestamp?Number(chat.conversationTimestamp)*1000:Date.now();
          publishLiveChat(ownerPhone,{jid,contactName:chat.name||'',phoneNumber:chat.phoneNumber||(jid.endsWith('@s.whatsapp.net')?jid.split('@')[0]:''),timestamp:chatTime},{silent:true});
        }
      }
      let histQueued=0;
      const dlTasks=[];
      for(const msg of messages||[]){
        if(isStatusRelatedMessage(msg)||isNewsletterMessage(msg))continue;
        const jid=preferredContactJid(msg.key?.remoteJid,msg.key?.remoteJidAlt);
        if(!jid||jid==='status@broadcast'||jid.endsWith('@newsletter')||jid.endsWith('@broadcast'))continue;
        const text=liveMessageText(msg.message);
        if(!text)continue;
        const histDesc=getWaMediaDescriptor(msg.message);
        const histHasPhoto=histDesc?.kind==='image';
        const histHasVideo=histDesc?.kind==='video';
        const histHasAudio=histDesc?.kind==='audio';
        const histHasDoc=histDesc?.kind==='document';
        const histViewOnce=isWaViewOnceMessage(msg.message);
        if(histDesc&&msg.key?.id){
          storeRawWaMediaMsg(ownerPhone,msg.key.id,msg);
          if(histHasPhoto||histHasVideo){
            const thumb=extractWaThumbnailBuffer(histDesc.msgObj);
            if(thumb){
              cacheWaMedia(ownerPhone,msg.key.id,'image/jpeg',thumb,false,true);
            }
          }
          if(histQueued<250){
            histQueued++;
            const runTask=()=>resolveAndCacheWaMedia(ownerPhone,msg.key.id,msg,socket).catch(()=>null);
            dlTasks.push(runTask);
          }
        }
        const histLabel=(histViewOnce&&text==='🖼️ Image')?'👁️ View-Once Photo':(histViewOnce&&text==='🎥 Video'?'👁️ View-Once Video':(histViewOnce&&histHasAudio?'👁️ View-Once Voice':text));
        publishLiveChat(ownerPhone,{id:msg.key?.id,jid,text:histLabel,hasPhoto:histHasPhoto,hasVideo:histHasVideo,hasAudio:histHasAudio,hasDoc:histHasDoc,docName:histDesc?.fileName,isSticker:histDesc?.isSticker,isViewOnce:histViewOnce,whatsappName:msg.key?.fromMe?'':(msg.pushName||msg.verifiedBizName||''),fromMe:!!msg.key?.fromMe,timestamp:msg.messageTimestamp?Number(msg.messageTimestamp)*1000:Date.now()},{silent:true});
      }
      if((contacts||[]).length||(chats||[]).length){
        scheduleSaveWaContacts(ownerPhone);
        enqueueAllSavedWaContacts(ownerPhone,socket,false);
      }
      if((messages||[]).length){
        notifyLiveChatRefresh(ownerPhone);
      }
      if(dlTasks.length){
        (async()=>{
          for(let i=0;i<dlTasks.length;i+=4){
            await Promise.allSettled(dlTasks.slice(i,i+4).map(fn=>fn()));
          }
          notifyLiveChatRefresh(ownerPhone);
        })().catch(()=>{});
      }
    });

    socket.ev.on('messages.upsert',async({messages,type})=>{
      const isNotify=type==='notify';
      if(isNotify)console.log(`[WA UPSERT] [${ownerPhone}] type=${type} count=${messages?.length||0}`);
      if(type!=='notify'&&type!=='append')return;
      for(const msg of messages){try{
        if(!msg.message){
          if(isNotify)console.log(`[WA UPSERT EMPTY] [${ownerPhone}] jid=${msg.key?.remoteJid||''} fromMe=${!!msg.key?.fromMe} id=${msg.key?.id||''} stub=${msg.messageStubType??'none'}`);
          continue;
        }
        if(msg.key?.id)storeMessage(msg.key.id, msg.message);

        if(isStatusRelatedMessage(msg)||isNewsletterMessage(msg)){
          if(isNotify)console.log(`[WA SKIP] [${ownerPhone}] status/newsletter jid=${msg.key?.remoteJid||''}`);
          continue;
        }

        const liveJid=preferredContactJid(msg.key.remoteJid,msg.key.remoteJidAlt);
        if(!liveJid||liveJid==='status@broadcast'||liveJid.endsWith('@newsletter')||liveJid.endsWith('@broadcast'))continue;

        const protoMsg=msg.message?.protocolMessage||unwrapWaMessage(msg.message)?.protocolMessage;
        if(protoMsg&&(protoMsg.type===0||protoMsg.type==='REVOKE')&&protoMsg.key?.id){
          markWaMessageDeleted(ownerPhone,protoMsg.key.id,liveJid);
          continue;
        }
        if(protoMsg&&(protoMsg.type===14||protoMsg.type==='MESSAGE_EDIT')&&protoMsg.editedMessage&&protoMsg.key?.id){
          const editedText=liveMessageText(protoMsg.editedMessage);
          if(editedText)markWaMessageEdited(ownerPhone,protoMsg.key.id,liveJid,editedText);
          continue;
        }

        const liveText=liveMessageText(msg.message).trim();
        const liveDesc=getWaMediaDescriptor(msg.message);
        const liveHasPhoto=liveDesc?.kind==='image';
        const liveHasVideo=liveDesc?.kind==='video';
        const liveHasAudio=liveDesc?.kind==='audio';
        const liveHasDoc=liveDesc?.kind==='document';
        const liveViewOnce=isWaViewOnceMessage(msg.message);
        if(liveDesc&&msg.key?.id){
          storeRawWaMediaMsg(ownerPhone,msg.key.id,msg);
          if(liveHasPhoto||liveHasVideo){
            const thumb=extractWaThumbnailBuffer(liveDesc.msgObj);
            if(thumb){
              cacheWaMedia(ownerPhone,msg.key.id,'image/jpeg',thumb,false,true);
            }
          }
          // Download full media in background so live sync & auto-reply are never stalled
          resolveAndCacheWaMedia(ownerPhone,msg.key.id,msg,socket)
            .then(res=>{if(res&&!res.isThumb)notifyLiveChatRefresh(ownerPhone,liveJid);})
            .catch(()=>{});
        }
        const savedLabel=(liveViewOnce&&(!liveText||liveText==='🖼️ Image'))?'👁️ View-Once Photo':(liveViewOnce&&liveText==='🎥 Video')?'👁️ View-Once Video':(liveViewOnce&&liveHasAudio?'👁️ View-Once Voice':(liveText||(liveHasVideo?'🎥 Video':(liveHasAudio?'🎤 Voice message':(liveHasDoc?'📎 Document: '+(liveDesc?.fileName||'file'):'🖼️ Image')))));
        if(liveText||liveDesc)publishLiveChat(ownerPhone,{id:msg.key.id,jid:liveJid,text:savedLabel,hasPhoto:liveHasPhoto,hasVideo:liveHasVideo,hasAudio:liveHasAudio,hasDoc:liveHasDoc,docName:liveDesc?.fileName,isSticker:liveDesc?.isSticker,isViewOnce:liveViewOnce,whatsappName:msg.key.fromMe?'':(msg.pushName||msg.verifiedBizName||''),phoneNumber:liveJid?.endsWith('@s.whatsapp.net')?liveJid.split('@')[0]:'',fromMe:!!msg.key.fromMe,timestamp:msg.messageTimestamp?Number(msg.messageTimestamp)*1000:Date.now()});
        if(isNotify&&liveText){
          const pauseCmd=parseAairaPauseCommand(liveText);
          if(pauseCmd==='stop'){
            await setWaChatPaused(ownerPhone,liveJid,true);
            console.log(`[WA PAUSE] [${ownerPhone}] AAIRA paused for ${liveJid} (by ${msg.key.fromMe?'owner':'sender'})`);
            continue;
          }
          if(pauseCmd==='start'){
            await setWaChatPaused(ownerPhone,liveJid,false);
            console.log(`[WA PAUSE] [${ownerPhone}] AAIRA resumed for ${liveJid} (by ${msg.key.fromMe?'owner':'sender'})`);
            continue;
          }
        }
        if(!liveJid.endsWith('@g.us')&&!msg.key.fromMe)subscribeWaContactsPresence(ownerPhone,socket,[liveJid]).catch(()=>{});
        if(isNotify&&msg.key.fromMe){
          const sentId=String(msg.key.id||'');
          const pending=(waBotPendingSends.get(ownerPhone)||0)>0;
          if(!pending&&!waBotSentMsgIds.get(ownerPhone)?.has(sentId)&&!isBotMessageContent(liveText)){
            waOwnerManualActiveAt.set(ownerPhone,Date.now());
          }
        }
        if(!isNotify||msg.key.fromMe)continue;

        // Strict Personal-Only Gate: Completely ignore Groups, Status broadcasts/reactions/replies, Newsletters, and broadcast participants for AI smart replies
        if(isGroupMessage(msg)||msg.key?.participant){
          console.log(`[WA SKIP] [${ownerPhone}] group/participant jid=${liveJid}`);
          continue;
        }

        let sender=liveJid;
        if(sender.endsWith('@lid')&&!lidToPhoneJid.has(sender)&&socket.signalRepository?.lidMapping?.getPNForLID){
          try{
            const pn=await socket.signalRepository.lidMapping.getPNForLID(sender);
            if(pn){
              const normPn=String(pn).replace(/:\d+@/,'@');
              if(normPn.endsWith('@s.whatsapp.net')){
                lidToPhoneJid.set(sender,normPn);
                sender=normPn;
              }
            }
          }catch(_){}
        }
        if(await isWaChatPaused(ownerPhone,sender)){
          console.log(`[WA PAUSE] [${ownerPhone}] Chat ${sender} is paused by 'stop'. Skipping reply.`);
          continue;
        }
        // Groups, broadcasts, status, newsletters, and participant messages are already filtered above;
        // allow both @s.whatsapp.net and @lid personal DMs so new WhatsApp LID chats always receive auto-replies.
        const isPersonalSender=sender.endsWith('@s.whatsapp.net')||sender.endsWith('@lid');
        if(!isPersonalSender){
          console.log(`[WA] Skipping non-personal sender ${sender} on account ${ownerPhone}`);
          continue;
        }

        let visionMessage=msg.message;
        for(let depth=0;depth<5;depth++){
          if(visionMessage?.ephemeralMessage?.message)visionMessage=visionMessage.ephemeralMessage.message;
          else if(visionMessage?.viewOnceMessage?.message)visionMessage=visionMessage.viewOnceMessage.message;
          else if(visionMessage?.viewOnceMessageV2?.message)visionMessage=visionMessage.viewOnceMessageV2.message;
          else if(visionMessage?.documentWithCaptionMessage?.message)visionMessage=visionMessage.documentWithCaptionMessage.message;
          else break;
        }
        const incomingImage=visionMessage?.imageMessage||null;
        const textMessage=liveMessageText(msg.message).trim()||(incomingImage?'Is image ko dekho aur jo dikh raha hai uske baare mein batao.':'');
        if(!textMessage)continue;

        console.log(`[WA MSG] [${ownerPhone}] From: ${sender} (remoteJid: ${msg.key.remoteJid}) | Text: "${textMessage.slice(0, 50)}"`);

        // Anti-Bot Layer 1: Drop any message containing AAIRA bot signatures or watermark
        if(isBotMessageContent(textMessage)){
          console.log(`[BOT-TO-BOT GUARD] Dropped automated bot message from ${sender} to account ${ownerPhone}`);
          continue;
        }

        // Anti-Bot Layer 2: Self message check
        const rawSenderPhone=canonicalPhone(sender.includes('@')?sender.split('@')[0]:sender);
        if(rawSenderPhone===ownerPhone){
          console.log(`[WA] Ignoring message from self account ${ownerPhone}`);
          continue;
        }

        // Anti-Bot Layer 3: Loop breaker - max 4 incoming messages in 30s per sender
        const loopKey=ownerPhone+':'+sender;
        if(isSenderLooping(loopKey)){
          console.warn(`[LOOP GUARD] Rate limit loop breaker active for ${sender} on account ${ownerPhone}. Skipping reply.`);
          continue;
        }
        const settings=await aairaAuth.getBotSettings(ownerPhone);
        if(!settings.botActive){
          console.log(`[WA] Bot is turned OFF for account ${ownerPhone}. Skipping reply.`);
          continue;
        }
        if(settings.offlineOnly){
          if(!waOwnerPresence.has(ownerPhone)){
            await subscribeOwnerPresence(ownerPhone,socket).catch(()=>{});
            await new Promise(r=>setTimeout(r,350));
          }
          if(isWaOwnerOnline(ownerPhone)){
            const pInfo=waOwnerPresence.get(ownerPhone);
            const ageSec=pInfo?Math.round((Date.now()-Number(pInfo.updatedAt||0))/1000):-1;
            console.log(`[WA] Owner ${ownerPhone} is ONLINE (source: ${pInfo?.source||'manual'}, age: ${ageSec}s) — skipping auto-reply`);
            continue;
          }
        }
        const rawDisplayName=await aairaAuth.getDisplayName(ownerPhone);
        const greetingName=String(rawDisplayName||'VIHUHUHU').trim().slice(0,50)||'VIHUHUHU';
        const targetSendJid=msg.key.remoteJid||sender;
        const phoneNum=sender?.endsWith('@s.whatsapp.net')?sender.split('@')[0]:(liveContactNumbers.get(ownerPhone)?.get(sender)||'');
        const send=async(text)=>{
          const taggedText=String(text||'').trim()+BOT_WATERMARK;
          const cleanText=String(text||'').trim();
          beginWaBotSend(ownerPhone);
          let sentMsg=null;
          try{
            sentMsg=await socket.sendMessage(targetSendJid,{text:taggedText});
            if(sentMsg?.key?.id)storeMessage(sentMsg.key.id,sentMsg.message);
            publishLiveChat(ownerPhone,{
              id:sentMsg?.key?.id||require('crypto').randomUUID(),
              jid:sender,
              phoneNumber:phoneNum,
              contactName:liveContactNames.get(ownerPhone)?.get(sender)||'',
              text:cleanText,
              fromMe:true,
              timestamp:Date.now()
            });
            return sentMsg;
          }catch(err){
            if(msg.key?.remoteJidAlt&&msg.key.remoteJidAlt!==targetSendJid){
              console.warn(`[WA SEND] Retrying to remoteJidAlt ${msg.key.remoteJidAlt}:`,err.message);
              sentMsg=await socket.sendMessage(msg.key.remoteJidAlt,{text:taggedText});
              if(sentMsg?.key?.id)storeMessage(sentMsg.key.id,sentMsg.message);
              publishLiveChat(ownerPhone,{
                id:sentMsg?.key?.id||require('crypto').randomUUID(),
                jid:sender,
                phoneNumber:phoneNum,
                contactName:liveContactNames.get(ownerPhone)?.get(sender)||'',
                text:cleanText,
                fromMe:true,
                timestamp:Date.now()
              });
              return sentMsg;
            }
            throw err;
          }finally{
            await finishWaBotSend(ownerPhone,socket,sentMsg?.key?.id);
          }
        };

        const greetingKey=ownerPhone+':'+sender;
        const lastGreetedAt=Number(greetedSenders.get(greetingKey)||0);
        const greetedRecently=(lastGreetedAt>0&&Date.now()-lastGreetedAt<WELCOME_COOLDOWN_MS)||hasRecentWaWelcomeGreeting(ownerPhone,sender,WELCOME_COOLDOWN_MS);
        if(!greetedRecently){
          greetedSenders.set(greetingKey,Date.now());
          if(greetedSenders.size>5000)greetedSenders.delete(greetedSenders.keys().next().value);
          await send('*Heyy! 💗 Mai '+greetingName+' ♥️ KA OFFLINE ASSISTANT 😴✨ AI HU MERA NAME AAIRA HAI*');
          console.log(`[WA] Sent welcome greeting to ${sender} on account ${ownerPhone}`);
        }

        if(!settings.autoReplyEnabled){
          console.log(`[WA] Auto-reply is turned OFF for account ${ownerPhone}. Skipping AI reply.`);
          continue;
        }
        const aiSettings=await aairaAuth.getAISettings(ownerPhone);
        const contextKey=ownerPhone+':'+sender;
        const chatHistory=recentChatContexts.get(contextKey)||[];
        let replyText=null;
        let generatedByAI=false;
        let generatedBySavedModel=false;
        // AI is independent: runs via FreeModel/Groq while Saved Model is OFF.
        if(aiSettings.groqAIEnabled&&hasAIConfigured()){
          try{
            let imageDataUrl=null;
            if(incomingImage){
              try{
                const mediaRes=await resolveAndCacheWaMedia(ownerPhone,msg.key?.id,msg,socket);
                if(mediaRes&&mediaRes.buffer?.length){
                  const mimeType=String(incomingImage.mimetype||mediaRes.mime||'image/jpeg').split(';')[0];
                  imageDataUrl='data:'+mimeType+';base64,'+mediaRes.buffer.toString('base64');
                }
              }catch(imageError){console.error('[GROQ] WhatsApp image download failed:',imageError.message);}
            }
            replyText=await getGroqReply(textMessage,{history:chatHistory.slice(),displayName:greetingName,imageDataUrl});
            generatedByAI=!!replyText;
          }catch(e){console.error('[GROQ] AI reply failed:',e.message);}
        }
        // Fixed/chat-bank replies are permitted only while Saved Model is ON.
        if(!replyText&&aiSettings.savedModelEnabled){
          try{replyText=getChatReply(textMessage,{history:chatHistory.slice(),displayName:greetingName});generatedBySavedModel=!!replyText;}
          catch(e){console.error('[WA] Saved model reply error:',e.message);}
        }
        // Re-check all switches immediately before sending; never fall back to a disabled engine.
        const latestBotSettings=await aairaAuth.getBotSettings(ownerPhone);
        const latestAISettings=await aairaAuth.getAISettings(ownerPhone);
        if(!latestBotSettings.botActive||!latestBotSettings.autoReplyEnabled)continue;
        if(generatedByAI&&!latestAISettings.groqAIEnabled){
          if(latestAISettings.savedModelEnabled){
            try{replyText=getChatReply(textMessage,{history:chatHistory.slice()});generatedBySavedModel=!!replyText;generatedByAI=false;}
            catch(e){replyText=null;generatedByAI=false;generatedBySavedModel=false;}
          }else continue;
        }
        if(generatedBySavedModel&&!latestAISettings.savedModelEnabled)continue;
        chatHistory.push({role:'user',text:textMessage});
        if(replyText)chatHistory.push({role:'assistant',text:replyText});
        if(chatHistory.length>12)chatHistory.splice(0,chatHistory.length-12);
        recentChatContexts.delete(contextKey);recentChatContexts.set(contextKey,chatHistory);
        if(recentChatContexts.size>3000){const oldest=recentChatContexts.keys().next().value;recentChatContexts.delete(oldest);}
        if(replyText){
          console.log(`[WA] Sending AI reply to ${sender} on account ${ownerPhone}: "${replyText.slice(0, 40)}..."`);
          await send(replyText);
        }
      }catch(err){console.error('[WA] Message processing error:',err.message);}}
    });
    return socket;
  })();
  accountStarting.set(ownerPhone,promise);
  try{return await promise;}finally{accountStarting.delete(ownerPhone);}
}

async function resumeRegisteredAccounts(){
  try{
    const phones=await aairaAuth.listRegisteredPhones();
    console.log('[WA] Registered account sessions found:',phones.length);
    for(const phone of phones){
      startAccountBot(phone).catch(e=>console.error('[WA] Resume account failed:',phone,e.message));
    }
  }catch(e){
    console.error('[WA] Resume registered accounts failed:',e.message);
  }
}

server.listen(PORT,async ()=>{
  console.log(`Server is running on port ${PORT}`);
  try { await pruneWaMediaStorage(); } catch(e) { console.error('[STORAGE] Startup prune failed:', e.message); }
  try { await initDb(); } catch(e) { console.error('[DB] initDb failed:', e.message); }
  try { await loadWebSessionsFromDb(); } catch(e) { console.error('[AUTH] restore failed:', e.message); }
  resumeRegisteredAccounts();
  setInterval(() => { pruneWaMediaStorage().catch(() => {}); }, 10 * 60 * 1000).unref();
});
