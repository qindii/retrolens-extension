// Worker AI MediaPipe Terpisah (Berjalan di CPU/GPU Thread sendiri, 0% beban ke video kamera!)
import { FilesetResolver, HandLandmarker, ImageSegmenter } from './lib/vision_bundle.mjs';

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

async function init(extRoot) {
  const root = extRoot.endsWith('/') ? extRoot : extRoot + '/';
  const vision = await FilesetResolver.forVisionTasks(root + 'wasm');

  const handOpts = (delegate) => ({
    baseOptions: { modelAssetPath: root + 'models/hand_landmarker.task', delegate },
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
    baseOptions: { modelAssetPath: root + 'models/selfie_segmenter.tflite', delegate },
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
}

self.onmessage = async (ev) => {
  const msg = ev.data;
  if (msg.type === 'init') {
    try {
      await init(msg.extRoot);
      self.postMessage({ type: 'ready' });
    } catch (err) {
      self.postMessage({ type: 'error', message: String(err) });
    }
    return;
  }

  if (msg.type === 'frame') {
    const bitmap = msg.bitmap;
    let hands = [];
    let maskBuf = null;
    let mw = 0;
    let mh = 0;

    try {
      if (handLandmarker) {
        const res = handLandmarker.detectForVideo(bitmap, nextHandTs());
        hands = (res.landmarks || []).map((lms) => lms.map((lm) => [lm.x, lm.y]));
      }

      if (msg.needSeg && imageSegmenter) {
        imageSegmenter.segmentForVideo(bitmap, nextSegTs(), (res) => {
          if (!res || !res.categoryMask) return;
          mw = res.categoryMask.width;
          mh = res.categoryMask.height;
          const raw = res.categoryMask.getAsUint8Array();
          const copy = new Uint8Array(raw.length);
          copy.set(raw);
          maskBuf = copy.buffer;
        });
      }
    } catch (_) {
    } finally {
      bitmap.close();
    }

    if (maskBuf) {
      self.postMessage({ type: 'result', hands, maskBuf, mw, mh }, [maskBuf]);
    } else {
      self.postMessage({ type: 'result', hands });
    }
  }
};
