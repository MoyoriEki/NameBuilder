/* ============================================================
   Dropbox同期(storage-bridge 経由・無改造で利用)
   - ローカル(IndexedDB)が常に一次ストレージ。Dropboxはバックアップ兼ほかの端末との受け渡し
   - Dropbox上の配置(basePath = /NameBuilder):
       {docId}/doc.json          作品の情報(タイトル・ページの並び)
       {docId}/pages/{pageId}.nbp ページの線データ(独自バイナリ・gzip)
       _deleted/{docId}          削除した作品の目印(ほかの端末に削除を伝える)
     フォルダ名は作品IDなので、名前を変えても移動は要らない
   - 描いたページだけを上げる(ページ単位)。作品ごとに
       doc.sync = { docRev, pageRev:{pageId:rev}, dirtyPages:{pageId:seq}, docDirty:seq, seq }
     を持ち、どこまで上がっているかを覚える。seq は「上げている最中に描き足された」を見分ける番号
   - 競合(同じ作品を両方の端末で変えた): どちらも捨てない。
     Dropbox側の版を「（別端末の版）」として別作品に取り込み、こちらの版で上書きする
   ============================================================ */
import * as db from './db.js?v=34';
import { rasterBlob } from './ink.js?v=34';

const BASE = '/NameBuilder';
const PREFIX = 'namebuilder';
const TOMB_KEY = 'nb_tombstones';   // 削除したがDropboxからまだ消せていない作品ID
const DEVICE_KEY = 'nb_device';     // この端末の印(doc.json に書いて、自分が上げた版を見分ける)
const NET_PARALLEL = 6;             // 同時に走らせる通信の上限(全体)
const PULL_PARALLEL = 4;            // 1作品のページのダウンロードを同時にいくつ
const PUSH_PARALLEL = 3;            // 1作品のページのアップロードを同時にいくつ(多すぎるとDropboxが too_many_write_operations を返す)
const DOC_PARALLEL = 3;             // 作品を同時にいくつ取り込む/上げる

let storage = null;
let hooks = null;
let running = null, again = false, timer = 0;
let state = 'off';      // off | idle | syncing | error | offline
let lastError = '';
let phase = '';         // syncing 中の段階: pull(取り込み) | push(アップロード) | delete(削除の反映)
let lastSyncAt = 0;     // 最後に同期が最後まで成功した時刻
let failures = 0;       // 続けて失敗した回数(自動でやり直す間隔を延ばす)
const listeners = new Set();

/* ---------------- 公開API ---------------- */

/** hooks: {
 *   openDoc(): 編集中の作品(無ければnull)。編集中の作品は同じオブジェクトを直接書き換える
 *   openStrokes(pageId): 編集中の作品でメモリにある線(無ければnull)
 *   canReplaceOpen(): 編集中の作品をDropboxの版で差し替えてよいか(未保存の変更が無いか)
 *   replacedOpen(docId): 編集中の作品が差し替わった → 開き直す
 *   makeThumb(strokes): サムネイルBlob
 *   changed(): 作品一覧が変わった(一覧を描き直す)
 * } */
export function initCloud(h) {
  hooks = h;
  if (window.__NB_TEST_BRIDGE) {
    storage = window.__NB_TEST_BRIDGE;
  } else if (typeof window.StorageBridge === 'function') {
    storage = new window.StorageBridge({ basePath: BASE, storagePrefix: PREFIX, ui: true, uiTarget: '#dbxMount' });
  } else {
    setState('off');
    return;
  }
  // 保存済みのトークンで復帰したときは、起動時の同期がもう走っている(二度目の一覧取得を省く)
  storage.on('connected', () => { setState('idle'); if (!running) syncNow(); });
  storage.on('disconnected', () => setState('off'));
  storage.on('error', (e) => { console.warn('[sync]', e); });
  setState(storage.isConnected ? 'idle' : 'off');
  if (storage.isConnected) queueMicrotask(() => syncNow());
  window.addEventListener('online', () => { failures = 0; syncNow(); });
  window.addEventListener('offline', () => setState('offline'));
}

export const available = () => !!storage;
export const connected = () => !!storage?.isConnected;
export function onStatus(fn) { listeners.add(fn); fn(status()); }

/** 一覧などに出す状態 */
export function status() {
  return {
    state, phase, error: lastError, lastSyncAt,
    connected: connected(), available: available(),
  };
}

/** ローカルで作品が変わった。pageIds = 中身が変わったページ、docChanged = タイトルや並びが変わった */
export function noteLocalChange(doc, pageIds = [], docChanged = true) {
  const s = ensureSync(doc);
  s.seq++;
  for (const id of pageIds) s.dirtyPages[id] = s.seq;
  if (docChanged || pageIds.length) s.docDirty = s.seq;
}

/** 複製などで新しく作った作品の同期情報を白紙にする(全ページ未アップロード扱い) */
export function resetSync(doc) {
  delete doc.sync;
  noteLocalChange(doc, doc.pages, true);
}

export function isDirty(doc) {
  const s = doc.sync;
  if (!s || !s.docRev) return true;
  return s.docDirty > 0 || Object.keys(s.dirtyPages).length > 0;
}

/** 作品を削除した。Dropboxに上がっていれば消す(オフラインなら覚えておいて後で消す) */
export function forgetDoc(doc) {
  if (!doc.sync?.docRev) return;
  const t = tombstones();
  if (!t.includes(doc.id)) { t.push(doc.id); saveTombstones(t); }
  syncSoon(500);
}

export function syncSoon(ms = 20000) {
  if (!connected()) return;
  clearTimeout(timer);
  timer = setTimeout(() => syncNow(), ms);
}

/** 今すぐ同期(取り込み → 上げる)。実行中なら終わった後にもう一度 */
export function syncNow() {
  clearTimeout(timer);
  if (!connected()) return Promise.resolve();
  if (running) { again = true; return running; }
  running = (async () => {
    do {
      again = false;
      if (!navigator.onLine) { setState('offline'); break; }
      try {
        setPhase('delete');
        await processTombstones();
        setPhase('pull');
        const remote = await pullAll();
        setPhase('push');
        await pushAll(remote);
        lastError = '';
        lastSyncAt = Date.now();
        failures = 0;
        phase = '';
        setState('idle');
      } catch (e) {
        console.warn('[sync] 失敗', e);
        lastError = String(e?.message || e).slice(0, 300);
        phase = '';
        setState('error');
        // 通信が切れた・混んでいた等は、少し待って自動でやり直す(15秒 → 30秒 → … 最大5分)。
        // 以前はエラーのまま、次に描くか手で「今すぐ同期」するまで止まっていた
        failures++;
        if (connected() && !isPermanent(e)) retryLater(Math.min(300000, 15000 * 2 ** (failures - 1)));
        break;
      }
    } while (again);
  })().finally(() => { running = null; hooks?.changed?.(); });
  return running;
}

/** 同期用フォルダ(/NameBuilder)の外、Dropbox内の好きな場所にファイルを置く(画像の書き出し用)。
 *  folder は「漫画/ネーム」のような Dropbox のトップからのパス(空ならトップ)。途中のフォルダは自動で作られる。
 *  同じ名前のファイルがあれば上書き */
export async function uploadTo(folder, name, blob) {
  if (!connected()) throw new Error('Dropboxに接続していない');
  const dir = normalizeFolder(folder);
  const path = (dir ? `/${dir}/` : '/') + name;
  if (storage._contentUpload) return storage._contentUpload(path, blob);
  return storage.save(path.slice(1), blob); // テスト用ブリッジ
}
/** 「/漫画\ネーム/」→「漫画/ネーム」。空・「/」はトップ */
export function normalizeFolder(s) {
  return String(s || '').replace(/\\/g, '/').split('/').map((p) => p.trim()).filter((p) => p && p !== '.' && p !== '..').join('/');
}

export function connect() { storage?._ui?._onBtnClick ? storage._ui._onBtnClick() : storage?.connect(); }
export function disconnect() { storage?.disconnect(); }

/* ---------------- 内部 ---------------- */
function retryLater(ms) {
  clearTimeout(timer);
  timer = setTimeout(() => syncNow(), ms);
}

/* ---- 通信 ----
   storage-bridge の fetch にはタイムアウトが無い。Androidではアプリが裏に回ると通信が止まったまま戻らないことがあり、
   同期がずっと「同期中」のまま・次の同期も始まらない、になっていた。
   ここで時間を区切り、通信が切れた・混んでいた(429/5xx)ときは少し待って2回までやり直す */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function withTimeout(p, ms) {
  let t;
  return Promise.race([
    p,
    new Promise((_, rej) => { t = setTimeout(() => rej(new Error('タイムアウト（通信が返ってこない）')), ms); }),
  ]).finally(() => clearTimeout(t));
}
/** やり直しても無駄なエラー(無い・認証が切れた・名前が不正・容量不足) */
function isPermanent(e) {
  const m = String(e?.message || e);
  return /not_found|セッション切れ|再認証|再接続|conflict|malformed_path|disallowed_name|insufficient_space|invalid_access_token|ページデータの形式/.test(m);
}
/** Dropbox が「何秒後に」と言ってきたら(429)その秒数 */
function retryAfterMs(e) {
  const m = /"retry_after"\s*:\s*(\d+(?:\.\d+)?)/.exec(String(e?.message || e));
  return m ? Math.min(30000, parseFloat(m[1]) * 1000) : 0;
}
let netBusy = 0;
const netWait = [];
async function netSlot(fn) {
  if (netBusy >= NET_PARALLEL) await new Promise((r) => netWait.push(r));
  netBusy++;
  try { return await fn(); } finally { netBusy--; netWait.shift()?.(); }
}
async function net(fn, ms = 30000, tries = 3) {
  for (let i = 0; ; i++) {
    try {
      return await netSlot(() => withTimeout(fn(), ms));
    } catch (e) {
      if (i + 1 >= tries || isPermanent(e) || !navigator.onLine) throw e;
      await sleep(retryAfterMs(e) || 800 * 3 ** i + Math.random() * 400);
    }
  }
}
const apiFetch = (endpoint, body) => net(() => storage._apiFetch(endpoint, body));
/** 大きいファイルは時間がかかるので、大きさに応じて待つ(20KB/秒でも終わる長さ) */
const sizeMs = (bytes) => 30000 + (bytes || 0) / 20;
const sbSave = (path, content) => net(() => storage.save(path, content), sizeMs(content?.size ?? content?.length));
const sbLoad = (path) => net(() => storage.load(path));
const sbLoadBinary = (path) => net(() => storage.loadBinary(path), 120000);
const sbDelete = (path) => net(() => storage.delete(path));

/** items を同時に limit 個まで fn で処理する(結果は items と同じ順) */
async function pool(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}
/** 重い処理(サムネイル)の合間に画面を動かす。裏に回っているときはタイマーが1秒以上に間引かれるので休まない */
const breathe = () => (document.hidden ? Promise.resolve() : new Promise((r) => setTimeout(r, 0)));

function deviceId() {
  let id = localStorage.getItem(DEVICE_KEY);
  if (!id) { id = uid('dev'); localStorage.setItem(DEVICE_KEY, id); }
  return id;
}
/** 進み具合だけ変える(ランプの「取り込み中/アップロード中」用) */
function setPhase(p) {
  phase = p;
  setState('syncing');
}
/** ローカルで変わった(未同期が増えた)ことをランプに伝える */
export function touch() { setState(state); }
function setState(s) {
  state = s;
  const st = status();
  for (const fn of listeners) { try { fn(st); } catch (_) {} }
}
function ensureSync(doc) {
  if (!doc.sync) doc.sync = { docRev: null, pageRev: {}, dirtyPages: {}, docDirty: 0, seq: 0 };
  return doc.sync;
}
function tombstones() {
  try { return JSON.parse(localStorage.getItem(TOMB_KEY)) || []; } catch (_) { return []; }
}
function saveTombstones(t) { localStorage.setItem(TOMB_KEY, JSON.stringify(t)); }

const isNotFound = (e) => /not_found/.test(String(e?.message || e));

async function getLocalDoc(id) {
  const open = hooks.openDoc();
  if (open && open.id === id) return open;
  return db.getDoc(id);
}

/** Dropbox上の全ファイル: Map(docId → { docRev, pages: Map(pageId → rev) })。
 *  削除の目印(_deleted/{docId})は deleted に集める */
async function listRemote() {
  const base = storage._basePath ?? BASE;
  let entries = [];
  try {
    let d = await apiFetch('files/list_folder', { path: base, recursive: true });
    entries = d.entries;
    while (d.has_more) {
      d = await apiFetch('files/list_folder/continue', { cursor: d.cursor });
      entries = entries.concat(d.entries);
    }
  } catch (e) {
    if (isNotFound(e)) { const m = new Map(); m.deleted = new Set(); return m; }
    throw e;
  }
  const out = new Map();
  out.deleted = new Set();
  for (const en of entries) {
    if (en['.tag'] !== 'file') continue;
    const rel = en.path_display.slice(base.length + 1).split('/');
    if (rel[0] === '_deleted') { if (rel[1]) out.deleted.add(rel[1]); continue; }
    const docId = rel[0];
    if (!out.has(docId)) out.set(docId, { docRev: null, pages: new Map() });
    const r = out.get(docId);
    if (rel.length === 2 && rel[1] === 'doc.json') r.docRev = en.rev;
    else if (rel.length === 3 && rel[1] === 'pages' && rel[2].endsWith('.nbp')) r.pages.set(rel[2].slice(0, -4), en.rev);
  }
  for (const [id, r] of out) if (!r.docRev) out.delete(id); // doc.json が無いものは作品とみなさない
  return out;
}

async function processTombstones() {
  const t = tombstones();
  if (!t.length) return;
  const rest = [];
  for (const id of t) {
    try {
      try { await sbDelete(id); } catch (e) { if (!isNotFound(e)) throw e; }
      await sbSave(`_deleted/${id}`, '');
    } catch (_) { rest.push(id); }
  }
  saveTombstones(rest);
}

/* ---- 取り込み ---- */
async function pullAll() {
  const remote = await listRemote();
  const tomb = new Set(tombstones());
  const todo = [...remote].filter(([docId]) => !tomb.has(docId));
  let changed = (await pool(todo, DOC_PARALLEL, ([docId, info]) => pullDoc(docId, info))).some(Boolean);
  // 以前は上がっていたのにDropboxから消えた作品。
  // 削除の目印があれば「ほかの端末で削除された」としてこちらも消す。
  // 目印が無い(フォルダごと消えた・名前が変わった等)ときは、消さずに上げ直す(安全側)
  for (const doc of await db.listDocs()) {
    if (!doc.sync?.docRev || remote.has(doc.id)) continue;
    const open = hooks.openDoc();
    if (remote.deleted.has(doc.id) && !isDirty(doc) && !(open && open.id === doc.id)) {
      await db.deleteDoc(doc.id);
    } else {
      // こちらで変更がある/開いている → 消さずに上げ直す
      const d = await getLocalDoc(doc.id);
      d.sync.docRev = null;
      d.sync.pageRev = {};
      noteLocalChange(d, d.pages, true);
      await db.putDoc(d);
    }
    changed = true;
  }
  if (changed) hooks.changed?.();
  return remote;
}

/** @returns 変化があったか */
async function pullDoc(docId, info) {
  const local = await getLocalDoc(docId);
  if (!local) { await importRemote(docId, info, docId, ''); return true; }
  if (local.sync?.docRev === info.docRev) return false;
  if (!isDirty(local)) return applyRemote(local, info);
  // Dropbox の版がこの端末が上げたもの(上げ終わったのに返事を受け取れなかった。Androidで裏に回ったとき等)なら、
  // 競合ではない。手元の方が新しいか同じなので、そのまま上げ直す。
  // 以前はこれも競合として「（別端末の版）」を作っていた
  if (local.sync?.docRev) {
    let json = null;
    try { json = JSON.parse(await sbLoad(`${docId}/doc.json`)); } catch (e) { if (!isNotFound(e)) throw e; }
    if (json && json.by === deviceId()) {
      // ページの版は覚え直さない(未同期のページはどうせ上げ直す。ほかのページは、ほかの端末の変更かもしれない)
      local.sync.docRev = info.docRev;
      await db.putDoc(local);
      return false;
    }
  }
  // 競合: Dropbox側の版を別作品として取り込み、こちらの版で上書きする
  const stamp = new Date().toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  await importRemote(docId, info, uid('doc'), `（別端末の版 ${stamp}）`);
  const s = ensureSync(local);
  s.docRev = info.docRev;
  noteLocalChange(local, local.pages, true);
  await db.putDoc(local);
  return true;
}

async function importRemote(srcId, info, newId, suffix) {
  const json = JSON.parse(await sbLoad(`${srcId}/doc.json`));
  const same = newId === srcId;
  const doc = {
    id: newId,
    title: (json.title || '無題') + suffix,
    createdAt: json.createdAt || new Date().toISOString(),
    updatedAt: json.updatedAt || new Date().toISOString(),
    w: json.w, h: json.h,
    pages: Array.isArray(json.pages) ? json.pages.slice() : [],
    lastPage: 0,
    sync: { docRev: same ? info.docRev : null, pageRev: {}, dirtyPages: {}, docDirty: 0, seq: 0 },
  };
  if (!doc.pages.length) doc.pages.push(uid('pg'));
  await db.putDoc(doc);
  // ページは同時にいくつかダウンロードし、届いたものから(1枚ずつ)サムネイルを作って保存する
  let chain = Promise.resolve();
  await pool(doc.pages, PULL_PARALLEL, async (pid) => {
    const rev = info.pages.get(pid);
    const strokes = rev ? await downloadPage(srcId, pid) : [];
    chain = chain.then(async () => {
      await db.savePages(doc, [[pid, { strokes }]], [[pid, await hooks.makeThumb(strokes)]]);
      if (same && rev) doc.sync.pageRev[pid] = rev;
      await breathe();
    });
    await chain;
  });
  if (!same) noteLocalChange(doc, doc.pages, true); // 別作品として上げ直す
  await db.putDoc(doc);
}

async function applyRemote(local, info) {
  const json = JSON.parse(await sbLoad(`${local.id}/doc.json`));
  const pages = Array.isArray(json.pages) && json.pages.length ? json.pages : local.pages;
  const want = pages.filter((pid) => {
    const rev = info.pages.get(pid);
    return rev && rev !== local.sync.pageRev[pid];
  });
  const fetched = await pool(want, PULL_PARALLEL, async (pid) => [pid, info.pages.get(pid), await downloadPage(local.id, pid)]);
  // ダウンロード中に描き始めていたら差し替えない(次の同期で競合として扱う)
  const open = hooks.openDoc();
  const isOpen = open && open.id === local.id;
  if (isOpen && (!hooks.canReplaceOpen() || isDirty(local))) return false;
  for (const [pid, rev, strokes] of fetched) {
    await db.savePages(local, [[pid, { strokes }]], [[pid, await hooks.makeThumb(strokes)]]);
    local.sync.pageRev[pid] = rev;
    await breathe();
  }
  for (const pid of local.pages) {
    if (!pages.includes(pid)) { await db.deletePageData(local.id, pid); delete local.sync.pageRev[pid]; }
  }
  for (const pid of pages) {
    if (!info.pages.has(pid) && !local.pages.includes(pid)) {
      await db.savePages(local, [[pid, { strokes: [] }]], [[pid, await hooks.makeThumb([])]]);
    }
  }
  local.title = json.title || local.title;
  local.updatedAt = json.updatedAt || local.updatedAt;
  local.pages = pages.slice();
  local.sync.docRev = info.docRev;
  await db.putDoc(local);
  if (isOpen) hooks.replacedOpen(local.id);
  return true;
}

/* ---- 上げる ----
   remote = 直前の取り込みで取った Dropbox の一覧。取り込みでこちらの docRev は Dropbox と揃っているので、
   作品ごとに版を問い合わせ直さない(以前は作品ごとに1回ずつ get_metadata していた) */
async function pushAll(remote) {
  await pool(await db.listDocs(), DOC_PARALLEL, async (doc) => {
    const d = await getLocalDoc(doc.id);
    if (d && isDirty(d)) await pushDoc(d, remote);
  });
}

async function pushDoc(doc, remote) {
  const s = ensureSync(doc);
  if (s.docRev) {
    const r = remote.get(doc.id);
    if (r && r.docRev !== s.docRev) {
      // 取り込みの後で変わった(取り込みの途中に描き始めた等) → 取り込み(競合処理)を先に
      await pullDoc(doc.id, r);
    } else if (!r) {
      s.docRev = null;
    }
  }
  if (!s.docRev) {
    // まだ一度も上がっていない(または消えていた) → 全ページ上げる
    s.pageRev = {};
    noteLocalChange(doc, doc.pages, true);
  }
  const snapPages = { ...s.dirtyPages };
  const snapDoc = s.docDirty;
  // ページは同時にいくつか上げる。doc.json(ページの並び)はページが全部上がってから最後に
  await pool(Object.keys(snapPages), PUSH_PARALLEL, async (pid) => {
    if (doc.pages.includes(pid)) {
      const strokes = hooks.openStrokes(doc, pid) || (await db.getPage(doc.id, pid))?.strokes || [];
      const res = await sbSave(`${doc.id}/pages/${pid}.nbp`, await encodePage(strokes));
      s.pageRev[pid] = res.rev;
    }
    if (s.dirtyPages[pid] === snapPages[pid]) delete s.dirtyPages[pid];
  });
  const res = await sbSave(`${doc.id}/doc.json`, JSON.stringify(remoteJson(doc)));
  s.docRev = res.rev;
  if (s.docDirty === snapDoc) s.docDirty = 0;
  // 消したページのファイルをDropboxからも消す
  const gone = Object.keys(s.pageRev).filter((pid) => !doc.pages.includes(pid));
  await pool(gone, PUSH_PARALLEL, async (pid) => {
    try { await sbDelete(`${doc.id}/pages/${pid}.nbp`); } catch (e) { if (!isNotFound(e)) return; }
    delete s.pageRev[pid];
  });
  await db.putDoc(doc);
}

function remoteJson(doc) {
  return {
    format: 'namebuilder', version: 1,
    id: doc.id, title: doc.title, createdAt: doc.createdAt, updatedAt: doc.updatedAt,
    w: doc.w, h: doc.h, pages: doc.pages,
    by: deviceId(), // 上げた端末(返事を受け取れなかった自分の版を、ほかの端末の変更と間違えないため)
  };
}

async function downloadPage(docId, pid) {
  try {
    return await decodePage(await sbLoadBinary(`${docId}/pages/${pid}.nbp`));
  } catch (e) {
    if (isNotFound(e)) return [];
    throw e;
  }
}

function uid(p) {
  return `${p}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}

/* ============================================================
   ページの線データの符号化(Dropbox用)
   'NBP1' | u32 メタJSON長 | メタJSON([[色,太さ,筆圧の効き,濃さ|null,点数(, 真っ黒の筆圧, 濃さのカーブ(, 種類, フチ(, 画像のバイト数, 画像の形式(, おまけ{bl,a})))))], …]) | 0埋め(偶数へ)
   種類: 線は レイヤーの文字('u'=塗り/'s'=影/'h'=白/'x'=文字、線画は無し)、塗りは 'f'+レイヤー('f'=線画/'fu'/'fs'/'fh'/'fx')、
   スプレーは 'd'+レイヤー('dh' など)、画像は 'i'、画像の段(塗り・影・白)は 'r'+レイヤー('ru'/'rs'/'rh'。PNG のバイト列を画像と同じく後ろに持つ)。
   おまけはぼかし(bl)・濃さ(a)。古い版は読み飛ばす
   | Int16 x,y(1/8 px 単位) × 点数 | Uint8 筆圧(0..255) × 点数 | 画像のバイト列(画像があれば、出てくる順に)
   これ全体を gzip して 'NBZ1' を前に付ける(CompressionStream が無い環境では生のまま)
   ============================================================ */
const Q = 8;
const MAGIC_RAW = 0x3150424e; // 'NBP1' (little endian)
const MAGIC_GZ = 0x315a424e;  // 'NBZ1'

export async function encodePage(strokes) {
  // 画像・画像の段のバイト列(画像の段は、開いている作品だと PNG ができるのを待つ)
  const imgs = await Promise.all(strokes.map(async (s) => {
    if (s.k === 'i') return s.img ? s.img.arrayBuffer() : null;
    if (s.k === 'r') { const b = await rasterBlob(s); return b ? b.arrayBuffer() : null; }
    return null;
  }));
  // 6・7番目(真っ黒になる筆圧・濃さのカーブ)は後から足した。古い版は読み飛ばすだけなので互換
  const meta = strokes.map((s, i) => {
    const m = [s.c, s.w, s.t, s.o ?? null, s.p.length / 3];
    // 8・9番目(種類・文字ペンのフチ)、10・11番目(画像)、12番目(おまけ: ぼかし・濃さ)も後から足した
    // 塗り・スプレーは置いてあるレイヤーも持つ: 'f'=線画 / 'fu'=塗り / 'fs'=影 / 'fh'=白 / 'fx'=文字
    const lay = s.u ? 'u' : s.s ? 's' : s.h ? 'h' : s.x ? 'x' : '';
    const kind = s.k === 'f' ? 'f' + lay : s.k === 'd' ? 'd' + lay : s.k === 'r' ? 'r' + lay : s.k === 'i' ? 'i' : lay || null;
    const ext = {};
    if (s.bl > 0) ext.bl = s.bl;
    if (s.a !== undefined) ext.a = s.a;
    const hasExt = Object.keys(ext).length > 0;
    if (s.of !== undefined || s.og !== undefined || kind || hasExt) m.push(s.of ?? null, s.og ?? null);
    if (kind || hasExt) m.push(kind, s.b ?? 0);
    if (kind === 'i') m.push(imgs[i]?.byteLength || 0, s.img?.type || 'image/webp');
    else if (s.k === 'r') m.push(imgs[i]?.byteLength || 0, 'image/png');
    else if (hasExt) m.push(0, null);
    if (hasExt) m.push(ext);
    return m;
  });
  const imgBytes = imgs.reduce((a, b) => a + (b ? b.byteLength : 0), 0);
  const metaBytes = new TextEncoder().encode(JSON.stringify(meta));
  const n = strokes.reduce((a, s) => a + s.p.length / 3, 0);
  const head = 8 + metaBytes.length;
  const pad = head % 2;
  const buf = new ArrayBuffer(head + pad + n * 4 + n + imgBytes);
  const dv = new DataView(buf);
  dv.setUint32(0, MAGIC_RAW, true);
  dv.setUint32(4, metaBytes.length, true);
  new Uint8Array(buf, 8, metaBytes.length).set(metaBytes);
  const xy = new Int16Array(buf, head + pad, n * 2);
  const pr = new Uint8Array(buf, head + pad + n * 4, n);
  let k = 0;
  for (const s of strokes) {
    const p = s.p;
    for (let i = 0; i < p.length; i += 3, k++) {
      xy[k * 2] = Math.max(-32768, Math.min(32767, Math.round(p[i] * Q)));
      xy[k * 2 + 1] = Math.max(-32768, Math.min(32767, Math.round(p[i + 1] * Q)));
      pr[k] = Math.max(0, Math.min(255, Math.round(p[i + 2] * 255)));
    }
  }
  let off = head + pad + n * 5;
  for (const b of imgs) if (b) { new Uint8Array(buf, off, b.byteLength).set(new Uint8Array(b)); off += b.byteLength; }
  // 塗り・影・白(PNG)や画像が大半のページは gzip しない。PNG はもう縮まないので、時間(特にAndroid)だけかかる。
  // 生のままの形式('NBP1')は前から読めるので、古い版とも互換
  if (typeof CompressionStream === 'function' && imgBytes < buf.byteLength / 2) {
    const gz = await new Response(new Blob([buf]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer();
    const out = new Uint8Array(4 + gz.byteLength);
    new DataView(out.buffer).setUint32(0, MAGIC_GZ, true);
    out.set(new Uint8Array(gz), 4);
    return new Blob([out], { type: 'application/octet-stream' });
  }
  return new Blob([buf], { type: 'application/octet-stream' });
}

export async function decodePage(ab) {
  let buf = ab;
  if (new DataView(buf).getUint32(0, true) === MAGIC_GZ) {
    buf = await new Response(new Blob([buf.slice(4)]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
  }
  const dv = new DataView(buf);
  if (dv.getUint32(0, true) !== MAGIC_RAW) throw new Error('ページデータの形式が違う');
  const mlen = dv.getUint32(4, true);
  const meta = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 8, mlen)));
  const head = 8 + mlen, pad = head % 2;
  const n = meta.reduce((a, m) => a + m[4], 0);
  const xy = new Int16Array(buf, head + pad, n * 2);
  const pr = new Uint8Array(buf, head + pad + n * 4, n);
  const strokes = [];
  let k = 0;
  let off = head + pad + n * 5;
  for (const [c, w, t, o, cnt, of, og, kind, b, ilen, itype, ext] of meta) {
    const p = new Float32Array(cnt * 3);
    for (let i = 0; i < cnt; i++, k++) {
      p[i * 3] = xy[k * 2] / Q;
      p[i * 3 + 1] = xy[k * 2 + 1] / Q;
      p[i * 3 + 2] = pr[k] / 255;
    }
    const st = { c, w, t, p };
    if (o !== null && o !== undefined) st.o = o;
    if (of !== null && of !== undefined) st.of = of;
    if (og !== null && og !== undefined) st.og = og;
    if (kind && kind !== 'i') {
      // 先頭が 'f'(塗り)・'d'(スプレー)・'r'(画像の段)なら種類、残りがレイヤー
      const k0 = kind[0] === 'f' || kind[0] === 'd' || kind[0] === 'r' ? kind[0] : '';
      if (k0) st.k = k0;
      const lay = kind.slice(k0.length);
      if (lay === 'u') st.u = 1;
      else if (lay === 's') st.s = 1;
      else if (lay === 'h') st.h = 1;
      else if (lay === 'x') { st.x = 1; st.b = k0 === 'f' ? 0 : b || 0; }
    }
    if (ext?.bl > 0) st.bl = ext.bl;
    if (ext?.a !== undefined && ext.a !== null) st.a = ext.a;
    if (kind === 'i' || st.k === 'r') {
      if (kind === 'i') st.k = 'i';
      st.img = new Blob([buf.slice(off, off + (ilen || 0))], { type: itype || (st.k === 'r' ? 'image/png' : 'image/webp') });
      off += ilen || 0;
    }
    strokes.push(st);
  }
  return strokes;
}
