import { previewAll, dayIndex, formatDelay, MIN, DAY } from './fsrs.js';

const KEY = 'kiokucard.v1';
const PREV_KEY = 'kiokucard.v1.before-import';
const BROKEN_KEY = 'kiokucard.v1.broken';
const REV_KEY = 'kiokucard.v1.rev';
const DRAFT_KEY = 'kiokucard.v1.draft';
const DRAFT_FIELDS = ['front', 'back', 'knowledge', 'bulk'];

// 追加・編集の入力中に画面が止まっても、開き直した時に戻せるよう下書きを端末に残す
function keepDraft() {
  if (!['add', 'edit'].includes(view.name)) return;
  const d = { name: view.name, deckId: view.deckId, cardId: view.cardId };
  let any = false;
  for (const k of DRAFT_FIELDS) {
    const el = document.getElementById(k);
    if (el && el.value) { d[k] = el.value; any = true; }
  }
  try { if (any) localStorage.setItem(DRAFT_KEY, JSON.stringify(d)); } catch {}
}

function restoreDraft() {
  let d;
  try { d = JSON.parse(localStorage.getItem(DRAFT_KEY) || 'null'); } catch { d = null; }
  if (!d || d.name !== view.name || d.deckId !== view.deckId || d.cardId !== view.cardId) return;
  for (const k of DRAFT_FIELDS) {
    const el = document.getElementById(k);
    if (el && typeof d[k] === 'string') el.value = d[k];
  }
  localStorage.removeItem(DRAFT_KEY);
  const st = document.getElementById('status');
  if (st) st.textContent = '前の入力を戻しました。';
}
const BACKUP_WARN_DAYS = 7;
const APP_VERSION = '1.8.0';
const DEFAULT_RETENTION = 0.93;

const $app = document.getElementById('app');

// ---------- データ ----------
function freshDb() {
  return {
    app: 'kioku-card',
    version: 2,
    pace: { start: dayIndex(Date.now()), days: {} },
    settings: { goal: 20, newPerDay: 20, retention: DEFAULT_RETENTION, mix: true },
    lastBackup: null,
    decks: [],
    cards: [],
    today: { day: -1, newByDeck: {} },
  };
}

const STATES = new Set(['new', 'learning', 'relearning', 'review']);
const RETENTIONS = [0.8, 0.85, 0.9, 0.93, 0.95];
const okId = (x) => typeof x === 'string' && x !== '';
const num = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : undefined);
const count = (x) => (Number.isInteger(x) && x >= 0 ? x : 0);

// 読み込んだ物は、知っている項目だけを型を確かめて写す（細工された値を画面に出さない）
// 旧版も保存し直せるよう、端末内では補足を裏面の末尾に格納する。
// 不可視の区切りを併用して、手入力の「【周辺知識】」とは区別する。
const NOTE_DIVIDER = '\n\n【周辺知識】\u2063\n';
function storageJSON(data) {
  return JSON.stringify({ ...data, noteFormat: 1, cards: data.cards.map(card => {
    if (!card.knowledge) return card;
    const { knowledge, ...stored } = card;
    stored.back += NOTE_DIVIDER + knowledge;
    return stored;
  }) });
}

// 旧版の編集で裏面が丸ごと差し替えられた時のため、端末には補足を独立して保持。
// 新版のデータやファイル取込には適用しない。新版で明示的に消した補足も戻さない。
const NOTES_KEY = KEY + '.notes';
function noteSnapshot(data) {
  const notes = [];
  for (const c of data.cards) {
    if (c.knowledge) notes.push([c.id, c.created, c.knowledge]);
  }
  return notes.length ? JSON.stringify(notes) : '';
}
function recoverNotes(data, snapshot) {
  if (!snapshot) return;
  const notes = new Map(JSON.parse(snapshot).map(row => [row[0], row]));
  for (const c of data.cards) {
    const row = notes.get(c.id);
    if (!c.knowledge && row && row[1] === c.created &&
        typeof row[2] === 'string') c.knowledge = row[2];
  }
}
function writeSnapshot(value) {
  if (value) localStorage.setItem(NOTES_KEY, value);
  else localStorage.removeItem(NOTES_KEY);
}

function cleanCard(c) {
  const out = { id: c.id, deckId: c.deckId, front: c.front, back: c.back, state: c.state, due: c.due,
    created: num(c.created) ?? 0, reps: count(c.reps), lapses: count(c.lapses), step: count(c.step) };
  for (const k of ['s', 'd', 'last', 'ivl']) if (num(c[k]) !== undefined) out[k] = c[k];
  if (typeof c.knowledge === 'string' && c.knowledge.trim()) out.knowledge = c.knowledge.trim();
  const split = c.back.indexOf(NOTE_DIVIDER);
  if (!out.knowledge && split >= 0) {
    const note = c.back.slice(split + NOTE_DIVIDER.length).trim();
    if (note) {
      out.knowledge = note;
      out.back = c.back.slice(0, split);
    }
  }
  if (out.state !== 'new' && (out.s === undefined || out.d === undefined)) { out.state = 'new'; out.due = 0; }
  if (count(c.attempts)) {
    out.attempts = count(c.attempts);
    out.hits = Math.min(out.attempts, count(c.hits));
    out.recent = typeof c.recent === 'string' && /^[1-4]{1,5}$/.test(c.recent) ? c.recent : '';
  }
  return out;
}

function cleanSettings(x) {
  const f = freshDb().settings;
  if (!x || typeof x !== 'object') return f;
  return {
    goal: count(x.goal) ? Math.min(x.goal, 9999) : f.goal,
    newPerDay: Number.isInteger(x.newPerDay) ? Math.min(999, Math.max(0, x.newPerDay)) : f.newPerDay,
    mix: x.mix !== false,
    retention: RETENTIONS.includes(x.retention) ? x.retention : f.retention,
  };
}

function cleanToday(t) {
  if (!t || typeof t !== 'object' || !Number.isInteger(t.day) || !t.newByDeck || typeof t.newByDeck !== 'object') return freshDb().today;
  const newByDeck = {};
  for (const [k, v] of Object.entries(t.newByDeck)) if (count(v)) newByDeck[k] = v;
  return { day: t.day, newByDeck };
}

// 形の合わないデッキ・カードは除く（描画で落ちないように）。除いた数も返す
function cleanItems(d) {
  const decks = (Array.isArray(d.decks) ? d.decks : []).filter((x) => x && typeof x === 'object' && okId(x.id) && typeof x.name === 'string')
    .map((x) => ({ id: x.id, name: x.name, created: num(x.created) ?? 0 }));
  const deckIds = new Set(decks.map((x) => x.id));
  const cards = (Array.isArray(d.cards) ? d.cards : []).filter((c) => c && typeof c === 'object' && okId(c.id)
    && deckIds.has(c.deckId) && typeof c.front === 'string' && typeof c.back === 'string'
    && STATES.has(c.state) && Number.isFinite(c.due)).map(cleanCard);
  const total = (Array.isArray(d.decks) ? d.decks.length : 0) + (Array.isArray(d.cards) ? d.cards.length : 0);
  return { decks, cards, dropped: total - decks.length - cards.length };
}

function normalize(d, local = false) {
  const f = freshDb();
  const { decks, cards, dropped } = cleanItems(d);
  const out = {
    ...f,
    settings: cleanSettings(d.settings),
    lastBackup: num(d.lastBackup) ?? null,
    today: cleanToday(d.today),
    pace: cleanPace(d.pace, cards),
    decks,
    cards,
  };
  // 削除の控えと追加の範囲は端末内だけで使う。外からのファイルには含めない。
  if (local && Array.isArray(d.lastAdded)) out.lastAdded = d.lastAdded.filter(okId);
  // 旧版の標準値だけを移す。更新後に自分で90%を選び直した場合はそのまま。
  if ((d.version == null || d.version === 1) && out.settings.retention === 0.9) {
    out.settings.retention = DEFAULT_RETENTION;
  }
  Object.defineProperty(out, 'dropped', { value: dropped, enumerable: false });
  return out;
}

// 読めない保存データは消さずに別の名前で残し、空で始める
function load() {
  const raw = localStorage.getItem(KEY);
  if (!raw) return freshDb();
  try {
    const d = JSON.parse(raw);
    if (!d || typeof d !== 'object') throw new Error('形が違う');
    const out = normalize(d, true);
    if (!d.noteFormat) {
      const snapshot = localStorage.getItem(NOTES_KEY);
      if (snapshot?.startsWith('[')) recoverNotes(out, snapshot);
    }
    if (out.dropped) localStorage.setItem(BROKEN_KEY, raw);
    return out;
  } catch (e) {
    console.error(e);
    try { localStorage.setItem(BROKEN_KEY, raw); } catch {}
    loadProblem = true;
    return freshDb();
  }
}

let loadProblem = false;

// 大量の教材はIndexedDBへ保存する。新しい記録が書き終わってから
// 版番号と参照先を一度に切り替え、直前の取り込み前の版も保持する。
const LIBRARY_KEY = KEY + '.library';
const readRev = () => localStorage.getItem(LIBRARY_KEY) || localStorage.getItem(REV_KEY) || '0';
let loadedRev = readRev();
const inStore = () => loadedRev.startsWith('idb:');
let db = inStore() ? freshDb() : load();
let busy = false;
let storageFailed = false;

async function record(mode, operation) {
  const conn = await new Promise((resolve, reject) => {
    const req = indexedDB.open('kioku-card-library', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('versions');
    req.onerror = () => reject(req.error);
    req.onsuccess = () => resolve(req.result);
  });
  try {
    return await new Promise((resolve, reject) => {
      const tx = conn.transaction('versions', mode);
      tx.onabort = () => reject(tx.error || new Error('保存処理が中断されました'));
      const req = operation(tx.objectStore('versions'));
      tx.oncomplete = () => resolve(req.result);
    });
  } finally { conn.close(); }
}

// 旧版の取り込みは直前の版を入れ替える。取り消し用の記録は独立したキーで保持する。
const REMOVED_KEY = KEY + '.removed';
// 1.7はデッキのない控えを取り除くため、デッキごとの控えは別の参照先で守る。
const REMOVED_DECK_KEY = KEY + '.removedDecks';
function readRemoved(raw, decks) {
  const source = JSON.parse(raw);
  const removed = cleanItems(source);
  const positions = source.positions;
  if (Array.isArray(source.deckPositions)) {
    const at = source.deckPositions;
    if (removed.dropped || !removed.decks.length || at.length !== removed.decks.length
        || !at.every(Number.isSafeInteger) || !Array.isArray(positions)
        || positions.length !== removed.cards.length || !positions.every(Number.isSafeInteger))
      throw new Error('デッキの控えが読めません');
    return { cards: removed.cards, decks: removed.decks, positions, deckPositions: at };
  }
  if (removed.dropped || !removed.cards.length || !Array.isArray(positions)
      || positions.length !== removed.cards.length || !positions.every(Number.isSafeInteger))
    throw new Error('削除の控えが読めません');
  const active = new Set(decks.map(d => d.id));
  const cards = removed.cards.filter(c => active.has(c.deckId));
  if (!cards.length) return null;
  return { decks: removed.decks.filter(d => active.has(d.id)), cards,
    positions: positions.filter((_, i) => active.has(removed.cards[i].deckId)) };
}

async function restoreLibrary() {
  const rev = readRev();
  if (rev.startsWith('idb:')) {
    const data = JSON.parse(await record('readonly', store => store.get(rev.split(':')[1])));
    if (data?.app !== 'kioku-card' || !Array.isArray(data.cards) || !Array.isArray(data.decks))
      throw new Error('教材を開けませんでした');
    const loaded = normalize(data, true);
    const backup = localStorage.getItem(REMOVED_KEY) || localStorage.getItem(REMOVED_DECK_KEY);
    if (backup?.startsWith('removed-')) {
      try {
        loaded.trash = readRemoved(await record('readonly', store => store.get(backup)), loaded.decks);
      } catch { loaded.trashProblem = true; }
    }
    if (!data.noteFormat) {
      const key = localStorage.getItem(NOTES_KEY);
      if (key?.startsWith('notes:')) recoverNotes(loaded, await record('readonly', store => store.get(key)));
    }
    if (loaded.dropped || rev !== readRev()) throw new Error('保存状態が変わりました');
    db = loaded;
  } else db = load();
  loadedRev = rev;
}

function storageError() {
  storageFailed = true;
  writable = false;
  $app.innerHTML = '<main class="done"><h2>教材を開けませんでした</h2><p>保存内容を保護するため書き込みを止めました。ほかの画面を閉じ、開き直してください。</p><button data-act="reloadApp">開き直す</button></main>';
}

async function saveLarge(next = db, importing = false) {
  if (busy || !writable || blocked || readRev() !== loadedRev) {
    alert('画面が変わりました。開き直してください。');
    return false;
  }
  const initial = loadedRev;
  const [, old, previous] = initial.split(':');
  const id = uid();
  const backup = importing && old ? old : previous || '';
  const oldCards = localStorage.getItem(REMOVED_KEY);
  const oldDecks = localStorage.getItem(REMOVED_DECK_KEY);
  const priorRemoved = oldCards || oldDecks;
  const removed = next.trash ? (priorRemoved && next.trash === db.trash ? priorRemoved : 'removed-' + id) : null;
  busy = true;
  try {
    const { trash, trashProblem, ...active } = next;
    const raw = storageJSON(active);
    const snapshot = noteSnapshot(next);
    const noteKey = snapshot ? 'notes:' + id : '';
    await record('readwrite', store => {
      if (trash && removed !== priorRemoved) store.add(JSON.stringify(trash), removed);
      if (snapshot) store.add(snapshot, noteKey);
      return store.add(raw, id);
    });
    if (!writable || blocked || readRev() !== initial || loadedRev !== initial)
      throw new Error('ほかの画面で変更がありました');
    const rev = ['idb', id, backup].join(':');
    // 古いタブの版番号も進める。旧版が書き込んでも大容量版の参照先は変えない。
    if (!old) {
      const nextRev = String(Number(initial) + 1);
      localStorage.setItem(REV_KEY, nextRev);
      loadedRev = nextRev;
    }
    const priorNotes = localStorage.getItem(NOTES_KEY);
    const point = (name, key) => key ? localStorage.setItem(name, key) : localStorage.removeItem(name);
    try {
      writeSnapshot(noteKey);
      point(REMOVED_DECK_KEY, trash?.deckPositions ? removed : null);
      point(REMOVED_KEY, trash?.deckPositions ? null : removed);
      localStorage.setItem(LIBRARY_KEY, rev);
    } catch (e) {
      point(REMOVED_KEY, oldCards);
      point(REMOVED_DECK_KEY, oldDecks);
      writeSnapshot(priorNotes);
      throw e;
    }
    loadedRev = rev;
    db = next;
    try { localStorage.removeItem(DRAFT_KEY); } catch {}
    for (const key of [old, previous, removed !== oldCards && oldCards, removed !== oldDecks && oldDecks, priorNotes?.startsWith('notes:') && priorNotes]) {
      if (key && key !== backup) record('readwrite', store => store.delete(key)).catch(console.warn);
    }
    return true;
  } catch (e) {
    console.error(e);

    if (!importing) {
      keepDraft();
      writable = false;
      storageError();
    }
    alert('保存できませんでした。変更前のデータを残しました。端末の空き容量を確認して開き直してください。');
    return false;
  } finally { busy = false; }
}

// 書き込める画面は1つだけ（Web Locks）。ほかの画面で開いている間は、こちらは止めて上書きを防ぐ
const LOCK = 'kioku-card-writer';
let writable = !navigator.locks; // 鍵の仕組みが無いブラウザーでは、下の版番号の照合だけで守る
let blocked = false;

function holdLock(steal) {
  return new Promise((resolve) => {
    navigator.locks.request(LOCK, steal ? { steal: true } : { ifAvailable: true }, (lock) => {
      if (!lock) { resolve(false); return null; }
      writable = true;
      blocked = false;
      resolve(true);
      return new Promise(() => {}); // 画面を閉じるまで持ち続ける
    }).catch(() => {
      // ほかの画面が「こちらで使う」で鍵を取った
      writable = false;
      blocked = true;
      render();
    });
  });
}

function save() {
  if (!writable) {
    blocked = true;
    render();
    return false;
  }
  if (readRev() !== loadedRev) {
    keepDraft();
    alert('ほかの画面で変更がありました。入力はそのまま残しています。この画面を開き直してから、もう一度してください。');
    return false;
  }
  try {
    const priorNotes = localStorage.getItem(NOTES_KEY);
    writeSnapshot(noteSnapshot(db));
    try { localStorage.setItem(KEY, storageJSON(db)); }
    catch (e) { writeSnapshot(priorNotes); throw e; }
    loadedRev = String(Number(loadedRev) + 1);
    localStorage.setItem(REV_KEY, String(loadedRev));
    localStorage.removeItem(DRAFT_KEY);
    return true;
  } catch (e) {
    alert('保存できませんでした。端末の容量が足りないかもしれません。設定から控えを書き出してください。');
    return false;
  }
}

let seq = 0;
function uid() {
  seq = (seq + 1) % 1296;
  return Date.now().toString(36) + seq.toString(36).padStart(2, '0') + Math.random().toString(36).slice(2, 7);
}

function todayInfo(now = Date.now()) {
  const di = dayIndex(now);
  if (db.today.day !== di) db.today = { day: di, newByDeck: {} };
  return db.today;
}

const deckById = (id) => db.decks.find((d) => d.id === id);
const cardsOf = (deckId) => db.cards.filter((c) => c.deckId === deckId);
const isLearning = (c) => c.state === 'learning' || c.state === 'relearning';
const byDue = (a, b) => a.due - b.due;

function newLeft(deckId) {
  return Math.max(0, db.settings.newPerDay - (todayInfo().newByDeck[deckId] || 0));
}

function counts(deckId, now = Date.now()) {
  const di = dayIndex(now);
  let nw = 0;
  let learn = 0;
  let review = 0;
  for (const c of db.cards) {
    if (c.deckId !== deckId) continue;
    if (c.state === 'new') nw++;
    else if (c.state === 'review') { if (dayIndex(c.due) <= di) review++; }
    else if (dayIndex(c.due) <= di) learn++;
  }
  return { new: Math.min(nw, newLeft(deckId)), learn, review, all: nw + learn + review };
}

// 新規は作成順の流れを残しつつ、離れた位置からも出す。
// 既習枚数を使えば、途中で閉じても毎日1枚だけでも同じ段階に偏らない。
function mixedNew(fresh, studied) {
  const phase = studied % 3;
  if (phase === 2) return fresh[0];
  const near = Math.min(8, Math.ceil(fresh.length / 2));
  const start = phase === 0 ? 0 : near;
  const end = phase === 0 ? near : fresh.length;
  return fresh[start + Math.floor(Math.random() * (end - start))];
}

function nextCard(deckId, now = Date.now(), includeNew = true) {
  const di = dayIndex(now);
  const cards = cardsOf(deckId);
  const learning = cards.filter(isLearning).sort(byDue);
  if (learning.length && learning[0].due <= now) return { card: learning[0] };
  const reviews = cards.filter((c) => c.state === 'review' && dayIndex(c.due) <= di).sort(byDue);
  if (reviews.length) {
    if (!db.settings.mix) return { card: reviews[0] };
    // 古い復習日を優先。同じ学習日（午前4時区切り）の中だけ順番を変える。
    const oldest = dayIndex(reviews[0].due);
    const group = reviews.filter((c) => dayIndex(c.due) === oldest);
    return { card: group[Math.floor(Math.random() * group.length)] };
  }
  if (includeNew && newLeft(deckId) > 0) {
    const fresh = cards.filter((c) => c.state === 'new').sort((a, b) => a.created - b.created || (a.id < b.id ? -1 : 1));
    if (fresh.length) {
      const card = db.settings.mix && fresh.length > 1
        ? mixedNew(fresh, cards.length - fresh.length) : fresh[0];
      return { card };
    }
  }
  // 分単位の学習は午前4時をまたぐ場合も指定時刻まで待つ。
  return { card: null, waitUntil: learning[0]?.due ?? null };
}

// 全科目では期限を優先。同じ優先度なら直前の次の科目から一巡する。
function acrossDecks(now, lastDeck, includeNew) {
  const start = db.decks.findIndex(d => d.id === lastDeck) + 1;
  const order = db.decks.slice(start).concat(db.decks.slice(0, start));
  let best = null, waitUntil = null;
  for (const d of order) {
    const r = nextCard(d.id, now, includeNew);
    if (!r.card) {
      if (r.waitUntil && (!waitUntil || r.waitUntil < waitUntil)) waitUntil = r.waitUntil;
      continue;
    }
    const priority = c => isLearning(c) ? -Infinity : c.state === 'new' ? Infinity : dayIndex(c.due);
    if (!best || priority(r.card) < priority(best)) best = r.card;
  }
  return best ? { card: best } : { card: null, waitUntil };
}

// 旧版に残る復習失敗数は、新しい5回分がそろうまで補助として使う。
function isWeak(c) {
  const recent = c.recent || '';
  return (recent.match(/1/g) || []).length >= 2 || (recent.length < 5 && c.lapses >= 2);
}

function progress(cards, now) {
  let reviewStage = 0, attempts = 0, hits = 0, ready = 0, waiting = 0, fresh = 0, weak = 0;
  const day = dayIndex(now);
  for (const c of cards) {
    if (c.state === 'review') {
      reviewStage++;
      if (dayIndex(c.due) <= day) ready++;
    } else if (isLearning(c)) {
      if (c.due <= now) ready++;
      else waiting = waiting ? Math.min(waiting, c.due) : c.due;
    } else fresh++;
    attempts += c.attempts || 0;
    hits += c.hits || 0;
    if (isWeak(c)) weak++;
  }
  const percent = (a, b) => b ? Math.round(100 * a / b) + '%' : '—';
  return { ready, waiting, weak, fresh, reviewStage, attempts, hits,
    mastery: percent(reviewStage, cards.length), accuracy: percent(hits, attempts) };
}

// 採点した日ごとにカードIDを1回だけ数える。午前4時を学習日の境目にする。
function cleanPace(data, cards, day = dayIndex(Date.now())) {
  const start = Number.isSafeInteger(data?.start) ? Math.min(day, data.start) : day;
  const days = {};
  for (let i = day - 6; i <= day; i++) {
    const ids = data?.days?.[i];
    if (Array.isArray(ids)) days[i] = [...new Set(ids.filter(okId))];
  }
  // 旧版の最終回答時刻から確かめられる当日分だけを引き継ぐ。
  if (!data) days[day] = cards.filter(c => c.state !== 'new' && c.last && dayIndex(c.last) === day).map(c => c.id);
  return { start, days };
}

function recordPace(id, now) {
  const day = dayIndex(now);
  const days = {};
  for (let i = day - 6; i <= day; i++) if (db.pace.days[i]) days[i] = db.pace.days[i];
  const ids = days[day] || [];
  if (!ids.includes(id)) days[day] = [...ids, id];
  db.pace = { start: Math.min(day, db.pace.start), days };
}

function pacePanel(now) {
  const day = dayIndex(now);
  const goal = db.settings.goal;
  const week = Array.from({length: 7}, (_, i) => {
    const date = day - 6 + i;
    const label = i === 6 ? '今日' : '日月火水木金土'[new Date(date * DAY).getUTCDay()];
    return { label, n: date < db.pace.start ? null : db.pace.days[date]?.length || 0 };
  });
  const today = week[6].n;
  const recorded = week.filter(x => x.n !== null);
  const mean = recorded.reduce((sum, x) => sum + x.n, 0) / recorded.length;
  const high = Math.max(goal, ...recorded.map(x => x.n));
  return `<section class="daily pace" aria-label="学習ペース">
    <div class="daily-heading"><strong>今日 <b id="pace-count">${today}</b> / ${goal}枚</strong>
      <small>${today >= goal ? '目安に到達' : '目安まであと' + (goal - today) + '枚'}</small></div>
    <div class="week">${week.map(x => `<div class="${x.n >= goal ? 'met' : ''}">
      <span>${x.n ?? '—'}</span><div class="track"><i style="height:${100 * (x.n || 0) / high}%"></i></div>
      <span>${x.label}</span></div>`).join('')}</div>
    <small>直近7日 ・ 記録${recorded.length}日中${recorded.filter(x=>x.n>0).length}日学習 ・ 平均${Number(mean.toFixed(1))}枚/日</small>
    <small>同じカードは1日1枚。目安は設定で変更できます。</small>
  </section>`;
}

function overview(now) {
  const p = progress(db.cards, now);
  const next = p.waiting ? '次は ' + new Date(p.waiting).toLocaleTimeString('ja-JP', {hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false}) : '';
  return `<section class="daily" aria-label="全科目">
    <div class="daily-heading"><strong>いま復習できる <b>${p.ready}</b> 枚</strong><small>${next}</small></div>
    <button class="primary wide" data-act="allReview">全科目まとめて復習</button>
    <div class="shortcuts">
      <button data-act="weak">苦手カード <b>${p.weak}</b>枚</button>
      <button data-act="stats">学習状況 ›</button>
    </div>
    <div class="quick"><strong>スキマ時間</strong>
      ${[5,10,20].map(m=>`<button data-act="quick" data-minutes="${m}">${m}分</button>`).join('')}
    </div>
    <small>時間を選ぶと、復習のあとに新しいカードも出ます。</small>
  </section>`;
}

function statsRow(title, cards, now) {
  const p = progress(cards, now);
  return `<section class="daily stats"><h2>${esc(title)}</h2>
    <div class="metrics"><span>習得率<b>${p.mastery}</b></span><span>正答率<b>${p.accuracy}</b></span><span>今の復習残り<b>${p.ready}枚</b></span></div>
    <progress value="${p.reviewStage}" max="${cards.length || 1}" aria-label="復習段階の割合"></progress>
    <small>全${cards.length}枚 ・ 復習段階 ${p.reviewStage} ・ 未習 ${p.fresh} ・ 苦手 ${p.weak}</small>
    <small>正答 ${p.hits}回 ／ 採点 ${p.attempts}回</small></section>`;
}

function clockLabel() {
  const secs = Math.max(0, Math.ceil((study.end - Date.now()) / 1000));
  if (!secs) return '時間です。この1枚で終了';
  return '残り ' + Math.floor(secs / 60) + ':' + String(secs % 60).padStart(2, '0');
}

function tickClock() {
  const el = document.getElementById('clock');
  if (!el || blocked || view.name !== 'study') return;
  el.textContent = clockLabel();
  if (Date.now() >= study.end) {
    if (!study.card && !study.peek) pickNext();
    return;
  }
  study.tick = setTimeout(tickClock, Math.min(1000, study.end - Date.now()));
}

function answerFace(card) {
  const note = card.knowledge
    ? `<span class="knowledge"><strong>周辺知識</strong>${esc(card.knowledge)}</span>` : '';
  return `<span class="divider"></span><span class="face back">${esc(card.back)}</span>${note}`;
}

function makeCard(deckId, front, back, knowledge = '') {
  return { id: uid(), deckId, front, back, ...(knowledge && { knowledge }), created: Date.now(), state: 'new', due: 0, reps: 0, lapses: 0 };
}

// ---------- 小道具 ----------
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
const firstLine = (s) => String(s || '').split('\n')[0];

function fmtDate(ms) {
  const d = new Date(ms);
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function dueLabel(c, now = Date.now()) {
  if (c.state === 'new') return '新しい';
  const days = dayIndex(c.due) - dayIndex(now);
  if (isLearning(c)) return c.due <= now ? '学習中（いま）' : `学習中（${formatDelay(c.due - now)}後）`;
  if (days <= 0) return '今日の復習';
  return `${days}日後`;
}

function deckOptions(selected) {
  return db.decks.map((d) => `<option value="${esc(d.id)}"${d.id === selected ? ' selected' : ''}>${esc(d.name)}</option>`).join('');
}

function header(title, { back = true, backLabel = 'もどる', right = '' } = {}) {
  return `<header class="bar">
    ${back ? `<button class="ghost" data-act="home">‹ ${backLabel}</button>` : '<span></span>'}
    <h1>${esc(title)}</h1>
    <div class="bar-right">${right}</div>
  </header>`;
}

// ---------- 画面 ----------
let view = { name: 'home' };
let study = null; // peek は直前のカードを読む間だけ使い、出題中の card と shown は保つ。

function go(v) {
  if (study?.timer) clearTimeout(study.timer);
  view = v;
  render();
  window.scrollTo(0, 0);
}

let refreshHome;
function render() {
  if (storageFailed) return storageError();
  clearTimeout(refreshHome);
  clearTimeout(study?.tick);
  clearTimeout(study?.timer);
  if (blocked) {
    keepDraft();
    $app.innerHTML = `${header('きおくカード', { back: false })}<main class="done">
      <h2>ほかの画面で開いています</h2>
      <p class="hint">同じデータを2つの画面で同時に書き換えると、片方の変更が消えるため、こちらは止めています。</p>
      <button class="primary wide" data-act="takeOver">こちらで使う</button></main>`;
    return;
  }
  const fn = screens[view.name] || screens.home;
  $app.innerHTML = fn();
  after[view.name]?.();
}

const screens = {
  stats() {
    const now = Date.now();
    return `${header('学習状況')}<main>
      ${statsRow('全科目', db.cards, now)}
      <p class="hint">習得率は全カードのうち復習段階に進んでいる割合です。正答率はこの版からの採点で「難しい」「正解」「簡単」を正答とします。未採点は「—」です。復習残りは今すぐ解ける枚数です。</p>
      ${db.decks.map(d=>statsRow(d.name, cardsOf(d.id), now)).join('')}
    </main>`;
  },

  weak() {
    const cards = db.cards.filter(isWeak);
    return `${header('苦手カード')}<main>
      <p class="hint">直近5回の採点で「もう一度」が2回以上のカードです。5回分がそろうまでは、これまでに復習で2回以上忘れたカードも含めます。</p>
      ${cards.length ? `<button class="primary wide" data-act="drill">全${cards.length}枚を練習する</button>
        <p class="hint">練習は採点せず、復習予定と正答率を変えません。</p>
        ${db.decks.map(d=>{
          const n = cards.filter(c=>c.deckId===d.id).length;
          return n ? `<button class="wide" data-act="drill" data-id="${esc(d.id)}">${esc(d.name)}　${n}枚</button>` : '';
        }).join('')}` : '<p class="empty">今は苦手カードがありません。</p>'}
    </main>`;
  },

  drill() {
    const card = view.cards[view.index];
    const top = header('苦手の練習', { backLabel:'苦手' });
    if (!card) return `${top}<main class="done"><h2>${view.cards.length}枚の練習が終わりました</h2>
      <button class="primary wide" data-act="againDrill">もう一周する</button>
      <button class="wide" data-act="finishDrill">ホームへ</button></main>`;
    const flip = view.shown ? '表に戻る' : '答えを見る';
    return `${top}<main class="study">
      <p class="review-label">${esc(deckById(card.deckId)?.name)}　${view.index+1} / ${view.cards.length}</p>
      <button class="card-box" data-act="flipDrill"><span class="face front">${esc(card.front)}</span>
        ${view.shown ? answerFace(card) : ''}</button>
      <p class="hint">採点なし ・ 復習予定は変わりません</p>
      </main><footer class="answer-bar"><div class="study-nav">
        <button class="${view.shown?'':'primary'}" data-act="flipDrill">${flip}</button>
        ${view.shown?'<button class="primary" data-act="nextDrill">次へ ›</button>':''}</div></footer>`;
  },


  home() {
    const now = Date.now();
    const needBackup = db.cards.length > 0 && (!db.lastBackup || now - db.lastBackup > BACKUP_WARN_DAYS * DAY);
    const decks = db.decks.map((d) => {
      const n = counts(d.id, now);
      const total = cardsOf(d.id).length;
      return `<li class="deck">
        <button class="deck-main" data-act="study" data-id="${esc(d.id)}">
          <span class="deck-name">${esc(d.name)}</span>
          <span class="deck-counts">
            <span class="c-new" title="新しい">${n.new}</span>
            <span class="c-learn" title="学習中">${n.learn}</span>
            <span class="c-review" title="復習">${n.review}</span>
          </span>
          <span class="deck-total">全${total}枚</span>
        </button>
        <div class="deck-actions">
          <button data-act="add" data-id="${esc(d.id)}">＋カード</button>
          <button data-act="list" data-id="${esc(d.id)}">一覧</button>
          <button data-act="renameDeck" data-id="${esc(d.id)}">名前</button>
          <button class="danger-text" data-act="deleteDeck" data-id="${esc(d.id)}">消す</button>
        </div>
      </li>`;
    }).join('');
    return `${header('きおくカード', { back: false, right: '<button class="ghost" data-act="settings">設定</button>' })}
      <main>
        ${loadProblem ? `<div class="notice">保存データの一部が読めませんでした。元のデータは端末に別の名前で残してあります。控えのファイルがあれば設定から読み込んでください。</div>` : ''}
        ${undoPanel()}
        ${needBackup ? `<div class="notice">控えを${db.lastBackup ? `${BACKUP_WARN_DAYS}日以上` : 'まだ'}取っていません。
          <button data-act="exportData">いま書き出す</button></div>` : ''}
        <div id="newVersion" hidden class="daily">新しい版があります。学習記録はこのまま使えます。
          <button data-act="reloadApp">新しい版を開く</button></div>
        ${!db.cards.length && !db.decks.length && !loadProblem && !db.trash ? `<section class="daily">
          <h2>暗記帳を引き継ぐ</h2>
          <p class="hint">Chromeなどで勉強していた方は、元の画面の「設定」から「控えを書き出す」を選んで保存してください。ここでそのファイルを選ぶと、カード・学習履歴・設定が移ります。</p>
          <button class="primary wide" data-act="chooseBackup">控えから引き継ぐ</button>
          <input type="file" id="transferFile" hidden style="display:none" accept="application/json,.json">
          <p class="meta">きおくカード ${APP_VERSION} ・ 自動同期はありません</p>
        </section>` : ''}
        ${db.decks.length ? '<button class="wide" data-act="openDeckRemoval">デッキをまとめて削除</button>' : ''}
        ${db.cards.length ? pacePanel(now) + overview(now) : ''}
        ${db.decks.length ? `<p class="legend"><span class="c-new">新しい</span><span class="c-learn">学習中</span><span class="c-review">復習</span></p>
          <ul class="decks">${decks}</ul>` : '<p class="empty">まずはデッキ（カードの束）を作りましょう。</p>'}
        <button class="primary wide" data-act="newDeck">＋ 新しいデッキ</button>
      </main>`;
  },

  study() {
    const all = study.deckId === null;
    const deck = all ? { name: study.end ? study.minutes + '分の学習' : '全科目の復習' } : deckById(study.deckId);
    if (!deck) return screens.home();
    const n = all ? progress(db.cards, Date.now()) : counts(deck.id);
    const peek = study.peek;
    const undoBtn = study.undo && !peek ? '<button class="ghost" data-act="undo">採点を取消</button>' : '';
    const top = header(deck.name, { backLabel: all ? 'ホーム' : 'デッキ', right: undoBtn });
    const active = peek ? study.undo.card : study.card;
    const clock = study.end && (active || study.waitUntil) ? '<b id="clock">' + clockLabel() + '</b>' : '';
    const countLine = all ? `<p class="session">${clock}<span>${study.answered}回答 ・ 復習残り ${n.ready}枚</span></p>
      ${active ? `<p class="review-label">${esc(deckById(active.deckId)?.name)} ・ ${active.state === 'new' ? '新規' : '復習'}</p>` : ''}` : `<p class="study-counts"><span class="c-new">${n.new}</span><span class="c-learn">${n.learn}</span><span class="c-review">${n.review}</span></p>`;
    const previous = study.undo ? '<button data-act="previous">‹ 前のカード</button>' : '';
    if (!peek && !study.card) {
      const wait = study.end && Date.now() >= study.end
        ? `<h2>${study.minutes}分の学習が終わりました</h2><p>おつかれさまでした。</p>`
        : study.waitUntil
        ? `<h2>次のカードは${new Date(study.waitUntil).toLocaleTimeString('ja-JP', { hour12: false })}</h2>
          <p>このまま待つと自動で出ます。ほかのデッキに移っても大丈夫です。</p>
          <button class="wide" data-act="recheck">もう一度確認する</button>`
        : all ? '<h2>今できる分はおわりです</h2>' : '<h2>今日の分はおわりです</h2>';
      return `${top}<main class="done">${countLine}${wait}
        ${previous && `<div class="last-card">${previous}</div>`}
        <button class="primary wide" data-act="home">デッキの一覧へ</button></main>`;
    }
    const c = peek ? study.undo.card : study.card;
    const shown = peek ? peek.shown : study.shown;
    const face = `<span class="face front">${esc(c.front)}</span>${shown ? answerFace(c) : ''}`;
    const flip = shown ? '表に戻る' : '答えを見る';
    const flipAction = shown ? 'hide' : 'show';
    const nav = peek ? `<button class="primary" data-act="current">${study.card ? '今のカードへ' : '学習に戻る'} ›</button>` : previous;
    let rates = '';
    if (shown && !peek) {
      const now = Date.now();
      const p = previewAll(c, now, db.settings.retention);
      const labels = { 1: 'もう一度', 2: '難しい', 3: '正解', 4: '簡単' };
      rates = [1, 2, 3, 4].map((g) => `<button class="rate r${g}" data-act="rate" data-g="${g}">
        <small>${formatDelay(p[g].due - now)}</small><span>${labels[g]}</span></button>`).join('');
    }
    const hint = peek ? '左にスワイプで学習に戻る' : study.undo ? '右にスワイプで前のカード' : 'タップで表と答えを切り替え';
    return `${top}<main class="study${peek ? ' peek' : ''}">
      ${peek ? '<p class="review-label" role="status">前のカードを見直し中</p>' : countLine}
      <button type="button" class="card-box" data-act="${flipAction}" aria-description="${flip}">${face}</button>
      <p class="gesture-hint">${hint}</p>
      ${peek ? '' : '<button class="ghost small" data-act="editCurrent">このカードを直す</button>'}
      </main>
      <footer class="answer-bar">
        ${rates ? `<div class="ratings">${rates}</div>` : ''}
        <div class="study-nav">${!peek ? nav : ''}<button class="${shown || peek ? '' : 'primary'} big" data-act="${flipAction}">${flip}</button>${peek ? nav : ''}</div>
      </footer>`;
  },

  add() {
    if (!db.decks.length) return screens.home();
    const deckId = deckById(view.deckId) ? view.deckId : db.decks[0].id;
    return `${header('カードを追加')}
      <main class="form">
        <label>デッキ<select id="deck">${deckOptions(deckId)}</select></label>
        <label>表（問題）<textarea id="front" rows="3" placeholder="例：apple"></textarea></label>
        <label>裏（答え）<textarea id="back" rows="3" placeholder="例：りんご"></textarea></label>
        <label>周辺知識（任意）<textarea id="knowledge" rows="3" placeholder="関連する所見や、似たものとの見分け方"></textarea></label>
        <button class="primary wide" data-act="addCard">追加する</button>
        <p class="status" id="status">${esc(view.status || '')}</p>
        <details>
          <summary>まとめて追加する</summary>
          <p class="hint">1行に1枚。表と裏を区切り文字で分けます。表計算ソフトや、ほかの暗記アプリから書き出したテキスト（タブ区切り）もそのまま貼れます。# で始まる行は読み飛ばします。</p>
          <label>区切り文字<select id="sep">
            <option value="tab">タブ</option>
            <option value="comma">カンマ（,）</option>
            <option value="slash">スラッシュ（/）</option>
          </select></label>
          <textarea id="bulk" rows="6" placeholder="apple,りんご&#10;dog,犬"></textarea>
          <button class="wide" data-act="addBulk">まとめて追加する</button>
        </details>
      </main>`;
  },

  deckRemoval() {
    return `${header('デッキ削除')}
      <main class="remove">
        <input id="search" type="search" placeholder="デッキ名で検索" aria-label="デッキ名で検索">
        <p class="hint">チェックしたデッキを中のカードごと削除します。検索を変えると選択が外れます。</p>
        <div class="pickBar deckPick">
          <strong id="deckTotal" role="status"></strong>
          <button data-act="allDecks" id="allDecks">すべて選択</button>
          <button class="danger" data-act="removeDecks" id="removeDecks" disabled>削除</button>
        </div>
        <ul class="cards" id="deckChoices"></ul>
      </main>`;
  },
  remove() {
    return `${header('一括削除')}
      <main class="remove">
        <button class="wide" data-act="openDeckRemoval">デッキごと削除する</button>
        <label>対象のデッキ<select id="scope">
          <option value="">すべてのデッキ</option>${deckOptions(view.deckId)}
        </select></label>
        <input id="search" type="search" placeholder="問題・答え・周辺知識で検索" aria-label="カードを探す" value="${esc(view.q)}">
        ${db.lastAdded?.length ? '<label class="filter"><input type="checkbox" id="latest">直近の一括登録で新しく追加した分だけ</label>' : ''}
        <label class="filter"><input type="checkbox" id="freshOnly">未学習だけ</label>
        <p class="hint">条件を変えると選択が外れます。デッキは残ります。</p>
        <div class="pickBar">
          <button data-act="pickAll" id="pickAll"></button>
          <button class="danger" data-act="removePicked" id="removePicked" disabled></button>
        </div>
        <ul class="cards" id="matches"></ul>
        <button class="wide" data-act="moreMatches" id="moreMatches">次の100枚を表示</button>
      </main>`;
  },

  list() {
    const deck = deckById(view.deckId);
    if (!deck) return screens.home();
    return `${header(deck.name, { right: `<button class="ghost" data-act="add" data-id="${esc(deck.id)}">＋</button>` })}
      <main>
        <input id="search" type="search" placeholder="カードを探す" value="${esc(view.q || '')}">
        <button class="wide" data-act="openRemove">一括削除</button>
        <ul class="cards" id="cardList">${cardRows(deck.id, view.q || '')}</ul>
      </main>`;
  },

  edit() {
    const c = db.cards.find((x) => x.id === view.cardId);
    if (!c) return screens.home();
    return `${header('カードを直す')}
      <main class="form">
        <label>デッキ<select id="deck">${deckOptions(c.deckId)}</select></label>
        <label>表（問題）<textarea id="front" rows="4">${esc(c.front)}</textarea></label>
        <label>裏（答え）<textarea id="back" rows="4">${esc(c.back)}</textarea></label>
        <label>周辺知識（任意）<textarea id="knowledge" rows="3" placeholder="関連する所見や、似たものとの見分け方">${esc(c.knowledge || '')}</textarea></label>
        <button class="primary wide" data-act="saveCard">保存する</button>
        <p class="meta">状態：${esc(dueLabel(c))}　答えた回数：${c.reps || 0}　忘れた回数：${c.lapses || 0}</p>
        <div class="row">
          <button data-act="resetCard">新しいカードに戻す</button>
          <button class="danger" data-act="deleteCard">このカードを消す</button>
        </div>
      </main>`;
  },

  settings() {
    const r = db.settings.retention;
    const opts = RETENTIONS.map((v) => `<option value="${v}"${v === r ? ' selected' : ''}>${Math.round(v * 100)}%</option>`).join('');
    return `${header('設定')}
      <main class="form">
        <label>1日の学習の目安（全科目）<input id="goal" type="number" inputmode="numeric" min="1" max="9999" value="${db.settings.goal}"></label>
        <p class="hint">午前4時から翌朝4時までに採点したカードを、重複を除いて数えます。苦手の練習は含みません。平均には記録開始後の休んだ日と今日を含めます。目安は出題数や復習予定に影響しません。</p>
        <label>1日に出す新しいカード（デッキごと）<input id="newPerDay" type="number" inputmode="numeric" min="0" max="999" value="${esc(String(db.settings.newPerDay))}"></label>
        <label>出題順<select id="order">
          <option value="mix"${db.settings.mix ? ' selected' : ''}>ほどよく混ぜる</option>
          <option value="ordered"${db.settings.mix ? '' : ' selected'}>従来の順番</option>
        </select></label>
        <p class="hint">混ぜると、新しいカードは古いものを中心に、後のほうからも出します。復習は同じ予定日の中だけ順番を変えます。復習間隔は変わりません。</p>
        <label>覚えている割合の目標<select id="retention">${opts}</select></label>
        <p class="hint">初期設定は93%です。高くすると復習が増えます。次の回答から反映されます。</p>
        <p class="hint">分単位の復習は、ほかのカードがなくても表示した時間まで待ちます。</p>
        <button class="primary wide" data-act="saveSettings">保存する</button>

        <h2>周辺知識</h2>
        <p class="hint">増量版のJSONなら、空欄と前の教材のままの補足を更新します。編集した補足、問題、答え、学習履歴はそのままです。カードは追加しません。</p>
        <button class="wide" data-act="chooseKnowledge">周辺知識だけ追加・更新</button>
        <input id="knowledgeFile" type="file" accept="application/json,.json" hidden style="display:none">
        <h2>教材をまとめて追加</h2>
        <p class="hint">科目別のJSONが入ったフォルダを選びます。新しいカードを追加し、同じカードの空欄には周辺知識を補います。学習履歴は残ります。</p>
        <button class="primary wide" data-act="chooseFolder">フォルダを選ぶ</button>
        <input id="folderFile" type="file" webkitdirectory multiple hidden style="display:none">
        <button class="wide" data-act="chooseFiles">一括版JSON・複数ファイルを選ぶ</button>
        <input id="batchFile" type="file" multiple accept="application/json,.json" hidden style="display:none">
        <p id="batchStatus" role="status" class="hint">フォルダを選べない場合は、一括版JSONを選んでください。</p>
        <h2>カードの整理</h2>
        ${db.decks.length ? '<button class="wide" data-act="openDeckRemoval">デッキをまとめて削除</button>' : ''}
        ${undoPanel()}
        <button class="wide" data-act="openRemove">一括削除</button>
        <p class="hint">複数のデッキから選べます。削除したカードは控えに書き出されません。</p>
        <h2>控え</h2>
        ${db.cards.some(c => c.knowledge) ? '<p class="hint">周辺知識入りの控えは、移行先も1.6.0以降に更新してから読み込んでください。</p>' : ''}
        <p class="hint">データはこの iPhone の中だけにあります。機種変更や Safari のデータ消去に備えて、ときどき書き出して「ファイル」や iCloud Drive に置いてください。</p>
        <p class="meta">最後に書き出した日：${db.lastBackup ? esc(fmtDate(db.lastBackup)) : 'まだ'}　カード：${db.cards.length}枚</p>
        <button class="wide" data-act="exportData">控えを書き出す</button>
        <p class="hint">教材を追加するときは、同じIDのカードとデッキをそのまま残します。別の画面の控えから設定や日別実績も移す場合は、空の画面で「控えから引き継ぐ」を使ってください。</p>
        <label class="file-label">控えを読み込む
          <select id="importMode">
            <option value="merge">足りないカードだけ追加（履歴を保持）</option>
            <option value="replace">今のデータを全部置き換える</option>
          </select>
          <input id="importFile" type="file" accept="application/json,.json">
        </label>
        <p class="meta" id="persist"></p>
        <p class="meta">カードはこの端末のブラウザーの中だけに保存され、どこにも送りません。アプリを配っている GitHub は、ほかのサイトと同じく開いた時の記録（IP アドレスなど）を残します。書き出した控えは、渡した相手に中身が見えます。</p>
        <p class="meta">きおくカード ${APP_VERSION} ・ ${window.matchMedia?.('(display-mode: standalone)').matches || navigator.standalone ? 'ホーム画面版' : 'ブラウザ版'}</p>
        <button class="wide" data-act="checkUpdate">更新を確認</button>
        <p id="updateStatus" class="hint" role="status"></p>
      </main>`;
  },
};

// 一括削除は表示中の条件に限定する。全選択はページ外も含む。
function resetMatches() {
  const deck = val('scope');
  const query = val('search').trim().toLowerCase();
  const latest = document.getElementById('latest')?.checked && new Set(db.lastAdded);
  const fresh = document.getElementById('freshOnly').checked;
  view.matches = db.cards.filter(c => (!deck || c.deckId === deck)
    && (!latest || latest.has(c.id)) && (!fresh || c.state === 'new')
    && (!query || `${c.front}\n${c.back}\n${c.knowledge || ''}`.toLowerCase().includes(query)))
    .sort((a, b) => b.created - a.created);
  view.picked = new Set();
  view.shown = 0;
  document.getElementById('matches').innerHTML = view.matches.length ? '' : '<li class="empty">該当するカードはありません</li>';
  moreMatches();
  updatePicked();
}

function moreMatches() {
  const rows = view.matches.slice(view.shown, view.shown + 100);
  document.getElementById('matches').insertAdjacentHTML('beforeend', rows.map((c, i) =>
    `<li><label class="pickRow">
      <input type="checkbox" value="${view.shown + i}" ${view.picked.has(c) ? 'checked' : ''}>
      <span><small>${esc(deckById(c.deckId)?.name)} ・ ${c.state === 'new' ? '未学習' : '学習済み'}</small>
      <strong>${esc(c.front)}</strong>${esc(c.back)}</span>
    </label></li>`).join(''));
  view.shown += rows.length;
  document.getElementById('moreMatches').hidden = view.shown >= view.matches.length;
}

function updatePicked() {
  const all = document.getElementById('pickAll');
  const remove = document.getElementById('removePicked');
  const n = view.matches.length;
  all.disabled = !n;
  all.textContent = n && view.picked.size === n ? '全選択を解除' : `全${n}枚を選択`;
  remove.disabled = !view.picked.size;
  remove.textContent = `${view.picked.size}枚を削除`;
}

function deckSelection() {
  const selected = Array.from(document.querySelectorAll('#deckChoices input:checked'), box => db.decks[Number(box.value)]);
  const count = selected.reduce((n, deck) => n + view.sizes.get(deck.id), 0);
  const button = document.getElementById('removeDecks');
  button.disabled = !selected.length;
  button.textContent = selected.length + 'デッキを削除';
  document.getElementById('deckTotal').textContent = selected.length + 'デッキ・' + count.toLocaleString('ja-JP') + '枚を選択中';
  document.getElementById('allDecks').textContent = selected.length === view.visible ? '選択解除' : 'すべて選択';
  document.getElementById('allDecks').disabled = !view.visible;
  return selected;
}

function showDeckChoices() {
  const query = val('search').trim().toLowerCase();
  view.visible = 0;
  const rows = db.decks.map((d, i) => {
    if (!d.name.toLowerCase().includes(query)) return '';
    view.visible++;
    const count = view.sizes.get(d.id);
    return `<li><label class="pickRow"><input type="checkbox" value="${i}">
      <span><strong>${esc(d.name)}</strong><small>${count}枚 ・ 学習済み${view.studied.get(d.id) || 0}枚</small></span>
    </label></li>`;
  }).join('');
  document.getElementById('deckChoices').innerHTML = rows || '<li class="empty">該当するデッキはありません</li>';
  deckSelection();
}

async function removeDecks(selected) {
  if (busy || !selected.length || selected.some(d => !db.decks.includes(d))) return;
  const ids = new Set(selected.map(d => d.id));
  if (new Set(db.decks.map(d => d.id)).size !== db.decks.length
      || new Set(db.cards.map(c => c.id)).size !== db.cards.length) {
    alert('重複したIDがあるため、削除を止めました。');
    return;
  }
  const decks = [], deckPositions = [], cards = [], positions = [];
  db.decks.forEach((d,i) => { if (ids.has(d.id)) { decks.push(d); deckPositions.push(i); } });
  db.cards.forEach((c,i) => { if (ids.has(c.deckId)) { cards.push(c); positions.push(i); } });
  const all = decks.length === db.decks.length;
  const names = decks.slice(0,5).map(d => '「' + d.name + '」').join('、') + (decks.length > 5 ? ' ほか' + (decks.length - 5) + '件' : '');
  const studied = cards.filter(c => c.state !== 'new').length;
  const previous = db.trash ? '\n前回の削除は元に戻せなくなります。' : '';
  if (!confirm(`${names}\n${all ? 'すべての' : ''}${decks.length}デッキと、中のカード${cards.length}枚（学習済み${studied}枚）を削除しますか？\n次のデッキ削除・カード一括削除・データ置き換えまではホームで元に戻せます。${previous}`)) return;
  const next = { ...db, decks: db.decks.filter(d => !ids.has(d.id)), cards: db.cards.filter(c => !ids.has(c.deckId)),
    trash: { decks, deckPositions, cards, positions } };
  delete next.trashProblem;
  if (await saveLarge(next, true)) go({ name: 'home' });
}

function insertAtPositions(current, removed, positions) {
  const result = [];
  let i = 0;
  removed.forEach((item, j) => {
    while (result.length < positions[j] && i < current.length) result.push(current[i++]);
    result.push(item);
  });
  return result.concat(current.slice(i));
}

async function restoreDecks(trash) {
  const existing = new Set(db.cards.map(c => c.id));
  const blockedIds = new Set(db.decks.map(d => d.id));
  for (const c of trash.cards) if (existing.has(c.id)) blockedIds.add(c.deckId);
  function subset(keep) {
    const included = id => blockedIds.has(id) === keep;
    return {
      decks: trash.decks.filter(d => included(d.id)),
      deckPositions: trash.deckPositions.filter((_, i) => included(trash.decks[i].id)),
      cards: trash.cards.filter(c => included(c.deckId)),
      positions: trash.positions.filter((_, i) => included(trash.cards[i].deckId)),
    };
  }
  const put = subset(false), held = subset(true);
  if (!put.decks.length) {
    alert('同じIDのデッキまたはカードが再登録されています。上書きせず、削除の控えを残しました。');
    return;
  }
  const warning = held.decks.length ? `同じIDがある${held.decks.length}デッキは上書きせず、削除の控えに残します。\n` : '';
  if (!confirm(`${warning}${put.decks.length}デッキとカード${put.cards.length}枚を学習記録ごと戻しますか？`)) return;
  const next = { ...db, decks: insertAtPositions(db.decks, put.decks, put.deckPositions),
    cards: insertAtPositions(db.cards, put.cards, put.positions) };
  if (held.decks.length) next.trash = held;
  else delete next.trash;
  if (await saveLarge(next, true)) go({ name: 'home' });
}

function undoPanel() {
  if (db.trash?.deckPositions) return `<div class="notice">${db.trash.decks.length}デッキ・${db.trash.cards.length}枚を削除しました
    <button data-act="restoreRemoved">元に戻す</button></div>`;
  if (db.trashProblem) return '<div class="notice">直前の一括削除の控えが読めませんでした。残ったカードは使えます。</div>';
  return db.trash?.cards.length ? `<div class="notice">直前の一括削除 ・ ${db.trash.cards.length}枚
    <button data-act="restoreRemoved">元に戻す</button></div>` : '';
}

async function removePicked() {
  const { picked, matches } = view;
  if (!picked.size || busy) return;
  const cards = [], positions = [];
  db.cards.forEach((c, i) => {
    if (picked.has(c)) { cards.push(c); positions.push(i); }
  });
  if (cards.length !== picked.size || matches.filter(c => picked.has(c)).length !== picked.size
      || new Set(db.cards.map(c => c.id)).size !== db.cards.length) {
    alert('選択内容を確認できません。重複や変更がないか確認してください。');
    return;
  }
  const affected = new Set(cards.map(c => c.deckId));
  const decks = db.decks.filter(d => affected.has(d.id));
  const scope = decks.length === 1 ? '「' + decks[0].name + '」' : decks.length + 'デッキ';
  const studied = cards.filter(c => c.state !== 'new').length;
  const warning = db.trash ? '前回の一括削除は元に戻せなくなります。' : '';
  if (!confirm(`${scope}から${cards.length}枚（学習済み${studied}枚）を削除しますか？\n${cards.length === db.cards.length ? 'すべてのカードが対象です。\n' : ''}デッキは残ります。次の一括削除・デッキ削除・データの置き換えまで元に戻せます。\n${warning}`)) return;
  const next = { ...db, cards: db.cards.filter(c => !picked.has(c)), trash: { decks, cards, positions } };
  delete next.trashProblem;
  if (await saveLarge(next, true)) go({ name: 'home' });
}

async function restoreRemoved() {
  const trash = db.trash;
  if (!trash || busy) return;
  if (trash.deckPositions) return restoreDecks(trash);
  const ids = new Set(db.cards.map(c => c.id));
  const conflicts = trash.cards.filter(c => ids.has(c.id));
  const count = trash.cards.length - conflicts.length;
  if (!count) {
    alert('すべて同じIDで再登録済みです。今のカードは上書きしません。');
    return;
  }
  const warning = conflicts.length ? `同じIDで再登録済みの${conflicts.length}枚は変更せず、削除の控えに残します。\n` : '';
  if (!confirm(`${warning}一括削除した${count}枚を学習記録と一緒に戻しますか？`)) return;
  const next = { ...db, cards: insertAtPositions(db.cards, trash.cards.filter(c => !ids.has(c.id)),
    trash.positions.filter((_, i) => !ids.has(trash.cards[i].id))) };
  if (conflicts.length) {
    const positions = trash.positions.filter((_, i) => ids.has(trash.cards[i].id));
    next.trash = { ...trash, cards: conflicts, positions };
  } else delete next.trash;
  delete next.trashProblem;
  if (await saveLarge(next, true)) go({ name: 'home' });
}

function cardRows(deckId, q) {
  const needle = q.trim().toLowerCase();
  const list = cardsOf(deckId)
    .filter((c) => !needle || `${c.front}\n${c.back}\n${c.knowledge || ''}`.toLowerCase().includes(needle))
    .sort((a, b) => b.created - a.created);
  if (!list.length) return `<li class="empty">${needle ? '見つかりません' : 'カードがありません'}</li>`;
  const now = Date.now();
  return list.map((c) => `<li><button class="card-row" data-act="edit" data-id="${esc(c.id)}">
      <span class="cr-front">${esc(firstLine(c.front))}</span>
      <span class="cr-back">${esc(firstLine(c.back))}</span>
      <span class="cr-due">${esc(dueLabel(c, now))}</span>
    </button></li>`).join('');
}

const after = {
  deckRemoval() {
    view.sizes = new Map(db.decks.map(d => [d.id, 0]));
    view.studied = new Map();
    for (const c of db.cards) {
      view.sizes.set(c.deckId, view.sizes.get(c.deckId) + 1);
      if (c.state !== 'new') view.studied.set(c.deckId, (view.studied.get(c.deckId) || 0) + 1);
    }
    document.getElementById('search').addEventListener('input', showDeckChoices);
    document.getElementById('deckChoices').addEventListener('change', deckSelection);
    showDeckChoices();
  },
  remove() {
    for (const id of ['scope', 'latest', 'freshOnly']) document.getElementById(id)?.addEventListener('change', resetMatches);
    document.getElementById('search').addEventListener('input', resetMatches);
    document.getElementById('matches').addEventListener('change', e => {
      const c = view.matches[Number(e.target.value)];
      if (e.target.checked) view.picked.add(c);
      else view.picked.delete(c);
      updatePicked();
    });
    resetMatches();
  },
  home() {
    document.getElementById('transferFile')?.addEventListener('change', importData);
    if (updateReady) document.getElementById('newVersion').hidden = false;
    const p = progress(db.cards, Date.now());
    const boundary = new Date();
    boundary.setHours(boundary.getHours() < 4 ? 4 : 28, 0, 0, 0);
    refreshHome = setTimeout(render, Math.max(50, Math.min(p.waiting || Infinity, +boundary) - Date.now() + 30));
  },
  add() { restoreDraft(); },
  edit() { restoreDraft(); },
  list() {
    const s = document.getElementById('search');
    s.addEventListener('input', () => {
      view.q = s.value;
      document.getElementById('cardList').innerHTML = cardRows(view.deckId, view.q);
    });
  },
  settings() {
    document.getElementById('folderFile').addEventListener('change', importData);
    document.getElementById('knowledgeFile').addEventListener('change', importData);
    document.getElementById('batchFile').addEventListener('change', importData);
    if (!('webkitdirectory' in document.getElementById('folderFile'))) document.querySelector('[data-act="chooseFolder"]')?.remove();
    document.getElementById('importFile').addEventListener('change', importData);
    const p = document.getElementById('persist');
    navigator.storage?.persisted?.().then((ok) => {
      p.textContent = ok ? 'この端末では、データを消されにくい設定になっています。' : '';
    }).catch(() => {});
  },
  study() {
    if (study.end && document.getElementById('clock')) study.tick = setTimeout(tickClock, 0);
    if (!study.peek && !study.card && study.waitUntil) {
      const ms = Math.max(1, study.waitUntil - Date.now());
      study.timer = setTimeout(() => { if (view.name === 'study') pickNext(); }, Math.min(ms, 60 * MIN));
    }
  },
};

// ---------- 学ぶ ----------
function startStudy(deckId, minutes = 0) {
  study = { deckId, minutes, end: minutes ? Date.now() + minutes * MIN : 0, answered: 0, card: null, shown: false, peek: null, undo: null, timer: null };
  view = { name: 'study' };
  pickNext();
  window.scrollTo(0, 0);
}

function drawCard(motion, scroll = 0) {
  render();
  window.scrollTo(0, scroll);
  const box = $app.querySelector('.card-box');
  if (!box) return;
  if (motion === 'reveal') {
    const line = box.querySelector('.divider');
    const limit = $app.querySelector('.answer-bar').getBoundingClientRect().top;
    if (line && line.getBoundingClientRect().bottom + 72 > limit) {
      window.scrollBy(0, line.getBoundingClientRect().top - $app.querySelector('.bar').offsetHeight - 24);
    }
  }
  if (motion) box.classList.add(motion);
}

function flipCard(shown) {
  if (blocked || view.name !== 'study' || !(study.peek || study.card)) return;
  const page = study.peek || study;
  if (shown === page.shown) return;
  page.shown = shown;
  drawCard(shown ? 'reveal' : 'conceal', shown ? window.scrollY : 0);
}

function previous() {
  if (blocked || view.name !== 'study' || study.peek || !study.undo) return;
  clearTimeout(study.timer);
  study.peek = { shown: false, scroll: window.scrollY };
  drawCard('from-left');
}

function current() {
  if (blocked || view.name !== 'study' || !study.peek) return;
  const { scroll } = study.peek;
  study.peek = null;
  if (!study.card) pickNext();
  else drawCard('from-right', scroll);
}

function pickNext() {
  if (study.peek) return;
  if (study.timer) clearTimeout(study.timer);
  const now = Date.now();
  const r = study.end && now >= study.end ? { card: null }
    : study.deckId === null ? acrossDecks(now, study.undo?.card.deckId, Boolean(study.end))
    : nextCard(study.deckId, now);
  study.card = r.card;
  study.waitUntil = r.waitUntil;
  study.shown = false;
  drawCard('from-right');
}

async function rate(g) {
  const c = study.card;
  if (blocked || view.name !== 'study' || study.peek || !c || !study.shown) return;
  const now = Date.now();
  const res = previewAll(c, now, db.settings.retention)[g];
  const last = { card: { ...c }, pace: db.pace, today: JSON.parse(JSON.stringify(todayInfo(now))) };
  const wasNew = c.state === 'new';
  const i = db.cards.findIndex((x) => x.id === c.id);
  db.cards[i] = { ...c, ...res,
    attempts: (c.attempts || 0) + 1, hits: (c.hits || 0) + (g > 1 ? 1 : 0),
    recent: ((c.recent || '') + g).slice(-5) };
  recordPace(c.id, now);
  if (wasNew) {
    const t = todayInfo(now);
    t.newByDeck[c.deckId] = (t.newByDeck[c.deckId] || 0) + 1;
  }
  if (!(inStore() ? await saveLarge() : save())) {
    db.cards[i] = c;
    db.pace = last.pace;
    db.today = last.today;
    return;
  }
  study.answered++;
  study.undo = last;
  pickNext();
}

async function undo() {
  if (blocked || view.name !== 'study' || study.peek || !study?.undo) return;
  const { card, today } = study.undo;
  const i = db.cards.findIndex((x) => x.id === card.id);
  if (i < 0) return;
  const graded = db.cards[i];
  const countsBefore = db.today;
  const paceBefore = db.pace;
  db.pace = study.undo.pace;
  db.cards[i] = card;
  db.today = today;
  if (!(inStore() ? await saveLarge() : save())) {
    db.cards[i] = graded;
    db.today = countsBefore;
    db.pace = paceBefore;
    return;
  }
  study.answered--;
  study.undo = null;
  clearTimeout(study.timer);
  study.waitUntil = null;
  study.card = db.cards[i];
  study.shown = false;
  drawCard('from-left');
}

// ---------- 操作 ----------
function splitLine(line, sep) {
  if (sep === 'tab') {
    const i = line.indexOf('\t');
    return i < 0 ? null : [line.slice(0, i), line.slice(i + 1).split('\t')[0]];
  }
  const ch = sep === 'comma' ? ',' : '/';
  const i = line.indexOf(ch);
  return i < 0 ? null : [line.slice(0, i), line.slice(i + 1)];
}

function cleanField(s) {
  let t = s.trim();
  if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) t = t.slice(1, -1).replace(/""/g, '"');
  t = t.replace(/<br\s*\/?>/gi, '\n').replace(/<\/(div|p)>/gi, '\n').replace(/<[^>]+>/g, '');
  t = t.replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
  return t.replace(/\n{3,}/g, '\n\n').trim();
}

export function parseBulk(text, sep) {
  const cards = [];
  let skipped = 0;
  for (const raw of text.split(/\r?\n/)) {
    if (!raw.trim() || raw.startsWith('#')) continue;
    const parts = splitLine(raw, sep);
    if (!parts) { skipped++; continue; }
    const front = cleanField(parts[0]);
    const back = cleanField(parts[1]);
    if (!front) { skipped++; continue; }
    cards.push([front, back]);
  }
  return { cards, skipped };
}

function exportData() {
  const now = Date.now();
  const d = new Date(now);
  const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  // 旧版が補足だけ捨てて引き継ぎ完了と表示するのを防ぐ。通常の控えは従来形式。
  const withNotes = db.cards.some(c => c.knowledge);
  const name = `kioku-card-${stamp}${withNotes ? '-v1.6以降' : ''}.json`;
  const { trash, trashProblem, lastAdded, ...active } = db;
  const json = JSON.stringify({ ...active, app: withNotes ? 'kioku-card-notes' : 'kioku-card', exportedAt: now });
  const file = new File([json], name, { type: 'application/json' });
  const exported = db;
  const done = async () => {
    if (db !== exported || busy || !writable || blocked) return;
    db.lastBackup = now;
    if (inStore() ? await saveLarge() : save()) render();
  };
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    navigator.share({ files: [file], title: name }).then(done).catch((e) => {
      if (e && e.name !== 'AbortError') downloadFile(file, done);
    });
  } else {
    downloadFile(file, done);
  }
}

function downloadFile(file, done) {
  const url = URL.createObjectURL(file);
  const a = document.createElement('a');
  a.href = url;
  a.download = file.name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  done();
}

async function readPack(file, strict) {
  let data;
  try { data = JSON.parse(await file.text()); }
  catch { throw new Error(file.name + ' をJSONとして読み取れません。'); }
  if (!['kioku-card', 'kioku-card-notes'].includes(data?.app) || !Array.isArray(data.cards) || !Array.isArray(data.decks))
    throw new Error(strict ? file.name + ' はきおくカードの教材ではありません。' : 'きおくカードの控えではないようです。');
  const pack = normalize(data);
  if ((!pack.decks.length && (data.decks.length || data.cards.length)) ||
      (strict && (pack.dropped || !pack.decks.length || !pack.cards.length)))
    throw new Error(file.name + ' に空または読み取れない教材があります。');
  return pack;
}

async function readBatch(files, status) {
  const decks = new Map(), cards = new Map();
  for (const [i, file] of files.entries()) {
    status.textContent = (i + 1) + ' / ' + files.length + ' 件を確認中…';
    const pack = await readPack(file, true);
    for (const deck of pack.decks) {
      if (decks.has(deck.id) && decks.get(deck.id).name !== deck.name)
        throw new Error(file.name + ' に同じIDで名前の異なるデッキがあります。');
      decks.set(deck.id, deck);
    }
    for (const card of pack.cards) {
      const old = cards.get(card.id);
      if (old && (old.deckId !== card.deckId || old.front !== card.front || old.back !== card.back))
        throw new Error(file.name + ' に同じIDで内容の異なるカードがあります。');
      if (old?.knowledge && card.knowledge && old.knowledge !== card.knowledge)
        throw new Error(file.name + ' に同じIDで周辺知識の異なるカードがあります。');
      if (!old) cards.set(card.id, card);
      else if (card.knowledge) old.knowledge = card.knowledge;
    }
  }
  return { decks: [...decks.values()], cards: [...cards.values()] };
}

// 旧教材の補足を増量するのは配布したファイルの内容と一致するときだけ。
async function isExpandedPack(file) {
  if (!globalThis.crypto?.subtle) return false;
  const bytes = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
  return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('') === 'c38d58e8de04d45b4c7d9e986a1d0237c7d51dd30a9985580c634095f591edbd';
}

async function importData(ev) {
  const input = ev.target;
  if (busy || storageFailed || !input.files?.length) return;
  const notesOnly = input.id === 'knowledgeFile';
  const batch = notesOnly || input.id === 'folderFile' || input.id === 'batchFile';
  const transfer = input.id === 'transferFile';
  const mode = batch ? 'merge' : transfer ? 'transfer' : document.getElementById('importMode').value;
  const revision = loadedRev;
  const sourceView = view;
  const status = batch && document.getElementById('batchStatus');
  try {
    const files = batch ? Array.from(input.files).filter(f =>
      /[.]json$/i.test(f.name) && !(f.webkitRelativePath || f.name).split('/').some(name => name.startsWith('.') || name === '__MACOSX')
    ).sort((a, b) => (a.webkitRelativePath || a.name).localeCompare(b.webkitRelativePath || b.name, 'ja', { numeric: true })) : [input.files[0]];
    if (!files.length) throw new Error('フォルダ内にJSONファイルが見つかりません。');
    if (batch && (files.length > 1000 || files.reduce((n, f) => n + f.size, 0) > 64 * 1024 * 1024))
      throw new Error('一度に選べるのは1,000ファイル、合計64MBまでです。');
    const expanded = notesOnly && files.length === 1 && await isExpandedPack(files[0]);
    const incoming = batch ? await readBatch(files, status) : await readPack(files[0], false);
    if (busy || blocked || !writable || loadedRev !== revision || readRev() !== revision || sourceView !== view) {
      throw new Error('画面が変わりました。読み込み直してください。');
    }
    const before = db;
    let next, summary = '', filled = 0;
    if (mode === 'replace' || transfer) {
      if (transfer && (db.trash || db.cards.length || db.decks.length || loadProblem || db.dropped)) {
        throw new Error('引き継ぎはデータが空のときだけ使えます。');
      }
      if (transfer && (!incoming.cards.length || incoming.dropped || new Set(incoming.cards.map(c => c.id)).size !== incoming.cards.length)) throw new Error('カードが空か、読めない項目があります。元の控えを確認してください。');
      const ask = transfer ? `控えの${incoming.decks.length}科目・${incoming.cards.length}枚と学習記録を、この画面に引き継ぎますか？`
        : `${db.trash ? '直前の一括削除も元に戻せなくなります。' : ''}今のデータ（${db.cards.length}枚）を、控えのデータ（${incoming.cards.length}枚）に置き換えます。よいですか？`;
      if (!confirm(ask)) return;
      next = incoming;
    } else {
      const decks = new Map(db.decks.map(d => [d.id, d]));
      for (const d of incoming.decks) if (!notesOnly && !decks.has(d.id)) decks.set(d.id, d);
      const cards = new Map(db.cards.map(c => [c.id, c]));
      for (const c of incoming.cards) {
        const old = cards.get(c.id);
        if (!old) {
          if (!notesOnly) cards.set(c.id, c);
        } else if (batch && c.knowledge && (!old.knowledge ||
            (expanded && c.knowledge.split('\n\n')[0] === old.knowledge && c.knowledge !== old.knowledge)) && old.deckId === c.deckId &&
                   old.front === c.front && old.back === c.back) {
          cards.set(c.id, { ...old, knowledge: c.knowledge });
          filled++;
        }
      }
      if (notesOnly && !filled) {
        alert('追加できる周辺知識は0枚です。教材の内容と、すでに記入済みかを確認してください。');
        return;
      }
      const added = cards.size - db.cards.length;
      if (batch && (added || filled || decks.size > db.decks.length)) {
        const message = (notesOnly ? '' : `${files.length}ファイル・${incoming.decks.length}科目を確認しました。新規カード${added.toLocaleString('ja-JP')}枚。
`) +
          (filled ? `登録済みの${filled.toLocaleString('ja-JP')}枚の周辺知識を${expanded ? '更新' : '追加'}します。
` : '') +
          '追加しますか？ 登録済みの問題・答えと学習履歴は変更しません。';
        if (!confirm(message)) return;
        status.textContent = '教材を保存しています…';
      }
      summary = filled ? `新規${added}枚、登録済みの${filled}枚に周辺知識を追加しました。` : `追加${added}枚、同じIDの${incoming.cards.length - added}枚は変更していません。`;
      next = { ...db, decks: [...decks.values()], cards: [...cards.values()] };
      if (added > 0) next.lastAdded = next.cards.slice(-added).map(c => c.id);
    }
    // 同じ教材をもう一度選んだだけなら、直前の退避データも保つ。
    if (mode === 'replace' || transfer || filled || next.decks.length !== db.decks.length || next.cards.length !== db.cards.length) {
      if (inStore() || next.cards.length > 5000 || JSON.stringify(next).length + JSON.stringify(before).length > 1800000) {
        if (!await saveLarge(next, true)) return;
      } else {
        if (before.cards.length || before.decks.length) localStorage.setItem(PREV_KEY, storageJSON(before));
        db = next;
        if (!save()) { db = before; return; }
      }
    }
    alert(`読み込みました。デッキ${db.decks.length}個・カード${db.cards.length}枚になりました。${summary}${incoming.dropped ? `（形の合わない${incoming.dropped}件は除きました）` : ''}`);
    go({ name: 'home' });
  } catch (e) {
    alert(`読み込めませんでした：${e.message}`);
  } finally {
    input.value = '';
    if (status) status.textContent = 'フォルダを選べない場合は、一括版JSONを選んでください。';
  }
}

const val = (id) => document.getElementById(id).value;

const actions = {
  openRemove() {
    go({ name: 'remove', from: view, deckId: view.deckId || '', q: view.q || '' });
  },
  moreMatches,
  pickAll() {
    const all = view.picked.size !== view.matches.length;
    view.picked = new Set(all ? view.matches : []);
    for (const box of document.querySelectorAll('#matches input')) box.checked = all;
    updatePicked();
  },
  removePicked,
  restoreRemoved,
  chooseFolder: () => document.getElementById('folderFile').click(),
  chooseKnowledge: () => document.getElementById('knowledgeFile').click(),
  chooseFiles: () => document.getElementById('batchFile').click(),
  chooseBackup: () => document.getElementById('transferFile')?.click(),
  checkUpdate: () => checkUpdate(true),
  reloadApp: () => location.reload(),
  home() {
    if (view.name === 'edit') return leaveEdit();
    go(view.from || { name: 'home' });
  },
  settings: () => go({ name: 'settings' }),
  study: (d) => startStudy(d.id),
  allReview: () => startStudy(null),
  quick: d => startStudy(null, Number(d.minutes)),
  stats: () => go({ name: 'stats' }),
  weak: () => go({ name: 'weak' }),
  drill(d) {
    const cards = db.cards.filter(c => isWeak(c) && (!d.id || d.id === c.deckId));
    go({ name: 'drill', cards, index: 0, shown: false, from: view });
  },
  flipDrill: () => { view.shown = !view.shown; drawCard(view.shown ? 'reveal' : 'conceal'); },
  nextDrill: () => go({ ...view, index: view.index + 1, shown: false }),
  againDrill: () => go({ ...view, index: 0, shown: false }),
  finishDrill: () => go({ name: 'home' }),
  add: (d) => go({ name: 'add', deckId: d.id, from: view }),
  list: (d) => go({ name: 'list', deckId: d.id, q: '' }),
  edit: (d) => go({ name: 'edit', cardId: d.id, from: view }),
  async newDeck() {
    const name = (prompt('新しいデッキの名前') || '').trim();
    if (!name) return;
    db.decks.push({ id: uid(), name, created: Date.now() });
    if (!(inStore() ? await saveLarge() : save())) return;
    render();
  },
  async renameDeck(d) {
    const deck = deckById(d.id);
    const name = (prompt('デッキの名前', deck.name) || '').trim();
    if (!name) return;
    deck.name = name;
    if (!(inStore() ? await saveLarge() : save())) return;
    render();
  },
  openDeckRemoval: () => go({ name: 'deckRemoval', from: view }),
  allDecks() {
    const all = deckSelection().length !== view.visible;
    for (const box of document.querySelectorAll('#deckChoices input')) box.checked = all;
    deckSelection();
  },
  removeDecks: () => removeDecks(deckSelection()),
  deleteDeck: d => removeDecks([deckById(d.id)]),
  show: () => flipCard(true),
  hide: () => flipCard(false),
  previous,
  current,
  rate: (d) => rate(Number(d.g)),
  undo,
  recheck: () => pickNext(),
  editCurrent() {
    if (study?.card && !study.peek) go({ name: 'edit', cardId: study.card.id, from: { name: 'study' } });
  },
  async addCard() {
    const front = val('front').trim();
    const back = val('back').trim();
    const deckId = val('deck');
    if (!front) { document.getElementById('status').textContent = '表（問題）を入れてください。'; return; }
    db.cards.push(makeCard(deckId, front, back, val('knowledge').trim()));
    if (!(inStore() ? await saveLarge() : save())) return;
    view = { name: 'add', deckId, from: view.from, status: `追加しました（このデッキは${cardsOf(deckId).length}枚）` };
    render();
    document.getElementById('front').focus();
  },
  async addBulk() {
    const deckId = val('deck');
    const { cards, skipped } = parseBulk(val('bulk'), val('sep'));
    if (!cards.length) { alert('追加できる行がありませんでした。区切り文字を確かめてください。'); return; }
    const base = Date.now();
    cards.forEach(([f, b], i) => { const c = makeCard(deckId, f, b); c.created = base + i; db.cards.push(c); });
    db.lastAdded = db.cards.slice(-cards.length).map(c => c.id);
    if (!(inStore() ? await saveLarge() : save())) return;
    view = { name: 'add', deckId, from: view.from, status: `${cards.length}枚追加しました${skipped ? `（読めなかった行${skipped}行）` : ''}` };
    render();
  },
  async saveCard() {
    const c = db.cards.find((x) => x.id === view.cardId);
    const front = val('front').trim();
    if (!front) { alert('表（問題）を入れてください。'); return; }
    c.front = front;
    c.back = val('back').trim();
    const knowledge = val('knowledge').trim();
    if (knowledge) c.knowledge = knowledge; else delete c.knowledge;
    c.deckId = val('deck');
    if (!(inStore() ? await saveLarge() : save())) return;
    leaveEdit(true);
  },
  async resetCard() {
    const c = db.cards.find((x) => x.id === view.cardId);
    if (!confirm('覚えた記録を消して、新しいカードに戻します。よいですか？')) return;
    const i = db.cards.indexOf(c);
    db.cards[i] = makeCard(c.deckId, c.front, c.back, c.knowledge);
    db.cards[i].id = c.id;
    if (!(inStore() ? await saveLarge() : save())) return;
    leaveEdit(true);
  },
  async deleteCard() {
    if (!confirm('このカードを消します。元に戻せません。よいですか？')) return;
    db.cards = db.cards.filter((x) => x.id !== view.cardId);
    if (!(inStore() ? await saveLarge() : save())) return;
    leaveEdit(true);
  },
  async saveSettings() {
    const goal = Number(val('goal'));
    if (!Number.isInteger(goal) || goal < 1 || goal > 9999) { alert('目安は1〜9999枚で入力してください。'); return; }
    db.settings.goal = goal;
    const n = Math.round(Number(val('newPerDay')));
    db.settings.newPerDay = Number.isFinite(n) ? Math.min(999, Math.max(0, n)) : 20;
    db.settings.mix = val('order') === 'mix';
    db.settings.retention = Number(val('retention')) || DEFAULT_RETENTION;
    if (!(inStore() ? await saveLarge() : save())) return;
    go({ name: 'home' });
  },
  exportData,
  async takeOver() {
    if (await holdLock(true)) {
      try { await restoreLibrary(); view = { name: 'home' }; render(); }
      catch { storageError(); }
    }
  },
};

function leaveEdit(changed = false) {
  const from = view.from || { name: 'home' };
  if (from.name === 'study' && study) {
    const c = study.card && db.cards.find((x) => x.id === study.card.id);
    if (changed && study.undo?.card.id === view.cardId) study.undo = null;
    view = { name: 'study' };
    if (c && (study.deckId === null || c.deckId === study.deckId) && !(changed && c.state === 'new' && study.deckId === null)) { study.card = c; render(); } else pickNext();
    return;
  }
  go(from);
}

$app.addEventListener('click', (e) => {
  if (busy) return;
  const el = e.target.closest('[data-act]');
  if (!el || el.disabled || !el.dataset.act) return;
  const fn = actions[el.dataset.act];
  if (fn) { e.preventDefault(); fn(el.dataset); }
});

// 横に引いた時だけカードを動かす。縦スクロール・拡大はブラウザーに任せる。
let drag = null;
const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)');
function endDrag(commit) {
  const { box, dx, direction, id } = drag;
  drag = null;
  if (box.hasPointerCapture(id)) box.releasePointerCapture(id);
  box.style.transform = '';
  if (dx == null || !box.isConnected) return;
  // スワイプ後に届くクリックで、意図せず裏返さない。
  const swallow = (e) => e.stopPropagation();
  box.addEventListener('click', swallow, { once: true });
  setTimeout(() => box.removeEventListener('click', swallow), 300);
  if (commit && dx * direction.sign >= Math.min(76, box.offsetWidth * 0.2)) {
    direction.move();
  } else if (!reduceMotion.matches) {
    box.animate([{ transform: `translateX(${dx * 0.48}px)` }, { transform: 'none' }], { duration: 160, easing: 'ease-out' });
  }
}

$app.addEventListener('pointerdown', (e) => {
  if (busy || storageFailed) return;
  if (drag) endDrag(false);
  const box = e.target.closest('.card-box');
  if (view.name !== 'study' || !box || !e.isPrimary || e.button !== 0 || e.pointerType === 'mouse' || !study.undo) return;
  const direction = { sign: study.peek ? -1 : 1, move: study.peek ? current : previous };
  drag = { id: e.pointerId, box, x: e.clientX, y: e.clientY, dx: null, direction };
});
$app.addEventListener('pointermove', (e) => {
  if (!drag || drag.id !== e.pointerId) return;
  const { box, x, y } = drag;
  const dx = e.clientX - x;
  const dy = e.clientY - y;
  if (drag.dx == null) {
    if (Math.max(Math.abs(dx), Math.abs(dy)) < 10) return;
    if (Math.abs(dx) < 1.4 * Math.abs(dy)) { endDrag(false); return; }
    box.setPointerCapture(e.pointerId);
    box.classList.remove('reveal', 'conceal', 'from-left', 'from-right');
  }
  drag.dx = dx;
  if (!reduceMotion.matches) box.style.transform = `translateX(${dx * 0.48}px)`;
});
for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
  $app.addEventListener(type, (e) => {
    if (drag?.id === e.pointerId && (type !== 'lostpointercapture' || e.target === drag.box)) {
      endDrag(type === 'pointerup');
    }
  });
}

document.addEventListener('keydown', (e) => {
  if (busy || storageFailed) return;
  if (blocked || e.altKey || e.metaKey || e.ctrlKey || e.isComposing) return;
  if (view.name === 'drill' && view.cards[view.index] && e.target.tagName !== 'BUTTON' && [' ', 'Enter'].includes(e.key)) {
    e.preventDefault();
    if (!e.repeat) view.shown ? actions.nextDrill() : actions.flipDrill();
    return;
  }
  if (view.name !== 'study') return;
  if (/^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) return;
  if (e.repeat && [' ', 'Enter', 'ArrowLeft', 'ArrowRight', 'Escape', '1','2','3','4'].includes(e.key)) {
    e.preventDefault();
    return;
  }
  if (e.key === 'ArrowLeft') { e.preventDefault(); previous(); return; }
  if (e.key === 'ArrowRight') { e.preventDefault(); current(); return; }
  if (!study.peek && !study.card) return;
  const page = study.peek || study;
  if (e.key === 'Escape') {
    if (page.shown) actions.hide();
    else if (study.peek) current();
    return;
  }
  if (!study.peek && study.shown && /^[1-4]$/.test(e.key)) { e.preventDefault(); rate(Number(e.key)); }
  if ((e.key === ' ' || e.key === 'Enter') && e.target.tagName !== 'BUTTON') {
    e.preventDefault();
    if (study.peek || !page.shown) flipCard(!page.shown);
    else rate(3);
  }
});

// 日付が変わった後や、ほかのアプリから戻った時に数え直す
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  if (view.name === 'stats' || (view.name === 'home' && db.decks.length)) render();
  if ('serviceWorker' in navigator) checkUpdate();
  if (view.name === 'study' && study?.card && study.end) { clearTimeout(study.tick); tickClock(); }
  if (view.name === 'study' && !study?.card) pickNext();
});

// 開いたまま古くなった画面でも、採点や入力を中断せずに更新を案内する。
let updateReady = false;
let lastCheck = 0;
async function checkUpdate(manual = false) {
  if (!manual && (navigator.onLine === false || Date.now() - lastCheck < 15 * MIN)) return;
  lastCheck = Date.now();
  const status = manual && document.getElementById('updateStatus');
  if (status) status.textContent = '確認中…';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch('./index.html?check-version=' + Date.now(), { cache: 'no-store', signal: controller.signal });
    const version = res.ok && (await res.text()).match(/app[.]js[?]v=([0-9.]+)/)?.[1];
    if (!version) throw new Error();
    updateReady = version !== APP_VERSION;
    const notice = document.getElementById('newVersion');
    if (notice) notice.hidden = !updateReady;
    if (status) status.innerHTML = updateReady
      ? '新しい版があります。設定は保存してから更新してください。<button class="wide" data-act="reloadApp">新しい版を開く</button>'
      : '最新版です。';
    if (updateReady) navigator.serviceWorker?.getRegistration().then(r => r?.update()).catch(() => {});
  } catch {
    if (status) status.textContent = '更新を確認できません。通信できる場所で再度お試しください。';
  } finally { clearTimeout(timer); }
}

if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
  navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' }).catch((e) => console.warn(e));
}
navigator.storage?.persist?.().catch(() => {});

// 鍵の返事が来ないブラウザーでも開けるように、1.5秒で版番号の照合だけの守りに切り替える
const lockAnswer = navigator.locks
  ? Promise.race([holdLock(false), new Promise((r) => setTimeout(() => r('timeout'), 1500))])
  : Promise.resolve(true);
lockAnswer.then(async (ok) => {
  if (ok === 'timeout') writable = true;
  else if (!ok) blocked = true;
  if (!blocked) {
    try { await restoreLibrary(); } catch { storageError(); return; }
  }
  render();
});

// テスト用（画面の動きを外から確かめる）
window.__kioku = { get db() { return db; }, get blocked() { return blocked; }, actions, nextCard, counts, parseBulk };
