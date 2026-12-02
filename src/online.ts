import { advanceOnline, nextRound, onlineOptions, SEATS, startGame, viewOf, actionKey, type Game, type GameEvent,
  type Standing } from './game.ts';
import { HEARTBEAT_MS, RECONNECT_MS, type ClientMessage, type Room, type ServerMessage, type TableUpdate,
  type Timers } from './online-protocol.ts';

const base = new URL(import.meta.env.BASE_URL, window.location.origin);
const relative = (seat: number, viewer: number) => (seat - viewer + 4) % 4;
const remapStandings = (standings: Standing[], viewer: number) =>
  standings.map(entry => ({ ...entry, seat: relative(entry.seat, viewer) }));

export const playerName = (seat: number) => seat === 0 ? 'ホスト' : 'ゲスト ' + seat;

export function inviteURL(code: string) {
  const url = new URL(base);
  url.searchParams.set('room', code);
  return url.href;
}

function seatView(game: Game, viewer: number): TableUpdate['view'] {
  const view = viewOf(game, viewer, true);
  const map = (seat: number) => relative(seat, viewer);
  const optional = (seat?: number) => seat === undefined ? undefined : map(seat);
  const rotate = <T>(values: T[]) => SEATS.map(seat => values[(seat + viewer) % 4]);
  const result = view.result;
  return {
    ...view,
    dealer: map(view.dealer),
    turn: optional(view.turn),
    seats: rotate(view.seats).map(seat => ({ ...seat, melds: seat.melds.map(meld => ({ ...meld, from: optional(meld.from) })) })),
    claim: view.claim && { ...view.claim, from: map(view.claim.from) },
    result: result && {
      ...result,
      winners: result.winners.map(winner => ({ ...winner, seat: map(winner.seat), from: optional(winner.from),
        liability: optional(winner.liability) })),
      delta: rotate(result.delta),
      tenpai: result.tenpai.map(map),
      nagashi: result.nagashi.map(map),
      transfers: result.transfers.map(transfer => ({ ...transfer, from: optional(transfer.from), to: map(transfer.to) })),
      final: result.final && remapStandings(result.final, viewer),
    },
  };
}

export interface OnlineState {
  room?: Room;
  seat?: number;
  table?: TableUpdate;
  clockUntil?: number;
  reconnectBy?: number;
  ended?: string;
  standings?: Standing[];
}

function guestKey(code: string, value?: string | null) {
  try {
    const storageKey = 'local-mahjong.guest.' + code;
    if (value === null) sessionStorage.removeItem(storageKey);
    else if (value !== undefined) sessionStorage.setItem(storageKey, value);
    return sessionStorage.getItem(storageKey) ?? undefined;
  } catch { return undefined; }
}

export class OnlineSession {
  private key: string;
  private state: OnlineState = {};
  private socket?: WebSocket;
  private heartbeat?: number;
  private reconnect?: number;
  private timeout?: number;
  private lastPong = 0;
  private started = false;
  private closed = false;
  private game?: Game;
  private window = 0;
  private remaining?: number;
  private deadline?: number;

  constructor(private invitedCode: string | undefined, private change: (state: OnlineState) => void,
    private playAudio: (event: GameEvent) => void) {
    const saved = invitedCode && guestKey(invitedCode);
    this.started = Boolean(saved);
    this.key = saved || Array.from(crypto.getRandomValues(new Uint8Array(32)), value => value.toString(16).padStart(2, '0')).join('');
    this.connect();
    window.addEventListener('pagehide', this.onPageHide);
    window.addEventListener('pageshow', this.onPageShow);
  }

  private update(values: Partial<OnlineState>) {
    this.state = { ...this.state, ...values };
    this.change(this.state);
  }

  private send(message: ClientMessage) {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(message));
  }

  private connect() {
    const url = new URL('online/socket', base);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = new WebSocket(url);
    this.socket = socket;
    this.lastPong = Date.now();
    let lastPing = Date.now();
    this.heartbeat = window.setInterval(() => {
      const now = Date.now();
      if (now - lastPing < HEARTBEAT_MS * 2 && now - this.lastPong >= HEARTBEAT_MS * 2) {
        this.recover(socket);
      } else {
        lastPing = now;
        this.send({ type: 'ping' });
      }
    }, HEARTBEAT_MS);
    socket.onopen = () => this.send({
      type: this.started ? 'resume' : this.invitedCode ? 'join' : 'create',
      code: this.state.room?.code ?? this.invitedCode,
      key: this.key,
    });
    socket.onmessage = event => {
      if (!this.closed && socket === this.socket) this.receive(JSON.parse(event.data) as ServerMessage);
    };
    socket.onclose = event => {
      if (socket !== this.socket || this.closed) return;
      if (event.code === 4001) return this.end('この席は別のタブで接続されました。');
      this.recover(socket);
    };
  }

  private recover(socket: WebSocket) {
    window.clearInterval(this.heartbeat);
    this.socket = undefined;
    socket.close();
    this.pauseClock();
    const reconnectBy = this.state.reconnectBy ?? Date.now() + RECONNECT_MS;
    this.update({ reconnectBy, clockUntil: undefined });
    if (Date.now() >= reconnectBy) return this.end('中継サーバーに接続できませんでした。');
    this.reconnect = window.setTimeout(() => this.connect(), 1000);
  }

  private receive(message: ServerMessage) {
    switch (message.type) {
      case 'pong':
        this.lastPong = Date.now();
        break;
      case 'ready':
        this.started = true;
        if (this.invitedCode) guestKey(this.invitedCode, this.key);
        this.update({ seat: message.seat, reconnectBy: undefined });
        this.applyRoom(message.room);
        break;
      case 'room':
        if (this.state.seat !== undefined && this.state.reconnectBy === undefined) this.applyRoom(message.room);
        break;
      case 'table':
        this.showTable(message.update);
        break;
      case 'action':
        this.applyAction(message.seat, message.window, message.action);
        break;
      case 'finished':
        this.finish(message.standings);
        break;
      case 'error': {
        if (this.invitedCode && !this.state.room && this.started && message.reason === 'invalid-session') {
          this.started = false;
          guestKey(this.invitedCode, null);
          break;
        }
        this.end(message.message);
        break;
      }
      case 'ended':
        this.end(message.message);
        break;
    }
  }

  private applyRoom(room: Room) {
    this.update({ room });
    if (this.paused()) {
      this.pauseClock();
      this.update({ clockUntil: undefined });
      return;
    }
    if (this.state.seat !== 0 || !room.started) return;
    if (!this.game) {
      const fresh = startGame(Math.random, room.seats.map(({ seat }) => seat));
      this.setGame(fresh);
    } else {
      this.runClock();
      this.publish();
    }
  }

  private paused() {
    return this.state.reconnectBy !== undefined || this.state.room?.seats.some(seat => seat.reconnectBy !== undefined);
  }

  private pauseClock() {
    window.clearTimeout(this.timeout);
    if (this.deadline === undefined) return;
    this.remaining = Math.max(0, this.deadline - performance.now());
    this.deadline = undefined;
  }

  private runClock() {
    if (this.remaining === undefined || this.deadline !== undefined || this.paused()) return;
    this.deadline = performance.now() + this.remaining;
    this.timeout = window.setTimeout(() => {
      if (!this.game || this.paused()) return;
      this.setGame(this.game, this.isCpuTurn() ? 'cpu' : 'timeout');
    }, this.remaining);
  }

  private isCpuTurn() {
    return this.game?.phase.type === 'turn' && this.game.cpu[this.game.phase.seat] !== null;
  }

  private setGame(game: Game, input?: { seat: number; key: string } | 'cpu' | 'timeout') {
    const old = this.game?.phase;
    const next = advanceOnline(game, input);
    this.game = next.game;
    const phase = next.game.phase;
    const sameClaim = phase.type === 'claim' && old?.type === 'claim'
      && old.tile === phase.tile && old.from === phase.from && old.mode === phase.mode;
    if (!sameClaim) {
      this.pauseClock();
      this.window++;
      const timers = this.state.room!.timers;
      this.remaining = phase.type === 'result' ? undefined
        : this.isCpuTurn() ? 750 : (phase.type === 'turn' ? timers.discard : timers.claim) * 1000;
    }
    this.runClock();
    this.publish(next.events);
  }

  private publish(events: GameEvent[] = []) {
    if (!this.game || !this.state.room || this.paused()) return;
    const remaining = this.deadline === undefined || this.isCpuTurn() ? undefined : Math.max(0, this.deadline - performance.now());
    for (const { seat } of this.state.room.seats) {
      const update = { view: seatView(this.game, seat), window: this.window, events, remaining };
      if (seat === 0) this.showTable(update);
      else this.send({ type: 'table', seat, update });
    }
  }

  private showTable(table: TableUpdate) {
    this.update({ table, clockUntil: table.remaining === undefined ? undefined : Date.now() + table.remaining });
    table.events.forEach(this.playAudio);
  }

  private applyAction(seat: number, turnWindow: number, key: string) {
    if (!this.game || this.paused() || turnWindow !== this.window || this.deadline === undefined
      || this.deadline <= performance.now() || !onlineOptions(this.game, seat).some(option => actionKey(option) === key)) return;
    this.setGame(this.game, { seat, key });
  }

  start(timers: Timers) { this.send({ type: 'start', timers }); }

  action(key: string, turnWindow: number) {
    if (this.paused()) return;
    if (this.state.seat === 0) this.applyAction(0, turnWindow, key);
    else this.send({ type: 'action', window: turnWindow, action: key });
  }

  proceed() {
    if (this.paused() || this.state.seat !== 0 || this.game?.phase.type !== 'result') return;
    const { final } = this.game.phase.result;
    if (final) this.send({ type: 'finish', standings: final });
    else this.setGame(nextRound(this.game));
  }

  private finish(standings: Standing[]) {
    this.update({ standings: remapStandings(standings, this.state.seat!) });
    this.close();
  }

  private end(message: string) {
    this.update({ ended: message });
    this.close();
  }

  leave() {
    if (this.state.seat === 0 || !this.state.room?.started) this.send({ type: 'leave' });
    if (this.invitedCode && !this.state.room?.started) guestKey(this.invitedCode, null);
    this.close();
  }

  private onPageHide = () => {
    if (this.state.seat === 0 && this.state.room) {
      this.send({ type: 'leave' });
      navigator.sendBeacon(new URL('online/leave', base), this.state.room.code + ' ' + this.key);
    }
    this.socket?.close();
  };

  private onPageShow = (event: PageTransitionEvent) => {
    if (event.persisted && !this.closed && this.state.seat === 0) this.end('ホストが部屋を閉じました。');
  };

  close() {
    this.closed = true;
    this.pauseClock();
    window.clearInterval(this.heartbeat);
    window.clearTimeout(this.reconnect);
    this.socket?.close();
    if (this.invitedCode && (this.state.ended || this.state.standings)) guestKey(this.invitedCode, null);
    window.removeEventListener('pagehide', this.onPageHide);
    window.removeEventListener('pageshow', this.onPageShow);
  }
}
