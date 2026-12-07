// Host: prowadzi silnik gry, zarządza poczekalnią i połączeniami graczy.
// Ta sama klasa obsługuje grę z botami (bez sieci).

import { Peer, type DataConnection } from 'peerjs';
import { GameEngine, botSlot, newSlot, type EngineIO, type PlayerSlot } from '../core/engine';
import { freeKind, isKind, takenKinds } from '../core/kinds';
import { sanitizeGaze, type Gaze } from '../core/gaze';
import { isVideoId, sanitizeVolume } from '../core/youtube';
import { setTvVideo, setTvVolume, tvVolume } from '../view/tv';
import { shuffle } from '../core/rng';
import { isValidPlay } from '../core/rules';
import { people } from '../core/text';
import type { Action, Card, GameEvent, Kind, Mode, TableSize, TurnRequest } from '../core/types';
import { sanitizeDuelMsg } from '../arena/duel';
import { sleep } from '../ui/dom';
import { drained, handleEvent, setGaze, type PlayerAction } from '../view/game-view';
import { cleanName, genCode, isMsg, newToken, peerOptions, roomPeerId, sanitizeArc, type ArcMsg, type ClientMsg, type HostMsg, type LobbyInfo } from './protocol';

export interface HostSlot extends PlayerSlot {
  /** gracz siedzący przy tym komputerze (host) */
  local?: boolean;
  conn?: DataConnection | null;
  /** pozwala wrócić na to samo miejsce po odświeżeniu strony */
  token?: string | null;
  /** gra na automacie: miejsce przeciwnika, −1 = bot, null/brak = nie gra */
  arena?: number | null;
}

export interface HostHooks {
  /** pokój założony, można zapraszać */
  opened(code: string): void;
  lobby(info: LobbyInfo): void;
  status(text: string): void;
  /** automat 1v1: wiadomość do gracza siedzącego przy tym komputerze */
  arc?(from: number, d: ArcMsg): void;
}

interface Pending { seat: number; req: TurnRequest; deadline: number; timer: number; res: (a: Action) => void }
interface ConnMeta { seat: number | null; lastSeen: number }

const PING_MS = 2500, DEAD_MS = 10000;

/** Pojedynek z karty ⚔️ to mecz do 2 wygranych rund (best of 3). */
const DUEL_GOAL = 2;

export class HostSession implements EngineIO {
  slots: (HostSlot | null)[] = [];
  engine: GameEngine<HostSlot> | null = null;
  code = '';
  /** trzymane, żeby połączenie nie zostało zebrane przez GC */
  peer: Peer | null = null;
  private pending: Pending | null = null;
  private meta = new WeakMap<DataConnection, ConnMeta>();
  private hbLast = Date.now();
  /** losowanie miejsc przed każdą partią */
  shuffleSeats = true;
  private arcWarnAt = 0;
  /** co leci w telewizorze (wspólne dla całego pokoju) */
  private tv: { id: string; startedAt: number } | null = null;

  constructor(public size: TableSize, public mode: Mode, readonly online: boolean, private readonly hooks: HostHooks) {}

  get running(): boolean { return !!this.engine?.running; }

  // ================= start =================

  /** Gra z botami: od razu startuje partię (miejsca zawsze losowe). */
  static solo(name: string, kind: Kind, size: TableSize, mode: Mode, hooks: HostHooks): HostSession {
    const h = new HostSession(size, mode, false, hooks);
    h.slots = Array.from({ length: size }, (_, i) => (i === 0 ? { ...newSlot(name, kind, false), local: true } : null));
    h.fillWithBots();
    h.randomizeSeats();
    void h.play();
    return h;
  }

  /** Miejsce gracza siedzącego przy tym komputerze. */
  get localSeat(): number { return this.slots.findIndex(s => s?.local); }

  /** Wolne miejsca zajmują boty z postaciami, których nikt nie wybrał. */
  private fillWithBots(): void {
    for (let i = 0; i < this.slots.length; i++) {
      if (this.slots[i]) continue;
      const taken = new Set(this.slots.flatMap(s => (s ? [s.kind] : [])));
      this.slots[i] = botSlot(freeKind(undefined, taken));
    }
  }

  /** Tasuje miejsca i mówi każdemu człowiekowi, gdzie teraz siedzi. */
  private randomizeSeats(): void {
    this.slots = shuffle(this.slots.slice(), Math.random);
    this.announceSeats();
  }

  private announceSeats(): void {
    this.slots.forEach((s, i) => {
      if (!s || s.isBot) return;
      if (s.local) handleEvent({ t: 'seat', seat: i });
      else if (s.conn) {
        const m = this.meta.get(s.conn); if (m) m.seat = i;
        this.send(s.conn, { t: 'seat', seat: i });
      }
    });
  }

  /** Zakłada pokój online. */
  open(name: string, kind: Kind): void {
    this.code = genCode();
    const peer = new Peer(roomPeerId(this.code), peerOptions());
    this.peer = peer;
    peer.on('open', () => {
      this.slots = Array.from({ length: this.size }, (_, i) => (i === 0 ? { ...newSlot(name, kind, false), local: true } : null));
      this.hooks.opened(this.code);
      this.broadcastLobby();
    });
    peer.on('connection', conn => {
      this.meta.set(conn, { seat: null, lastSeen: Date.now() });
      conn.on('data', d => this.onData(conn, d));
      conn.on('close', () => this.onClose(conn));
      conn.on('error', () => this.onClose(conn));
    });
    peer.on('disconnected', () => {
      setTimeout(() => { if (!peer.destroyed && peer.disconnected) { try { peer.reconnect(); } catch { /* spróbujemy później */ } } }, 3000);
    });
    peer.on('error', (e: { type: string }) => {
      if (e.type === 'unavailable-id') { peer.destroy(); this.open(name, kind); return; }
      if (['network', 'server-error', 'socket-error'].includes(e.type) && !this.slots[0]) {
        this.hooks.status(`Nie mogę połączyć się z serwerem pokoi (${e.type}). Sprawdź internet i spróbuj ponownie.`);
        try { peer.destroy(); } catch { /* już zamknięty */ }
      } else console.warn('peer error', e.type, e);
    });
    setInterval(() => this.heartbeat(), PING_MS);
  }

  /** Start partii z poczekalni. Zwraca komunikat błędu albo null.
   *  Gdy ktoś gra na automacie, pierwsze kliknięcie tylko ostrzega, drugie (w ciągu 8 s) wyciąga go z automatu. */
  startGame(fillBots: boolean): string | null {
    const players = this.slots.filter(s => s && !s.isBot && s.arena != null).map(s => s!.name);
    if (players.length) {
      if (Date.now() - this.arcWarnAt > 8000) {
        this.arcWarnAt = Date.now();
        return `Na automacie gra: ${players.join(', ')}. Kliknij Start jeszcze raz, żeby zacząć mimo to.`;
      }
      this.stopArcade();
    }
    // boty z poprzedniej partii i rozłączeni gracze nie przechodzą do następnej
    this.slots = this.slots.map(s => (s && s.isBot && (s.fill || !s.conn) ? null : s));
    if (fillBots) this.fillWithBots();
    if (this.slots.filter(Boolean).length < 2) return 'Potrzeba co najmniej 2 graczy. Zaproś kogoś albo włącz boty.';
    if (this.shuffleSeats) this.randomizeSeats();
    void this.play();
    return null;
  }

  private async play(): Promise<void> {
    this.engine?.stop();
    this.engine = new GameEngine(this.slots, this, { size: this.size, mode: this.mode, rng: Math.random });
    const res = await this.engine.run();
    if (res && this.online) this.broadcastLobby();
  }

  // ================= EngineIO =================

  emit(ev: GameEvent): void {
    handleEvent(ev);
    for (const s of this.slots) if (s?.conn) this.send(s.conn, ev);
  }

  sendHand(seat: number, cards: Card[], deal: boolean): void {
    const s = this.slots[seat];
    if (!s || s.isBot) return;
    const ev = { t: 'hand' as const, cards, deal };
    if (s.local) handleEvent(ev); else if (s.conn) this.send(s.conn, ev);
  }

  waitHuman(seat: number, req: TurnRequest): Promise<Action> {
    return new Promise(res => {
      const timer = window.setTimeout(() => this.resolvePending(this.engine!.autoAction(seat, req)), req.ms + 1500);
      this.pending = { seat, req, deadline: Date.now() + req.ms, timer, res };
    });
  }

  thinkDelay(): Promise<void> { return sleep(900 + Math.random() * 1300); }
  settle(): Promise<void> { return drained(); }
  pause(ms: number): Promise<void> { return sleep(ms); }

  private resolvePending(a: Action): void {
    const p = this.pending;
    if (!p) return;
    clearTimeout(p.timer); this.pending = null; p.res(a);
  }

  /** Ruch gracza (lokalnego albo z sieci). Niepoprawne ruchy są ignorowane. */
  act(seat: number, a: PlayerAction): void {
    const p = this.pending;
    if (!p || p.seat !== seat || !a) return;
    if (a.t === 'liar' && p.req.canChallenge) this.resolvePending({ type: 'liar' });
    else if (a.t === 'pass' && p.req.canPass) this.resolvePending({ type: 'pass' });
    else if (a.t === 'play' && !p.req.forced && isValidPlay(a.idx, this.slots[seat]?.hand.length ?? 0)) this.resolvePending({ type: 'play', cards: a.idx });
    else if (a.t === 'duel' && !p.req.forced) this.resolvePending({ type: 'duel', card: a.idx, target: a.target });
  }

  // ================= sieć =================

  private send(conn: DataConnection, msg: HostMsg): void {
    try { if (conn.open) void conn.send(msg); } catch (e) { console.warn(e); }
  }

  private onData(conn: DataConnection, d: unknown): void {
    const m = this.meta.get(conn);
    if (!m || !isMsg(d)) return;
    m.lastSeen = Date.now();
    const msg = d as ClientMsg;
    if (msg.t === 'pong') return;
    if (msg.t === 'act') { if (m.seat != null) this.act(m.seat, msg.a); return; }
    if (msg.t === 'pick') { if (m.seat != null) this.pick(m.seat, msg.kind); return; }
    if (msg.t === 'look') { if (m.seat != null) this.relayGaze(m.seat, msg.g); return; }
    if (msg.t === 'tv') { if (m.seat != null) this.setTv(msg.id, msg.start); return; }
    if (msg.t === 'tvvol') { if (m.seat != null) this.setTvVolume(msg.v); return; }
    if (msg.t === 'arc') { if (m.seat != null) this.arcFrom(m.seat, msg.d); return; }
    if (msg.t === 'hello' && m.seat == null) this.onHello(conn, m, msg);
  }

  private onHello(conn: DataConnection, m: ConnMeta, msg: Extract<ClientMsg, { t: 'hello' }>): void {
    // powrót po odświeżeniu strony: ten sam token = to samo miejsce
    const token = typeof msg.token === 'string' ? msg.token : '';
    const back = token ? this.slots.findIndex(q => q && !q.local && q.token === token) : -1;
    if (back >= 0) {
      const q = this.slots[back]!;
      const old = q.conn;
      if (old && old !== conn) { const om = this.meta.get(old); if (om) om.seat = null; try { old.close(); } catch { /* już zamknięte */ } }
      Object.assign(q, { conn, local: false, isBot: false, fill: false });
      m.seat = back;
      this.send(conn, { t: 'welcome', seat: back, code: this.code, token });
      this.sendTvTo(conn);
      if (this.running) this.resync(back, conn);
      else this.broadcastLobby();
      return;
    }
    const free = this.slots.findIndex(s => !s || (s.isBot && s.fill));
    if (this.running || free < 0) {
      this.send(conn, { t: 'reject', reason: this.running ? 'Gra już trwa. Poczekaj na koniec partii.' : `Stół jest pełny (${people(this.size)}).` });
      setTimeout(() => conn.close(), 400);
      return;
    }
    const newTok = newToken();
    const kind = freeKind(isKind(msg.kind) ? msg.kind : undefined, takenKinds(this.slots, free));
    this.slots[free] = { ...newSlot(cleanName(msg.name), kind, false), conn, token: newTok };
    m.seat = free;
    this.send(conn, { t: 'welcome', seat: free, code: this.code, token: newTok });
    this.sendTvTo(conn);
    this.broadcastLobby();
  }

  /** Gracz wrócił w trakcie partii: wysyła mu stan stołu, rękę i ewentualnie jego turę. */
  private resync(seat: number, conn: DataConnection): void {
    const e = this.engine!;
    const lp = e.lastPlay;
    this.send(conn, { t: 'sync', mode: this.mode, st: e.publicState(), table: e.table, round: e.round, pileN: e.pileN, lastN: lp ? lp.cards.length : 0, active: e.active });
    this.sendHand(seat, this.slots[seat]!.hand.slice(), false);
    const p = this.pending;
    if (p && p.seat === seat) {
      this.send(conn, { t: 'turn', seat, ...p.req, ms: Math.max(1000, p.deadline - Date.now()), lastSeat: lp ? lp.seat : -1, lastN: lp ? lp.cards.length : 0 });
    }
    this.emit({ t: 'info', text: `${this.slots[seat]!.name} wraca do gry.`, st: e.publicState() });
  }

  private onClose(conn: DataConnection): void {
    const m = this.meta.get(conn);
    if (!m || m.seat == null) return;
    const i = m.seat; m.seat = null;
    const s = this.slots[i];
    if (!s || s.conn !== conn) return;
    // rozłączony w trakcie pojedynku: przeciwnik wygrywa walkowerem
    if (s.arena != null && s.arena >= 0) this.arcFrom(i, { k: 'd', to: s.arena, m: { k: 'bye' } });
    s.arena = null;
    if (this.running) this.seatToBot(i, 'rozłączył się');
    else { this.slots[i] = null; this.broadcastLobby(); }
  }

  /** W trakcie partii miejsce rozłączonego (lub wyrzuconego) gracza przejmuje bot. */
  private seatToBot(i: number, why: string): void {
    const s = this.slots[i];
    if (!s || s.isBot) return;
    // wyszedł w trakcie pojedynku z karty: przeciwnik wygrywa
    const d = this.duelState;
    if (d && (i === d.a || i === d.b)) d.done(i === d.a ? d.b : d.a);
    Object.assign(s, { isBot: true, conn: null, local: false });
    if (!this.running) return;
    this.emit({ t: 'info', text: `${s.name} ${why}. Miejsce przejmuje bot.`, st: this.engine!.publicState() });
    const p = this.pending;
    if (p && p.seat === i) this.resolvePending(this.engine!.botDecide(i, p.req));
  }

  /** Odświeżenie strony nie zawsze zamyka połączenie: kto milczy ponad 10 s, ten wypada. */
  private heartbeat(): void {
    const now = Date.now(), gap = now - this.hbLast;
    this.hbLast = now;
    for (const s of this.slots) {
      const c = s?.conn;
      if (!c) continue;
      const m = this.meta.get(c);
      if (!m) continue;
      if (gap > 6000) m.lastSeen = now; // przeglądarka hosta spała – nie karzemy gości
      this.send(c, { t: 'ping' });
      if (now - m.lastSeen > DEAD_MS) { try { c.close(); } catch { /* już zamknięte */ } this.onClose(c); }
    }
  }

  // ================= automat 1v1 =================

  /** Wiadomość automatu od gracza z miejsca `from` (także od hosta). */
  arcFrom(from: number, raw: unknown): void {
    const d = sanitizeArc(raw);
    const me = this.slots[from];
    if (!d || !me || me.isBot) return;
    if (d.k === 'in') {
      me.arena = d.vs;
      this.broadcastLobby();
      return;
    }
    if (d.k === 'stop' || d.k === 'go' || d.k === 'sw' || d.k === 'se' || d.k === 'sp') return; // to wysyła tylko host
    if (d.k === 'rl') {
      const ds = this.duelState;
      if (ds && (from === ds.a || from === ds.b)) this.spectate(d.bot ? (from === ds.a ? ds.b : ds.a) : from, d.m);
      return;
    }
    if (d.k === 'res') { this.duelResult(from, d.won); return; }
    if (d.k === 'sc') { this.duelScore(from, d.mine, d.foe); return; }
    const to = this.slots[d.to];
    if (!to || to.isBot || d.to === from) return;
    const ds = this.duelState;
    if (ds && ((from === ds.a && d.to === ds.b) || (from === ds.b && d.to === ds.a))) this.spectate(from, d.m);
    this.arcDeliver(d.to, from, d);
  }

  // ----- pojedynek z karty (obowiązkowy) -----
  private duelState: { a: number; b: number; done: (winner: number) => void; score?: string } | null = null;

  /** Silnik: pojedynek `a` (wyzywający) kontra `b`. Człowiek z botem gra z botem, bot z botem – losowanie. */
  duel(a: number, b: number): Promise<number> {
    return new Promise(res => {
      const sa = this.slots[a], sb = this.slots[b];
      if (!sa || !sb) { res(Math.random() < 0.5 ? a : b); return; }
      let over = false;
      const finish = (winner: number) => {
        if (over) return;
        over = true; clearTimeout(timer);
        this.toSpectators({ k: 'se' });
        this.duelState = null;
        // dajemy przegranemu i wygranemu czas na powrót ze strzelnicy do stołu
        setTimeout(() => res(winner), sa.isBot && sb.isBot ? 800 : 4200);
      };
      const timer = window.setTimeout(() => finish(Math.random() < 0.5 ? a : b), 240000);
      this.duelState = { a, b, done: finish };
      if (sa.isBot && sb.isBot) { this.duelState = null; setTimeout(() => finish(Math.random() < 0.5 ? a : b), 1500); return; }
      this.toSpectators({ k: 'sw', a, b, an: sa.name, bn: sb.name, goal: DUEL_GOAL });
      const go = (me: number, foe: number, side: 0 | 1, foeIsBot: boolean) =>
        this.arcDeliver(me, foe, { k: 'go', foe: foeIsBot ? -1 : foe, side, goal: DUEL_GOAL });
      if (!sa.isBot) go(a, b, 0, sb.isBot);
      if (!sb.isBot) go(b, a, sa.isBot ? 0 : 1, sa.isBot);
    });
  }

  /** Podgląd dla reszty stołu: wynik pojedynku (bo3) jako komunikat. Obaj gracze raportują, host pokazuje każdą zmianę raz. */
  /** Widzowie (wszyscy poza zawodnikami) dostają to, co potrzebne do podglądu walki z góry. */
  private spectate(s: number, raw: unknown): void {
    const d = this.duelState;
    const m = sanitizeDuelMsg(raw);
    if (!d || !m || !(m.k === 'st' || m.k === 'fire' || m.k === 'ph' || m.k === 'dead')) return;
    this.toSpectators({ k: 'sp', s, m });
  }

  private toSpectators(msg: ArcMsg): void {
    const d = this.duelState;
    this.slots.forEach((q, i) => {
      if (q && !q.isBot && (!d || (i !== d.a && i !== d.b))) this.arcDeliver(i, this.localSeat, msg);
    });
  }

  private duelScore(from: number, mine: number, foe: number): void {
    const d = this.duelState;
    if (!d || (from !== d.a && from !== d.b) || !this.running) return;
    const [sa, sb] = from === d.a ? [mine, foe] : [foe, mine];
    const key = `${sa}:${sb}`;
    if (d.score === key || (sa === 0 && sb === 0)) return;
    d.score = key;
    const A = this.slots[d.a], B = this.slots[d.b];
    if (!A || !B) return;
    this.emit({ t: 'info', text: `⚔️ Pojedynek (do ${DUEL_GOAL}): ${A.name} ${sa} : ${sb} ${B.name}`, st: this.engine!.publicState() });
  }

  private duelResult(from: number, won: boolean): void {
    const d = this.duelState;
    if (!d || (from !== d.a && from !== d.b)) return;
    const other = from === d.a ? d.b : d.a;
    d.done(won ? from : other);
  }

  /** Lokalny host coś wysyła z automatu. */
  arc(d: ArcMsg): void { this.arcFrom(this.localSeat, d); }

  private arcDeliver(to: number, from: number, d: ArcMsg): void {
    const s = this.slots[to];
    if (!s) return;
    if (s.local) this.hooks.arc?.(from, d);
    else if (s.conn) this.send(s.conn, { t: 'arc', from, d });
  }

  /** Wszyscy wracają z automatu (zaczyna się partia). */
  private stopArcade(): void {
    this.slots.forEach((s, i) => {
      if (!s || s.isBot) return;
      if (s.arena != null) this.arcDeliver(i, this.localSeat, { k: 'stop' });
      s.arena = null;
    });
  }

  // ================= poczekalnia =================

  kick(i: number): void {
    const q = this.slots[i];
    if (!q || q.local) return;
    const c = q.conn;
    if (c) {
      this.send(c, { t: 'kicked' });
      const m = this.meta.get(c); if (m) m.seat = null;
      setTimeout(() => { try { c.close(); } catch { /* już zamknięte */ } }, 400);
    }
    if (this.running) { q.token = null; this.seatToBot(i, 'został wyrzucony'); }
    else { this.slots[i] = null; this.broadcastLobby(); }
  }

  /** Zmiana rozmiaru stołu w poczekalni. Zwraca komunikat błędu albo null. */
  setSize(n: TableSize): string | null {
    if (this.running || n === this.size) return null;
    const humans = this.slots.map((s, i) => (s && !(s.isBot && s.fill) ? i : -1)).filter(i => i >= 0);
    if (humans.length > n) return `Przy stole jest ${people(humans.length)}. Najpierw kogoś wyrzuć.`;
    const seats: (HostSlot | null)[] = Array.from({ length: n }, () => null);
    if (n < this.size) {
      // przesadź ludzi na początek stołu i powiadom ich o nowym miejscu
      humans.forEach((oldI, k) => { seats[k] = this.slots[oldI]; });
    } else humans.forEach(i => { seats[i] = this.slots[i]; });
    this.slots = seats;
    this.size = n;
    this.announceSeats();
    this.broadcastLobby();
    return null;
  }

  /** Spojrzenie gracza: pokazuje je u siebie i przekazuje pozostałym (poza nadawcą). */
  relayGaze(seat: number, g: unknown): void {
    const gaze = sanitizeGaze(g, this.size);
    if (!gaze || !this.running) return;
    if (seat !== this.localSeat) setGaze(seat, gaze);
    for (let i = 0; i < this.slots.length; i++) {
      const c = this.slots[i]?.conn;
      if (c && i !== seat) this.send(c, { t: 'look', seat, g: gaze });
    }
  }

  /** Telewizor: ktokolwiek przy stole może puścić filmik albo go wyłączyć; widzą go wszyscy. */
  setTv(id: unknown, start: unknown): void {
    const startSec = typeof start === 'number' && Number.isFinite(start) ? Math.max(0, Math.min(start, 86400)) : 0;
    if (id !== null && !isVideoId(id)) return;
    this.tv = id ? { id, startedAt: Date.now() - startSec * 1000 } : null;
    setTvVideo(id, startSec);
    for (const s of this.slots) if (s?.conn) this.send(s.conn, { t: 'tv', id, at: startSec });
  }

  /** Głośność telewizora: jeden pilot dla całego stołu. */
  setTvVolume(v: unknown): void {
    const vol = sanitizeVolume(v);
    if (!vol) return;
    setTvVolume(vol);
    for (const s of this.slots) if (s?.conn) this.send(s.conn, { t: 'tvvol', v: vol });
  }

  /** Nowy gracz dostaje film, który akurat leci (od bieżącego momentu), i aktualną głośność. */
  private sendTvTo(conn: DataConnection): void {
    this.send(conn, { t: 'tvvol', v: tvVolume() });
    if (this.tv) this.send(conn, { t: 'tv', id: this.tv.id, at: (Date.now() - this.tv.startedAt) / 1000 });
  }

  /** Spojrzenie hosta. */
  look(g: Gaze): void { this.relayGaze(this.localSeat, g); }

  /** Zmiana postaci w poczekalni. Zajęta przez kogoś innego – ignorowana. */
  pick(seat: number, kind: unknown): void {
    const s = this.slots[seat];
    if (this.running || !s || s.isBot || !isKind(kind)) return;
    if (takenKinds(this.slots, seat).has(kind)) return;
    s.kind = kind;
    this.broadcastLobby();
  }

  setShuffle(on: boolean): void { this.shuffleSeats = on; this.broadcastLobby(); }

  setMode(m: Mode): void {
    if (this.running) return;
    this.mode = m;
    this.broadcastLobby();
  }

  lobbyInfo(): LobbyInfo {
    return {
      t: 'lobby', code: this.code, n: this.size, mode: this.mode, running: this.running,
      seats: this.slots.map(s => (s && !(s.isBot && s.fill) ? { name: s.name, isBot: s.isBot, kind: s.kind, host: !!s.local, ...(s.arena != null ? { arena: true } : {}) } : null)),
      shuffle: this.shuffleSeats,
    };
  }

  broadcastLobby(): void {
    const info = this.lobbyInfo();
    this.hooks.lobby(info);
    for (const s of this.slots) if (s?.conn) this.send(s.conn, info);
  }
}
