// Automat w barze: menu (trening z botem, wyzwania), zaproszenia i połączenie pojedynku z siecią.

import { $, status, store } from '../ui/dom';
import type { ArcMsg, LobbyInfo } from '../net/protocol';
import { setArcadeBusy } from '../view/bar';
import type { BotLevel } from './bot';
import { spectate } from './spectate';
import { enterArena, inArena, type ArenaSession } from './view';

export interface ArcadeNet {
  /** czy jesteśmy w pokoju (z kimś) */
  online(): boolean;
  mySeat(): number;
  myName(): string;
  send(d: ArcMsg): void;
  /** czy teraz trwa partia w karty (wtedy automat jest nieczynny) */
  cardGameRunning(): boolean;
  /** imię gracza z miejsca przy stole (w trakcie partii) */
  seatName(seat: number): string;
}

let net: ArcadeNet | null = null;
let session: ArenaSession | null = null;
let foeSeat = -1;

const box = () => $('#arcBox');

export function initArcade(n: ArcadeNet): void {
  net = n;
  const open = () => { renderPanel(); box().classList.remove('hide'); };
  $('#arcBtn').addEventListener('click', () => (box().classList.contains('hide') ? open() : box().classList.add('hide')));
  document.querySelectorAll('.arcOpen').forEach(b => b.addEventListener('click', open));
  $('#arcClose').addEventListener('click', () => box().classList.add('hide'));
  document.querySelectorAll<HTMLButtonElement>('#arcLevels button').forEach(b => b.addEventListener('click', () => {
    store.set('bpb-bot-level', b.dataset.l!); paintLevels();
  }));
  $('#arcBot').addEventListener('click', startBot);
  const touch = matchMedia('(pointer: coarse)').matches && !matchMedia('(any-pointer: fine)').matches;
  $('#arcTouch').classList.toggle('hide', !touch);
  paintLevels();
}

const level = (): BotLevel => { const l = store.get('bpb-bot-level'); return l === 'easy' || l === 'hard' ? l : 'normal'; };
function paintLevels(): void {
  document.querySelectorAll<HTMLButtonElement>('#arcLevels button').forEach(b => b.classList.toggle('on', b.dataset.l === level()));
}

/** Panel automatu: tylko trening z botem (pojedynki z ludźmi toczą się wyłącznie przez kartę ⚔️). */
function renderPanel(): void {
  const busyCard = net?.cardGameRunning() ?? false;
  $('#arcClosed').classList.toggle('hide', !busyCard);
  $('#arcBot').toggleAttribute('disabled', busyCard);
}

function startBot(): void {
  if (!net || net.cardGameRunning() || inArena()) return;
  box().classList.add('hide');
  foeSeat = -1;
  net.send({ k: 'in', vs: -1 });
  session = enterArena({ side: 0, myName: net.myName(), foeName: 'Bot', net: null, bot: level(), onExit: () => onExit() });
}

function onExit(): void {
  session = null; foeSeat = -1;
  net?.send({ k: 'in', vs: null });
}

/** Pojedynek obowiązkowy z karty ⚔️ w grze w karty: host mówi, z kim i po której stronie. */
function startMandatory(d: Extract<ArcMsg, { k: 'go' }>): void {
  if (!net) return;
  if (inArena() || session) arcadeStop();
  box().classList.add('hide');
  const n = net, foe = d.foe;
  foeSeat = foe;
  let reported = false;
  const report = (won: boolean) => { if (reported) return; reported = true; n.send({ k: 'res', won }); };
  session = enterArena({
    side: d.side, myName: n.myName(), foeName: foe >= 0 ? n.seatName(foe) : 'Bot',
    net: foe >= 0 ? { send: m => n.send({ k: 'd', to: foe, m }) } : null,
    bot: 'normal', goal: d.goal, auto: true,
    onResult: report,
    onScore: (mine, foe) => n.send({ k: 'sc', mine, foe }),
    tap: foe < 0 ? (fromBot, m) => n.send({ k: 'rl', bot: fromBot, m }) : undefined,
    onExit: () => { session = null; foeSeat = -1; report(false); },
  });
}

/** Wiadomość automatu od gracza z miejsca `from` (przekazana przez hosta). */
export function arcadeReceive(from: number, d: ArcMsg): void {
  if (!net) return;
  switch (d.k) {
    case 'd':
      if (from === foeSeat) session?.receive(d.m);
      return;
    case 'stop':
      arcadeStop('Host zaczyna partię – wracasz do stołu.');
      return;
    case 'go':
      startMandatory(d);
      return;
    case 'sw': case 'sp': case 'se':
      if (!inArena()) spectate(d);
      return;
    default:
  }
}

/** Zamyka automat z zewnątrz (start partii, utrata połączenia). */
export function arcadeStop(why = ''): void {
  box().classList.add('hide');
  if (session) { session.close(); session = null; foeSeat = -1; }
  if (why) status(why, '#arcStatus');
}

/** Nowy stan poczekalni: odświeża listę i napis na automacie w barze. */
export function arcadeLobby(info: LobbyInfo): void {
  setArcadeBusy(info.seats.some(s => s?.arena));
  if (!box().classList.contains('hide')) renderPanel();
}
