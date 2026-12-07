// Widownia pojedynku z karty ⚔️: podgląd areny z góry (2D) dla graczy siedzących przy stole.
// Host przekazuje widzom stany zawodników, strzały i fazy meczu; tu tylko je rysujemy.

import { $ } from '../ui/dom';
import type { ArcMsg } from '../net/protocol';
import { sanitizeDuelMsg } from './duel';
import { watchFeed, watchSetPov, watchStart, watchStop } from './view';
import { MAP, BOUNDS, type Mat } from './map';
import { MAX_HP } from './weapons';

const SC = 8;
const W = (BOUNDS.x * 2 + 2) * SC, H = (BOUNDS.z * 2 + 2) * SC;
const COL: Record<Mat, string> = { wall: '#8a6a45', stone: '#7b7b72', crate: '#a8793a', barrel: '#6a4a2a', roof: '#5b3a2a', door: '#3a2a1a' };
const FIGHT = ['#ffc95e', '#6ec6ff'];

interface Fighter { x: number; z: number; yaw: number; hp: number; alive: boolean; round: number }
interface Shot { a: [number, number]; b: [number, number]; t: number }

let on = false;
let seats: [number, number] = [-1, -2];
let f: [Fighter, Fighter] = [blank(), blank()];
let score: [number, number] = [0, 0];
let shots: Shot[] = [];
let raf = 0;
let hideTimer = 0;

function blank(): Fighter { return { x: 0, z: 0, yaw: 0, hp: MAX_HP, alive: true, round: -1 }; }
const cv = () => $<HTMLCanvasElement>('#specCv');
const X = (x: number) => (x + BOUNDS.x + 1) * SC;
const Y = (z: number) => (z + BOUNDS.z + 1) * SC;

export function spectate(d: Extract<ArcMsg, { k: 'sw' | 'sp' | 'se' }>): void {
  if (d.k === 'sw') {
    seats = [d.a, d.b]; f = [blank(), blank()]; score = [0, 0]; shots = [];
    $('#specA').textContent = d.an; $('#specB').textContent = d.bn;
    $('#specBA').textContent = `👁 ${d.an}`; $('#specBB').textContent = `👁 ${d.bn}`;
    watchStart(); pov(-1);
    $('#specGoal').textContent = `Pojedynek do ${d.goal} wygranych rund`;
    show(true); paintScore();
    return;
  }
  if (d.k === 'se') { clearTimeout(hideTimer); hideTimer = window.setTimeout(() => show(false), 4000); return; }
  if (!on) return;
  const m = sanitizeDuelMsg(d.m);
  if (!m) return;
  const i: 0 | 1 | -1 = d.s === seats[0] ? 0 : d.s === seats[1] ? 1 : -1;
  if (i === -1) return;
  watchFeed(i, m);
  switch (m.k) {
    case 'st': Object.assign(f[i], { x: m.p[0], z: m.p[2], yaw: m.a[0], hp: m.hp, alive: m.hp > 0, round: m.r }); break;
    case 'fire': shots.push({ a: [m.o[0], m.o[2]], b: [m.e[0], m.e[2]], t: performance.now() }); break;
    case 'dead': f[i].alive = false; f[i].hp = 0; break;
    case 'ph':
      // strona 0 to zawodnik, który wyzwał (seats[0]); wynik przychodzi od prowadzącego
      if (i === 0) { score = [m.score[0], m.score[1]]; paintScore(); }
      break;
    default:
  }
}

function paintScore(): void { $('#specScore').textContent = `${score[0]} : ${score[1]}`; }

function show(v: boolean): void {
  on = v;
  clearTimeout(hideTimer);
  $('#spec').classList.toggle('hide', !v);
  if (!v) watchStop();
  cancelAnimationFrame(raf);
  if (v) { const c = cv(); c.width = W; c.height = H; loop(); }
}

function loop(): void {
  if (!on) return;
  draw();
  raf = requestAnimationFrame(loop);
}

function draw(): void {
  const g = cv().getContext('2d');
  if (!g) return;
  g.fillStyle = '#d9bf8a'; g.fillRect(0, 0, W, H);
  for (const b of MAP) {
    g.fillStyle = COL[b.m] ?? '#888';
    g.fillRect(X(b.x0), Y(b.z0), (b.x1 - b.x0) * SC, (b.z1 - b.z0) * SC);
  }
  const now = performance.now();
  shots = shots.filter(s => now - s.t < 160);
  g.lineWidth = 2;
  for (const s of shots) {
    g.strokeStyle = `rgba(255,240,150,${1 - (now - s.t) / 160})`;
    g.beginPath(); g.moveTo(X(s.a[0]), Y(s.a[1])); g.lineTo(X(s.b[0]), Y(s.b[1])); g.stroke();
  }
  f.forEach((p, i) => {
    const x = X(p.x), y = Y(p.z);
    g.globalAlpha = p.alive ? 1 : 0.35;
    g.fillStyle = FIGHT[i]; g.strokeStyle = '#1a0d06'; g.lineWidth = 2;
    g.beginPath(); g.arc(x, y, 6, 0, 7); g.fill(); g.stroke();
    // kierunek patrzenia: yaw 0 patrzy w −z, −π/2 w +x
    g.beginPath(); g.moveTo(x, y); g.lineTo(x - Math.sin(p.yaw) * 14, y - Math.cos(p.yaw) * 14); g.stroke();
    g.fillStyle = '#300'; g.fillRect(x - 10, y - 14, 20, 3);
    g.fillStyle = '#5ddf6a'; g.fillRect(x - 10, y - 14, 20 * Math.max(0, p.hp) / MAX_HP, 3);
    g.globalAlpha = 1;
  });
}

function pov(p: -1 | 0 | 1): void {
  watchSetPov(p);
  $('#specBA').classList.toggle('on', p === 0);
  $('#specBB').classList.toggle('on', p === 1);
  $('#specBM').classList.toggle('on', p === -1);
}
$('#specBA').addEventListener('click', () => pov(0));
$('#specBB').addEventListener('click', () => pov(1));
$('#specBM').addEventListener('click', () => pov(-1));
