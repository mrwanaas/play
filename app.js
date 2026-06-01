// ============================================================
// SHARED GAME LOGIC - Simplified & Reliable
// ============================================================

const ARABIC_LETTERS = ['أ','ب','ت','ث','ج','ح','خ','د','ذ','ر','ز','س','ش','ص','ض','ط','ظ','ع','غ','ف','ق','ك','ل','م','ن','هـ','و','ي'];

// Letter → Firebase key (no special chars in keys)
const LETTER_TO_KEY = {
  'أ':'alef','ب':'ba','ت':'ta','ث':'tha','ج':'jeem','ح':'ha','خ':'kha','د':'dal',
  'ذ':'dhal','ر':'ra','ز':'zay','س':'seen','ش':'sheen','ص':'sad','ض':'dad',
  'ط':'taa','ظ':'dha','ع':'ayn','غ':'ghayn','ف':'fa','ق':'qaf','ك':'kaf',
  'ل':'lam','م':'meem','ن':'noon','هـ':'haa','و':'waw','ي':'ya'
};
const KEY_TO_LETTER = Object.fromEntries(Object.entries(LETTER_TO_KEY).map(([l,k])=>[k,l]));

function letterKey(l) { return LETTER_TO_KEY[l] || l; }

// ============================================================
// FIREBASE INIT
// ============================================================
let _db = null;
let _fb = null;

let firebaseInitialized = false;
let firebaseInitError = null;

async function initFirebase() {
  return new Promise((resolve) => {
    try {
      if (!window._firebaseApp || !window._firebaseDB) {
        throw new Error("Firebase modules not loaded yet – check script order");
      }
      const { initializeApp } = window._firebaseApp;
      const fbdb = window._firebaseDB;
      const app = initializeApp(FIREBASE_CONFIG);
      _db = fbdb.getDatabase(app);
      _fb = fbdb;
      firebaseInitialized = true;
      console.log("✅ Firebase initialized successfully");
      resolve(true);
    } catch (e) {
      console.error("❌ Firebase init error:", e);
      firebaseInitError = e.message;
      resolve(false);
    }
  });
}

function db() { return _db; }

function dbRef(path) {
  return _fb.ref(_db, path);
}

function roomPath(code) { return `rooms/${code}`; }

// ============================================================
// ROOM OPERATIONS
// ============================================================
async function createRoom(code, judgeName) {
  const letters = {};
  ARABIC_LETTERS.forEach(l => { letters[letterKey(l)] = { letter: l, owner: null }; });

  const state = {
    code,
    status: 'lobby',
    judge: judgeName,
    teams: { red: { score: 0, players: {} }, blue: { score: 0, players: {} } },
    letters,
    question: null,
    round: {
      phase: 'idle',       // idle | question_ready | active | buzzed | answered
      activeTeam: null,
      timerEnd: null,
      buzzedBy: null,
      buzzedTeam: null,
      playerAnswer: null,
      firstPassDone: false
    },
    createdAt: Date.now()
  };

  await _fb.set(dbRef(roomPath(code)), state);
  return state;
}

async function roomExists(code) {
  const snap = await _fb.get(dbRef(roomPath(code)));
  return snap.exists();
}

async function getRoom(code) {
  const snap = await _fb.get(dbRef(roomPath(code)));
  return snap.exists() ? snap.val() : null;
}

function watchRoom(code, cb) {
  return _fb.onValue(dbRef(roomPath(code)), snap => {
    if (snap.exists()) cb(snap.val());
  });
}

async function dbUpdate(path, data) {
  await _fb.update(dbRef(path), data);
}

async function dbSet(path, data) {
  await _fb.set(dbRef(path), data);
}

// Player join
async function joinTeam(code, team, name, pid) {
  await dbSet(`${roomPath(code)}/teams/${team}/players/${pid}`, { name, online: true, joinedAt: Date.now() });
}

// Judge sets a question
async function setQuestion(code, q) {
  await dbSet(`${roomPath(code)}/question`, q);
  await dbSet(`${roomPath(code)}/round`, {
    phase: 'question_ready',
    activeTeam: null,
    timerEnd: null,
    buzzedBy: null,
    buzzedTeam: null,
    playerAnswer: null,
    firstPassDone: false
  });
}

// Judge starts timer for a team
async function startRound(code, team) {
  const timerEnd = Date.now() + 10000;
  await dbSet(`${roomPath(code)}/round`, {
    phase: 'active',
    activeTeam: team,
    timerEnd,
    buzzedBy: null,
    buzzedTeam: null,
    playerAnswer: null,
    firstPassDone: false
  });
}

// Pass to other team
async function passToTeam(code, team) {
  const timerEnd = Date.now() + 10000;
  await dbSet(`${roomPath(code)}/round`, {
    phase: 'active',
    activeTeam: team,
    timerEnd,
    buzzedBy: null,
    buzzedTeam: null,
    playerAnswer: null,
    firstPassDone: true
  });
}

// Player buzzes in
async function buzzIn(code, playerName, team) {
  // Only update if still active (no one buzzed yet)
  const snap = await _fb.get(dbRef(`${roomPath(code)}/round`));
  const round = snap.val();
  if (!round || round.phase !== 'active' || round.buzzedBy) return false;
  await dbSet(`${roomPath(code)}/round`, {
    ...round,
    phase: 'buzzed',
    buzzedBy: playerName,
    buzzedTeam: team,
    timerEnd: null
  });
  return true;
}

// Player submits answer
async function submitAnswer(code, answer) {
  await dbUpdate(`${roomPath(code)}/round`, { phase: 'answered', playerAnswer: answer });
}

// Judge marks correct
async function markCorrect(code, letter, team) {
  const key = letterKey(letter);
  await dbSet(`${roomPath(code)}/letters/${key}`, { letter, owner: team });
  // Recount score
  const snap = await _fb.get(dbRef(`${roomPath(code)}/letters`));
  const letters = snap.val() || {};
  const score = Object.values(letters).filter(l => l.owner === team).length;
  await dbSet(`${roomPath(code)}/teams/${team}/score`, score);
  await clearRound(code);
}

// Judge skips / marks wrong → clear round
async function clearRound(code) {
  await dbSet(`${roomPath(code)}/question`, null);
  await dbSet(`${roomPath(code)}/round`, {
    phase: 'idle', activeTeam: null, timerEnd: null,
    buzzedBy: null, buzzedTeam: null, playerAnswer: null, firstPassDone: false
  });
}

async function endGame(code) {
  await dbUpdate(`${roomPath(code)}`, { status: 'ended' });
  await clearRound(code);
}

// ============================================================
// SOUND (Web Audio API)
// ============================================================
let _actx = null;
function actx() {
  if (!_actx) try { _actx = new (window.AudioContext || window.webkitAudioContext)(); } catch(e) {}
  return _actx;
}
function beep(freq, dur, type='sine', vol=0.3) {
  try {
    const c = actx(); if (!c) return;
    const o = c.createOscillator(), g = c.createGain();
    o.connect(g); g.connect(c.destination);
    o.frequency.value = freq; o.type = type;
    g.gain.setValueAtTime(vol, c.currentTime);
    g.gain.exponentialRampToValueAtTime(0.001, c.currentTime + dur);
    o.start(); o.stop(c.currentTime + dur);
  } catch(e){}
}
function soundBuzz() { beep(180,0.25,'sawtooth',0.4); setTimeout(()=>beep(140,0.3,'sawtooth',0.3),100); }
function soundTick() { beep(900,0.04,'square',0.15); }
function soundCorrect() { [523,659,784,1047].forEach((f,i)=>setTimeout(()=>beep(f,0.18),i*130)); }
function soundWrong() { beep(180,0.5,'sawtooth',0.3); }
function soundStart() { beep(440,0.1); setTimeout(()=>beep(550,0.15),120); }

// ============================================================
// TOAST
// ============================================================
function toast(msg, type='info', dur=3000) {
  let c = document.getElementById('toasts');
  if (!c) { c = document.createElement('div'); c.id='toasts'; document.body.appendChild(c); }
  const t = document.createElement('div');
  t.className = `toast toast-${type}`;
  t.textContent = msg;
  c.appendChild(t);
  requestAnimationFrame(()=>t.classList.add('show'));
  setTimeout(()=>{ t.classList.remove('show'); setTimeout(()=>t.remove(),300); }, dur);
}

// ============================================================
// LETTERS GRID
// ============================================================
function renderLetters(containerId, lettersData, highlightLetter=null) {
  const el = document.getElementById(containerId);
  if (!el) return;
  el.innerHTML = '';
  ARABIC_LETTERS.forEach(letter => {
    const key = letterKey(letter);
    const data = lettersData?.[key];
    const owner = data?.owner || null;
    const div = document.createElement('div');
    div.className = 'lcell';
    if (owner) div.classList.add(owner === 'red' ? 'owned-red' : 'owned-blue');
    if (highlightLetter === letter) div.classList.add('highlighted');
    div.textContent = letter;
    el.appendChild(div);
  });
}

// ============================================================
// LOCAL STORAGE
// ============================================================
function lsGet(k) { try { return JSON.parse(localStorage.getItem('hlw_'+k)); } catch(e){ return null; } }
function lsSet(k,v) { try { localStorage.setItem('hlw_'+k, JSON.stringify(v)); } catch(e){} }

// ============================================================
// UTILS
// ============================================================
function urlParam(n) { return new URLSearchParams(location.search).get(n); }
function makeUrl(page, params={}) {
  const u = new URL(page, location.href);
  Object.entries(params).forEach(([k,v])=>u.searchParams.set(k,v));
  return u.toString();
}
function genId() { return 'p_'+Date.now()+'_'+Math.random().toString(36).substr(2,6); }
function genCode() { return Math.floor(100000+Math.random()*900000).toString(); }
function isValidCode(c) { return /^\d{6}$/.test(c?.trim()); }
function timeLeft(end) { return Math.max(0, Math.ceil((end - Date.now())/1000)); }
function showEl(...ids) { ids.forEach(id=>{ const el=document.getElementById(id); if(el) el.style.display=''; }); }
function hideEl(...ids) { ids.forEach(id=>{ const el=document.getElementById(id); if(el) el.style.display='none'; }); }

// Expose internals for inline scripts that need direct access
function getDB() { return _db; }
function getFB() { return _fb; }
