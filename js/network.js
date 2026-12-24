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
  let pendingTimer, rejectPending;

  // Use PeerJS's bundled ICE servers, rather than an unmaintained public relay.
  const peerConfig = { debug: 2 };
  const roomPeerId = code => 'rankguess-' + code;
  function log(...args) { console.log('[Network]', ...args); }

  function waitFor(fail, ms, message) {
    clearTimeout(pendingTimer);
    pendingTimer = setTimeout(() => fail(new Error(message)), ms);
  }

  function clearPending() {
    clearTimeout(pendingTimer);
    rejectPending = null;
  }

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
      if (peer) throw new Error('Already connecting or connected');
      _myName = normalizeName(name);
      roomCode = generateCode();
      const id = roomPeerId(roomCode);
      log('Registering host', id);
      const hostingPeer = peer = new Peer(id, peerConfig);
      let reconnecting = false, lastError;
      const fail = err => {
        if (peer !== hostingPeer) return;
        log('Host error:', id, err.type, err.message);
        if (!_isHost) {
          clearPending();
          destroy();
          reject(err);
        } else {
          if (err.type) lastError = err;
          emit('host-status', err);
        }
      };
      rejectPending = reject;
      waitFor(fail, 30000, 'Timed out registering host with PeerJS (30s). Check your connection.');

      hostingPeer.on('open', registeredId => {
        if (peer !== hostingPeer) return;
        if (registeredId !== id) {
          const err = new Error('Host registered with the wrong room ID. Refresh and create a new room.');
          if (_isHost) hostingPeer.destroy();
          fail(err);
          return;
        }
        log('Host registered as', registeredId);
        reconnecting = false;
        lastError = null;
        clearPending();
        if (_isHost) emit('host-status', null);
        else {
          _isHost = true;
          resolve(roomCode);
        }
      });
      hostingPeer.on('error', fail);
      hostingPeer.on('disconnected', () => {
        if (peer !== hostingPeer) return;
        if (!_isHost) {
          fail(new Error('Disconnected from PeerJS signaling while registering host. Try again.'));
          return;
        }
        fail(lastError || new Error(reconnecting
          ? 'Host signaling disconnected again. Refresh and create a new room.'
          : 'Host disconnected from PeerJS signaling. Keep this tab open; reconnecting...'));
        if (peer === hostingPeer && !reconnecting && !hostingPeer.destroyed) {
          reconnecting = true;
          try { hostingPeer.reconnect(); } catch (err) { fail(err); }
        }
      });
      hostingPeer.on('close', () => fail(lastError || new Error('Host connection closed. Refresh and create a new room.')));
      hostingPeer.on('connection', conn => {
        if (peer !== hostingPeer || !_isHost) { conn.close(); return; }
        handleIncoming(conn, hostingPeer);
      });
    });
  }

  function rejectConnection(conn, message) {
    conn.send({ type: 'error', message });
    setTimeout(() => conn.close(), 1000);
  }

  function handleIncoming(conn, hostingPeer) {
    log('Incoming connection from', conn.peer);
    conn.on('error', err => {
      if (peer !== hostingPeer) return;
      log('Incoming WebRTC error:', conn.peer, err.type, err.message);
      emit('host-status', err);
    });
    conn.on('open', () => {
      if (peer !== hostingPeer) { conn.close(); return; }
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
      conn.on('data', data => {
        if (connections.get(conn.peer)?.conn === conn) emit('message', conn.peer, data);
      });
      conn.send({ type: 'joined', version: VERSION, players: getPlayerList().map(p => p.name) });
      conn.on('close', () => {
        if (connections.get(conn.peer)?.conn !== conn) return;
        connections.delete(conn.peer);
        emit('player-leave', conn.peer);
      });
      emit('player-join', conn.peer, playerName);
    });
  }

  function joinRoom(code, name, gameVersion) {
    return new Promise((resolve, reject) => {
      requireVersion(gameVersion);
      if (peer) throw new Error('Already connecting or connected');
      name = normalizeName(name);
      code = typeof code === 'string' ? code.trim().toUpperCase() : '';
      if (!/^[A-Z]{4}$/.test(code)) throw new Error('Enter a 4-letter room code');
      _myName = name;
      roomCode = code;
      const id = roomPeerId(code);
      log('Joining', id, 'as', name);
      const joiningPeer = peer = new Peer(undefined, peerConfig);
      let joined = false;

      const fail = err => {
        if (peer !== joiningPeer) return;
        log('Join error:', id, err.type, err.message);
        if (joined) return;
        clearPending();
        destroy();
        reject(err);
      };
      rejectPending = reject;
      waitFor(fail, 30000, 'Timed out registering with PeerJS signaling (30s). Check your connection.');

      joiningPeer.on('open', myId => {
        if (peer !== joiningPeer || hostConn) return;
        log('Client registered as', myId, '- connecting to', id);
        waitFor(fail, 45000, 'WebRTC connection to room ' + code + ' timed out (45s). Keep the host tab open and check your networks.');
        let conn;
        try {
          conn = joiningPeer.connect(id, {
            metadata: { name, version: VERSION },
            reliable: true,
          });
        } catch (err) {
          fail(err);
          return;
        }
        // PeerJS can emit an error synchronously and return no connection.
        if (peer !== joiningPeer) return;
        if (!conn) { fail(new Error('PeerJS could not start the WebRTC connection.')); return; }
        hostConn = conn;
        conn.on('open', () => {
          if (hostConn !== conn || joined) return;
          log('Data channel open to', id, '- waiting for join acknowledgement');
          waitFor(fail, 15000, 'Connected to room ' + code + ', but host did not acknowledge join (15s). Ask the host to refresh.');
        });
        conn.on('data', data => {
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
            clearPending();
            log('Joined matching game version');
            resolve(data);
          }
          emit('message', 'host', data);
        });
        conn.on('close', () => {
          if (hostConn !== conn) return;
          if (!joined) fail(new Error('WebRTC connection to room ' + code + ' closed before join was acknowledged.'));
          else emit('disconnected');
        });
        conn.on('error', fail);
      });

      joiningPeer.on('error', fail);
      joiningPeer.on('disconnected', () => fail(new Error('Disconnected from PeerJS signaling while joining. Try again.')));
      joiningPeer.on('close', () => fail(new Error('PeerJS connection closed while joining. Try again.')));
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
    const oldPeer = peer;
    const cancel = rejectPending;
    clearPending();
    // Invalidate callbacks before PeerJS destroys sockets and connections.
    peer = null;
    connections.clear();
    hostConn = null;
    roomCode = '';
    _isHost = false;
    _myName = '';
    oldPeer?.destroy();
    cancel?.(new Error('Connection cancelled'));
  }

  return {
    get version() { return VERSION; },
    get isHost() { return _isHost; },
    get hostReady() { return !!(_isHost && peer?.open && !peer.disconnected); },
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
