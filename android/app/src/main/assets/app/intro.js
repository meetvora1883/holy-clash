/**
 * HOLY CLASH Cinematic Movie-Style Intro Engine (Section 8)
 *
 * Timeline (full 3.5s, compressed 1.2s on repeat launches):
 *  0.0 - 0.8s : Deep void sky (#07050f), stars, ember particles, sacred halo
 *  0.8 - 1.8s : Vertical light pillar & castle skyline reveal with amber windows
 *  1.8 - 2.8s : HOLY CLASH knight crest lock-in + grapheme-by-grapheme SERVER_NAME reveal & light sweep
 *  2.8 - 3.5s : Tagline fade-in + camera zoom-through portal transition
 */
(function (global) {
  function splitGraphemes(text) {
    const str = String(text || 'HOLY CLASH');
    if (typeof Intl !== 'undefined' && Intl.Segmenter) {
      const seg = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
      return Array.from(seg.segment(str), (s) => s.segment);
    }
    return Array.from(str);
  }

  function playCinematicChime(muted) {
    if (muted) return;
    try {
      const AudioCtx = global.AudioContext || global.webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = new AudioCtx();
      const now = ctx.currentTime;
      const freqs = [220, 329.63, 440, 659.25];
      freqs.forEach((f, idx) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = idx % 2 === 0 ? 'sine' : 'triangle';
        osc.frequency.setValueAtTime(f, now + idx * 0.08);
        gain.gain.setValueAtTime(0.0001, now + idx * 0.08);
        gain.gain.exponentialRampToValueAtTime(0.04, now + idx * 0.08 + 0.12);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + 1.6);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(now + idx * 0.08);
        osc.stop(now + 1.7);
      });
    } catch (_) {
      // autoplay/audio unavailable
    }
  }

  function easeOutCubic(x) {
    return 1 - Math.pow(1 - Math.min(1, Math.max(0, x)), 3);
  }

  function easeInOutQuad(x) {
    const t = Math.min(1, Math.max(0, x));
    return t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
  }

  function runIntro(options) {
    const opts = options || {};
    const canvas = document.getElementById('introCanvas');
    const titleWrap = document.getElementById('introTitle');
    const taglineEl = document.getElementById('introTagline');
    const crestEl = document.getElementById('introCrest');
    const skipBtn = document.getElementById('introSkipBtn');
    const rootEl = document.getElementById('introRoot');

    const reducedMotion = global.matchMedia && global.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (opts.enabled === false || reducedMotion || !canvas) {
      if (typeof opts.onDone === 'function') opts.onDone();
      return;
    }

    const fullMode = Boolean(opts.fullMode);
    const totalMs = fullMode ? 3500 : 1200;
    const scale = totalMs / 3500;

    let serverName = opts.serverName || 'HOLY CLASH';
    let tagline = opts.tagline || 'Guild dashboard and control room';
    let finished = false;
    let rafId = null;

    function finish() {
      if (finished) return;
      finished = true;
      if (rafId) cancelAnimationFrame(rafId);
      if (rootEl) rootEl.classList.add('intro-exit');
      setTimeout(() => {
        if (typeof opts.onDone === 'function') opts.onDone();
      }, 140);
    }

    if (skipBtn) {
      skipBtn.addEventListener('click', () => {
        try { global.AndroidBridge?.hapticTap?.(); } catch (_) {}
        finish();
      });
    }

    // Hard fail-safe watchdog so intro never traps the user
    setTimeout(finish, totalMs + 1000);

    // Prepare grapheme spans dynamically
    let renderedName = '';
    let glyphSpans = [];
    function rebuildTitle(name) {
      if (!titleWrap || name === renderedName) return;
      renderedName = name;
      const graphemes = splitGraphemes(name);
      titleWrap.innerHTML = '';
      // Auto-fit font size for long names & mobile screens
      const vw = Math.max(320, global.innerWidth || 360);
      const baseSize = Math.min(44, Math.max(22, Math.floor((vw * 0.84) / Math.max(5, graphemes.length * 0.72))));
      titleWrap.style.fontSize = baseSize + 'px';
      glyphSpans = graphemes.map((g) => {
        const span = document.createElement('span');
        span.className = 'intro-glyph';
        span.textContent = g === ' ' ? '\u00A0' : g;
        titleWrap.appendChild(span);
        return span;
      });
    }
    rebuildTitle(serverName);
    if (taglineEl) taglineEl.textContent = tagline;

    // Expose live brand update if /app/config finishes during early frames
    const controller = {
      updateBrand(newName, newTagline) {
        if (newName) {
          serverName = newName;
          rebuildTitle(serverName);
        }
        if (newTagline && taglineEl) {
          tagline = newTagline;
          taglineEl.textContent = tagline;
        }
      },
      finish,
    };

    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) {
      finish();
      return { updateBrand() {}, finish };
    }
    const dpr = Math.min(global.devicePixelRatio || 1, 2);
    let W = 0;
    let H = 0;

    function resize() {
      W = global.innerWidth || 360;
      H = global.innerHeight || 720;
      canvas.width = Math.floor(W * dpr);
      canvas.height = Math.floor(H * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }
    resize();
    global.addEventListener('resize', resize);

    // Adaptive particle budget for mid/low-end phones
    const cores = navigator.hardwareConcurrency || 4;
    const mem = navigator.deviceMemory || 4;
    const particleCount = (cores <= 4 || mem <= 2) ? 22 : 58;

    const particles = Array.from({ length: particleCount }, (_, i) => ({
      x: Math.random(),
      y: Math.random(),
      r: 0.9 + Math.random() * 2.1,
      vy: 0.04 + Math.random() * 0.11,
      vx: (Math.random() - 0.5) * 0.03,
      phase: Math.random() * Math.PI * 2,
      gold: i % 3 !== 0,
    }));

    const stars = Array.from({ length: particleCount }, () => ({
      x: Math.random(),
      y: Math.random() * 0.72,
      r: 0.5 + Math.random() * 1.2,
      twinkle: Math.random() * Math.PI * 2,
    }));

    // Castle/city skyline matching splash.ejs silhouette
    const buildings = [
      [0, 90, 70, 130], [80, 50, 55, 170], [145, 110, 60, 110],
      [215, 30, 75, 190], [300, 70, 50, 150], [360, 20, 90, 200],
      [460, 95, 65, 125], [535, 55, 55, 165], [600, 10, 100, 210],
      [710, 80, 60, 140], [780, 45, 70, 175], [860, 100, 55, 120],
      [925, 25, 85, 195], [1020, 65, 60, 155], [1090, 95, 70, 125],
    ];

    let audioPlayed = false;
    const startTs = performance.now();

    function frame(now) {
      if (finished) return;
      try {
        const elapsed = now - startTs;
        const t = elapsed / scale; // normalized to 0..3500ms reference timeline

        if (!audioPlayed && t >= 750) {
          audioPlayed = true;
          playCinematicChime(opts.muted !== false);
        }

        // Camera zoom-through in 2.8s - 3.5s
        const zoomP = t > 2800 ? easeInOutQuad((t - 2800) / 700) : 0;
        const camScale = 1 + zoomP * 0.42;

        ctx.save();
        ctx.fillStyle = '#07050f';
        ctx.fillRect(0, 0, W, H);

        // Apply camera zoom centered on crest
        ctx.translate(W / 2, H * 0.46);
        ctx.scale(camScale, camScale);
        ctx.translate(-W / 2, -H * 0.46);

        // Ambient radial glow behind skyline & crest
        const beamP = t > 800 ? easeOutCubic((t - 800) / 1000) : 0;
        const skyGrad = ctx.createRadialGradient(W / 2, H * 0.56, 10, W / 2, H * 0.52, Math.max(W, H) * 0.72);
        skyGrad.addColorStop(0, `rgba(245, 196, 81, ${0.18 * beamP})`);
        skyGrad.addColorStop(0.35, `rgba(88, 101, 242, ${0.14 * (0.3 + 0.7 * beamP)})`);
        skyGrad.addColorStop(1, 'rgba(7, 5, 15, 0)');
        ctx.fillStyle = skyGrad;
        ctx.fillRect(0, 0, W, H);

        // Scene 1 (0.0 - 0.8s+): Stars & drifting light embers
        const starAlpha = easeOutCubic(t / 650);
        for (const s of stars) {
          const tw = 0.4 + 0.6 * Math.sin(now * 0.002 + s.twinkle);
          ctx.fillStyle = `rgba(242, 239, 255, ${starAlpha * tw * 0.45})`;
          ctx.beginPath();
          ctx.arc(s.x * W, s.y * H, s.r, 0, Math.PI * 2);
          ctx.fill();
        }

        const pAlpha = easeOutCubic(t / 700) * (1 - zoomP * 0.7);
        for (const p of particles) {
          const py = ((p.y - (elapsed * 0.00004 * p.vy * 10)) % 1 + 1) % 1;
          const px = ((p.x + Math.sin(elapsed * 0.0012 + p.phase) * 0.018) % 1 + 1) % 1;
          ctx.fillStyle = p.gold
            ? `rgba(245, 196, 81, ${pAlpha * 0.72})`
            : `rgba(79, 209, 255, ${pAlpha * 0.58})`;
          ctx.beginPath();
          ctx.arc(px * W, py * H, p.r, 0, Math.PI * 2);
          ctx.fill();
        }

        // Scene 2 (0.8 - 1.8s): Rising light pillar + castle/city skyline silhouette
        if (beamP > 0) {
          const beamW = Math.min(260, W * 0.52) * (0.35 + 0.65 * beamP);
          const beamGrad = ctx.createLinearGradient(0, H, 0, H * 0.08);
          beamGrad.addColorStop(0, `rgba(245, 196, 81, ${0.42 * beamP})`);
          beamGrad.addColorStop(0.55, `rgba(122, 141, 255, ${0.18 * beamP})`);
          beamGrad.addColorStop(1, 'rgba(79, 209, 255, 0)');
          ctx.fillStyle = beamGrad;
          ctx.fillRect(W / 2 - beamW / 2, H * (1 - beamP * 0.95), beamW, H * beamP * 0.95);

          // Skyline at bottom
          const skyH = Math.min(220, H * 0.27);
          const skyTop = H - skyH * beamP;
          const sx = W / 1200;
          const sy = skyH / 220;

          const bldgGrad = ctx.createLinearGradient(0, skyTop, 0, H);
          bldgGrad.addColorStop(0, '#182042');
          bldgGrad.addColorStop(1, '#0b0f22');
          ctx.fillStyle = bldgGrad;
          ctx.globalAlpha = Math.min(1, beamP * 1.15);
          for (const [bx, by, bw, bh] of buildings) {
            ctx.fillRect(bx * sx, skyTop + by * sy, bw * sx + 1, bh * sy + 4);
          }

          // Lit amber windows
          const winAlpha = t > 1100 ? easeOutCubic((t - 1100) / 700) : 0;
          if (winAlpha > 0) {
            ctx.fillStyle = `rgba(255, 180, 84, ${0.75 * winAlpha})`;
            for (let i = 0; i < 60; i++) {
              const wx = (10 + (i * 19) % 1180) * sx;
              const wy = skyTop + (40 + (i * 37) % 150) * sy;
              ctx.fillRect(wx, wy, Math.max(2, 6 * sx), Math.max(3, 8 * sy));
            }
          }
          ctx.globalAlpha = 1;
        }

        // Sacred orbital ring behind knight crest
        const ringP = easeOutCubic((t - 500) / 1400);
        if (ringP > 0) {
          const cx = W / 2;
          const cy = H * 0.36;
          const rad = Math.min(W, H) * 0.16;
          ctx.save();
          ctx.translate(cx, cy);
          ctx.rotate(elapsed * 0.0005);
          ctx.strokeStyle = `rgba(245, 196, 81, ${0.42 * ringP * (1 - zoomP)})`;
          ctx.lineWidth = 1.6;
          ctx.setLineDash([12, 8]);
          ctx.beginPath();
          ctx.arc(0, 0, rad, 0, Math.PI * 2);
          ctx.stroke();
          ctx.restore();
        }

        ctx.restore();

        // Scene 3 (1.8 - 2.8s): Crest & grapheme-by-grapheme SERVER_NAME + light sweep
        if (crestEl) {
          const crestScale = 0.88 + 0.12 * easeOutCubic(t / 1400) + zoomP * 0.55;
          const crestOpacity = Math.max(0, 1 - zoomP * 1.15);
          crestEl.style.transform = `scale(${crestScale.toFixed(3)})`;
          crestEl.style.opacity = String(crestOpacity.toFixed(3));
        }

        if (glyphSpans.length > 0) {
          const textProgress = (t - 1800) / 950;
          glyphSpans.forEach((span, idx) => {
            const threshold = idx / Math.max(1, glyphSpans.length);
            const active = textProgress >= threshold;
            if (active && !span.classList.contains('revealed')) {
              span.classList.add('revealed');
            }
          });
          if (titleWrap) {
            if (t >= 2350 && !titleWrap.classList.contains('sweep')) {
              titleWrap.classList.add('sweep');
            }
            titleWrap.style.opacity = String(Math.max(0, 1 - zoomP * 1.25));
            titleWrap.style.transform = `scale(${(1 + zoomP * 0.25).toFixed(3)})`;
          }
        }

        // Scene 4 (2.8 - 3.5s): Tagline & zoom-through fade
        if (taglineEl) {
          const tagP = t > 2650 ? easeOutCubic((t - 2650) / 450) : 0;
          taglineEl.style.opacity = String((tagP * (1 - zoomP * 1.3)).toFixed(3));
          taglineEl.style.transform = `translateY(${((1 - tagP) * 10).toFixed(1)}px)`;
        }

        if (elapsed >= totalMs) {
          finish();
          return;
        }
        rafId = requestAnimationFrame(frame);
      } catch (_) {
        finish();
      }
    }

    rafId = requestAnimationFrame(frame);
    return controller;
  }

  global.HolyClashIntro = { runIntro, splitGraphemes };
})(window);
