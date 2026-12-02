import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { WebSocket } from 'ws';
import { createRoomRelay } from '../server/rooms.ts';
import { INVITE_MS, RECONNECT_MS } from '../src/online-protocol.ts';

async function setup(t) {
  const clients = [];
  const server = createServer((request, response) => {
    if (!relay(request, response)) response.writeHead(404).end();
  });
  const relay = createRoomRelay(server, '/mahjong/');
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = '127.0.0.1:' + server.address().port;
  const origin = 'http://' + address;
  t.after(async () => {
    for (const { socket } of clients) socket.terminate();
    await new Promise(resolve => server.close(resolve));
  });
  return { origin, async connect(type, code, key = randomBytes(32).toString('hex')) {
    const socket = new WebSocket('ws://' + address + '/mahjong/online/socket', { origin });
    const messages = [];
    const waiters = [];
    socket.on('message', data => {
      const message = JSON.parse(String(data));
      messages.push(message);
      for (const waiter of waiters) if (waiter.check(message)) waiter.resolve(message);
    });
    const client = {
      socket, key,
      send: message => socket.send(JSON.stringify(message)),
      wait: (kind, predicate = () => true) => {
        const check = message => message.type === kind && predicate(message);
        const existing = messages.find(check);
        if (existing) return Promise.resolve(existing);
        return new Promise(resolve => waiters.push({ check, resolve }));
      },
    };
    clients.push(client);
    await once(socket, 'open');
    client.send({ type, code, key });
    return client;
  } };
}

test('招待期限、着席、開始後の再接続と切断期限を守る', { timeout: 5000 }, async t => {
  const { connect } = await setup(t);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const host = await connect('create');
  const { room: { code, expires }, seat: hostSeat } = await host.wait('ready');
  assert.equal(hostSeat, 0);
  assert.equal(expires, Date.now() + INVITE_MS);

  const guest = await connect('join', code);
  const previous = await guest.wait('ready');
  assert.equal(previous.seat, 1);
  const leaving = await connect('join', code);
  assert.equal((await leaving.wait('ready')).seat, 2);
  leaving.send({ type: 'leave' });
  await host.wait('room', ({ room }) => room.seats.length === 3);
  await host.wait('room', ({ room }) => room.seats.length === 2 && room.seats[1].seat === 1);
  t.mock.timers.tick(INVITE_MS);
  const expired = await connect('join', code);
  assert.match((await expired.wait('error')).message, /期限/);

  host.send({ type: 'start', timers: { discard: 9999, claim: 7 } });
  const started = await guest.wait('room', ({ room }) => room.started);
  assert.deepEqual(started.room.seats.map(({ seat }) => seat), [0, 1]);
  assert.deepEqual(started.room.timers, { discard: 9999, claim: 7 });
  const late = await connect('join', code);
  assert.match((await late.wait('error')).message, /開始/);
  guest.send({ type: 'action', seat: 3, window: 1, action: 'pass' });
  assert.deepEqual(await host.wait('action'), { type: 'action', seat: 1, window: 1, action: 'pass' });
  host.send({ type: 'table', seat: 1, update: { window: 1 } });
  assert.equal((await guest.wait('table')).update.window, 1);

  guest.socket.terminate();
  const firstPause = await host.wait('room', ({ room }) => room.seats.some(seat => seat.reconnectBy !== undefined));
  const deadline = firstPause.room.seats[1].reconnectBy;
  assert.equal(deadline, Date.now() + RECONNECT_MS);
  const rejoined = await connect('resume', code, guest.key);
  assert.equal((await rejoined.wait('ready')).seat, 1);
  assert.equal((await rejoined.wait('ready')).room.seats[1].reconnectBy, undefined);

  t.mock.timers.tick(1);
  rejoined.socket.terminate();
  await host.wait('room', ({ room }) => room.seats[1]?.reconnectBy > deadline);
  t.mock.timers.tick(RECONNECT_MS);
  assert.match((await host.wait('ended')).message, /中断/);
});

test('ホストの終了通知で参加者の部屋を終了する', { timeout: 5000 }, async t => {
  const { origin, connect } = await setup(t);
  const host = await connect('create');
  const { room: { code } } = await host.wait('ready');
  const guest = await connect('join', code);
  await guest.wait('ready');
  const response = await fetch(origin + '/mahjong/online/leave', {
    method: 'POST', headers: { Origin: origin }, body: code + ' ' + host.key,
  });
  assert.equal(response.status, 204);
  assert.match((await guest.wait('ended')).message, /ホスト/);
});
