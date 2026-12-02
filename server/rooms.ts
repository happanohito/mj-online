import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import { DEFAULT_SECONDS, HEARTBEAT_MS, INVITE_MS, RECONNECT_MS, validSeconds,
  type ClientMessage, type Room, type ServerMessage } from '../src/online-protocol.ts';

interface Member {
  key: string;
  socket?: WebSocket;
  reconnectBy?: number;
  timeout?: ReturnType<typeof setTimeout>;
}

interface ActiveRoom {
  room: Room;
  members: Map<number, Member>;
}

const keyFormat = /^[a-f0-9]{64}$/;

interface RelayServer {
  on(event: 'close', listener: () => void): void;
  on(event: 'upgrade', listener: (request: IncomingMessage, socket: Duplex, head: Buffer) => void): void;
}

export function createRoomRelay(server: RelayServer, base: string) {
  const rooms = new Map<string, ActiveRoom>();
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024 });
  const lastSeen = new Map<WebSocket, number>();

  function send(socket: WebSocket | undefined, message: ServerMessage) {
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
  }

  function announce(active: ActiveRoom) {
    active.room.seats = [...active.members.entries()].sort(([a], [b]) => a - b)
      .map(([seat, member]) => ({ seat, reconnectBy: member.reconnectBy }));
    for (const member of active.members.values()) send(member.socket, { type: 'room', room: active.room });
  }

  function clearRoom(active: ActiveRoom, message: ServerMessage) {
    rooms.delete(active.room.code);
    for (const member of active.members.values()) {
      clearTimeout(member.timeout);
      send(member.socket, message);
      member.socket?.close();
    }
  }

  function leave(active: ActiveRoom, seat: number) {
    if (!rooms.has(active.room.code)) return;
    if (seat === 0) {
      clearRoom(active, { type: 'ended', message: 'ホストが部屋を閉じました。' });
      return;
    }
    const member = active.members.get(seat);
    active.members.delete(seat);
    member?.socket?.close();
    announce(active);
  }

  function disconnected(active: ActiveRoom, seat: number, member: Member, socket: WebSocket) {
    if (!rooms.has(active.room.code) || member.socket !== socket || active.members.get(seat) !== member) return;
    if (!active.room.started && seat !== 0) return leave(active, seat);
    member.socket = undefined;
    member.reconnectBy = Date.now() + RECONNECT_MS;
    member.timeout = setTimeout(() => clearRoom(active, { type: 'ended', message: '60秒以内に再接続できなかったため、対局を中断しました。' }), RECONNECT_MS);
    announce(active);
  }

  sockets.on('connection', socket => {
    let active: ActiveRoom | undefined;
    let member: Member | undefined;
    let seat = -1;
    const fail = (message: string, reason?: 'invalid-session') => {
      send(socket, { type: 'error', message, reason });
      socket.close();
    };
    lastSeen.set(socket, Date.now());
    socket.on('error', () => socket.terminate());
    socket.on('close', () => {
      lastSeen.delete(socket);
      if (active && member) disconnected(active, seat, member, socket);
    });
    socket.on('message', data => {
      let message: ClientMessage;
      try { message = JSON.parse(data.toString()); } catch { return; }
      if (!message || typeof message !== 'object') return;
      lastSeen.set(socket, Date.now());
      if (message.type === 'ping') return send(socket, { type: 'pong' });

      if (!active) {
        if (!['create', 'join', 'resume'].includes(message.type) || !('key' in message)
          || typeof message.key !== 'string' || !keyFormat.test(message.key)) return fail('接続情報が無効です。');
        const key = message.key;
        if (message.type === 'create') {
          const code = randomBytes(16).toString('hex');
          const room: Room = { code, seats: [], expires: Date.now() + INVITE_MS, started: false,
            timers: { discard: DEFAULT_SECONDS, claim: DEFAULT_SECONDS } };
          active = { room, members: new Map() };
          rooms.set(code, active);
          seat = 0;
        } else {
          const found = typeof message.code === 'string' ? rooms.get(message.code) : undefined;
          if (!found) return fail('部屋が見つかりません。招待が期限切れか、対局が終了しています。');
          if (message.type === 'resume') {
            const previous = [...found.members].find(([, candidate]) => candidate.key === key);
            if (!previous || previous[1].reconnectBy !== undefined && previous[1].reconnectBy <= Date.now()) {
              return fail('元の席に再接続できませんでした。', 'invalid-session');
            }
            [seat, member] = previous;
          } else {
            if (found.room.started) return fail('対局はすでに開始しています。');
            if (found.room.expires <= Date.now()) return fail('招待の有効期限が切れました。');
            seat = [1, 2, 3].find(candidate => !found.members.has(candidate)) ?? -1;
            if (seat === -1) return fail('部屋は満席です。');
          }
          active = found;
        }
        member ??= { key };
        const previous = member.socket;
        clearTimeout(member.timeout);
        member.reconnectBy = undefined;
        member.socket = socket;
        previous?.close(4001);
        active.members.set(seat, member);
        announce(active);
        send(socket, { type: 'ready', seat, room: active.room });
        return;
      }

      if (member?.socket !== socket || !rooms.has(active.room.code)) return;
      if (message.type === 'leave') {
        if (seat === 0 || !active.room.started) leave(active, seat);
        else socket.close();
        return;
      }
      if (message.type === 'start' && seat === 0 && !active.room.started
        && validSeconds(message.timers?.discard) && validSeconds(message.timers?.claim)) {
        active.room.started = true;
        active.room.timers = { discard: message.timers.discard, claim: message.timers.claim };
        announce(active);
        return;
      }
      if (!active.room.started || active.room.seats.some(entry => entry.reconnectBy !== undefined)) return;
      if (message.type === 'action' && seat !== 0 && Number.isSafeInteger(message.window)
        && typeof message.action === 'string' && message.action.length <= 64) {
        send(active.members.get(0)?.socket, { type: 'action', seat, window: message.window, action: message.action });
      }
      if (message.type === 'table' && seat === 0 && message.seat !== 0 && message.update) {
        send(active.members.get(message.seat)?.socket, { type: 'table', update: message.update });
      }
      if (message.type === 'finish' && seat === 0 && Array.isArray(message.standings)) {
        clearRoom(active, { type: 'finished', standings: message.standings });
      }
    });
  });

  const heartbeat = setInterval(() => {
    const cutoff = Date.now() - HEARTBEAT_MS * 3;
    for (const [socket, time] of lastSeen) {
      if (time < cutoff) socket.terminate();
      else socket.ping();
    }
  }, HEARTBEAT_MS);
  heartbeat.unref();

  sockets.on('connection', socket => socket.on('pong', () => lastSeen.set(socket, Date.now())));
  server.on('close', () => {
    clearInterval(heartbeat);
    for (const active of rooms.values()) clearRoom(active, { type: 'ended', message: '中継サーバーが停止しました。' });
    sockets.close();
  });
  server.on('upgrade', (request, socket, head) => {
    if (request.url !== base + 'online/socket') return;
    if (!sameOrigin(request)) return socket.destroy();
    sockets.handleUpgrade(request, socket, head, connection => sockets.emit('connection', connection, request));
  });

  return (request: IncomingMessage, response: ServerResponse) => {
    if (request.url !== base + 'online/leave' || request.method !== 'POST') return false;
    if (!sameOrigin(request)) {
      response.writeHead(403).end();
      return true;
    }
    let body = '';
    request.setEncoding('utf8');
    request.on('data', data => {
      body += data;
      if (body.length > 100) request.destroy();
    });
    request.on('end', () => {
      const [code, key] = body.split(' ');
      const active = rooms.get(code);
      if (active && key && keyFormat.test(key) && active.members.get(0)?.key === key) leave(active, 0);
      response.writeHead(204).end();
    });
    return true;
  };
}

function sameOrigin(request: IncomingMessage) {
  const { origin, host, 'x-forwarded-host': forwardedHost } = request.headers;
  if (!origin) return false;
  try {
    const url = new URL(origin);
    return (url.protocol === 'https:' || url.protocol === 'http:')
      && (url.host === host || typeof forwardedHost === 'string' && url.host === forwardedHost);
  } catch {
    return false;
  }
}
