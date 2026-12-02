import type { GameEvent, Standing, viewOf } from './game.ts';

export const DEFAULT_SECONDS = 9999;
export const MAX_SECONDS = Math.floor(2_147_483_647 / 1000);
export const INVITE_MS = 30 * 60_000;
export const RECONNECT_MS = 60_000;
export const HEARTBEAT_MS = 5_000;

export interface Timers { discard: number; claim: number }
export const validSeconds = (value: number) => Number.isInteger(value) && value >= 1 && value <= MAX_SECONDS;

export interface Room {
  code: string;
  seats: { seat: number; reconnectBy?: number }[];
  expires: number;
  started: boolean;
  timers: Timers;
}

export interface TableUpdate {
  view: ReturnType<typeof viewOf>;
  window: number;
  remaining?: number;
  events: GameEvent[];
}

export type ClientMessage =
  | { type: 'create' | 'join' | 'resume'; code?: string; key: string }
  | { type: 'ping' | 'leave' }
  | { type: 'start'; timers: Timers }
  | { type: 'action'; window: number; action: string }
  | { type: 'table'; seat: number; update: TableUpdate }
  | { type: 'finish'; standings: Standing[] };

export type ServerMessage =
  | { type: 'ready'; seat: number; room: Room }
  | { type: 'room'; room: Room }
  | { type: 'pong' }
  | { type: 'action'; seat: number; window: number; action: string }
  | { type: 'table'; update: TableUpdate }
  | { type: 'finished'; standings: Standing[] }
  | { type: 'ended'; message: string }
  | { type: 'error'; message: string; reason?: 'invalid-session' };
