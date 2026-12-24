// Remote (PeerJS) simulation tests for Rank & Guess.
// No dependencies: each player runs the real js/*.js in its own vm context
// with a fake DOM, a fake Peer hub wiring the contexts together, and a
// shared virtual clock so timers (pick/guess/auto-advance) run instantly.
//
// Run: node tests/remote-simulation.test.js
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const HTML = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const BUILD_VERSION = HTML.match(/src="js\/network\.js\?v=([^"]+)"/)?.[1];
const SCRIPT_FILES = ['js/prompts.js', 'js/sounds.js', 'js/network.js', 'js/game.js'];
const SCRIPTS = SCRIPT_FILES.map(f => fs.readFileSync(path.join(ROOT, f), 'utf8'));

let passed = 0;
function check(name, cond) {
  assert(cond, name);
  passed++;
  console.log('  ok -', name);
}

// ---------- virtual clock ----------
const clock = {
  now: 0, seq: 0, timers: new Map(),
  reset() { this.now = 0; this.timers.clear(); },
  setTimeout(fn, ms = 0, ...a) {
    const id = ++this.seq;
    this.timers.set(id, { id, time: this.now + ms, fn, a, interval: 0 });
    return id;
  },
  setInterval(fn, ms = 0, ...a) {
    const id = ++this.seq;
    this.timers.set(id, { id, time: this.now + ms, fn, a, interval: ms });
    return id;
  },
  clear(id) { this.timers.delete(id); },
};
async function flush() {
  for (let i = 0; i < 30; i++) await Promise.resolve();
  await new Promise(r => setImmediate(r));
  for (let i = 0; i < 30; i++) await Promise.resolve();
}
async function advance(ms) {
  const target = clock.now + ms;
  for (;;) {
    let next = null;
    for (const t of clock.timers.values()) {
      if (t.time <= target && (!next || t.time < next.time || (t.time === next.time && t.id < next.id))) next = t;
    }
    if (!next) break;
    clock.now = next.time;
    if (next.interval) next.time = clock.now + next.interval;
    else clock.timers.delete(next.id);
    next.fn(...next.a);
    await flush();
  }
  clock.now = target;
  await flush();
}

// ---------- fake DOM ----------
class El {
  constructor(sel) {
    this.sel = sel;
    this.style = {};
    this.dataset = {};
    this.value = '';
    this.textContent = '';
    this.innerHTML = '';
    this.disabled = false;
    this.children = [];
    this.listeners = {};
    this.onclick = null;
    this._classes = new Set();
    this._childCache = new Map();
    const classes = this._classes;
    this.classList = {
      add: (...c) => c.forEach(x => classes.add(x)),
      remove: (...c) => c.forEach(x => classes.delete(x)),
      toggle: (c, force) => { if (force === undefined) force = !classes.has(c); force ? classes.add(c) : classes.delete(c); },
      contains: c => classes.has(c),
    };
  }
  set textContent(value) { this._text = String(value); this._html = ''; this.children = []; }
  get textContent() { return this._text || ''; }
  set innerHTML(value) { this._html = String(value); this._text = ''; this.children = []; }
  get innerHTML() { return this._html || ''; }
  get parentElement() {
    if (!this._parent) this._parent = new El(this.sel + ':parent');
    return this._parent;
  }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  click() {
    if (this.disabled) return; // browsers: click() on a disabled button is a no-op
    (this.listeners.click || []).forEach(fn => fn({ target: this, preventDefault() {} }));
    if (this.onclick) this.onclick({ target: this, preventDefault() {} });
  }
  closest() { return this; }
  querySelector(sel) {
    if (!this._childCache.has(sel)) this._childCache.set(sel, new El(this.sel + ' ' + sel));
    return this._childCache.get(sel);
  }
  querySelectorAll() { return []; }
  appendChild(c) { this.children.push(c); return c; }
  remove() {}
  focus() {}
  select() {}
  setPointerCapture() {}
  getBoundingClientRect() { return { top: 0, left: 0, width: 100, height: 10 }; }
  getContext() {
    return new Proxy({}, { get: (t, k) => (k in t ? t[k] : () => {}), set: () => true });
  }
}
function fakeBtn(index) {
  const b = new El('button');
  b.dataset.index = String(index);
  return b;
}

// ---------- fake Peer hub ----------
function makePeerClass(hub) {
  class FakeConn {
    constructor(peerId, metadata) {
      this.peer = peerId;
      this.metadata = metadata || {};
      this.open = false;
      this.handlers = {};
      this.other = null;
    }
    on(ev, fn) { (this.handlers[ev] ||= []).push(fn); }
    emit(ev, ...a) { (this.handlers[ev] || []).forEach(fn => fn(...a)); }
    send(data) {
      if (!this.open || !this.other) return;
      const wire = JSON.parse(JSON.stringify(data)); // simulate the wire
      const other = this.other;
      queueMicrotask(() => other.emit('data', wire));
    }
    close() {
      if (!this.open) return;
      this.open = false;
      const other = this.other;
      queueMicrotask(() => { if (other) { other.open = false; other.emit('close'); } });
    }
  }
  class FakePeer {
    constructor(id, options) {
      this.id = id || `peer-${++hub.seq}`;
      this.options = options;
      this.handlers = {};
      this.conns = [];
      this.open = this.disconnected = this.destroyed = false;
      this.register();
    }
    register() {
      if (hub.registrationDelay === Infinity) return;
      const ready = () => {
        if (this.destroyed) return;
        const error = hub.registrationError;
        if (error) { this.emit('error', error); return; }
        if (hub.peers.has(this.id)) {
          this.emit('error', { type: 'unavailable-id', message: 'taken' });
          return;
        }
        hub.peers.set(this.id, this);
        this.open = true;
        this.emit('open', this.id);
      };
      if (hub.registrationDelay) clock.setTimeout(ready, hub.registrationDelay);
      else queueMicrotask(ready);
    }
    on(ev, fn) { (this.handlers[ev] ||= []).push(fn); }
    emit(ev, ...a) { (this.handlers[ev] || []).forEach(fn => fn(...a)); }
    connect(remoteId, opts = {}) {
      hub.lastTarget = remoteId;
      if (hub.connectError) {
        this.emit('error', hub.connectError);
        return;
      }
      const mine = new FakeConn(remoteId, opts.metadata);
      const theirs = new FakeConn(this.id, opts.metadata);
      mine.other = theirs; theirs.other = mine;
      this.conns.push(mine);
      const remote = hub.peers.get(remoteId);
      if (hub.connectionDelay === Infinity) return mine;
      const connect = () => {
        if (this.destroyed) return;
        // PeerJS reports a nonexistent destination on the Peer, not the DataConnection.
        if (!remote || !remote.open) {
          this.emit('error', { type: 'peer-unavailable', message: 'Could not connect to peer ' + remoteId });
          return;
        }
        remote.conns.push(theirs);
        remote.emit('connection', theirs);
        if (hub.connectionError) { mine.emit('error', hub.connectionError); return; }
        if (hub.closeBeforeOpen) { mine.emit('close'); return; }
        mine.open = true; theirs.open = true;
        theirs.emit('open');
        mine.emit('open');
      };
      if (hub.connectionDelay) clock.setTimeout(connect, hub.connectionDelay);
      else queueMicrotask(connect);
      return mine;
    }
    disconnect() {
      this.open = false;
      this.disconnected = true;
      if (hub.peers.get(this.id) === this) hub.peers.delete(this.id);
      this.emit('disconnected');
    }
    reconnect() {
      this.disconnected = false;
      this.register();
    }
    destroy() {
      this.open = false;
      this.destroyed = true;
      if (hub.peers.get(this.id) === this) hub.peers.delete(this.id);
      this.conns.forEach(c => { c.open = false; if (c.other) c.other.open = false; });
      this.emit('close');
    }
  }
  return FakePeer;
}

// ---------- player context ----------
function makePlayer(hub, { build = BUILD_VERSION, pageBuild = build,
  networkBuild = build, gameBuild = build, search = '' } = {}) {
  const registry = new Map();
  const el = sel => {
    if (!registry.has(sel)) registry.set(sel, new El(sel));
    return registry.get(sel);
  };
  const store = new Map();
  const sandbox = {
    console,
    Peer: makePeerClass(hub),
    crypto: require('node:crypto').webcrypto,
    Date: class extends Date { static now() { return clock.now; } },
    document: {
      querySelector: el,
      querySelectorAll: sel => sel === '.screen'
        ? [...registry.entries()].filter(([key]) => /^#screen-[^ ]+$/.test(key)).map(([, node]) => node)
        : sel === '#screen-pass .pass-device .instruction'
          ? [el('#pass-instruction-1'), el('#pass-instruction-2')] : [],
      getElementById: id => el('#' + id),
      createElement: tag => new El(tag),
    },
    window: {
      location: { search, origin: 'http://test', pathname: '/' },
      history: { replaceState() {} },
      innerWidth: 800, innerHeight: 600,
    },
    navigator: { vibrate() {} },
    localStorage: {
      getItem: k => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
    },
    alert: msg => { throw new Error('unexpected alert: ' + msg); },
    Image: class {},
    URL, URLSearchParams,
    requestAnimationFrame: () => 0,
    setTimeout: (fn, ms, ...a) => clock.setTimeout(fn, ms, ...a),
    clearTimeout: id => clock.clear(id),
    setInterval: (fn, ms, ...a) => clock.setInterval(fn, ms, ...a),
    clearInterval: id => clock.clear(id),
  };
  vm.createContext(sandbox);
  SCRIPTS.forEach((code, i) => {
    const file = SCRIPT_FILES[i];
    sandbox.document.currentScript = { src: 'http://test/' + file + (pageBuild ? '?v=' + pageBuild : '') };
    const embedded = file === 'js/network.js' ? networkBuild : gameBuild;
    vm.runInContext(code.replaceAll(BUILD_VERSION, embedded), sandbox);
  });
  sandbox.document.currentScript = null;
  vm.runInContext(
    'globalThis.__t = { Network, esc, startTimer, hostHandleMessage,' +
    ' clientHandleMessage, clientShowGuessScreen, finishRound, turnMessage,' +
    ' recordNetworkGuess, buildGuessOptions, showGuessScreen,' +
    ' get state() { return state; } };',
    sandbox);
  return { sandbox, el, t: sandbox.__t };
}

async function hostRoom(player, name) {
  player.el('#lobby-name-input').value = name;
  player.el('#host-game-btn').click();
  await flush();
  return player.t.Network.roomCode;
}
async function joinRoom(player, name, code) {
  player.el('#lobby-name-input').value = name;
  player.el('#room-code-input').value = code;
  player.el('#join-game-btn').click();
  await flush();
}

// ---------- 1. escaping ----------
async function testEscaping() {
  console.log('escaping');
  clock.reset();
  const hub = { peers: new Map(), seq: 0 };
  const p = makePlayer(hub);
  check('esc() escapes <>&"\'', p.t.esc(`<script>"a" & 'b'</script>`) ===
    '&lt;script&gt;&quot;a&quot; &amp; &#39;b&#39;&lt;/script&gt;');

  // Guess options with quotes/HTML use data-index, never raw markup.
  p.t.state.networkMode = 'client';
  p.t.clientShowGuessScreen({
    options: ['a"b<c>', "it's <b>bold</b>", 'plain', 'x & y'],
    ranking: ['<img src=x onerror=alert(1)>'],
    roundLabel: 'Round 1/2', guessers: ['Me'], ranker: 'Ranker', timerSeconds: 60,
  });
  const html = p.el('#guess-options').innerHTML;
  check('guess options escaped', html.includes('a&quot;b&lt;c&gt;') && !html.includes('a"b<c>'));
  check('guess options use data-index only', html.includes('data-index="0"') && !html.includes('data-prompt'));
  check('ranking names escaped', p.el('#ranking-reveal').innerHTML.includes('&lt;img') &&
    !p.el('#ranking-reveal').innerHTML.includes('<img'));
  check('guess timer visible', p.el('#guess-timer').style.display === 'flex');

  // Local guess screen resets submit-button state left by network screens.
  const st = p.t.state;
  st.networkMode = 'local';
  st.players = ['A', 'B', 'C'];
  st.rankerIndex = 0;
  st.currentPrompt = 'Correct "prompt"';
  st.promptPool = ['Correct "prompt"', 'd1', 'd2', 'd3'].map(text => ({ text, creator: null }));
  st.guesses = {};
  st.currentRanking = ['B', 'C'];
  p.el('#submit-guesses-btn').style.display = 'none';
  p.el('#submit-guesses-btn').disabled = false;
  p.t.showGuessScreen();
  check('local guess screen resets submit button',
    p.el('#submit-guesses-btn').style.display === '' &&
    p.el('#submit-guesses-btn').disabled === true);
  check('local options authoritative + escaped',
    st.currentGuessOptions.length === 4 &&
    p.el('#guess-options').innerHTML.includes('Correct &quot;prompt&quot;'));
  clock.reset();
}

// ---------- 2. timer expiry fires exactly once ----------
async function testTimerExpiry() {
  console.log('timer expiry');
  clock.reset();
  const hub = { peers: new Map(), seq: 0 };
  const p = makePlayer(hub);
  let fired = 0;
  p.t.startTimer(2, p.el('#guess-timer-fill'), p.el('#guess-timer-text'), p.el('#guess-timer'),
    () => { fired++; });
  await advance(1500);
  check('timer not fired early', fired === 0);
  await advance(5000);
  check('timer expiry fired exactly once', fired === 1);
}

// ---------- 3. duplicate-name join rejects ----------
async function testDuplicateName() {
  console.log('duplicate-name join');
  clock.reset();
  const hub = { peers: new Map(), seq: 0 };
  const host = makePlayer(hub);
  const code = await hostRoom(host, 'Host');
  check('host room created', !!code);

  const dup = makePlayer(hub);
  await joinRoom(dup, 'Host', code); // same name as host
  const err = dup.el('#lobby-join-error');
  check('duplicate name rejected with host error', /Name already taken/.test(err.textContent));
  check('join button re-enabled after rejection', dup.el('#join-game-btn').disabled === false);
  check('duplicate client did not enter lobby', dup.t.state.networkMode !== 'client');

  const ok = makePlayer(hub);
  await joinRoom(ok, 'Alice', code);
  check('normal join resolves on ack', ok.t.state.networkMode === 'client');
  check('joined ack rendered player list', ok.el('#lobby-player-list').innerHTML.includes('Host') &&
    ok.el('#lobby-player-list').innerHTML.includes('Alice'));
  clock.reset();
}

// ---------- Regression: every remote player must have the same build ----------
async function testVersions() {
  console.log('build version handshake');
  clock.reset();
  const hub = { peers: new Map(), seq: 0 };
  const host = makePlayer(hub);
  const code = await hostRoom(host, 'Host');
  check('source build and Network version agree', host.t.Network.version === BUILD_VERSION);

  // Raw Peer simulates a fully cached pre-handshake client, bypassing local checks.
  for (const version of [undefined, 'outdated-build', 3]) {
    const stale = new (makePeerClass(hub))();
    const messages = [];
    stale.on('open', () => stale.connect('rankguess-' + code, { metadata: { name: 'Stale', version } })
      .on('data', data => messages.push(data)));
    await flush();
    check('host rejects missing/mismatched version before adding stale peer',
      messages[0]?.type === 'error' && /version mismatch.*refresh/i.test(messages[0].message) &&
      host.t.Network.playerCount === 1 && !messages.some(m => m.type === 'joined'));
  }
  check('host sees refresh advice even if a legacy client cannot display it',
    /refresh.*rejoin/i.test(host.el('#lobby-status').textContent));

  const stale = makePlayer(hub, { build: 'outdated-build' });
  await joinRoom(stale, 'Stale', code);
  check('different build displays clear refresh advice and can retry',
    /version mismatch.*refresh/i.test(stale.el('#lobby-join-error').textContent) &&
    stale.t.state.networkMode !== 'client' && !stale.t.Network.isNetworked &&
    stale.el('#join-game-btn').disabled === false && host.t.Network.playerCount === 1);

  // Both local scripts must match each other and the version in index.html.
  for (const options of [{ networkBuild: 'old-network' }, { gameBuild: 'old-game' },
    { pageBuild: 'old-html' }, { pageBuild: null }]) {
    const mixed = makePlayer(hub, options);
    await joinRoom(mixed, 'Mixed', code);
    check('mixed or unversioned local scripts fail before connecting',
      /version mismatch.*refresh/i.test(mixed.el('#lobby-join-error').textContent) &&
      !mixed.t.Network.isNetworked && host.t.Network.playerCount === 1);
    await hostRoom(mixed, 'Mixed');
    check('mixed or unversioned scripts cannot host',
      /version mismatch.*refresh/i.test(mixed.el('#lobby-name-error').textContent) &&
      !mixed.t.Network.isNetworked);
  }
  const oldGame = makePlayer(hub);
  await assert.rejects(oldGame.t.Network.joinRoom(code, 'OldGame'), /version mismatch/i);
  await assert.rejects(oldGame.t.Network.createRoom('OldGame'), /version mismatch/i);
  check('old game.js calling versioned Network without a build is rejected', !oldGame.t.Network.isNetworked);

  const same = makePlayer(hub);
  await joinRoom(same, 'Fresh', code);
  check('matching build still joins and receives full roster', same.t.state.networkMode === 'client' &&
    host.t.Network.playerCount === 2 && same.el('#lobby-player-list').innerHTML.includes('Host') &&
    same.el('#lobby-player-list').innerHTML.includes('Fresh'));
  const direct = makePlayer(hub, { search: '?room=' + code });
  direct.el('#direct-name-input').value = 'Direct';
  direct.el('#direct-join-btn').click();
  await flush();
  check('matching build direct join works and enables host start',
    direct.t.state.networkMode === 'client' && host.t.Network.playerCount === 3 &&
    host.el('#lobby-start-btn').disabled === false);
  clock.reset();
}

// Client-side gate: a legacy host may accept everyone, so the client must reject it.
async function testVersionAcknowledgement() {
  console.log('strict versioned acknowledgement');
  clock.reset();
  const hub = { peers: new Map(), seq: 0 };
  const roster = ['OldHost', 'Fresh', 'Third'];
  const legacyJoined = { type: 'joined', players: roster };
  const validAck = { ...legacyJoined, version: BUILD_VERSION };
  const gameStart = {
    type: 'game-start', gameId: 'immediate-game', turnId: 0, phase: 'ready',
    players: roster, config: { timerSeconds: 120, totalRounds: 2 },
  };
  // Deliver all packets without waiting so late data from a rejected connection is tested.
  async function rawHost(code, packets) {
    const peer = new (makePeerClass(hub))('rankguess-' + code);
    peer.on('connection', conn => conn.on('open', () => packets.forEach(packet => conn.send(packet))));
    await flush();
  }
  const invalidAcks = [
    legacyJoined,
    { ...validAck, version: 'outdated-build' },
    { type: 'lobby-update', version: BUILD_VERSION, players: roster },
    gameStart,
  ];
  for (let i = 0; i < invalidAcks.length; i++) {
    const code = 'OLD' + 'ABCD'[i];
    await rawHost(code, [invalidAcks[i], validAck, gameStart]);
    const fresh = makePlayer(hub);
    await joinRoom(fresh, 'Fresh', code);
    check('legacy, wrong-version or non-ack first packet rejected before game/UI dispatch',
      /version mismatch.*refresh/i.test(fresh.el('#lobby-join-error').textContent) &&
      fresh.t.state.networkMode !== 'client' && !fresh.t.Network.isNetworked &&
      fresh.t.state._gameId === null && fresh.el('#lobby-player-list').innerHTML === '' &&
      fresh.el('#join-game-btn').disabled === false);
  }
  await rawHost('BADD', [{ ...validAck, players: ['OldHost'] }]);
  const malformed = makePlayer(hub);
  await joinRoom(malformed, 'Fresh', 'BADD');
  check('matching version with invalid roster is not admitted',
    malformed.t.state.networkMode !== 'client' && !malformed.t.Network.isNetworked);
  await rawHost('DLNK', [legacyJoined]);
  const direct = makePlayer(hub, { search: '?room=DLNK' });
  direct.el('#direct-name-input').value = 'Fresh';
  direct.el('#direct-join-btn').click();
  await flush();
  check('direct-join mismatch shows the same refresh advice',
    /version mismatch.*refresh/i.test(direct.el('#direct-join-error').textContent) &&
    direct.el('#direct-join-btn').disabled === false && !direct.t.Network.isNetworked);

  // A host may immediately start once its last matching player joins.
  await rawHost('GOOD', [validAck, gameStart]);
  const accepted = makePlayer(hub);
  await joinRoom(accepted, 'Fresh', 'GOOD');
  check('versioned ack initialises client before immediate game-start, without resetting it afterward',
    accepted.t.state.networkMode === 'client' && accepted.t.state._gameId === 'immediate-game' &&
    accepted.t.state._phase === 'ready' && accepted.el('#lobby-player-list').innerHTML.includes('OldHost'));
  clock.reset();
}

// ---------- Regression: diagnose signaling, channel and acknowledgement separately ----------
async function testPeerTransport() {
  console.log('PeerJS registration and join failure stages');
  clock.reset();
  const hub = { peers: new Map(), seq: 0, registrationDelay: 8000 };
  const host = makePlayer(hub);
  vm.runInContext('Math.random = () => 0.5', host.sandbox);
  const code = await hostRoom(host, 'Host');
  const id = 'rankguess-' + code;
  check('host code not displayed before signaling registration', !host.t.Network.hostReady &&
    !hub.peers.has(id) && host.el('#lobby-room-code').textContent === '');
  await advance(8000);
  const hostPeer = hub.peers.get(id);
  check('host publishes the exact registered room ID', hostPeer?.id === id &&
    host.t.Network.hostReady && host.el('#lobby-room-code').textContent === code);
  check('uses bundled PeerJS ICE defaults, no stale custom public relay', !hostPeer.options.config);

  hub.connectionDelay = 20000;
  const slow = makePlayer(hub);
  await joinRoom(slow, 'Slow', ' ' + code.toLowerCase() + ' ');
  await advance(8000);
  check('client targets the same normalized room peer ID', hub.lastTarget === id && !hub.peers.get('peer-1').options.config);
  await advance(12000);
  check('slow join is still connecting after original 10s deadline', !slow.el('#lobby-join-error').textContent &&
    slow.el('#join-game-btn').disabled && slow.t.state.networkMode !== 'client');
  await advance(8000);
  check('slow WebRTC join succeeds with matching metadata and ack', slow.t.state.networkMode === 'client' &&
    host.t.Network.playerCount === 2);
  await advance(60000);
  check('successful join clears all join timers', slow.t.Network.isNetworked &&
    slow.t.state.networkMode === 'client' && !slow.el('#lobby-join-error').textContent);

  hub.registrationDelay = hub.connectionDelay = 0;
  const third = makePlayer(hub);
  await joinRoom(third, 'Third', code);
  check('registered host can start with three matching players', !host.el('#lobby-start-btn').disabled);
  hub.registrationDelay = 5000;
  hostPeer.disconnect();
  check('signaling loss disables host start and shows warning', !host.t.Network.hostReady &&
    host.el('#lobby-start-btn').disabled && /signaling/.test(host.el('#lobby-status').textContent));
  await advance(5000);
  check('host reconnects on the same ID and re-enables start', hub.peers.get(id) === hostPeer &&
    host.t.Network.roomCode === code && host.el('#lobby-room-code').textContent === code &&
    host.t.Network.hostReady && !host.el('#lobby-start-btn').disabled);
  hub.registrationDelay = 0;
  const fourth = makePlayer(hub);
  await joinRoom(fourth, 'Fourth', code);
  check('clients can join the original room after host reconnects', fourth.t.state.networkMode === 'client');

  // Host-side registration failures cannot leave a stale advertised room.
  const collision = makePlayer(hub);
  vm.runInContext('Math.random = () => 0', collision.sandbox);
  const occupied = new (makePeerClass(hub))('rankguess-AAAA');
  await flush();
  await hostRoom(collision, 'Collision');
  check('initial ID collision is visible, not silently retried', /unavailable-id/.test(collision.el('#lobby-name-error').textContent) &&
    !collision.t.Network.isNetworked && collision.el('#lobby-room-code').textContent === '' &&
    hub.peers.get('rankguess-AAAA') === occupied);
  hub.registrationDelay = Infinity;
  const stuckHost = makePlayer(hub);
  await hostRoom(stuckHost, 'Stuck');
  await advance(30000);
  check('host registration timeout returns to host form', /registering host.*30s/.test(stuckHost.el('#lobby-name-error').textContent) &&
    !stuckHost.t.Network.isNetworked && !stuckHost.el('#host-game-btn').disabled);

  // Each failure has a distinct user-facing cause and leaves the join form retryable.
  hub.registrationDelay = 0;
  const missing = makePlayer(hub, { search: '?room=ZZZZ' });
  missing.el('#direct-name-input').value = 'Missing';
  missing.el('#direct-join-btn').click();
  await flush();
  check('missing peer is reported as peer-unavailable, including the exact target', /Room not found.*peer-unavailable.*rankguess-ZZZZ/.test(
    missing.el('#direct-join-error').textContent) && !missing.t.Network.isNetworked && !missing.el('#direct-join-btn').disabled);

  const invalid = makePlayer(hub);
  await joinRoom(invalid, 'Invalid', 'NM-1');
  check('invalid room code rejected before any PeerJS connection', /4-letter room code/.test(
    invalid.el('#lobby-join-error').textContent) && !invalid.t.Network.isNetworked && !invalid.el('#join-game-btn').disabled);
  const missingNormal = makePlayer(hub);
  await joinRoom(missingNormal, 'Missing', 'ZZZZ');
  check('typed missing room error also shown in normal join form', /peer-unavailable.*rankguess-ZZZZ/.test(
    missingNormal.el('#lobby-join-error').textContent) && !missingNormal.t.Network.isNetworked);

  async function failedJoin(label, settings, delay, expected) {
    Object.assign(hub, settings);
    const client = makePlayer(hub);
    await joinRoom(client, 'Fail', code);
    await advance(delay);
    check(label, expected.test(client.el('#lobby-join-error').textContent) &&
      !client.t.Network.isNetworked && client.t.state.networkMode !== 'client' &&
      !client.el('#join-game-btn').disabled);
    for (const key of Object.keys(settings)) delete hub[key];
  }
  await failedJoin('signaling registration timeout is distinct', { registrationDelay: Infinity }, 30000, /registering with PeerJS signaling.*30s/);
  await failedJoin('typed signaling error is preserved', { registrationError: { type: 'server-error', message: 'server down' } }, 0, /server-error.*server down/);
  await failedJoin('synchronous connect error does not dereference undefined', { connectError: { type: 'disconnected', message: 'socket lost' } }, 0, /disconnected.*socket lost/);
  await failedJoin('WebRTC negotiation timeout is distinct', { connectionDelay: Infinity }, 45000, /WebRTC connection.*timed out.*45s/);
  await failedJoin('typed data-channel error is preserved', { connectionError: { type: 'webrtc', message: 'ICE failed' } }, 0, /webrtc.*ICE failed/);
  await failedJoin('early close is not misreported as a timeout', { closeBeforeOpen: true }, 0, /closed before join was acknowledged/);

  const silent = new (makePeerClass(hub))('rankguess-SLNT');
  await flush();
  const noAck = makePlayer(hub);
  await joinRoom(noAck, 'NoAck', 'SLNT');
  await advance(15000);
  check('open data channel without host acknowledgement has its own timeout', /did not acknowledge join.*15s/.test(
    noAck.el('#lobby-join-error').textContent) && !noAck.t.Network.isNetworked && !noAck.el('#join-game-btn').disabled);
  silent.conns[0].other.emit('data', { type: 'joined', version: BUILD_VERSION, players: ['NoAck'] });
  check('late acknowledgement cannot admit a timed-out client', noAck.t.state.networkMode !== 'client');

  hub.registrationDelay = 5000;
  hostPeer.disconnect();
  hub.registrationError = { type: 'unavailable-id', message: 'taken during reconnect' };
  await advance(5000);
  check('reconnect collision does not change advertised room ID', !host.t.Network.hostReady &&
    host.t.Network.roomCode === code && host.el('#lobby-room-code').textContent === code &&
    host.el('#lobby-start-btn').disabled && /unavailable-id.*taken during reconnect/.test(host.el('#lobby-status').textContent));
  hostPeer.destroy();
  check('host close preserves real PeerJS error', !host.t.Network.hostReady &&
    host.el('#lobby-start-btn').disabled && /unavailable-id.*taken during reconnect/.test(host.el('#lobby-status').textContent));
  clock.reset();
}

// ---------- 4. full remote game: 3 players, 2 rounds, 6 turns ----------
async function testFullGame() {
  console.log('full remote game (3 players, 2 rounds, 6 turns)');
  clock.reset();
  const hub = { peers: new Map(), seq: 0 };
  const names = ['Host', 'Al<ice', 'Bob']; // HTML in a name, on purpose
  const players = {};
  for (const n of names) players[n] = makePlayer(hub);
  const host = players.Host;

  const code = await hostRoom(host, 'Host');
  await joinRoom(players['Al<ice'], 'Al<ice', code);
  await joinRoom(players.Bob, 'Bob', code);
  check('all 3 in lobby', host.t.Network.playerCount === 3);
  check('lobby names escaped', host.el('#lobby-player-list').innerHTML.includes('Al&lt;ice') &&
    !host.el('#lobby-player-list').innerHTML.includes('Al<ice'));

  // Count result/gameover broadcasts from the host.
  const counts = { result: 0, gameover: 0 };
  const origBroadcast = host.t.Network.broadcast;
  host.t.Network.broadcast = msg => {
    if (counts[msg.type] !== undefined) counts[msg.type]++;
    return origBroadcast(msg);
  };

  host.el('#lobby-start-btn').click();
  await flush();
  check('game started, host picking first', host.t.state.networkMode === 'host' &&
    host.t.state.players.length === 3);

  const rankersSeen = [];
  for (let turn = 1; turn <= 6; turn++) {
    const hs = host.t.state;
    const ranker = hs.players[hs.rankerIndex];
    rankersSeen.push(ranker);
    const rankerP = players[ranker];
    const guessers = names.filter(n => n !== ranker);

    // Ranker picks prompt option 0.
    check(`turn ${turn}: pick timer visible for ranker ${ranker}`,
      rankerP.el('#pick-timer').style.display === 'flex');
    rankerP.el('#prompt-pick-options').onclick({ target: fakeBtn(0) });
    rankerP.el('#pick-prompt-btn').click();
    await flush();
    // Duplicate pick must be ignored (once-guard).
    rankerP.el('#pick-prompt-btn').click();
    await flush();

    check(`turn ${turn}: ranker sees exact host-selected prompt`,
      rankerP.el('#secret-prompt-text').textContent === hs.currentPrompt);
    // Ranker confirms ranking.
    rankerP.el('#confirm-ranking-btn').click();
    await flush();
    rankerP.el('#confirm-ranking-btn').click(); // duplicate, ignored
    await flush();

    // Authoritative options: 4 unique, correct prompt included.
    const options = hs.currentGuessOptions;
    check(`turn ${turn}: 4 unique options incl. correct prompt`,
      options.length === 4 && new Set(options).size === 4 && options.includes(hs.currentPrompt));
    for (const g of guessers) {
      const html = players[g].el('#guess-options').innerHTML;
      check(`turn ${turn}: guesser ${g} sees identical ordered host options + timer`,
        (html.match(/guess-option/g) || []).length === options.length &&
        options.every((option, i) => html.includes(`data-index="${i}">${host.t.esc(option)}</button>`)) &&
        !html.includes('data-prompt') &&
        players[g].el('#guess-timer').style.display === 'flex');
      const ranking = [...players[g].el('#ranking-reveal').innerHTML.matchAll(/class="rank-name">([^<]*)</g)]
        .map(match => match[1]);
      check(`turn ${turn}: guesser ${g} sees exact host ranking excluding ranker`,
        !hs.currentRanking.includes(ranker) && hs.currentRanking.length === guessers.length &&
        JSON.stringify(ranking) === JSON.stringify(hs.currentRanking.map(host.t.esc)));
    }

    if (turn === 1) {
      // Invalid guesses are rejected: wrong sender peer, non-option prompt.
      const clientGuesser = guessers.find(g => g !== 'Host');
      host.t.hostHandleMessage('bogus-peer',
        host.t.turnMessage({ type: 'guessed', playerName: clientGuesser, prompt: hs.currentPrompt }));
      check('guess from wrong peer rejected', !hs.guesses[clientGuesser]);
      host.t.hostHandleMessage(hs.peerMap[clientGuesser],
        host.t.turnMessage({ type: 'guessed', playerName: clientGuesser, prompt: 'not an option' }));
      check('non-option guess rejected', !hs.guesses[clientGuesser]);
      host.t.hostHandleMessage(hs.peerMap[ranker],
        host.t.turnMessage({ type: 'guessed', playerName: ranker, prompt: hs.currentPrompt }));
      check('ranker guess rejected', !hs.guesses[ranker]);
    }

    // Every guesser (host included, via recordNetworkGuess) guesses correctly.
    const correctIdx = options.indexOf(hs.currentPrompt);
    for (const g of guessers) {
      players[g].el('#guess-options').onclick({ target: fakeBtn(correctIdx) });
      await flush();
      check(`turn ${turn}: guess recorded for ${g}`, hs.guesses[g] === hs.currentPrompt);
    }

    await advance(600); // 500ms results delay
    check(`turn ${turn}: exactly one result broadcast`, counts.result === turn);
    check(`turn ${turn}: host Next hidden in network mode`,
      host.el('#next-round-btn').style.display === 'none');
    // Duplicate results / advance attempts do nothing.
    host.t.finishRound();
    host.el('#next-round-btn').click();
    await flush();
    check(`turn ${turn}: duplicate result/Next ignored`, counts.result === turn);

    await advance(1000); // past the former 1200ms overlay callback
    for (const name of names) {
      const p = players[name];
      check(`turn ${turn}: ${name} remains on result, overlay cleared`,
        p.el('#screen-result').classList.contains('active') &&
        !p.el('#screen-wait').classList.contains('active') &&
        !p.el('#guess-overlay').classList.contains('visible') &&
        p.t.state._phase === 'result' && p.t.state._resultsDone);
      check(`turn ${turn}: ${name} shares host scores and revealed prompt`,
        JSON.stringify(p.t.state.scores) === JSON.stringify(hs.scores) &&
        p.el('#result-prompt-text').textContent === hs.currentPrompt);
    }
    await advance(7000); // auto-advance owns the next turn
  }

  check('host and client rankers both covered',
    rankersSeen.includes('Host') && rankersSeen.some(r => r !== 'Host'));
  check('6 turns played (2 rounds x 3 players)', counts.result === 6);
  check('gameover broadcast exactly once', counts.gameover === 1);
  check('all reached gameover screen', names.every(n =>
    players[n].el('#screen-gameover').classList.contains('active')));
  // Each player ranks twice, guesses correctly four times, with full speed bonus.
  check('final scores include streak, speed and ranker bonuses',
    names.every(n => host.t.state.scores[n] === 1000));
  check('client play again is host controlled', players.Bob.el('#play-again-btn').style.display === 'none');
  await advance(30000);
  check('no extra results/gameovers after game end', counts.result === 6 && counts.gameover === 1);
  const previousGameId = host.t.state._gameId;
  // Replaying a game resets its turn ID, but not its game ID guard.
  host.el('#play-again-btn').click();
  await flush();
  const hs = host.t.state;
  check('host replay starts a new game ID on all peers', hs._gameId !== previousGameId &&
    hs._turnId === 1 && names.every(n => players[n].t.state._gameId === hs._gameId &&
      players[n].t.state._phase === 'pick'));
  await pickAndRank(host);
  players.Bob.t.Network.sendToHost({
    ...players.Bob.t.turnMessage({ type: 'guessed', playerName: 'Bob', prompt: hs.currentPrompt }),
    gameId: previousGameId,
  });
  await flush();
  check('previous game guess with same turn ID rejected', !Object.hasOwn(hs.guesses, 'Bob'));
  clock.reset();
}

// ---------- 5. guess timer expiry: auto-guess + host authoritative expiry ----------
async function testGuessExpiry() {
  console.log('guess timer expiry (auto-guess / authoritative)');
  clock.reset();
  const hub = { peers: new Map(), seq: 0 };
  const host = makePlayer(hub), alice = makePlayer(hub), bob = makePlayer(hub);
  const code = await hostRoom(host, 'Host');
  await joinRoom(alice, 'Alice', code);
  await joinRoom(bob, 'Bob', code);
  let results = 0;
  const orig = host.t.Network.broadcast;
  host.t.Network.broadcast = m => { if (m.type === 'result') results++; return orig(m); };
  host.el('#lobby-start-btn').click();
  await flush();
  host.el('#prompt-pick-options').onclick({ target: fakeBtn(0) });
  host.el('#pick-prompt-btn').click();
  await flush();
  host.t.state.timerSeconds = 3; // short guess timer for this turn
  host.el('#confirm-ranking-btn').click();
  await flush();
  check('guessers got 3s timer', alice.el('#guess-timer').style.display === 'flex');
  const hs = host.t.state;
  check('host deadline set before guessing', hs._guessDeadline === clock.now + 3000);
  await advance(1000);
  alice.el('#guess-options').onclick({ target: fakeBtn(hs.currentGuessOptions.indexOf(hs.currentPrompt)) });
  await flush();
  check('timed guess uses host wall clock', hs.guessTimestamps.Alice === 2);
  // Simulate a throttled host event loop: wall clock passes deadline before timeout executes.
  clock.now = hs._guessDeadline;
  bob.t.Network.sendToHost(bob.t.turnMessage({ type: 'guessed', playerName: 'Bob', prompt: hs.currentPrompt }));
  await flush();
  check('guess rejected at deadline even before timeout callback', !Object.hasOwn(hs.guesses, 'Bob'));
  await advance(0); // host expiry fills Bob, once; no client expiry message
  check('late auto-fill earns no speed bonus', !Object.hasOwn(hs.guessTimestamps, 'Bob'));
  check('expiry filled guesses and showed one result', results === 1 &&
    !!host.t.state.guesses.Alice && !!host.t.state.guesses.Bob);
  await advance(8000); // auto-advance to turn 2, still no duplicate result
  check('no duplicate result after expiry advance', results === 1);
  clock.reset();
}

// ---------- Regression: forged, out-of-order and replayed gameplay ----------
async function setupGame() {
  clock.reset();
  const hub = { peers: new Map(), seq: 0 };
  const host = makePlayer(hub), alice = makePlayer(hub), bob = makePlayer(hub);
  const code = await hostRoom(host, 'Host');
  await joinRoom(alice, 'Alice', code);
  await joinRoom(bob, 'Bob', code);
  host.el('#lobby-start-btn').click();
  await flush();
  return { hub, host, alice, bob };
}

async function pickAndRank(player) {
  player.el('#prompt-pick-options').onclick({ target: fakeBtn(0) });
  player.el('#pick-prompt-btn').click();
  await flush();
  player.el('#confirm-ranking-btn').click();
  await flush();
}

async function testProtocol() {
  console.log('protocol regression');
  const { host, alice, bob } = await setupGame();
  const hs = host.t.state;
  const originalGameId = hs._gameId;
  const firstStart = { type: 'game-start', gameId: originalGameId, turnId: 0, phase: 'ready',
    players: ['Host', 'Alice', 'Bob'], config: { timerSeconds: 120, totalRounds: 2 } };
  // Complete turn one with actual UI and wire messages.
  await pickAndRank(host);
  const oldGuess = alice.t.turnMessage({ type: 'guessed', playerName: 'Alice', prompt: hs.currentPrompt });
  for (const p of [alice, bob]) {
    p.el('#guess-options').onclick({ target: fakeBtn(hs.currentGuessOptions.indexOf(hs.currentPrompt)) });
  }
  await flush();
  await advance(8500);
  check('remote ranker turn has matching game/turn/phase on all peers',
    hs._turnId === 2 && hs._phase === 'pick' && [alice, bob].every(p =>
      p.t.state._gameId === originalGameId && p.t.state._turnId === 2 && p.t.state._phase === 'pick'));

  const send = async (player, body, override = {}) => {
    player.t.Network.sendToHost({ ...player.t.turnMessage(body), ...override });
    await flush();
  };
  const used = hs.usedPrompts.length;
  for (const index of [-1, hs._pickOptions.length, 0.5, '0', 'constructor', '__proto__', null, undefined]) {
    await send(alice, { type: 'picked-prompt', index });
    check(`invalid pick index rejected: ${String(index)}`, hs._phase === 'pick' && hs.usedPrompts.length === used);
  }
  await send(alice, { type: 'picked-prompt', index: 0 }, { turnId: 1 });
  await send(alice, { type: 'picked-prompt', index: 0 }, { gameId: 'other-game' });
  await send(alice, { type: 'picked-prompt', index: 0 }, { turnId: undefined });
  await send(bob, { type: 'picked-prompt', index: 0 });
  await send(alice, { type: 'confirmed-ranking', ranking: ['Host', 'Bob'] }, { phase: 'rank' });
  await send(alice, { type: 'sort-done' }, { phase: 'sort' });
  await send(alice, { type: 'submitted-prompts', playerName: 'Alice', prompts: ['forged'] });
  await send(alice, { type: 'voted', playerName: '__proto__', index: {} });
  check('wrong game, turn, sender, phase and unsupported game transitions ignored',
    hs._phase === 'pick' && hs.usedPrompts.length === used && hs._gameId === originalGameId);
  // Acceptance must not depend on the invisible host pick button.
  host.el('#pick-prompt-btn').disabled = true;
  alice.el('#prompt-pick-options').onclick({ target: fakeBtn(0) });
  alice.el('#pick-prompt-btn').click();
  await flush();
  check('valid remote pick accepted with disabled host UI', hs._phase === 'rank' && hs.usedPrompts.length === used + 1);
  check('options not built before guessing', hs.currentGuessOptions.length === 0);
  await send(bob, { type: 'guessed', playerName: 'Bob', prompt: hs.currentPrompt }, { phase: 'guess' });
  check('premature guess rejected', hs._phase === 'rank' && !Object.hasOwn(hs.guesses, 'Bob'));
  // Even stale options accidentally present cannot bypass the phase gate.
  hs.currentGuessOptions = [hs.currentPrompt];
  check('recording rejects guesses outside guessing even with valid option',
    !host.t.recordNetworkGuess('Bob', hs.currentPrompt, hs.peerMap.Bob));
  hs.currentGuessOptions = [];

  const before = JSON.stringify(hs.currentRanking);
  for (const ranking of [null, undefined, [], ['Host'], ['Host', 'Host'], ['Host', 'Alice'],
    ['Host', 'Unknown'], ['Host', {}], ['Host', 'Bob', 'Alice'], { 0: 'Host', 1: 'Bob' }]) {
    await send(alice, { type: 'confirmed-ranking', ranking });
    check('invalid ranking rejected without mutation', hs._phase === 'rank' && JSON.stringify(hs.currentRanking) === before);
  }
  await send(bob, { type: 'confirmed-ranking', ranking: ['Host', 'Bob'] });
  await send(alice, { type: 'sort-done' }, { phase: 'sort' });
  check('wrong ranker or mode cannot finish ranking', hs._phase === 'rank');
  alice.el('#confirm-ranking-btn').click();
  await flush();
  check('valid ranking opens guessing', hs._phase === 'guess' && hs.currentRanking.length === 2);
  const guessHtml = bob.el('#guess-options').innerHTML;
  host.t.Network.sendTo(hs.peerMap.Bob, host.t.turnMessage({
    type: 'guess', options: ['stale'], guessers: ['Host', 'Bob'], ranker: 'Alice', timerSeconds: 120,
  }));
  await flush();
  check('duplicate same-turn guess screen cannot replace authoritative options',
    bob.el('#guess-options').innerHTML === guessHtml);
  const ranking = JSON.stringify(hs.currentRanking);
  await send(alice, { type: 'confirmed-ranking', ranking: [...hs.currentRanking].reverse() }, { phase: 'rank' });
  await send(alice, { type: 'picked-prompt', index: 1 }, { phase: 'pick' });
  check('duplicate pick/ranking messages cannot overwrite state', JSON.stringify(hs.currentRanking) === ranking &&
    hs.usedPrompts.length === used + 1 && hs._phase === 'guess');
  // Valid option, correct sender, but wrong game/turn or sender impersonation.
  await send(bob, { type: 'guessed', playerName: 'Bob', prompt: hs.currentPrompt }, { turnId: 1 });
  await send(bob, { type: 'guessed', playerName: 'Bob', prompt: hs.currentPrompt }, { gameId: 'other-game' });
  await send(alice, { type: 'guessed', playerName: 'Bob', prompt: hs.currentPrompt });
  alice.t.Network.sendToHost(oldGuess);
  await flush();
  check('stale and impersonated guesses rejected even with valid option', !Object.hasOwn(hs.guesses, 'Bob'));

  const guessIndex = hs.currentGuessOptions.indexOf(hs.currentPrompt);
  bob.el('#guess-options').onclick({ target: fakeBtn(guessIndex) });
  await flush();
  await send(bob, { type: 'guessed', playerName: 'Bob',
    prompt: hs.currentGuessOptions.find(p => p !== hs.currentPrompt) });
  check('duplicate guess cannot replace the original', hs.guesses.Bob === hs.currentPrompt);
  // Host-side guesser remains functional.
  host.el('#guess-options').onclick({ target: fakeBtn(guessIndex) });
  await flush();
  await advance(500);
  const oldWait = { type: 'wait', gameId: originalGameId, turnId: 2, phase: 'guess', message: 'stale' };
  host.t.Network.sendTo(hs.peerMap.Bob, oldWait);
  host.t.Network.sendTo(hs.peerMap.Bob, firstStart);
  await flush();
  await advance(1200);
  check('duplicate wait/start cannot overwrite client result',
    bob.el('#screen-result').classList.contains('active') && bob.t.state._phase === 'result');
  await advance(6800); // next turn
  host.t.Network.sendTo(hs.peerMap.Bob, oldWait);
  await flush();
  check('older turn message ignored after advancing', bob.t.state._turnId === 3 && bob.t.state._phase === 'pick');
  clock.reset();
}

// ---------- Regression: hostile result data, not executable HTML ----------
async function testStructuredResults() {
  console.log('structured results and score validation');
  const { host, alice } = await setupGame();
  await pickAndRank(host);
  const hs = host.t.state;
  const markup = '<img src=x onerror=alert(1)>';
  const send = async msg => {
    host.t.Network.sendTo(hs.peerMap.Alice, { ...host.t.turnMessage({}), ...msg });
    await flush();
  };
  const result = {
    type: 'result', phase: 'result', roundLabel: 'Round 1', prompt: markup, creator: markup,
    ranker: 'Host', rows: [
      { name: 'Alice', label: markup, points: 100 }, { name: 'Bob', label: '✗', points: 0 },
      { name: 'Host', label: 'ranker', points: 25 },
    ],
    scores: { Host: 25, Alice: 100, Bob: 0 },
    correctCount: 1, isLastTurn: false,
    promptHtml: markup, roundScoresHtml: markup, bannerClass: markup,
  };
  for (const score of [markup, '100', null, -1, 0.5, Infinity, NaN, {}]) {
    await send({ ...result, scores: { ...result.scores, Alice: score } });
    check('malformed total score rejected without phase change', alice.t.state._phase === 'guess');
  }
  await send({ ...result, rows: [{ ...result.rows[0], points: markup }, ...result.rows.slice(1)] });
  check('malformed round score rejected', alice.t.state._phase === 'guess');
  await send({ type: 'result', phase: 'result', promptHtml: markup, roundScoresHtml: markup });
  check('legacy HTML-only result rejected', alice.t.state._phase === 'guess');
  await send(result);
  check('valid structured result renders and stores scores', alice.t.state._phase === 'result' &&
    alice.t.state.scores.Alice === 100 && alice.el('#screen-result').classList.contains('active'));
  const prompt = alice.el('#result-prompt-text');
  const rows = alice.el('#round-scores').children;
  check('prompt and creator rendered as text, not markup', prompt.textContent === markup &&
    prompt.children[0].textContent.includes(markup) && !prompt.innerHTML.includes('<img'));
  check('labels and points rendered as text nodes', rows[0].children[0].children[0].textContent.includes(markup) &&
    rows[0].children[1].textContent === '+100' && !alice.el('#round-scores').innerHTML.includes('<img'));
  await send({ type: 'gameover', phase: 'gameover', scores: { ...result.scores, Alice: markup }, bestPromptHtml: markup });
  check('invalid final score rejected', alice.t.state._phase === 'result');
  await send({ type: 'gameover', phase: 'gameover', scores: result.scores, bestPromptHtml: markup });
  check('gameover derives winner from numeric scores; ignores HTML', alice.el('#winner-text').textContent === 'Alice wins!' &&
    alice.el('#best-prompt-result').innerHTML === '' && alice.el('#screen-gameover').classList.contains('active'));
  clock.reset();
}

// ---------- Regression: name keys are never inherited ----------
async function testNameKeys() {
  console.log('reserved names and null-prototype maps');
  clock.reset();
  const hub = { peers: new Map(), seq: 0 };
  const host = makePlayer(hub);
  const code = await hostRoom(host, 'Host');
  // Bypass joinRoom validation to exercise the host connection boundary.
  async function rawJoin(name) {
    const peer = new (makePeerClass(hub))();
    const messages = [];
    peer.on('open', () => peer.connect('rankguess-' + code, { metadata: { name, version: BUILD_VERSION } })
      .on('data', data => messages.push(data)));
    await flush();
    return messages;
  }
  for (const name of [...Object.getOwnPropertyNames(Object.prototype), 'prototype']) {
    const client = makePlayer(hub);
    await assert.rejects(client.t.Network.joinRoom(code, name, BUILD_VERSION), /reserved/);
    const messages = await rawJoin(name);
    check(`reserved name rejected by both client and host: ${name}`,
      messages[0]?.type === 'error' && /reserved/.test(messages[0].message));
  }
  for (const name of [null, {}, 42, '  ', 'x'.repeat(21)]) {
    check('malformed raw metadata rejected', (await rawJoin(name))[0]?.type === 'error');
  }
  check('host normalizes raw client metadata', (await rawJoin(' Alice '))[0]?.type === 'joined' &&
    host.t.Network.getPlayerList().some(p => p.name === 'Alice'));
  check('normalized duplicate name rejected', (await rawJoin('Alice'))[0]?.type === 'error');
  // Local names can still include builtin keys without corrupting scores.
  const local = makePlayer(hub);
  const st = local.t.state;
  st.players = ['__proto__', 'isPrototypeOf', 'constructor'];
  st.customPrompts = [];
  st.activeCategories = ['standard'];
  local.el('#start-game-btn').disabled = false;
  local.el('#start-game-btn').click();
  local.el('#ready-btn').click();
  local.el('#prompt-pick-options').onclick({ target: fakeBtn(0) });
  local.el('#pick-prompt-btn').click();
  local.el('#confirm-ranking-btn').click();
  for (const key of ['scores', 'roundScores', 'guesses', 'guessTimestamps', 'streaks', 'promptVotes', 'peerMap']) {
    check(`null-prototype player dictionary after initialization: ${key}`, Object.getPrototypeOf(st[key]) === null);
  }
  for (const name of st.players.slice(1)) {
    st.guesses[name] = st.currentPrompt;
    st.guessTimestamps[name] = st.timerSeconds;
  }
  local.t.finishRound();
  check('local prototype-like names score correctly', st.scores.__proto__ === 50 &&
    st.scores.isPrototypeOf === 150 && st.scores.constructor === 150);
  // The same local phase flow still supports physical sorting.
  local.el('#play-again-btn').click();
  st.playMode = 'physical';
  local.el('#ready-btn').click();
  local.el('#prompt-pick-options').onclick({ target: fakeBtn(0) });
  local.el('#pick-prompt-btn').click();
  check('physical mode uses sort phase', st._phase === 'sort');
  local.el('#confirm-ranking-btn').click();
  check('wrong local mode cannot skip sorting', st._phase === 'sort');
  local.el('#sort-done-btn').click();
  check('physical sort completes into guess phase', st._phase === 'guess');
  clock.reset();
}

function testWorkflows() {
  console.log('deployment workflow gates');
  const dir = path.join(ROOT, '.github/workflows');
  const publishers = fs.readdirSync(dir).filter(name => /\.ya?ml$/.test(name)).filter(name =>
    /actions\/deploy-pages@|actions-gh-pages@|pr-preview-action@/.test(fs.readFileSync(path.join(dir, name), 'utf8')));
  const pages = fs.readFileSync(path.join(dir, 'pages.yml'), 'utf8');
  const tests = fs.readFileSync(path.join(dir, 'test.yml'), 'utf8');
  check('one production publisher, no same-origin previews', publishers.join(',') === 'pages.yml' &&
    !fs.existsSync(path.join(dir, 'preview.yml')) && !fs.existsSync(path.join(dir, 'deploy.yml')));
  check('every local JS URL and stylesheet use the same non-empty version',
    !!BUILD_VERSION && [...SCRIPT_FILES, 'css/style.css'].every(file =>
      HTML.includes('"' + file + '?v=' + BUILD_VERSION + '"')));
  check('Pages stamps both JavaScript build IDs and all HTML asset URLs with the deployed commit',
    pages.includes('sed -i "s/rg-build-v3/${GITHUB_SHA}/g" _site/index.html _site/js/network.js _site/js/game.js') &&
    SCRIPTS[2].includes("const VERSION = '" + BUILD_VERSION + "';") &&
    SCRIPTS[3].includes("const GAME_VERSION = '" + BUILD_VERSION + "';"));
  check('production depends on reusable CI for same commit',
    /test:\s+uses: \.\/\.github\/workflows\/test\.yml/.test(pages) &&
    /deploy:\s+needs: test/.test(pages) && /workflow_call:/.test(tests) &&
    [pages, tests].every(yml => yml.includes('ref: ${{ github.sha }}')) &&
    tests.includes('node tests/remote-simulation.test.js') &&
    pages.includes('actions/deploy-pages@') && pages.includes('path: _site'));
}

(async () => {
  await testEscaping();
  await testTimerExpiry();
  await testDuplicateName();
  await testVersions();
  await testVersionAcknowledgement();
  await testPeerTransport();
  await testFullGame();
  await testGuessExpiry();
  await testProtocol();
  await testStructuredResults();
  await testNameKeys();
  testWorkflows();
  console.log(`\nALL PASS (${passed} checks)`);
})().catch(err => {
  console.error('\nFAIL:', err.message);
  console.error(err.stack);
  process.exit(1);
});
