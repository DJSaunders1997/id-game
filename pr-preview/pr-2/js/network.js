// PeerJS networking layer for multi-device play
const Network = (() => {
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

  function createRoom(name) {
    return new Promise((resolve, reject) => {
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

  function handleIncoming(conn) {
    log('Incoming connection from', conn.peer);
    conn.on('open', () => {
      let playerName;
      try {
        playerName = normalizeName(conn.metadata?.name);
      } catch (err) {
        conn.send({ type: 'error', message: err.message });
        setTimeout(() => conn.close(), 100);
        return;
      }
      log('Connection open:', playerName);

      // Check for duplicate, normalised names
      const taken = playerName === _myName ||
        Array.from(connections.values()).some(c => c.name === playerName);
      if (taken) {
        conn.send({ type: 'error', message: 'Name already taken - pick a different one' });
        setTimeout(() => conn.close(), 100);
        return;
      }

      connections.set(conn.peer, { conn, name: playerName });
      conn.on('data', (data) => emit('message', conn.peer, data));
      conn.send({ type: 'joined', players: getPlayerList().map(p => p.name) });
      conn.on('close', () => {
        connections.delete(conn.peer);
        emit('player-leave', conn.peer);
      });
      emit('player-join', conn.peer, playerName);
    });
  }

  function joinRoom(code, name) {
    return new Promise((resolve, reject) => {
      name = normalizeName(name);
      _myName = name;
      roomCode = code.toUpperCase();
      _isHost = false;
      log('Joining room', roomCode, 'as', name);
      peer = new Peer(undefined, peerConfig);
      let settled = false;

      const fail = (err) => {
        if (settled) return;
        settled = true;
        if (pendingJoin) { clearTimeout(pendingJoin.timer); pendingJoin = null; }
        // Clean up so the player can retry with a different name/code.
        try { if (peer) peer.destroy(); } catch (_) {}
        peer = null;
        hostConn = null;
        reject(err);
      };
      pendingJoin = {
        timer: setTimeout(() => fail(new Error('Connection timed out')), 10000),
      };

      peer.on('open', (myId) => {
        log('Client registered as', myId, '- connecting to host');
        hostConn = peer.connect('rankguess-' + roomCode, {
          metadata: { name },
          reliable: true,
        });
        // Register the data handler before the connection opens so the
        // host's joined/error reply can never be missed.
        hostConn.on('data', (data) => {
          if (!settled && data?.type === 'error') {
            // e.g. duplicate name: reject now, don't emit to the game
            // handler (we never joined, so there is no lobby to reset).
            fail(new Error(data.message || 'Name already taken'));
            return;
          }
          emit('message', 'host', data);
          if (!settled && (data?.type === 'joined' || data?.type === 'lobby-update')) {
            settled = true;
            if (pendingJoin) { clearTimeout(pendingJoin.timer); pendingJoin = null; }
            log('Joined room confirmed by host');
            resolve(data);
          }
        });
        hostConn.on('open', () => { log('Connected to host, waiting for joined ack'); });
        hostConn.on('close', () => {
          log('Host connection closed');
          if (!settled) fail(new Error('Connection timed out'));
          else emit('disconnected');
        });
        hostConn.on('error', (err) => { log('Connection error:', err); fail(err); });
      });

      peer.on('error', (err) => { log('Peer error:', err.type, err.message); fail(err); });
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
