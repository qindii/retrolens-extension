// RetroLens Clean Visual Engine — Ultra-Smooth 30 FPS Edition
// Arsitektur Terpisah (Decoupled):
// 1. Render Loop: Selalu 30 FPS mulus tanpa pernah terblokir oleh AI
// 2. AI Loop: Berjalan terpisah pada resolusi kecil (320x180) dengan kecepatan adaptif (12-15 Hz),
//    dilengkapi interpolasi posisi tangan supaya gerakan efek tetap 30 FPS halus.
// 3. Tanpa getImageData/putImageData mask per-piksel & tanpa CSS filter:blur() yang berat di CPU.

import { FilesetResolver, HandLandmarker, ImageSegmenter } from './lib/vision_bundle.mjs';

let EXT_ROOT = '';
export function setExtensionRoot(root) {
  EXT_ROOT = root.endsWith('/') ? root : root + '/';
}

const TAHAN = 0.24;      // detik gestur ditahan sebelum efek menyala
const TAHAN_LOVE = 0.34; // love butuh ditahan sedikit lebih mantap & tangan tenang (cegah bocor saat tangan bergerak)
const LEPAS = 0.55;      // detik efek bertahan setelah gestur dilepas
const AURA_MAX = 2.5;    // detik dua telapak ditahan sampai jadi Aura Api Biru MAX
const BPM = 124;
const EFEK_LIST = ['badai', 'cinta', 'disko', 'aura', 'tengah', 'jempol'];

// Resolusi deteksi AI super ringan (seperti MODE_HEMAT di Python, tapi lebih optimal untuk laptop)
const AI_WIDTH = 320;
const SEG_WIDTH = 192;

// Palet warna RGB
const DISCO_PAL = [
  [60, 255, 60],
  [255, 60, 255],
  [40, 255, 255],
  [255, 60, 60],
  [40, 110, 255],
  [255, 230, 40],
];

const HEART_COLORS = [
  [255, 75, 145],
  [248, 55, 95],
  [255, 145, 200],
  [235, 75, 215],
  [255, 115, 130],
];

// --------------------- MediaPipe Dedicated Web Worker + Fallback ---------------------
let mpInitPromise = null;
let aiWorker = null;
let workerReady = false;
let workerBusy = false;
let workerCallback = null;

// Fallback di main thread hanya jika situs memblokir pembuatan Blob Worker lewat CSP ketat
let handLandmarker = null;
let imageSegmenter = null;
let lastHandTs = 0;
let lastSegTs = 0;

function nextHandTs() {
  const now = Math.round(performance.now());
  lastHandTs = Math.max(now, lastHandTs + 1);
  return lastHandTs;
}

function nextSegTs() {
  const now = Math.round(performance.now());
  lastSegTs = Math.max(now, lastSegTs + 1);
  return lastSegTs;
}

async function startWorker() {
  const workerUrl = EXT_ROOT + 'ai_worker.js';
  // Buat module Blob Worker yang me-load ai_worker.js dari chrome-extension:// (aman dari cross-origin restriction!)
  const blob = new Blob([`import ${JSON.stringify(workerUrl)};`], { type: 'text/javascript' });
  const blobUrl = URL.createObjectURL(blob);
  const w = new Worker(blobUrl, { type: 'module' });

  await new Promise((resolve, reject) => {
    const to = setTimeout(() => reject(new Error('Worker init timeout')), 12000);
    w.onmessage = (ev) => {
      if (ev.data && ev.data.type === 'ready') {
        clearTimeout(to);
        resolve();
      } else if (ev.data && ev.data.type === 'error') {
        clearTimeout(to);
        reject(new Error(ev.data.message));
      }
    };
    w.onerror = (err) => {
      clearTimeout(to);
      reject(err);
    };
    w.postMessage({ type: 'init', extRoot: EXT_ROOT });
  });

  w.onmessage = (ev) => {
    workerBusy = false;
    if (ev.data && ev.data.type === 'result' && workerCallback) {
      workerCallback(ev.data);
    }
  };
  w.onerror = () => {
    workerBusy = false;
  };
  aiWorker = w;
  workerReady = true;
}

export function warmup() {
  if (mpInitPromise) return mpInitPromise;
  mpInitPromise = (async () => {
    try {
      await startWorker();
      return;
    } catch (_) {
      // Fallback ke main thread jika CSP situs menolak blob: worker
    }
    const vision = await FilesetResolver.forVisionTasks(EXT_ROOT + 'wasm');
    const handOpts = (delegate) => ({
      baseOptions: { modelAssetPath: EXT_ROOT + 'models/hand_landmarker.task', delegate },
      runningMode: 'VIDEO',
      numHands: 2,
      minHandDetectionConfidence: 0.5,
      minHandPresenceConfidence: 0.5,
      minTrackingConfidence: 0.5,
    });
    try {
      handLandmarker = await HandLandmarker.createFromOptions(vision, handOpts('GPU'));
    } catch (_) {
      handLandmarker = await HandLandmarker.createFromOptions(vision, handOpts('CPU'));
    }

    const segOpts = (delegate) => ({
      baseOptions: { modelAssetPath: EXT_ROOT + 'models/selfie_segmenter.tflite', delegate },
      runningMode: 'VIDEO',
      outputCategoryMask: true,
    });
    try {
      imageSegmenter = await ImageSegmenter.createFromOptions(vision, segOpts('GPU'));
    } catch (_) {
      try {
        imageSegmenter = await ImageSegmenter.createFromOptions(vision, segOpts('CPU'));
      } catch (_) {
        imageSegmenter = null;
      }
    }
  })();
  return mpInitPromise;
}

// --------------------- Geometri & Deteksi Gestur ---------------------
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const hsize = (p) => Math.max(1, dist(p[0], p[9]));
const palmCenter = (p) => [
  (p[0][0] + p[5][0] + p[9][0] + p[13][0] + p[17][0]) * 0.2,
  (p[0][1] + p[5][1] + p[9][1] + p[13][1] + p[17][1]) * 0.2,
];

function fingersUp(p) {
  const s = hsize(p);
  const thumb = dist(p[4], p[5]) > 0.55 * s && dist(p[4], p[9]) > dist(p[3], p[9]);
  return [
    thumb,
    dist(p[8], p[0]) > dist(p[6], p[0]) * 1.08,
    dist(p[12], p[0]) > dist(p[10], p[0]) * 1.08,
    dist(p[16], p[0]) > dist(p[14], p[0]) * 1.08,
    dist(p[20], p[0]) > dist(p[18], p[0]) * 1.08,
  ];
}

function classifyHand(p, up, handSpeed = 0) {
  const s = hsize(p);
  const f1 = !up[1], f2 = !up[2], f3 = !up[3], f4 = !up[4];
  const foldSum = (f1 ? 1 : 0) + (f2 ? 1 : 0) + (f3 ? 1 : 0) + (f4 ? 1 : 0);

  // Vektor arah jempol (pangkal -> ujung)
  const tx = p[4][0] - p[2][0];
  const ty = p[4][1] - p[2][1];
  const tLen = Math.hypot(tx, ty) || 1e-4;

  // 1. Jempol ke bawah / Thumbs Down (Hujan Petir)
  if (
    foldSum >= 3 &&
    dist(p[4], p[5]) > 0.7 * s &&
    p[4][1] > p[5][1] + 0.45 * s &&
    p[4][1] > p[3][1] &&
    ty > 0.75 * tLen &&
    p[4][1] > p[0][1] + 0.25 * s
  ) {
    return 'turun';
  }

  // 2. Jempol ke atas / Thumbs Up (gaya reaksi iPhone 👍)
  // Jari telunjuk..kelingking terlipat rapat di telapak, jempol tegak lurus ke atas di atas kepalan
  const curledTight =
    foldSum === 4 &&
    dist(p[8], p[0]) < dist(p[5], p[0]) * 1.32 &&
    dist(p[12], p[0]) < dist(p[9], p[0]) * 1.28 &&
    dist(p[16], p[0]) < dist(p[13], p[0]) * 1.28 &&
    dist(p[20], p[0]) < dist(p[17], p[0]) * 1.32;
  if (
    curledTight &&
    dist(p[4], p[8]) > 0.48 * s &&
    dist(p[4], p[5]) > 0.62 * s &&
    ty < -0.72 * tLen &&
    p[4][1] < p[3][1] - 0.12 * s &&
    p[4][1] < p[5][1] - 0.32 * s &&
    p[4][1] < p[0][1] - 0.25 * s
  ) {
    return 'jempol_atas';
  }

  // 3. Jari Tengah / Middle Finger (🖕 gaya reaksi iPhone)
  // Hanya jari tengah yang tegak tinggi ke atas, telunjuk/manis/kelingking terlipat rapat
  const mx = p[12][0] - p[9][0];
  const my = p[12][1] - p[9][1];
  const mLen = Math.hypot(mx, my) || 1e-4;
  if (
    up[2] &&
    f1 && f3 && f4 &&
    dist(p[12], p[0]) > 1.48 * s &&
    my < -0.62 * mLen &&
    p[12][1] < p[9][1] - 0.45 * s &&
    dist(p[8], p[0]) < dist(p[6], p[0]) * 1.02 &&
    dist(p[16], p[0]) < dist(p[14], p[0]) * 1.02 &&
    dist(p[20], p[0]) < dist(p[18], p[0]) * 1.04
  ) {
    return 'jari_tengah';
  }

  // 4. Finger heart / Love 1 tangan (ANTI-BOCOR saat tangan bergerak!)
  // Syarat ketat:
  // - Tangan tidak sedang bergerak cepat (handSpeed rendah)
  // - Jari tengah, manis, kelingking benar-benar terlipat rapat ke telapak (bukan tangan rileks bergerak)
  // - Ujung jempol (4) & ujung/sendi atas telunjuk (8/7) bersentuhan rapat (< 0.30 * s)
  // - Keduanya mengarah ke ATAS pergelangan tangan & menonjol keluar dari kepalan jari tengah
  const otherThreeCurled =
    f2 && f3 && f4 &&
    dist(p[12], p[0]) < dist(p[9], p[0]) * 1.16 &&
    dist(p[16], p[0]) < dist(p[13], p[0]) * 1.16 &&
    dist(p[20], p[0]) < dist(p[17], p[0]) * 1.18;
  const pinchDist = Math.min(dist(p[4], p[8]), dist(p[4], p[7]), dist(p[3], p[8]));
  // Pastikan jempol & telunjuk bersilangan/bertemu di atas buku jari tengah, bukan sekadar mencubit ke samping atau tangan mengepal
  const aboveKnuckles = p[4][1] < p[0][1] - 0.35 * s && p[8][1] < p[0][1] - 0.35 * s;
  const clearOfMiddle = dist(p[8], p[12]) > 0.38 * s && dist(p[4], p[12]) > 0.35 * s;
  if (
    handSpeed < 1.35 &&
    otherThreeCurled &&
    pinchDist < 0.31 * s &&
    dist(p[8], p[0]) > 1.14 * s &&
    dist(p[4], p[0]) > 1.14 * s &&
    aboveKnuckles &&
    clearOfMiddle
  ) {
    return 'love';
  }

  // 5. Salam Metal / Disco
  if (up[1] && up[4] && !up[2] && !up[3]) {
    return 'metal';
  }

  // 6. Telapak tangan terbuka penuh
  if (up[0] && up[1] && up[2] && up[3] && up[4]) {
    return 'telapak';
  }

  return null;
}

function detectTwoHandHeart(a, b, ua, ub, maxSpeed = 0) {
  if (maxSpeed > 1.35) return null; // Jangan bocor saat dua tangan sedang bergerak lewat satu sama lain!
  const s = (hsize(a) + hsize(b)) * 0.5;
  // Dua tangan harus terpisah secara horizontal (kiri & kanan), bukan 1 tangan tumpang tindih
  if (dist(a[0], b[0]) < 0.45 * s) return null;
  const openA = (ua[1] ? 1 : 0) + (ua[2] ? 1 : 0) + (ua[3] ? 1 : 0) + (ua[4] ? 1 : 0);
  const openB = (ub[1] ? 1 : 0) + (ub[2] ? 1 : 0) + (ub[3] ? 1 : 0) + (ub[4] ? 1 : 0);
  if (openA >= 4 && openB >= 4) return null;
  if (dist(a[4], b[4]) > 0.62 * s) return null;

  const d8 = dist(a[8], b[8]);
  const d12 = dist(a[12], b[12]);
  const topA = d8 <= d12 ? a[8] : a[12];
  const topB = d8 <= d12 ? b[8] : b[12];
  if (Math.min(d8, d12) > 0.65 * s) return null;

  const ty = (topA[1] + topB[1]) * 0.5;
  const by = (a[4][1] + b[4][1]) * 0.5;
  if (ty > by - 0.52 * s) return null;
  // Jempol harus berada di bawah lengkungan jari atas & mengarah membentuk V bawah
  if (a[4][1] < a[2][1] - 0.1 * s || b[4][1] < b[2][1] - 0.1 * s) return null;

  const cx = (topA[0] + topB[0] + a[4][0] + b[4][0]) * 0.25;
  return { center: [cx, (ty + by) * 0.5], size: Math.max(by - ty, 0.85 * s) };
}

const GESTUR_MAP = {
  turun: 'badai',
  love: 'cinta',
  metal: 'disko',
  jari_tengah: 'tengah',
  jempol_atas: 'jempol',
};

// --------------------- Helper Visual & Sprite Cache ---------------------
const rand = (a, b) => a + Math.random() * (b - a);
const randGauss = () => (Math.random() + Math.random() + Math.random() - 1.5) * 0.9;
const rgba = (c, a) => `rgba(${c[0] | 0},${c[1] | 0},${c[2] | 0},${Math.max(0, Math.min(1, a)).toFixed(3)})`;

let heartSprites = null;
function getHeartSprites() {
  if (heartSprites) return heartSprites;
  heartSprites = [];
  for (let i = 0; i < 11; i++) {
    const big = i === 10;
    const S = big ? 220 : 112;
    const col = big ? [245, 50, 105] : HEART_COLORS[i % 5];
    const withFace = !big && i >= 5;
    const cv = document.createElement('canvas');
    cv.width = cv.height = S;
    const ctx = cv.getContext('2d');

    ctx.beginPath();
    for (let k = 0; k <= 120; k++) {
      const t = (k / 120) * Math.PI * 2;
      const x = 16 * Math.pow(Math.sin(t), 3);
      const y = -(13 * Math.cos(t) - 5 * Math.cos(2 * t) - 2 * Math.cos(3 * t) - Math.cos(4 * t));
      const px = S * 0.5 + x * (S * 0.0265);
      const py = S * 0.47 + y * (S * 0.0265);
      if (k === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.closePath();

    const grad = ctx.createRadialGradient(S * 0.36, S * 0.32, S * 0.05, S * 0.5, S * 0.52, S * 0.52);
    grad.addColorStop(0, `rgb(${Math.min(255, col[0] + 65)},${Math.min(255, col[1] + 65)},${Math.min(255, col[2] + 65)})`);
    grad.addColorStop(0.6, `rgb(${col[0]},${col[1]},${col[2]})`);
    grad.addColorStop(1, `rgb(${(col[0] * 0.62) | 0},${(col[1] * 0.55) | 0},${(col[2] * 0.65) | 0})`);
    ctx.fillStyle = grad;
    ctx.fill();

    ctx.save();
    ctx.translate(S * 0.33, S * 0.31);
    ctx.rotate(-0.58);
    ctx.fillStyle = 'rgba(255,255,255,0.72)';
    ctx.beginPath();
    ctx.ellipse(0, 0, S * 0.1, S * 0.05, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    if (withFace) {
      for (const ex of [0.38, 0.62]) {
        ctx.fillStyle = 'rgba(70,25,55,0.92)';
        ctx.beginPath();
        ctx.ellipse(S * ex, S * 0.51, S * 0.038, S * 0.052, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#fff';
        ctx.beginPath();
        ctx.arc(S * (ex + 0.013), S * 0.49, S * 0.015, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.fillStyle = 'rgba(255,150,190,0.55)';
      for (const bx of [0.28, 0.72]) {
        ctx.beginPath();
        ctx.ellipse(S * bx, S * 0.6, S * 0.06, S * 0.035, 0, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.strokeStyle = 'rgba(70,25,55,0.9)';
      ctx.lineWidth = Math.max(2, S * 0.022);
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.arc(S * 0.5, S * 0.57, S * 0.045, 0.15 * Math.PI, 0.85 * Math.PI);
      ctx.stroke();
    }
    heartSprites.push(cv);
  }
  return heartSprites;
}

// Sprite Reaksi Gaya iPhone / FaceTime (Balon Kaca Glossy 3D + Emoji 🖕 / 👍)
let reactionSprites = null;
function makeEmojiBubbleSprite(emojiChar, S, bubbleStyle, accentRgb) {
  const cv = document.createElement('canvas');
  cv.width = cv.height = S;
  const ctx = cv.getContext('2d');
  const cx = S * 0.5;
  const cy = S * 0.46;
  const R = S * 0.37;

  if (bubbleStyle) {
    // Bayangan lembut di bawah balon reaksi iOS
    const sh = ctx.createRadialGradient(cx, cy + R * 0.14, R * 0.2, cx, cy + R * 0.14, R * 1.18);
    sh.addColorStop(0, 'rgba(0,0,0,0.32)');
    sh.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = sh;
    ctx.beginPath();
    ctx.arc(cx, cy + R * 0.14, R * 1.18, 0, Math.PI * 2);
    ctx.fill();

    // Ekor gelembung pesan iMessage / FaceTime Reaction (2 bulatan kecil di bawah)
    const drawTailDot = (tx, ty, tr) => {
      const tg = ctx.createRadialGradient(tx - tr * 0.3, ty - tr * 0.3, tr * 0.1, tx, ty, tr);
      tg.addColorStop(0, 'rgba(255,255,255,0.98)');
      tg.addColorStop(0.7, `rgba(${238 + (accentRgb[0] >> 5)},${242 + (accentRgb[1] >> 5)},255,0.94)`);
      tg.addColorStop(1, 'rgba(210,220,240,0.9)');
      ctx.fillStyle = tg;
      ctx.beginPath();
      ctx.arc(tx, ty, tr, 0, Math.PI * 2);
      ctx.fill();
    };
    drawTailDot(cx - R * 0.32, cy + R * 0.96, R * 0.17);
    drawTailDot(cx - R * 0.48, cy + R * 1.17, R * 0.095);

    // Badan balon 3D putih mutiara glossy khas iOS Reaction
    const bg = ctx.createRadialGradient(cx - R * 0.28, cy - R * 0.32, R * 0.08, cx, cy, R);
    bg.addColorStop(0, 'rgba(255,255,255,0.99)');
    bg.addColorStop(0.68, 'rgba(246,249,255,0.96)');
    bg.addColorStop(1, `rgba(${Math.round(215 + accentRgb[0] * 0.14)},${Math.round(222 + accentRgb[1] * 0.12)},${Math.round(235 + accentRgb[2] * 0.08)},0.94)`);
    ctx.fillStyle = bg;
    ctx.beginPath();
    ctx.arc(cx, cy, R, 0, Math.PI * 2);
    ctx.fill();

    // Cincin tepi kaca tipis
    ctx.strokeStyle = 'rgba(255,255,255,0.92)';
    ctx.lineWidth = Math.max(2, S * 0.016);
    ctx.stroke();

    // Kilau pantulan cahaya atas balon
    ctx.save();
    ctx.translate(cx - R * 0.28, cy - R * 0.44);
    ctx.rotate(-0.42);
    const hl = ctx.createLinearGradient(0, -R * 0.14, 0, R * 0.14);
    hl.addColorStop(0, 'rgba(255,255,255,0.85)');
    hl.addColorStop(1, 'rgba(255,255,255,0.05)');
    ctx.fillStyle = hl;
    ctx.beginPath();
    ctx.ellipse(0, 0, R * 0.36, R * 0.14, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  // Render emoji tajam di tengah
  const fontPx = Math.round(S * (bubbleStyle ? 0.43 : 0.68));
  ctx.save();
  ctx.font = `${fontPx}px "Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.shadowColor = 'rgba(0,0,0,0.22)';
  ctx.shadowBlur = S * 0.04;
  ctx.shadowOffsetY = S * 0.018;
  ctx.fillText(emojiChar, cx, cy + fontPx * 0.04);
  ctx.restore();

  return cv;
}

function getReactionSprites() {
  if (reactionSprites) return reactionSprites;
  reactionSprites = {
    jempolMain: makeEmojiBubbleSprite('👍', 220, true, [65, 160, 255]),
    jempolMini: makeEmojiBubbleSprite('👍', 112, false, [65, 160, 255]),
    jempolBubble: makeEmojiBubbleSprite('👍', 128, true, [65, 160, 255]),
    tengahMain: makeEmojiBubbleSprite('🖕', 220, true, [255, 95, 110]),
    tengahMini: makeEmojiBubbleSprite('🖕', 112, false, [255, 95, 110]),
    tengahBubble: makeEmojiBubbleSprite('🖕', 128, true, [255, 95, 110]),
  };
  return reactionSprites;
}

function boltPath(a, b, rough = 0.22, depth = 4) {
  let pts = [a, b];
  for (let d = 0; d < depth; d++) {
    const next = [pts[0]];
    for (let i = 0; i < pts.length - 1; i++) {
      const p = pts[i];
      const q = pts[i + 1];
      const dx = q[0] - p[0];
      const dy = q[1] - p[1];
      const L = Math.hypot(dx, dy) || 1e-4;
      const off = randGauss() * L * rough * 0.55;
      next.push([(p[0] + q[0]) * 0.5 + (-dy / L) * off, (p[1] + q[1]) * 0.5 + (dx / L) * off]);
      next.push(q);
    }
    pts = next;
  }
  return pts;
}

function makeBolt(a, b, rough = 0.23, depth = 4, branches = 2) {
  const main = boltPath(a, b, rough, depth);
  const out = [{ pts: main, w: 1.0 }];
  const L = dist(a, b);
  for (let k = 0; k < branches; k++) {
    const idx = Math.floor(rand(main.length * 0.18, main.length * 0.75));
    const p = main[idx];
    const ref = main[Math.min(main.length - 1, idx + 2)];
    const ang = Math.atan2(ref[1] - p[1], ref[0] - p[0]) + (Math.random() < 0.5 ? -1 : 1) * rand(0.35, 0.9);
    const len = L * rand(0.14, 0.35);
    const q = [p[0] + Math.cos(ang) * len, p[1] + Math.sin(ang) * len];
    out.push({ pts: boltPath(p, q, rough * 1.1, Math.max(2, depth - 1)), w: 0.5 });
  }
  return out;
}

function drawBolts(ctx, bolts, glowCol, coreCol, inten, gw, cw) {
  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  for (const b of bolts) {
    ctx.strokeStyle = rgba(glowCol, inten * 0.45 * (0.6 + 0.4 * b.w));
    ctx.lineWidth = Math.max(2, gw * b.w * 1.6);
    ctx.beginPath();
    const pts = b.pts;
    ctx.moveTo(pts[0][0], pts[0][1]);
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
    ctx.stroke();

    ctx.strokeStyle = rgba(coreCol, Math.min(1, inten * 1.05));
    ctx.lineWidth = Math.max(1, cw * b.w);
    ctx.stroke();
  }
  ctx.restore();
}

function flicker(age) {
  if (age < 0.05) return 1.0;
  if (age < 0.09) return 0.2;
  if (age < 0.15) return 0.92;
  if (age < 0.2) return 0.25;
  if (age < 0.26) return 0.72;
  return Math.max(0, 0.72 * (1 - (age - 0.26) / 0.32));
}

function buildFireLut(stops) {
  const lut = new Uint8ClampedArray(256 * 3);
  for (let i = 0; i < 256; i++) {
    let s0 = stops[0], s1 = stops[stops.length - 1];
    for (let j = 0; j < stops.length - 1; j++) {
      if (i >= stops[j][0] && i <= stops[j + 1][0]) {
        s0 = stops[j];
        s1 = stops[j + 1];
        break;
      }
    }
    const t = s1[0] === s0[0] ? 0 : (i - s0[0]) / (s1[0] - s0[0]);
    lut[i * 3] = s0[1][0] + (s1[1][0] - s0[1][0]) * t;
    lut[i * 3 + 1] = s0[1][1] + (s1[1][1] - s0[1][1]) * t;
    lut[i * 3 + 2] = s0[1][2] + (s1[1][2] - s0[1][2]) * t;
  }
  return lut;
}

const LUT_FIRE_ORANGE = buildFireLut([
  [0, [0, 0, 0]],
  [55, [105, 8, 0]],
  [115, [238, 62, 0]],
  [170, [255, 158, 22]],
  [215, [255, 232, 98]],
  [255, [255, 255, 235]],
]);

const LUT_FIRE_BLUE = buildFireLut([
  [0, [0, 0, 0]],
  [55, [0, 24, 118]],
  [115, [22, 98, 255]],
  [170, [68, 198, 255]],
  [215, [178, 244, 255]],
  [255, [255, 255, 255]],
]);

function makeSeamlessNoise(w, h, cellsX = 6, cellsY = 4) {
  const grid = new Float32Array(cellsX * cellsY);
  for (let i = 0; i < grid.length; i++) grid[i] = Math.random();
  const out = new Float32Array(w * h);
  const smooth = (t) => t * t * (3 - 2 * t);
  for (let y = 0; y < h; y++) {
    const fy = (y / h) * cellsY;
    const y0 = Math.floor(fy) % cellsY;
    const y1 = (y0 + 1) % cellsY;
    const wy = smooth(fy - Math.floor(fy));
    for (let x = 0; x < w; x++) {
      const fx = (x / w) * cellsX;
      const x0 = Math.floor(fx) % cellsX;
      const x1 = (x0 + 1) % cellsX;
      const wx = smooth(fx - Math.floor(fx));
      const a = grid[y0 * cellsX + x0] + (grid[y0 * cellsX + x1] - grid[y0 * cellsX + x0]) * wx;
      const b = grid[y1 * cellsX + x0] + (grid[y1 * cellsX + x1] - grid[y1 * cellsX + x0]) * wx;
      out[y * w + x] = a + (b - a) * wy;
    }
  }
  return out;
}

// --------------------- Engine Per Stream (Ultra-Ringan) ---------------------
class EffectSession {
  constructor() {
    this.lv = { badai: 0, cinta: 0, disko: 0, aura: 0, tengah: 0, jempol: 0 };
    this.mx = { badai: 0, cinta: 0, disko: 0, aura: 0, tengah: 0, jempol: 0 };
    this.active = null;
    this.cand = null;
    this.candT = 0;
    this.seen = 0;
    this.maxOn = false;
    this.maxT = null;
    this.maxSeen = 0;
    this.charge = 0;
    this.anchor = {};
    this.heart = null;
    this.clock = 0;
    this.shake = 0;

    // Interpolasi tangan mulus + kecepatan tangan (untuk cegah gestur palsu saat tangan berkelebat)
    this.targetHandsNorm = [];
    this.smoothHandsNorm = [];
    this.handSpeeds = [];
    this.prevAiHands = [];
    this.prevAiTime = 0;

    // Kanvas kecil khusus AI (320x180 untuk tangan, 192x108 untuk segmentasi) -> beban GPU/CPU turun >85%!
    this.aiCanvas = document.createElement('canvas');
    this.aiCtx = this.aiCanvas.getContext('2d', { alpha: false });
    this.segInCanvas = document.createElement('canvas');
    this.segInCtx = this.segInCanvas.getContext('2d', { alpha: false });

    // Resolusi kerja efek latar (setengah resolusi HD -> 640x360, sangat cepat digambar & natural glow)
    this.fxScale = 0.5;
    this.bgCanvas = document.createElement('canvas');
    this.bgCtx = this.bgCanvas.getContext('2d');
    this.fgCanvas = document.createElement('canvas');
    this.fgCtx = this.fgCanvas.getContext('2d');
    this.personCanvas = document.createElement('canvas');
    this.personCtx = this.personCanvas.getContext('2d');
    this.maskCanvas = document.createElement('canvas');
    this.maskCtx = this.maskCanvas.getContext('2d');
    this.maskImgData = null;
    this.maskSmall = null;
    this.maskW = 0;
    this.maskH = 0;
    this.hasMask = false;

    // Badai (Hujan + Petir) - jumlah tetes dioptimasi & digambar dengan 1 batch path per layer!
    const NRAIN = 360;
    this.rainU = new Float32Array(NRAIN);
    this.rainV = new Float32Array(NRAIN);
    this.rainZ = new Float32Array(NRAIN);
    for (let i = 0; i < NRAIN; i++) {
      this.rainU[i] = Math.random();
      this.rainV[i] = Math.random() * 1.1 - 0.1;
      this.rainZ[i] = Math.pow(Math.random(), 1.3);
    }
    this.strikes = [];
    this.nextStrike = 0;
    this.splashes = [];

    // Cinta (Love)
    this.hearts = [];
    this.sparkles = [];
    this.rings = [];
    this.heartAcc = 0;
    this.heartAcc2 = 0;
    this.bokeh = Array.from({ length: 18 }, () => [Math.random(), Math.random(), Math.random(), Math.random()]);

    // Disko
    this.slon = Array.from({ length: 50 }, () => Math.random() * Math.PI * 2);
    this.slat = Array.from({ length: 50 }, () => Math.random());

    // Aura Api (112 x 64 -> hanya 7.168 piksel, sangat cepat <0.3ms & otomatis lembut saat di-upscale!)
    this.fw = 112;
    this.fh = 64;
    this.noise1 = null;
    this.noise2 = null;
    this.fireCanvas = document.createElement('canvas');
    this.fireCtx = this.fireCanvas.getContext('2d');
    this.fireImg = null;
    this.fireBody = new Float32Array(this.fw * this.fh);
    this.fireHoriz = new Float32Array(this.fw * this.fh);
    this.fireRise = new Float32Array(this.fw * this.fh);
    this.embers = [];
    this.auraRings = [];
    this.bodyCenter = null;

    // Reaksi Emoji Gaya iPhone (Jempol 👍 & Jari Tengah 🖕)
    this.reactions = {
      jempol: { popT: 0, items: [], sparks: [], acc: 0, centers: [] },
      tengah: { popT: 0, items: [], sparks: [], acc: 0, centers: [] },
    };
  }

  ingestHands(raw) {
    const now = performance.now() / 1000;
    const dtAi = Math.max(0.02, Math.min(0.25, now - (this.prevAiTime || now - 0.06)));
    this.prevAiTime = now;

    if (raw.length === 0) {
      this.targetHandsNorm = [];
      this.smoothHandsNorm = [];
      this.handSpeeds = [];
      this.prevAiHands = [];
      return;
    }

    // Urutkan / cocokkan dengan posisi tangan sebelumnya berdasarkan jarak pergelangan supaya tidak pernah lompat!
    const matchedSmooth = [];
    const speeds = [];
    const usedPrev = new Set();

    for (const h of raw) {
      let bestIdx = -1;
      let bestD = 0.35;
      for (let i = 0; i < this.prevAiHands.length; i++) {
        if (usedPrev.has(i)) continue;
        const d0 = Math.hypot(h[0][0] - this.prevAiHands[i][0][0], h[0][1] - this.prevAiHands[i][0][1]);
        if (d0 < bestD) {
          bestD = d0;
          bestIdx = i;
        }
      }
      if (bestIdx >= 0) {
        usedPrev.add(bestIdx);
        const prevH = this.prevAiHands[bestIdx];
        const hs = Math.max(0.04, Math.hypot(h[0][0] - h[9][0], h[0][1] - h[9][1]));
        // Kecepatan rata-rata pergelangan + ujung telunjuk + ujung jempol relatif terhadap ukuran tangan
        const v0 = Math.hypot(h[0][0] - prevH[0][0], h[0][1] - prevH[0][1]);
        const v4 = Math.hypot(h[4][0] - prevH[4][0], h[4][1] - prevH[4][1]);
        const v8 = Math.hypot(h[8][0] - prevH[8][0], h[8][1] - prevH[8][1]);
        const spd = ((v0 + v4 + v8) / 3 / dtAi) / hs;
        speeds.push(spd);
        const prevSmooth = this.smoothHandsNorm[bestIdx];
        matchedSmooth.push(prevSmooth ? prevSmooth : h.map((pt) => [pt[0], pt[1]]));
      } else {
        speeds.push(0);
        matchedSmooth.push(h.map((pt) => [pt[0], pt[1]]));
      }
    }

    this.prevAiHands = raw.map((h) => h.map((pt) => [pt[0], pt[1]]));
    this.targetHandsNorm = raw;
    this.smoothHandsNorm = matchedSmooth;
    this.handSpeeds = speeds;
  }

  ingestMask(raw, mw, mh) {
    if (this.maskCanvas.width !== mw || this.maskCanvas.height !== mh || !this.maskImgData) {
      this.maskCanvas.width = mw;
      this.maskCanvas.height = mh;
      this.maskSmall = new Float32Array(mw * mh);
      this.maskImgData = this.maskCtx.createImageData(mw, mh);
      const d = this.maskImgData.data;
      for (let i = 0; i < d.length; i += 4) {
        d[i] = 255;
        d[i + 1] = 255;
        d[i + 2] = 255;
      }
    }
    this.maskW = mw;
    this.maskH = mh;
    const d = this.maskImgData.data;
    const ms = this.maskSmall;
    for (let i = 0; i < raw.length; i++) {
      const sm = ms[i] * 0.3 + (raw[i] === 0 ? 0.7 : 0);
      ms[i] = sm;
      d[i * 4 + 3] = (sm * 255) | 0;
    }
    this.maskCtx.putImageData(this.maskImgData, 0, 0);
    this.hasMask = true;
  }

  // Fallback jika tanpa Worker
  runHandDetection(video, vw, vh) {
    if (!handLandmarker || video.readyState < 2) return;
    const aw = AI_WIDTH;
    const ah = Math.max(90, Math.round((vh * aw) / vw));
    if (this.aiCanvas.width !== aw || this.aiCanvas.height !== ah) {
      this.aiCanvas.width = aw;
      this.aiCanvas.height = ah;
    }
    this.aiCtx.drawImage(video, 0, 0, aw, ah);
    const res = handLandmarker.detectForVideo(this.aiCanvas, nextHandTs());
    this.ingestHands((res.landmarks || []).map((lms) => lms.map((lm) => [lm.x, lm.y])));
  }

  // Fallback jika tanpa Worker
  runSegmentation(video, vw, vh) {
    if (!imageSegmenter || video.readyState < 2) return;
    const sw = SEG_WIDTH;
    const sh = Math.max(64, Math.round((vh * sw) / vw));
    if (this.segInCanvas.width !== sw || this.segInCanvas.height !== sh) {
      this.segInCanvas.width = sw;
      this.segInCanvas.height = sh;
    }
    this.segInCtx.drawImage(video, 0, 0, sw, sh);
    imageSegmenter.segmentForVideo(this.segInCanvas, nextSegTs(), (res) => {
      if (!res || !res.categoryMask) return;
      this.ingestMask(res.categoryMask.getAsUint8Array(), res.categoryMask.width, res.categoryMask.height);
    });
  }

  // Interpolasi koordinat tangan 30 FPS penuh di antara update AI
  getInterpolatedHands(w, h, dt) {
    const tgt = this.targetHandsNorm;
    if (!tgt.length) return [];
    const alpha = Math.min(1, dt * 22);
    const out = [];
    for (let hi = 0; hi < tgt.length; hi++) {
      const th = tgt[hi];
      let sh = this.smoothHandsNorm[hi];
      if (!sh || sh.length !== th.length) {
        sh = th.map((pt) => [pt[0], pt[1]]);
        this.smoothHandsNorm[hi] = sh;
      }
      const scaled = new Array(21);
      for (let k = 0; k < 21; k++) {
        sh[k][0] += (th[k][0] - sh[k][0]) * alpha;
        sh[k][1] += (th[k][1] - sh[k][1]) * alpha;
        scaled[k] = [sh[k][0] * w, sh[k][1] * h];
      }
      out.push(scaled);
    }
    return out;
  }

  decideScene(info) {
    const hands = info.map((x) => x.p);
    if (info.length >= 2) {
      const maxSpd = Math.max(info[0].spd || 0, info[1].spd || 0);
      const hh = detectTwoHandHeart(hands[0], hands[1], info[0].up, info[1].up, maxSpd);
      if (hh) return { cand: 'cinta', isMax: true, ps: hands.slice(0, 2), heart: hh };
      if (info[0].g === 'telapak' && info[1].g === 'telapak') {
        return { cand: 'aura', isMax: false, ps: hands.slice(0, 2), heart: null };
      }
    }
    const found = {};
    for (const item of info) {
      const e = GESTUR_MAP[item.g];
      if (e) {
        if (!found[e]) found[e] = [];
        found[e].push(item.p);
      }
    }
    const keys = Object.keys(found);
    if (!keys.length) return { cand: null, isMax: false, ps: [], heart: null };
    const e = this.active && found[this.active] ? this.active : keys[0];
    return { cand: e, isMax: found[e].length >= 2, ps: found[e], heart: null };
  }

  updateGestures(hands, now, dt) {
    this.clock += dt;
    const info = hands.map((p, idx) => {
      const up = fingersUp(p);
      const spd = this.handSpeeds[idx] || 0;
      return { p, up, spd, g: classifyHand(p, up, spd) };
    });
    const { cand, isMax, ps, heart } = this.decideScene(info);

    if (cand !== this.cand) {
      this.cand = cand;
      this.candT = now;
    }
    if (cand) {
      this.anchor[cand] = ps;
      if (heart) this.heart = heart;
    }
    const holdTime = cand === 'cinta' ? TAHAN_LOVE : TAHAN;
    if (cand && now - this.candT >= holdTime) {
      if (cand !== this.active) {
        this.active = cand;
        this.maxOn = false;
        this.maxT = null;
        if (cand === 'badai') this.nextStrike = now + 0.3;
        if (cand === 'aura') this.charge = 0;
        if (cand === 'jempol' || cand === 'tengah') {
          this.reactions[cand].popT = now;
          // Burst kembang api kecil khas iPhone Reaction saat balon muncul!
          this.spawnReactionBurst(cand, ps, now);
        }
      }
      this.seen = now;
    }
    if (this.active && now - this.seen > LEPAS) {
      this.active = null;
      this.maxOn = false;
    }

    let wantMax = false;
    if (this.active === 'aura') {
      this.charge = cand === 'aura' ? this.charge + dt : Math.max(0, this.charge - dt * 1.5);
      wantMax = this.charge >= AURA_MAX;
    } else {
      this.charge = Math.max(0, this.charge - dt * 2);
      wantMax = Boolean(this.active && cand === this.active && isMax);
    }

    if (wantMax) {
      this.maxSeen = now;
      if (this.maxT === null) this.maxT = now;
      if (!this.maxOn && (this.active === 'aura' || now - this.maxT >= 0.18)) {
        this.maxOn = true;
        this.shake = Math.max(this.shake, 0.5);
        if (this.active === 'aura' && this.bodyCenter) {
          this.auraRings.push({ c: this.bodyCenter.slice(), t0: now });
        }
      }
    } else {
      this.maxT = null;
      if (this.maxOn && now - this.maxSeen > LEPAS) {
        this.maxOn = false;
      }
    }

    for (const e of EFEK_LIST) {
      const tgt = e === this.active ? 1 : 0;
      const rate = tgt > this.lv[e] ? 4.5 : this.active === null ? 1.8 : 5.5;
      this.lv[e] += (tgt - this.lv[e]) * Math.min(1, dt * rate);
      if (this.lv[e] < 0.015 && tgt === 0) this.lv[e] = 0;
      const mt = e === this.active && this.maxOn ? 1 : 0;
      this.mx[e] += (mt - this.mx[e]) * Math.min(1, dt * 3.2);
    }
  }

  hasAnyEffect() {
    return (
      this.lv.badai > 0 ||
      this.lv.cinta > 0 ||
      this.lv.disko > 0 ||
      this.lv.aura > 0 ||
      this.lv.tengah > 0 ||
      this.lv.jempol > 0
    );
  }

  needsBodyMask() {
    return this.lv.badai > 0 || this.lv.disko > 0 || this.lv.aura > 0;
  }

  isBodyAt(u, v) {
    if (!this.hasMask || !this.maskSmall) return false;
    const x = Math.max(0, Math.min(this.maskW - 1, (u * this.maskW) | 0));
    const y = Math.max(0, Math.min(this.maskH - 1, (v * this.maskH) | 0));
    return this.maskSmall[y * this.maskW + x] > 0.5;
  }

  // --------------------- 1. Efek Hujan Petir (Batch Draw = Super Cepat) ---------------------
  renderBadai(bg, fg, w2, h2, w, h, k, now, dt, state) {
    const lv = this.lv.badai;
    const mx = this.mx.badai;
    const on = this.active === 'badai';
    const hands = this.anchor.badai || [];
    const S = h / 720;
    const n = Math.min(this.rainU.length, Math.floor(200 * (1 + 0.8 * mx)));
    const wind = 0.1 + 0.05 * Math.sin(now * 0.7) + 0.08 * mx;

    const sky = bg.createLinearGradient(0, 0, 0, h2 * 0.55);
    sky.addColorStop(0, `rgba(22,30,48,${(0.65 * lv).toFixed(3)})`);
    sky.addColorStop(1, 'rgba(22,30,48,0)');
    bg.fillStyle = sky;
    bg.fillRect(0, 0, w2, h2 * 0.55);

    // Gabungkan ratusan tetes hujan menjadi 2 batch stroke saja (1 belakang, 1 depan)
    bg.save();
    fg.save();
    bg.lineCap = 'round';
    fg.lineCap = 'round';
    bg.strokeStyle = `rgba(185,215,255,${(0.36 * lv).toFixed(3)})`;
    bg.lineWidth = 1.1;
    fg.strokeStyle = `rgba(205,228,255,${(0.58 * lv).toFixed(3)})`;
    fg.lineWidth = Math.max(1.3, 1.9 * S);
    bg.beginPath();
    fg.beginPath();

    for (let i = 0; i < n; i++) {
      const z = this.rainZ[i];
      const sp = (1.05 + 1.7 * z) * (1 + 0.3 * mx);
      this.rainV[i] += sp * dt;
      this.rainU[i] += sp * dt * wind * (h / w);

      const u = this.rainU[i];
      const v = this.rainV[i];
      const near = z > 0.75;
      const hitBody = near && v > 0.12 && v < 0.98 && this.isBodyAt(u, v);
      const hitFloor = near && v >= 0.985;

      if (on && (hitBody || hitFloor) && this.splashes.length < 130) {
        const hx = u * w;
        const hy = Math.min(v, 0.985) * h;
        this.splashes.push({
          x: hx,
          y: hy,
          vx: randGauss() * 95 * S,
          vy: -rand(110, 280) * S,
          age: 0,
        });
      }

      if (v > 1.03 || hitBody || hitFloor) {
        if (on) {
          this.rainV[i] = -Math.random() * 0.15;
          this.rainU[i] = Math.random() * 1.25 - 0.22;
        }
      }
      if (this.rainU[i] > 1.08) this.rainU[i] -= 1.25;

      if (this.rainV[i] > -0.05 && this.rainV[i] <= 1.04) {
        const L = (0.026 + 0.068 * z) * (1 + 0.38 * mx);
        if (near) {
          const x1 = this.rainU[i] * w;
          const y1 = this.rainV[i] * h;
          fg.moveTo(x1 - L * h * wind, y1 - L * h);
          fg.lineTo(x1, y1);
        } else {
          const x1 = this.rainU[i] * w2;
          const y1 = this.rainV[i] * h2;
          bg.moveTo(x1 - L * h2 * wind, y1 - L * h2);
          bg.lineTo(x1, y1);
        }
      }
    }
    bg.stroke();
    fg.stroke();

    // Batch gambar percikan air
    const keepSp = [];
    fg.strokeStyle = rgba([210, 230, 255], 0.75 * lv);
    fg.lineWidth = Math.max(1, 1.3 * S);
    fg.beginPath();
    for (const sp of this.splashes) {
      sp.age += dt;
      if (sp.age >= 0.25) continue;
      sp.vy += 1450 * S * dt;
      sp.x += sp.vx * dt;
      sp.y += sp.vy * dt;
      keepSp.push(sp);
      fg.moveTo(sp.x, sp.y);
      fg.lineTo(sp.x - sp.vx * 0.013, sp.y - sp.vy * 0.013);
    }
    fg.stroke();
    this.splashes = keepSp;
    bg.restore();
    fg.restore();

    // Sambaran petir
    if (on && lv > 0.65 && now >= this.nextStrike) {
      this.nextStrike = now + rand(1.2, 3.2) / (1 + 1.4 * mx);
      const thumbs = hands.map((p) => p[4]);
      const front = thumbs.length > 0 && Math.random() < 0.35 + 0.35 * mx;
      let x0 = rand(0.1, 0.9) * w;
      let target;
      if (front) {
        target = thumbs[Math.floor(Math.random() * thumbs.length)];
        x0 = Math.max(0.05 * w, Math.min(0.95 * w, target[0] + rand(-0.22, 0.22) * w));
      } else {
        target = [Math.max(0, Math.min(w, x0 + rand(-0.22, 0.22) * w)), rand(0.52, 0.95) * h];
      }
      const scale = front ? 1 : k;
      const bolts = makeBolt([x0 * scale, -0.03 * h * scale], [target[0] * scale, target[1] * scale], 0.24, 4, 2);
      this.strikes.push({ t0: now, bolts, front, target });
      if (front || mx > 0.5) {
        this.shake = Math.max(this.shake, front ? 0.5 : 0.3);
      }
    }

    const keepSt = [];
    for (const st of this.strikes) {
      const age = now - st.t0;
      if (age > 0.56) continue;
      keepSt.push(st);
      const f = flicker(age);
      if (st.front) {
        drawBolts(fg, st.bolts, [130, 185, 255], [240, 248, 255], f * lv, Math.max(5, w / 100), Math.max(1.6, w / 380));
      } else {
        drawBolts(bg, st.bolts, [130, 185, 255], [240, 248, 255], f * lv, Math.max(3, w2 / 95), Math.max(1.2, w2 / 340));
      }
      state.flashBg += 0.52 * f * lv;
      state.flashAll += 0.13 * f * lv;
    }
    this.strikes = keepSt;
  }

  // --------------------- 2. Efek Love (Cinta) ---------------------
  popHeart(hr, now) {
    const col = HEART_COLORS[hr.v % 5];
    for (let i = 0; i < 6; i++) {
      const a = (i * Math.PI * 2) / 6 + rand(-0.3, 0.3);
      const spd = rand(0.6, 1.3) * hr.size * 3;
      this.sparkles.push({
        x: hr.x,
        y: hr.y,
        vx: Math.cos(a) * spd,
        vy: Math.sin(a) * spd,
        t0: now,
        life: 0.42,
        col,
      });
    }
    this.rings.push({ x: hr.x, y: hr.y, t0: now, r: hr.size * 0.5 });
  }

  renderCinta(bg, fg, w2, h2, w, h, k, now, dt) {
    const lv = this.lv.cinta;
    const mx = this.mx.cinta;
    const on = this.active === 'cinta';
    const hands = this.anchor.cinta || [];
    const S = h / 720;
    const sprites = getHeartSprites();

    if (on && lv > 0.2) {
      if (mx < 0.5) {
        const srcs = hands.map((p) => ({
          x: (p[4][0] + p[8][0]) * 0.5,
          y: (p[4][1] + p[8][1]) * 0.5 - 0.15 * hsize(p),
        }));
        this.heartAcc += dt * 10 * srcs.length;
        while (this.heartAcc >= 1 && srcs.length) {
          this.heartAcc -= 1;
          const src = srcs[Math.floor(Math.random() * srcs.length)];
          this.hearts.push({
            x: src.x,
            y: src.y,
            vx: randGauss() * 70 * S,
            vy: -rand(170, 310) * S,
            size: rand(0.052, 0.095) * h,
            ang: randGauss() * 0.22,
            spin: randGauss() * 0.55,
            v: Math.floor(Math.random() * 10),
            t0: now,
            life: rand(1.8, 3.0),
            mode: 0,
            ph: rand(0, 6.28),
          });
        }
      } else if (this.heart) {
        const [cx, cy] = this.heart.center;
        this.heartAcc += dt * 26;
        while (this.heartAcc >= 1) {
          this.heartAcc -= 1;
          const a = rand(0, Math.PI * 2);
          const spd = rand(350, 860) * S;
          this.hearts.push({
            x: cx,
            y: cy,
            vx: Math.cos(a) * spd,
            vy: Math.sin(a) * spd - 140 * S,
            size: rand(0.048, 0.115) * h,
            ang: randGauss() * 0.28,
            spin: randGauss() * 1.1,
            v: Math.floor(Math.random() * 10),
            t0: now,
            life: rand(1.4, 2.4),
            mode: 1,
            ph: rand(0, 6.28),
          });
        }
        this.heartAcc2 += dt * 7;
        while (this.heartAcc2 >= 1) {
          this.heartAcc2 -= 1;
          this.hearts.push({
            x: rand(0, w),
            y: -0.08 * h,
            vx: randGauss() * 30 * S,
            vy: rand(150, 250) * S,
            size: rand(0.042, 0.088) * h,
            ang: randGauss() * 0.25,
            spin: randGauss() * 0.7,
            v: Math.floor(Math.random() * 10),
            t0: now,
            life: 6.0,
            mode: 2,
            ph: rand(0, 6.28),
          });
        }
      }
    }

    // Bokeh & sinar lembut di resolusi separuh (w2 x h2)
    bg.save();
    if (mx > 0.02 && this.heart) {
      const cx = this.heart.center[0] * k;
      const cy = this.heart.center[1] * k;
      const R = Math.hypot(w2, h2);
      bg.fillStyle = rgba([255, 115, 195], 0.17 * lv * mx);
      bg.beginPath();
      for (let i = 0; i < 12; i++) {
        const a0 = now * 0.4 + (i * Math.PI * 2) / 12;
        bg.moveTo(cx, cy);
        bg.lineTo(cx + Math.cos(a0 - 0.07) * R, cy + Math.sin(a0 - 0.07) * R);
        bg.lineTo(cx + Math.cos(a0 + 0.07) * R, cy + Math.sin(a0 + 0.07) * R);
      }
      bg.fill();
    }
    for (const [bu, bv, br, ph] of this.bokeh) {
      const y = (((bv - now * 0.03 * (0.5 + br)) % 1.2 + 1.2) % 1.2 - 0.1) * h2;
      const x = (bu + 0.03 * Math.sin(now * 0.5 + ph * 6)) * w2;
      bg.fillStyle = rgba(ph < 0.5 ? [255, 115, 200] : [220, 135, 255], 0.15 * lv);
      bg.beginPath();
      bg.arc(x, y, (0.02 + 0.045 * br) * h2, 0, Math.PI * 2);
      bg.fill();
    }
    bg.restore();

    const keepH = [];
    for (const hr of this.hearts) {
      const age = now - hr.t0;
      if (hr.mode === 0) {
        hr.vx *= Math.exp(-dt * 0.8);
        hr.x += hr.vx * dt + Math.cos(age * 3 + hr.ph) * 45 * S * dt;
        hr.y += hr.vy * dt;
      } else if (hr.mode === 1) {
        const dmp = Math.exp(-dt * 2.4);
        hr.vx *= dmp;
        hr.vy = hr.vy * dmp - 90 * S * dt;
        hr.x += hr.vx * dt;
        hr.y += hr.vy * dt;
      } else {
        hr.x += (hr.vx + Math.sin(age * 2 + hr.ph) * 50 * S) * dt;
        hr.y += hr.vy * dt;
      }
      hr.ang += hr.spin * dt;
      const off = hr.y > h * 1.15 || hr.y < -0.3 * h || hr.x < -0.2 * w || hr.x > 1.2 * w;
      if (age > hr.life && !off) {
        this.popHeart(hr, now);
      } else if (!off) {
        keepH.push(hr);
      }
    }
    while (keepH.length > 65) {
      this.popHeart(keepH.shift(), now);
    }
    this.hearts = keepH;

    fg.save();
    if (mx > 0.02 && this.heart) {
      const [cx, cy] = this.heart.center;
      const p = now % 0.9;
      const beat = Math.exp(-Math.pow(p / 0.06, 2)) + 0.6 * Math.exp(-Math.pow((p - 0.22) / 0.06, 2));
      const bs = this.heart.size * 2.1 * (1 + 0.12 * beat) * (0.4 + 0.6 * mx);
      fg.globalAlpha = Math.min(1, lv * mx);
      fg.drawImage(sprites[10], cx - bs * 0.5, cy - bs * 0.5, bs, bs);
    }

    fg.globalAlpha = Math.min(1, lv);
    for (const hr of this.hearts) {
      const age = now - hr.t0;
      const u = Math.min(1, age / 0.22);
      const g = 1 + 2.7 * Math.pow(u - 1, 3) + 1.7 * Math.pow(u - 1, 2);
      const sz = hr.size * Math.max(0.15, g);
      fg.setTransform(Math.cos(hr.ang), Math.sin(hr.ang), -Math.sin(hr.ang), Math.cos(hr.ang), hr.x, hr.y);
      fg.drawImage(sprites[hr.v], -sz * 0.5, -sz * 0.5, sz, sz);
    }
    fg.setTransform(1, 0, 0, 1, 0, 0);

    const keepSp = [];
    for (const sp of this.sparkles) {
      const e = (now - sp.t0) / sp.life;
      if (e >= 1) continue;
      keepSp.push(sp);
      sp.x += sp.vx * dt;
      sp.y += sp.vy * dt;
      sp.vx *= Math.exp(-dt * 4);
      sp.vy *= Math.exp(-dt * 4);
      const r = Math.max(2, 0.012 * h * (1 - e));
      fg.strokeStyle = rgba(sp.col, (1 - e) * lv);
      fg.lineWidth = 1.5;
      fg.beginPath();
      fg.moveTo(sp.x - r, sp.y);
      fg.lineTo(sp.x + r, sp.y);
      fg.moveTo(sp.x, sp.y - r);
      fg.lineTo(sp.x, sp.y + r);
      fg.stroke();
    }
    this.sparkles = keepSp.slice(-180);

    const keepRg = [];
    for (const rg of this.rings) {
      const e = (now - rg.t0) / 0.3;
      if (e >= 1) continue;
      keepRg.push(rg);
      fg.strokeStyle = rgba([255, 195, 235], (1 - e) * lv);
      fg.lineWidth = Math.max(1, 2.5 * (1 - e));
      fg.beginPath();
      fg.arc(rg.x, rg.y, rg.r * (0.6 + 1.2 * e), 0, Math.PI * 2);
      fg.stroke();
    }
    this.rings = keepRg;
    fg.restore();
  }

  // --------------------- 3. Efek Disco (Metal) ---------------------
  renderDisko(bg, fg, w2, h2, w, h, now, state) {
    const lv = this.lv.disko;
    const mx = this.mx.disko;
    const hands = this.anchor.disko || [];
    const beat = (this.clock * BPM) / 60;
    const ph = beat % 1;
    const bar = Math.floor(beat / 4);
    const kick = Math.exp(-ph * 5);
    const R2 = Math.hypot(w2, h2) * 1.5;
    const R = Math.hypot(w, h) * 1.5;
    const gw2 = Math.max(3, w2 / 90);
    const gw = Math.max(5, w / 95);
    const colMain = DISCO_PAL[bar % DISCO_PAL.length];
    const colAlt = DISCO_PAL[(bar + 2) % DISCO_PAL.length];

    // Latar belakang di resolusi separuh (w2 x h2) -> sangat ringan & glow natural saat di-upscale!
    bg.save();
    bg.globalCompositeOperation = 'lighter';
    const hazeGrad = bg.createLinearGradient(0, h2 * 0.3, 0, h2);
    hazeGrad.addColorStop(0, 'rgba(0,0,0,0)');
    hazeGrad.addColorStop(
      1,
      rgba(
        [colMain[0] * 0.6 + colAlt[0] * 0.4, colMain[1] * 0.6 + colAlt[1] * 0.4, colMain[2] * 0.6 + colAlt[2] * 0.4],
        (0.22 + 0.14 * kick) * lv
      )
    );
    bg.fillStyle = hazeGrad;
    bg.fillRect(0, h2 * 0.3, w2, h2 * 0.7);

    const emitters = [
      [0.04, 0.0],
      [0.96, 0.0],
      [0.3, -0.02],
      [0.7, -0.02],
    ];
    if (mx > 0.5) emitters.push([0.0, 1.0], [1.0, 1.0]);
    const mode = bar % 4;
    bg.lineCap = 'round';

    emitters.forEach(([ex, ey], ei) => {
      const ox = ex * w2;
      const oy = ey * h2;
      const base = Math.atan2(h2 * (ey < 0.5 ? 0.62 : 0.3) - oy, w2 * 0.5 - ox);
      const nb = mx > 0.5 ? 7 : 5;
      const spread = ((6 + 5 * Math.sin((beat * Math.PI) / 8 + ei)) * Math.PI) / 180;
      const sweep = ((32 * Math.PI) / 180) * Math.sin((beat * Math.PI) / 4 + ei * 1.7);
      const col = DISCO_PAL[(ei + bar) % DISCO_PAL.length];

      bg.strokeStyle = rgba(col, 0.25 * lv * (0.7 + 0.3 * kick));
      bg.lineWidth = gw2;
      bg.beginPath();
      for (let j = 0; j < nb; j++) {
        if (mode === 1 && Math.floor(beat * 4) % nb !== j) continue;
        if (mode === 3 && j % 2 !== Math.floor(beat) % 2) continue;
        const a = base + sweep + (j - (nb - 1) / 2) * spread;
        bg.moveTo(ox, oy);
        bg.lineTo(ox + Math.cos(a) * R2, oy + Math.sin(a) * R2);
      }
      bg.stroke();

      bg.strokeStyle = rgba(col, 0.9 * lv);
      bg.lineWidth = 1.2;
      bg.stroke();
    });

    // Bola disko
    const cx = w2 * 0.5;
    const cy = h2 * 0.14;
    const Rb = h2 * 0.092;
    bg.globalCompositeOperation = 'source-over';
    bg.strokeStyle = rgba([150, 150, 160], lv);
    bg.lineWidth = 1.2;
    bg.beginPath();
    bg.moveTo(cx, 0);
    bg.lineTo(cx, cy - Rb);
    bg.stroke();

    bg.fillStyle = rgba([32, 34, 42], lv);
    bg.beginPath();
    bg.arc(cx, cy, Rb, 0, Math.PI * 2);
    bg.fill();

    const rot = beat * 0.5;
    const q = Math.floor(beat * 4);
    for (let i = 0; i < 8; i++) {
      const lat = -Math.PI / 2 + ((i + 0.5) * Math.PI) / 8;
      const cl = Math.cos(lat);
      for (let j = 0; j < 18; j++) {
        const lon = (j * Math.PI * 2) / 18 + rot;
        const cz = Math.cos(lon);
        if (cz <= 0.1) continue;
        const x = cx + Rb * cl * Math.sin(lon);
        const y = cy + Rb * Math.sin(lat);
        const r = Math.max(1, Rb * 0.085 * Math.sqrt(cl * cz));
        const sparkle = (i * 7 + j * 13 + q) % 6 === 0;
        const light = (0.25 + 0.75 * cz) * (sparkle ? 1.0 : 0.42);
        bg.fillStyle = rgba(sparkle ? [255, 255, 255] : colMain, light * lv * (0.7 + 0.3 * kick));
        bg.fillRect(x - r, y - r, r * 2, r * 2);
      }
    }
    bg.restore();

    // Laser dari ujung jari Metal di depan
    fg.save();
    fg.globalCompositeOperation = 'lighter';
    fg.lineCap = 'round';

    const tips = [];
    hands.forEach((p, hi) => {
      tips.push({ tip: p[8], pip: p[6], hi });
      tips.push({ tip: p[20], pip: p[18], hi });
    });

    tips.forEach(({ tip, pip }, ti) => {
      const a0 = Math.atan2(tip[1] - pip[1], tip[0] - pip[0]);
      const nb = mx > 0.5 ? 3 : 1;
      const col = DISCO_PAL[(bar + ti * 2 + 1) % DISCO_PAL.length];
      fg.strokeStyle = rgba(col, 0.35 * lv);
      fg.lineWidth = gw * 1.05;
      fg.beginPath();
      for (let j = 0; j < nb; j++) {
        const a = a0 + ((j - (nb - 1) / 2) * 10 * Math.PI) / 180 + 0.15 * Math.sin((beat * Math.PI) / 2 + ti);
        fg.moveTo(tip[0], tip[1]);
        fg.lineTo(tip[0] + Math.cos(a) * R, tip[1] + Math.sin(a) * R);
      }
      fg.stroke();

      fg.strokeStyle = rgba([255, 255, 255], 0.92 * lv);
      fg.lineWidth = 2.0;
      fg.stroke();

      fg.fillStyle = rgba([255, 255, 255], 0.95 * lv);
      fg.beginPath();
      fg.arc(tip[0], tip[1], Math.max(3, 0.011 * h), 0, Math.PI * 2);
      fg.fill();
    });

    if (mx > 0.5 && hands.length >= 2) {
      const [ha, hb] = hands;
      for (const [i, j] of [[8, 8], [20, 20], [8, 20], [20, 8]]) {
        const col = DISCO_PAL[(bar + i + j) % DISCO_PAL.length];
        fg.strokeStyle = rgba(col, 0.38 * lv);
        fg.lineWidth = gw;
        fg.beginPath();
        fg.moveTo(ha[i][0], ha[i][1]);
        fg.lineTo(hb[j][0], hb[j][1]);
        fg.stroke();
        fg.strokeStyle = rgba([255, 255, 255], 0.9 * lv);
        fg.lineWidth = 1.8;
        fg.stroke();
      }
    }

    const dotR = Math.max(2, w * 0.004);
    fg.fillStyle = rgba([235, 238, 255], 0.45 * lv);
    fg.beginPath();
    for (let i = 0; i < this.slon.length; i++) {
      const lon = this.slon[i] + rot;
      if (Math.cos(lon) <= 0.15) continue;
      const x = (0.5 + 0.8 * Math.sin(lon)) * w;
      const y = (0.2 + 0.8 * this.slat[i]) * h;
      fg.moveTo(x + dotR, y);
      fg.arc(x, y, dotR, 0, Math.PI * 2);
    }
    fg.fill();
    fg.restore();

    state.tintCol = colMain;
    state.tintAmt = Math.max(state.tintAmt, 0.08 * kick * lv);
    if (mx > 0.5 && (mode === 0 || mode === 2) && ph < 0.06) {
      state.flashAll += 0.25 * lv * mx;
    }
  }

  // --------------------- 4. Efek Aura Api (Tanpa CSS Blur Lambat!) ---------------------
  renderAura(bg, fg, w2, h2, w, h, k, now, dt) {
    const lv = this.lv.aura;
    const mx = this.mx.aura;
    const on = this.active === 'aura';
    const hands = this.anchor.aura || [];
    const ck = Math.min(1, this.charge / AURA_MAX);

    const fw = this.fw;
    const fh = this.fh;
    if (!this.noise1) {
      this.noise1 = makeSeamlessNoise(fw, fh, 7, 4);
      this.noise2 = makeSeamlessNoise(fw, fh, 13, 8);
      this.fireCanvas.width = fw;
      this.fireCanvas.height = fh;
      this.fireImg = this.fireCtx.createImageData(fw, fh);
    }

    const body = this.fireBody;
    body.fill(0);
    let hasBody = false;
    if (this.hasMask && this.maskSmall) {
      const mw = this.maskW, mh = this.maskH, ms = this.maskSmall;
      for (let y = 0; y < fh; y++) {
        const my = ((y * mh) / fh) | 0;
        const mRow = my * mw;
        const fRow = y * fw;
        for (let x = 0; x < fw; x++) {
          const v = ms[mRow + (((x * mw) / fw) | 0)];
          body[fRow + x] = v;
          if (v > 0.35) hasBody = true;
        }
      }
    }
    if (!hasBody && hands.length) {
      for (const p of hands) {
        const [px, py] = palmCenter(p);
        const rad = (hsize(p) * 0.9 * fw) / w;
        const cx = (px / w) * fw;
        const cy = (py / h) * fh;
        const y0 = Math.max(0, (cy - rad * 1.4) | 0);
        const y1 = Math.min(fh, (cy + rad * 1.4) | 0);
        const x0 = Math.max(0, (cx - rad * 1.4) | 0);
        const x1 = Math.min(fw, (cx + rad * 1.4) | 0);
        for (let y = y0; y < y1; y++) {
          for (let x = x0; x < x1; x++) {
            const d = Math.hypot(x - cx, y - cy) / Math.max(1, rad);
            if (d < 1) body[y * fw + x] = Math.max(body[y * fw + x], 1 - d);
          }
        }
      }
    }

    const horiz = this.fireHoriz;
    const radX = Math.max(2, Math.round(fw * 0.025 * (1 + 0.7 * ck + 0.4 * mx)));
    const invR = 1 / (radX + 1);
    for (let y = 0; y < fh; y++) {
      const row = y * fw;
      for (let x = 0; x < fw; x++) {
        let m = 0;
        const x0 = x > radX ? x - radX : 0;
        const x1 = x + radX < fw ? x + radX : fw - 1;
        for (let xi = x0; xi <= x1; xi++) {
          const val = body[row + xi] * (1 - Math.abs(xi - x) * invR);
          if (val > m) m = val;
        }
        horiz[row + x] = m;
      }
    }

    const rise = this.fireRise;
    const decay = Math.exp(-1 / Math.max(2.5, fh * (0.09 + 0.16 * ck + 0.1 * mx)));
    for (let x = 0; x < fw; x++) {
      let carry = 0;
      for (let y = fh - 1; y >= 0; y--) {
        const idx = y * fw + x;
        const hv = horiz[idx];
        carry = hv > carry * decay ? hv : carry * decay;
        rise[idx] = carry;
      }
    }

    const sh1 = Math.floor(now * fh * 0.85) % fh;
    const sh2 = Math.floor(now * fh * 1.75) % fh;
    const out = this.fireImg.data;
    const edgePts = [];
    let sumX = 0, sumY = 0, cntC = 0;
    const gain = 4.3 + 2.1 * ck + 1.1 * mx;

    for (let y = 0; y < fh; y++) {
      const r1 = ((y + sh1) % fh) * fw;
      const r2 = ((y + sh2) % fh) * fw;
      const row = y * fw;
      for (let x = 0; x < fw; x++) {
        const idx = row + x;
        const bVal = body[idx];
        if (bVal > 0.5 && y > 1 && x > 1 && x < fw - 2) {
          if (body[idx - 1] < 0.45 || body[idx + 1] < 0.45 || body[idx - fw] < 0.45) {
            edgePts.push([((x + 0.5) / fw) * w, ((y + 0.5) / fh) * h]);
          }
          sumX += x;
          sumY += y;
          cntC++;
        }

        const n = this.noise1[r1 + x] * 0.62 + this.noise2[r2 + x] * 0.38;
        let F = rise[idx] * (n * n) * gain - 0.12;
        if (F <= 0) {
          out[idx * 4 + 3] = 0;
          continue;
        }
        if (F > 1.45) F = 1.45;
        F *= lv;
        const li = Math.min(255, (F * 176) | 0) * 3;
        const p = idx * 4;
        out[p] = LUT_FIRE_ORANGE[li] * (1 - mx) + LUT_FIRE_BLUE[li] * mx;
        out[p + 1] = LUT_FIRE_ORANGE[li + 1] * (1 - mx) + LUT_FIRE_BLUE[li + 1] * mx;
        out[p + 2] = LUT_FIRE_ORANGE[li + 2] * (1 - mx) + LUT_FIRE_BLUE[li + 2] * mx;
        out[p + 3] = Math.min(255, F * 245) | 0;
      }
    }
    if (cntC > 0) {
      this.bodyCenter = [(sumX / cntC / fw) * w, (sumY / cntC / fh) * h];
    }

    // Upscale bilinear hardware dari 112x64 -> w2 x h2 otomatis menghasilkan efek pendar api halus tanpa CSS blur!
    this.fireCtx.putImageData(this.fireImg, 0, 0);
    bg.save();
    bg.globalCompositeOperation = 'lighter';
    bg.imageSmoothingEnabled = true;
    bg.drawImage(this.fireCanvas, 0, 0, w2, h2);
    bg.globalAlpha = 0.65;
    bg.drawImage(this.fireCanvas, -w2 * 0.015, -h2 * 0.02, w2 * 1.03, h2 * 1.03);
    bg.restore();

    if (on && edgePts.length) {
      const spawn = Math.min(5, Math.floor(dt * (36 + 70 * ck) + Math.random()));
      for (let i = 0; i < spawn; i++) {
        const pt = edgePts[Math.floor(Math.random() * edgePts.length)];
        this.embers.push({
          x: pt[0],
          y: pt[1],
          vx: randGauss() * 40,
          vy: -rand(150, 390) * (h / 720),
          t0: now,
          life: rand(0.5, 1.2),
          front: Math.random() < 0.35,
        });
      }
    }

    const ecol = [
      255 * (1 - mx) + 125 * mx,
      165 * (1 - mx) + 205 * mx,
      45 * (1 - mx) + 255 * mx,
    ];
    const keepEm = [];
    for (const em of this.embers) {
      const a = (now - em.t0) / em.life;
      if (a >= 1) continue;
      keepEm.push(em);
      em.x += (em.vx + Math.sin(now * 6 + em.t0 * 10) * 38) * dt;
      em.y += em.vy * dt;
      if (em.front) {
        fg.fillStyle = rgba(ecol, Math.min(1, 1.25 * (1 - a) * lv));
        fg.fillRect(em.x - 2, em.y - 2, 4, 4);
      } else {
        bg.fillStyle = rgba(ecol, Math.min(1, 1.25 * (1 - a) * lv));
        bg.fillRect(em.x * k - 1.5, em.y * k - 1.5, 3, 3);
      }
    }
    this.embers = keepEm.slice(-220);

    if (mx > 0.3 && edgePts.length > 12 && on) {
      const a = edgePts[Math.floor(Math.random() * edgePts.length)];
      const b = edgePts[Math.floor(Math.random() * edgePts.length)];
      const dd = dist(a, b);
      if (dd > 0.04 * h && dd < 0.22 * h) {
        drawBolts(bg, [{ pts: boltPath([a[0] * k, a[1] * k], [b[0] * k, b[1] * k], 0.35, 3), w: 1 }], [90, 180, 255], [240, 250, 255], lv * mx, 3, 1.2);
      }
    }

    fg.save();
    fg.globalCompositeOperation = 'lighter';
    if (on) {
      for (const p of hands) {
        const [px, py] = palmCenter(p);
        const s = hsize(p);
        const r = s * (0.28 + 0.32 * ck) * (1 + 0.08 * Math.sin(now * 20));
        const colp = mx < 0.5 ? [255, 165, 45] : [110, 200, 255];
        const g = fg.createRadialGradient(px, py, r * 0.1, px, py, r * 1.9);
        g.addColorStop(0, rgba([255, 255, 255], 0.85 * lv));
        g.addColorStop(0.35, rgba(colp, 0.55 * lv));
        g.addColorStop(1, 'rgba(0,0,0,0)');
        fg.fillStyle = g;
        fg.beginPath();
        fg.arc(px, py, r * 1.9, 0, Math.PI * 2);
        fg.fill();
      }
    }

    const keepRg = [];
    for (const rg of this.auraRings) {
      const e = (now - rg.t0) / 0.6;
      if (e >= 1) continue;
      keepRg.push(rg);
      fg.strokeStyle = rgba([170, 230, 255], (1 - e) * lv);
      fg.lineWidth = Math.max(1.5, 7 * (1 - e));
      fg.beginPath();
      fg.arc(rg.c[0], rg.c[1], h * (0.1 + 0.9 * e), 0, Math.PI * 2);
      fg.stroke();
    }
    this.auraRings = keepRg;
    fg.restore();
  }

  // --------------------- 5. Efek Reaksi Gaya iPhone (Thumbs Up 👍 & Jari Tengah 🖕) ---------------------
  spawnReactionBurst(kind, hands, now) {
    const st = this.reactions[kind];
    const cols =
      kind === 'jempol'
        ? [
            [70, 170, 255],
            [255, 215, 70],
            [120, 225, 255],
            [255, 255, 255],
          ]
        : [
            [255, 85, 105],
            [255, 175, 60],
            [255, 110, 200],
            [255, 255, 255],
          ];
    const tipIdx = kind === 'jempol' ? 4 : 12;
    for (const p of hands || []) {
      const s = hsize(p);
      const bx = p[tipIdx][0];
      const by = p[tipIdx][1] - s * 0.85;
      for (let i = 0; i < 14; i++) {
        const a = (i * Math.PI * 2) / 14 + rand(-0.18, 0.18);
        const spd = rand(180, 440) * (s / 110);
        st.sparks.push({
          x: bx,
          y: by,
          vx: Math.cos(a) * spd,
          vy: Math.sin(a) * spd - 40,
          r: rand(3.5, 7.5),
          t0: now,
          life: rand(0.45, 0.85),
          col: cols[i % cols.length],
        });
      }
    }
  }

  renderReactionEmoji(kind, fg, w, h, now, dt) {
    const lv = this.lv[kind];
    const mx = this.mx[kind];
    const on = this.active === kind;
    const hands = this.anchor[kind] || [];
    const st = this.reactions[kind];
    const spr = getReactionSprites();
    const mainSpr = kind === 'jempol' ? spr.jempolMain : spr.tengahMain;
    const miniSpr = kind === 'jempol' ? spr.jempolMini : spr.tengahMini;
    const bubSpr = kind === 'jempol' ? spr.jempolBubble : spr.tengahBubble;
    const tipIdx = kind === 'jempol' ? 4 : 12;
    const S = h / 720;

    // Haluskan posisi balon utama di atas ujung jari (4 = jempol, 12 = jari tengah) seperti reaksi FaceTime iOS
    while (st.centers.length < hands.length) {
      const p = hands[st.centers.length];
      const s = hsize(p);
      st.centers.push({ x: p[tipIdx][0], y: p[tipIdx][1] - s * 0.92, s });
    }
    if (hands.length > 0) {
      st.centers.length = hands.length;
      const follow = Math.min(1, dt * 16);
      for (let i = 0; i < hands.length; i++) {
        const p = hands[i];
        const s = hsize(p);
        const tx = p[tipIdx][0];
        const ty = Math.max(h * 0.12, p[tipIdx][1] - s * 0.92);
        st.centers[i].x += (tx - st.centers[i].x) * follow;
        st.centers[i].y += (ty - st.centers[i].y) * follow;
        st.centers[i].s += (s - st.centers[i].s) * follow;
      }
    }

    // Spawn gelembung emoji melayang ke atas (seperti reaksi tap/gesture iPhone)
    if (on && lv > 0.2 && st.centers.length > 0) {
      const rate = (mx > 0.5 ? 16 : 7.5) * st.centers.length;
      st.acc += dt * rate;
      while (st.acc >= 1) {
        st.acc -= 1;
        const c = st.centers[Math.floor(Math.random() * st.centers.length)];
        const isBubble = Math.random() < 0.42;
        st.items.push({
          x: c.x + randGauss() * c.s * (mx > 0.5 ? 0.85 : 0.45),
          y: c.y + rand(-0.15, 0.2) * c.s,
          vx: randGauss() * (mx > 0.5 ? 120 : 55) * S,
          vy: -rand(165, 330) * S * (1 + 0.25 * mx),
          size: rand(0.058, 0.108) * h * (isBubble ? 1.12 : 0.95),
          ang: randGauss() * 0.2,
          spin: randGauss() * 0.45,
          ph: rand(0, 6.28),
          t0: now,
          life: rand(1.4, 2.4),
          bubble: isBubble,
        });
      }
    }

    fg.save();

    // 1. Update & gambar gelembung emoji kecil yang melayang naik dan memudar halus
    const keepIt = [];
    for (const it of st.items) {
      const age = now - it.t0;
      const e = age / it.life;
      if (e >= 1 || it.y < -0.18 * h) continue;
      keepIt.push(it);

      it.vx *= Math.exp(-dt * 1.1);
      it.x += (it.vx + Math.sin(age * 3.4 + it.ph) * 42 * S) * dt;
      it.y += it.vy * dt;
      it.ang += it.spin * dt;

      // Animasi spring pop-in (0..0.22s) & smooth fade-out di ujung umur
      const u = Math.min(1, age / 0.22);
      const spring = 1 + 2.5 * Math.pow(u - 1, 3) + 1.5 * Math.pow(u - 1, 2);
      const fadeOut = e < 0.68 ? 1 : 1 - (e - 0.68) / 0.32;
      const sz = it.size * Math.max(0.15, spring) * (0.9 + 0.1 * fadeOut);
      const alpha = Math.max(0, Math.min(1, lv * fadeOut));

      fg.globalAlpha = alpha;
      const c = Math.cos(it.ang);
      const sn = Math.sin(it.ang);
      fg.setTransform(c, sn, -sn, c, it.x, it.y);
      fg.drawImage(it.bubble ? bubSpr : miniSpr, -sz * 0.5, -sz * 0.5, sz, sz);
    }
    fg.setTransform(1, 0, 0, 1, 0, 0);
    st.items = keepIt.slice(-55);

    // 2. Partikel konfeti bulat berkilau khas iOS FaceTime Reaction
    const keepSp = [];
    for (const sp of st.sparks) {
      const e = (now - sp.t0) / sp.life;
      if (e >= 1) continue;
      keepSp.push(sp);
      sp.x += sp.vx * dt;
      sp.y += sp.vy * dt;
      sp.vy += 420 * S * dt;
      sp.vx *= Math.exp(-dt * 3.2);
      fg.globalAlpha = Math.max(0, (1 - e) * lv);
      fg.fillStyle = `rgb(${sp.col[0]},${sp.col[1]},${sp.col[2]})`;
      fg.beginPath();
      fg.arc(sp.x, sp.y, Math.max(1.2, sp.r * (1 - e * 0.6)), 0, Math.PI * 2);
      fg.fill();
    }
    st.sparks = keepSp.slice(-120);

    // 3. Balon Utama 3D Gaya iPhone melayang membal (bouncy spring + float) tepat di samping/atas tangan
    const popAge = now - st.popT;
    const pu = Math.min(1, popAge / 0.32);
    // Kurva pegas elastis khas animasi iOS
    const elastic =
      pu >= 1
        ? 1
        : 1 - Math.exp(-6.5 * pu) * Math.cos(9.5 * pu);
    const bob = Math.sin(now * 4.2) * 6 * S;
    const tilt = Math.sin(now * 3.1) * 0.08;

    for (const c of st.centers) {
      const baseSz = Math.max(0.17 * h, Math.min(0.27 * h, c.s * 1.48)) * (1 + 0.15 * mx);
      const sz = baseSz * Math.max(0.1, elastic) * (0.85 + 0.15 * lv);

      // Pendar lembut di belakang balon utama
      const glowCol = kind === 'jempol' ? [70, 165, 255] : [255, 85, 110];
      fg.globalAlpha = 0.32 * lv;
      const g = fg.createRadialGradient(c.x, c.y + bob, sz * 0.1, c.x, c.y + bob, sz * 0.72);
      g.addColorStop(0, `rgba(${glowCol[0]},${glowCol[1]},${glowCol[2]},0.75)`);
      g.addColorStop(1, `rgba(${glowCol[0]},${glowCol[1]},${glowCol[2]},0)`);
      fg.fillStyle = g;
      fg.beginPath();
      fg.arc(c.x, c.y + bob, sz * 0.72, 0, Math.PI * 2);
      fg.fill();

      fg.globalAlpha = Math.min(1, lv);
      const cs = Math.cos(tilt);
      const sn = Math.sin(tilt);
      fg.setTransform(cs, sn, -sn, cs, c.x, c.y + bob);
      fg.drawImage(mainSpr, -sz * 0.5, -sz * 0.5, sz, sz);
    }
    fg.setTransform(1, 0, 0, 1, 0, 0);
    fg.restore();
  }

  // --------------------- Render Utama Frame (Selalu Cepat & Mulus 30 FPS) ---------------------
  renderFrame(outCtx, video, w, h, now, dt) {
    const hands = this.getInterpolatedHands(w, h, dt);
    this.updateGestures(hands, now, dt);

    // Saat tidak ada efek aktif: 1x copy GPU video -> kanvas (0.1 ms, 0 lag walaupun tangan bergerak cepat!)
    if (!this.hasAnyEffect()) {
      outCtx.drawImage(video, 0, 0, w, h);
      return;
    }

    const k = this.fxScale;
    const w2 = Math.max(160, Math.round(w * k));
    const h2 = Math.max(90, Math.round(h * k));

    if (this.bgCanvas.width !== w2 || this.bgCanvas.height !== h2) {
      this.bgCanvas.width = this.personCanvas.width = w2;
      this.bgCanvas.height = this.personCanvas.height = h2;
    }
    if (this.fgCanvas.width !== w || this.fgCanvas.height !== h) {
      this.fgCanvas.width = w;
      this.fgCanvas.height = h;
    }

    const bg = this.bgCtx;
    const fg = this.fgCtx;
    bg.clearRect(0, 0, w2, h2);
    fg.clearRect(0, 0, w, h);

    const state = { flashBg: 0, flashAll: 0, tintCol: [255, 255, 255], tintAmt: 0 };

    if (this.lv.disko > 0) this.renderDisko(bg, fg, w2, h2, w, h, now, state);
    if (this.lv.aura > 0) this.renderAura(bg, fg, w2, h2, w, h, k, now, dt);
    if (this.lv.badai > 0) this.renderBadai(bg, fg, w2, h2, w, h, k, now, dt, state);
    if (this.lv.cinta > 0) this.renderCinta(bg, fg, w2, h2, w, h, k, now, dt);
    if (this.lv.jempol > 0) this.renderReactionEmoji('jempol', fg, w, h, now, dt);
    if (this.lv.tengah > 0) this.renderReactionEmoji('tengah', fg, w, h, now, dt);

    outCtx.save();

    this.shake = Math.max(0, this.shake * Math.exp(-dt * 6));
    if (this.shake > 0.02) {
      const a = this.shake;
      const tx = randGauss() * h * 0.01 * a;
      const ty = randGauss() * h * 0.01 * a;
      const z = 1 + 0.022 * a;
      outCtx.translate(w * 0.5 + tx, h * 0.5 + ty);
      outCtx.scale(z, z);
      outCtx.translate(-w * 0.5, -h * 0.5);
    }

    outCtx.drawImage(video, 0, 0, w, h);
    const darkAmt = Math.max(this.lv.badai * 0.35, this.lv.disko * 0.4, this.lv.aura * 0.24);
    if (darkAmt > 0.01) {
      outCtx.fillStyle = `rgba(8,10,18,${darkAmt.toFixed(3)})`;
      outCtx.fillRect(0, 0, w, h);
    }

    if (state.flashBg > 0.01) {
      outCtx.fillStyle = `rgba(215,230,255,${Math.min(0.75, state.flashBg).toFixed(3)})`;
      outCtx.fillRect(0, 0, w, h);
    }

    // Lapisan efek latar belakang (upscale dari w2 x h2 -> w x h)
    outCtx.save();
    outCtx.globalCompositeOperation = 'screen';
    outCtx.drawImage(this.bgCanvas, 0, 0, w, h);
    outCtx.restore();

    // Tempel siluet badan di atas efek latar (hanya bila efek latar aktif & mask tersedia)
    if (this.hasMask && this.needsBodyMask()) {
      const pctx = this.personCtx;
      pctx.clearRect(0, 0, w2, h2);
      pctx.globalCompositeOperation = 'source-over';
      pctx.drawImage(video, 0, 0, w2, h2);
      if (darkAmt > 0.01) {
        pctx.fillStyle = `rgba(8,10,18,${(darkAmt * 0.65).toFixed(3)})`;
        pctx.fillRect(0, 0, w2, h2);
      }
      pctx.globalCompositeOperation = 'destination-in';
      pctx.drawImage(this.maskCanvas, 0, 0, w2, h2);
      pctx.globalCompositeOperation = 'source-over';
      outCtx.drawImage(this.personCanvas, 0, 0, w, h);
    }

    outCtx.drawImage(this.fgCanvas, 0, 0, w, h);

    if (state.tintAmt > 0.005) {
      outCtx.save();
      outCtx.globalCompositeOperation = 'lighter';
      outCtx.fillStyle = rgba(state.tintCol, state.tintAmt);
      outCtx.fillRect(0, 0, w, h);
      outCtx.restore();
    }
    if (state.flashAll > 0.01) {
      outCtx.fillStyle = `rgba(255,255,255,${Math.min(0.6, state.flashAll).toFixed(3)})`;
      outCtx.fillRect(0, 0, w, h);
    }

    outCtx.restore();
  }
}

// --------------------- Pembungkus MediaStream (Decoupled 30 FPS Render + Async AI) ---------------------
export async function wrapVideoStream(rawStream) {
  await warmup();

  const rawVideoTrack = rawStream.getVideoTracks()[0];
  const settings = rawVideoTrack.getSettings ? rawVideoTrack.getSettings() : {};

  const video = document.createElement('video');
  video.autoplay = true;
  video.muted = true;
  video.playsInline = true;
  video.srcObject = new MediaStream([rawVideoTrack]);

  await new Promise((resolve) => {
    if (video.readyState >= 2) return resolve();
    video.onloadeddata = () => resolve();
    setTimeout(resolve, 1500);
  });
  await video.play().catch(() => {});

  const w = video.videoWidth || settings.width || 1280;
  const h = video.videoHeight || settings.height || 720;
  const fps = 30;

  // desynchronized: false menjaga sinkronisasi captureStream di Chrome tanpa tearing
  const outCanvas = document.createElement('canvas');
  outCanvas.width = w;
  outCanvas.height = h;
  const outCtx = outCanvas.getContext('2d', { alpha: false });

  if (video.readyState >= 2) {
    outCtx.drawImage(video, 0, 0, w, h);
  }

  const session = new EffectSession();
  let stopped = false;
  let prevT = performance.now() / 1000;

  // 1. RENDER LOOP (30 FPS Konstan - tidak memanggil MediaPipe sama sekali jadi tidak pernah patah-patah!)
  const renderInterval = setInterval(() => {
    if (stopped || video.readyState < 2) return;
    const vw = video.videoWidth || w;
    const vh = video.videoHeight || h;
    if (outCanvas.width !== vw || outCanvas.height !== vh) {
      outCanvas.width = vw;
      outCanvas.height = vh;
    }
    const now = performance.now() / 1000;
    const dt = Math.min(0.08, Math.max(0.005, now - prevT));
    prevT = now;
    try {
      session.renderFrame(outCtx, video, vw, vh, now, dt);
    } catch (_) {
      outCtx.drawImage(video, 0, 0, vw, vh);
    }
  }, Math.round(1000 / fps));

  // 2. AI TRACKING LOOP (Di Web Worker terpisah — 0% gangguan ke FPS kamera!)
  workerCallback = (data) => {
    if (stopped) return;
    session.ingestHands(data.hands || []);
    if (data.maskBuf && data.mw && data.mh) {
      session.ingestMask(new Uint8Array(data.maskBuf), data.mw, data.mh);
    }
  };

  let aiBusy = false;
  let segStep = 0;
  const scheduleAi = () => {
    if (stopped) return;
    const delay = session.targetHandsNorm.length > 0 || session.hasAnyEffect() ? 60 : 85;
    setTimeout(async () => {
      if (stopped) return;
      if (video.readyState >= 2) {
        const vw = video.videoWidth || w;
        const vh = video.videoHeight || h;
        const wantSeg = session.needsBodyMask() && ((segStep = (segStep + 1) % 2) === 0 || !session.hasMask);

        if (workerReady && aiWorker) {
          if (!workerBusy) {
            workerBusy = true;
            try {
              const aw = AI_WIDTH;
              const ah = Math.max(90, Math.round((vh * aw) / vw));
              const bmp = await createImageBitmap(video, { resizeWidth: aw, resizeHeight: ah, resizeQuality: 'low' });
              aiWorker.postMessage({ type: 'frame', bitmap: bmp, needSeg: wantSeg }, [bmp]);
            } catch (_) {
              workerBusy = false;
            }
          }
        } else if (!aiBusy) {
          aiBusy = true;
          try {
            session.runHandDetection(video, vw, vh);
            if (wantSeg) session.runSegmentation(video, vw, vh);
          } catch (_) {
          } finally {
            aiBusy = false;
          }
        }
      }
      scheduleAi();
    }, delay);
  };
  scheduleAi();

  const captured = outCanvas.captureStream(fps);
  const processedTrack = captured.getVideoTracks()[0];

  const origStop = processedTrack.stop.bind(processedTrack);
  processedTrack.stop = () => {
    stopped = true;
    clearInterval(renderInterval);
    origStop();
    try {
      rawVideoTrack.stop();
    } catch (_) {}
    video.srcObject = null;
  };

  rawVideoTrack.addEventListener('ended', () => {
    stopped = true;
    clearInterval(renderInterval);
    try {
      origStop();
    } catch (_) {}
  });

  try {
    Object.defineProperty(processedTrack, 'label', {
      get: () => rawVideoTrack.label || 'HP HD Camera',
      configurable: true,
    });
  } catch (_) {}

  const origGetSettings = processedTrack.getSettings ? processedTrack.getSettings.bind(processedTrack) : () => ({});
  processedTrack.getSettings = () => ({
    ...settings,
    ...origGetSettings(),
    width: outCanvas.width,
    height: outCanvas.height,
    deviceId: settings.deviceId,
    groupId: settings.groupId,
    facingMode: settings.facingMode || 'user',
  });

  if (rawVideoTrack.getCapabilities) {
    processedTrack.getCapabilities = () => rawVideoTrack.getCapabilities();
  }

  const finalStream = new MediaStream();
  finalStream.addTrack(processedTrack);
  for (const audioTrack of rawStream.getAudioTracks()) {
    finalStream.addTrack(audioTrack);
  }

  return finalStream;
}
