import { initializeApp } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js';
import {
  initializeFirestore, getFirestore, persistentLocalCache, persistentMultipleTabManager,
  collection, doc, query, orderBy, onSnapshot, addDoc, updateDoc, deleteDoc, writeBatch, serverTimestamp,
} from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js';
import {
  getAuth, GoogleAuthProvider, signInWithPopup, signInWithRedirect, signOut, onAuthStateChanged,
} from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js';
import { firebaseConfig } from './firebase-config.js';
import { AREA, CATS, PRICES, LIMITS, SEED } from './config.js';

// ── 小工具 ───────────────────────────────────────
const $ = id => document.getElementById(id);
// 所有從資料庫讀出來的文字，放進 HTML 前一定先跳脫
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const str = (v, max) => String(v ?? '').trim().slice(0, max);
const mapUrl = r => 'https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(r.name + ' ' + r.addr);
const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
const toMs = t => (t && typeof t.toMillis === 'function') ? t.toMillis() : (Number(t) || 0);
const when = ms => { if (!ms) return ''; const d = new Date(ms); return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
const ALL = '全部';
const withTimeout = (p, ms = 15000) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej({ code: 'timeout' }), ms))]);
const errText = e => ({
  'permission-denied': '沒有權限，或欄位內容不符合規定',
  'timeout': '網路不穩，資料可能稍後才會送達，請不要重複送出',
  'unavailable': '連不上伺服器，請稍後再試',
  'resource-exhausted': '今天的免費額度已用完，請明天再試',
}[e && e.code] || ('發生錯誤：' + ((e && e.code) || '未知')));
// 資料庫內容一律整理成固定欄位
const clean = o => ({
  name: str(o.name, LIMITS.name), cat: str(o.cat, 20) || '其他',
  price: Math.min(LIMITS.price, Math.max(0, Math.round(Number(o.price) || 0))),
  addr: str(o.addr, LIMITS.addr), note: str(o.note, LIMITS.note), createdAt: toMs(o.createdAt),
});

// ── 個人偏好（篩選、申請人名字）：只存在這台裝置 ────────────
const LS = 'lunchmap.v2';
let prefs = { cat: ALL, price: 'all', who: '' };
try { const s = JSON.parse(localStorage.getItem(LS) || 'null'); if (s && typeof s === 'object') prefs = { ...prefs, ...s }; } catch (e) {}
const savePrefs = () => { try { localStorage.setItem(LS, JSON.stringify(prefs)); } catch (e) {} };

// ── 狀態 ────────────────────────────────────────
let rests = [];        // 共用名單
let reqs = [];         // 待審核申請（只有管理員讀得到）
let load = 'loading';  // loading | cache | slow | ok | err | setup
let me = null;         // 登入中的 Google 帳號
let isAdmin = false;
let checking = false;  // 已登入、正在確認是不是管理員
let armed = null, armTimer = 0, busy = false;

// ── Firebase ───────────────────────────────────
const configured = !!(firebaseConfig && firebaseConfig.projectId && firebaseConfig.apiKey && !/請貼上/.test(firebaseConfig.apiKey));
let db = null, auth = null;
if (configured) {
  const app = initializeApp(firebaseConfig);
  try { db = initializeFirestore(app, { localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }) }); }
  catch (e) { db = getFirestore(app); }
  auth = getAuth(app);
} else load = 'setup';

// ── 畫面 ────────────────────────────────────────
const cats = $('cats'), prices = $('prices'), list = $('list');
$('area').textContent = AREA;
const priceRule = () => PRICES.find(p => p.k === prefs.price) || PRICES[0];
const filtered = () => { const p = priceRule(); return rests.filter(r => (prefs.cat === ALL || r.cat === prefs.cat) && r.price >= p.min && r.price <= p.max); };

let toastT = 0;
function toast(msg) { const t = $('toast'); t.textContent = msg; t.hidden = false; clearTimeout(toastT); toastT = setTimeout(() => { t.hidden = true; }, 3500); }
function arm(key) { armed = key; clearTimeout(armTimer); armTimer = setTimeout(() => { armed = null; render(); }, 4000); render(); }

function chips() {
  cats.innerHTML = [ALL, ...CATS].map(c => `<button class="chip" type="button" data-c="${esc(c)}" aria-pressed="${c === prefs.cat}">${esc(c)}</button>`).join('');
  prices.innerHTML = PRICES.map(p => `<button class="chip" type="button" data-p="${esc(p.k)}" aria-pressed="${p.k === prefs.price}">${esc(p.t)}</button>`).join('');
}
function card(r) {
  const del = 'del:' + r.id;
  return `<article class="card">
    <h3>${esc(r.name)}</h3>
    <div class="meta"><span class="tag">${esc(r.cat)}</span><span class="price">約 NT$${esc(r.price)}</span></div>
    <p class="addr">${esc(r.addr)}</p>
    ${r.note ? `<p class="note">${esc(r.note)}</p>` : ''}
    <a class="nav" href="${esc(mapUrl(r))}" target="_blank" rel="noopener">📍 開啟地圖導航</a>
    ${isAdmin ? `<div class="acts"><button class="mini" type="button" data-edit="${esc(r.id)}">編輯</button>
      <button class="mini danger${armed === del ? ' armed' : ''}" type="button" data-del="${esc(r.id)}" ${busy ? 'disabled' : ''}>${armed === del ? '確定刪除？' : '刪除'}</button></div>` : ''}
  </article>`;
}
function reqCard(q) {
  const rj = 'rj:' + q.id;
  return `<article class="req">
    <h3>${esc(q.name)}</h3>
    <div class="who">申請人：${esc(q.requester || '（未填）')}${q.createdAt ? '・' + esc(when(q.createdAt)) : ''}</div>
    <div class="meta"><span class="tag">${esc(q.cat)}</span><span class="price">約 NT$${esc(q.price)}</span></div>
    <p class="addr">${esc(q.addr)}</p>
    ${q.note ? `<p class="note">${esc(q.note)}</p>` : ''}
    <div class="acts">
      <button class="mini ok" type="button" data-act="ap" data-id="${esc(q.id)}" ${busy ? 'disabled' : ''}>核准</button>
      <button class="mini" type="button" data-act="ape" data-id="${esc(q.id)}" ${busy ? 'disabled' : ''}>修改後核准</button>
      <button class="mini danger${armed === rj ? ' armed' : ''}" type="button" data-act="rj" data-id="${esc(q.id)}" ${busy ? 'disabled' : ''}>${armed === rj ? '確定拒絕？' : '拒絕'}</button>
    </div>
  </article>`;
}
function statusText() {
  const off = !navigator.onLine;
  switch (load) {
    case 'loading': return '正在載入名單…';
    case 'cache': return off ? '目前離線，顯示的是上次載入的名單' : '正在更新名單…';
    case 'slow': return rests.length ? '目前連不上，顯示的可能不是最新名單' : '名單暫時連不上，連上後會自動顯示';
    case 'err': return '名單載入失敗，請重新整理頁面';
    case 'ok': return off ? '目前離線，顯示的是上次載入的名單' : '';
    default: return '';
  }
}
function render() {
  chips();
  const f = filtered();
  $('setup').hidden = configured;
  $('count').textContent = rests.length || load === 'ok' ? `符合條件 ${f.length} 家（共 ${rests.length} 家）` : '';
  $('status').textContent = statusText();
  $('hint').textContent = f.length ? `會從目前篩選的 ${f.length} 家裡抽` : (rests.length ? '目前篩選沒有餐廳，請放寬條件' : '');
  if (f.length) list.innerHTML = f.map(card).join('');
  else if (rests.length) list.innerHTML = '<div class="empty">這個條件下還沒有餐廳，換個分類或價位，或在下面推薦一家。</div>';
  else if (load === 'ok') list.innerHTML = `<div class="empty">名單裡還沒有餐廳。${isAdmin ? '可以按上方「匯入初始資料」，或在下面新增第一家。' : '在下面推薦第一家吧。'}</div>`;
  else list.innerHTML = '';

  // 管理員
  $('role').hidden = !isAdmin; $('admin').hidden = !isAdmin;
  $('login').hidden = !configured || isAdmin;
  $('login').textContent = checking ? '確認管理員權限中…' : '管理員登入';
  $('login').disabled = checking;
  if (isAdmin) {
    $('adminWho').textContent = me && me.email ? me.email : '';
    const missing = missingSeeds();
    $('seed').hidden = !(load === 'ok' && missing.length);
    $('seed').textContent = `匯入初始資料（${missing.length} 家）`;
    const n = $('reqN'); n.textContent = reqs.length; n.classList.toggle('zero', !reqs.length);
    $('reqs').innerHTML = reqs.length ? reqs.map(reqCard).join('') : '<div class="small">目前沒有待審核的申請。</div>';
  }
}
function setFormMode() {
  $('addSum').textContent = isAdmin ? '＋ 新增餐廳（直接加入名單）' : '＋ 推薦一家店（加店申請）';
  $('whoLab').hidden = isAdmin; $('fWho').required = !isAdmin;
  $('fBtn').textContent = isAdmin ? '加入名單' : '送出申請';
  $('fHelp').textContent = !configured ? '還沒設定 Firebase，暫時不能送出。'
    : isAdmin ? '你是管理員，新增的店會直接出現在大家的名單上。'
    : '管理員審核通過後，所有人的名單會同步更新。';
  $('fBtn').disabled = !configured;
}

// ── 篩選 ────────────────────────────────────────
cats.addEventListener('click', e => { const b = e.target.closest('[data-c]'); if (!b) return; prefs.cat = b.dataset.c; savePrefs(); render(); });
prices.addEventListener('click', e => { const b = e.target.closest('[data-p]'); if (!b) return; prefs.price = b.dataset.p; savePrefs(); render(); });
addEventListener('online', render); addEventListener('offline', render);

// ── 表單（加店申請 / 管理員直接新增） ─────────────────
const catOpts = CATS.map(c => `<option>${esc(c)}</option>`).join('');
$('fCat').innerHTML = catOpts; $('eCat').innerHTML = catOpts;
$('fWho').value = prefs.who || '';
function readFields(p) {
  const r = { name: str($(p + 'Name').value, LIMITS.name), cat: $(p + 'Cat').value, price: Number($(p + 'Price').value),
    addr: str($(p + 'Addr').value, LIMITS.addr), note: str($(p + 'Note').value, LIMITS.note) };
  if (!r.name) return '請填店名';
  if (!r.addr) return '請填地址';
  if ($(p + 'Price').value === '' || !Number.isFinite(r.price) || r.price < 0 || r.price > LIMITS.price) return `價位請填 0 到 ${LIMITS.price} 之間的數字`;
  if (!CATS.includes(r.cat)) r.cat = CATS[CATS.length - 1];
  r.price = Math.round(r.price);
  return r;
}
$('form').addEventListener('submit', async e => {
  e.preventDefault();
  const msg = $('fMsg'); msg.className = 'fmsg'; msg.textContent = '';
  const bad = t => { msg.className = 'fmsg bad'; msg.textContent = t; };
  if (!db) return bad('還沒設定 Firebase，暫時不能送出');
  if (!navigator.onLine) return bad('目前離線，連上網路後再送出');
  const r = readFields('f');
  if (typeof r === 'string') return bad(r);
  let who = '';
  if (!isAdmin) {
    who = str($('fWho').value, LIMITS.requester);
    if (!who) return bad('請填你的名字');
    prefs.who = who; savePrefs();
  }
  $('fBtn').disabled = true;
  try {
    if (isAdmin) {
      await withTimeout(addDoc(collection(db, 'restaurants'), { ...r, createdAt: serverTimestamp() }));
      msg.className = 'fmsg good'; msg.textContent = `已加入「${r.name}」`;
    } else {
      await withTimeout(addDoc(collection(db, 'requests'), { ...r, requester: who, createdAt: serverTimestamp() }));
      msg.className = 'fmsg good'; msg.textContent = '已送出，等管理員審核';
    }
    ['fName', 'fPrice', 'fAddr', 'fNote'].forEach(id => { $(id).value = ''; });
  } catch (err) { bad(errText(err)); }
  finally { $('fBtn').disabled = !configured; }
});

// ── 管理員：登入 / 登出 ───────────────────────────
let stopReqs = null;
// 讀得到申請 = 安全規則認定是管理員；讀不到就不是。
// 剛登入的瞬間資料庫可能還沒拿到登入身分，所以第一次被拒時先更新身分、稍等再試一次。
function listenAsAdmin(u, attempt) {
  stopReqs = onSnapshot(query(collection(db, 'requests'), orderBy('createdAt')), { includeMetadataChanges: true }, snap => {
    if (me !== u) return;
    if (snap.metadata.fromCache && !isAdmin) return; // 等伺服器確認
    const first = !isAdmin;
    isAdmin = true; checking = false;
    reqs = snap.docs.map(d => { const o = d.data({ serverTimestamps: 'estimate' }); return { id: d.id, ...clean(o), requester: str(o.requester, LIMITS.requester) }; }).filter(q => q.name);
    if (first) { setFormMode(); toast('已進入管理員模式'); }
    render();
  }, async err => {
    stopReqs = null;
    if (me !== u) return;
    if (err.code === 'permission-denied' && attempt < 2) {
      try { await u.getIdToken(true); } catch (e) {}
      await new Promise(r => setTimeout(r, 1200));
      if (me === u) listenAsAdmin(u, attempt + 1);
      return;
    }
    isAdmin = false; checking = false;
    if (err.code === 'permission-denied') { toast(`${u.email || '這個帳號'} 沒有管理員權限`); signOut(auth); }
    else toast('後台載入失敗：' + errText(err));
    setFormMode(); render();
  });
}
if (auth) {
  onAuthStateChanged(auth, u => {
    me = u; isAdmin = false; reqs = [];
    if (stopReqs) { stopReqs(); stopReqs = null; }
    checking = !!u;
    if (u) listenAsAdmin(u, 0);
    setFormMode(); render();
  });
}
$('login').addEventListener('click', async () => {
  if (!auth) return;
  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({ prompt: 'select_account' });
  try { await signInWithPopup(auth, provider); }
  catch (e) {
    if (e.code === 'auth/popup-blocked' || e.code === 'auth/operation-not-supported-in-this-environment') await signInWithRedirect(auth, provider);
    else if (e.code !== 'auth/popup-closed-by-user' && e.code !== 'auth/cancelled-popup-request') toast('登入失敗：' + e.code);
  }
});
$('logout').addEventListener('click', () => { if (auth) signOut(auth); toast('已登出'); });

// ── 管理員：匯入初始資料（只匯入名單上還沒有的店，用店名比對） ──────
function missingSeeds() {
  const have = new Set(rests.map(r => r.name));
  return SEED.filter(s => !have.has(s.name));
}
$('seed').addEventListener('click', async () => {
  const todo = missingSeeds();
  if (busy || !todo.length) return;
  busy = true; $('seed').disabled = true;
  try {
    const b = writeBatch(db);
    todo.forEach(s => b.set(doc(collection(db, 'restaurants')), { ...s, createdAt: serverTimestamp() }));
    await withTimeout(b.commit());
    toast(`已匯入 ${todo.length} 家餐廳`);
  } catch (err) { toast(errText(err)); }
  finally { busy = false; $('seed').disabled = false; render(); }
});

// ── 管理員：卡片上的編輯 / 刪除 ───────────────────
list.addEventListener('click', async e => {
  const ed = e.target.closest('[data-edit]');
  if (ed) { const r = rests.find(x => x.id === ed.dataset.edit); if (r) openEditor({ kind: 'edit', id: r.id }, r); return; }
  const dl = e.target.closest('[data-del]'); if (!dl || busy) return;
  const id = dl.dataset.del, key = 'del:' + id;
  if (armed !== key) { arm(key); return; }
  armed = null; busy = true; render();
  const name = (rests.find(x => x.id === id) || {}).name || '';
  try { await withTimeout(deleteDoc(doc(db, 'restaurants', id))); toast(`已刪除「${name}」`); }
  catch (err) { toast(errText(err)); }
  finally { busy = false; render(); }
});

// ── 管理員：審核申請 ─────────────────────────────
async function approve(q, fields) {
  // 寫入名單和刪除申請一起送出：要嘛都成功，要嘛都不做
  const b = writeBatch(db);
  b.set(doc(collection(db, 'restaurants')), { ...fields, createdAt: serverTimestamp() });
  b.delete(doc(db, 'requests', q.id));
  await withTimeout(b.commit());
}
$('reqs').addEventListener('click', async e => {
  const b = e.target.closest('[data-act]'); if (!b || busy) return;
  const q = reqs.find(x => x.id === b.dataset.id); if (!q) return;
  const act = b.dataset.act;
  if (act === 'ape') { openEditor({ kind: 'approve', q }, q); return; }
  if (act === 'rj' && armed !== 'rj:' + q.id) { arm('rj:' + q.id); return; }
  armed = null; busy = true; render();
  try {
    if (act === 'ap') { const { name, cat, price, addr, note } = q; await approve(q, { name, cat: CATS.includes(cat) ? cat : CATS[CATS.length - 1], price, addr, note }); toast(`已核准「${q.name}」，加入名單`); }
    else { await withTimeout(deleteDoc(doc(db, 'requests', q.id))); toast(`已拒絕「${q.name}」`); }
  } catch (err) { toast(errText(err)); }
  finally { busy = false; render(); }
});

// ── 編輯視窗（編輯、修改後核准共用） ─────────────────
const edov = $('edov'); let edMode = null, edReturn = null;
function openEditor(mode, r) {
  edMode = mode; edReturn = document.activeElement;
  $('edT').textContent = mode.kind === 'approve' ? '修改後核准' : '編輯餐廳';
  $('edSub').textContent = mode.kind === 'approve' ? `申請人：${mode.q.requester || '（未填）'}。改好後按「核准並加入」。` : '';
  $('edSave').textContent = mode.kind === 'approve' ? '核准並加入' : '儲存';
  $('eName').value = r.name || ''; $('eCat').value = CATS.includes(r.cat) ? r.cat : CATS[CATS.length - 1];
  $('ePrice').value = r.price ?? ''; $('eAddr').value = r.addr || ''; $('eNote').value = r.note || '';
  $('edMsg').textContent = '';
  edov.classList.add('on'); $('eName').focus();
}
function closeEditor() { edov.classList.remove('on'); edMode = null; if (edReturn && edReturn.focus) edReturn.focus(); }
$('edX').addEventListener('click', closeEditor); $('edCancel').addEventListener('click', closeEditor);
edov.addEventListener('click', e => { if (e.target === edov) closeEditor(); });
$('edForm').addEventListener('submit', async e => {
  e.preventDefault(); if (!edMode || busy) return;
  const r = readFields('e'); if (typeof r === 'string') { $('edMsg').textContent = r; return; }
  busy = true; $('edSave').disabled = true;
  try {
    if (edMode.kind === 'edit') { await withTimeout(updateDoc(doc(db, 'restaurants', edMode.id), { ...r, updatedAt: serverTimestamp() })); toast(`已更新「${r.name}」`); }
    else { await approve(edMode.q, r); toast(`已核准「${r.name}」，加入名單`); }
    busy = false; closeEditor();
  } catch (err) { $('edMsg').textContent = errText(err); }
  finally { busy = false; $('edSave').disabled = false; render(); }
});

// ── 拉霸機 ──────────────────────────────────────
const ov = $('ov'), reel = $('reel'), res = $('res'), again = $('again');
let last = null, spinning = false, spinT = 0;
function roll() {
  const f = filtered();
  res.classList.remove('on'); clearTimeout(spinT);
  if (!f.length) {
    reel.style.transition = 'none'; reel.style.transform = 'none';
    reel.innerHTML = `<div>${rests.length ? '沒有符合的餐廳' : '名單還沒載入'}</div>`; again.disabled = true; spinning = false; return;
  }
  spinning = true; again.disabled = true;
  let pick = f[Math.floor(Math.random() * f.length)];
  if (f.length > 1 && last && pick.id === last.id) pick = f[(f.indexOf(pick) + 1) % f.length];
  last = pick;
  const seq = []; const n = reduce ? 6 : 28;
  for (let i = 0; i < n; i++) seq.push(f[Math.floor(Math.random() * f.length)]);
  seq.push(pick);
  reel.innerHTML = seq.map(r => `<div>${esc(r.name)}</div>`).join('');
  const h = reel.firstElementChild.offsetHeight, off = (96 - 10 - h) / 2;
  reel.style.transition = 'none'; reel.style.transform = `translateY(${off}px)`;
  void reel.offsetHeight;
  const dur = reduce ? 400 : 2100;
  reel.style.transition = `transform ${dur}ms cubic-bezier(.12,.8,.22,1)`;
  reel.style.transform = `translateY(${off - h * (seq.length - 1)}px)`;
  spinT = setTimeout(() => {
    res.innerHTML = `<h3>${esc(pick.name)}</h3>
      <div class="meta"><span class="tag">${esc(pick.cat)}</span><span class="price">約 NT$${esc(pick.price)}</span></div>
      <p class="addr">${esc(pick.addr)}</p>
      <a class="nav" href="${esc(mapUrl(pick))}" target="_blank" rel="noopener">📍 開啟 Google 地圖導航</a>`;
    res.classList.add('on'); spinning = false; again.disabled = false;
  }, dur + 80);
}
$('spin').addEventListener('click', () => { ov.classList.add('on'); roll(); $('close').focus(); });
again.addEventListener('click', () => { if (!spinning) roll(); });
const closeSlot = () => { ov.classList.remove('on'); $('spin').focus(); };
$('close').addEventListener('click', closeSlot);
ov.addEventListener('click', e => { if (e.target === ov) closeSlot(); });
document.addEventListener('keydown', e => {
  if (e.key !== 'Escape') return;
  if (edov.classList.contains('on')) closeEditor(); else if (ov.classList.contains('on')) closeSlot();
});

// ── 開始：即時監聽共用名單 ──────────────────────────
setFormMode(); render();
if (db) {
  const slow = setTimeout(() => { if (load === 'loading') { load = 'slow'; render(); } }, 10000);
  onSnapshot(collection(db, 'restaurants'), { includeMetadataChanges: true }, snap => {
    rests = snap.docs.map(d => ({ id: d.id, ...clean(d.data({ serverTimestamps: 'estimate' })) }))
      .filter(r => r.name)
      .sort((a, b) => a.createdAt - b.createdAt || a.name.localeCompare(b.name, 'zh-Hant'));
    if (!snap.metadata.fromCache) { clearTimeout(slow); load = 'ok'; }
    else if (load !== 'ok') load = rests.length ? 'cache' : load;
    render();
  }, () => { clearTimeout(slow); load = 'err'; render(); });
}
