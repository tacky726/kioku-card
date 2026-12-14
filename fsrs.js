// 次に出す日を決める計算（FSRS-5 の公開されている式と既定の重み）
// 式の出典：open-spaced-repetition「The Algorithm」（FSRS-5）

export const MIN = 60 * 1000;
export const DAY = 24 * 60 * MIN;

const W = [
  0.40255, 1.18385, 3.173, 15.69105, 7.1949, 0.5345, 1.4604, 0.0046,
  1.54575, 0.1192, 1.01925, 1.9395, 0.11, 0.29605, 2.2698, 0.2315,
  2.9898, 0.51655, 0.6621,
];
const DECAY = -0.5;
const FACTOR = 19 / 81;
const MAX_IVL = 36500;
export const LEARN_STEPS = [1, 10]; // 分
export const RELEARN_STEPS = [10]; // 分
const DAY_START_HOUR = 4; // 1日の区切りは午前4時

const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

// 午前4時で区切った「何日目か」（端末の時刻帯で数える）
export function dayIndex(ms) {
  const local = ms - new Date(ms).getTimezoneOffset() * MIN;
  return Math.floor((local - DAY_START_HOUR * 60 * MIN) / DAY);
}

export function retrievability(elapsedDays, s) {
  return Math.pow(1 + (FACTOR * elapsedDays) / s, DECAY);
}

export function intervalDays(s, retention) {
  const ivl = (s / FACTOR) * (Math.pow(retention, 1 / DECAY) - 1);
  return clamp(Math.round(ivl), 1, MAX_IVL);
}

const initS = (g) => Math.max(W[g - 1], 0.1);
const initD = (g) => W[4] - Math.exp(W[5] * (g - 1)) + 1;

function nextD(d, g) {
  const delta = -W[6] * (g - 3);
  const linear = d + (delta * (10 - d)) / 9;
  return clamp(W[7] * initD(4) + (1 - W[7]) * linear, 1, 10);
}

function recallS(d, s, r, g) {
  const hard = g === 2 ? W[15] : 1;
  const easy = g === 4 ? W[16] : 1;
  return s * (1 + Math.exp(W[8]) * (11 - d) * Math.pow(s, -W[9]) * (Math.exp((1 - r) * W[10]) - 1) * hard * easy);
}

function forgetS(d, s, r) {
  const f = W[11] * Math.pow(d, -W[12]) * (Math.pow(s + 1, W[13]) - 1) * Math.exp((1 - r) * W[14]);
  return Math.min(f, s);
}

// 同じ日のうちに答え直した時
const shortS = (s, g) => Math.max(0.01, s * Math.exp(W[17] * (g - 3 + W[18])));

function stepDelay(steps, step, g) {
  if (g === 1) return steps[0];
  if (g === 2) {
    if (step === 0) return steps.length > 1 ? (steps[0] + steps[1]) / 2 : steps[0] * 1.5;
    return steps[Math.min(step, steps.length - 1)];
  }
  return steps[step];
}

function learnResult(base, now, s, d, step, minutes, state) {
  return { ...base, state, s, d, step, due: now + Math.round(minutes) * MIN };
}

function reviewResult(base, now, s, d, ivl) {
  return { ...base, state: 'review', s, d, step: 0, due: now + ivl * DAY, ivl };
}

// 4つの答え（1 もう一度・2 難しい・3 正解・4 簡単）それぞれの結果を返す。カードは変えない
export function previewAll(card, now, retention = 0.93) {
  const base = { reps: (card.reps || 0) + 1, lapses: card.lapses || 0, last: now };
  const out = {};

  if (card.state === 'new' || card.s == null) {
    const steps = LEARN_STEPS;
    for (const g of [1, 2, 3]) {
      const s = initS(g);
      const d = clamp(initD(g), 1, 10);
      if (g === 3 && steps.length < 2) out[g] = reviewResult(base, now, s, d, intervalDays(s, retention));
      else out[g] = learnResult(base, now, s, d, g === 3 ? 1 : 0, g === 3 ? steps[1] : stepDelay(steps, 0, g), 'learning');
    }
    const s4 = initS(4);
    let e = intervalDays(s4, retention);
    if (out[3].state === 'review') e = Math.max(e, out[3].ivl + 1);
    out[4] = reviewResult(base, now, s4, clamp(initD(4), 1, 10), e);
    return out;
  }

  const { s, d } = card;

  if (card.state === 'learning' || card.state === 'relearning') {
    const steps = card.state === 'learning' ? LEARN_STEPS : RELEARN_STEPS;
    const step = Math.min(card.step || 0, steps.length - 1);
    for (const g of [1, 2]) {
      out[g] = learnResult(base, now, shortS(s, g), nextD(d, g), g === 1 ? 0 : step, stepDelay(steps, step, g), card.state);
    }
    const s3 = shortS(s, 3);
    const next = step + 1;
    if (next < steps.length) out[3] = learnResult(base, now, s3, nextD(d, 3), next, steps[next], card.state);
    else out[3] = reviewResult(base, now, s3, nextD(d, 3), intervalDays(s3, retention));
    const s4 = shortS(s, 4);
    let e = intervalDays(s4, retention);
    if (out[3].state === 'review') e = Math.min(Math.max(e, out[3].ivl + 1), MAX_IVL);
    out[4] = reviewResult(base, now, s4, nextD(d, 4), e);
    return out;
  }

  // 復習のカード
  const elapsed = Math.max(0, dayIndex(now) - dayIndex(card.last ?? now));
  let ns;
  if (elapsed === 0) {
    ns = { 1: Math.min(s, shortS(s, 1)), 2: shortS(s, 2), 3: shortS(s, 3), 4: shortS(s, 4) };
  } else {
    const r = retrievability(elapsed, s);
    ns = { 1: forgetS(d, s, r), 2: recallS(d, s, r, 2), 3: recallS(d, s, r, 3), 4: recallS(d, s, r, 4) };
  }
  const lapseBase = { ...base, lapses: base.lapses + 1 };
  out[1] = RELEARN_STEPS.length
    ? learnResult(lapseBase, now, ns[1], nextD(d, 1), 0, RELEARN_STEPS[0], 'relearning')
    : reviewResult(lapseBase, now, ns[1], nextD(d, 1), intervalDays(ns[1], retention));
  let h = intervalDays(ns[2], retention);
  let g3 = intervalDays(ns[3], retention);
  let e = intervalDays(ns[4], retention);
  h = Math.min(h, g3);
  g3 = Math.max(g3, h + 1);
  e = Math.max(e, g3 + 1);
  [h, g3, e] = [h, g3, e].map((x) => Math.min(x, MAX_IVL));
  out[2] = reviewResult(base, now, ns[2], nextD(d, 2), h);
  out[3] = reviewResult(base, now, ns[3], nextD(d, 3), g3);
  out[4] = reviewResult(base, now, ns[4], nextD(d, 4), e);
  return out;
}

// 画面に出す「次はいつ」の短い言い方
export function formatDelay(ms) {
  const m = Math.round(ms / MIN);
  if (m < 60) return `${Math.max(1, m)}分`;
  const h = ms / (60 * MIN);
  if (h < 24) return `${Math.round(h)}時間`;
  const days = Math.round(ms / DAY);
  if (days < 31) return `${days}日`;
  if (days < 365) return `${(days / 30).toFixed(1)}か月`;
  return `${(days / 365).toFixed(1)}年`;
}
