// Render final: reproduce la toma limpia, dibuja las marcas (con las órdenes ya editadas) y la vuelve a codificar
import { drawOverlay, OverlayModel } from './overlay.js';
import { pickMime } from './recorder.js';
import { ensureFiniteDuration } from './webm-fix.js';
import { fixWebmDuration } from './webm-fix.js';
import { t } from './i18n.js';

const OUT = { '2160': 2160, '1440': 1440, '1080': 1080, '720': 720, '480': 480, '360': 360 };

// El text de cada preajust és a i18n.js (r.p.<clau>)
export const RENDER_PRESETS = {
  alta: { resolution: '1080', videoBitrate: 10, audioBitrate: 192 },
  media: { resolution: '720', videoBitrate: 5, audioBitrate: 160 },
  web: { resolution: '720', videoBitrate: 3, audioBitrate: 128 },
  ligera: { resolution: '480', videoBitrate: 1.2, audioBitrate: 96 },
  original: { resolution: 'source', videoBitrate: 16, audioBitrate: 256 },
};

/** Tamaño de salida manteniendo la proporción; el lado corto = resolución elegida. Siempre par. */
export function outputSize(srcW, srcH, resolution) {
  if (!srcW || !srcH) return { w: 1280, h: 720 };
  const short = Math.min(srcW, srcH);
  const target = resolution === 'source' ? short : Math.min(short, OUT[resolution] || short);
  const k = target / short;
  const even = (n) => Math.max(2, Math.round(n / 2) * 2);
  return { w: even(srcW * k), h: even(srcH * k) };
}

export function estimateSize(durationSec, videoMbps, audioKbps) {
  return ((videoMbps * 1e6 + audioKbps * 1000) / 8) * durationSec;
}

/**
 * Renderiza en tiempo real.
 * opts = { blob, take, events, sources, overlay, settings, title, clockMs, onProgress, signal, previewCanvas }
 */
export async function renderVideo(opts) {
  const { blob, take, sources, overlay, settings, onProgress, signal } = opts;
  const mime = pickMime(settings.mimeType);
  const url = URL.createObjectURL(blob);
  const video = document.createElement('video');
  video.playsInline = true;
  video.preload = 'auto';
  video.src = url;
  // El vídeo debe estar en el documento para que el navegador entregue fotogramas
  Object.assign(video.style, { position: 'fixed', left: '0', top: '0', width: '2px', height: '2px', opacity: '0.01', pointerEvents: 'none' });
  document.body.append(video);

  const cleanup = [];
  const finish = () => {
    cleanup.forEach((fn) => { try { fn(); } catch { /* nada */ } });
    video.pause();
    video.removeAttribute('src');
    video.load();
    video.remove();
    URL.revokeObjectURL(url);
  };

  try {
    await new Promise((resolve, reject) => {
      video.addEventListener('loadedmetadata', resolve, { once: true });
      video.addEventListener('error', () => reject(new Error(t('r.cantRead'))), { once: true });
    });
    await ensureFiniteDuration(video);
    video.currentTime = 0;
    await new Promise((r) => { video.addEventListener('seeked', r, { once: true }); setTimeout(r, 1500); });

    const duration = Number.isFinite(video.duration) ? video.duration : take.duration;
    const { w, h } = outputSize(video.videoWidth, video.videoHeight, settings.resolution);
    const canvas = opts.previewCanvas || document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d', { alpha: false });
    const fps = settings.fps === 'source' ? (Number(take.fps) || 30) : Number(settings.fps) || 30;

    const model = new OverlayModel();
    model.setEvents(opts.events, (e) => e.t);
    const exclude = new Set(settings.exclude || []);
    const hooks = opts.hooks || {}; // notes: quines surten, amb quin text i color

    const draw = (t) => {
      ctx.drawImage(video, 0, 0, w, h);
      drawOverlay(ctx, w, h, {
        ...hooks,
        time: t, model, sources, overlay, fps, exclude,
        timecode: settings.timecode, clock: settings.clock, clockMs: opts.clockMs,
        showTitle: settings.title, title: opts.title,
        timeLabel: opts.timeLabel,
        extTc: opts.extTcAt ? opts.extTcAt(t) : null,
      });
    };
    draw(0);

    const stream = canvas.captureStream(fps);
    // Audio de la toma a través de Web Audio (no suena por los altavoces)
    const AC = window.AudioContext || window.webkitAudioContext;
    let ac = null;
    if (AC) {
      ac = new AC();
      cleanup.push(() => ac.close());
      try { await ac.resume(); } catch { /* nada */ }
      const src = ac.createMediaElementSource(video);
      const dest = ac.createMediaStreamDestination();
      src.connect(dest);
      dest.stream.getAudioTracks().forEach((t) => stream.addTrack(t));
    } else {
      video.muted = true;
    }

    const recOpts = {
      videoBitsPerSecond: Math.round((Number(settings.videoBitrate) || 6) * 1e6),
      audioBitsPerSecond: Math.round((Number(settings.audioBitrate) || 160) * 1000),
    };
    if (mime) recOpts.mimeType = mime;
    const rec = new MediaRecorder(stream, recOpts);
    const chunks = [];
    rec.addEventListener('dataavailable', (e) => { if (e.data && e.data.size) chunks.push(e.data); });
    const stopped = new Promise((r) => rec.addEventListener('stop', r, { once: true }));

    let cancelled = false;
    const onAbort = () => { cancelled = true; video.pause(); if (rec.state !== 'inactive') rec.stop(); };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    // Si la pestaña se oculta, se pausa todo para no grabar fotogramas congelados
    const onVis = () => {
      if (cancelled || rec.state === 'inactive') return;
      if (document.hidden) { video.pause(); if (rec.state === 'recording') rec.pause(); }
      else { if (rec.state === 'paused') rec.resume(); video.play().catch(() => {}); }
    };
    document.addEventListener('visibilitychange', onVis);
    cleanup.push(() => document.removeEventListener('visibilitychange', onVis));

    const started = performance.now();
    let running = true;
    const useVFC = 'requestVideoFrameCallback' in HTMLVideoElement.prototype;
    const loop = (now, meta) => {
      if (!running) return;
      const t = meta && Number.isFinite(meta.mediaTime) ? meta.mediaTime : video.currentTime;
      draw(t);
      if (onProgress) {
        const p = duration ? Math.min(1, t / duration) : 0;
        const elapsed = (performance.now() - started) / 1000;
        onProgress({ progress: p, time: t, duration, eta: p > 0.01 ? elapsed / p - elapsed : null, width: w, height: h, mime: rec.mimeType || mime });
      }
      if (useVFC) video.requestVideoFrameCallback(loop);
      else requestAnimationFrame(() => loop());
    };

    // Arranque: algunos navegadores (Safari, iPhone) solo dejan reproducir con sonido tras un toque.
    // Primero se consigue reproducir, luego se vuelve al principio y entonces empieza la grabación.
    const startPlayback = async () => {
      if (ac && ac.state === 'suspended') await ac.resume().catch(() => {});
      await video.play();
    };
    try {
      await startPlayback();
    } catch (err) {
      if (err && err.name === 'NotAllowedError' && opts.requestGesture) await opts.requestGesture(startPlayback);
      else throw err;
    }
    video.pause();
    if (video.currentTime > 0) {
      video.currentTime = 0;
      await new Promise((r) => { video.addEventListener('seeked', r, { once: true }); setTimeout(r, 1500); });
    }
    draw(0);
    rec.start(1000);
    if (useVFC) video.requestVideoFrameCallback(loop);
    else requestAnimationFrame(() => loop());
    await video.play();

    await new Promise((resolve) => {
      video.addEventListener('ended', resolve, { once: true });
      if (signal) signal.addEventListener('abort', resolve, { once: true });
    });
    running = false;
    if (!cancelled) {
      draw(duration);
      await new Promise((r) => setTimeout(r, 250));
      if (rec.state !== 'inactive') rec.stop();
    }
    await stopped;
    if (cancelled) return null;
    const type = rec.mimeType || mime || 'video/webm';
    const out = await fixWebmDuration(new Blob(chunks, { type }), duration * 1000);
    if (onProgress) onProgress({ progress: 1, time: duration, duration, eta: 0, width: w, height: h, mime: type });
    return { blob: out, mime: type, width: w, height: h, duration, fps };
  } finally {
    finish();
  }
}
