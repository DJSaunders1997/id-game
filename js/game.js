// ============================================================
//  LOCAL STORAGE
// ============================================================
function loadPlayers() {
  try { return JSON.parse(localStorage.getItem('rg_players')) || []; } catch { return []; }
}
function savePlayers(players) {
  localStorage.setItem('rg_players', JSON.stringify(players));
}
function loadCustomPrompts() {
  try { return JSON.parse(localStorage.getItem('rg_custom_prompts')) || []; } catch { return []; }
}
function saveCustomPrompts(prompts) {
  localStorage.setItem('rg_custom_prompts', JSON.stringify(prompts));
}

// ============================================================
//  GAME STATE
// ============================================================
let state = {
  players: loadPlayers(),
  customPrompts: [],            // [ { text, creator } ]
  activeCategories: ['standard'],
  totalRounds: 2,               // 1 round = everyone ranks once
  timerSeconds: 120,
  networkMode: 'local',         // 'local', 'host', 'client'
  peerMap: {},                  // playerName -> peerId
  playMode: 'digital',          // 'digital' or 'physical'
  pickCount: 3,                 // how many prompts the ranker picks from
  guessOptionCount: 4,          // how many options each guesser sees (1 correct + N-1 decoys)
  cardReplace: 'used',          // 'used' = only remove picked card, 'all' = replace all shown cards
  // Physical mode only
  showRankingOnPhone: false,    // show ranking on guess screen in physical mode
  rankerEntersGuesses: true,    // ranker enters guesses for all players (keeps phone)
  currentRound: 0,
  currentTurnInRound: 0,
  rankerIndex: 0,
  currentPrompt: '',
  currentPromptCreator: null,
  currentRanking: [],
  decoyPrompts: [],
  guesses: {},
  scores: {},
  roundScores: {},
  usedPrompts: [],
  promptPool: [],
  submitPlayerIndex: 0,
  playerSubmittedThisRound: [],
  streaks: {},
  guessTimestamps: {},
  usedCustomPrompts: [],
  promptVotes: {},
  currentGuessOptions: [],      // authoritative options for this turn (host)
  _decoyForPrompt: null,        // prompt the current decoys were built for
  _turnId: 0,                   // increments each turn; stale timers check it
  _pickDone: false,             // once-guards, reset per turn
  _rankingDone: false,
  _resultsDone: false,
  _advanceDone: false,
  _gameOverDone: false,
  _finalShown: false,
  _guessExpiryTimer: null,      // host authoritative guess-expiry timeout
  _guessDeadline: 0,
  _guessedPlayers: [],
  _waitPlayers: [],
  _tabGuessers: [],
};

// ============================================================
//  CONFETTI
// ============================================================
function launchConfetti() {
  const canvas = document.getElementById('confetti-canvas');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  canvas.width = window.innerWidth;
  canvas.height = window.innerHeight;
  canvas.style.display = 'block';

  const colors = ['#7c3aed', '#e11d75', '#f59e0b', '#16a34a', '#3b82f6', '#ec4899'];
  const particles = [];
  for (let i = 0; i < 150; i++) {
    particles.push({
      x: Math.random() * canvas.width,
      y: -10 - Math.random() * canvas.height * 0.5,
      w: 4 + Math.random() * 6,
      h: 8 + Math.random() * 8,
      color: colors[Math.floor(Math.random() * colors.length)],
      vx: (Math.random() - 0.5) * 4,
      vy: 2 + Math.random() * 4,
      rotation: Math.random() * Math.PI * 2,
      rotSpeed: (Math.random() - 0.5) * 0.2,
      opacity: 1,
    });
  }

  let frame = 0;
  function animate() {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    let alive = false;
    particles.forEach(p => {
      p.x += p.vx;
      p.vy += 0.05;
      p.y += p.vy;
      p.rotation += p.rotSpeed;
      if (frame > 60) p.opacity -= 0.01;
      if (p.opacity <= 0) return;
      alive = true;
      ctx.save();
      ctx.globalAlpha = Math.max(0, p.opacity);
      ctx.translate(p.x, p.y);
      ctx.rotate(p.rotation);
      ctx.fillStyle = p.color;
      ctx.fillRect(-p.w / 2, -p.h / 2, p.w, p.h);
      ctx.restore();
    });
    frame++;
    if (alive) requestAnimationFrame(animate);
    else canvas.style.display = 'none';
  }
  requestAnimationFrame(animate);
}

// ============================================================
//  HAPTIC FEEDBACK
// ============================================================
function haptic(pattern) {
  try { navigator.vibrate && navigator.vibrate(pattern); } catch (_) {}
}

// ============================================================
//  DOM REFERENCES
// ============================================================
const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => document.querySelectorAll(sel);

// Escape user-controlled text (names, prompts, creators) before innerHTML.
function esc(v) {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// ============================================================
//  SCREEN NAVIGATION
// ============================================================
function showScreen(id) {
  stopTimer();
  $$('.screen').forEach(s => s.classList.remove('active'));
  $(`#screen-${id}`).classList.add('active');
}

// ============================================================
//  TIMER
// ============================================================
let timerInterval = null;
let timerRemaining = 0;
let timerCallback = null;

function startTimer(seconds, fillEl, textEl, barEl, onExpire) {
  stopTimer();
  if (!seconds || seconds <= 0) {
    barEl.style.display = 'none';
    return;
  }
  barEl.style.display = 'flex';
  timerRemaining = seconds;
  timerCallback = onExpire;
  fillEl.style.width = '100%';
  fillEl.classList.remove('urgent');
  barEl.classList.remove('urgent');
  textEl.textContent = seconds;

  timerInterval = setInterval(() => {
    timerRemaining--;
    textEl.textContent = timerRemaining;
    fillEl.style.width = (timerRemaining / seconds * 100) + '%';
    if (timerRemaining <= 10) {
      fillEl.classList.add('urgent');
      barEl.classList.add('urgent');
      SFX.tick();
    }
    if (timerRemaining <= 0) {
      const cb = timerCallback; // capture before stopTimer() clears it
      stopTimer();
      SFX.timeUp();
      if (cb) cb();
    }
  }, 1000);
}

function stopTimer() {
  if (timerInterval) clearInterval(timerInterval);
  timerInterval = null;
  timerCallback = null;
}

// ============================================================
//  HOME SCREEN LOGIC
// ============================================================
const playerInput = $('#player-name-input');
const addPlayerBtn = $('#add-player-btn');
const playerListEl = $('#player-list');
const playerCountEl = $('#player-count');
const startBtn = $('#start-game-btn');

function renderPlayers() {
  playerListEl.innerHTML = state.players.map((name, i) =>
    `<div class="player-chip">
      ${esc(name)}
      <span class="remove" data-index="${i}">&times;</span>
    </div>`
  ).join('');

  const count = state.players.length;
  if (count < 3) {
    playerCountEl.textContent = `Add at least ${3 - count} more player${3 - count > 1 ? 's' : ''}`;
    startBtn.disabled = true;
  } else {
    playerCountEl.textContent = `${count} players ready`;
    startBtn.disabled = false;
  }
  savePlayers(state.players);
}

function addPlayer() {
  const name = playerInput.value.trim();
  if (!name) return;
  if (state.players.includes(name)) {
    playerInput.value = '';
    return;
  }
  state.players.push(name);
  playerInput.value = '';
  playerInput.focus();
  SFX.tap(); haptic(15);
  renderPlayers();
}

addPlayerBtn.addEventListener('click', addPlayer);
playerInput.addEventListener('keydown', e => { if (e.key === 'Enter') addPlayer(); });
playerListEl.addEventListener('click', e => {
  if (e.target.classList.contains('remove')) {
    state.players.splice(+e.target.dataset.index, 1);
    renderPlayers();
  }
});

// ---- Category toggles ----
function initCategoryToggles() {
  const container = $('#category-toggles');
  container.innerHTML = Object.entries(PACK_INFO).map(([key, info]) => {
    const isActive = key === 'standard' ? ' active' : '';
    const nsfwClass = key === 'nsfw' ? ' nsfw' : '';
    return `<div class="pack-card${nsfwClass}${isActive}" data-cat="${esc(key)}">
      <div class="pack-header">${esc(info.emoji)} ${esc(info.label)}</div>
      <div class="pack-desc">${esc(info.description)}</div>
    </div>`;
  }).join('');

  container.querySelectorAll('.pack-card').forEach(card => {
    card.addEventListener('click', () => {
      card.classList.toggle('active');
      SFX.tap(); haptic(15);
      updateActiveCategories();
    });
  });
}

function updateActiveCategories() {
  state.activeCategories = Array.from($$('.pack-card.active')).map(b => b.dataset.cat);
  const showCustom = state.activeCategories.includes('custom');
  $('#custom-prompts-section').style.display = showCustom ? 'block' : 'none';
  updatePoolInfo();
}

function updatePoolInfo() {
  let count = 0;
  state.activeCategories.forEach(cat => {
    if (cat === 'custom') count += state.customPrompts.length;
    else if (PROMPT_PACKS[cat]) count += PROMPT_PACKS[cat].length;
  });
  $('#prompt-pool-info').textContent = count > 0 ? `${count} prompts in the pool` : 'Select at least one pack';

  const toggleBtn = $('#toggle-pool-preview');
  const preview = $('#pool-preview');
  if (count > 0) {
    toggleBtn.style.display = 'inline-block';
  } else {
    toggleBtn.style.display = 'none';
    preview.style.display = 'none';
    toggleBtn.textContent = 'Show all prompts';
  }
  if (preview.style.display !== 'none') renderPoolPreview();
}

function renderPoolPreview() {
  const preview = $('#pool-preview');
  let html = '';
  state.activeCategories.forEach(cat => {
    if (cat === 'custom') {
      if (state.customPrompts.length > 0) {
        html += `<div class="pool-cat-label">${esc(PACK_INFO.custom.emoji)} Custom</div>`;
        state.customPrompts.forEach(p => {
          html += `<div class="pool-prompt">${esc(p.text)}</div>`;
        });
      }
    } else if (PROMPT_PACKS[cat]) {
      const info = PACK_INFO[cat];
      html += `<div class="pool-cat-label">${esc(info.emoji)} ${esc(info.label)}</div>`;
      PROMPT_PACKS[cat].forEach(text => {
        html += `<div class="pool-prompt">${esc(text)}</div>`;
      });
    }
  });
  preview.innerHTML = html;
}

// ---- Pool preview toggle ----
$('#toggle-pool-preview').addEventListener('click', () => {
  const preview = $('#pool-preview');
  const btn = $('#toggle-pool-preview');
  if (preview.style.display === 'none') {
    renderPoolPreview();
    preview.style.display = 'block';
    btn.textContent = 'Hide prompts';
  } else {
    preview.style.display = 'none';
    btn.textContent = 'Show all prompts';
  }
});

// ---- Custom prompts on home screen ----
const customPromptInput = $('#custom-prompt-input');
const addPromptBtn = $('#add-prompt-btn');

function renderCustomPrompts() {
  const list = $('#custom-prompt-list');
  list.innerHTML = state.customPrompts.map((p, i) =>
    `<div class="prompt-item">
      <span>${esc(p.text)}${p.creator ? ' <span class="creator-bonus">by ' + esc(p.creator) + '</span>' : ''}</span>
      <span class="remove" data-index="${i}">&times;</span>
    </div>`
  ).join('');
  const countEl = $('#custom-prompt-count');
  countEl.textContent = state.customPrompts.length > 0
    ? `${state.customPrompts.length} custom prompt${state.customPrompts.length > 1 ? 's' : ''}`
    : '';
  updatePoolInfo();
}

function addCustomPrompt() {
  const text = customPromptInput.value.trim();
  if (!text) return;
  if (state.customPrompts.some(p => p.text === text)) {
    customPromptInput.value = '';
    return;
  }
  state.customPrompts.push({ text, creator: null });
  customPromptInput.value = '';
  customPromptInput.focus();
  SFX.tap(); haptic(15);
  renderCustomPrompts();
}

addPromptBtn.addEventListener('click', addCustomPrompt);
customPromptInput.addEventListener('keydown', e => { if (e.key === 'Enter') addCustomPrompt(); });
$('#custom-prompt-list').addEventListener('click', e => {
  if (e.target.classList.contains('remove')) {
    state.customPrompts.splice(+e.target.dataset.index, 1);
    renderCustomPrompts();
  }
});

// ---- Save/Load custom prompts ----
$('#save-prompts-btn').addEventListener('click', () => {
  if (state.customPrompts.length === 0) return;
  saveCustomPrompts(state.customPrompts);
  alert('Custom prompts saved!');
});
$('#load-prompts-btn').addEventListener('click', () => {
  const loaded = loadCustomPrompts();
  if (loaded.length === 0) {
    alert('No saved prompts found.');
    return;
  }
  loaded.forEach(p => {
    if (!state.customPrompts.some(e => e.text === p.text)) {
      state.customPrompts.push(p);
    }
  });
  renderCustomPrompts();
});

// ---- Rounds selector ----
$('#rounds-minus').addEventListener('click', () => {
  if (state.totalRounds > 1) {
    state.totalRounds--;
    $('#rounds-num').textContent = state.totalRounds;
    SFX.tap(); haptic(15);
  }
});
$('#rounds-plus').addEventListener('click', () => {
  if (state.totalRounds < 10) {
    state.totalRounds++;
    $('#rounds-num').textContent = state.totalRounds;
    SFX.tap(); haptic(15);
  }
});

// ---- Timer selector ----
$('#timer-minus').addEventListener('click', () => {
  if (state.timerSeconds > 0) {
    state.timerSeconds = Math.max(0, state.timerSeconds - 15);
    $('#timer-num').textContent = state.timerSeconds || 'Off';
    SFX.tap(); haptic(15);
  }
});
$('#timer-plus').addEventListener('click', () => {
  if (state.timerSeconds < 180) {
    state.timerSeconds += 15;
    $('#timer-num').textContent = state.timerSeconds;
    SFX.tap(); haptic(15);
  }
});

// ---- Play mode toggle ----
const modeDescriptions = {
  digital: 'Rank on screen with drag-and-drop',
  physical: 'Use real cards - ranker keeps the phone'
};

$('#mode-toggle').addEventListener('click', (e) => {
  const btn = e.target.closest('.mode-btn');
  if (!btn) return;
  state.playMode = btn.dataset.mode;
  $$('#mode-toggle .mode-btn').forEach(b => b.classList.remove('active'));
  btn.classList.add('active');
  $('#mode-description').textContent = modeDescriptions[state.playMode];
  $('#physical-settings').style.display = state.playMode === 'physical' ? 'block' : 'none';
  SFX.tap(); haptic(15);
});

// ---- Physical cards settings ----
$('#pick-count-minus').addEventListener('click', () => {
  if (state.pickCount > 2) {
    state.pickCount--;
    $('#pick-count-num').textContent = state.pickCount;
    SFX.tap(); haptic(15);
  }
});
$('#pick-count-plus').addEventListener('click', () => {
  if (state.pickCount < 10) {
    state.pickCount++;
    $('#pick-count-num').textContent = state.pickCount;
    SFX.tap(); haptic(15);
  }
});

$('#guess-count-minus').addEventListener('click', () => {
  if (state.guessOptionCount > 2) {
    state.guessOptionCount--;
    $('#guess-count-num').textContent = state.guessOptionCount;
    SFX.tap(); haptic(15);
  }
});
$('#guess-count-plus').addEventListener('click', () => {
  if (state.guessOptionCount < 8) {
    state.guessOptionCount++;
    $('#guess-count-num').textContent = state.guessOptionCount;
    SFX.tap(); haptic(15);
  }
});

$('#replace-toggle').addEventListener('click', (e) => {
  const btn = e.target.closest('.mode-btn');
  if (!btn) return;
  state.cardReplace = btn.dataset.replace;
  $$('#replace-toggle .mode-btn').forEach(b => b.classList.remove('active'));
  btn.classList.add('active');
  SFX.tap(); haptic(15);
});

$('#show-ranking-toggle').addEventListener('click', (e) => {
  const btn = e.target.closest('.mode-btn');
  if (!btn) return;
  state.showRankingOnPhone = btn.dataset.val === 'true';
  $$('#show-ranking-toggle .mode-btn').forEach(b => b.classList.remove('active'));
  btn.classList.add('active');
  SFX.tap(); haptic(15);
});

$('#guesser-entry-toggle').addEventListener('click', (e) => {
  const btn = e.target.closest('.mode-btn');
  if (!btn) return;
  state.rankerEntersGuesses = btn.dataset.val === 'true';
  $$('#guesser-entry-toggle .mode-btn').forEach(b => b.classList.remove('active'));
  btn.classList.add('active');
  SFX.tap(); haptic(15);
});

// ============================================================
//  START GAME
// ============================================================
startBtn.addEventListener('click', () => {
  const hasCustomCat = state.activeCategories.includes('custom');
  const hasSubmissionPlayers = hasCustomCat && state.customPrompts.length === 0;

  if (hasSubmissionPlayers) {
    state.submitPlayerIndex = 0;
    showSubmitScreen();
  } else {
    buildPoolAndStart();
  }
});

function buildPoolAndStart() {
  let pool = [];
  state.activeCategories.forEach(cat => {
    if (cat === 'custom') {
      pool.push(...state.customPrompts);
    } else if (PROMPT_PACKS[cat]) {
      pool.push(...PROMPT_PACKS[cat].map(text => ({ text, creator: null })));
    }
  });

  const minPool = Math.max(state.pickCount, state.guessOptionCount);
  if (pool.length < minPool) {
    alert(`Need at least ${minPool} prompts to play. Got ${pool.length}.`);
    return;
  }

  state.promptPool = pool;
  state.usedPrompts = [];
  state.currentRound = 1;
  state.currentTurnInRound = 0;
  state.rankerIndex = 0;
  state.scores = {};
  state.streaks = {};
  state.usedCustomPrompts = [];
  state.promptVotes = {};
  state._gameOverDone = false;
  state._finalShown = false;
  state.players.forEach(p => { state.scores[p] = 0; state.streaks[p] = 0; });

  SFX.roundStart(); haptic(30);
  startTurn();
}

// ============================================================
//  SUBMIT PROMPTS PHASE
// ============================================================
function showSubmitScreen() {
  const player = state.players[state.submitPlayerIndex];
  $('#submit-player-name').textContent = player;
  state.playerSubmittedThisRound = [];
  const input = $('#submit-prompt-input');
  input.value = '';
  cycleSubmitPlaceholder();
  renderSubmittedPrompts();
  updateSubmitButton();
  showScreen('submit');
  input.focus();
}

function cycleSubmitPlaceholder() {
  const starter = PLACEHOLDER_STARTERS[Math.floor(Math.random() * PLACEHOLDER_STARTERS.length)];
  $('#submit-prompt-input').placeholder = starter;
  $('#submit-inspiration').textContent = `Try: "${starter}" or get creative!`;
}

function renderSubmittedPrompts() {
  const el = $('#submitted-prompts');
  el.innerHTML = state.playerSubmittedThisRound.map((text, i) =>
    `<div class="prompt-item">
      <span>${esc(text)}</span>
      <span class="remove" data-index="${i}">&times;</span>
    </div>`
  ).join('');
}

function updateSubmitButton() {
  const btn = $('#submit-done-btn');
  const count = state.playerSubmittedThisRound.length;
  const isLast = state.submitPlayerIndex >= state.players.length - 1;
  btn.disabled = count === 0;
  btn.textContent = isLast
    ? (count > 0 ? 'Done - Start Game!' : 'Add at least 1 prompt')
    : (count > 0 ? 'Done - Pass to Next Player' : 'Add at least 1 prompt');
  $('#submit-prompt-hint').textContent = count > 0
    ? `${count} prompt${count > 1 ? 's' : ''} added`
    : 'Add at least 1 prompt, then pass the phone';
}

$('#submit-prompt-btn').addEventListener('click', addSubmitPrompt);
$('#submit-prompt-input').addEventListener('keydown', e => { if (e.key === 'Enter') addSubmitPrompt(); });

function addSubmitPrompt() {
  const input = $('#submit-prompt-input');
  const text = input.value.trim();
  if (!text) return;
  const player = state.players[state.submitPlayerIndex];
  if (state.customPrompts.some(p => p.text === text) || state.playerSubmittedThisRound.includes(text)) {
    input.value = '';
    return;
  }
  state.customPrompts.push({ text, creator: player });
  state.playerSubmittedThisRound.push(text);
  input.value = '';
  cycleSubmitPlaceholder();
  input.focus();
  SFX.tap(); haptic(15);
  renderSubmittedPrompts();
  updateSubmitButton();
}

$('#submitted-prompts').addEventListener('click', e => {
  if (e.target.classList.contains('remove')) {
    const idx = +e.target.dataset.index;
    const text = state.playerSubmittedThisRound[idx];
    state.playerSubmittedThisRound.splice(idx, 1);
    state.customPrompts = state.customPrompts.filter(p => p.text !== text);
    renderSubmittedPrompts();
    updateSubmitButton();
  }
});

$('#submit-done-btn').addEventListener('click', () => {
  // Client mode - send prompts to host
  if (state.networkMode === 'client') {
    Network.sendToHost({
      type: 'submitted-prompts',
      playerName: Network.myName,
      prompts: state.playerSubmittedThisRound,
    });
    showWaitScreen('Prompts submitted!', 'Waiting for everyone to submit...', '');
    return;
  }

  state.submitPlayerIndex++;
  if (state.submitPlayerIndex < state.players.length) {
    showSubmitScreen();
  } else {
    buildPoolAndStart();
  }
});

// ============================================================
//  ROUND FLOW
// ============================================================
function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function pickPrompts() {
  const count = state.pickCount;
  let available = state.promptPool.filter(p => !state.usedPrompts.includes(p.text));
  if (available.length < count) {
    state.usedPrompts = [];
    available = [...state.promptPool];
  }
  return shuffle(available).slice(0, count);
}

function getRoundLabel() {
  return `Round ${state.currentRound}/${state.totalRounds} - Turn ${state.currentTurnInRound}/${state.players.length}`;
}

function totalTurnsPlayed() {
  return (state.currentRound - 1) * state.players.length + state.currentTurnInRound;
}

function totalTurns() {
  return state.totalRounds * state.players.length;
}

function startTurn() {
  state.currentTurnInRound++;
  state._turnId++;
  state._pickDone = false;
  state._rankingDone = false;
  state._resultsDone = false;
  state._advanceDone = false;
  state.currentGuessOptions = [];
  state._guessedPlayers = [];
  if (state._guessExpiryTimer) { clearTimeout(state._guessExpiryTimer); state._guessExpiryTimer = null; }
  const ranker = state.players[state.rankerIndex];

  if (state.networkMode === 'host') {
    // In network mode, skip pass screen - send pick prompt directly
    networkStartPick();
    return;
  }

  // Local mode - show pass screen
  const instructions = $$('#screen-pass .pass-device .instruction');
  $('#pass-player-name').textContent = ranker;
  $('#pass-round-info').textContent = getRoundLabel();

  if (state.playMode === 'physical' && state.rankerEntersGuesses) {
    instructions[0].textContent = 'Next ranker:';
    instructions[1].textContent = 'They rank with real cards, you enter guesses on the phone';
  } else {
    instructions[0].textContent = 'Pass the phone to';
    instructions[1].textContent = "They're the ranker this turn";
  }
  showScreen('pass');
}

function networkStartPick() {
  const ranker = state.players[state.rankerIndex];
  const rankerPeerId = state.peerMap[ranker];
  const options = pickPrompts();
  state.lastShownPrompts = options;
  state._pickOptions = options;

  // Tell non-rankers to wait
  state.players.forEach(name => {
    if (name === ranker) return;
    const peerId = state.peerMap[name];
    if (peerId === 'host') {
      showWaitScreen(`${ranker} is picking a prompt...`, getRoundLabel(), '');
    } else {
      Network.sendTo(peerId, {
        type: 'wait',
        message: `${ranker} is picking a prompt...`,
        detail: getRoundLabel(),
      });
    }
  });

  // Send pick to ranker
  if (rankerPeerId === 'host') {
    // Host is the ranker - show pick screen locally
    pickedPromptObj = null;
    $('#pick-round-label').textContent = getRoundLabel();
    $('#pick-ranker-name').textContent = ranker;
    const optionsEl = $('#prompt-pick-options');
    optionsEl.innerHTML = options.map((p, i) =>
      `<button class="prompt-pick-option" data-index="${i}">${esc(p.text)}</button>`
    ).join('');
    optionsEl.onclick = (e) => {
      const btn = e.target.closest('.prompt-pick-option');
      if (!btn) return;
      pickedPromptObj = options[+btn.dataset.index];
      $$('.prompt-pick-option').forEach(b => b.classList.remove('selected'));
      btn.classList.add('selected');
      $('#pick-prompt-btn').disabled = false;
      SFX.tap(); haptic(15);
    };
    $('#pick-hint-text').textContent = "Pick the one you like best!";
    $('#pick-prompt-btn').disabled = true;
    showScreen('pick'); // before startTimer: showScreen stops the timer
    startTimer(30, $('#pick-timer-fill'), $('#pick-timer-text'), $('#pick-timer'), () => {
      if (!pickedPromptObj) {
        const randIdx = Math.floor(Math.random() * options.length);
        pickedPromptObj = options[randIdx];
      }
      $('#pick-prompt-btn').disabled = false; // click() is a no-op while disabled
      $('#pick-prompt-btn').click();
    });
  } else {
    Network.sendTo(rankerPeerId, {
      type: 'pick-prompt',
      options: options.map(p => p.text),
      roundLabel: getRoundLabel(),
    });
    showWaitScreen(`${ranker} is picking a prompt...`, getRoundLabel(), '');
  }
}

$('#ready-btn').addEventListener('click', () => {
  SFX.select(); haptic(30);
  showPickPrompt();
});

// ============================================================
//  PICK PROMPT (ranker chooses from 5)
// ============================================================
let pickedPromptObj = null;

function showPickPrompt() {
  const options = pickPrompts();
  state.lastShownPrompts = options;
  const ranker = state.players[state.rankerIndex];
  pickedPromptObj = null;

  $('#pick-round-label').textContent = getRoundLabel();
  $('#pick-ranker-name').textContent = ranker;

  const optionsEl = $('#prompt-pick-options');
  optionsEl.innerHTML = options.map((p, i) =>
    `<button class="prompt-pick-option" data-index="${i}">
      ${esc(p.text)}
    </button>`
  ).join('');

  optionsEl.onclick = (e) => {
    const btn = e.target.closest('.prompt-pick-option');
    if (!btn) return;
    const idx = +btn.dataset.index;
    pickedPromptObj = options[idx];
    $$('.prompt-pick-option').forEach(b => b.classList.remove('selected'));
    btn.classList.add('selected');
    $('#pick-prompt-btn').disabled = false;
    SFX.tap(); haptic(15);
  };

  $('#pick-hint-text').textContent = state.playMode === 'physical'
    ? 'Pick a card, then rank the group using your real cards'
    : "Pick the one you like best - don't let anyone see!";
  $('#pick-prompt-btn').disabled = true;
  showScreen('pick'); // before startTimer: showScreen stops the timer
  startTimer(30, $('#pick-timer-fill'), $('#pick-timer-text'), $('#pick-timer'), () => {
    if (!pickedPromptObj) {
      const randIdx = Math.floor(Math.random() * options.length);
      pickedPromptObj = options[randIdx];
    }
    $('#pick-prompt-btn').disabled = false;
    $('#pick-prompt-btn').click();
  });
}

$('#pick-prompt-btn').addEventListener('click', () => {
  if (state._pickDone) return; // once per turn
  stopTimer();

  // Client mode - send pick to host
  if (state.networkMode === 'client' && $('#pick-prompt-btn')._networkPick) {
    const idx = $('#pick-prompt-btn')._networkPick();
    if (idx == null) return;
    state._pickDone = true;
    Network.sendToHost({ type: 'picked-prompt', index: idx });
    showWaitScreen('Ranking time...', '', '');
    return;
  }

  if (!pickedPromptObj) return;
  state._pickDone = true;

  state.currentPrompt = pickedPromptObj.text;
  state.currentPromptCreator = pickedPromptObj.creator;
  state.usedPrompts.push(pickedPromptObj.text);

  if (state.cardReplace === 'all' && state.lastShownPrompts) {
    state.lastShownPrompts.forEach(p => {
      if (!state.usedPrompts.includes(p.text)) state.usedPrompts.push(p.text);
    });
  }

  if (pickedPromptObj.creator && !state.usedCustomPrompts.some(p => p.text === pickedPromptObj.text)) {
    state.usedCustomPrompts.push({ text: pickedPromptObj.text, creator: pickedPromptObj.creator });
  }

  // Fresh decoys for this prompt; buildGuessOptions dedupes/tops up.
  state.decoyPrompts = [];
  state._decoyForPrompt = state.currentPrompt;
  buildGuessOptions();

  SFX.select(); haptic(30);

  if (state.networkMode === 'host') {
    networkAfterPick();
  } else if (state.playMode === 'physical') {
    state.currentRanking = [];
    showSortScreen();
  } else {
    showSecretRanking();
  }
});

// Authoritative guess options: correct prompt always included, decoys
// unique, regenerated/topped-up if stale, missing or duplicated.
function buildGuessOptions() {
  const target = Math.max(2, state.guessOptionCount || 4);
  if (state._decoyForPrompt !== state.currentPrompt) {
    state.decoyPrompts = []; // stale decoys from an earlier turn/prompt
    state._decoyForPrompt = state.currentPrompt;
  }
  const seen = new Set([state.currentPrompt]);
  const decoys = [];
  const add = (t) => {
    if (t && !seen.has(t) && decoys.length < target - 1) { seen.add(t); decoys.push(t); }
  };
  (state.decoyPrompts || []).forEach(add);
  shuffle(state.promptPool || []).forEach(p => add(p.text));
  if (decoys.length < target - 1 && typeof PROMPT_PACKS !== 'undefined') {
    shuffle(Object.values(PROMPT_PACKS).flat()).forEach(add);
  }
  let n = 1;
  while (decoys.length < target - 1) add(`Decoy prompt ${n++}`);
  state.decoyPrompts = decoys;
  state.currentGuessOptions = shuffle([state.currentPrompt, ...decoys]);
  return state.currentGuessOptions;
}

// Shared guess recording for the host: host-guesser calls this directly
// (the host has no hostConn to sendToHost through), client guesses arrive
// via hostHandleMessage. Validates guesser, sender peer and option.
function recordNetworkGuess(name, prompt, peerId) {
  if (state.networkMode !== 'host' || state._resultsDone) return false;
  const ranker = state.players[state.rankerIndex];
  const guessers = state.players.filter(p => p !== ranker);
  if (!guessers.includes(name)) return false;
  if (peerId != null && state.peerMap[name] !== peerId) return false;
  if (!(state.currentGuessOptions || []).includes(prompt)) return false;
  if (state.guesses[name]) return false; // one guess per guesser per turn
  state.guesses[name] = prompt;
  state.guessTimestamps[name] = state._guessDeadline
    ? Math.max(0, Math.round((state._guessDeadline - Date.now()) / 1000))
    : timerRemaining;
  const guessedPlayers = guessers.filter(g => state.guesses[g]);
  state._guessedPlayers = guessedPlayers;
  const allGuessed = guessedPlayers.length === guessers.length;
  Network.broadcast({ type: 'guess-update', guessedPlayers, allGuessed });
  updateWaitProgress(guessedPlayers);
  if (allGuessed) setTimeout(() => networkShowResults(), 500);
  return true;
}

function networkAfterPick() {
  const ranker = state.players[state.rankerIndex];
  const rankerPeerId = state.peerMap[ranker];
  const others = state.players.filter(p => p !== ranker);

  // Tell non-rankers to wait
  others.forEach(name => {
    const peerId = state.peerMap[name];
    const waitMsg = {
      type: 'wait',
      message: `${ranker} is ranking...`,
      detail: state.currentPrompt ? '' : '',
    };
    if (peerId === 'host') {
      showWaitScreen(waitMsg.message, '', '');
    } else {
      Network.sendTo(peerId, waitMsg);
    }
  });

  if (state.playMode === 'physical') {
    state.currentRanking = [];
    // Send sort screen to ranker
    if (rankerPeerId === 'host') {
      showSortScreen();
    } else {
      Network.sendTo(rankerPeerId, {
        type: 'sort-cards',
        prompt: state.currentPrompt,
        roundLabel: getRoundLabel(),
        timerSeconds: state.timerSeconds,
      });
    }
  } else {
    // Send secret ranking screen to ranker
    if (rankerPeerId === 'host') {
      showSecretRanking();
    } else {
      Network.sendTo(rankerPeerId, {
        type: 'secret-ranking',
        prompt: state.currentPrompt,
        players: others,
        roundLabel: getRoundLabel(),
        timerSeconds: state.timerSeconds,
      });
    }
  }
}

// ============================================================
//  SORT CARDS SCREEN (physical mode)
// ============================================================
function showSortScreen() {
  const ranker = state.players[state.rankerIndex];
  $('#sort-round-label').textContent = getRoundLabel();
  $('#sort-ranker-name').textContent = ranker;
  $('#sort-prompt-text').textContent = state.currentPrompt;

  SFX.roundStart(); haptic(30);
  showScreen('sort');

  startTimer(
    state.timerSeconds,
    $('#sort-timer-fill'),
    $('#sort-timer-text'),
    $('#sort-timer'),
    () => { $('#sort-done-btn').click(); }
  );
}

$('#sort-done-btn').addEventListener('click', () => {
  if (state._rankingDone) return; // once per turn
  state._rankingDone = true;
  stopTimer();

  // Client mode - tell host sorting is done
  if (state.networkMode === 'client') {
    Network.sendToHost({ type: 'sort-done' });
    SFX.select(); haptic(30);
    showWaitScreen('Cards sorted!', 'Waiting for guesses...', '');
    return;
  }

  state.guesses = {};
  state.guessTimestamps = {};
  state.roundScores = {};
  state.players.forEach(p => state.roundScores[p] = 0);
  SFX.select(); haptic(30);
  showGuessScreen();
});

function showSecretRanking() {
  const ranker = state.players[state.rankerIndex];
  const others = state.players.filter(p => p !== ranker);

  $('#secret-round-label').textContent = getRoundLabel();
  $('#secret-ranker-name').textContent = ranker;
  $('#secret-prompt-text').textContent = state.currentPrompt;

  state.currentRanking = shuffle(others);
  renderRankList();
  showScreen('secret');

  startTimer(
    state.timerSeconds,
    $('#secret-timer-fill'),
    $('#secret-timer-text'),
    $('#secret-timer'),
    () => { $('#confirm-ranking-btn').click(); }
  );
}

// ============================================================
//  DRAG & DROP RANKING (pointer-based, smooth reorder)
// ============================================================
let sortState = null;

function renderRankList() {
  const list = $('#rank-list');
  list.innerHTML = state.currentRanking.map((name, i) =>
    `<li class="rank-item" data-index="${i}">
      <span class="rank-number">${i + 1}</span>
      <span class="rank-name">${esc(name)}</span>
      <span class="drag-handle">&#9776;</span>
    </li>`
  ).join('');
  attachSortListeners();
}

function attachSortListeners() {
  const items = $$('#rank-list .rank-item');
  items.forEach(item => {
    item.addEventListener('pointerdown', onSortStart);
  });
}

function onSortStart(e) {
  if (e.button && e.button !== 0) return;
  const item = e.currentTarget;
  const list = item.parentElement;
  const items = Array.from(list.children);
  const idx = items.indexOf(item);
  const rect = item.getBoundingClientRect();
  const listRect = list.getBoundingClientRect();

  // Measure all item heights and positions before drag
  const rects = items.map(el => el.getBoundingClientRect());
  const itemHeight = rect.height + 8; // height + margin-bottom

  item.classList.add('dragging');
  item.setPointerCapture(e.pointerId);

  sortState = {
    item,
    list,
    items,
    idx,
    currentIdx: idx,
    startY: e.clientY,
    offsetY: 0,
    itemHeight,
    rects,
  };

  // Disable transitions on dragged item during move
  item.style.transition = 'box-shadow 0.2s ease';

  const onMove = (ev) => {
    if (!sortState) return;
    ev.preventDefault();
    const dy = ev.clientY - sortState.startY;
    sortState.offsetY = dy;

    // Move dragged item
    sortState.item.style.transform = `translateY(${dy}px) scale(1.03)`;

    // Figure out where the item would land
    const draggedCenter = sortState.rects[sortState.idx].top + sortState.rects[sortState.idx].height / 2 + dy;
    let newIdx = sortState.idx;

    for (let i = 0; i < sortState.rects.length; i++) {
      const mid = sortState.rects[i].top + sortState.rects[i].height / 2;
      if (draggedCenter < mid) {
        newIdx = i;
        break;
      }
      newIdx = i + 1;
    }
    newIdx = Math.max(0, Math.min(newIdx, sortState.items.length - 1));
    if (newIdx > sortState.idx) newIdx = Math.min(newIdx, sortState.items.length - 1);

    if (newIdx !== sortState.currentIdx) {
      sortState.currentIdx = newIdx;
      SFX.tap(); haptic(10);
    }

    // Shift other items to make room
    sortState.items.forEach((el, i) => {
      if (i === sortState.idx) return;
      let shift = 0;
      if (sortState.idx < newIdx && i > sortState.idx && i <= newIdx) {
        shift = -sortState.itemHeight;
      } else if (sortState.idx > newIdx && i < sortState.idx && i >= newIdx) {
        shift = sortState.itemHeight;
      }
      el.style.transition = 'transform 0.2s ease';
      el.style.transform = shift ? `translateY(${shift}px)` : '';
    });
  };

  const onEnd = () => {
    if (!sortState) return;
    const { idx: fromIdx, currentIdx: toIdx } = sortState;

    // Reset all transforms
    sortState.items.forEach(el => {
      el.style.transition = '';
      el.style.transform = '';
    });
    sortState.item.classList.remove('dragging');
    sortState.item.style.transition = '';

    // Apply reorder if changed
    if (fromIdx !== toIdx) {
      const [moved] = state.currentRanking.splice(fromIdx, 1);
      state.currentRanking.splice(toIdx, 0, moved);
      haptic(15);
    }

    sortState.item.removeEventListener('pointermove', onMove);
    sortState.item.removeEventListener('pointerup', onEnd);
    sortState.item.removeEventListener('pointercancel', onEnd);
    sortState = null;

    renderRankList();
  };

  item.addEventListener('pointermove', onMove);
  item.addEventListener('pointerup', onEnd);
  item.addEventListener('pointercancel', onEnd);
}

// ============================================================
//  CONFIRM RANKING → GUESSING PHASE
// ============================================================
$('#confirm-ranking-btn').addEventListener('click', () => {
  if (state._rankingDone) return; // once per turn
  state._rankingDone = true;
  stopTimer();

  // Client mode - send ranking to host
  if (state.networkMode === 'client') {
    Network.sendToHost({ type: 'confirmed-ranking', ranking: state.currentRanking });
    SFX.select(); haptic(30);
    showWaitScreen('Ranking submitted!', 'Waiting for guesses...', '');
    return;
  }

  state.guesses = {};
  state.guessTimestamps = {};
  state.roundScores = {};
  state.players.forEach(p => state.roundScores[p] = 0);
  SFX.select(); haptic(30);
  showGuessScreen();
});

function showGuessScreen() {
  const ranker = state.players[state.rankerIndex];
  const guessers = state.players.filter(p => p !== ranker);
  const isPhysical = state.playMode === 'physical';
  const rankerEnters = isPhysical && state.rankerEntersGuesses;

  if (state.networkMode === 'host') {
    networkShowGuessScreen(ranker, guessers);
    return;
  }

  $('#guess-round-label').textContent = getRoundLabel();
  $('#guess-header-text').textContent = rankerEnters
    ? 'Enter each player\'s guess'
    : 'Guess the prompt!';

  const revealEl = $('#ranking-reveal');
  const rankingSection = revealEl.parentElement;
  if (isPhysical && !state.showRankingOnPhone) {
    rankingSection.style.display = 'none';
  } else if (state.currentRanking.length > 0) {
    rankingSection.style.display = '';
    revealEl.innerHTML = state.currentRanking.map((name, i) =>
      `<div class="rank-item">
        <span class="rank-number">${i + 1}</span>
        <span class="rank-name">${esc(name)}</span>
      </div>`
    ).join('');
  } else {
    rankingSection.style.display = 'none';
  }

  state._tabGuessers = guessers;
  const tabsEl = $('#guesser-tabs');
  tabsEl.innerHTML = guessers.map((name, i) =>
    `<button class="guesser-tab ${i === 0 ? 'active' : ''}" data-index="${i}">${esc(name)}</button>`
  ).join('');

  const options = buildGuessOptions();
  const optionsEl = $('#guess-options');
  optionsEl.innerHTML = options.map((opt, i) =>
    `<button class="guess-option" data-index="${i}">${esc(opt)}</button>`
  ).join('');

  let currentGuesser = guessers[0];
  updateGuessUI(currentGuesser, rankerEnters, options);

  tabsEl.onclick = (e) => {
    if (e.target.classList.contains('guesser-tab')) {
      currentGuesser = guessers[+e.target.dataset.index];
      $$('.guesser-tab').forEach(t => t.classList.remove('active'));
      e.target.classList.add('active');
      updateGuessUI(currentGuesser, rankerEnters, options);
    }
  };

  let guessLocked = false;
  optionsEl.onclick = (e) => {
    const btn = e.target.closest('.guess-option');
    if (!btn || guessLocked) return;
    state.guesses[currentGuesser] = options[+btn.dataset.index];
    state.guessTimestamps[currentGuesser] = timerRemaining;

    const tab = tabsEl.querySelector(`[data-index="${guessers.indexOf(currentGuesser)}"]`);
    if (tab) tab.classList.add('guessed');
    updateGuessUI(currentGuesser, rankerEnters, options);

    guessLocked = true;
    btn.classList.add('locked');
    optionsEl.classList.add('locked');
    SFX.swoosh(); haptic(30);

    const nextUn = guessers.find(g => !state.guesses[g] && g !== currentGuesser);
    const allGuessed = guessers.every(g => state.guesses[g]);
    $('#submit-guesses-btn').disabled = !allGuessed;

    const overlay = document.getElementById('guess-overlay');
    overlay.querySelector('.overlay-name').textContent = currentGuesser;
    overlay.querySelector('.overlay-text').textContent = rankerEnters
      ? `${currentGuesser}'s guess recorded!`
      : 'Guess locked in!';
    overlay.classList.add('visible');

    setTimeout(() => {
      overlay.classList.remove('visible');
      btn.classList.remove('locked');
      optionsEl.classList.remove('locked');
      guessLocked = false;

      if (nextUn) {
        currentGuesser = nextUn;
        $$('.guesser-tab').forEach(t => t.classList.remove('active'));
        const nextTab = tabsEl.querySelector(`[data-index="${guessers.indexOf(nextUn)}"]`);
        if (nextTab) nextTab.classList.add('active');
        updateGuessUI(nextUn, rankerEnters, options);
      }
    }, 1200);
  };

  // Reset submit button state every local guess screen (network guess
  // screens hide it; a previous turn may have left it disabled).
  const submitBtn = $('#submit-guesses-btn');
  submitBtn.style.display = '';
  submitBtn.disabled = !guessers.every(g => state.guesses[g]);
  submitBtn.textContent = rankerEnters
    ? 'All Entered - Reveal'
    : 'Everyone Guessed - Reveal';

  showScreen('guess');

  startTimer(
    state.timerSeconds,
    $('#guess-timer-fill'),
    $('#guess-timer-text'),
    $('#guess-timer'),
    () => {
      // Auto-fill random guesses for anyone who hasn't picked
      guessers.forEach(g => {
        if (!state.guesses[g]) {
          state.guesses[g] = options[Math.floor(Math.random() * options.length)];
        }
      });
      $('#submit-guesses-btn').disabled = false;
      $('#submit-guesses-btn').click();
    }
  );
}

function networkShowGuessScreen(ranker, guessers) {
  const options = buildGuessOptions(); // authoritative on the host
  const ranking = state.currentRanking;
  state._guessedPlayers = [];

  // Send guess screen to each guesser (host-guesser renders locally and
  // records via recordNetworkGuess - it has no hostConn to send through).
  guessers.forEach(name => {
    const peerId = state.peerMap[name];
    const guessMsg = {
      type: 'guess',
      options,
      ranking: ranking.length > 0 ? ranking : null,
      roundLabel: getRoundLabel(),
      guessers,
      ranker,
      timerSeconds: state.timerSeconds,
    };
    if (peerId === 'host') {
      clientShowGuessScreen(guessMsg);
    } else {
      Network.sendTo(peerId, guessMsg);
    }
  });

  // Host authoritative expiry, independent of any visible UI timer
  // (showScreen stops those). Fills missing guesses and shows results.
  if (state._guessExpiryTimer) clearTimeout(state._guessExpiryTimer);
  state._guessDeadline = state.timerSeconds > 0 ? Date.now() + state.timerSeconds * 1000 : 0;
  if (state.timerSeconds > 0) {
    const turnId = state._turnId;
    state._guessExpiryTimer = setTimeout(() => {
      state._guessExpiryTimer = null;
      if (turnId !== state._turnId || state._resultsDone) return;
      guessers.forEach(g => {
        if (!state.guesses[g]) {
          state.guesses[g] = options[Math.floor(Math.random() * options.length)];
        }
      });
      networkShowResults();
    }, state.timerSeconds * 1000);
  }

  // Ranker waits with progress tracker (timer is display-only here;
  // the authoritative timeout above owns expiry).
  const rankerPeerId = state.peerMap[ranker];
  if (rankerPeerId === 'host') {
    showWaitScreen('Waiting for guesses...', getRoundLabel(), '', {
      players: guessers,
      timer: state.timerSeconds,
    });
  } else {
    Network.sendTo(rankerPeerId, {
      type: 'wait',
      message: 'Waiting for everyone to guess...',
      detail: getRoundLabel(),
      players: guessers,
      timer: state.timerSeconds,
    });
  }
}

function updateGuessUI(guesser, rankerEnters, options) {
  $('#guesser-label').textContent = rankerEnters
    ? `What did ${guesser} guess?`
    : `${guesser}'s guess`;
  const opts = options || state.currentGuessOptions || [];
  const selectedIdx = opts.indexOf(state.guesses[guesser]);
  $$('.guess-option').forEach(opt => {
    opt.classList.toggle('selected', +opt.dataset.index === selectedIdx);
  });
}

// ============================================================
//  REVEAL RESULTS
// ============================================================
$('#submit-guesses-btn').addEventListener('click', () => {
  if (state._resultsDone) return; // once per turn
  state._resultsDone = true;
  stopTimer();
  const ranker = state.players[state.rankerIndex];
  const guessers = state.players.filter(p => p !== ranker);

  let correctCount = 0;
  guessers.forEach(name => {
    if (state.guesses[name] === state.currentPrompt) {
      state.streaks[name] = (state.streaks[name] || 0) + 1;
      const streakBonus = (state.streaks[name] - 1) * 50;
      let speedBonus = 0;
      if (state.timerSeconds > 0 && state.guessTimestamps[name] != null) {
        speedBonus = Math.round((state.guessTimestamps[name] / state.timerSeconds) * 50);
      }
      const pts = 100 + streakBonus + speedBonus;
      state.roundScores[name] = pts;
      state.scores[name] = (state.scores[name] || 0) + pts;
      correctCount++;
    } else {
      state.streaks[name] = 0;
    }
  });

  // Ranker bonus: +25 per correct guess
  if (correctCount > 0) {
    const rankerBonus = correctCount * 25;
    state.roundScores[ranker] = (state.roundScores[ranker] || 0) + rankerBonus;
    state.scores[ranker] = (state.scores[ranker] || 0) + rankerBonus;
  }

  // Creator bonus: +50 if a custom prompt was picked
  const creator = state.currentPromptCreator;
  if (creator && state.players.includes(creator) && creator !== ranker) {
    state.roundScores[creator] = (state.roundScores[creator] || 0) + 50;
    state.scores[creator] = (state.scores[creator] || 0) + 50;
  }

  if (correctCount > 0) { SFX.correct(); haptic([50, 30, 100]); }
  else { SFX.wrong(); haptic(200); }
  showResults(correctCount, guessers.length);
});

function showResults(correctCount, totalGuessers) {
  const ranker = state.players[state.rankerIndex];

  $('#result-round-label').textContent = getRoundLabel();
  $('#result-prompt-text').innerHTML = esc(state.currentPrompt) +
    (state.currentPromptCreator ? `<div class="creator-bonus" style="margin-top:6px;">Written by ${esc(state.currentPromptCreator)} (+50 bonus!)</div>` : '');

  const banner = $('#result-banner');
  if (correctCount === 0) {
    banner.className = 'result-banner wrong-banner';
    banner.textContent = 'Nobody got it right!';
  } else if (correctCount === totalGuessers) {
    banner.className = 'result-banner correct-banner';
    banner.textContent = 'Everyone got it!';
  } else {
    banner.className = 'result-banner correct-banner';
    banner.textContent = `${correctCount}/${totalGuessers} guessed correctly!`;
  }

  const roundScoresEl = $('#round-scores');
  const guessers = state.players.filter(p => p !== ranker);
  const creator = state.currentPromptCreator;
  roundScoresEl.innerHTML = guessers.map(name => {
    const guessedRight = state.guesses[name] === state.currentPrompt;
    const isCreator = creator && name === creator;
    const pts = state.roundScores[name] || 0;
    const streak = state.streaks[name] || 0;
    let label = '';
    if (guessedRight && isCreator) label = '&#10003; + prompt bonus';
    else if (guessedRight) label = '&#10003;';
    else if (isCreator) label = 'prompt bonus';
    else label = '&#10007;';
    if (streak >= 2) label += ` (${streak}x streak!)`;
    if (guessedRight && state.timerSeconds > 0 && state.guessTimestamps[name] != null) {
      const sb = Math.round((state.guessTimestamps[name] / state.timerSeconds) * 50);
      if (sb > 0) label += ` +${sb} speed`;
    }
    return `<div class="score-row">
      <span class="score-name">${esc(name)} ${label}</span>
      <span class="score-value">+${pts}</span>
    </div>`;
  }).join('');

  const rankerPts = state.roundScores[ranker] || 0;
  const rankerLabel = rankerPts > 0 ? `ranked well!` : 'ranker';
  roundScoresEl.innerHTML += `<div class="score-row ranker${rankerPts > 0 ? ' scored' : ''}">
    <span class="score-name">${esc(ranker)} <span style="font-weight:400;font-size:0.8rem;color:var(--text-dim)">${rankerLabel}</span></span>
    <span class="score-value">${rankerPts > 0 ? '+' + rankerPts : '-'}</span>
  </div>`;

  renderTotalScores('#total-scores');

  const isLastTurn = state.currentRound >= state.totalRounds && state.currentTurnInRound >= state.players.length;
  const nextBtn = $('#next-round-btn');
  nextBtn.textContent = isLastTurn ? 'See Final Scores' : 'Next';
  // Network mode auto-advances; host Next is hidden (and ignored below).
  nextBtn.style.display = state.networkMode === 'local' ? '' : 'none';

  showScreen('result');
}

function renderTotalScores(selector) {
  const el = $(selector);
  const sorted = [...state.players].sort((a, b) => (state.scores[b] || 0) - (state.scores[a] || 0));
  el.innerHTML = sorted.map(name =>
    `<div class="score-row">
      <span class="score-name">${esc(name)}</span>
      <span class="score-value">${state.scores[name] || 0}</span>
    </div>`
  ).join('');
}

function networkShowResults() {
  if (state._resultsDone) return; // one result per turn
  state._resultsDone = true;
  if (state._guessExpiryTimer) { clearTimeout(state._guessExpiryTimer); state._guessExpiryTimer = null; }
  stopTimer();
  const ranker = state.players[state.rankerIndex];
  const guessers = state.players.filter(p => p !== ranker);

  // Calculate scores (same logic as submit-guesses handler)
  let correctCount = 0;
  guessers.forEach(name => {
    if (state.guesses[name] === state.currentPrompt) {
      state.streaks[name] = (state.streaks[name] || 0) + 1;
      const streakBonus = (state.streaks[name] - 1) * 50;
      let speedBonus = 0;
      if (state.timerSeconds > 0 && state.guessTimestamps[name] != null) {
        speedBonus = Math.round((state.guessTimestamps[name] / state.timerSeconds) * 50);
      }
      const pts = 100 + streakBonus + speedBonus;
      state.roundScores[name] = pts;
      state.scores[name] = (state.scores[name] || 0) + pts;
      correctCount++;
    } else {
      state.streaks[name] = 0;
    }
  });

  if (correctCount > 0) {
    const rankerBonus = correctCount * 25;
    state.roundScores[ranker] = (state.roundScores[ranker] || 0) + rankerBonus;
    state.scores[ranker] = (state.scores[ranker] || 0) + rankerBonus;
  }

  const creator = state.currentPromptCreator;
  if (creator && state.players.includes(creator) && creator !== ranker) {
    state.roundScores[creator] = (state.roundScores[creator] || 0) + 50;
    state.scores[creator] = (state.scores[creator] || 0) + 50;
  }

  const isLastTurn = state.currentRound >= state.totalRounds && state.currentTurnInRound >= state.players.length;

  // Build result data
  let bannerText, bannerClass;
  if (correctCount === 0) {
    bannerClass = 'result-banner wrong-banner';
    bannerText = 'Nobody got it right!';
  } else if (correctCount === guessers.length) {
    bannerClass = 'result-banner correct-banner';
    bannerText = 'Everyone got it!';
  } else {
    bannerClass = 'result-banner correct-banner';
    bannerText = `${correctCount}/${guessers.length} guessed correctly!`;
  }

  const promptHtml = esc(state.currentPrompt) +
    (state.currentPromptCreator ? `<div class="creator-bonus" style="margin-top:6px;">Written by ${esc(state.currentPromptCreator)} (+50 bonus!)</div>` : '');

  const roundScoresHtml = guessers.map(name => {
    const guessedRight = state.guesses[name] === state.currentPrompt;
    const pts = state.roundScores[name] || 0;
    let label = guessedRight ? '&#10003;' : '&#10007;';
    return `<div class="score-row">
      <span class="score-name">${esc(name)} ${label}</span>
      <span class="score-value">+${pts}</span>
    </div>`;
  }).join('') + `<div class="score-row ranker">
    <span class="score-name">${esc(ranker)} <span style="font-weight:400;font-size:0.8rem;color:var(--text-dim)">${state.roundScores[ranker] > 0 ? 'ranked well!' : 'ranker'}</span></span>
    <span class="score-value">${state.roundScores[ranker] > 0 ? '+' + state.roundScores[ranker] : '-'}</span>
  </div>`;

  const resultMsg = {
    type: 'result',
    roundLabel: getRoundLabel(),
    promptHtml,
    bannerClass,
    bannerText,
    roundScoresHtml,
    scores: { ...state.scores },
    correctCount,
    isLastTurn,
  };

  // Send to all clients
  Network.broadcast(resultMsg);

  // Show on host too
  showResults(correctCount, guessers.length);

  // Auto-advance after 8 seconds (owns turn progression in network mode)
  const turnId = state._turnId;
  setTimeout(() => advanceTurn(turnId), 8000);
}

// Once-guarded turn advance, shared by local Next and network auto-advance.
function advanceTurn(turnId) {
  if (turnId !== state._turnId || state._advanceDone) return;
  state._advanceDone = true;
  const isLastTurn = state.currentRound >= state.totalRounds && state.currentTurnInRound >= state.players.length;
  if (isLastTurn) {
    if (state.networkMode === 'host') networkShowGameOver();
    else showGameOver();
  } else {
    state.rankerIndex = (state.rankerIndex + 1) % state.players.length;
    if (state.currentTurnInRound >= state.players.length) {
      state.currentRound++;
      state.currentTurnInRound = 0;
    }
    startTurn();
  }
}

function networkShowGameOver() {
  if (state._gameOverDone) return; // gameover once
  state._gameOverDone = true;
  // Skip vote for network mode MVP
  const sorted = [...state.players].sort((a, b) => (state.scores[b] || 0) - (state.scores[a] || 0));
  const topScore = state.scores[sorted[0]] || 0;
  const winners = sorted.filter(p => (state.scores[p] || 0) === topScore);
  const winnerText = winners.length === 1 ? `${winners[0]} wins!` : `It's a tie! ${winners.join(' & ')}`;

  Network.broadcast({
    type: 'gameover',
    winnerText,
    scores: { ...state.scores },
    bestPromptHtml: '',
  });

  showFinalGameOver(null);
}

// ============================================================
//  NEXT TURN / NEXT ROUND / GAME OVER
// ============================================================
$('#next-round-btn').addEventListener('click', () => {
  if (state.networkMode !== 'local') return; // auto-advance owns network turns
  advanceTurn(state._turnId);
});

function showGameOver() {
  if (state.usedCustomPrompts.length >= 2) {
    showVoteScreen();
  } else {
    showFinalGameOver(null);
  }
}

function showFinalGameOver(bestPrompt) {
  if (state._finalShown) return;
  state._finalShown = true;
  const sorted = [...state.players].sort((a, b) => (state.scores[b] || 0) - (state.scores[a] || 0));
  const topScore = state.scores[sorted[0]] || 0;
  const winners = sorted.filter(p => (state.scores[p] || 0) === topScore);

  if (winners.length === 1) {
    $('#winner-text').textContent = `${winners[0]} wins!`;
  } else {
    $('#winner-text').textContent = `It's a tie! ${winners.join(' & ')}`;
  }

  const bpEl = $('#best-prompt-result');
  if (bestPrompt) {
    bpEl.innerHTML = `<div class="best-prompt-card">
      <div class="best-label">Best Prompt</div>
      <div class="best-text">${esc(bestPrompt.text)}</div>
      <div class="best-meta">by ${esc(bestPrompt.creator)} - ${bestPrompt.votes} vote${bestPrompt.votes !== 1 ? 's' : ''}</div>
    </div>`;
  } else {
    bpEl.innerHTML = '';
  }

  renderTotalScores('#final-scores');
  SFX.victory(); haptic([50, 50, 50, 50]);
  showScreen('gameover');
  launchConfetti();
}

// ============================================================
//  BEST PROMPT VOTE
// ============================================================
function showVoteScreen() {
  state.promptVotes = {};

  const tabsEl = $('#voter-tabs');
  tabsEl.innerHTML = state.players.map((name, i) =>
    `<button class="guesser-tab ${i === 0 ? 'active' : ''}" data-index="${i}">${esc(name)}</button>`
  ).join('');

  const optionsEl = $('#vote-options');
  optionsEl.innerHTML = state.usedCustomPrompts.map((p, i) =>
    `<button class="vote-option" data-index="${i}">
      ${esc(p.text)}
      <span class="vote-creator">by ${esc(p.creator)}</span>
    </button>`
  ).join('');

  let currentVoter = state.players[0];
  updateVoteUI(currentVoter);

  tabsEl.onclick = (e) => {
    if (e.target.classList.contains('guesser-tab')) {
      currentVoter = state.players[+e.target.dataset.index];
      $$('#voter-tabs .guesser-tab').forEach(t => t.classList.remove('active'));
      e.target.classList.add('active');
      updateVoteUI(currentVoter);
    }
  };

  optionsEl.onclick = (e) => {
    const btn = e.target.closest('.vote-option');
    if (!btn) return;
    const idx = +btn.dataset.index;
    state.promptVotes[currentVoter] = idx;
    SFX.tap(); haptic(15);

    const tab = tabsEl.querySelector(`[data-index="${state.players.indexOf(currentVoter)}"]`);
    if (tab) tab.classList.add('guessed');
    updateVoteUI(currentVoter);

    const nextUn = state.players.find(p => state.promptVotes[p] == null && p !== currentVoter);
    const allVoted = state.players.every(p => state.promptVotes[p] != null);
    $('#submit-votes-btn').disabled = !allVoted;

    if (nextUn) {
      setTimeout(() => {
        currentVoter = nextUn;
        $$('#voter-tabs .guesser-tab').forEach(t => t.classList.remove('active'));
        const nextTab = tabsEl.querySelector(`[data-index="${state.players.indexOf(nextUn)}"]`);
        if (nextTab) nextTab.classList.add('active');
        updateVoteUI(nextUn);
      }, 400);
    }
  };

  showScreen('vote');
}

function updateVoteUI(voter) {
  $('#voter-label').textContent = `${voter}'s pick`;
  const selected = state.promptVotes[voter];
  $$('.vote-option').forEach((opt, i) => {
    opt.classList.toggle('selected', i === selected);
  });
}

$('#submit-votes-btn').addEventListener('click', () => {
  const tally = {};
  state.usedCustomPrompts.forEach((_, i) => tally[i] = 0);
  Object.values(state.promptVotes).forEach(idx => {
    tally[idx] = (tally[idx] || 0) + 1;
  });

  let bestIdx = 0;
  let bestCount = 0;
  Object.entries(tally).forEach(([idx, count]) => {
    if (count > bestCount) { bestIdx = +idx; bestCount = count; }
  });

  const best = state.usedCustomPrompts[bestIdx];
  showFinalGameOver({ text: best.text, creator: best.creator, votes: bestCount });
});

// ============================================================
//  SHARE RESULTS
// ============================================================
$('#share-results-btn').addEventListener('click', () => {
  const sorted = [...state.players].sort((a, b) => (state.scores[b] || 0) - (state.scores[a] || 0));
  const lines = ['Rank & Guess - Final Scores', ''];
  sorted.forEach((name, i) => {
    const medal = i === 0 ? '1st' : i === 1 ? '2nd' : i === 2 ? '3rd' : `${i + 1}th`;
    lines.push(`${medal}: ${name} - ${state.scores[name] || 0} pts`);
  });
  lines.push('', 'Play at: https://djsaunders1997.github.io/id-game/');

  const text = lines.join('\n');

  if (navigator.share) {
    navigator.share({ title: 'Rank & Guess Results', text }).catch(() => {});
  } else if (navigator.clipboard) {
    navigator.clipboard.writeText(text).then(() => {
      const btn = $('#share-results-btn');
      btn.textContent = 'Copied!';
      setTimeout(() => { btn.textContent = 'Share Results'; }, 2000);
    }).catch(() => {});
  }
  SFX.tap(); haptic(15);
});

$('#play-again-btn').addEventListener('click', () => {
  state.currentRound = 1;
  state.currentTurnInRound = 0;
  state.rankerIndex = 0;
  state.usedPrompts = [];
  state.currentPromptCreator = null;
  state.scores = {};
  state.streaks = {};
  state.usedCustomPrompts = [];
  state.promptVotes = {};
  state.players.forEach(p => { state.scores[p] = 0; state.streaks[p] = 0; });

  if (state.activeCategories.includes('custom')) {
    state.customPrompts = [];
    state.submitPlayerIndex = 0;
    showSubmitScreen();
  } else {
    buildPoolAndStart();
  }
});

$('#new-game-btn').addEventListener('click', () => {
  if (state.networkMode !== 'local') {
    Network.destroy();
    state.networkMode = 'local';
    state.peerMap = {};
    // Reset lobby UI
    $('#lobby-menu').style.display = '';
    $('#lobby-room-info').style.display = 'none';
    $('#lobby-host-actions').style.display = 'none';
    $('#lobby-client-wait').style.display = 'none';
    $('#host-game-btn').disabled = false;
    $('#host-game-btn').textContent = 'Host Game';
    $('#join-game-btn').disabled = false;
    $('#join-game-btn').textContent = 'Join';
    showScreen('lobby');
    return;
  }

  state.customPrompts = [];
  state.totalRounds = 2;
  state.submitPlayerIndex = 0;
  state.currentPromptCreator = null;
  state.activeCategories = ['standard'];
  state.playMode = 'digital';
  state.pickCount = 3;
  state.guessOptionCount = 4;
  state.cardReplace = 'used';
  state.showRankingOnPhone = false;
  state.rankerEntersGuesses = true;
  $$('.pack-card').forEach(b => {
    b.classList.toggle('active', b.dataset.cat === 'standard');
  });
  $$('#mode-toggle .mode-btn').forEach(b => {
    b.classList.toggle('active', b.dataset.mode === 'digital');
  });
  $('#mode-description').textContent = modeDescriptions.digital;
  $('#physical-settings').style.display = 'none';
  $('#pick-count-num').textContent = '3';
  $('#guess-count-num').textContent = '4';
  $$('#replace-toggle .mode-btn').forEach(b => b.classList.toggle('active', b.dataset.replace === 'used'));
  $$('#show-ranking-toggle .mode-btn').forEach(b => b.classList.toggle('active', b.dataset.val === 'false'));
  $$('#guesser-entry-toggle .mode-btn').forEach(b => b.classList.toggle('active', b.dataset.val === 'true'));
  $('#rounds-num').textContent = '2';
  renderPlayers();
  renderCustomPrompts();
  updateActiveCategories();
  showScreen('home');
});

// ============================================================
//  INIT
// ============================================================
initCategoryToggles();
renderPlayers();
renderCustomPrompts();
updateActiveCategories();

// ============================================================
//  LOBBY (online multiplayer)
// ============================================================
function showWaitScreen(message, detail, sub, opts) {
  $('#wait-message').textContent = message || 'Waiting...';
  $('#wait-detail').textContent = detail || '';
  $('#wait-sub').textContent = sub || '';

  // Player progress dots
  const progressEl = $('#wait-progress');
  const listEl = $('#wait-progress-list');
  state._waitPlayers = opts?.players || [];
  if (opts?.players?.length) {
    listEl.innerHTML = opts.players.map((name, i) =>
      `<div class="wait-player-dot" data-index="${i}"><span class="dot"></span>${esc(name)}</div>`
    ).join('');
    progressEl.style.display = 'block';
  } else {
    progressEl.style.display = 'none';
    listEl.innerHTML = '';
  }

  // Emoji picker only in networked games
  $('#emoji-picker').style.display = state.networkMode !== 'local' ? 'flex' : 'none';

  showScreen('wait'); // before startTimer: showScreen stops the timer

  // Optional timer on the wait screen
  if (opts?.timer > 0) {
    startTimer(
      opts.timer,
      $('#wait-timer-fill'),
      $('#wait-timer-text'),
      $('#wait-timer'),
      opts.onExpire || null
    );
  } else {
    $('#wait-timer').style.display = 'none';
  }
}

function updateWaitProgress(donePlayers) {
  $$('#wait-progress-list .wait-player-dot').forEach(dot => {
    if (donePlayers.includes((state._waitPlayers || [])[+dot.dataset.index])) {
      dot.classList.add('done');
    }
  });
}

// ============================================================
//  EMOJI REACTIONS
// ============================================================
function spawnEmojiFloat(emoji, senderName) {
  const overlay = $('#emoji-overlay');
  const el = document.createElement('div');
  el.className = 'emoji-float';
  el.textContent = emoji;
  if (senderName) {
    const label = document.createElement('span');
    label.className = 'emoji-sender';
    label.textContent = senderName;
    el.appendChild(label);
  }
  el.style.left = (15 + Math.random() * 70) + '%';
  el.style.bottom = '10%';
  overlay.appendChild(el);
  el.addEventListener('animationend', () => el.remove());
}

let _emojiCooldown = false;
$('#emoji-picker').addEventListener('click', (e) => {
  const btn = e.target.closest('.emoji-btn');
  if (!btn || _emojiCooldown) return;
  const emoji = btn.dataset.emoji;

  _emojiCooldown = true;
  setTimeout(() => { _emojiCooldown = false; }, 300);

  SFX.tap();
  haptic(15);
  btn.style.transform = 'scale(1.3)';
  setTimeout(() => { btn.style.transform = ''; }, 150);

  const myName = state.networkMode !== 'local' ? Network.myName : '';

  if (state.networkMode === 'host') {
    Network.broadcast({ type: 'emoji-burst', emoji, sender: myName });
    spawnEmojiFloat(emoji, myName);
  } else if (state.networkMode === 'client') {
    Network.sendToHost({ type: 'emoji-reaction', emoji, sender: myName });
    spawnEmojiFloat(emoji, myName);
  }
});

// ---- Photo reactions ----
function compressImage(file) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement('canvas');
      const size = 150;
      canvas.width = size;
      canvas.height = size;
      const ctx = canvas.getContext('2d');
      const min = Math.min(img.width, img.height);
      const sx = (img.width - min) / 2;
      const sy = (img.height - min) / 2;
      ctx.drawImage(img, sx, sy, min, min, 0, 0, size, size);
      resolve(canvas.toDataURL('image/jpeg', 0.5));
    };
    img.src = URL.createObjectURL(file);
  });
}

function spawnPhotoFloat(dataUrl, senderName) {
  const overlay = $('#emoji-overlay');
  const el = document.createElement('div');
  el.className = 'photo-float';
  const imgEl = document.createElement('img');
  imgEl.src = dataUrl;
  el.appendChild(imgEl);
  if (senderName) {
    const label = document.createElement('span');
    label.className = 'emoji-sender';
    label.textContent = senderName;
    el.appendChild(label);
  }
  el.style.left = (10 + Math.random() * 60) + '%';
  el.style.top = (15 + Math.random() * 40) + '%';
  overlay.appendChild(el);
  el.addEventListener('animationend', () => el.remove());
}

$('#emoji-cam-btn').addEventListener('click', () => {
  $('#emoji-cam-input').click();
});

$('#emoji-cam-input').addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  e.target.value = '';

  const dataUrl = await compressImage(file);
  const myName = state.networkMode !== 'local' ? Network.myName : '';

  if (state.networkMode === 'host') {
    Network.broadcast({ type: 'photo-burst', photo: dataUrl, sender: myName });
    spawnPhotoFloat(dataUrl, myName);
  } else if (state.networkMode === 'client') {
    Network.sendToHost({ type: 'photo-reaction', photo: dataUrl, sender: myName });
    spawnPhotoFloat(dataUrl, myName);
  }
  SFX.select();
  haptic(30);
});

function renderLobbyPlayers() {
  const players = Network.getPlayerList();
  const el = $('#lobby-player-list');
  el.innerHTML = players.map(p =>
    `<div class="player-chip">${esc(p.name)}${p.peerId === 'host' ? ' (host)' : ''}</div>`
  ).join('');
  $('#lobby-status').textContent = `${players.length} player${players.length !== 1 ? 's' : ''} connected`;

  if (Network.isHost) {
    const btn = $('#lobby-start-btn');
    if (players.length >= 3) {
      btn.disabled = false;
      btn.textContent = 'Start Game';
    } else {
      btn.disabled = true;
      btn.textContent = `Start Game (need ${3 - players.length} more)`;
    }
  }
}

$('#play-local-btn').addEventListener('click', () => {
  state.networkMode = 'local';
  SFX.tap(); haptic(15);
  showScreen('home');
});

$('#lobby-name-input').addEventListener('input', () => {
  $('#lobby-name-error').style.display = 'none';
});

$('#host-game-btn').addEventListener('click', async () => {
  const name = $('#lobby-name-input').value.trim();
  if (!name) {
    $('#lobby-name-error').style.display = 'block';
    $('#lobby-name-input').focus();
    return;
  }

  SFX.tap(); haptic(15);
  $('#host-game-btn').disabled = true;
  $('#host-game-btn').textContent = 'Creating...';

  try {
    const code = await Network.createRoom(name);
    state.networkMode = 'host';

    $('#lobby-menu').style.display = 'none';
    $('#lobby-room-info').style.display = 'block';
    $('#lobby-host-actions').style.display = 'block';
    $('#lobby-room-code').textContent = code;

    const joinUrl = window.location.origin + window.location.pathname + '?room=' + code;
    $('#lobby-join-link').value = joinUrl;
    $('#lobby-join-link-area').style.display = 'block';
    if (navigator.share) {
      $('#share-link-btn').style.display = 'block';
    }

    Network.on('player-join', (peerId, playerName) => {
      SFX.tap(); haptic(15);
      renderLobbyPlayers();
      Network.broadcast({ type: 'lobby-update', players: Network.getPlayerList().map(p => p.name) });
    });

    Network.on('player-leave', () => {
      renderLobbyPlayers();
      Network.broadcast({ type: 'lobby-update', players: Network.getPlayerList().map(p => p.name) });
    });

    Network.on('message', hostHandleMessage);

    renderLobbyPlayers();
  } catch (err) {
    console.error('[Host]', err);
    $('#lobby-name-error').textContent = 'Could not create room - PeerJS server may be down, try again';
    $('#lobby-name-error').style.display = 'block';
    $('#host-game-btn').disabled = false;
    $('#host-game-btn').textContent = 'Host Game';
  }
});

$('#join-game-btn').addEventListener('click', async () => {
  const name = $('#lobby-name-input').value.trim();
  const code = $('#room-code-input').value.trim().toUpperCase();
  if (!name) {
    $('#lobby-name-error').style.display = 'block';
    $('#lobby-name-input').focus();
    return;
  }
  if (!code || code.length !== 4) {
    $('#lobby-join-error').textContent = 'Enter a 4-letter room code';
    $('#lobby-join-error').style.display = 'block';
    $('#room-code-input').focus();
    return;
  }
  $('#lobby-join-error').style.display = 'none';

  SFX.tap(); haptic(15);
  $('#join-game-btn').disabled = true;
  $('#join-game-btn').textContent = '...';

  try {
    Network.on('message', clientHandleMessage); // before join: ack/lobby-update
    const ack = await Network.joinRoom(code, name);
    state.networkMode = 'client';

    $('#lobby-menu').style.display = 'none';
    $('#lobby-room-info').style.display = 'block';
    $('#lobby-client-wait').style.display = 'block';
    $('#lobby-room-code').textContent = code;
    if (!ack?.players) {
      $('#lobby-player-list').innerHTML = `<div class="player-chip">${esc(name)} (you)</div>`;
    }
    $('#lobby-status').textContent = 'Connected! Waiting for host...';
  } catch (err) {
    console.error('[Join]', err);
    const msg = err.message?.includes('Name already taken')
      ? err.message
      : err.message?.includes('timed out')
      ? 'Connection timed out - is the host still in the lobby?'
      : 'Could not connect - check the code and try again';
    $('#lobby-join-error').textContent = msg;
    $('#lobby-join-error').style.display = 'block';
    $('#join-game-btn').disabled = false;
    $('#join-game-btn').textContent = 'Join';
  }
});

$('#room-code-input').addEventListener('input', () => {
  $('#lobby-join-error').style.display = 'none';
});

$('#lobby-start-btn').addEventListener('click', () => {
  if (!Network.isHost) return;
  const players = Network.getPlayerList();
  if (players.length < 3) return;

  state.players = players.map(p => p.name);
  state.peerMap = {};
  players.forEach(p => { state.peerMap[p.name] = p.peerId; });

  // Use default settings for online mode
  state.activeCategories = ['standard'];
  state.totalRounds = 2;
  state.timerSeconds = 120;
  state.playMode = 'digital';

  Network.broadcast({
    type: 'game-start',
    players: state.players,
    config: {
      totalRounds: state.totalRounds,
      timerSeconds: state.timerSeconds,
    }
  });

  SFX.roundStart(); haptic(30);
  buildPoolAndStart();
});

// ---- Copy / Share join link ----
$('#copy-link-btn').addEventListener('click', () => {
  const link = $('#lobby-join-link').value;
  navigator.clipboard.writeText(link).then(() => {
    const btn = $('#copy-link-btn');
    btn.textContent = 'Copied!';
    setTimeout(() => { btn.textContent = 'Copy'; }, 2000);
  }).catch(() => {
    $('#lobby-join-link').select();
  });
  SFX.tap(); haptic(15);
});

$('#lobby-join-link').addEventListener('click', () => {
  $('#lobby-join-link').select();
});

$('#share-link-btn').addEventListener('click', () => {
  const link = $('#lobby-join-link').value;
  const code = Network.roomCode;
  navigator.share({
    title: 'Join Rank & Guess',
    text: `Join my Rank & Guess game! Room code: ${code}`,
    url: link,
  }).catch(() => {});
  SFX.tap(); haptic(15);
});

// ---- Auto-join from URL ?room= param ----
(function checkUrlRoom() {
  const params = new URLSearchParams(window.location.search);
  const room = params.get('room');
  if (room) {
    const code = room.toUpperCase();
    state._joinRoomCode = code;
    // Hide full lobby, show join-only view
    $('#lobby-menu').style.display = 'none';
    $('#lobby-join-direct').style.display = 'block';
    $('#lobby-direct-code').textContent = code;
    window.history.replaceState({}, '', window.location.pathname);
  }
})();

$('#direct-join-btn').addEventListener('click', async () => {
  const name = $('#direct-name-input').value.trim();
  if (!name) {
    $('#direct-name-error').style.display = 'block';
    $('#direct-name-input').focus();
    return;
  }
  $('#direct-name-error').style.display = 'none';
  $('#direct-join-error').style.display = 'none';
  $('#direct-join-btn').disabled = true;
  $('#direct-join-btn').textContent = 'Joining...';

  try {
    Network.on('message', clientHandleMessage); // before join: ack/lobby-update
    const ack = await Network.joinRoom(state._joinRoomCode, name);
    state.networkMode = 'client';

    $('#lobby-join-direct').style.display = 'none';
    $('#lobby-room-info').style.display = 'block';
    $('#lobby-client-wait').style.display = 'block';
    $('#lobby-room-code').textContent = state._joinRoomCode;
    if (!ack?.players) {
      $('#lobby-player-list').innerHTML = `<div class="player-chip">${esc(name)} (you)</div>`;
    }
    $('#lobby-status').textContent = 'Connected! Waiting for host...';
  } catch (err) {
    console.error('[Direct join]', err);
    const msg = err.message?.includes('Name already taken')
      ? err.message
      : err.message?.includes('timed out')
      ? 'Connection timed out - is the host still in the lobby?'
      : 'Could not connect - check the code and try again';
    $('#direct-join-error').textContent = msg;
    $('#direct-join-error').style.display = 'block';
    $('#direct-join-btn').disabled = false;
    $('#direct-join-btn').textContent = 'Join Game';
  }
});

$('#direct-name-input').addEventListener('input', () => {
  $('#direct-name-error').style.display = 'none';
});

$('#direct-name-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') $('#direct-join-btn').click();
});

// ============================================================
//  HOST MESSAGE HANDLER
// ============================================================
function hostHandleMessage(peerId, msg) {
  switch (msg.type) {
    case 'submitted-prompts': {
      const playerName = msg.playerName;
      msg.prompts.forEach(text => {
        if (!state.customPrompts.some(p => p.text === text)) {
          state.customPrompts.push({ text, creator: playerName });
        }
      });
      state._networkSubmitted = state._networkSubmitted || {};
      state._networkSubmitted[playerName] = true;
      // Check if all players submitted
      if (state.players.every(p => state._networkSubmitted[p])) {
        buildPoolAndStart();
      }
      break;
    }

    case 'picked-prompt': {
      const idx = msg.index;
      if (state.peerMap[state.players[state.rankerIndex]] !== peerId) break;
      if (state._pickOptions && state._pickOptions[idx]) {
        pickedPromptObj = state._pickOptions[idx];
        $('#pick-prompt-btn').click();
      }
      break;
    }

    case 'confirmed-ranking': {
      if (state.peerMap[state.players[state.rankerIndex]] !== peerId) break;
      if (!Array.isArray(msg.ranking)) break;
      state.currentRanking = msg.ranking;
      $('#confirm-ranking-btn').click();
      break;
    }

    case 'sort-done': {
      if (state.peerMap[state.players[state.rankerIndex]] !== peerId) break;
      $('#sort-done-btn').click();
      break;
    }

    case 'guessed': {
      // Validates guesser, sender peer and that the prompt is an option.
      recordNetworkGuess(msg.playerName, msg.prompt, peerId);
      break;
    }

    case 'emoji-reaction': {
      Network.broadcast({ type: 'emoji-burst', emoji: msg.emoji, sender: msg.sender });
      spawnEmojiFloat(msg.emoji, msg.sender);
      break;
    }

    case 'photo-reaction': {
      Network.broadcast({ type: 'photo-burst', photo: msg.photo, sender: msg.sender });
      spawnPhotoFloat(msg.photo, msg.sender);
      break;
    }

    case 'voted': {
      state.promptVotes[msg.playerName] = msg.index;
      const tab = document.querySelector(`#voter-tabs [data-index="${state.players.indexOf(msg.playerName)}"]`);
      if (tab) tab.classList.add('guessed');
      const allVoted = state.players.every(p => state.promptVotes[p] != null);
      $('#submit-votes-btn').disabled = !allVoted;
      break;
    }
  }
}

// ============================================================
//  CLIENT MESSAGE HANDLER
// ============================================================
function clientHandleMessage(from, msg) {
  switch (msg.type) {
    case 'error': {
      // Rejected by host (e.g. duplicate name) — reset to join form
      Network.destroy();
      state.networkMode = 'local';
      $('#lobby-room-info').style.display = 'none';
      $('#lobby-client-wait').style.display = 'none';
      if (state._joinRoomCode) {
        // Came from direct-join link
        $('#lobby-join-direct').style.display = 'block';
        $('#direct-join-error').textContent = msg.message;
        $('#direct-join-error').style.display = 'block';
        $('#direct-join-btn').disabled = false;
        $('#direct-join-btn').textContent = 'Join Game';
      } else {
        $('#lobby-menu').style.display = 'block';
        $('#lobby-join-error').textContent = msg.message;
        $('#lobby-join-error').style.display = 'block';
        $('#join-game-btn').disabled = false;
        $('#join-game-btn').textContent = 'Join';
      }
      break;
    }

    case 'joined':
    case 'lobby-update': {
      const el = $('#lobby-player-list');
      el.innerHTML = msg.players.map(name =>
        `<div class="player-chip">${esc(name)}${name === Network.myName ? ' (you)' : ''}</div>`
      ).join('');
      $('#lobby-status').textContent = `${msg.players.length} players connected`;
      break;
    }

    case 'game-start': {
      state.players = msg.players;
      state.timerSeconds = msg.config.timerSeconds;
      state.totalRounds = msg.config.totalRounds;
      state.scores = {};
      state.streaks = {};
      state.players.forEach(p => { state.scores[p] = 0; state.streaks[p] = 0; });
      state._gameOverDone = false;
      state._finalShown = false;
      SFX.roundStart(); haptic(30);
      showWaitScreen('Game starting...', '', '');
      break;
    }

    case 'submit-prompts': {
      clientShowSubmitScreen();
      break;
    }

    case 'wait': {
      showWaitScreen(msg.message, msg.detail, msg.sub, {
        players: msg.players,
        timer: msg.timer,
      });
      break;
    }

    case 'pick-prompt': {
      clientShowPickPrompt(msg);
      break;
    }

    case 'secret-ranking': {
      clientShowSecretRanking(msg);
      break;
    }

    case 'sort-cards': {
      clientShowSortScreen(msg);
      break;
    }

    case 'guess': {
      clientShowGuessScreen(msg);
      break;
    }

    case 'guess-update': {
      state._guessedPlayers = msg.guessedPlayers;
      // Update guess screen tabs
      $$('#guesser-tabs .guesser-tab').forEach(tab => {
        if (msg.guessedPlayers.includes((state._tabGuessers || [])[+tab.dataset.index])) {
          tab.classList.add('guessed');
        }
      });
      // Update wait screen progress (ranker sees this)
      updateWaitProgress(msg.guessedPlayers);
      break;
    }

    case 'result': {
      clientShowResult(msg);
      break;
    }

    case 'vote': {
      clientShowVote(msg);
      break;
    }

    case 'emoji-burst': {
      if (msg.sender !== Network.myName) {
        spawnEmojiFloat(msg.emoji, msg.sender);
      }
      break;
    }

    case 'photo-burst': {
      if (msg.sender !== Network.myName) {
        spawnPhotoFloat(msg.photo, msg.sender);
      }
      break;
    }

    case 'gameover': {
      clientShowGameOver(msg);
      break;
    }
  }
}

// ============================================================
//  CLIENT SCREEN RENDERERS
// ============================================================
function clientShowSubmitScreen() {
  state.playerSubmittedThisRound = [];
  const input = $('#submit-prompt-input');
  input.value = '';
  $('#submit-player-name').textContent = Network.myName;
  $('#submitted-prompts').innerHTML = '';
  $('#submit-prompt-hint').textContent = 'Add at least 1 prompt';
  const btn = $('#submit-done-btn');
  btn.disabled = true;
  btn.textContent = 'Submit Prompts';
  btn._networkSubmit = true;
  showScreen('submit');
  input.focus();
}

function clientShowPickPrompt(msg) {
  state._pickDone = false; // new turn for this client
  const optionsEl = $('#prompt-pick-options');
  optionsEl.innerHTML = msg.options.map((text, i) =>
    `<button class="prompt-pick-option" data-index="${i}">${esc(text)}</button>`
  ).join('');

  let selectedIdx = null;
  optionsEl.onclick = (e) => {
    const btn = e.target.closest('.prompt-pick-option');
    if (!btn) return;
    selectedIdx = +btn.dataset.index;
    $$('.prompt-pick-option').forEach(b => b.classList.remove('selected'));
    btn.classList.add('selected');
    $('#pick-prompt-btn').disabled = false;
    SFX.tap(); haptic(15);
  };

  $('#pick-round-label').textContent = msg.roundLabel;
  $('#pick-ranker-name').textContent = Network.myName;
  $('#pick-hint-text').textContent = "Pick the one you like best - don't let anyone see!";
  $('#pick-prompt-btn').disabled = true;
  $('#pick-prompt-btn')._networkPick = () => selectedIdx;
  showScreen('pick'); // before startTimer: showScreen stops the timer
  startTimer(30, $('#pick-timer-fill'), $('#pick-timer-text'), $('#pick-timer'), () => {
    if (selectedIdx == null) {
      selectedIdx = Math.floor(Math.random() * msg.options.length);
    }
    $('#pick-prompt-btn').disabled = false;
    $('#pick-prompt-btn').click();
  });
}

function clientShowSecretRanking(msg) {
  state._rankingDone = false; // new turn for this client
  const ranker = Network.myName;
  $('#secret-round-label').textContent = msg.roundLabel;
  $('#secret-ranker-name').textContent = ranker;
  $('#secret-prompt-text').textContent = msg.prompt;

  state.currentRanking = [...msg.players];
  renderRankList();
  showScreen('secret');

  startTimer(
    msg.timerSeconds || state.timerSeconds,
    $('#secret-timer-fill'),
    $('#secret-timer-text'),
    $('#secret-timer'),
    () => { $('#confirm-ranking-btn').click(); }
  );
}

function clientShowSortScreen(msg) {
  state._rankingDone = false;
  $('#sort-round-label').textContent = msg.roundLabel;
  $('#sort-ranker-name').textContent = Network.myName;
  $('#sort-prompt-text').textContent = msg.prompt;

  SFX.roundStart(); haptic(30);
  showScreen('sort');

  startTimer(
    msg.timerSeconds || state.timerSeconds,
    $('#sort-timer-fill'),
    $('#sort-timer-text'),
    $('#sort-timer'),
    () => { $('#sort-done-btn').click(); }
  );
}

function clientShowGuessScreen(msg) {
  // Used by client guessers and by the host when the host is a guesser.
  const guessers = msg.guessers || state.players.filter(p => p !== msg.ranker);
  const timerSeconds = msg.timerSeconds ?? state.timerSeconds;
  state._guessedPlayers = [];
  $('#guess-round-label').textContent = msg.roundLabel;
  $('#guess-header-text').textContent = 'Guess the prompt!';

  const revealEl = $('#ranking-reveal');
  const rankingSection = revealEl.parentElement;
  if (msg.ranking && msg.ranking.length > 0) {
    rankingSection.style.display = '';
    revealEl.innerHTML = msg.ranking.map((name, i) =>
      `<div class="rank-item">
        <span class="rank-number">${i + 1}</span>
        <span class="rank-name">${esc(name)}</span>
      </div>`
    ).join('');
  } else {
    rankingSection.style.display = 'none';
  }

  // Hide tabs in client mode - just show your own guess
  $('#guesser-tabs').innerHTML = '';

  const optionsEl = $('#guess-options');
  optionsEl.innerHTML = msg.options.map((opt, i) =>
    `<button class="guess-option" data-index="${i}">${esc(opt)}</button>`
  ).join('');

  let guessLocked = false;
  const submitGuess = (prompt) => {
    if (guessLocked) return;
    guessLocked = true;
    SFX.swoosh(); haptic(30);

    if (state.networkMode === 'host') {
      // Host-guesser: record directly, there is no hostConn to send through.
      recordNetworkGuess(Network.myName, prompt, 'host');
    } else {
      Network.sendToHost({
        type: 'guessed',
        playerName: Network.myName,
        prompt,
      });
    }

    const overlay = document.getElementById('guess-overlay');
    overlay.querySelector('.overlay-name').textContent = Network.myName;
    overlay.querySelector('.overlay-text').textContent = 'Guess locked in!';
    overlay.classList.add('visible');

    const turnId = state._turnId;
    setTimeout(() => {
      overlay.classList.remove('visible');
      // Last guess may already have triggered results; never overwrite them.
      if (turnId !== state._turnId || state._resultsDone) return;
      showWaitScreen('Guess locked in!', 'Waiting for everyone to guess...', '', {
        players: guessers,
      });
      updateWaitProgress([...new Set([...(state._guessedPlayers || []), Network.myName])]);
    }, 1200);
  };

  optionsEl.onclick = (e) => {
    const btn = e.target.closest('.guess-option');
    if (!btn || guessLocked) return;
    $$('.guess-option').forEach(o => o.classList.remove('selected'));
    btn.classList.add('selected');
    submitGuess(msg.options[+btn.dataset.index]);
  };

  $('#submit-guesses-btn').style.display = 'none';
  $('#guesser-label').textContent = 'Pick your guess';
  showScreen('guess'); // before startTimer: showScreen stops the timer

  // Visible guess timer; auto-guess on expiry.
  startTimer(
    timerSeconds,
    $('#guess-timer-fill'),
    $('#guess-timer-text'),
    $('#guess-timer'),
    () => submitGuess(msg.options[Math.floor(Math.random() * msg.options.length)])
  );
}

function clientShowResult(msg) {
  $('#result-round-label').textContent = msg.roundLabel;
  $('#result-prompt-text').innerHTML = msg.promptHtml;

  const banner = $('#result-banner');
  banner.className = msg.bannerClass;
  banner.textContent = msg.bannerText;

  $('#round-scores').innerHTML = msg.roundScoresHtml;
  renderClientTotalScores(msg.scores);

  if (msg.correctCount > 0) { SFX.correct(); haptic([50, 30, 100]); }
  else { SFX.wrong(); haptic(200); }

  const nextBtn = $('#next-round-btn');
  nextBtn.textContent = msg.isLastTurn ? 'See Final Scores' : 'Next';
  nextBtn.style.display = 'none';
  showScreen('result');
}

function clientShowVote(msg) {
  const optionsEl = $('#vote-options');
  optionsEl.innerHTML = msg.prompts.map((p, i) =>
    `<button class="vote-option" data-index="${i}">
      ${esc(p.text)}
      <span class="vote-creator">by ${esc(p.creator)}</span>
    </button>`
  ).join('');

  $('#voter-tabs').innerHTML = '';
  $('#voter-label').textContent = 'Pick your favourite';

  optionsEl.onclick = (e) => {
    const btn = e.target.closest('.vote-option');
    if (!btn) return;
    $$('.vote-option').forEach(o => o.classList.remove('selected'));
    btn.classList.add('selected');
    SFX.tap(); haptic(15);

    Network.sendToHost({
      type: 'voted',
      playerName: Network.myName,
      index: +btn.dataset.index,
    });

    setTimeout(() => {
      showWaitScreen('Vote submitted!', 'Waiting for everyone to vote...', '');
    }, 400);
  };

  $('#submit-votes-btn').style.display = 'none';
  showScreen('vote');
}

function clientShowGameOver(msg) {
  if (state._gameOverDone) return;
  state._gameOverDone = true;
  $('#winner-text').textContent = msg.winnerText;

  const bpEl = $('#best-prompt-result');
  if (msg.bestPromptHtml) {
    bpEl.innerHTML = msg.bestPromptHtml;
  } else {
    bpEl.innerHTML = '';
  }

  renderClientTotalScores(msg.scores);
  SFX.victory(); haptic([50, 50, 50, 50]);
  showScreen('gameover');
  launchConfetti();
}

function renderClientTotalScores(scores) {
  const sorted = Object.entries(scores).sort((a, b) => b[1] - a[1]);
  const html = sorted.map(([name, score]) =>
    `<div class="score-row">
      <span class="score-name">${esc(name)}</span>
      <span class="score-value">${score}</span>
    </div>`
  ).join('');
  const el = $('#final-scores');
  if (el) el.innerHTML = html;
  const el2 = $('#total-scores');
  if (el2) el2.innerHTML = html;
}
