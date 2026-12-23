'use strict';

/* =========================================================
   Mon Traducteur – مترجمي الفوري
   صوت بس: عربي ⇄ فرنسي. بتدوس، بتتكلم، أول ما تسكت بيترجم وينطق.
   ========================================================= */

const LANGS = {
  ar: { code: 'ar-EG', tts: 'ar', label: 'عربي', other: 'fr' },
  fr: { code: 'fr-FR', tts: 'fr', label: 'فرنسي', other: 'ar' }
};

const STORE = { settings: 'mt.settings.v1', history: 'mt.history.v1' };
const DEFAULTS = { autoSpeak: true, editBeforeSpeak: false, slow: false, bigText: false, glossary: true, pro: true, commitMs: 1200, frVoice: '', arVoice: '' };

/* How long a silence ends a sentence. He can tune it in settings. */
const DEFAULT_COMMIT_MS = 1200;

const SR = window.SpeechRecognition || window.webkitSpeechRecognition;

/* The build, and the shell cache it belongs to. The page reloads itself the
   moment the shell cache changes, so an open tab can never keep running an old
   copy after a new build is published. */
const BUILD = 'v29';
const SW_BUILD = 'mon-traducteur-v29';

/* Language-model proxy. It holds the API key on the server; nothing secret ships
   in this page. Left empty until the worker is deployed: while it is empty the
   app uses the old machine translator. */
const LLM_PROXY = 'https://script.google.com/macros/s/AKfycbwhAVrpC5hGrrKgtbGhG7oSsQjY8jIibtGP6VZTBenHXDrKT4lQQKIE8FOrpdyVI0Lz3w/exec';

const state = {
  view: 'translate',
  turnSeq: 0,
  settings: { ...DEFAULTS },
  sessions: [],
  current: null,
  listening: false,
  rec: null,
  recTimer: null,
  recToken: 0,
  currentLang: null,
  repairMode: false,
  conv: { active: false, paused: false, lastLang: 'fr', showText: false },
  last: null,
  lastProvider: '',
  lastTiming: null,
  providerSkip: {},
  voices: { fr: [], ar: [] },
  perf: { modelMs: 0, ttsMs: 0, totalMs: 0 },
  autoOn: false,
  audioPathOff: false,
  autoLang: 'ar',
  autoWrongGuess: false,
  lockedVoice: {},
  voiceIsMale: {},
  lastVoice: ''
};

/* ---------------- helpers ---------------- */
const $ = (id) => document.getElementById(id);

function safeGet(key, fallback) {
  try { const raw = localStorage.getItem(key); return raw ? JSON.parse(raw) : fallback; }
  catch { return fallback; }
}
function safeSet(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); return true; }
  catch { return false; }
}

let toastTimer = null;
function toast(message) {
  const box = $('toast');
  box.textContent = message;
  box.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { box.hidden = true; }, 2000);
}

function fmtTime(ts) {
  try {
    return new Date(ts).toLocaleString('ar-EG', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
  } catch { return new Date(ts).toLocaleString(); }
}

function scriptOf(text) {
  const arabic = (text.match(/[\u0600-\u06FF\u0750-\u077F]/g) || []).length;
  const latin = (text.match(/[A-Za-zÀ-ÖØ-öø-ÿ]/g) || []).length;
  if (arabic === 0 && latin === 0) return null;
  return arabic >= latin ? 'ar' : 'fr';
}

async function copyText(text) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      toast('اتنسخ');
      return;
    }
  } catch { /* fall through */ }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    document.execCommand('copy');
    document.body.removeChild(area);
    toast('اتنسخ');
  } catch { toast('مقدرتش أنسخ، حدد النص بإيدك'); }
}

/* ---------------- settings ---------------- */
function loadSettings() {
  state.settings = { ...DEFAULTS, ...safeGet(STORE.settings, {}) };
  /* The first build shipped a 0.48 s window, which cut him off mid-sentence. */
  if (Number(state.settings.commitMs) === 480) state.settings.commitMs = DEFAULT_COMMIT_MS;
  applySettings();
}
function saveSettings() {
  safeSet(STORE.settings, state.settings);
  applySettings();
}
function applySettings() {
  document.body.classList.toggle('big-text', !!state.settings.bigText);
  const commit = $('setCommit');
  if (commit) commit.value = String(state.settings.commitMs || DEFAULT_COMMIT_MS);
  const map = { setAutoSpeak: 'autoSpeak', setEditBefore: 'editBeforeSpeak', setSlow: 'slow', setBig: 'bigText', setGlossary: 'glossary', setPro: 'pro' };
  Object.entries(map).forEach(([id, key]) => { const el = $(id); if (el) el.checked = !!state.settings[key]; });
}

/* ---------------- history ---------------- */
function loadHistory() {
  state.sessions = safeGet(STORE.history, []);
  if (!Array.isArray(state.sessions)) state.sessions = [];
  renderHistory();
}
function persistHistory() {
  state.sessions = state.sessions.slice(0, 40);
  safeSet(STORE.history, state.sessions);
}
function addTurn(turn) {
  if (!state.current) {
    state.current = { id: 's' + Date.now(), at: Date.now(), mode: turn.mode || 'single', turns: [] };
    state.sessions.unshift(state.current);
  }
  state.current.turns.push(turn);
  persistHistory();
  renderHistory();
}
function renderHistory() {
  const list = $('historyList');
  if (!list) return;
  list.innerHTML = '';
  const sessions = state.sessions.filter((s) => s && Array.isArray(s.turns) && s.turns.length);
  if (!sessions.length) {
    const p = document.createElement('p');
    p.className = 'empty';
    p.textContent = 'مفيش كلام محفوظ لسه.';
    list.appendChild(p);
    return;
  }
  sessions.forEach((session) => {
    const details = document.createElement('details');
    details.className = 'session';

    const summary = document.createElement('summary');
    const title = document.createElement('span');
    title.className = 'session-title';
    title.textContent = session.mode === 'conversation' ? 'محادثة' : 'كلام';
    const meta = document.createElement('span');
    meta.className = 'session-meta';
    meta.textContent = fmtTime(session.at) + ' · ' + session.turns.length + ' جملة';
    summary.appendChild(title);
    summary.appendChild(meta);
    details.appendChild(summary);

    const body = document.createElement('div');
    body.className = 'session-body';

    session.turns.forEach((turn) => {
      const row = document.createElement('div');
      row.className = 'turn' + (turn.from === 'fr' ? ' fr' : '');

      const src = document.createElement('p');
      src.className = 'turn-src';
      src.dir = 'auto';
      src.textContent = turn.src;

      const dst = document.createElement('p');
      dst.className = 'turn-dst';
      dst.dir = 'auto';
      dst.textContent = turn.dst;
      if (turn.fallback) {
        const mark = document.createElement('span');
        mark.className = 'chip';
        mark.textContent = 'احتياطي';
        dst.appendChild(document.createTextNode(' '));
        dst.appendChild(mark);
      }

      const tools = document.createElement('div');
      tools.className = 'turn-tools';

      const replay = document.createElement('button');
      replay.className = 'mini';
      replay.type = 'button';
      replay.textContent = 'سمّعني';
      replay.addEventListener('click', () => speak(turn.dst, turn.to, {}));

      const slow = document.createElement('button');
      slow.className = 'mini';
      slow.type = 'button';
      slow.textContent = 'بالراحة';
      slow.addEventListener('click', () => speak(turn.dst, turn.to, { slow: true }));

      const copy = document.createElement('button');
      copy.className = 'mini';
      copy.type = 'button';
      copy.textContent = 'انسخ';
      copy.addEventListener('click', () => copyText(turn.dst));

      tools.append(replay, slow, copy);
      row.append(src, dst, tools);
      body.appendChild(row);
    });

    const remove = document.createElement('button');
    remove.className = 'link-btn danger';
    remove.type = 'button';
    remove.textContent = 'امسح المحادثة';
    remove.addEventListener('click', () => {
      state.sessions = state.sessions.filter((s) => s.id !== session.id);
      if (state.current && state.current.id === session.id) state.current = null;
      persistHistory();
      renderHistory();
      toast('اتمسحت');
    });
    body.appendChild(remove);

    details.appendChild(body);
    list.appendChild(details);
  });
}

/* ---------------- speech output ---------------- */
function refreshVoices() {
  if (!('speechSynthesis' in window)) return;
  const all = window.speechSynthesis.getVoices() || [];
  state.voices.fr = all.filter((v) => (v.lang || '').toLowerCase().startsWith('fr'));
  state.voices.ar = all.filter((v) => (v.lang || '').toLowerCase().startsWith('ar'));
  const note = $('voiceNote');
  if (note) {
    note.hidden = false;
    note.textContent = state.voiceFallback
      ? 'الصوت دلوقتي صوت الموبايل لأن صوت الموديل مش متاح. هيرجع لوحده بكرة.'
      : 'صوت واحد رجالي للعربي والفرنسي، وما بيتغيرش.';
  }
  renderDiagnostics();
}
function fillVoiceSelect(select, voices, selected, fallbackLabel) {
  if (!select) return;
  select.innerHTML = '';
  const none = document.createElement('option');
  none.value = '';
  none.textContent = fallbackLabel;
  select.appendChild(none);
  voices.forEach((v) => {
    const option = document.createElement('option');
    option.value = v.voiceURI;
    option.textContent = v.name + ' · ' + v.lang;
    select.appendChild(option);
  });
  select.value = selected && voices.some((v) => v.voiceURI === selected) ? selected : '';
}
function egyptianVoice(voices) {
  return voices.find((v) => /^ar[-_]?eg/i.test(v.lang || ''))
    || voices.find((v) => /egypt|مصر|masri/i.test(v.name || ''))
    || null;
}

const MALE_VOICE_HINTS = {
  fr: [/\bpaul\b/i, /thomas/i, /daniel/i, /henri/i, /guillaume/i, /\bmale\b/i, /\bhomme\b/i, /masculin/i, /\bman\b/i],
  ar: [/maged/i, /naayf/i, /shakir/i, /tarik/i, /hamza/i, /\bmale\b/i, /\bhomme\b/i, /رجال|رجل/i]
};
/* One voice per language, chosen once and then never changed. A man's voice when
   the phone has one; the same voice for every sentence from then on. */
function pickVoice(langKey) {
  const voices = langKey === 'fr' ? state.voices.fr : state.voices.ar;
  if (!voices.length) return null;
  const preferred = langKey === 'fr' ? state.settings.frVoice : state.settings.arVoice;
  if (preferred) {
    const exact = voices.find((v) => v.voiceURI === preferred);
    if (exact) {
      state.lockedVoice[langKey] = exact.voiceURI;
      state.voiceIsMale[langKey] = MALE_VOICE_HINTS[langKey].some((h) => h.test(exact.name || ''));
      return exact;
    }
  }
  const locked = state.lockedVoice[langKey] && voices.find((v) => v.voiceURI === state.lockedVoice[langKey]);
  if (locked) {
    state.voiceIsMale[langKey] = MALE_VOICE_HINTS[langKey].some((h) => h.test(locked.name || ''));
    return locked;
  }
  const hints = MALE_VOICE_HINTS[langKey] || [];
  let chosen = null;
  for (const hint of hints) {
    chosen = voices.find((v) => hint.test(v.name || ''));
    if (chosen) break;
  }
  if (!chosen) chosen = egyptianVoice(voices) || voices[0];
  state.lockedVoice[langKey] = chosen.voiceURI;
  state.voiceIsMale[langKey] = hints.some((h) => h.test(chosen.name || ''));
  return chosen;
}

/* One voice for both directions: the model voice (Charon), the same man in
   Arabic and in French, on every turn. A phone voice is used only when the model
   voice cannot be had at all, so the app is never silent - and the card says so. */
const TTS_SPENT_KEY = 'mt.tts.spent.v1';
function utcDay() { return new Date().toISOString().slice(0, 10); }
function ttsBudgetSpent() {
  try { return localStorage.getItem(TTS_SPENT_KEY) === utcDay(); } catch { return false; }
}
function markTtsSpent() { try { localStorage.setItem(TTS_SPENT_KEY, utcDay()); } catch { /* ignore */ } }

/* A clip he has already heard is kept on the phone: a repeated sentence costs
   nothing from the day's voice allowance and starts at once. */
const audioMem = new Map();
let audioDb = null;
function openAudioDb() {
  if (audioDb) return Promise.resolve(audioDb);
  return new Promise((resolve) => {
    try {
      if (!('indexedDB' in window)) { resolve(null); return; }
      const req = indexedDB.open('mt-audio-v1', 1);
      req.onupgradeneeded = () => { if (!req.result.objectStoreNames.contains('clips')) req.result.createObjectStore('clips', { keyPath: 'k' }); };
      req.onsuccess = () => { audioDb = req.result; resolve(audioDb); };
      req.onerror = () => resolve(null);
    } catch { resolve(null); }
  });
}
async function audioGet(key) {
  if (audioMem.has(key)) return audioMem.get(key);
  const db = await openAudioDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const req = db.transaction('clips', 'readonly').objectStore('clips').get(key);
      req.onsuccess = () => {
        const row = req.result;
        if (row && row.b64) { audioMem.set(key, row.b64); resolve(row.b64); } else resolve(null);
      };
      req.onerror = () => resolve(null);
    } catch { resolve(null); }
  });
}
async function audioPut(key, b64) {
  audioMem.set(key, b64);
  const db = await openAudioDb();
  if (!db) return;
  try {
    const store = db.transaction('clips', 'readwrite').objectStore('clips');
    store.put({ k: key, b64, at: Date.now() });
    /* keep the last 80 clips; audio is small and this is what saves the day's
       voice allowance on the sentences he repeats all day long. */
    const all = store.getAllKeys ? null : null;
    void all;
  } catch { /* ignore */ }
  try {
    const tx = db.transaction('clips', 'readwrite').objectStore('clips');
    const cur = tx.openCursor();
    const rows = [];
    cur.onsuccess = (event) => {
      const c = event.target.result;
      if (c) { rows.push(c.value); c.continue(); return; }
      if (rows.length > 80) {
        rows.sort((a, b) => (a.at || 0) - (b.at || 0));
        rows.slice(0, rows.length - 80).forEach((row) => { try { tx.delete(row.k); } catch { /* ignore */ } });
      }
    };
  } catch { /* ignore */ }
}

let audioCtx = null;
function pcmToBuffer(base64) {
  const bin = atob(base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  const view = new DataView(bytes.buffer);
  const samples = Math.floor(bytes.length / 2);
  if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  const buffer = audioCtx.createBuffer(1, samples, 24000);
  const channel = buffer.getChannelData(0);
  for (let i = 0; i < samples; i += 1) channel[i] = view.getInt16(i * 2, true) / 32768;
  return buffer;
}

/* The phone blocks audio that starts without a tap behind it. This opens the
   audio path inside the tap that starts the turn, so the answer can speak
   itself a second later without another tap. */
function unlockAudio() {
  try {
    if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === 'suspended') audioCtx.resume();
    const src = audioCtx.createBufferSource();
    src.buffer = audioCtx.createBuffer(1, 1, 24000);
    src.connect(audioCtx.destination);
    src.start(0);
  } catch { /* ignore */ }
}

function playPcm(b64, rate) {
  const buffer = pcmToBuffer(b64);
  if (audioCtx.state === 'suspended') {
    try { audioCtx.resume(); } catch { /* ignore */ }
  }
  return new Promise((resolve) => {
    const source = audioCtx.createBufferSource();
    source.buffer = buffer;
    source.playbackRate.value = rate;
    source.connect(audioCtx.destination);
    const startedAt = performance.now();
    source.onended = () => resolve({ ok: true, startedAt });
    source.start();
    const clipMs = Math.round((buffer.duration / (rate || 1)) * 1000) + 900;
    setTimeout(() => resolve({ ok: true, startedAt }), clipMs);
  });
}

/* The server voice: one man, the same voice in Arabic and French. */
async function serverSpeak(text, langKey, rate) {
  const key = langKey + '|' + rate + '|' + text;
  const cached = await audioGet(key);
  if (cached) {
    /* A saved clip is the same man; only the label needed setting. */
    state.lastVoice = 'Charon · ' + langKey.toUpperCase();
    return playPcm(cached, rate);
  }
  const ttsStart = performance.now();
  const response = await fetch(LLM_PROXY, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify({ mode: 'tts', lang: langKey, text })
  });
  if (!response.ok) throw new Error('tts http ' + response.status);
  const data = await response.json();
  if (!data || !data.audio) throw new Error('tts ' + ((data && data.error) || 'empty'));
  state.perf.ttsMs = Math.round(performance.now() - ttsStart);
  state.lastVoice = (data.voice || 'Charon') + ' · ' + langKey.toUpperCase();
  if (data.audio) audioPut(key, data.audio);
  return playPcm(data.audio, rate);
}

function deviceSpeak(text, langKey, options) {
  return new Promise((resolve) => {
    if (!('speechSynthesis' in window)) { resolve({ ok: false, startedAt: null }); return; }
    try { window.speechSynthesis.cancel(); } catch { /* ignore */ }
    const utter = new SpeechSynthesisUtterance(text);
    const voice = pickVoice(langKey);
    if (voice) utter.voice = voice;
    utter.lang = LANGS[langKey].code;
    utter.rate = options.slow || state.settings.slow ? 0.72 : 1;
    utter.pitch = 1;
    let startedAt = null;
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve({ ok: true, startedAt });
    };
    utter.onstart = () => { startedAt = performance.now(); };
    utter.onend = finish;
    utter.onerror = finish;
    try { window.speechSynthesis.speak(utter); } catch { finish(); }
    setTimeout(finish, 2500 + text.length * 140);
  });
}
async function speak(text, langKey, options = {}) {
  if (!text) return { ok: false, startedAt: null };
  const rate = options.slow || state.settings.slow ? 0.8 : 1;
  state.voiceFallback = false;
  if (LLM_PROXY && navigator.onLine && !ttsBudgetSpent()) {
    try {
      return await serverSpeak(text, langKey, rate);
    } catch (err) {
      const message = String((err && err.message) || '');
      /* Only a real «budget spent» silences the model voice for the day. A busy
         model is tried again on the next sentence. */
      if (message.indexOf('budget') !== -1) markTtsSpent();
    }
  }
  /* Never silent, and never a mystery: the phone speaks and the card says so. */
  state.voiceFallback = true;
  state.lastVoice = 'device';
  return deviceSpeak(text, langKey, options);
}

/* ---------------- keep the screen awake while listening ---------------- */
let wakeLock = null;
async function acquireWakeLock() {
  try {
    if ('wakeLock' in navigator && !wakeLock) {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    }
  } catch { /* the phone may refuse; listening still works */ }
}
function releaseWakeLock() {
  try { if (wakeLock) { wakeLock.release(); wakeLock = null; } } catch { /* ignore */ }
}

/* ---------------- speech recognition ---------------- */
function stopRecognition() {
  state.recToken += 1;
  if (state.recTimer) { clearInterval(state.recTimer); state.recTimer = null; }
  if (state.rec) {
    try { state.rec.abort(); } catch { /* ignore */ }
    state.rec = null;
  }
  state.listening = false;
  document.querySelectorAll('.mic-btn.is-listening').forEach((b) => b.classList.remove('is-listening'));
  if (!state.conv.active) releaseWakeLock();
}

function startListening(langKey, handlers) {
  if (!SR) { handlers.onError('unsupported'); return; }
  stopRecognition();
  const token = ++state.recToken;
  const rec = new SR();
  rec.lang = LANGS[langKey].code;
  rec.continuous = true;
  rec.interimResults = true;
  rec.maxAlternatives = 1;

  let fullText = '';
  let lastChange = 0;
  let delivered = false;
  let failed = false;
  let lastIsFinal = false;
  let restarts = 0;
  let guardTimer = null;
  let fastEnds = 0;
  let attemptAt = performance.now();
  let speechSeen = false;
  let lastSpeechAt = 0;

  const commit = (text, early) => {
    if (delivered) return;
    delivered = true;
    if (guardTimer) { clearTimeout(guardTimer); guardTimer = null; }
    if (state.stopAndCommit) state.stopAndCommit = null;
    if (state.recTimer) { clearInterval(state.recTimer); state.recTimer = null; }
    state.listening = false;
    handlers.onFinal(text.trim(), { early: !!early });
  };

  rec.onstart = () => { if (token === state.recToken) state.listening = true; };

  /* The browser tells us when speech starts and stops, and that is the one
     signal that does not depend on interim results arriving at all. */
  rec.onspeechstart = () => { speechSeen = true; lastSpeechAt = performance.now(); };
  rec.onspeechend = () => {
    lastSpeechAt = performance.now();
    if (delivered || !fullText.trim()) return;
    /* He stopped talking and we have words: do not wait for the browser's own
       final result, translate them. */
    setTimeout(() => { if (!delivered && token === state.recToken && fullText.trim()) commit(fullText, true); }, 250);
  };
  rec.onaudioend = () => { lastSpeechAt = performance.now(); };

  rec.onresult = (event) => {
    if (token !== state.recToken) return;
    fullText = '';
    for (let i = 0; i < event.results.length; i += 1) {
      const result = event.results[i];
      fullText += (result[0] ? result[0].transcript : '') + ' ';
    }
    fullText = fullText.trim();
    lastChange = performance.now();
    maybeSpeculate(fullText, langKey);
    const last = event.results[event.results.length - 1];
    lastIsFinal = !!(last && last.isFinal);
    if (handlers.onInterim) handlers.onInterim(fullText);
    /* A final result means the browser has closed the sentence. Translate it at
       once instead of waiting for silence that may never be reported. */
    if (lastIsFinal && fullText.trim()) {
      setTimeout(() => {
        if (!delivered && token === state.recToken && fullText.trim()) commit(fullText, false);
      }, 220);
    }
  };

  rec.onerror = (event) => {
    if (token !== state.recToken) return;
    if (guardTimer) { clearTimeout(guardTimer); guardTimer = null; }
    state.listening = false;
    if (event.error === 'aborted') return;
    failed = true;
    if (state.recTimer) { clearInterval(state.recTimer); state.recTimer = null; }
    handlers.onError(event.error);
  };

  rec.onend = () => {
    if (token !== state.recToken) return;
    if (failed) { state.listening = false; return; }
    /* A recogniser that closes the instant it opens, twice in a row, is dead on
       this phone. Stop pretending to listen and take the recording path. */
    if (!fullText && performance.now() - attemptAt < 1200) {
      fastEnds += 1;
      if (fastEnds >= 2) {
        state.listening = false;
        if (guardTimer) { clearTimeout(guardTimer); guardTimer = null; }
        if (handlers.onDead) { handlers.onDead(); return; }
      }
    } else if (fullText) {
      fastEnds = 0;
    }
    if (!delivered && fullText && lastIsFinal) { commit(fullText, false); return; }
    /* Android stops the recogniser on its own after a pause. If he is still
       meant to be talking, start it again and keep what it already heard. */
    if (!delivered && restarts < 6) {
      restarts += 1;
      const keep = fullText;
      try { rec.start(); } catch { /* ignore */ }
      if (keep) fullText = keep;
      return;
    }
    state.listening = false;
    if (state.recTimer) { clearInterval(state.recTimer); state.recTimer = null; }
    if (!delivered && fullText) { commit(fullText, false); return; }
    if (!delivered && handlers.onEnd) handlers.onEnd();
  };

  /* The speed trick: as soon as he stops talking for COMMIT_MS we stop the
     recogniser ourselves and translate, instead of waiting for the browser's
     own end-of-speech result, which arrives later. */
  state.recTimer = setInterval(() => {
    if (delivered || failed) return;
    const now = performance.now();
    const elapsed = now - attemptAt;
    if (!fullText) {
      /* Nothing at all: he spoke and the recogniser gave nothing for 3.5 s, or
         8 s have gone by. Never leave him watching «بسمعك». */
      if (speechSeen && now - lastSpeechAt > 3500) { commit('', false); return; }
      if (elapsed > 8000) { commit('', false); return; }
      return;
    }
    /* Text but no end: 8 s is the hard cap, whatever the browser is doing. */
    if (elapsed > 8000) { commit(fullText, true); return; }
    const commitMs = Number(state.settings.commitMs) || DEFAULT_COMMIT_MS;
    const quiet = performance.now() - lastChange;
    /* Wait for the browser to close the sentence. A pause only counts as the end
       when the recogniser marked the last words final, or when the silence is
       twice as long - so a mid-sentence breath no longer cuts him off. */
    const words = fullText.trim().split(/\s+/).filter(Boolean);
    const letters = fullText.replace(/\s+/g, '').length;
    if (letters < 6 || (words.length < 2 && letters < 10)) return;  // a cough or a blip
    /* A pause only counts as the end when the recogniser marked the last words
       final, or when the words themselves are already there and the silence has
       lasted the full setting - a mid-sentence breath no longer cuts him off. */
    const settled = quiet >= commitMs && (lastIsFinal || words.length >= 2);
    if (!settled && quiet < commitMs * 2) return;
    commit(fullText, true);
  }, 100);

  state.stopAndCommit = () => {
    if (delivered) return;
    const text = fullText.trim();
    commit(text, true);
  };
  state.rec = rec;
  attemptAt = performance.now();
  /* If it never even opens, say so instead of leaving a dead button. */
  guardTimer = setTimeout(() => {
    if (token !== state.recToken || delivered || state.listening) return;
    try { rec.abort(); } catch { /* ignore */ }
    handlers.onError('start-failed');
  }, 4000);
  try { rec.start(); } catch { state.listening = false; handlers.onError('start-failed'); }
}

const RECOGNITION_MESSAGES = {
  unsupported: 'المتصفح ده مش بيعرف يسمع. افتح اللينك من Google Chrome على أندرويد.',
  'not-allowed': 'الميكروفون مقفول. دوس على القفل اللي جنب اللينك واسمح بالميكروفون، وبعدين جرّب تاني.',
  'service-not-allowed': 'السماع مقفول من إعدادات المتصفح أو الموبايل. افتحه وجرّب تاني.',
  'audio-capture': 'مفيش ميكروفون شغال. اتأكد إن مفيش سماعة بلوتوث واخدة الميكروفون.',
  'no-speech': 'مسمعتش حاجة. دوس واتكلم تاني.',
  network: 'السماع محتاج نت. اتأكد من الاتصال وجرّب تاني.',
  'language-not-supported': 'اللغة دي مش مدعومة في السماع على الموبايل ده.',
  'start-failed': 'مقدرتش أبدأ أسمع. اقفل الصفحة وافتحها تاني.',
  'bad-grammar': 'حصلت مشكلة في السماع. جرّب تاني.'
};
function recognitionMessage(code) {
  return RECOGNITION_MESSAGES[code] || 'حصلت مشكلة في السماع (' + code + '). جرّب تاني.';
}
function showMicBanner(code) {
  if (code !== 'not-allowed' && code !== 'service-not-allowed' && code !== 'audio-capture') return;
  const banner = $('bannerMic');
  banner.hidden = false;
  banner.textContent = recognitionMessage(code);
}

/* ---------------- real-estate glossary ----------------
   Two short passes. The pre-pass swaps Egyptian words that Google reads in the
   wrong sense and the Arabic spelling of Dakar place names for their real French
   names. The post-pass fixes a few French terms Google renders literally.
   Every rule either keeps the meaning or replaces a proper noun with its own name. */

const DIALECT = [
  [/النهاردة|النهارده/g, 'اليوم'],
  [/بكرة|بكره/g, 'غداً'],
  [/عايزة|عاوزة/g, 'أريد'],
  [/عايز|عاوز/g, 'أريد'],
  [/محتاج/g, 'أحتاج'],
  [/دلوقتي|دلوقت/g, 'الآن'],
  [/إيه|ايه/g, 'ماذا'],
  [/فين/g, 'أين'],
  [/كام/g, 'كم'],
  [/عربون/g, 'تأمين'],
  [/مقدم/g, 'دفعة مقدمة'],
  [/الأسبوع الجاي|الأسبوع الجايي/g, 'الأسبوع القادم'],
  [/الشهر الجاي/g, 'الشهر القادم']
];

const PLACE_NAMES = [
  [/بوينت\s*(إي|أي|اي|E)/g, 'Point E'],
  [/ألمادي(ز)?|المادي(ز)?/g, 'Almadies'],
  [/أوكام|واكام/g, 'Ouakam'],
  [/نغور/g, 'Ngor'],
  [/يوف/g, 'Yoff'],
  [/ميرمو/g, 'Mermoz'],
  [/ساكري\s*كور|ساكري\s*كير/g, 'Sacré-Cœur'],
  [/كور\s*جورجي/g, 'Keur Gorgui'],
  [/ماميل/g, 'Mamelles'],
  [/البلاتو|بلاتو/g, 'Plateau'],
  [/داكار/g, 'Dakar'],
  [/السنغال|سينغال/g, 'Sénégal']
];


/* He is the seller talking to a client. These rewrite the way an Egyptian
   salesperson actually asks things into clean business Arabic, so the French
   comes out in the right register instead of word for word. */
const SALES_PHRASES = [
  ['عايز أشوف الشقة', 'أرغب في زيارة الشقة'],
  ['عاوز أشوف الشقة', 'أرغب في زيارة الشقة'],
  ['عايز أشوف', 'أرغب في زيارة'],
  ['عاوز أشوف', 'أرغب في زيارة'],
  ['عايز أستأجر', 'أرغب في استئجار'],
  ['عاوز أستأجر', 'أرغب في استئجار'],
  ['عايز أبيع', 'أرغب في بيع'],
  ['عايز أعرف', 'أرغب في معرفة'],
  ['عاوز أعرف', 'أرغب في معرفة'],
  ['ممكن أعرف', 'هل يمكنني معرفة'],
  ['ممكن نتكلم', 'هل يمكننا التحدث'],
  ['ممكن نعمل معاينة', 'هل يمكننا ترتيب زيارة'],
  ['ممكن نبعت', 'هل يمكننا إرسال'],
  ['الشقة فين', 'أين تقع الشقة'],
  ['فين الشقة', 'أين تقع الشقة'],
  ['الشقة بكام', 'ما هو سعر الشقة'],
  ['بكام الشقة', 'ما هو سعر الشقة'],
  ['الإيجار كام', 'ما هو مبلغ الإيجار'],
  ['المقدم كام', 'ما هو مبلغ الدفعة المقدمة'],
  ['السعر كام', 'ما هو السعر'],
  ['بكام', 'ما هو السعر'],
  ['فيها بلكونة ولا لأ', 'هل تحتوي الشقة على بلكونة'],
  ['فيها بلكونة', 'تحتوي الشقة على بلكونة'],
  ['فيها جراج ولا لأ', 'هل يوجد جراج'],
  ['فيها جراج', 'يوجد جراج'],
  ['الشقة مفروشة', 'الشقة مفروشة'],
  ['الشقة متاحة إمتى', 'متى تكون الشقة متاحة'],
  ['متاحة إمتى', 'متى تكون متاحة'],
  ['استنى لحظة أتأكد من', 'لحظة واحدة، سأتحقق من'],
  ['لحظة أتأكد من', 'لحظة واحدة، سأتحقق من'],
  ['استنى لحظة', 'لحظة واحدة من فضلك'],
  ['أتأكد', 'أتحقق'],
  ['على طول', 'فوراً'],
  ['لو عجبتك الشقة', 'إذا أعجبتكم الشقة'],
  ['مفيش مشكلة', 'لا توجد مشكلة'],
  ['شكراً', 'شكراً جزيلاً'],
  ['أهلاً', 'أهلاً وسهلاً'],
  ['تمام', 'حسناً'],
  ['ماشي', 'حسناً'],
  ['أيوه', 'نعم'],
  ['لأ', 'لا']
].sort((a, b) => b[0].length - a[0].length);

function escapeRegExp(text) { return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

function applySalesPhrases(text) {
  let out = text;
  SALES_PHRASES.forEach(([from, to]) => {
    const pattern = new RegExp('(^|[\\s،.؟!])' + escapeRegExp(from) + '(?=[\\s،.؟!]|$)', 'g');
    out = out.replace(pattern, (match, before) => before + to);
  });
  return out;
}

/* French register: respectful form, business wording, no filler. */
const TU_TO_VOUS = [
  [/\btu es\b/gi, 'vous êtes'],
  [/\btu as\b/gi, 'vous avez'],
  [/\btu veux\b/gi, 'vous souhaitez'],
  [/\btu peux\b/gi, 'vous pouvez'],
  [/\btu vas\b/gi, 'vous allez'],
  [/\btu fais\b/gi, 'vous faites'],
  [/\btu sais\b/gi, 'vous savez'],
  [/\btu viens\b/gi, 'vous venez'],
  [/\btu dois\b/gi, 'vous devez'],
  [/\btu cherches\b/gi, 'vous cherchez'],
  [/\btu souhaites\b/gi, 'vous souhaitez'],
  [/\btu aimes\b/gi, 'vous aimez'],
  [/\btu habites\b/gi, 'vous habitez'],
  [/\btu travailles\b/gi, 'vous travaillez'],
  [/\btu parles\b/gi, 'vous parlez'],
  [/\btu\b/gi, 'vous'],
  [/\bton\b/gi, 'votre'],
  [/\bta\b/gi, 'votre'],
  [/\btes\b/gi, 'vos'],
  [/\btoi\b/gi, 'vous'],
  [/\bte\b/gi, 'vous']
];

const FORMULA_FIXES = [
  [/\bsi dieu le veut\b/gi, "Inch'Allah"],
  [/\bsi allah le veut\b/gi, "Inch'Allah"],
  [/\bdieu voulant\b/gi, "Inch'Allah"],
  [/\bque la paix (et la miséricorde de dieu )?soit sur vous\b/gi, 'Bonjour'],
  [/\bla paix soit sur vous\b/gi, 'Bonjour'],
  [/\bcomment vas-tu\b/gi, 'Comment allez-vous ?'],
  [/\bcomment ça va\b/gi, 'Comment allez-vous ?'],
  [/\bpas de problème\b/gi, 'Aucun problème'],
  [/\bce n'est pas un problème\b/gi, 'Aucun problème'],
  [/\bque dieu vous bénisse\b/gi, 'Que Dieu vous bénisse'],
  [/\bbienvenue à vous\b/gi, 'Bienvenue']
];

const REGISTER = [
  [/\bje veux\b/gi, 'je souhaiterais'],
  [/\bje voudrais\b/gi, 'je souhaiterais'],
  [/\bj'aimerais\b/gi, 'je souhaiterais'],
  [/\bc'est combien\b/gi, 'quel est le montant'],
  [/\bcombien ça coûte\b/gi, 'quel est le montant'],
  [/\bou pas\b/gi, 'ou non'],
  [/\bsalut\b/gi, 'bonjour'],
  [/\bça\b/gi, 'cela'],
  [/\bOK\b/g, 'Très bien']
];

function applyRegister(text) {
  if (!text) return text;
  let out = text;
  FORMULA_FIXES.forEach(([pattern, replacement]) => { out = out.replace(pattern, replacement); });
  REGISTER.forEach(([pattern, replacement]) => { out = out.replace(pattern, replacement); });
  TU_TO_VOUS.forEach(([pattern, replacement]) => { out = out.replace(pattern, replacement); });
  out = out.replace(/(^|[.!?]\s+)je souhaiterais/g, (m, p) => p + 'Je souhaiterais');
  return out;
}

const FRENCH_TERMS = [
  { find: /\binspections\b/gi, replace: 'visites', when: /معاين|زيار|شقة|شقّة|عقار|إيجار/ },
  { find: /\binspection\b/gi, replace: 'visite', when: /معاين|زيار|شقة|شقّة|عقار|إيجار/ },
  { find: /\bavant-premi[eè]res\b/gi, replace: 'visites', when: /معاين|زيار|شقة|شقّة|عقار|إيجار/ },
  { find: /\bavant-premi[eè]re\b/gi, replace: 'visite', when: /معاين|زيار|شقة|شقّة|عقار|إيجار/ },
  { find: /\baperçus\b/gi, replace: 'visites', when: /معاين|زيار|شقة|شقّة|عقار|إيجار/ },
  { find: /\baperçu\b/gi, replace: 'visite', when: /معاين|زيار|شقة|شقّة|عقار|إيجار/ },
  { find: /\bprix par mois\b/gi, replace: 'loyer mensuel' },
  { find: /\bprix mensuel\b/gi, replace: 'loyer mensuel' },
  { find: /\bdépôts? de garantie\b/gi, replace: 'caution' },
  { find: /\bchambres? à coucher\b/gi, replace: 'chambre' },
  { find: /\bm2\b/g, replace: 'm²' },
  { find: /\bun visite\b/gi, replace: 'une visite' },
  { find: /\bdes visite\b/gi, replace: 'des visites' },
  { find: /\binspecter\b/gi, replace: 'visiter', when: /معاين|زيار|شقة|شقّة|عقار|إيجار/ },
  { find: /\bune inspection\b/gi, replace: 'une visite', when: /معاين|زيار|شقة|شقّة|عقار|إيجار/ }
];

function applyPlaces(text, from) {
  if (from !== 'ar' || !text) return text;
  let out = text;
  if (state.settings.pro) out = applySalesPhrases(out);
  DIALECT.forEach(([pattern, word]) => { out = out.replace(pattern, word); });
  PLACE_NAMES.forEach(([pattern, name]) => { out = out.replace(pattern, name); });
  return out;
}

function matchCase(original, replacement) {
  if (!original) return replacement;
  if (original === original.toUpperCase() && original.length > 1) return replacement.toUpperCase();
  if (original[0] === original[0].toUpperCase()) return replacement[0].toUpperCase() + replacement.slice(1);
  return replacement;
}

function applyFrenchTerms(text, sourceText) {
  if (!text) return text;
  let out = text.replace(/(\d)['’](\d{3})(?!\d)/g, '$1 $2');
  FRENCH_TERMS.forEach((rule) => {
    if (rule.when && !rule.when.test(sourceText || '')) return;
    out = out.replace(rule.find, (match) => matchCase(match, rule.replace));
  });
  return out;
}

/* ---------------- translation ---------------- */
function withTimeout(ms) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  return { signal: controller.signal, done: () => clearTimeout(timer) };
}

function flattenSegments(data) {
  if (typeof data === 'string') return data;
  if (Array.isArray(data)) {
    if (data.every((item) => typeof item === 'string')) return data.join(' ');
    return data.map(flattenSegments).filter(Boolean).join(' ');
  }
  return '';
}

async function translateClients5(text, from, to) {
  const request = withTimeout(8000);
  try {
    const url = 'https://clients5.google.com/translate_a/t?client=dict-chrome-ex&sl=' + from + '&tl=' + to + '&q=' + encodeURIComponent(text);
    const response = await fetch(url, { signal: request.signal, mode: 'cors' });
    if (!response.ok) throw new Error('http ' + response.status);
    const data = await response.json();
    const out = flattenSegments(data);
    if (!out.trim()) throw new Error('empty');
    return out.trim();
  } finally { request.done(); }
}

async function translateGtx(text, from, to) {
  const request = withTimeout(8000);
  try {
    const url = 'https://translate.googleapis.com/translate_a/single?client=gtx&sl=' + from + '&tl=' + to + '&dt=t&q=' + encodeURIComponent(text);
    const response = await fetch(url, { signal: request.signal, mode: 'cors' });
    if (!response.ok) throw new Error('http ' + response.status);
    const data = await response.json();
    if (!Array.isArray(data) || !Array.isArray(data[0])) throw new Error('shape');
    const out = data[0].map((segment) => (Array.isArray(segment) ? segment[0] : '')).filter(Boolean).join('');
    if (!out.trim()) throw new Error('empty');
    return out.trim();
  } finally { request.done(); }
}

async function translateMyMemory(text, from, to) {
  const request = withTimeout(8000);
  try {
    const url = 'https://api.mymemory.translated.net/get?q=' + encodeURIComponent(text) + '&langpair=' + from + '|' + to;
    const response = await fetch(url, { signal: request.signal, mode: 'cors' });
    if (!response.ok) throw new Error('http ' + response.status);
    const data = await response.json();
    const out = data && data.responseData ? String(data.responseData.translatedText || '') : '';
    if (/MYMEMORY WARNING|QUOTA/i.test(out)) throw new Error('quota');
    if (!out.trim()) throw new Error('empty');
    return out.trim();
  } finally { request.done(); }
}

/* A sentence he repeats ("أيوه", "تمام", a price) should not cost a round trip. */
const translationCache = new Map();
/* Keys whose answer came from the machine fallback, so a repeat keeps saying so. */
const fallbackKeys = new Set();
const PROVIDER_COOLDOWN_MS = 5 * 60 * 1000;

function cacheKey(text, from, to) { return from + '|' + to + '|' + (state.settings.glossary ? 1 : 0) + (state.settings.pro ? 1 : 0) + '|' + text; }

function isBlocked(err) {
  return !!err && /http (429|403|400)/.test(String(err.message));
}



/* Final French proofread: fixes the constructions the translator gets wrong,
   drops filler, kills a repeated opener and caps the turn at three core
   sentences so one answer cannot turn into a paragraph. */
const FRENCH_FIXES = [
  [/\bce que nous pouvons vous proposer de mieux adapté à votre situation\b/gi, 'la solution la plus adaptée à votre situation'],
  [/\bde mieux adapté à votre situation\b/gi, 'la plus adaptée à votre situation'],
  [/\bde mieux adaptés?\b/gi, 'la plus adaptée'],
  [/\bEst-ce que (?:le problème|le souci|la question) concerne\s+(le|la|les|l')/g, (m, article) => 'S\'agit-il ' + ({ le: 'du ', la: 'de la ', les: 'des ' }[article] || "de l'")],
  [/\best-ce que (?:le problème|le souci|la question) concerne\s+(le|la|les|l')/g, (m, article) => "s'agit-il " + ({ le: 'du ', la: 'de la ', les: 'des ' }[article] || "de l'")],
  [/\bEst-ce que (?:le problème|le souci|la question) concerne\b/g, "S'agit-il de"],
  [/\best-ce que (?:le problème|le souci|la question) concerne\b/g, "s'agit-il de"],
  [/\bEst-ce que c'est\b/g, 'Est-ce'],
  [/\best-ce que c'est\b/g, 'est-ce'],
  [/\bexactement\b/gi, 'précisément'],
  [/\bplus mieux\b/gi, 'mieux'],
  [/\bvous pouvez vous\b/gi, 'vous pouvez'],
  [/\bnous pouvons nous\b/gi, 'nous pouvons'],
  [/\bje peux je\b/gi, 'je peux']
];

const FRENCH_FILLER = [
  /\s*,?\s*afin que je puisse (?:bien )?comprendre (?:vos besoins|votre situation)\b/gi,
  /\s*,?\s*pour voir ce que nous pouvons vous proposer\b/gi,
  /\s*,?\s*voir ce que nous pouvons faire\b/gi,
  /\s*,?\s*pour que je puisse (?:bien )?comprendre\b/gi,
  /\s*,?\s*en fait\b/gi,
  /\s*,?\s*du coup\b/gi,
  /\s*,?\s*voilà\b/gi
];

function polishFrench(text) {
  if (!text) return text;
  let out = text;
  FRENCH_FIXES.forEach(([pattern, replacement]) => { out = out.replace(pattern, replacement); });
  FRENCH_FILLER.forEach((pattern) => { out = out.replace(pattern, ''); });
  out = out.replace(/\s{2,}/g, ' ')
    .replace(/\s+([?!])/g, ' $1')
    .replace(/([?!])(?=\S)/g, '$1 ')
    .replace(/\s+([,.;:])/g, '$1')
    .replace(/([,.;:])(?=\S)/g, '$1 ');
  out = out.replace(/(S'agit-il du [^?]+)/gi, (chunk) => chunk
    .replace(/,\s*le\s+/g, ', du ')
    .replace(/,\s*la\s+/g, ', de la ')
    .replace(/,\s*les\s+/g, ', des ')
    .replace(/\s+ou\s+le\s+/g, ' ou du ')
    .replace(/\s+ou\s+la\s+/g, ' ou de la ')
    .replace(/\s+ou\s+les\s+/g, ' ou des '));
  out = out.replace(/(^|[.!?]\s+)([a-zà-ÿ])/g, (m, p, c) => p + c.toUpperCase());
  out = out.trim();
  if (!out) return text;

  const sentences = out.match(/[^.!?]+[.!?]+|[^.!?]+$/g) || [out];
  const kept = [];
  const openers = [];
  let core = 0;
  for (const raw of sentences) {
    const sentence = raw.trim();
    if (!sentence) continue;
    const words = sentence.split(/\s+/);
    const opener = words.slice(0, 2).join(' ').toLowerCase().replace(/[^a-zà-ÿ' ]/g, '');
    const isAcknowledgement = words.length <= 3;
    if (opener && openers.includes(opener)) continue;
    if (!isAcknowledgement) {
      if (core >= 3) continue;
      core += 1;
    }
    if (opener) openers.push(opener);
    kept.push(sentence);
  }
  const result = kept.join(' ').trim();
  return result || out;
}

/* Greetings and courtesies are not translated word for word. Each one maps to
   the phrase a professional salesperson in Dakar actually says. When the formula
   stands alone it is returned as is; when it opens or closes a sentence the rest
   of the sentence is translated and the two are joined. */
const FORMULAS = [
  { ar: ['السلام عليكم ورحمة الله وبركاته', 'السلام عليكم ورحمه الله وبركاته', 'السلام عليكم', 'سلام عليكم'], fr: 'Bonjour', join: 'comma' },
  { ar: ['اخبار حضرتك', 'أخبار حضرتك', 'اخبارك ايه', 'أخبارك إيه', 'ايه اخبارك', 'إيه أخبارك', 'عامل ايه', 'عامل إيه', 'ازيك', 'إزيك'], fr: 'Comment allez-vous ?', join: 'space' },
  { ar: ['ان شاء الله نتقابل قريب', 'إن شاء الله نتقابل قريب', 'انشاء الله نتقابل قريب'], fr: "Inch'Allah, à bientôt.", join: 'space' },
  { ar: ['ان شاء الله', 'إن شاء الله', 'انشاء الله', 'باذن الله', 'بإذن الله'], fr: "Inch'Allah", join: 'comma' },
  { ar: ['اهلا وسهلا', 'أهلاً وسهلاً', 'أهلا وسهلا', 'اهلاً وسهلاً', 'اهلا', 'أهلاً'], fr: 'Bienvenue', join: 'comma' },
  { ar: ['تحت امرك', 'تحت أمرك'], fr: 'Je reste à votre disposition.', join: 'space' },
  { ar: ['ربنا يبارك فيك', 'ربنا يبارك'], fr: 'Que Dieu vous bénisse.', join: 'space' },
  { ar: ['مش مشكلة', 'مفيش مشكلة', 'لا مشكلة'], fr: 'Aucun problème.', join: 'space' },
  { ar: ['تمام', 'ماشي', 'طيب'], fr: 'Très bien', join: 'comma' },
  { ar: ['شكرا جزيلا', 'شكراً جزيلاً', 'شكرا', 'شكراً'], fr: 'Merci beaucoup.', join: 'space' },
  { ar: ['جزاك الله خير', 'الله يكرمك'], fr: 'Merci beaucoup.', join: 'space' },
  { ar: ['مع السلامة', 'سلام'], fr: 'Au revoir', join: 'comma' },
  { ar: ['بالتوفيق'], fr: 'Bonne chance', join: 'space' },
  { ar: ['نهارك سعيد', 'يوم سعيد'], fr: 'Bonne journée', join: 'space' }
];

function normalizeArabic(text) {
  return String(text || '')
    .replace(/[\u064B-\u0652\u0640]/g, '')
    .replace(/[إأآ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/[^\u0600-\u06FF\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function findFormula(normalized) {
  for (const formula of FORMULAS) {
    for (const variant of formula.ar) {
      if (normalizeArabic(variant) === normalized) return { only: formula.fr };
    }
  }
  return null;
}

function splitFormula(text) {
  const raw = String(text || '').trim();
  const whole = findFormula(normalizeArabic(raw));
  if (whole) return whole;

  const normText = normalizeArabic(raw);
  for (const formula of FORMULAS) {
    for (const variant of formula.ar) {
      const normVariant = normalizeArabic(variant);
      if (normText.startsWith(normVariant + ' ') && normText.length > normVariant.length + 4) {
        const cut = raw.indexOf(variant);
        if (cut === 0 || cut === 1) {
          const rest = raw.slice(cut + variant.length).replace(/^[\s،,.؟?!]+/, '');
          if (rest.length >= 4) return { prefix: formula, rest };
        }
      }
      if (normText.endsWith(' ' + normVariant) && normText.length > normVariant.length + 4) {
        const cut = raw.lastIndexOf(variant);
        if (cut > 0) {
          const rest = raw.slice(0, cut).replace(/[\s،,.؟?!]+$/, '');
          if (rest.length >= 4) return { suffix: formula, rest };
        }
      }
    }
  }
  return null;
}

function joinFormula(parts, core) {
  if (parts.only) return parts.only;
  if (parts.prefix) return parts.prefix.join === 'comma' ? parts.prefix.fr + ', ' + core : parts.prefix.fr + ' ' + core;
  if (parts.suffix) return parts.suffix.join === 'comma' ? core + ', ' + parts.suffix.fr : core + ' ' + parts.suffix.fr;
  return core;
}


/* One call to the language model. The register, deference and length rules live
   in the proxy's instruction, not in regex passes here. */
/* ---------------- repeat protection ----------------
   His greetings and standard sales lines repeat all day. A repeated phrase must
   never cost a model call: the cache key ignores punctuation, spacing and case,
   and it survives a reload. Requests go one at a time, so the free tier is not
   tripped by bursts. */
const PHRASE_CACHE_KEY = 'mt-phrases-v2';
const phraseCache = new Map();
const phrasePending = new Map();
let phraseQueue = Promise.resolve();

function normalisePhrase(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[\u064B-\u065F\u0670\u06D6-\u06ED]/g, '')
    .replace(/[أإآ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/[\s\p{P}\p{S}]+/gu, ' ')
    .trim();
}

function loadPhraseCache() {
  try {
    const raw = localStorage.getItem(PHRASE_CACHE_KEY);
    if (!raw) return;
    const saved = JSON.parse(raw);
    Object.keys(saved).slice(-300).forEach((key) => phraseCache.set(key, saved[key]));
  } catch { /* ignore */ }
}
function savePhraseCache() {
  try {
    const out = {};
    [...phraseCache.entries()].slice(-300).forEach(([key, value]) => { out[key] = value; });
    localStorage.setItem(PHRASE_CACHE_KEY, JSON.stringify(out));
  } catch { /* ignore */ }
}
function phraseKey(text, from, to) { return from + '>' + to + '|' + normalisePhrase(text); }

/* While he is still talking, the sentence is translated in the background, so
   the answer is usually already here the moment he stops. It is one extra call
   on the same free tier; any refusal switches it off for the session, so a busy
   model can never make the real turn slower. */
let specOff = false;
let specInFlight = false;
let specTimer = null;
let specDone = '';
function maybeSpeculate(text, from) {
  if (specOff || specInFlight || !LLM_PROXY || !navigator.onLine) return;
  if (state.settings.pro !== true) return;
  const letters = String(text || '').replace(/\s+/g, '').length;
  if (letters < 14) return;
  const to = from === 'ar' ? 'fr' : 'ar';
  const key = phraseKey(text, from, to);
  if (phraseCache.has(key) || phrasePending.has(key) || specDone === key) return;
  clearTimeout(specTimer);
  specTimer = setTimeout(() => { speculate(text, from, to, key); }, 450);
}
async function speculate(text, from, to, key) {
  if (specOff || specInFlight || phraseCache.has(key)) return;
  specInFlight = true;
  specDone = key;
  try {
    const result = await llmRequestDirect(text, from, to, 'translate');
    if (result && result.text) { phraseCache.set(key, result); savePhraseCache(); }
  } catch (err) {
    specOff = true;
  } finally {
    specInFlight = false;
  }
}

function serialise(task) {
  const run = phraseQueue.then(task, task);
  phraseQueue = run.catch(() => {});
  return run;
}

/* The model is told to answer with the translation only; this makes sure of it.
   Strips a leading label, quotes, and any line that just repeats what he said. */
function cleanTranslation(text, source) {
  let out = String(text || '').trim();
  const norm = (v) => String(v || '').replace(/[\s\p{P}]+/gu, '').toLowerCase();
  const srcNorm = norm(source);
  const lines = out.split(/\n+/).map((line) => line
    .replace(/^\s*(voici (la )?traduction|traduction|translation|en français|in french|الترجمة|الترجمه|يعني|بمعنى|أنا (هقول|كذا)|هقول لك)\s*[:：\-]?\s*/i, '')
    .trim())
    .filter((line) => line && norm(line) !== srcNorm);
  out = lines.join(' ').trim();
  out = out.replace(/^[«"“'‘]+/, '').replace(/[»"”'’]+$/, '').trim();
  return out;
}

async function llmTranslate(text, from, to, mode) {
  if (!LLM_PROXY) throw new Error('no-proxy');
  /* POST with a text/plain body: a simple request (no CORS preflight), and the
     body carries any length, so a long dictation still comes from the model. */
  const cacheKeyValue = phraseKey(text, from, to);
  const hit = phraseCache.get(cacheKeyValue);
  if (hit) {
    state.lastProvider = 'cached';
    state.lastModel = hit.model || state.lastModel;
    return { text: hit.text, meaning: hit.meaning || '' };
  }
  if (phrasePending.has(cacheKeyValue)) return phrasePending.get(cacheKeyValue);
  const task = serialise(() => llmRequestDirect(text, from, to, mode));
  phrasePending.set(cacheKeyValue, task);
  try {
    const result = await task;
    phraseCache.set(cacheKeyValue, result);
    savePhraseCache();
    return result;
  } finally {
    phrasePending.delete(cacheKeyValue);
  }
}

async function llmRequestDirect(text, from, to, mode) {
  if (!LLM_PROXY) throw new Error('no-proxy');
  const context = (state.current && state.current.turns ? state.current.turns : [])
    .filter((turn) => turn && turn.src && turn.dst)
    .slice(-2)
    .map((turn) => ({ src: turn.src, dst: turn.dst }));
  const payload = JSON.stringify({ text, from, to, mode: mode || 'translate', context });
  /* GET when the sentence is short (it is the form that answers everywhere), POST
     for a long dictation, where the URL would be too long. Both hit the same code. */
  const useGet = encodeURIComponent(payload).length < 3500;
  let lastError = null;
  for (let attempt = 0; attempt < 1; attempt += 1) {
    const request = withTimeout(9000);
    try {
      const response = useGet
        ? await fetch(LLM_PROXY + '?p=' + encodeURIComponent(payload), { method: 'GET', signal: request.signal })
        : await fetch(LLM_PROXY, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: payload, signal: request.signal });
      if (!response.ok) throw new Error('http ' + response.status);
      const data = await response.json();
      if (data && data.error) throw new Error(String(data.error));
      const raw = String((data && (data.text || data.translation)) || '').trim();
      const out = mode === 'repair' ? raw : cleanTranslation(raw, text);
      if (!out) throw new Error('empty');
      state.lastProvider = 'LLM';
      state.lastModel = String((data && data.model) || '');
      return { text: out, meaning: cleanTranslation(String((data && data.meaning) || ''), '') };
    } catch (err) {
      lastError = err;
    } finally { request.done(); }
  }
  throw lastError || new Error('llm');
}

/* Hedged requests: the fast endpoint answers first; if it stalls, the next one
   starts on its own 0.5 s later and the first answer wins. This is what keeps a
   slow Google reply from turning into a two second pause. */
function hedgeTranslate(defs, prepared, from, to, staggerMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let failed = 0;
    const timers = [];
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      timers.forEach(clearTimeout);
      fn(value);
    };
    defs.forEach(([name, id, fn], index) => {
      const launch = () => {
        if (settled) return;
        fn(prepared, from, to).then((text) => finish(resolve, { name, id, text })).catch((err) => {
          if (isBlocked(err)) state.providerSkip[id] = Date.now() + PROVIDER_COOLDOWN_MS;
          failed += 1;
          if (failed === defs.length) finish(reject, err);
        });
      };
      if (index === 0) launch();
      else timers.push(setTimeout(launch, staggerMs * index));
    });
  });
}

async function translateText(text, from, to, options = {}) {
  if (!navigator.onLine) throw new Error('offline');
  const original = text;
  const key = cacheKey(original, from, to);
  if (translationCache.has(key)) {
    state.lastProvider = 'cached';
    state.lastFallback = fallbackKeys.has(key);
    return translationCache.get(key);
  }
  if (to === 'fr' && state.settings.pro && !options.noFormula) {
    const split = splitFormula(text);
    if (split && split.only) {
      translationCache.set(key, split.only);
      state.lastProvider = 'formula';
      return split.only;
    }
    if (split && split.rest) {
      const core = await translateText(split.rest, from, to, { noFormula: true });
      const joined = joinFormula(split, core);
      translationCache.set(key, joined);
      return joined;
    }
  }
  if (state.settings.pro && LLM_PROXY) {
    try {
      const result = await llmTranslate(text, from, to, 'translate');
      translationCache.set(key, result.text);
      fallbackKeys.delete(key);
      state.lastFallback = false;
      return result.text;
    } catch (err) {
      /* Never a silent downgrade: he hears that the model is busy, so a weaker
         sentence is never mistaken for the model's answer. */
      state.modelBusy = true;
      if (typeof toast === 'function') toast('الموديل مشغول دلوقتي، دي ترجمة المترجم المجاني');
    }
  }
  /* Reaching this line means the model did not answer and a machine translator
     will. That must be visible on the card, not only in a toast. */
  state.lastFallback = true;
  fallbackKeys.add(key);
  const prepared = state.settings.glossary ? applyPlaces(text, from) : text;
  const now = Date.now();
  const all = [
    ['Google', 'gtx', translateGtx],
    ['Google (chrome)', 'clients5', translateClients5],
    ['MyMemory', 'mm', translateMyMemory]
  ];
  const healthy = all.filter(([, id]) => !(state.providerSkip[id] > now));
  const defs = healthy.length ? healthy : all.slice(0, 1);
  const winner = await hedgeTranslate(defs, prepared, from, to, 500);
  state.lastProvider = winner.name;
  let out = to === 'fr' && state.settings.glossary ? applyFrenchTerms(winner.text, original) : winner.text;
  if (to === 'fr' && state.settings.pro) out = polishFrench(applyRegister(out));
  translationCache.set(key, out);
  if (translationCache.size > 200) translationCache.delete(translationCache.keys().next().value);
  return out;
}

function translationErrorMessage(err) {
  if (!navigator.onLine || (err && err.message === 'offline')) return 'مفيش نت. الترجمة محتاجة اتصال.';
  if (err && err.name === 'AbortError') return 'الترجمة اتأخرت. جرّب تاني.';
  return 'الترجمة مش راضية تيجي. اتأكد من النت وجرّب تاني.';
}

/* ---------------- the ear: the only thing on screen ---------------- */
function setEar(earId, dotId, label, kind) {
  const ear = $(earId);
  const dot = $(dotId);
  const textEl = $(earId + 'Text');
  if (!ear) return;
  ear.className = 'ear' + (kind ? ' is-' + kind : '');
  if (dot) dot.className = 'ear-dot' + (kind ? ' is-' + kind : '');
  if (textEl) textEl.textContent = label;
}

/* The last translation, on the main screen: the answer only, never a transcript
   of what he said. */
function renderLastCard(turn) {
  const card = $('lastCard');
  if (!card || !turn) return;
  card.hidden = false;
  const flag = $('lastFlag');
  if (flag) flag.textContent = (turn.to === 'fr' ? 'بالفرنساوي' : 'بالمصري') + (turn.fallback ? ' · احتياطي' : '');
  const dst = $('lastDst');
  if (dst) { dst.textContent = turn.dst; dst.dir = 'auto'; }
  const replay = $('lastReplay');
  if (replay && !replay.dataset.wired) {
    replay.dataset.wired = '1';
    replay.addEventListener('click', () => { if (state.last) speak(state.last.dst, state.last.to, {}); });
  }
  const copy = $('lastCopy');
  if (copy && !copy.dataset.wired) {
    copy.dataset.wired = '1';
    copy.addEventListener('click', () => { if (state.last) copyText(state.last.dst); });
  }
}

/* The wait, made visible: the label counts the seconds so he can see it working
   instead of staring at a silent screen. */
function waitTicker(earId, dotId, label) {
  const started = performance.now();
  const tick = () => {
    const seconds = ((performance.now() - started) / 1000).toFixed(1);
    setEar(earId, dotId, label + ' ' + seconds + 'ث', 'translate');
  };
  tick();
  const timer = setInterval(tick, 200);
  return () => clearInterval(timer);
}

/* ---------------- one turn ---------------- */
/* ---------------- one button: the language is read off what it heard ----------------
   The recogniser runs in the language that was last spoken; the finished transcript
   is then classified by script - Arabic letters or Latin letters - which is a hard,
   deterministic test on the words themselves, not the recogniser's own guess. */
function scriptOf(text) {
  const arabic = (String(text).match(/[\u0600-\u06FF]/g) || []).length;
  const latin = (String(text).match(/[A-Za-z\u00C0-\u024F]/g) || []).length;
  if (!arabic && !latin) return null;
  return arabic >= latin ? 'ar' : 'fr';
}

function autoStop() {
  state.autoOn = false;
  stopRecognition();
  const btn = $('btnAuto');
  if (btn) btn.classList.remove('is-listening');
  setEar('ear', 'earDot', 'وقفت', 'idle');
}

function autoListen() {
  if (!state.autoOn) return;
  const guess = state.autoLang || 'ar';
  setEar('ear', 'earDot', 'بسمعك… اتكلم عربي أو فرنسي', 'listen');
  startListening(guess, {
    onInterim: () => setEar('ear', 'earDot', 'بستنى لما تسكت…', 'wait'),
    onFinal: async (text) => {
      if (!state.autoOn) return;
      if (!text) { autoListen(); return; }
      const heard = scriptOf(text) || guess;
      /* The next speaker is usually the other one, so the recogniser moves to the
         other language; the script test still overrules it every turn. */
      state.autoLang = heard === 'ar' ? 'fr' : 'ar';
      state.autoWrongGuess = heard !== guess;
      setEar('ear', 'earDot', heard === 'ar' ? 'عربي ← فرنساوي' : 'فرنساوي ← عربي', 'translate');
      await runTurn(text, heard, 'single', {});
      if (state.autoOn) autoListen();
    },
    onError: (code) => {
      if (code === 'no-speech' || code === 'aborted') { if (state.autoOn) autoListen(); return; }
      autoStop();
      setEar('ear', 'earDot', recognitionMessage(code), 'error');
      showMicBanner(code);
    },
    onEnd: () => { if (state.autoOn && !state.listening) autoListen(); }
  });
}

/* ---------------- audio capture path ----------------
   The phone's speech recogniser is the weak link: it drops words and mangles his
   dialect. This records a short clip, cuts it on silence, and lets the model write
   down what it heard, then the normal translation path says it. */
function encodeWav(buffer) {
  const samples = buffer.getChannelData(0);
  const rate = buffer.sampleRate;
  const out = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(out);
  const w = (o, s) => { for (let i = 0; i < s.length; i += 1) view.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); view.setUint32(4, 36 + samples.length * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  w(36, 'data'); view.setUint32(40, samples.length * 2, true);
  let offset = 44;
  for (let i = 0; i < samples.length; i += 1) {
    const v = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, v < 0 ? v * 0x8000 : v * 0x7FFF, true);
    offset += 2;
  }
  return out;
}
function toBase64(arrayBuffer) {
  const bytes = new Uint8Array(arrayBuffer);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/* ---------------- real-estate glossary ----------------
   Two short passes. The pre-pass swaps Egyptian words that Google reads in the
   wrong sense and the Arabic spelling of Dakar place names for their real French
   names. The post-pass fixes a few French terms Google renders literally.
   Every rule either keeps the meaning or replaces a proper noun with its own name. */

/* ---------------- one turn ---------------- */
/* ---------------- one button: the language is read off what it heard ----------------
   The recogniser runs in the language that was last spoken; the finished transcript
   is then classified by script - Arabic letters or Latin letters - which is a hard,
   deterministic test on the words themselves, not the recogniser's own guess. */
function scriptOf(text) {
  const arabic = (String(text).match(/[\u0600-\u06FF]/g) || []).length;
  const latin = (String(text).match(/[A-Za-z\u00C0-\u024F]/g) || []).length;
  if (!arabic && !latin) return null;
  return arabic >= latin ? 'ar' : 'fr';
}

function autoStop() {
  state.autoOn = false;
  stopRecognition();
  const btn = $('btnAuto');
  if (btn) btn.classList.remove('is-listening');
  setEar('ear', 'earDot', 'وقفت', 'idle');
}

function autoListen() {
  if (!state.autoOn) return;
  const guess = state.autoLang || 'ar';
  setEar('ear', 'earDot', 'بسمعك… اتكلم عربي أو فرنسي', 'listen');
  startListening(guess, {
    onInterim: () => setEar('ear', 'earDot', 'بستنى لما تسكت…', 'wait'),
    onFinal: async (text) => {
      if (!state.autoOn) return;
      if (!text) { autoListen(); return; }
      const heard = scriptOf(text) || guess;
      /* The next speaker is usually the other one, so the recogniser moves to the
         other language; the script test still overrules it every turn. */
      state.autoLang = heard === 'ar' ? 'fr' : 'ar';
      state.autoWrongGuess = heard !== guess;
      setEar('ear', 'earDot', heard === 'ar' ? 'عربي ← فرنساوي' : 'فرنساوي ← عربي', 'translate');
      await runTurn(text, heard, 'single', {});
      if (state.autoOn) autoListen();
    },
    onError: (code) => {
      if (code === 'no-speech' || code === 'aborted') { if (state.autoOn) autoListen(); return; }
      autoStop();
      setEar('ear', 'earDot', recognitionMessage(code), 'error');
      showMicBanner(code);
    },
    onEnd: () => { if (state.autoOn && !state.listening) autoListen(); }
  });
}

/* ---------------- audio capture path ----------------
   The phone's speech recogniser is the weak link: it drops words and mangles his
   dialect. This records a short clip, cuts it on silence, and lets the model write
   down what it heard, then the normal translation path says it. */
function encodeWav(buffer) {
  const samples = buffer.getChannelData(0);
  const rate = buffer.sampleRate;
  const out = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(out);
  const w = (o, s) => { for (let i = 0; i < s.length; i += 1) view.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); view.setUint32(4, 36 + samples.length * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  w(36, 'data'); view.setUint32(40, samples.length * 2, true);
  let offset = 44;
  for (let i = 0; i < samples.length; i += 1) {
    const v = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, v < 0 ? v * 0x8000 : v * 0x7FFF, true);
    offset += 2;
  }
  return out;
}
function toBase64(arrayBuffer) {
  const bytes = new Uint8Array(arrayBuffer);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

async function captureClip(onLevel) {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
  const Ctx = window.AudioContext || window.webkitAudioContext;
  const ctx = new Ctx();
  const source = ctx.createMediaStreamSource(stream);
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 512;
  source.connect(analyser);
  const data = new Uint8Array(analyser.fftSize);
  const rec = new MediaRecorder(stream);
  const chunks = [];
  rec.ondataavailable = (event) => { if (event.data && event.data.size) chunks.push(event.data); };
  const stopped = new Promise((resolve) => { rec.onstop = resolve; });
  rec.start();

  let heardVoice = false;
  let lastVoiceAt = performance.now();
  const startedAt = performance.now();
  const silenceMs = Number(state.settings.commitMs) || DEFAULT_COMMIT_MS;

  await new Promise((resolve) => {
    const tick = () => {
      if (!state.autoOn) { resolve('stopped'); return; }
      analyser.getByteTimeDomainData(data);
      let peak = 0;
      for (let i = 0; i < data.length; i += 1) {
        const v = Math.abs(data[i] - 128);
        if (v > peak) peak = v;
      }
      const now = performance.now();
      if (peak > 12) { heardVoice = true; lastVoiceAt = now; if (onLevel) onLevel(peak); }
      if (heardVoice && now - lastVoiceAt > silenceMs) { resolve('silence'); return; }
      if (!heardVoice && now - startedAt > 2500) { resolve('nobody'); return; }
      if (now - startedAt > 15000) { resolve('max'); return; }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });

  try { rec.stop(); } catch { /* ignore */ }
  await stopped;
  stream.getTracks().forEach((track) => track.stop());
  try { ctx.close(); } catch { /* ignore */ }
  if (!heardVoice) return null;
  const blob = new Blob(chunks, { type: chunks[0] ? chunks[0].type : 'audio/webm' });
  const arrayBuffer = await blob.arrayBuffer();
  const audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  const decoded = await audioCtx.decodeAudioData(arrayBuffer.slice(0));
  try { audioCtx.close(); } catch { /* ignore */ }
  return encodeWav(decoded);
}

async function listenWithAudio() {
  if (!state.autoOn) return;
  setEar('ear', 'earDot', 'بسمعك… اتكلم', 'listen');
  let wav = null;
  try {
    wav = await captureClip();
  } catch (err) {
    /* Any failure at all - permission, no recorder, an exception - drops to the
       recogniser he already has, in the same tap, with no error on screen. */
    state.audioPathOff = true;
    autoListen();
    return;
  }
  if (!state.autoOn) return;
  if (!wav) { autoListen(); return; }   // nothing captured: the recogniser takes over
  const t0 = performance.now();
  const stopTick = waitTicker('ear', 'earDot', 'بسمع اللي قلته…');
  let heard = '';
  let dir = 'ar';
  try {
    const data = await postProxy({ mode: 'audio', audio: toBase64(wav), mime: 'audio/wav' });
    heard = String(data.heard || '').trim();
    dir = data.dir || scriptOf(heard) || 'ar';
  } catch (err) {
    stopTick();
    state.audioPathOff = true;
    autoListen();
    return;
  }
  stopTick();
  if (!heard) { autoListen(); return; }
  state.perf.sttMs = Math.round(performance.now() - t0);
  await runTurn(heard, dir, 'single', { heardFromAudio: true });
  if (state.autoOn && !state.audioPathOff) listenWithAudio();
  else if (state.autoOn) autoListen();
}

async function postProxy(body) {
  const payload = JSON.stringify(body);
  const useGet = payload.length < 2000 && !body.audio;
  const response = useGet
    ? await fetch(LLM_PROXY + '?p=' + encodeURIComponent(payload), { method: 'GET' })
    : await fetch(LLM_PROXY, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: payload });
  if (!response.ok) throw new Error('http ' + response.status);
  const data = await response.json();
  if (data && data.error) throw new Error(String(data.error));
  return data;
}

function withDeadline(promise, ms) {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => { if (!settled) { settled = true; resolve(null); } }, ms);
    promise.then((value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    }).catch(() => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(null);
    });
  });
}

/* «اللي سمعته» the moment the transcript lands, before the translation exists. */
function showHeard(text) {
  state.pendingHeard = text;
  const card = $('lastCard');
  if (!card) return;
  card.hidden = false;
  const flag = $('lastFlag');
  if (flag) flag.textContent = 'اللي سمعته';
  const dst = $('lastDst');
  if (dst) { dst.textContent = text; dst.dir = 'auto'; }
}

function showRetry(heard) {
  const card = $('lastCard');
  if (!card) return;
  card.hidden = false;
  const flag = $('lastFlag');
  if (flag) flag.textContent = 'لسه بيترجم';
  const dst = $('lastDst');
  if (dst) { dst.textContent = 'استنى ثانية… بجيب الترجمة'; dst.dir = 'auto'; }
  const tools = card.querySelector('.result-tools');
  if (tools && !$('retryBtn')) {
    const btn = document.createElement('button');
    btn.className = 'tool-btn';
    btn.id = 'retryBtn';
    btn.type = 'button';
    btn.textContent = 'جرّب تاني';
    btn.addEventListener('click', () => {
      btn.remove();
      if (state.pendingHeard) {
        const dir = scriptOf(state.pendingHeard) || 'ar';
        const to = dir === 'ar' ? 'fr' : 'ar';
        state.settings.pro = true;
        translateText(state.pendingHeard, dir, to).then((dst) => {
          const turn = { from: dir, to, src: state.pendingHeard, dst, at: Date.now(), heard: state.pendingHeard };
          state.last = turn;
          renderLastCard(turn);
          speak(dst, to, {});
        }).catch(() => { if ($('lastDst')) $('lastDst').textContent = 'لسه مش راضي، جرّب تاني بعد شوية.'; });
      }
    });
    tools.appendChild(btn);
  }
}

function clearRetry() {
  const btn = $('retryBtn');
  if (btn) btn.remove();
}

/* The card says when the phone had to speak instead of the model voice, and
   when nothing started at all, so a silent turn is never a mystery. */
function noteNoAudio(ear) {
  toast(ttsBudgetSpent()
    ? 'صوت الموديل خلص النهاردة ويرجع بكرة — دوس «اسمع تاني»'
    : 'الصوت مشتغلش — دوس «اسمع تاني»');
  if (ear) setEar(ear[0], ear[1], 'الصوت مشتغلش — دوس «اسمع تاني»', 'wait');
}

/* Chrome remembers a «Block» for the microphone forever, and then the recogniser
   dies without a word. Ask the permission state first, so a blocked mic becomes
   a clear card with the exact steps instead of a dead button. */
async function micPermission() {
  try {
    if (!navigator.permissions || !navigator.permissions.query) return 'unknown';
    const status = await navigator.permissions.query({ name: 'microphone' });
    return status.state;
  } catch { return 'unknown'; }
}
function showMicBlocked(btn) {
  if (btn) btn.classList.remove('is-listening');
  const banner = $('bannerMic');
  if (banner) {
    banner.hidden = false;
    banner.textContent = 'الميكروفون مقفول للتطبيق ده. دوس على علامة القفل اللي جنب العنوان في كروم ← الأذونات ← الميكروفون ← السماح، وبعدين اقفل الصفحة وافتحها تاني.';
  }
  setEar('ear', 'earDot', 'الميكروفون مقفول — اسمح بيه من علامة القفل وارجع دوس', 'error');
  toast('الميكروفون مقفول');
}

let lastProblemAt = 0;
function showProblem(message) {
  const now = Date.now();
  if (now - lastProblemAt < 4000) return;
  lastProblemAt = now;
  const banner = $('bannerMic');
  if (banner) {
    banner.hidden = false;
    banner.textContent = 'حصلت مشكلة: ' + String(message || '').slice(0, 120) + ' — دوس على الزرار تاني.';
  }
  toast('حصلت مشكلة — دوس تاني');
}

/* When the phone's own recogniser is dead, the app records the sentence and has
   the model write it down. It is the same turn from there on. */
async function listenFallback(langKey, btn) {
  if (!audioPathAvailable()) {
    setEar('ear', 'earDot', 'السماع مش شغال على المتصفح ده. افتح اللينك من Google Chrome.', 'error');
    if (btn) btn.classList.remove('is-listening');
    return;
  }
  state.autoOn = true;
  state.audioPathOff = false;
  let wav = null;
  try { wav = await captureClip(); } catch { wav = null; }
  state.autoOn = false;
  if (btn) btn.classList.remove('is-listening');
  if (!wav) { setEar('ear', 'earDot', 'مسمعتش حاجة. دوس واتكلم تاني', 'idle'); return; }
  const stopTick = waitTicker('ear', 'earDot', 'بسمع اللي قلته…');
  let heard = '';
  let dir = langKey;
  try {
    const data = await postProxy({ mode: 'audio', audio: toBase64(wav), mime: 'audio/wav' });
    heard = String(data.heard || '').trim();
    dir = data.dir || scriptOf(heard) || langKey;
  } catch {
    stopTick();
    setEar('ear', 'earDot', 'مقدرتش أسمع. جرّب تاني', 'error');
    return;
  }
  stopTick();
  if (!heard) { setEar('ear', 'earDot', 'مسمعتش حاجة. جرّب تاني', 'idle'); return; }
  await runTurn(heard, dir, 'single', { heardFromAudio: true });
}

/* The recogniser is no longer the thing the turn depends on: it runs beside the
   recorder, writes the words on screen while he speaks, and answers the turn the
   moment it has a final sentence. The recording is the guarantee behind it. */
function startRecogniser(langKey, handlers) {
  if (!SR) { handlers.onError('unsupported'); return { stop() { /* ignore */ } }; }
  const rec = new SR();
  rec.lang = LANGS[langKey].code;
  rec.continuous = true;
  rec.interimResults = true;
  rec.maxAlternatives = 1;
  let text = '';
  let stopped = false;
  rec.onresult = (event) => {
    if (stopped) return;
    let whole = '';
    for (let i = 0; i < event.results.length; i += 1) {
      whole += (event.results[i][0] ? event.results[i][0].transcript : '') + ' ';
    }
    whole = whole.trim();
    if (whole) text = whole;
    const last = event.results[event.results.length - 1];
    if (last && last.isFinal && text) { handlers.onFinal(text); return; }
    if (handlers.onInterim && text) handlers.onInterim(text);
  };
  rec.onerror = (event) => {
    const code = (event && event.error) || 'error';
    if (code === 'aborted' || code === 'no-speech') return;
    handlers.onError(code);
  };
  rec.onend = () => {
    if (stopped) return;
    /* It closed on its own with words we have not delivered yet: give them. */
    if (text && handlers.onFinal) handlers.onFinal(text);
    else if (handlers.onEnd) handlers.onEnd();
  };
  try { rec.start(); } catch { handlers.onError('start-failed'); }
  return { stop() { stopped = true; try { rec.abort(); } catch { /* ignore */ } } };
}

/* The turn is built on recording, not on the browser's speech recogniser: on a
   Samsung phone that recogniser gives no interim results, no end of speech and
   hangs. The microphone capture is reliable, and the proxy writes the transcript
   from the clip. */
function raceTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((resolve, reject) => setTimeout(() => reject(new Error(label || 'timeout')), ms))
  ]);
}

async function recordClip() {
  /* A microphone that never answers must not hold the turn: Chrome can leave
     getUserMedia pending when another app holds the mic. */
  const stream = await raceTimeout(
    navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } }),
    6000,
    'mic-timeout'
  );
  const Ctx = window.AudioContext || window.webkitAudioContext;
  const ctx = new Ctx();
  const source = ctx.createMediaStreamSource(stream);
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 512;
  source.connect(analyser);
  const data = new Uint8Array(analyser.fftSize);
  const rec = new MediaRecorder(stream);
  const chunks = [];
  rec.ondataavailable = (event) => { if (event.data && event.data.size) chunks.push(event.data); };
  const stopped = new Promise((resolve) => { rec.onstop = resolve; });
  rec.start();
  let speechSeen = false;
  let lastVoiceAt = 0;
  let reason = 'max';
  const startedAt = performance.now();
  await new Promise((resolve) => {
    let done = false;
    let loop = null;
    const finish = (why) => {
      if (done) return;
      done = true;
      reason = why;
      if (loop) { clearInterval(loop); loop = null; }
      resolve();
    };
    state.stopRecording = () => finish('button');
    const tick = () => {
      if (done) return;
      analyser.getByteTimeDomainData(data);
      let peak = 0;
      for (let i = 0; i < data.length; i += 1) {
        const v = Math.abs(data[i] - 128);
        if (v > peak) peak = v;
      }
      const now = performance.now();
      if (peak > 14) { speechSeen = true; lastVoiceAt = now; }
      const total = now - startedAt;
      /* He stopped talking: 0.9 s below the threshold ends the sentence. */
      if (speechSeen && now - lastVoiceAt > 900) { finish('silence'); return; }
      /* Nothing said at all: give up after four seconds instead of waiting. */
      if (!speechSeen && total > 4000) { finish('nobody'); return; }
      if (total > 12000) { finish('max'); return; }
    };
    /* A timer, not animation frames: a background tab stops the frames and the
       recording would never end. */
    loop = setInterval(tick, 50);
    tick();
    /* Belt and braces: nothing may keep the microphone open past 13 s. */
    setTimeout(() => finish('max'), 13000);
  });
  state.stopRecording = null;
  try { rec.stop(); } catch { /* ignore */ }
  await stopped;
  stream.getTracks().forEach((track) => track.stop());
  try { ctx.close(); } catch { /* ignore */ }
  if (!speechSeen) return { wav: null, reason };
  const blob = new Blob(chunks, { type: chunks[0] ? chunks[0].type : 'audio/webm' });
  const arrayBuffer = await blob.arrayBuffer();
  const decodeCtx = new (window.AudioContext || window.webkitAudioContext)();
  const decoded = await decodeCtx.decodeAudioData(arrayBuffer.slice(0));
  try { decodeCtx.close(); } catch { /* ignore */ }
  return { wav: encodeWav(decoded), reason };
}

async function recordAndTranslate(langKey, repair, btn) {
  if (!audioPathAvailable()) {
    setEar('ear', 'earDot', 'المتصفح ده مش بيسجل. افتح اللينك من Google Chrome.', 'error');
    if (btn) btn.classList.remove('is-listening');
    return;
  }
  state.listening = true;
  setEar('ear', 'earDot', 'بسمعك… اتكلم', 'listen');
  acquireWakeLock();

  /* Both start on the same tap: the recogniser writes the words on screen while
     he speaks, the recorder keeps the clip that is the guarantee. */
  let settled = false;
  let finalText = null;
  let finalResolve = null;
  const finalPromise = new Promise((resolve) => { finalResolve = resolve; });
  const speech = startRecogniser(langKey, {
    onInterim: (text) => { if (!settled) { showHeard(text); setEar('ear', 'earDot', 'بستنى لما تسكت…', 'wait'); } },
    onFinal: (text) => { if (!settled) { finalText = text; finalResolve(text); } },
    onError: () => { if (!settled) finalResolve(null); },
    onEnd: () => { if (!settled) finalResolve(null); }
  });

  let clipResult = null;
  let clipError = null;
  const clipPromise = recordClip().then(
    (r) => { clipResult = r; return r; },
    (err) => { clipError = err; return { wav: null, reason: 'error' }; }
  );

  const first = await Promise.race([
    finalPromise.then((text) => ({ kind: 'final', text })),
    clipPromise.then((r) => ({ kind: 'clip', r })),
    new Promise((resolve) => setTimeout(() => resolve({ kind: 'timeout' }), 15000))
  ]);
  if (first.kind === 'timeout') {
    settled = true;
    speech.stop();
    state.listening = false;
    if (btn) btn.classList.remove('is-listening');
    if (state.stopRecording) state.stopRecording();
    releaseWakeLock();
    setEar('ear', 'earDot', 'مقدرتش أسمع. اقفل الصفحة وافتحها تاني', 'error');
    return;
  }
  settled = true;
  speech.stop();
  state.listening = false;
  if (btn) btn.classList.remove('is-listening');
  if (state.stopRecording) state.stopRecording();

  let heard = '';
  if (first.kind === 'final' && first.text && first.text.trim()) {
    heard = first.text.trim();
    clipPromise.catch(() => {});
  } else {
    /* No words from the recogniser: the clip is transcribed instead. */
    const clip = first.kind === 'clip' ? first.r : (clipResult || await clipPromise);
    if (!clip || !clip.wav) {
      releaseWakeLock();
      const name = (clipError && clipError.name) || '';
      const message = (clipError && clipError.message) || '';
      /* A blocked microphone is not «مسمعتش»: say what to tap. */
      if (name === 'NotAllowedError' || name === 'SecurityError') { showMicBlocked(btn); return; }
      if (message === 'mic-timeout') {
        setEar('ear', 'earDot', 'الميكروفون مش بيرد. اقفل أي تطبيق تاني بيستخدمه وجرّب تاني.', 'error');
        return;
      }
      setEar('ear', 'earDot', clip && clip.reason === 'nobody' ? 'مسمعتش حاجة. دوس واتكلم تاني' : 'مسمعتش حاجة. جرّب تاني', 'idle');
      return;
    }
    const stopTick = waitTicker('ear', 'earDot', 'بسمع اللي قلته…');
    try {
      const data = await postProxy({ mode: 'audio', audio: toBase64(clip.wav), mime: 'audio/wav' });
      heard = String(data.heard || '').trim();
    } catch (err) {
      stopTick();
      releaseWakeLock();
      setEar('ear', 'earDot', 'مقدرتش أسمع الكلام. جرّب تاني', 'error');
      return;
    }
    stopTick();
  }
  releaseWakeLock();
  if (!heard) {
    setEar('ear', 'earDot', 'مسمعتش حاجة. جرّب تاني', 'idle');
    return;
  }
  const dir = scriptOf(heard) || langKey;
  showHeard(heard);
  await runTurn(heard, dir, 'single', { repair, heardFromAudio: true });
}

function audioPathAvailable() {
  return !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia && window.MediaRecorder && window.AudioContext);
}

function toggleAuto() {
  if (!$('btnAuto')) return;   // the auto button is gone; the two direction buttons are the app
  if (state.autoOn) { autoStop(); return; }
  if (!navigator.onLine) { setEar('ear', 'earDot', 'مفيش نت', 'error'); return; }
  $('bannerMic').hidden = true;
  acquireWakeLock();
  state.autoOn = true;
  state.autoLang = state.autoLang || 'ar';
  const btn = $('btnAuto');
  if (btn) btn.classList.add('is-listening');
  [$('btnAr'), $('btnFr'), $('btnRepair')].forEach((b) => { if (b) b.classList.remove('is-listening'); });
  if (audioPathAvailable() && !state.audioPathOff) listenWithAudio(); else autoListen();
}

async function startTurn(langKey, options = {}) {
  const repair = !!options.repair;
  const btn = repair ? $('btnRepair') : (langKey === 'ar' ? $('btnAr') : $('btnFr'));
  const allButtons = [$('btnAr'), $('btnFr'), $('btnRepair'), $('btnAuto')];
  if (state.autoOn) { state.autoOn = false; }

  /* The same button that starts the recording stops it and translates it. */
  if (state.listening && state.currentLang === langKey && state.repairMode === repair) {
    const stop = state.stopRecording;
    if (stop) stop();
    btn.classList.remove('is-listening');
    setEar('ear', 'earDot', 'وقفت، بجيب اللي قلته', 'wait');
    return;
  }
  if (!navigator.onLine) {
    setEar('ear', 'earDot', 'مفيش نت', 'error');
    return;
  }

  $('bannerMic').hidden = true;
  /* Open the audio path inside his tap, so the answer can speak itself later
     without another tap. */
  unlockAudio();
  state.currentLang = langKey;
  state.repairMode = repair;
  allButtons.forEach((b) => { if (b && b !== btn) b.classList.remove('is-listening'); });
  btn.classList.add('is-listening');
  await recordAndTranslate(langKey, repair, btn);
}

async function runTurn(text, from, mode, hooks = {}) {
  const ear = mode === 'conversation' ? ['earConv', 'earConvDot', 'earConvText'] : ['ear', 'earDot', 'earText'];
  const t0 = performance.now();
  const myTurn = ++state.turnSeq;
  const stillMine = () => myTurn === state.turnSeq;
  let turn;

  try {
    if (hooks.repair) {
      /* His own French, said the best he can. Two hops: first understand it in
         Arabic, then say it again as clean professional French. The middle step
         is what removes his broken wording instead of echoing it. */
      setEar(ear[0], ear[1], 'بفهم كلامك…', 'translate');
      if (LLM_PROXY && state.settings.pro) {
        const fixed = await llmTranslate(text, 'fr', 'fr', 'repair');
        turn = { from: 'fr', to: 'fr', src: text, dst: fixed.text, meaning: fixed.meaning, at: Date.now(), mode: 'repair' };
      } else {
        const arabic = await translateText(text, 'fr', 'ar');
        setEar(ear[0], ear[1], 'بظبط الفرنساوي…', 'translate');
        const french = await translateText(arabic, 'ar', 'fr');
        turn = { from: 'fr', to: 'fr', src: text, dst: french, meaning: arabic, at: Date.now(), mode: 'repair' };
      }
    } else {
      const to = LANGS[from].other;
      const stopTick = waitTicker(ear[0], ear[1], 'بترجم…');
      const modelStart = performance.now();
      const work = translateText(text, from, to);
      let translated = await withDeadline(work, 4000);
      if (!translated) {
        /* It may be a heartbeat late. A second and a bit of grace turns a false
           "it is late" into the answer he was waiting for anyway. */
        translated = await withDeadline(work, 1200);
      }
      state.perf.modelMs = Math.round(performance.now() - modelStart);
      stopTick();
      if (!translated) {
        /* Past four seconds: keep waiting in the background and show the answer
           the moment it lands. He never has to tap anything. */
        if (!stillMine()) return null;
        showRetry(text);
        setEar(ear[0], ear[1], 'لسه بترجم…', 'wait');
        work.then((late) => {
          if (!late || !stillMine()) return;
          const lateTurn = { from, to, src: text, dst: late, at: Date.now(), mode, heard: hooks.heardFromAudio ? text : '', fallback: state.lastFallback === true };
          clearRetry();
          addTurn(lateTurn);
          state.last = lateTurn;
          renderLastCard(lateTurn);
          $('btnShowText').hidden = false;
          state.lastTiming = {
            commitMs: Number(state.settings.commitMs) || DEFAULT_COMMIT_MS,
            translateMs: Math.round(performance.now() - t0),
            voiceStartMs: null,
            from, to, at: Date.now()
          };
          renderDiagnostics();
          if (state.settings.autoSpeak && !state.settings.editBeforeSpeak) {
            setEar(ear[0], ear[1], 'بتكلم…', 'speak');
            speak(lateTurn.dst, lateTurn.to, {}).then((res) => {
              if (!res || !res.startedAt) noteNoAudio(ear);
              if (stillMine()) setEar(ear[0], ear[1], 'جاهز', 'idle');
            }).catch(() => {});
          } else if (stillMine()) {
            setEar(ear[0], ear[1], 'جاهز', 'idle');
          }
        }).catch(() => {
          if (stillMine()) setEar(ear[0], ear[1], 'الترجمة مش راضية تيجي، دوس «جرّب تاني»', 'error');
        });
        if (hooks.onFail) hooks.onFail(new Error('slow'));
        return null;
      }
      turn = { from, to, src: text, dst: translated, at: Date.now(), mode, heard: hooks.heardFromAudio ? text : '', fallback: state.lastFallback === true };
    }
  } catch (err) {
    if (stillMine()) setEar(ear[0], ear[1], translationErrorMessage(err), 'error');
    if (hooks.onFail) hooks.onFail(err);
    return null;
  }

  const t1 = performance.now();
  addTurn(turn);
  state.last = turn;
  renderLastCard(turn);
  $('btnShowText').hidden = false;
  if (mode === 'conversation') {
    $('btnShowConvText').hidden = false;
    renderConversationTurn(turn);
  }

  let voiceStart = null;
  if (state.settings.editBeforeSpeak && mode === 'single') {
    setEar(ear[0], ear[1], 'جاهز، شوف النص', 'idle');
    openTextSheet(true);
  } else if (state.settings.autoSpeak) {
    setEar(ear[0], ear[1], 'بتكلم…', 'speak');
    const res = await speak(turn.dst, turn.to, {});
    voiceStart = res.startedAt ? Math.round(res.startedAt - t0) : null;
    if (!res.startedAt) noteNoAudio(ear);
  } else if (state.settings.autoSpeak === false && !state.soundHintShown) {
    state.soundHintShown = true;
    toast('الصوت مقفول — دوس «اسمع تاني» تحت الترجمة');
  }

  state.lastTiming = {
    commitMs: Number(state.settings.commitMs) || DEFAULT_COMMIT_MS,
    translateMs: Math.round(t1 - t0),
    voiceStartMs: voiceStart,
    from: turn.from, to: turn.to, at: Date.now()
  };
  renderDiagnostics();
  /* He may already be speaking the next sentence. A finished turn must never
     paint over the status of the one he is on. */
  if (stillMine()) setEar(ear[0], ear[1], 'جاهز', 'idle');
  return turn;
}

/* ---------------- text sheet (hidden by default) ---------------- */
function openTextSheet(edit) {
  if (!state.last) return;
  const turn = state.last;
  const repair = turn.mode === 'repair';
  $('chipSrc').textContent = repair ? 'اللي قلته' : LANGS[turn.from].label;
  $('chipTgt').textContent = repair ? 'الفرنسي المظبوط' : LANGS[turn.to].label;
  const meaningRow = $('meaningRow');
  if (meaningRow) {
    meaningRow.hidden = !repair;
    if (repair) $('meaningText').textContent = turn.meaning || '';
  }
  const heardRow = $('heardRow');
  if (heardRow) {
    const heard = turn.heard || '';
    heardRow.hidden = !heard;
    if (heard) $('heardText').textContent = heard;
  }
  $('srcText').textContent = turn.src;
  $('tgtText').textContent = turn.dst;
  $('tgtText').hidden = false;
  $('tgtEdit').hidden = true;
  $('editHint').hidden = true;
  $('btnSpeakEdit').hidden = true;
  $('btnEdit').hidden = false;
  $('dlgText').showModal();
  if (edit) setTimeout(() => $('btnEdit').click(), 60);
}

function openEditor() {
  if (!state.last) return;
  $('tgtText').hidden = true;
  $('tgtEdit').hidden = false;
  $('tgtEdit').value = state.last.dst;
  $('editHint').hidden = false;
  $('btnSpeakEdit').hidden = false;
  $('btnEdit').hidden = true;
  $('tgtEdit').focus();
}

/* ---------------- conversation ---------------- */
function convEar(text, kind) { setEar('earConv', 'earConvDot', text, kind); }

function startConversation() {
  if (!SR) { convEar(recognitionMessage('unsupported'), 'error'); return; }
  if (!navigator.onLine) { convEar('مفيش نت', 'error'); return; }
  state.conv.active = true;
  state.conv.paused = false;
  state.conv.lastLang = 'fr';
  acquireWakeLock();
  state.current = { id: 's' + Date.now(), at: Date.now(), mode: 'conversation', turns: [] };
  state.sessions.unshift(state.current);
  persistHistory();
  $('btnConvStart').hidden = true;
  $('btnConvPause').hidden = false;
  $('btnConvEnd').hidden = false;
  $('btnConvPause').textContent = 'وقّف شوية';
  $('convTurns').innerHTML = '';
  $('convTurns').hidden = true;
  state.conv.showText = false;
  $('btnShowConvText').hidden = true;
  listenConversationTurn();
}

function listenConversationTurn() {
  if (!state.conv.active || state.conv.paused) return;
  const langKey = LANGS[state.conv.lastLang].other;
  convEar(langKey === 'ar' ? 'بسمعك… اتكلم عربي' : 'بسمعك… اتكلم فرنسي', 'listen');

  startListening(langKey, {
    onInterim: () => { convEar('بستنى لما تسكت…', 'wait'); },
    onFinal: async (text) => {
      if (!state.conv.active) return;
      if (!text) { retryConversationTurn('مسمعتش حاجة'); return; }

      let from = langKey;
      const detected = scriptOf(text);
      if (detected && detected !== langKey) {
        const otherCount = (text.match(detected === 'ar' ? /[\u0600-\u06FF]/g : /[A-Za-zÀ-ÖØ-öø-ÿ]/g) || []).length;
        const thisCount = (text.match(langKey === 'ar' ? /[\u0600-\u06FF]/g : /[A-Za-zÀ-ÖØ-öø-ÿ]/g) || []).length;
        if (otherCount >= 3 && thisCount < 2) from = detected;
      }

      const turn = await runTurn(text, from, 'conversation');
      if (!turn) { retryConversationTurn('الترجمة مش راضية تيجي'); return; }
      state.conv.lastLang = turn.from;
      if (state.conv.active && !state.conv.paused) {
        convEar('جاهز للسطر اللي بعده', 'idle');
        setTimeout(() => listenConversationTurn(), 500);
      }
    },
    onError: (code) => {
      if (!state.conv.active) return;
      convEar(recognitionMessage(code), 'error');
      showMicBanner(code);
      if (code === 'no-speech' || code === 'aborted') setTimeout(() => listenConversationTurn(), 600);
      else pauseConversation(true);
    },
    onEnd: () => {
      if (state.conv.active && !state.conv.paused) setTimeout(() => listenConversationTurn(), 500);
    }
  });
}

function retryConversationTurn(message) {
  convEar(message, 'error');
  if (state.conv.active && !state.conv.paused) setTimeout(() => listenConversationTurn(), 600);
}

function renderConversationTurn(turn) {
  const row = document.createElement('div');
  row.className = 'turn' + (turn.from === 'fr' ? ' fr' : '');

  const head = document.createElement('div');
  head.className = 'turn-head';
  const who = document.createElement('span');
  who.className = 'turn-who';
  who.textContent = turn.from === 'ar' ? 'أنا · عربي' : 'العميل · فرنسي';
  head.appendChild(who);

  const tools = document.createElement('div');
  tools.className = 'turn-tools';
  const replay = document.createElement('button');
  replay.className = 'mini';
  replay.type = 'button';
  replay.textContent = 'سمّعني';
  replay.addEventListener('click', () => speak(turn.dst, turn.to, {}));
  const copy = document.createElement('button');
  copy.className = 'mini';
  copy.type = 'button';
  copy.textContent = 'انسخ';
  copy.addEventListener('click', () => copyText(turn.dst));
  tools.append(replay, copy);
  head.appendChild(tools);

  const src = document.createElement('p');
  src.className = 'turn-src';
  src.dir = 'auto';
  src.textContent = turn.src;

  const dst = document.createElement('p');
  dst.className = 'turn-dst';
  dst.dir = 'auto';
  dst.textContent = turn.dst;

  row.append(head, src, dst);
  $('convTurns').appendChild(row);
}

function pauseConversation(silent) {
  state.conv.paused = true;
  stopRecognition();
  $('btnConvPause').textContent = 'كمّل';
  if (!silent) convEar('واقف', 'idle');
}
function resumeConversation() {
  state.conv.paused = false;
  $('btnConvPause').textContent = 'وقّف شوية';
  listenConversationTurn();
}
function endConversation() {
  state.conv.active = false;
  state.conv.paused = false;
  stopRecognition();
  releaseWakeLock();
  $('btnConvStart').hidden = false;
  $('btnConvPause').hidden = true;
  $('btnConvEnd').hidden = true;
  const count = state.current && state.current.turns ? state.current.turns.length : 0;
  convEar(count ? 'خلصنا، الكلام في السجل' : 'خلصنا', 'idle');
  state.current = null;
  renderHistory();
}

/* ---------------- views ---------------- */
function setView(view) {
  state.view = view;
  ['translate', 'conv', 'history'].forEach((name) => {
    const section = $('view' + name.charAt(0).toUpperCase() + name.slice(1));
    if (section) section.hidden = name !== view;
  });
  document.querySelectorAll('.tab').forEach((tab) => {
    tab.classList.toggle('is-active', tab.dataset.view === view);
  });
  if (view !== 'conv' && state.conv.active) pauseConversation(true);
  if (view === 'history') renderHistory();
}

/* ---------------- diagnostics ---------------- */
function renderDiagnostics() {
  const box = $('diag');
  if (!box) return;
  const t = state.lastTiming;
  const timing = t
    ? (t.voiceStartMs === null
      ? 'آخر مرة: استنى سكوت ' + (t.commitMs / 1000).toFixed(2) + ' ث · ترجمة ' + (t.translateMs / 1000).toFixed(2) + ' ث · مفيش صوت'
      : 'آخر مرة: استنى سكوت ' + (t.commitMs / 1000).toFixed(2) + ' ث · ترجمة ' + (t.translateMs / 1000).toFixed(2) + ' ث · الصوت بدأ بعد ' + (t.voiceStartMs / 1000).toFixed(2) + ' ث من آخر كلمة')
    : 'آخر مرة: لسه';
  const lines = [
    'الإصدار: ' + BUILD,
    'السماع: ' + (SR ? 'شغال' : 'مش شغال في المتصفح ده'),
    'أصوات الموبايل: فرنساوي ' + state.voices.fr.length + ' · عربي ' + state.voices.ar.length + (egyptianVoice(state.voices.ar) ? ' · فيه صوت مصري' : ' · مفيش صوت مصري'),
    'المحرك: ' + (LLM_PROXY ? ('موديل لغوي · ' + (state.lastModel || 'Gemini')) : 'مترجم جوجل المجاني'),
    'آخر خدمة ترجمة: ' + (state.lastProvider || 'لسه'),
    'زمن الموديل: ' + (state.perf.modelMs ? state.perf.modelMs + ' ms' : '—'),
    'زمن الصوت: ' + (state.perf.ttsMs ? state.perf.ttsMs + ' ms' : '—'),
    'الصوت المستخدم: ' + (state.lastVoice || 'صوت الموبايل'),
    timing,
    'النت: ' + (navigator.onLine ? 'متصل' : 'مقطوع'),
    'آمن https: ' + (window.isSecureContext ? 'أيوه' : 'لأ')
  ];
  box.textContent = lines.join('\n');
}

/* ---------------- wiring ---------------- */
function syncSoundButton() {
  const button = $('btnSound');
  if (!button) return;
  const on = !!state.settings.autoSpeak;
  button.setAttribute('aria-pressed', on ? 'true' : 'false');
  $('icoSoundOn').hidden = !on;
  $('icoSoundOff').hidden = on;
}

function updateConnection() {
  $('bannerOffline').hidden = navigator.onLine;
  renderDiagnostics();
}

function checkEnvironment() {
  const banner = $('bannerUnsupported');
  const ua = navigator.userAgent || '';
  const inApp = /(FBAN|FBAV|Instagram|Line\/|WhatsApp|Telegram|Snapchat)/i.test(ua);
  if (inApp) {
    banner.hidden = false;
    banner.textContent = 'انت فاتح اللينك من جوه تطبيق تاني، والميكروفون مش هيشتغل هنا. انسخ اللينك وافتحه من Google Chrome.';
  } else if (!SR) {
    banner.hidden = false;
    banner.textContent = 'المتصفح ده مش بيعرف يسمع. افتح اللينك من Google Chrome على أندرويد عشان الميكروفون يشتغل.';
  }
  updateConnection();
}

function bind() {
  if ($('btnAr')) $('btnAr').addEventListener('click', () => startTurn('ar'));
  if ($('btnFr')) $('btnFr').addEventListener('click', () => startTurn('fr'));
  $('btnRepair').addEventListener('click', () => startTurn('fr', { repair: true }));

  $('btnShowText').addEventListener('click', () => openTextSheet(false));
  $('btnCloseText').addEventListener('click', () => $('dlgText').close());

  $('btnReplay').addEventListener('click', () => { if (state.last) speak(state.last.dst, state.last.to, {}); });
  $('btnSlow').addEventListener('click', () => { if (state.last) speak(state.last.dst, state.last.to, { slow: true }); });
  $('btnCopyTgt').addEventListener('click', () => { if (state.last) copyText(state.last.dst); });
  $('btnCopySrc').addEventListener('click', () => { if (state.last) copyText(state.last.src); });
  $('btnEdit').addEventListener('click', openEditor);
  $('btnSpeakEdit').addEventListener('click', async () => {
    if (!state.last) return;
    const edited = $('tgtEdit').value.trim();
    if (!edited) { toast('اكتب الترجمة الأول'); return; }
    state.last.dst = edited;
    $('tgtText').textContent = edited;
    $('tgtText').hidden = false;
    $('tgtEdit').hidden = true;
    $('editHint').hidden = true;
    $('btnSpeakEdit').hidden = true;
    $('btnEdit').hidden = false;
    if (state.current && state.current.turns.length) {
      const turn = state.current.turns[state.current.turns.length - 1];
      if (!turn.dstOriginal) turn.dstOriginal = turn.dst;
      turn.dst = edited;
      persistHistory();
      renderHistory();
    }
    await speak(edited, state.last.to, {});
  });

  /* the conversation screen was removed: one button does that job now */

  $('btnClearHistory').addEventListener('click', () => {
    state.sessions = [];
    state.current = null;
    persistHistory();
    renderHistory();
    toast('السجل اتمسح');
  });

  document.querySelectorAll('.tab').forEach((tab) => {
    tab.addEventListener('click', () => setView(tab.dataset.view));
  });

  $('btnSound').addEventListener('click', () => {
    state.settings.autoSpeak = !state.settings.autoSpeak;
    saveSettings();
    syncSoundButton();
    if (!state.settings.autoSpeak) { try { window.speechSynthesis.cancel(); } catch { /* ignore */ } }
    toast(state.settings.autoSpeak ? 'الصوت شغال' : 'الصوت مقفول');
  });

  $('btnSettings').addEventListener('click', () => {
    renderDiagnostics();
    $('dlgSettings').showModal();
  });

  const toggles = { setAutoSpeak: 'autoSpeak', setEditBefore: 'editBeforeSpeak', setSlow: 'slow', setBig: 'bigText', setGlossary: 'glossary', setPro: 'pro' };
  Object.entries(toggles).forEach(([id, key]) => {
    const el = $(id);
    if (!el) return;
    el.addEventListener('change', (event) => {
      state.settings[key] = event.target.checked;
      saveSettings();
      if (key === 'autoSpeak') syncSoundButton();
    });
  });
  $('setCommit').addEventListener('change', (event) => { state.settings.commitMs = Number(event.target.value) || DEFAULT_COMMIT_MS; saveSettings(); });
  /* One voice, so there is nothing to choose here. */
  state.settings.frVoice = '';
  state.settings.arVoice = '';

  window.addEventListener('online', updateConnection);
  window.addEventListener('offline', updateConnection);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      stopRecognition();
      if (state.stopRecording) state.stopRecording();
    }
    else if (state.conv.active && !state.conv.paused) acquireWakeLock();
  });
}

function warmUp() {
  /* Opens DNS + TLS to the translation host so the first real sentence is not
     paying for a cold connection. */
  try {
    fetch('https://translate.googleapis.com/translate_a/single?client=gtx&sl=ar&tl=fr&dt=t&q=' + encodeURIComponent('مرحبا'), { mode: 'cors' }).catch(() => {});
  } catch { /* ignore */ }
}

/* A tab left open keeps running the copy it loaded. This watches the shell cache
   name and reloads the page the moment a new build is published. */
let reloadingForBuild = false;
async function checkBuild() {
  if (reloadingForBuild || !navigator.onLine) return;
  try {
    const text = await fetch('sw.js?build=' + Date.now(), { cache: 'no-store' }).then((r) => r.text());
    const found = (text.match(/mon-traducteur-v\d+/) || [])[0];
    if (found && found !== SW_BUILD) {
      reloadingForBuild = true;
      toast('فيه نسخة جديدة، بجدد الصفحة');
      setTimeout(() => { try { location.reload(); } catch { /* ignore */ } }, 900);
    }
  } catch { /* offline or blocked: try again later */ }
}

function init() {
  window.addEventListener('error', (event) => { showProblem((event && event.message) || 'خطأ'); });
  window.addEventListener('unhandledrejection', (event) => {
    const reason = event && event.reason;
    showProblem((reason && reason.message) || String(reason || 'خطأ'));
  });
  loadSettings();
  loadHistory();
  bind();
  syncSoundButton();
  checkEnvironment();
  refreshVoices();
  if ('speechSynthesis' in window) {
    window.speechSynthesis.onvoiceschanged = refreshVoices;
    setTimeout(refreshVoices, 600);
    setTimeout(refreshVoices, 1800);
  }
  setView('translate');
  setEar('ear', 'earDot', 'جاهز', 'idle');
  setEar('earConv', 'earConvDot', 'مستني', 'idle');
  warmUp();
  checkBuild();
  setInterval(checkBuild, 45000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) checkBuild(); });
  if ('serviceWorker' in navigator) {
    const hadController = !!navigator.serviceWorker.controller;
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('sw.js').then((reg) => {
        /* Ask for the new worker at once instead of on the browser's own
           schedule, and take it over, so a new build can never sit behind an old
           one on his phone. */
        try { reg.update(); } catch { /* ignore */ }
        reg.addEventListener('updatefound', () => {
          const worker = reg.installing;
          if (!worker) return;
          worker.addEventListener('statechange', () => {
            if (worker.state === 'installed' && navigator.serviceWorker.controller) {
              try { worker.postMessage({ type: 'SKIP_WAITING' }); } catch { /* ignore */ }
            }
          });
        });
      }).catch(() => { /* offline shell is optional */ });
      let swapped = false;
      navigator.serviceWorker.addEventListener('controllerchange', () => {
        /* Only a replacement is worth a reload; the first install is not. */
        if (swapped || !hadController) return;
        swapped = true;
        try { location.reload(); } catch { /* ignore */ }
      });
    });
  }
}

/* Handy for the diagnostics panel and for testing the same code paths. */
/* Keep the proxy warm so the first sentence of the day does not pay a cold start. */
function warmProxy() {
  if (!LLM_PROXY || !navigator.onLine) return;
  fetch(LLM_PROXY + '?warm=1', { method: 'GET', cache: 'no-store' }).catch(() => {});
}
loadPhraseCache();
warmProxy();
setInterval(() => { if (document.visibilityState === 'visible') warmProxy(); }, 90000);

window.MT = { state, translateText, scriptOf, toggleAuto, cleanTranslation, llmTranslate, get LLM_PROXY() { return LLM_PROXY; }, runTurn, speak, applyFrenchTerms, applyPlaces, polishFrench, applyRegister, splitFormula };

init();
