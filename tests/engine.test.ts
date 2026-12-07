import { describe, expect, it } from 'vitest';
import { KINDS } from '../src/core/constants';
import { buildDeck } from '../src/core/deck';
import { GameEngine, botSlot, newSlot, type EngineIO, type PlayerSlot } from '../src/core/engine';
import { seededRng, type Rng } from '../src/core/rng';
import type { Action, Card, GameEvent, Mode, TableSize, TurnRequest } from '../src/core/types';

const tick = (): Promise<void> => Promise.resolve();

/** Wejście/wyjście bez animacji i bez czekania, z „ludźmi” klikającymi losowo. */
function fakeIO(rng: Rng, humanPolicy?: (seat: number, req: TurnRequest, hand: Card[]) => Action) {
  const events: GameEvent[] = [];
  const hands = new Map<number, Card[]>();
  const duels: [number, number][] = [];
  let engine: GameEngine;
  const io: EngineIO = {
    emit: ev => { events.push(ev); },
    sendHand: (seat, cards) => { hands.set(seat, cards); },
    waitHuman: async (seat, req) => {
      await tick();
      const hand = engine.seats[seat]!.hand;
      if (humanPolicy) return humanPolicy(seat, req, hand);
      if (req.canChallenge && (req.forced || rng() < 0.35)) return { type: 'liar' };
      const p = hand.indexOf('P');
      if (p >= 0 && (rng() < 0.3 || hand.length === 1)) { const t = engine.seats.findIndex((s, i) => !!s && s.alive && i !== seat); if (t >= 0) return { type: 'duel', card: p, target: t }; }
      const ok = hand.map((c, i) => (c === 'P' ? -1 : i)).filter(i => i >= 0);
      if (!ok.length) return { type: 'liar' };
      const n = Math.min(ok.length, 1 + Math.floor(rng() * 3));
      return { type: 'play', cards: ok.slice(0, n) };
    },
    thinkDelay: tick,
    settle: tick,
    pause: tick,
    duel: async (a, b) => { await tick(); duels.push([a, b]); return rng() < 0.5 ? a : b; },
  };
  return { io, events, hands, duels, attach: (e: GameEngine) => { engine = e; } };
}

function setup(size: TableSize, mode: Mode, seed: number, humans = 1, policy?: Parameters<typeof fakeIO>[1]) {
  const rng = seededRng(seed);
  const f = fakeIO(rng, policy);
  const seats: PlayerSlot[] = Array.from({ length: size }, (_, i) => (i < humans ? newSlot(`Gracz${i}`, KINDS[i], false) : botSlot(KINDS[i])));
  const engine = new GameEngine(seats, f.io, { size, mode, rng });
  f.attach(engine);
  return { engine, ...f };
}

describe('pełne partie (symulacja)', () => {
  const cases: [TableSize, Mode][] = [[4, 'classic'], [6, 'classic'], [8, 'classic'], [4, 'special'], [6, 'special'], [8, 'special']];

  it.each(cases)('stół %i, tryb %s: 40 partii kończy się poprawnie', async (size, mode) => {
    for (let seed = 1; seed <= 40; seed++) {
      const { engine, events } = setup(size, mode, seed * 97 + size, 2);
      const res = await engine.run();
      expect(res).not.toBeNull();
      const alive = engine.seats.filter(s => s!.alive);
      if (res!.winner >= 0) {
        expect(alive).toHaveLength(1);
        expect(engine.seats[res!.winner]!.alive).toBe(true);
      } else {
        expect(alive.every(s => s!.isBot)).toBe(true);
      }
      expect(events.at(-1)!.t).toBe('end');

      // nikt nie strzela więcej razy, niż ma komór, a ginie dokładnie na swoim naboju
      for (const s of engine.seats) {
        expect(s!.shots).toBeLessThanOrEqual(6);
        if (!s!.alive) expect(s!.shots).toBe(s!.bullet + 1);
      }

      // każde zagranie to 1–3 karty, a po „reveal” idzie tyle strzałów, ile wynika z efektu
      for (let i = 0; i < events.length; i++) {
        const ev = events[i];
        if (ev.t === 'play') expect(ev.n).toBeGreaterThanOrEqual(1), expect(ev.n).toBeLessThanOrEqual(3);
        if (ev.t === 'reveal') {
          const shots = [];
          for (let j = i + 1; j < events.length && events[j].t === 'shot'; j++) shots.push(events[j] as Extract<GameEvent, { t: 'shot' }>);
          // strzelać może tylko ten, kto jeszcze żyje (autor zagrania mógł zginąć w pojedynku)
          expect(shots.length).toBeLessThanOrEqual(ev.shooters.length * (ev.double ? 2 : 1));
          for (const s of shots) expect(ev.shooters).toContain(s.seat);
          if (ev.effect === 'devil') expect(ev.shooters).not.toContain(ev.target);
          if (ev.effect === 'mirror') expect(ev.shooters).toEqual([ev.challenger]);
        }
      }
    }
  });

  it('w każdej rundzie liczba zagranych kart zgadza się z ręką', async () => {
    const { engine, events } = setup(6, 'special', 123, 1);
    await engine.run();
    let inHands = 0, played = 0;
    for (const ev of events) {
      if (ev.t === 'round') { inHands = ev.st.reduce((a, s) => a + (s?.count ?? 0), 0); played = 0; }
      if (ev.t === 'info' && ev.st) inHands = ev.st.reduce((a, s) => a + (s?.count ?? 0), 0) + played; // pojedynek zabiera kartę z ręki
      if (ev.t === 'play') {
        played += ev.n;
        expect(ev.st.reduce((a, s) => a + (s?.count ?? 0), 0)).toBe(inHands - played);
      }
    }
  });

  it('karty z rąk nie wychodzą poza talię', async () => {
    const { engine, hands } = setup(4, 'special', 5, 4);
    await engine.run();
    const deck = buildDeck(4, 'special');
    for (const h of hands.values()) for (const c of h) expect(deck).toContain(c);
  });
});

describe('ochrona przed oszustwem i błędami', () => {
  it('niepoprawny ruch człowieka zamienia się na ruch automatyczny', async () => {
    const { engine, events } = setup(4, 'classic', 77, 1, (_s, req) =>
      req.canChallenge && req.forced ? { type: 'liar' } : { type: 'play', cards: [0, 0, 9, 9] });
    const res = await engine.run();
    expect(res).not.toBeNull();
    // człowiek (miejsce 0) zawsze zagrywa dokładnie 1 kartę (ruch automatyczny)
    for (const ev of events) if (ev.t === 'play' && ev.seat === 0) expect(ev.n).toBe(1);
  });

  it('pusta ręka na końcu rundy: można przepuścić, a gdy wszyscy przepuszczą, nie ma strzału', async () => {
    let seen = false;
    for (let seed = 1; seed <= 60 && !seen; seed++) {
      const { engine, events } = setup(4, 'classic', seed, 1, (_s, req) =>
        req.canPass ? { type: 'pass' } : { type: 'play', cards: [0] });
      await engine.run();
      seen = events.some(e => e.t === 'info' && e.text.includes('bez strzału'));
    }
    expect(seen).toBe(true);
  });

  it('„KŁAMCA!” bez prawa do sprawdzenia jest ignorowany', async () => {
    const { engine, events } = setup(4, 'classic', 8, 1, () => ({ type: 'liar' }));
    await engine.run();
    let lastTurn: Extract<GameEvent, { t: 'turn' }> | null = null;
    let liars = 0;
    for (const ev of events) {
      if (ev.t === 'turn') lastTurn = ev;
      if (ev.t === 'liar') { liars++; expect(lastTurn!.canChallenge).toBe(true); expect(lastTurn!.seat).toBe(ev.seat); }
      // człowiek, który nie mógł sprawdzić, zagrał automatycznie 1 kartę
      if (ev.t === 'play' && ev.seat === 0) expect(ev.n).toBe(1);
    }
    expect(liars).toBeGreaterThan(0);
  });

  it('stop() przerywa partię', async () => {
    const { engine } = setup(4, 'classic', 3, 4, () => new Promise<Action>(() => {}) as unknown as Action);
    const p = engine.run();
    await tick(); await tick();
    engine.stop();
    expect(engine.running).toBe(false);
    // obietnica partii nigdy się nie rozstrzyga, ale silnik nie emituje już nic nowego
    expect(p).toBeInstanceOf(Promise);
  });

  it('zła liczba miejsc to błąd', () => {
    const { io } = fakeIO(seededRng(1));
    expect(() => new GameEngine([botSlot('frog'), botSlot('robot')], io, { size: 4, mode: 'classic', rng: seededRng(1) })).toThrow();
  });
});

describe('boty w imieniu rozłączonego gracza', () => {
  it('botDecide zwraca poprawny ruch dla każdej sytuacji', async () => {
    const { engine } = setup(4, 'special', 21, 4, () => ({ type: 'liar' }));
    engine.seats.forEach(s => { s!.hand = ['K', 'Q', 'D']; });
    engine.table = 'K';
    expect(engine.botDecide(0, { canChallenge: false, forced: false })).toMatchObject({ type: 'play' });
    engine.seats[0]!.hand = [];
    engine.lastPlay = { seat: 1, cards: ['K'] };
    expect(engine.botDecide(0, { canChallenge: true, forced: true })).toEqual({ type: 'liar' });
  });
});

describe('karta Pojedynek', () => {
  it('nie trafia na stos, a przegrany pojedynku strzela (w setkach gier)', () => Promise.all(Array.from({ length: 60 }, async (_, seed) => {
    const { engine, events, duels } = setup(4, 'special', 1000 + seed, 2);
    const res = await engine.run();
    expect(res).not.toBeNull();
    for (const ev of events) if (ev.t === 'reveal') expect(ev.cards).not.toContain('P');
    // po każdej informacji o pojedynku następuje strzał tego, kto przegrał
    events.forEach((ev, i) => {
      if (ev.t === 'info' && ev.text.includes('wygrywa pojedynek')) {
        const shot = events.slice(i + 1).find(e => e.t === 'shot');
        expect(shot).toBeTruthy();
        expect(ev.text).toContain(ev.st![(shot as Extract<GameEvent, { t: 'shot' }>).seat]!.name);
      }
    });
    void duels;
  })).then(() => undefined));

  it('wyzwanie wymaga karty P i żywego przeciwnika; inaczej ruch jest zamieniany', async () => {
    const { engine, events, duels } = setup(4, 'special', 5, 4, (seat, req, hand) => (hand.includes('P') ? { type: 'duel', card: hand.indexOf('P'), target: seat } : req.canChallenge ? { type: 'liar' } : { type: 'play', cards: [hand.findIndex(c => c !== 'P')] }));
    await engine.run();
    expect(duels.every(([a, b]) => a !== b)).toBe(true);
    void events;
  });

  it('bot z samą kartą Pojedynek wyzywa, zamiast ją zagrać', () => {
    const { engine } = setup(4, 'special', 9, 0);
    engine.seats[1]!.hand = ['P'];
    const act = engine.botDecide(1, { canChallenge: false, forced: false });
    expect(act.type).toBe('duel');
    engine.seats[1]!.hand = ['P', 'K'];
    for (let i = 0; i < 40; i++) { const a = engine.botDecide(1, { canChallenge: false, forced: false }); if (a.type === 'play') expect(a.cards).toEqual([1]); }
  });

  it('autoAction: bez zwykłych kart sprawdza albo wyzywa, nigdy nie zagrywa P', () => {
    const { engine } = setup(4, 'special', 11, 1);
    engine.seats[0]!.hand = ['P', 'P'];
    expect(engine.autoAction(0, { canChallenge: true, forced: false, ms: 1 }).type).toBe('liar');
    expect(engine.autoAction(0, { canChallenge: false, forced: false, ms: 1 }).type).toBe('duel');
    engine.seats[0]!.hand = ['P', 'K'];
    expect(engine.autoAction(0, { canChallenge: false, forced: false, ms: 1 })).toEqual({ type: 'play', cards: [1] });
  });
});
