import { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { fetchGameRanking, getAccessToken, submitGameScore, type GameRankingEntry } from '../api';

interface GameModalProps {
  maintenance: boolean;
  onClose: () => void;
}

type Phase = 'idle' | 'playing' | 'over';

export function GameModal({ maintenance, onClose }: GameModalProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const scoreRef = useRef<HTMLSpanElement | null>(null);
  const msgRef = useRef<HTMLParagraphElement | null>(null);
  const actionsRef = useRef<{
    start: () => void;
    jump: () => void;
    duck: (v: boolean) => void;
    setMaintenance: (v: boolean) => void;
  } | null>(null);
  const maintenanceRef = useRef(maintenance);
  maintenanceRef.current = maintenance;
  const [phase, setPhase] = useState<Phase>('idle');
  const [ranking, setRanking] = useState<GameRankingEntry[]>([]);
  const [myLine, setMyLine] = useState('');
  const [savedNote, setSavedNote] = useState('');

  useEffect(() => {
    fetchGameRanking()
      .then((data) => setRanking(data.ranking))
      .catch(() => {});
  }, []);

  useEffect(() => {
    actionsRef.current?.setMaintenance(maintenance);
  }, [maintenance]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const x = ctx;

    const GROUND = 252;
    let best = 0;
    let y = GROUND;
    let vy = 0;
    let obs: Array<{ x: number; icon: string; icon2: string; c1: string; c2: string; kind: string }> = [];
    let holes: Array<{ x: number; w: number }> = [];
    let coins: Array<{ x: number; y: number }> = [];
    let particles: Array<{ x: number; y: number; vx: number; vy: number; r: number; life: number; color: string }> = [];
    let points = 0;
    let running = false;
    let started = false;
    let frame = 0;
    let speed = 4.4;
    let ducking = false;
    let nextObs = 100;
    let nextCoin = 170;
    let level = 1;
    let monsterX = -70;
    let invuln = 0;
    let lastTime = 0;
    let acc = 0;
    let danger = 0;
    let falling = false;
    let fallVy = 0;
    let levelMsg = 0;
    let jumps = 0;
    let duckAmt = 0;
    let groundColor = '#150b38';
    let pausedByMaintenance = false;
    let wasRunningBeforePause = false;
    let raf = 0;
    let disposed = false;

    const stars = Array.from({ length: 80 }, () => ({
      x: Math.random() * 680,
      y: Math.random() * 180,
      r: Math.random() * 1.8 + 0.4,
      p: Math.random() * 7,
    }));
    const icons: Array<[string, string, string]> = [
      ['😂', '#ff7a18', '#ff3b30'],
      ['🔥', '#ff9500', '#ff3b30'],
      ['❤️', '#ff2d55', '#af52de'],
      ['🎵', '#5e5ce6', '#64d2ff'],
      ['👀', '#30d158', '#0a84ff'],
    ];

    const setMsg = (text: string) => {
      if (msgRef.current) msgRef.current.textContent = text;
    };
    const rr = (a: number, b: number, w: number, h: number, r: number) => {
      x.beginPath();
      x.moveTo(a + r, b);
      x.arcTo(a + w, b, a + w, b + h, r);
      x.arcTo(a + w, b + h, a, b + h, r);
      x.arcTo(a, b + h, a, b, r);
      x.arcTo(a, b, a + w, b, r);
      x.closePath();
    };

    function robot(px: number, py: number) {
      const duck = duckAmt;
      x.save();
      x.translate(px, py);
      if (!falling) {
        x.fillStyle = 'rgba(0,0,0,0.35)';
        x.beginPath();
        x.ellipse(0, 48, 30 + duck * 8, 7, 0, 0, 7);
        x.fill();
      }
      const bob = y >= GROUND && duck < 0.1 && !falling && running ? Math.abs(Math.sin(frame / 4)) * 4 : 0;
      x.translate(0, -bob + duck * 16);
      if (falling) x.rotate(Math.min(0.9, fallVy / 28));
      x.strokeStyle = '#f5f7ff';
      x.lineCap = 'round';
      if (duck > 0.05 && y >= GROUND && !falling) {
        const run = Math.sin(frame / 2.6) * 10;
        x.lineWidth = 9;
        x.beginPath();
        x.moveTo(-8, 18); x.lineTo(-20, 30); x.lineTo(-16 + run, 44 - duck * 16);
        x.moveTo(10, 18); x.lineTo(22, 30); x.lineTo(16 - run, 44 - duck * 16);
        x.stroke();
        x.fillStyle = '#ff3b30';
        rr(-24 + run, 41 - duck * 16, 17, 8, 4); x.fill();
        rr(8 - run, 41 - duck * 16, 17, 8, 4); x.fill();
      } else {
        x.lineWidth = 9;
        const leg = falling ? 16 : y >= GROUND && running ? Math.sin(frame / 3.2) * 14 : 8;
        x.beginPath();
        x.moveTo(-10, 24); x.lineTo(-10 + leg, 43);
        x.moveTo(10, 24); x.lineTo(10 - leg, 43);
        x.stroke();
        x.fillStyle = '#ff3b30';
        rr(-18 + leg, 40, 17, 8, 4); x.fill();
        rr(2 - leg, 40, 17, 8, 4); x.fill();
      }
      x.save();
      x.translate(duck * 7, duck * 4);
      x.rotate(duck * 0.22);
      const body = x.createLinearGradient(-20, -10, 20, 28);
      body.addColorStop(0, '#ffffff');
      body.addColorStop(1, '#cdd6ff');
      x.fillStyle = body; rr(-20, -10, 40, 36, 13); x.fill();
      x.fillStyle = '#14102e'; rr(-13, -3, 26, 19, 8); x.fill();
      x.fillStyle = '#ff3b30';
      x.beginPath(); x.arc(0, 6, 6 + Math.sin(frame / 8) * 1.2, 0, 7); x.fill();
      x.strokeStyle = '#f5f7ff'; x.lineWidth = 8;
      const arm = falling ? -26 : duck > 0.05 ? 16 + Math.sin(frame / 2.6) * 7 : y >= GROUND && running ? Math.sin(frame / 3.2) * 11 : -14;
      x.beginPath();
      x.moveTo(-19, 2); x.lineTo(-31, 14 + arm);
      x.moveTo(19, 2); x.lineTo(31, 14 - arm);
      x.stroke();
      const head = x.createLinearGradient(-28, -62, 28, -14);
      head.addColorStop(0, '#ffffff');
      head.addColorStop(1, '#dbe2ff');
      x.fillStyle = head; rr(-28, -62, 56, 50, 17); x.fill();
      x.fillStyle = '#14102e'; rr(-21, -54, 42, 32, 12); x.fill();
      x.fillStyle = '#ff3b30'; x.shadowColor = '#ff3b30'; x.shadowBlur = 12;
      x.beginPath(); x.arc(-9, -38, 5.5, 0, 7); x.arc(10, -38, 5.5, 0, 7); x.fill();
      x.shadowBlur = 0;
      x.strokeStyle = '#ffb3ad'; x.lineWidth = 2.5; x.beginPath();
      if (falling) x.arc(0, -26, 5, 0, 7);
      else x.arc(0, -31, 7, 0.15 * Math.PI, 0.85 * Math.PI);
      x.stroke();
      x.strokeStyle = '#d9a441'; x.lineWidth = 8;
      x.beginPath(); x.arc(0, -40, 32, Math.PI * 1.03, Math.PI * 1.97); x.stroke();
      x.fillStyle = '#d9a441';
      rr(-39, -47, 12, 22, 6); x.fill();
      rr(27, -47, 12, 22, 6); x.fill();
      x.restore();
      x.restore();
    }

    function monster(px: number, py: number) {
      x.save();
      x.translate(px, py + Math.abs(Math.sin(frame / 6)) * 5);
      x.fillStyle = 'rgba(0,0,0,0.4)';
      x.beginPath(); x.ellipse(0, 52, 44, 9, 0, 0, 7); x.fill();
      const g = x.createRadialGradient(-12, -34, 8, 0, -10, 72);
      g.addColorStop(0, '#5e1238'); g.addColorStop(0.6, '#2a0a24'); g.addColorStop(1, '#12051a');
      x.fillStyle = g;
      x.beginPath(); x.ellipse(0, -8, 52, 58, 0, 0, 7); x.fill();
      x.strokeStyle = '#ff3b30'; x.lineWidth = 3; x.globalAlpha = 0.55;
      x.beginPath(); x.ellipse(0, -8, 52, 58, 0, 0, 7); x.stroke();
      x.globalAlpha = 1;
      x.fillStyle = '#1d0726';
      for (let s = -2; s <= 2; s++) {
        x.beginPath(); x.moveTo(s * 20 - 9, -58); x.lineTo(s * 20, -86); x.lineTo(s * 20 + 9, -58); x.fill();
      }
      x.fillStyle = '#ff3b30'; x.shadowColor = '#ff3b30'; x.shadowBlur = 18;
      x.beginPath(); x.arc(16, -34, 13 + Math.sin(frame / 8) * 1.6, 0, 7); x.fill();
      x.shadowBlur = 0;
      x.fillStyle = '#0b0b14';
      x.beginPath(); x.arc(19, -34, 5.5, 0, 7); x.fill();
      x.fillStyle = '#fff';
      x.beginPath(); x.arc(23, -39, 2.6, 0, 7); x.fill();
      x.fillStyle = '#0b0b14';
      x.beginPath(); x.ellipse(24, -2, 27, 15, 0, 0, 7); x.fill();
      x.fillStyle = '#fff';
      for (let t = 0; t < 5; t++) {
        x.beginPath(); x.moveTo(4 + t * 11, -15); x.lineTo(9 + t * 11, -3); x.lineTo(14 + t * 11, -15); x.fill();
      }
      for (let t = 0; t < 4; t++) {
        x.beginPath(); x.moveTo(9 + t * 11, 11); x.lineTo(14 + t * 11, 0); x.lineTo(19 + t * 11, 11); x.fill();
      }
      x.strokeStyle = '#2a0a24'; x.lineWidth = 13; x.lineCap = 'round';
      const reach = Math.sin(frame / 5) * 12;
      x.beginPath(); x.moveTo(38, 14); x.lineTo(72, 4 + reach); x.stroke();
      x.fillStyle = '#ff3b30';
      for (let claw = 0; claw < 3; claw++) {
        x.beginPath();
        x.moveTo(72, reach + claw * 7 - 4);
        x.lineTo(88, reach + claw * 7);
        x.lineTo(72, reach + claw * 7 + 5);
        x.fill();
      }
      x.restore();
    }

    function drawGround() {
      x.fillStyle = groundColor;
      let segs: Array<[number, number]> = [[0, 680]];
      for (const hole of holes) {
        const next: Array<[number, number]> = [];
        for (const [a, b] of segs) {
          if (hole.x > b || hole.x + hole.w < a) { next.push([a, b]); continue; }
          if (hole.x > a) next.push([a, hole.x]);
          if (hole.x + hole.w < b) next.push([hole.x + hole.w, b]);
        }
        segs = next;
      }
      for (const [a, b] of segs) {
        if (b - a <= 0) continue;
        x.fillRect(a, 276, b - a, 44);
        x.strokeStyle = '#8b6cff'; x.lineWidth = 3;
        x.beginPath(); x.moveTo(a, 276); x.lineTo(b, 276); x.stroke();
      }
      x.strokeStyle = 'rgba(255,255,255,0.2)'; x.lineWidth = 3; x.lineCap = 'round';
      for (let d = 0; d < 12; d++) {
        const dx = ((d * 68 - (frame * speed) % 68) + 680) % 680;
        if (holes.some((h) => dx > h.x - 36 && dx < h.x + h.w)) continue;
        x.beginPath(); x.moveTo(dx, 298); x.lineTo(dx + 36, 298); x.stroke();
      }
      for (const hole of holes) {
        x.fillStyle = '#241653';
        x.beginPath(); x.moveTo(hole.x, 276); x.lineTo(hole.x + 12, 320); x.lineTo(hole.x, 320); x.fill();
        x.beginPath(); x.moveTo(hole.x + hole.w, 276); x.lineTo(hole.x + hole.w - 12, 320); x.lineTo(hole.x + hole.w, 320); x.fill();
        x.strokeStyle = 'rgba(216,210,255,0.65)'; x.lineWidth = 2;
        x.beginPath(); x.moveTo(hole.x, 276); x.lineTo(hole.x + 12, 320); x.stroke();
        x.beginPath(); x.moveTo(hole.x + hole.w, 276); x.lineTo(hole.x + hole.w - 12, 320); x.stroke();
        x.fillStyle = '#3a2566';
        const rocks: Array<[number, number, number]> = [[-10, 272, 6], [hole.w + 10, 272, 6], [-18, 274, 4], [hole.w + 18, 274, 4]];
        for (const [rx, ry, r] of rocks) {
          x.beginPath(); x.ellipse(hole.x + rx, ry, r, r * 0.65, 0.4, 0, 7); x.fill();
        }
      }
    }

    function stickerCard(ox: number, baseY: number, icon: string, c1: string, c2: string) {
      x.save();
      x.translate(ox, baseY);
      x.fillStyle = '#fff'; rr(-23, -52, 46, 52, 8); x.fill();
      const og = x.createLinearGradient(-18, -47, 18, -15);
      og.addColorStop(0, c1); og.addColorStop(1, c2);
      x.fillStyle = og; rr(-18, -47, 36, 29, 6); x.fill();
      x.font = '23px serif'; x.fillText(icon, -12, -24);
      x.fillStyle = '#d8d2ff'; rr(-15, -12, 30, 5, 3); x.fill();
      x.restore();
    }

    function draw() {
      const themes = [
        { name: 'Noite', pal: ['#0d0730', '#2a1650', '#3a1450'], ground: '#150b38' },
        { name: 'Neve', pal: ['#071a30', '#123a5e', '#2a5e7a'], ground: '#1d3550' },
        { name: 'Lava', pal: ['#30071d', '#5e1238', '#501414'], ground: '#2a0d12' },
        { name: 'Floresta', pal: ['#041f14', '#0d3a24', '#14503a'], ground: '#0d2a1a' },
        { name: 'Chuva', pal: ['#0a1428', '#16324e', '#1d3a50'], ground: '#12263a' },
        { name: 'Deserto', pal: ['#2a1407', '#5e3412', '#7a4a1d'], ground: '#3a2410' },
        { name: 'Praia', pal: ['#062a3a', '#0d4e5e', '#14707a'], ground: '#17424e' },
        { name: 'Espaço', pal: ['#02020f', '#0d0d33', '#24124e'], ground: '#10102e' },
        { name: 'Cidade', pal: ['#0d1026', '#1d2347', '#2a2a50'], ground: '#181c36' },
        { name: 'Doces', pal: ['#300a2e', '#5e1450', '#7a1d5e'], ground: '#3a1236' },
      ];
      const theme = themes[(level - 1) % themes.length];
      const pal = theme.pal;
      groundColor = theme.ground;
      const g = x.createLinearGradient(0, 0, 0, 320);
      g.addColorStop(0, pal[0]); g.addColorStop(0.6, pal[1]); g.addColorStop(1, pal[2]);
      x.fillStyle = g; x.fillRect(0, 0, 680, 320);
      x.fillStyle = '#fff';
      for (const star of stars) {
        x.globalAlpha = 0.3 + 0.45 * Math.abs(Math.sin(frame / 24 + star.p));
        x.beginPath(); x.arc(star.x, star.y, star.r, 0, 7); x.fill();
      }
      x.globalAlpha = 1;
      const pulse = 28 + Math.sin(frame / 18) * 3.5;
      x.fillStyle = 'rgba(255,59,48,0.16)';
      x.beginPath(); x.arc(600, 50, pulse + 18, 0, 7); x.fill();
      x.fillStyle = '#ff3b30';
      x.beginPath(); x.arc(600, 50, pulse, 0, 7); x.fill();
      x.fillStyle = '#fff';
      x.beginPath(); x.arc(600, 50, pulse * 0.55, 0, 7); x.fill();
      x.fillStyle = '#0b0b14';
      x.beginPath(); x.arc(600, 50, 11, 0, 7); x.fill();
      // Cenário da fase: neve, lava, floresta ou chuva ao fundo.
      if (theme.name === 'Neve') {
        x.fillStyle = 'rgba(220,240,255,0.20)';
        for (let m = 0; m < 5; m++) {
          const mx = m * 150 - 30;
          x.beginPath(); x.moveTo(mx, 276); x.lineTo(mx + 75, 150); x.lineTo(mx + 150, 276); x.fill();
          x.fillStyle = 'rgba(255,255,255,0.75)';
          x.beginPath(); x.moveTo(mx + 58, 178); x.lineTo(mx + 75, 150); x.lineTo(mx + 92, 178); x.lineTo(mx + 82, 170); x.lineTo(mx + 75, 180); x.lineTo(mx + 67, 170); x.fill();
          x.fillStyle = 'rgba(220,240,255,0.20)';
        }
        x.fillStyle = '#ffffff';
        for (let i = 0; i < 80; i++) {
          const sx = ((i * 97 + frame * (0.7 + (i % 5) * 0.22)) % 700) - 10;
          const sy = (i * 53 + frame * (1.1 + (i % 4) * 0.35)) % 300;
          x.globalAlpha = 0.45 + (i % 5) * 0.11;
          x.beginPath(); x.arc(sx, sy, 1.4 + (i % 3), 0, 7); x.fill();
        }
        x.globalAlpha = 1;
      } else if (theme.name === 'Lava') {
        x.fillStyle = 'rgba(20,5,10,0.55)';
        x.beginPath(); x.moveTo(430, 276); x.lineTo(540, 130); x.lineTo(650, 276); x.fill();
        x.fillStyle = 'rgba(255,122,24,0.85)';
        x.beginPath(); x.moveTo(522, 158); x.lineTo(540, 130); x.lineTo(558, 158); x.lineTo(548, 150); x.lineTo(540, 166); x.lineTo(532, 150); x.fill();
        for (let i = 0; i < 55; i++) {
          const ex = ((i * 89 + Math.sin(frame / 18 + i) * 16) % 680 + 680) % 680;
          const ey = 310 - ((i * 61 + frame * (1 + (i % 4) * 0.4)) % 310);
          x.globalAlpha = 0.35 + (i % 5) * 0.12;
          x.fillStyle = i % 3 ? '#ff7a18' : '#ffd60a';
          x.beginPath(); x.arc(ex, ey, 1.5 + (i % 3), 0, 7); x.fill();
        }
        x.globalAlpha = 1;
      } else if (theme.name === 'Floresta') {
        x.fillStyle = 'rgba(4,26,16,0.72)';
        for (let t = 0; t < 8; t++) {
          const tx = t * 92 + 18;
          x.fillRect(tx - 4, 218, 8, 58);
          x.beginPath(); x.moveTo(tx - 34, 230); x.lineTo(tx, 128); x.lineTo(tx + 34, 230); x.fill();
          x.beginPath(); x.moveTo(tx - 26, 190); x.lineTo(tx, 104); x.lineTo(tx + 26, 190); x.fill();
        }
        for (let i = 0; i < 42; i++) {
          const fx = ((i * 113 + Math.sin(frame / 22 + i * 2) * 22) % 680 + 680) % 680;
          const fy = 70 + ((i * 47 + Math.cos(frame / 26 + i) * 18) % 180);
          x.globalAlpha = 0.35 + 0.5 * Math.abs(Math.sin(frame / 16 + i));
          x.fillStyle = '#d8ff7a'; x.shadowColor = '#d8ff7a'; x.shadowBlur = 8;
          x.beginPath(); x.arc(fx, fy, 2, 0, 7); x.fill();
        }
        x.shadowBlur = 0; x.globalAlpha = 1;
      } else if (theme.name === 'Chuva') {
        x.fillStyle = 'rgba(180,210,240,0.16)';
        for (let cl = 0; cl < 5; cl++) {
          const cx = ((cl * 170 - frame * 0.35) % 820 + 820) % 820 - 70;
          x.beginPath(); x.ellipse(cx, 42 + (cl % 2) * 18, 58, 17, 0, 0, 7); x.fill();
        }
        x.strokeStyle = 'rgba(160,210,255,0.55)'; x.lineWidth = 1.6; x.lineCap = 'round';
        x.beginPath();
        for (let i = 0; i < 85; i++) {
          const rx = ((i * 83 - frame * 3.2) % 720 + 720) % 720 - 20;
          const ry = (i * 59 + frame * 9) % 320;
          x.moveTo(rx, ry); x.lineTo(rx - 5, ry + 15);
        }
        x.stroke();
      }
      else if (theme.name === 'Deserto') {
        x.fillStyle = 'rgba(255,190,60,0.9)';
        x.beginPath(); x.arc(590, 58, 34, 0, 7); x.fill();
        x.fillStyle = 'rgba(255,230,160,0.35)';
        x.beginPath(); x.arc(590, 58, 52, 0, 7); x.fill();
        x.fillStyle = 'rgba(214,150,70,0.35)';
        x.beginPath(); x.ellipse(120, 292, 230, 46, 0, Math.PI, 7); x.fill();
        x.beginPath(); x.ellipse(540, 300, 260, 54, 0, Math.PI, 7); x.fill();
        x.strokeStyle = 'rgba(20,80,40,0.85)'; x.lineWidth = 11; x.lineCap = 'round';
        for (let cactus = 0; cactus < 4; cactus++) {
          const cx = 80 + cactus * 180;
          x.beginPath();
          x.moveTo(cx, 276); x.lineTo(cx, 196);
          x.moveTo(cx, 228); x.lineTo(cx - 22, 228); x.lineTo(cx - 22, 202);
          x.moveTo(cx, 214); x.lineTo(cx + 22, 214); x.lineTo(cx + 22, 188);
          x.stroke();
        }
      } else if (theme.name === 'Praia') {
        x.fillStyle = 'rgba(255,214,90,0.92)';
        x.beginPath(); x.arc(92, 54, 30, 0, 7); x.fill();
        x.fillStyle = 'rgba(40,170,200,0.34)';
        x.fillRect(0, 206, 680, 70);
        x.strokeStyle = 'rgba(220,250,255,0.65)'; x.lineWidth = 3; x.lineCap = 'round';
        for (let wave = 0; wave < 4; wave++) {
          x.beginPath();
          for (let wx = 0; wx <= 680; wx += 20) {
            const wy = 222 + wave * 15 + Math.sin(wx / 42 + frame / 14 + wave) * 4;
            if (wx === 0) x.moveTo(wx, wy); else x.lineTo(wx, wy);
          }
          x.stroke();
        }
        x.strokeStyle = 'rgba(10,70,40,0.9)'; x.lineWidth = 9;
        for (let palm = 0; palm < 3; palm++) {
          const px = 150 + palm * 230;
          x.beginPath(); x.moveTo(px, 276); x.quadraticCurveTo(px + 18, 210, px + 42, 166); x.stroke();
          x.lineWidth = 7;
          for (let leaf = -2; leaf <= 2; leaf++) {
            x.beginPath(); x.moveTo(px + 42, 166);
            x.quadraticCurveTo(px + 42 + leaf * 34, 132 - Math.abs(leaf) * 4, px + 42 + leaf * 58, 162 + Math.abs(leaf) * 10);
            x.stroke();
          }
          x.lineWidth = 9;
        }
      } else if (theme.name === 'Espaço') {
        const planet = x.createRadialGradient(540, 70, 8, 560, 88, 62);
        planet.addColorStop(0, '#c9a7ff'); planet.addColorStop(1, '#4e2a8a');
        x.fillStyle = planet;
        x.beginPath(); x.arc(560, 88, 46, 0, 7); x.fill();
        x.strokeStyle = 'rgba(255,214,120,0.85)'; x.lineWidth = 7;
        x.beginPath(); x.ellipse(560, 96, 82, 20, -0.28, 0, 7); x.stroke();
        x.fillStyle = 'rgba(140,220,255,0.9)';
        x.beginPath(); x.arc(130, 66, 22, 0, 7); x.fill();
        x.fillStyle = 'rgba(255,255,255,0.9)';
        for (let i = 0; i < 45; i++) {
          const sx = (i * 101) % 680;
          const sy = (i * 67) % 240;
          x.globalAlpha = 0.35 + 0.6 * Math.abs(Math.sin(frame / 13 + i));
          x.beginPath(); x.arc(sx, sy, 1.6 + (i % 3), 0, 7); x.fill();
        }
        x.globalAlpha = 1;
        x.fillStyle = 'rgba(150,130,120,0.8)';
        for (let rock = 0; rock < 5; rock++) {
          const rx = ((rock * 173 - frame * 1.4) % 760 + 760) % 760 - 40;
          const ry = 54 + rock * 38;
          x.beginPath(); x.ellipse(rx, ry, 15 + rock * 2, 10 + rock, rock, 0, 7); x.fill();
        }
      } else if (theme.name === 'Cidade') {
        x.fillStyle = 'rgba(240,240,210,0.92)';
        x.beginPath(); x.arc(612, 48, 24, 0, 7); x.fill();
        x.fillStyle = 'rgba(13,16,38,0.9)';
        x.beginPath(); x.arc(624, 42, 21, 0, 7); x.fill();
        for (let b = 0; b < 9; b++) {
          const bw = 62 + (b % 3) * 16;
          const bh = 92 + ((b * 47) % 118);
          const bx = b * 78 - 8;
          x.fillStyle = 'rgba(8,10,26,0.88)';
          x.fillRect(bx, 276 - bh, bw, bh);
          x.fillStyle = 'rgba(255,214,90,0.9)';
          for (let wy = 0; wy < Math.floor(bh / 24); wy++) {
            for (let wx = 0; wx < Math.floor(bw / 20); wx++) {
              if ((b + wy * 3 + wx * 7) % 4 !== 0) x.fillRect(bx + 8 + wx * 20, 276 - bh + 12 + wy * 24, 8, 10);
            }
          }
        }
      } else if (theme.name === 'Doces') {
        const candyColors = ['#ff5ea8', '#ffd60a', '#64d2ff', '#b388ff', '#7dff9a'];
        for (let i = 0; i < 16; i++) {
          const cx = ((i * 127 - frame * 0.55) % 760 + 760) % 760 - 40;
          const cy = 52 + ((i * 71) % 190) + Math.sin(frame / 18 + i) * 7;
          x.strokeStyle = 'rgba(255,255,255,0.75)'; x.lineWidth = 5; x.lineCap = 'round';
          x.beginPath(); x.moveTo(cx, cy + 16); x.lineTo(cx, cy + 52); x.stroke();
          x.fillStyle = candyColors[i % candyColors.length];
          x.beginPath(); x.arc(cx, cy, 19, 0, 7); x.fill();
          x.strokeStyle = 'rgba(255,255,255,0.9)'; x.lineWidth = 4;
          x.beginPath(); x.arc(cx, cy, 11, frame / 24 + i, frame / 24 + i + 4.2); x.stroke();
          x.beginPath(); x.arc(cx, cy, 5, -frame / 20 + i, -frame / 20 + i + 4.2); x.stroke();
        }
      }
      x.fillStyle = 'rgba(255,255,255,0.92)';
      x.font = 'bold 15px system-ui';
      x.fillText(`Fase ${level} · ${theme.name}`, 16, 28);
      if (levelMsg > 0) {
        x.globalAlpha = Math.min(1, levelMsg / 30);
        x.fillStyle = '#ffd60a'; x.font = 'bold 34px system-ui'; x.textAlign = 'center';
        x.fillText(`FASE ${level} · ${theme.name.toUpperCase()}`, 340, 120);
        x.textAlign = 'left'; x.globalAlpha = 1;
      }
      drawGround();
      for (const pt of particles) {
        x.globalAlpha = Math.max(0, pt.life / 24);
        x.fillStyle = pt.color;
        x.beginPath(); x.arc(pt.x, pt.y, pt.r, 0, 7); x.fill();
      }
      x.globalAlpha = 1;
      monster(monsterX, 222);
      if (invuln <= 0 || frame % 6 < 3) robot(190, y);
      obs.forEach((o, j) => {
        if (o.kind === 'stack') {
          stickerCard(o.x, 224, o.icon, o.c1, o.c2);
          stickerCard(o.x, 172, o.icon2, o.c2, o.c1);
        } else if (o.kind === 'fly') {
          const fy = 218 + Math.sin(frame / 10 + j) * 3;
          x.save(); x.translate(o.x, fy);
          x.fillStyle = 'rgba(255,255,255,0.85)';
          x.beginPath(); x.ellipse(-30, -38, 17, 8, -0.5, 0, 7); x.ellipse(30, -38, 17, 8, 0.5, 0, 7); x.fill();
          x.restore();
          stickerCard(o.x, fy, o.icon, o.c1, o.c2);
        } else {
          stickerCard(o.x, 276, o.icon, o.c1, o.c2);
        }
      });
      for (const cn of coins) {
        x.save(); x.translate(cn.x, cn.y);
        x.fillStyle = '#ffd60a'; x.shadowColor = '#ffd60a'; x.shadowBlur = 14;
        x.beginPath(); x.arc(0, 0, 11, 0, 7); x.fill();
        x.shadowBlur = 0;
        x.fillStyle = '#8a6100'; x.font = 'bold 13px system-ui'; x.fillText('★', -6, 5);
        x.restore();
      }
      if (!started) {
        x.fillStyle = 'rgba(5,3,15,0.45)'; x.fillRect(0, 0, 680, 320);
        x.fillStyle = '#fff'; x.font = 'bold 40px system-ui'; x.textAlign = 'center';
        x.fillText('Foge, Neitan!', 340, 128);
        x.font = '18px system-ui'; x.fillStyle = '#d8d2ff';
        x.fillText('Pula os vãos, abaixa pras empilhadas', 340, 162);
        x.fillText('e não deixa o bicho te pegar!', 340, 188);
        x.textAlign = 'left';
      }
      if (scoreRef.current) scoreRef.current.textContent = `Pontos: ${points} · Recorde: ${best}`;
    }

    const burst = (px: number, py: number, color: string) => {
      for (let i = 0; i < 14; i++) {
        particles.push({ x: px, y: py, vx: (Math.random() - 0.5) * 6, vy: -Math.random() * 5, r: Math.random() * 3 + 1, life: 24, color });
      }
    };

    const finish = (text: string) => {
      running = false;
      if (points > best) best = points;
      setMsg(text);
      setPhase('over');
      setMyLine(`Você fez ${points} pontos`);
      setSavedNote(getAccessToken() ? 'Salvando no ranking…' : 'Entre com acesso liberado para salvar no ranking.');
      if (getAccessToken()) {
        submitGameScore(points)
          .then((data) => {
            if (disposed) return;
            setRanking(data.ranking);
            best = Math.max(best, data.best);
            setMyLine(`Você fez ${points} pontos${data.position ? ` · posição ${data.position}` : ''}`);
            setSavedNote('Pontuação salva no ranking global.');
            draw();
          })
          .catch(() => {
            if (!disposed) setSavedNote('Não deu para salvar agora; o ranking segue como estava.');
          });
      } else {
        fetchGameRanking().then((data) => { if (!disposed) setRanking(data.ranking); }).catch(() => {});
      }
      draw();
    };

    const reset = () => {
      if (maintenanceRef.current) return;
      y = GROUND; vy = 0; obs = []; holes = []; coins = []; particles = [];
      points = 0; running = true; started = true; frame = 0; speed = 4.4; level = 1;
      nextObs = 100; nextCoin = 170; monsterX = -70; invuln = 0; danger = 0;
      falling = false; fallVy = 0; levelMsg = 0; jumps = 0; duckAmt = 0;
      setPhase('playing');
      setMsg('Pula os vãos, abaixa pras empilhadas e não deixa o bicho te pegar!');
      draw();
    };

    const jump = () => {
      if (!running || falling || ducking) return;
      if (jumps < 2) {
        vy = jumps === 0 ? -15.2 : -13.6;
        jumps++;
        burst(190, y + 42, jumps === 2 ? '#ffd60a' : '#8b6cff');
      }
    };

    const stumble = () => {
      if (invuln > 0 || !running || falling) return;
      invuln = 70;
      danger = Math.min(1, danger + 0.36);
      burst(190, y - 25, '#ff3b30');
      if (danger >= 1) {
        monsterX = 112;
        draw();
        finish(`O bicho pegou na fase ${level}!`);
      } else {
        setMsg('Tropeçou! O bicho chegou perto... corre bem que ele se afasta.');
      }
    };

    const difficulty = () => Math.min(1, points / 650);
    const makeObs = (ox: number, kind: string) => {
      const ic = icons[Math.floor(Math.random() * icons.length)];
      const ic2 = icons[Math.floor(Math.random() * icons.length)];
      obs.push({ x: ox, icon: ic[0], c1: ic[1], c2: ic[2], icon2: ic2[0], kind });
    };

    const spawn = () => {
      const d = difficulty();
      if (Math.random() < 0.32 + d * 0.12) {
        const w = 112 + d * 88 + Math.random() * 40;
        holes.push({ x: 715, w });
        const after = 715 + w;
        if (points >= 140 && Math.random() < 0.14 + d * 0.42) {
          holes.push({ x: after + 118 - d * 34, w: 100 + d * 70 + Math.random() * 36 });
        } else if (points >= 220 && Math.random() < 0.12 + d * 0.36) {
          makeObs(after + 86 - d * 24, Math.random() < 0.5 ? 'ground' : 'stack');
        }
      } else {
        const kindRoll = Math.random();
        let kind = 'ground';
        if (points >= 90 && kindRoll < 0.22 + d * 0.3) kind = 'stack';
        else if (points >= 120 && kindRoll < 0.55) kind = 'fly';
        makeObs(715, kind);
        if (points >= 200 && Math.random() < 0.14 + d * 0.44) {
          const kinds = ['ground', 'fly', 'stack'];
          makeObs(715 + 128 - d * 38, kinds[Math.floor(Math.random() * kinds.length)]);
          if (points >= 420 && Math.random() < d * 0.4) {
            makeObs(715 + 252 - d * 64, kinds[Math.floor(Math.random() * kinds.length)]);
          }
        }
      }
      nextObs = Math.max(44, 116 - d * 66) + Math.random() * (34 - d * 18);
    };

    const step = () => {
      frame++;
      if (levelMsg > 0) levelMsg--;
      const duckTarget = ducking && y >= GROUND && !falling ? 1 : 0;
      duckAmt += (duckTarget - duckAmt) * 0.35;
      if (Math.abs(duckTarget - duckAmt) < 0.02) duckAmt = duckTarget;
      if (falling) {
        fallVy += 0.9;
        y += fallVy;
        particles = particles.filter((pt) => { pt.x += pt.vx; pt.y += pt.vy; pt.vy += 0.22; pt.life--; return pt.life > 0; });
        draw();
        if (y > 430) finish(`Caiu no vão na fase ${level}!`);
        return;
      }
      vy += 0.68;
      if (ducking && y < GROUND) vy += 1.4;
      y += vy;
      if (y >= GROUND) { y = GROUND; vy = 0; jumps = 0; }
      const newLevel = 1 + Math.floor(points / 100);
      if (newLevel > level) {
        level = newLevel;
        levelMsg = 95;
        burst(340, 110, '#ffd60a');
        setMsg(`Fase ${level}! Mais rápido e mais difícil agora.`);
      }
      speed = 4.4 + difficulty() * 7.2;
      if (invuln > 0) invuln--;
      danger = Math.max(0, danger - (0.00055 - difficulty() * 0.00025));
      monsterX += (-70 + danger * 182 - monsterX) * 0.045;
      nextObs--; nextCoin--;
      if (nextObs <= 0) spawn();
      if (nextCoin <= 0) {
        coins.push({ x: 715, y: 140 + Math.random() * 55 });
        nextCoin = 190 + Math.random() * 100;
      }
      obs.forEach((o) => { o.x -= speed; });
      holes.forEach((h) => { h.x -= speed; });
      coins.forEach((cn) => { cn.x -= speed; });
      obs = obs.filter((o) => o.x > -70);
      holes = holes.filter((h) => h.x + h.w > -40);
      coins = coins.filter((cn) => {
        if (Math.abs(cn.x - 190) < 42 && Math.abs(cn.y - (y - 25)) < 50) {
          points += 10;
          danger = Math.max(0, danger - 0.05);
          burst(cn.x, cn.y, '#ffd60a');
          return false;
        }
        return cn.x > -40;
      });
      particles = particles.filter((pt) => { pt.x += pt.vx; pt.y += pt.vy; pt.vy += 0.22; pt.life--; return pt.life > 0; });
      if (frame % 10 === 0) points += 1;
      for (let j = 0; j < obs.length; j++) {
        const o = obs[j];
        let hit = false;
        if (o.x > 160 && o.x < 218) {
          if (o.kind === 'stack') hit = !(ducking && y >= GROUND);
          else if (o.kind === 'fly') hit = !ducking && y > 168;
          else hit = y > 216;
        }
        if (hit) { stumble(); obs.splice(j, 1); break; }
      }
      for (const hole of holes) {
        if (y >= GROUND && 190 > hole.x + 12 && 190 < hole.x + hole.w - 12) {
          falling = true;
          fallVy = 1;
          burst(190, 282, '#8b6cff');
          setMsg('Caiu no vão!');
          break;
        }
      }
      draw();
    };

    const tick = (now: number) => {
      raf = requestAnimationFrame(tick);
      if (!running) { lastTime = now; return; }
      if (!lastTime) lastTime = now;
      acc += Math.min(100, now - lastTime);
      lastTime = now;
      while (acc >= 16.7) {
        step();
        acc -= 16.7;
        if (!running) break;
      }
    };

    actionsRef.current = {
      start: reset,
      jump,
      duck: (value: boolean) => { ducking = value; },
      setMaintenance: (value: boolean) => {
        if (value && !pausedByMaintenance) {
          pausedByMaintenance = true;
          wasRunningBeforePause = running;
          running = false;
          ducking = false;
          setMsg('Jogo em atualização. Volta já!');
          draw();
        } else if (!value && pausedByMaintenance) {
          pausedByMaintenance = false;
          if (wasRunningBeforePause && started) {
            running = true;
            setMsg('Atualização pronta! Continua daí.');
          }
          wasRunningBeforePause = false;
          draw();
        }
      },
    };
    if (maintenanceRef.current) actionsRef.current.setMaintenance(true);
    draw();
    raf = requestAnimationFrame(tick);
    return () => {
      disposed = true;
      cancelAnimationFrame(raf);
      actionsRef.current = null;
    };
  }, []);

  const medals = ['🥇', '🥈', '🥉'];

  return (
    <div className="fixed inset-0 z-[90] flex items-center justify-center bg-black/70 backdrop-blur-sm px-3 py-4" role="dialog" aria-modal="true" aria-label="Jogo Foge, Neitan">
      <div className="w-full max-w-xl rounded-3xl border border-white/15 bg-[#0b0820] p-3.5 text-white shadow-[0_24px_70px_rgba(0,0,0,0.65)] sm:p-4">
        <div className="mb-2 flex h-9 items-center justify-between gap-2 overflow-hidden">
          <strong className="whitespace-nowrap text-base sm:text-lg">Foge, Neitan!</strong>
          <span ref={scoreRef} className="min-w-0 flex-1 truncate text-center text-[13px] font-bold tabular-nums text-[#d8d2ff] sm:text-sm">Pontos: 0 · Recorde: 0</span>
          <button
            type="button"
            onClick={onClose}
            aria-label="Fechar jogo"
            className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-white/15 bg-white/5 text-zinc-200 transition-colors hover:bg-white/10"
          >
            <X className="h-[18px] w-[18px]" />
          </button>
        </div>

        <div className="relative">
          <canvas
            ref={canvasRef}
            width={680}
            height={320}
            className="block h-auto w-full touch-none rounded-2xl"
            onPointerDown={(event) => {
              event.preventDefault();
              actionsRef.current?.jump();
            }}
          />
          {phase === 'over' && (
            <div className="absolute inset-0 overflow-hidden rounded-2xl bg-[rgba(5,3,15,0.84)] px-4 py-3">
              <div className="text-center text-xl font-black">🏆 Ranking global</div>
              <div className="mb-2 mt-0.5 text-center text-sm font-extrabold text-[#ffd60a]">{myLine}</div>
              <div className="mx-auto max-w-sm text-sm">
                {ranking.length === 0 && (
                  <div className="py-3 text-center text-[#d8d2ff]">Ainda ninguém pontuou. Seja o primeiro!</div>
                )}
                {ranking.slice(0, 5).map((entry, index) => (
                  <div
                    key={`${entry.name}-${index}`}
                    className={`flex items-center justify-between rounded-lg px-2.5 py-1 ${
                      entry.you ? 'border border-[rgba(255,214,10,0.55)] bg-[rgba(255,214,10,0.18)]' : 'border border-transparent'
                    }`}
                  >
                    <span className={entry.you ? 'font-black' : 'font-semibold'}>
                      {medals[index] || `${index + 1}º`} {entry.name}
                    </span>
                    <strong>{entry.score}</strong>
                  </div>
                ))}
              </div>
              <div className="mt-1.5 text-center text-xs text-[#9d94c9]">{savedNote}</div>
            </div>
          )}
          {maintenance && (
            <div className="absolute inset-0 z-10 flex flex-col items-center justify-center rounded-2xl bg-[rgba(5,3,15,0.88)] px-6 text-center">
              <div className="text-4xl">🔧</div>
              <div className="mt-2 text-2xl font-black">Jogo em atualização</div>
              <p className="mb-0 mt-1.5 max-w-xs text-sm text-[#d8d2ff]">
                A gente está subindo uma atualização agora. Volta já pra jogar de novo!
              </p>
            </div>
          )}
        </div>

        {maintenance ? (
          <button
            type="button"
            disabled
            className="mt-2.5 w-full cursor-not-allowed select-none rounded-2xl bg-zinc-700 py-4 text-lg font-black tracking-wide text-zinc-300"
          >
            🔧 EM ATUALIZAÇÃO
          </button>
        ) : phase !== 'playing' ? (
          <button
            type="button"
            onPointerDown={(event) => {
              event.preventDefault();
              actionsRef.current?.start();
            }}
            className="mt-2.5 w-full touch-none select-none rounded-2xl bg-gradient-to-r from-[#30d158] to-[#0a84ff] py-4 text-xl font-black tracking-wide text-white"
          >
            {phase === 'over' ? '▶ JOGAR DE NOVO' : '▶ JOGAR'}
          </button>
        ) : (
          <div className="mt-2.5 flex gap-2">
            <button
              type="button"
              onPointerDown={(event) => {
                event.preventDefault();
                actionsRef.current?.jump();
              }}
              className="flex-[2] touch-none select-none rounded-2xl bg-gradient-to-r from-[#ff3b30] to-[#ff7a18] py-4 text-lg font-black tracking-wide text-white"
            >
              PULAR
            </button>
            <button
              type="button"
              onPointerDown={(event) => {
                event.preventDefault();
                actionsRef.current?.duck(true);
              }}
              onPointerUp={() => actionsRef.current?.duck(false)}
              onPointerCancel={() => actionsRef.current?.duck(false)}
              onPointerLeave={() => actionsRef.current?.duck(false)}
              className="flex-1 touch-none select-none rounded-2xl bg-[#2a1650] py-4 text-base font-black tracking-wide text-white"
            >
              ABAIXAR
            </button>
          </div>
        )}
        <p ref={msgRef} className="mb-0 mt-2 h-10 overflow-hidden text-sm leading-5 text-[#d8d2ff]">
          Aperta JOGAR pra começar. Quando perder, o ranking aparece na própria telinha do jogo.
        </p>
      </div>
    </div>
  );
}
