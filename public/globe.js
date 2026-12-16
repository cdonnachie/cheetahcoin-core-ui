'use strict';
// Dotted globe with an arc from this node to each peer, turning slowly. Plain canvas: the sphere is
// drawn once per size, and the land, arcs and markers every frame.
(function () {
  const DEG = Math.PI / 180;
  const canvas = document.getElementById('globe');
  if (!canvas || !canvas.getContext) return;
  const ctx = canvas.getContext('2d');
  const still = window.matchMedia('(prefers-reduced-motion: reduce)');

  // One turn every two minutes, west to east as the Earth turns
  const SPIN = 360 / 120000; // degrees per millisecond
  // How quickly a flick settles back to that
  const EASE_MS = 900;
  // Land dots are filled in this many brightness bands, one path each, rather than one by one
  const BANDS = 8;

  let land = null;
  let home = null;       // {lat, lng}
  let peers = [];        // [{lat, lng, inbound}]
  let view = { lat: 30, lng: 10 };
  let sphere = null;     // offscreen canvas with the halo and sphere
  let geom = null;       // {w, h, dpr, cx, cy, r}
  let onScreen = true;
  let running = false;
  let last = 0;          // time of the previous frame
  let vel = -SPIN;       // degrees of longitude per millisecond; a flick sets it, then it eases back
  let drag = null;       // {id, x, y, t} while the globe is held
  let moved = false;     // the viewer has turned it, so new peers no longer re-aim it

  fetch('globe-land.json').then((r) => r.json()).then((a) => { land = a; draw(); }).catch(() => {});

  // Orthographic projection centred on `view`: x right, y up, z towards the viewer
  function project(lat, lng, lift = 1) {
    const phi = lat * DEG, lam = (lng - view.lng) * DEG, p0 = view.lat * DEG;
    const x = Math.cos(phi) * Math.sin(lam);
    const y = Math.sin(phi);
    const z = Math.cos(phi) * Math.cos(lam);
    return { x: x * lift, y: (y * Math.cos(p0) - z * Math.sin(p0)) * lift, z: (y * Math.sin(p0) + z * Math.cos(p0)) * lift };
  }
  const screen = (p) => [geom.cx + p.x * geom.r, geom.cy - p.y * geom.r];

  function layout() {
    const rect = canvas.getBoundingClientRect();
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = Math.round(rect.width), h = Math.round(rect.height);
    if (!w || !h) return false;
    if (geom && geom.w === w && geom.h === h && geom.dpr === dpr) return true;
    canvas.width = w * dpr;
    canvas.height = h * dpr;
    const narrow = w < 560;
    // On a phone the text sits below the globe, not over it
    const r = narrow ? Math.min(h * 0.55, w * 0.62) : Math.min(h * 0.68, w * 0.36);
    geom = { w, h, dpr, r, cx: narrow ? w * 0.62 : w * 0.66, cy: h * (narrow ? 0.4 : 0.6) };
    sphere = null;
    return true;
  }

  function drawSphere() {
    const { w, h, dpr, cx, cy, r } = geom;
    sphere = document.createElement('canvas');
    sphere.width = w * dpr;
    sphere.height = h * dpr;
    const g = sphere.getContext('2d');
    g.scale(dpr, dpr);
    const halo = g.createRadialGradient(cx, cy, r * 0.96, cx, cy, r * 1.12);
    halo.addColorStop(0, 'rgba(232, 184, 74, 0.10)');
    halo.addColorStop(1, 'rgba(232, 184, 74, 0)');
    g.fillStyle = halo;
    g.fillRect(0, 0, w, h);
    const fill = g.createRadialGradient(cx - r * 0.35, cy - r * 0.45, r * 0.1, cx, cy, r);
    fill.addColorStop(0, '#16283d');
    fill.addColorStop(1, '#08111c');
    g.fillStyle = fill;
    g.beginPath();
    g.arc(cx, cy, r, 0, 2 * Math.PI);
    g.fill();
  }

  function drawLand() {
    if (!land) return;
    const { w, h, r } = geom;
    const dot = Math.max(0.9, r * 0.0062);
    const bands = Array.from({ length: BANDS }, () => new Path2D());
    for (let i = 0; i < land.length; i += 2) {
      const p = project(land[i] / 10, land[i + 1] / 10);
      if (p.z <= 0.02) continue;
      const [sx, sy] = screen(p);
      if (sx < -dot || sy < -dot || sx > w + dot || sy > h + dot) continue;
      const band = bands[Math.min(BANDS - 1, Math.floor(p.z * BANDS))];
      // Foreshortened towards the edge, as dots on a sphere would be
      const rx = dot * Math.max(0.35, Math.sqrt(1 - p.x * p.x)), ry = dot * Math.max(0.35, Math.sqrt(1 - p.y * p.y));
      band.moveTo(sx + rx, sy);
      band.ellipse(sx, sy, rx, ry, 0, 0, 2 * Math.PI);
    }
    bands.forEach((path, i) => {
      ctx.fillStyle = `rgba(139, 162, 187, ${(0.22 + 0.55 * ((i + 0.5) / BANDS)).toFixed(3)})`;
      ctx.fill(path);
    });
  }

  // Points along the great circle from a to b, raised towards the middle. Kept as places so each
  // frame only has to project them.
  function arcPlaces(a, b) {
    const va = vec(a), vb = vec(b);
    const omega = Math.acos(Math.max(-1, Math.min(1, va[0] * vb[0] + va[1] * vb[1] + va[2] * vb[2])));
    const steps = Math.max(8, Math.round(omega * 40));
    const height = 0.06 + 0.32 * (omega / Math.PI);
    const pts = [];
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const s = Math.sin(omega) || 1;
      const k1 = omega ? Math.sin((1 - t) * omega) / s : 1 - t, k2 = omega ? Math.sin(t * omega) / s : t;
      const v = [k1 * va[0] + k2 * vb[0], k1 * va[1] + k2 * vb[1], k1 * va[2] + k2 * vb[2]];
      const lat = Math.asin(Math.max(-1, Math.min(1, v[1] / Math.hypot(...v)))) / DEG;
      const lng = Math.atan2(v[0], v[2]) / DEG;
      pts.push({ lat, lng, lift: 1 + height * Math.sin(Math.PI * t) });
    }
    return pts;
  }
  const vec = ({ lat, lng }) => [Math.cos(lat * DEG) * Math.sin(lng * DEG), Math.sin(lat * DEG), Math.cos(lat * DEG) * Math.cos(lng * DEG)];

  let arcs = [];
  function buildArcs() {
    arcs = home ? peers.map((p, i) => ({ places: arcPlaces(home, p), phase: (i * 0.37) % 1, inbound: p.inbound })) : [];
  }

  function projectArc(places) {
    return places.map(({ lat, lng, lift }) => {
      const p = project(lat, lng, lift);
      // Hidden behind the sphere only when it is both on the far side and inside the disc
      return { s: screen(p), visible: p.z > 0 || p.x * p.x + p.y * p.y > 1 };
    });
  }

  function stroke(pts, from, to) {
    ctx.beginPath();
    let pen = false;
    for (let i = from; i <= to; i++) {
      const p = pts[i];
      if (!p.visible) { pen = false; continue; }
      if (pen) ctx.lineTo(p.s[0], p.s[1]); else { ctx.moveTo(p.s[0], p.s[1]); pen = true; }
    }
    ctx.stroke();
  }

  function marker(lat, lng, radius, color) {
    const p = project(lat, lng);
    if (p.z <= 0) return;
    const [x, y] = screen(p);
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, 2 * Math.PI);
    ctx.fill();
  }

  function draw(now = performance.now()) {
    if (!layout()) return;
    if (!sphere) drawSphere();
    const { w, h, dpr } = geom;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    ctx.drawImage(sphere, 0, 0, w, h);
    drawLand();
    ctx.lineCap = 'round';
    for (const a of arcs) {
      const pts = projectArc(a.places);
      ctx.strokeStyle = a.inbound ? 'rgba(62, 242, 161, 0.35)' : 'rgba(232, 184, 74, 0.35)';
      ctx.lineWidth = 1;
      stroke(pts, 0, pts.length - 1);
      if (still.matches) continue;
      // A short bright pulse travelling from this node to the peer
      const t = ((now / 3200 + a.phase) % 1);
      const n = pts.length - 1, head = Math.round(t * n), tail = Math.max(0, head - Math.ceil(n * 0.18));
      ctx.strokeStyle = a.inbound ? 'rgba(62, 242, 161, 0.95)' : 'rgba(232, 184, 74, 0.95)';
      ctx.lineWidth = 1.6;
      stroke(pts, tail, head);
    }
    for (const p of peers) marker(p.lat, p.lng, 2.6, p.inbound ? '#3ef2a1' : '#e8b84a');
    // A ring spreading from this node when it accepts a new block
    const since = now - rippleAt;
    if (home && since < RIPPLE_MS && !still.matches) {
      const p = project(home.lat, home.lng);
      if (p.z > 0) {
        const [x, y] = screen(p);
        const t = since / RIPPLE_MS;
        ctx.strokeStyle = `rgba(62, 242, 161, ${(0.9 * (1 - t)).toFixed(3)})`;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(x, y, 5 + t * geom.r * 0.22, 0, 2 * Math.PI);
        ctx.stroke();
      }
    }
    if (home) {
      marker(home.lat, home.lng, 7, 'rgba(255, 255, 255, 0.18)');
      marker(home.lat, home.lng, 4, '#ffffff');
    }
  }

  const RIPPLE_MS = 1800;
  let rippleAt = -Infinity;

  function loop(now) {
    if (!running) return;
    // A long gap (a hidden tab) turns the globe by one frame's worth, not by the whole gap
    const dt = Math.min(50, now - last);
    last = now;
    if (!drag) {
      vel += (-SPIN - vel) * (1 - Math.exp(-dt / EASE_MS));
      view.lng = (view.lng + vel * dt) % 360;
    }
    draw(now);
    requestAnimationFrame(loop);
  }
  function start() {
    const animate = onScreen && !still.matches;
    if (animate && !running) { running = true; last = performance.now(); requestAnimationFrame(loop); }
    if (!animate) { running = false; draw(); }
  }

  // Dragging turns the globe, and up or down tilts it. Only on the globe itself, so the rest of
  // the card behaves as before; touch keeps vertical swipes for scrolling the page.
  const onGlobe = (e) => {
    if (!geom) return false;
    const rect = canvas.getBoundingClientRect();
    return Math.hypot(e.clientX - rect.left - geom.cx, e.clientY - rect.top - geom.cy) <= geom.r * 1.05;
  };
  canvas.style.touchAction = 'pan-y';
  canvas.addEventListener('pointerdown', (e) => {
    if (drag || !onGlobe(e) || (e.pointerType === 'mouse' && e.button !== 0)) return;
    drag = { id: e.pointerId, x: e.clientX, y: e.clientY, t: performance.now() };
    vel = 0;
    moved = true;
    try { canvas.setPointerCapture(e.pointerId); } catch { /* keeps working without capture */ }
    canvas.style.cursor = 'grabbing';
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!drag) { canvas.style.cursor = onGlobe(e) ? 'grab' : ''; return; }
    if (e.pointerId !== drag.id) return;
    // A point near the middle follows the pointer
    const k = 180 / (Math.PI * geom.r);
    const dx = e.clientX - drag.x, dy = e.clientY - drag.y, now = performance.now();
    view.lng = (view.lng - dx * k) % 360;
    view.lat = Math.max(-80, Math.min(80, view.lat + dy * k));
    const dt = Math.max(1, now - drag.t);
    vel = 0.6 * vel + 0.4 * (-dx * k / dt);
    drag = { id: drag.id, x: e.clientX, y: e.clientY, t: now };
    if (!running) draw();
  });
  const release = (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    // A pause before letting go is a stop, not a flick
    if (performance.now() - drag.t > 80) vel = 0;
    drag = null;
    canvas.style.cursor = onGlobe(e) ? 'grab' : '';
  };
  canvas.addEventListener('pointerup', release);
  canvas.addEventListener('pointercancel', release);

  window.addEventListener('resize', () => { geom = null; draw(); });
  still.addEventListener?.('change', start);
  // No frames while the card is scrolled out of sight
  if ('IntersectionObserver' in window) {
    new IntersectionObserver((entries) => { onScreen = entries[entries.length - 1].isIntersecting; start(); }).observe(canvas);
  }

  // Called by app.js with each status: node.home and the peers that have a place
  window.nodeGlobe = {
    block() {
      if (still.matches || !home) return;
      rippleAt = performance.now();
    },
    update(nextHome, nextPeers) {
      const key = (p) => (p ? `${p.lat},${p.lng}` : '');
      const changed = key(nextHome) !== key(home) || nextPeers.map(key).join() !== peers.map(key).join();
      if (!changed) return;
      const first = !home && !peers.length;
      home = nextHome;
      peers = nextPeers;
      const centre = home || peers[0];
      // Look at this node from a little south so arcs going north stay on the visible side. Only
      // the first time, or on a still globe nobody has turned: otherwise it stays where it is.
      if (centre && (first || (still.matches && !moved))) view = { lat: Math.max(-60, Math.min(60, centre.lat - 12)), lng: centre.lng };
      buildArcs();
      draw();
      start();
    },
  };
  start();
})();
