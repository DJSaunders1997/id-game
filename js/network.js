// PeerJS networking layer for multi-device play
const Network = (() => {
  // Pages stamps this and index.html with the same commit SHA.
  const VERSION = 'rg-build-v3';
  const scriptVersion = document.currentScript?.src
    ? new URL(document.currentScript.src).searchParams.get('v') : null;
  const VERSION_ERROR = 'Game version mismatch. Refresh the game on every device, then create a new room and rejoin.';
  function requireVersion(gameVersion) {
    if (gameVersion !== VERSION || scriptVersion !== VERSION) throw new Error(VERSION_ERROR);
  }

  let peer = null;
  let connections = new Map(); // peerId -> {conn, name}
  let hostConn = null;
  let roomCode = '';
  let _isHost = false;
  let _myName = '';
  let handlers = {};
  let pendingJoin = null; // {timer} while joinRoom() awaits host ack

  // WebRTC needs STUN to discover public IPs and TURN to relay traffic when
  // direct connections fail (e.g. phones on mobile data, strict NAT/firewalls).
  // Without TURN, connections between devices on different networks silently fail.
  const peerConfig = {
    config: {
      iceServers: [
        { urls: 'stun:stun.l.google.com:19302' },
        { urls: 'stun:stun1.l.google.com:19302' },
        { urls: 'stun:freestun.net:3478' },
        { urls: 'turn:freestun.net:3478', username: 'free', credential: 'free' },
      ],
    },
    debug: 1,
  };

  function log(...args) { console.log('[Network]', ...args); }

  function generateCode() {
    const c = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
    return Array.from({length: 4}, () => c[Math.floor(Math.random() * c.length)]).join('');
  }

  const RESERVED_NAMES = new Set([...Object.getOwnPropertyNames(Object.prototype), 'prototype']);
  function normalizeName(name) {
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 20) {
      throw new Error('Enter a name of 1–20 characters');
    }
    name = name.trim();
    if (RESERVED_NAMES.has(name)) throw new Error('That name is reserved - pick a different one');
    return name;
  }

  function on(event, fn) { handlers[event] = fn; }
  function emit(event, ...args) { if (handlers[event]) handlers[event](...args); }

  function createRoom(name, gameVersion) {
    return new Promise((resolve, reject) => {
      requireVersion(gameVersion);
      name = normalizeName(name);
      _myName = name;
      roomCode = generateCode();
      _isHost = true;
      log('Creating room', roomCode);
      peer = new Peer('rankguess-' + roomCode, peerConfig);

      peer.on('open', (id) => { log('Host registered as', id); resolve(roomCode); });
      peer.on('error', (err) => {
        log('Host error:', err.type, err.message);
        if (err.type === 'unavailable-id') {
          roomCode = generateCode();
          peer.destroy();
          log('Retrying with code', roomCode);
          peer = new Peer('rankguess-' + roomCode, peerConfig);
          peer.on('open', (id) => { log('Host registered as', id); resolve(roomCode); });
          peer.on('error', reject);
          peer.on('connection', handleIncoming);
        } else {
          reject(err);
        }
      });

      peer.on('connection', handleIncoming);
    });
  }

  function rejectConnection(conn, message) {
    conn.send({ type: 'error', message });
    setTimeout(() => conn.close(), 100);
  }

  function handleIncoming(conn) {
    log('Incoming connection from', conn.peer);
    conn.on('open', () => {
      if (conn.metadata?.version !== VERSION) {
        rejectConnection(conn, VERSION_ERROR);
        emit('version-mismatch');
        return;
      }
      let playerName;
      try {
        playerName = normalizeName(conn.metadata?.name);
      } catch (err) {
        rejectConnection(conn, err.message);
        return;
      }
      log('Connection open:', playerName);

      // Check for duplicate, normalised names
      const taken = playerName === _myName ||
        Array.from(connections.values()).some(c => c.name === playerName);
      if (taken) {
        rejectConnection(conn, 'Name already taken - pick a different one');
        return;
      }

      connections.set(conn.peer, { conn, name: playerName });
      conn.on('data', (data) => emit('message', conn.peer, data));
      conn.send({ type: 'joined', version: VERSION, players: getPlayerList().map(p => p.name) });
      conn.on('close', () => {
        connections.delete(conn.peer);
        emit('player-leave', conn.peer);
      });
      emit('player-join', conn.peer, playerName);
    });
  }

  function joinRoom(code, name, gameVersion) {
    return new Promise((resolve, reject) => {
      requireVersion(gameVersion);
      name = normalizeName(name);
      _myName = name;
      roomCode = code.toUpperCase();
      _isHost = false;
      log('Joining room', roomCode, 'as', name);
      const joiningPeer = peer = new Peer(undefined, peerConfig);
      let joined = false;

      const fail = (err) => {
        if (joined || peer !== joiningPeer) return;
        clearTimeout(pendingJoin?.timer);
        pendingJoin = null;
        // Invalidate the failed connection before destroy can dispatch close/data.
        peer = null;
        hostConn = null;
        try { joiningPeer.destroy(); } catch (_) {}
        reject(err);
      };
      pendingJoin = { timer: setTimeout(() => fail(new Error('Connection timed out')), 10000) };

      joiningPeer.on('open', (myId) => {
        if (peer !== joiningPeer) return;
        log('Client registered as', myId, '- connecting to host');
        const conn = hostConn = joiningPeer.connect('rankguess-' + roomCode, {
          metadata: { name, version: VERSION },
          reliable: true,
        });
        conn.on('data', (data) => {
          if (hostConn !== conn) return;
          if (!joined) {
            if (data?.type === 'error') {
              fail(new Error(data.message || 'Could not connect to host'));
              return;
            }
            // Never treat a lobby-update or gameplay message as an acknowledgement.
            if (data?.type !== 'joined' || data.version !== VERSION) {
              fail(new Error(VERSION_ERROR));
              return;
            }
            if (!Array.isArray(data.players) || !data.players.every(p => typeof p === 'string') ||
                !data.players.includes(name)) {
              fail(new Error('Invalid join response'));
              return;
            }
            joined = true;
            clearTimeout(pendingJoin?.timer);
            pendingJoin = null;
            log('Joined matching game version');
            resolve(data);
          }
          emit('message', 'host', data);
        });
        conn.on('close', () => {
          if (hostConn !== conn) return;
          if (!joined) fail(new Error('Connection timed out'));
          else emit('disconnected');
        });
        conn.on('error', fail);
      });

      joiningPeer.on('error', fail);
    });
  }

  function broadcast(data) {
    connections.forEach(({ conn }) => { if (conn.open) conn.send(data); });
  }

  function sendTo(peerId, data) {
    const entry = connections.get(peerId);
    if (entry?.conn.open) entry.conn.send(data);
  }

  function sendToHost(data) {
    if (hostConn?.open) hostConn.send(data);
  }

  function getPlayerList() {
    const list = [{ name: _myName, peerId: 'host' }];
    connections.forEach(({ name }, peerId) => list.push({ name, peerId }));
    return list;
  }

  function getPeerIdByName(name) {
    if (name === _myName && _isHost) return 'host';
    for (const [peerId, entry] of connections) {
      if (entry.name === name) return peerId;
    }
    return null;
  }

  function destroy() {
    if (pendingJoin) { clearTimeout(pendingJoin.timer); pendingJoin = null; }
    if (peer) peer.destroy();
    peer = null;
    connections.clear();
    hostConn = null;
    roomCode = '';
    _isHost = false;
    _myName = '';
  }

  return {
    get version() { return VERSION; },
    get isHost() { return _isHost; },
    get isClient() { return !_isHost && hostConn !== null; },
    get isNetworked() { return peer !== null; },
    get roomCode() { return roomCode; },
    get myName() { return _myName; },
    get playerCount() { return connections.size + (_isHost ? 1 : 0); },
    createRoom,
    joinRoom,
    broadcast,
    sendTo,
    sendToHost,
    getPlayerList,
    getPeerIdByName,
    on,
    destroy,
  };
})();
