(function (global) {
  'use strict';
  const NS = 'http://www.w3.org/2000/svg';
  const keys = ['living', 'education', 'health', 'emergency', 'house'];
  function mount(host, options) {
    options = options || {};
    const root = host.closest('.fp-root');
    const canvas = document.createElement('canvas');
    canvas.className = 'fp-canvas'; canvas.setAttribute('aria-label', 'Interactive retirement journey. Drag horizontally to orbit. Use the timeline below to explore time.');
    canvas.setAttribute('role', 'img'); host.append(canvas);
    const labels = document.createElement('div'); labels.className = 'fp-stage-labels'; host.append(labels);
    let result, hidden = false, index = 0, selected = -1, yaw = -.12, pitch = .65, gl, program, buffer;
    let colors = {}, frame = 0, dead = false, visible = true, fallback, fallbackNote, matrix, w = 1, h = 1, lastRender = -Infinity, dirty = true;
    const motion = matchMedia('(prefers-reduced-motion: reduce)');
    const buttons = keys.map((key, i) => {
      const b = document.createElement('button'); b.type = 'button'; b.className = 'fp-pot-label'; b.textContent = key[0].toUpperCase() + key.slice(1); b.setAttribute('aria-pressed', 'false');
      b.addEventListener('click', () => select(i)); labels.append(b); return b;
    });
    function select(i) { selected = i; buttons.forEach((b, n) => b.setAttribute('aria-pressed', String(i === n))); if (options.onSelect) options.onSelect(keys[i]); request(); }
    function palette() {
      const style = getComputedStyle(root);
      for (const key of [...keys, 'stage', 'stage-ink', 'stage-muted', 'stage-grid', 'ground', 'building', 'roof', 'gate', 'water']) {
        const value = style.getPropertyValue('--' + key).trim();
        const raw = value.replace('#', '');
        colors[key] = { css: value, rgb: [0, 2, 4].map(n => parseInt(raw.slice(n, n + 2), 16) / 255) };
      }
      request();
    }
    const themeObserver = new MutationObserver(palette); themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    // Column-major matrices, a perspective camera and real lit triangle meshes.
    function multiply(a, b) { const c = new Float32Array(16); for (let col = 0; col < 4; col++) for (let row = 0; row < 4; row++) for (let k = 0; k < 4; k++) c[col * 4 + row] += a[k * 4 + row] * b[col * 4 + k]; return c; }
    function camera() {
      const radius = 18;
      const eye = [Math.sin(yaw) * radius, 11 + pitch * 3, Math.cos(yaw) * radius];
      const norm = a => { const d = Math.hypot(...a); return a.map(v => v / d); };
      const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
      const dot = (a, b) => a.reduce((v, n, i) => v + n * b[i], 0);
      const z = norm([eye[0], eye[1] + .35, eye[2]]), x = norm(cross([0, 1, 0], z)), y = cross(z, x);
      const view = [x[0], y[0], z[0], 0, x[1], y[1], z[1], 0, x[2], y[2], z[2], 0, -dot(x, eye), -dot(y, eye), -dot(z, eye), 1];
      const aspect = w / h, f = Math.min(3.9, aspect * 2.45);
      return multiply([f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, -101 / 99, -1, 0, 0, -200 / 99, 0], view);
    }
    function project(x, y, z) {
      const p = [x, y, z, 1], q = [0, 0, 0, 0];
      for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) q[r] += matrix[k * 4 + r] * p[k];
      return [(q[0] / q[3] + 1) * w / 2, (1 - q[1] / q[3]) * h / 2];
    }
    let vertices = [];
    function tri(a, b, c, color, glow) {
      const u = b.map((v, i) => v - a[i]), v = c.map((n, i) => n - a[i]);
      const normal = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
      const len = Math.hypot(...normal) || 1;
      for (const p of [a, b, c]) vertices.push(...p, ...normal.map(n => n / len), ...colors[color].rgb, glow || 0);
    }
    function quad(a, b, c, d, color, glow) { tri(a, b, c, color, glow); tri(a, c, d, color, glow); }
    function box(x, y, z, sx, sy, sz, color, glow) {
      const a = [x - sx / 2, y, z - sz / 2], b = [x + sx / 2, y, z - sz / 2], c = [x + sx / 2, y, z + sz / 2], d = [x - sx / 2, y, z + sz / 2];
      const up = p => [p[0], p[1] + sy, p[2]], A = up(a), B = up(b), C = up(c), D = up(d);
      quad(d, c, C, D, color, glow); quad(b, a, A, B, color, glow); quad(a, d, D, A, color, glow); quad(c, b, B, C, color, glow); quad(A, D, C, B, color, glow);
    }
    function cylinder(x, y, z, radius, height, color, glow, topRadius) {
      const rt = topRadius === undefined ? radius : topRadius;
      for (let i = 0; i < 32; i++) {
        const a = i * Math.PI / 16, b = (i + 1) * Math.PI / 16;
        const p = [x + Math.cos(a) * radius, y, z + Math.sin(a) * radius], q = [x + Math.cos(b) * radius, y, z + Math.sin(b) * radius];
        const P = [x + Math.cos(a) * rt, y + height, z + Math.sin(a) * rt], Q = [x + Math.cos(b) * rt, y + height, z + Math.sin(b) * rt];
        quad(q, p, P, Q, color, glow); tri([x, y + height, z], Q, P, color, glow);
      }
    }
    function ring(x, y, z, radius, color, glow) {
      for (let i = 0; i < 40; i++) {
        const a = i * Math.PI / 20, b = (i + 1) * Math.PI / 20;
        const p = (t, r) => [x + Math.cos(t) * r, y, z + Math.sin(t) * r];
        quad(p(a, radius), p(b, radius), p(b, radius - .055), p(a, radius - .055), color, glow);
      }
    }
    function height(i) { if (hidden || !result) return 2.2; const max = Math.max(...result.corpus.pots.map(p => p.today), 1); return .55 + 3 * Math.sqrt(Math.max(0, result.corpus.pots[i].today) / max); }
    function progress() {
      if (!result) return 0;
      const row = result.series[index] || result.series[0];
      if (row.phase === 'retired') return Math.min(1, Math.max(0, row.p50 / Math.max(result.corpus.future, 1)));
      return Math.min(1, Math.max(.02, row.assets / Math.max(row.required, 1)));
    }
    function scene(time) {
      vertices = [];
      cylinder(0, -.8, 0, 8.3, .65, 'ground', 0, 8.5);
      ring(0, -.12, 0, 8.1, 'building'); ring(0, -.10, 0, 7.9, 'stage-grid');
      // A dotted promenade carries the traveller from city to town through the gate.
      for (let i = 0; i < 47; i++) {
        const x = -7 + i * .3, z = -1.8 + Math.sin(i / 46 * Math.PI * 2) * .65;
        cylinder(x, -.09, z, .07, .035, i < 24 ? 'stage-muted' : 'gate', .6);
      }
      for (let i = 0; i < 9; i++) {
        const x = -6.4 + (i % 3) * 1.25, z = -4.4 + Math.floor(i / 3) * 1.05, height = 1.2 + ((i * 7) % 5) * .48;
        box(x, -.08, z, .77, height, .7, 'building'); box(x, height - .08, z, .84, .08, .78, 'roof');
        for (let j = .35; j < height - .2; j += .44) for (let k = 0; k < 2; k++) box(x - .21 + k * .38, j, z + .355, .11, .14, .025, 'gate', .45);
      }
      for (let i = 0; i < 5; i++) {
        const x = 2.3 + (i % 3) * 1.45, z = -4.4 + Math.floor(i / 3) * 1.4;
        box(x, -.08, z, .95, .7, .85, 'roof');
        tri([x - .62, .62, z + .55], [x + .62, .62, z + .55], [x, 1.25, z + .55], 'health');
        quad([x - .62, .62, z - .55], [x - .62, .62, z + .55], [x, 1.25, z + .55], [x, 1.25, z - .55], 'health');
        quad([x, 1.25, z - .55], [x, 1.25, z + .55], [x + .62, .62, z + .55], [x + .62, .62, z - .55], 'education');
        box(x, .02, z + .43, .23, .42, .03, 'gate', .5);
      }
      for (let i = 0; i < 11; i++) {
        const a = i * .47, x = 3.9 + Math.cos(a) * 2.4, z = -2.9 + Math.sin(a) * 1.5;
        cylinder(x, 0, z, .055, .5, 'building'); cylinder(x, .3, z, .32, .9, 'living', 0, .02);
      }
      // Segmented arch faces the camera; emissive material makes its crown glow.
      for (let i = 0; i < 24; i++) {
        const a = i * Math.PI / 24, b = (i + 1) * Math.PI / 24;
        const point = (t, r, z) => [Math.cos(t) * r, 1.55 + Math.sin(t) * r, z];
        quad(point(a, 1.12, -2), point(b, 1.12, -2), point(b, .94, -2), point(a, .94, -2), 'gate', .85);
        quad(point(a, 1.12, -2.2), point(a, 1.12, -2), point(b, 1.12, -2), point(b, 1.12, -2.2), 'gate', .7);
      }
      box(-1.03, 0, -2.1, .18, 1.55, .2, 'gate', .8); box(1.03, 0, -2.1, .18, 1.55, .2, 'gate', .8);
      let fraction = 0;
      if (result && result.series.length > 1) {
        const row = result.series[index] || result.series[0], end = result.series[result.series.length - 1].month;
        const boundary = result.retire ? result.retire.month : end;
        fraction = row.phase === 'work' ? .5 * row.month / Math.max(1, boundary) : .5 + .5 * (row.month - boundary) / Math.max(1, end - boundary);
      }
      const tx = -7 + fraction * 14, tz = -1.8 + Math.sin(fraction * Math.PI * 2) * .65;
      cylinder(tx, .03, tz, .16, .22, 'gate', 1); ring(tx, .02, tz, .35, 'gate', .8);
      const fill = hidden ? .65 : progress();
      keys.forEach((key, i) => {
        const x = -5.4 + i * 2.7, z = 2.1 + (i % 2 ? .35 : 0), ht = height(i);
        cylinder(x, -.04, z, .99, .17, 'building'); cylinder(x, .13, z, .84, ht, key, -.2, .96);
        cylinder(x, .14, z, .9, Math.max(.07, ht * fill), key, selected === i ? 1.2 : .8, .97);
        // Rims and narrow gold ribs give each vessel a readable silhouette.
        ring(x, ht + .15, z, 1, key, .7); ring(x, .16, z, .98, key, .4);
        for (let j = 0; j < 8; j++) { const a = j * Math.PI / 4; cylinder(x + Math.cos(a) * .91, .14, z + Math.sin(a) * .91, .018, ht, key, .4); }
        ring(x, ht * fill + .18, z, .92, key, .7);
        if (selected === i) ring(x, .02, z, 1.2, 'gate', 1);
        const p = project(x, ht + .45, z);
        buttons[i].style.left = Math.max(30, Math.min(w - 30, p[0])) + 'px'; buttons[i].style.top = Math.max(50, Math.min(h - 12, p[1])) + 'px';
      });
      if (!motion.matches) for (let i = 0; i < 16; i++) {
        const a = i * 2.4 + time * .0001, y = .5 + ((i * .4 + time * .0002) % 3.5);
        cylinder(Math.cos(a) * (1 + i % 4), y, -2 + Math.sin(a), .022, .04, 'gate', 1);
      }
    }
    function initGL() {
      gl = canvas.getContext('webgl', { antialias: true, alpha: false, powerPreference: 'low-power' });
      if (!gl) return false;
      const shader = (kind, source) => { const s = gl.createShader(kind); gl.shaderSource(s, source); gl.compileShader(s); if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error('Shader unavailable'); return s; };
      const vs = shader(gl.VERTEX_SHADER, 'attribute vec3 p; attribute vec3 n; attribute vec3 c; attribute float e; uniform mat4 m; varying vec3 col; varying float fog; void main(){vec3 light=normalize(vec3(-0.5,1.0,0.6)); float diffuse=max(dot(n,light),0.0); col=c*(0.38+0.62*diffuse)+c*e*0.38; gl_Position=m*vec4(p,1.0); fog=clamp((gl_Position.w-17.0)/35.0,0.0,0.35);}');
      const fs = shader(gl.FRAGMENT_SHADER, 'precision mediump float; varying vec3 col; varying float fog; uniform vec3 bg; void main(){gl_FragColor=vec4(mix(col,bg,fog),1.0);}');
      program = gl.createProgram(); gl.attachShader(program, vs); gl.attachShader(program, fs); gl.linkProgram(program); gl.deleteShader(vs); gl.deleteShader(fs);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error('WebGL program unavailable');
      gl.useProgram(program); buffer = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      [['p', 3, 0], ['n', 3, 12], ['c', 3, 24], ['e', 1, 36]].forEach(([key, size, offset]) => { const loc = gl.getAttribLocation(program, key); gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, size, gl.FLOAT, false, 40, offset); });
      gl.enable(gl.DEPTH_TEST); return true;
    }
    function svg(tag, attrs, parent) { const e = document.createElementNS(NS, tag); Object.entries(attrs).forEach(([k, v]) => e.setAttribute(k, v)); parent.append(e); return e; }
    function drawFallback() {
      if (!fallback) return;
      fallback.replaceChildren();
      svg('ellipse', { cx: 420, cy: 230, rx: 385, ry: 90, fill: colors.ground.css }, fallback);
      svg('path', { d: 'M70 200 Q230 130 420 190 T770 180', fill: 'none', stroke: colors.gate.css, 'stroke-width': 3, 'stroke-dasharray': '5 8' }, fallback);
      for (let i = 0; i < 6; i++) svg('rect', { x: 80 + i * 35, y: 85 + i % 3 * 16, width: 26, height: 90 - i % 3 * 16, rx: 3, fill: colors.building.css }, fallback);
      svg('path', { d: 'M385 180 V110 A35 35 0 0 1 455 110 V180', fill: 'none', stroke: colors.gate.css, 'stroke-width': 9 }, fallback);
      for (let i = 0; i < 4; i++) { const x = 530 + i * 47; svg('rect', { x, y: 135, width: 35, height: 30, fill: colors.roof.css }, fallback); svg('path', { d: `M${x - 4} 135 L${x + 17} 110 L${x + 39} 135Z`, fill: colors.health.css }, fallback); }
      keys.forEach((key, i) => {
        const x = 140 + i * 140, ht = height(i) * 28, y = 285 - ht, fill = hidden ? .65 : progress();
        svg('rect', { x: x - 32, y, width: 64, height: ht, rx: 14, fill: colors.building.css }, fallback);
        svg('rect', { x: x - 31, y: 285 - ht * fill, width: 62, height: ht * fill, rx: 10, fill: colors[key].css }, fallback);
        svg('ellipse', { cx: x, cy: y, rx: 32, ry: 9, fill: colors.ground.css, stroke: colors[key].css, 'stroke-width': 3 }, fallback);
        buttons[i].style.left = (x / 840 * 100) + '%'; buttons[i].style.top = (Math.max(185, y - 9) / 340 * 100) + '%';
      });
    }
    function useFallback() {
      cancelAnimationFrame(frame); frame = 0; canvas.hidden = true;
      if (!fallback) {
        fallback = document.createElementNS(NS, 'svg'); fallback.classList.add('fp-fallback'); fallback.setAttribute('viewBox', '0 0 840 340'); fallback.setAttribute('role', 'img'); fallback.setAttribute('aria-label', 'Static journey from the work city through a retirement gateway to the home town, with five goal vessels.');
        host.insertBefore(fallback, labels); fallbackNote = document.createElement('span'); fallbackNote.className = 'fp-fallback-note'; fallbackNote.textContent = 'Illustrated view · timeline remains interactive'; host.append(fallbackNote);
      }
      drawFallback();
    }
    function render(time) {
      frame = 0; if (dead || !visible || document.hidden) return;
      if (fallback) { drawFallback(); return; }
      if (!dirty && !motion.matches && time - lastRender < 33) { frame = requestAnimationFrame(render); return; }
      lastRender = time; dirty = false;
      const rect = host.getBoundingClientRect(); w = Math.max(1, rect.width); h = Math.max(1, rect.height);
      const dpr = Math.min(devicePixelRatio || 1, 2);
      if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) { canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr); }
      gl.viewport(0, 0, canvas.width, canvas.height); gl.clearColor(...colors.stage.rgb, 1); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      matrix = camera(); scene(time || 0); gl.uniformMatrix4fv(gl.getUniformLocation(program, 'm'), false, matrix); gl.uniform3fv(gl.getUniformLocation(program, 'bg'), colors.stage.rgb);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(vertices), gl.DYNAMIC_DRAW); gl.drawArrays(gl.TRIANGLES, 0, vertices.length / 10);
      if (!motion.matches) frame = requestAnimationFrame(render);
    }
    function request() { dirty = true; if (!dead && !frame && visible && !document.hidden && Object.keys(colors).length) frame = requestAnimationFrame(render); }
    let drag = null;
    function down(e) { drag = { x: e.clientX, y: e.clientY, last: e.clientX, orbit: false }; }
    function move(e) {
      if (!drag) return;
      const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
      if (!drag.orbit && Math.abs(dy) > Math.abs(dx) && Math.abs(dy) > 8) { drag = null; return; }
      if (Math.abs(dx) > 7) { drag.orbit = true; canvas.setPointerCapture(e.pointerId); }
      if (drag.orbit) { yaw = Math.max(-.65, Math.min(.65, yaw + (e.clientX - drag.last) * .004)); drag.last = e.clientX; request(); }
    }
    function up(e) {
      if (drag && !drag.orbit && matrix) {
        const r = canvas.getBoundingClientRect(); let best = -1, dist = 55;
        keys.forEach((_, i) => { const p = project(-5.4 + i * 2.7, height(i) / 2, 2.1 + (i % 2 ? .35 : 0)); const d = Math.hypot(e.clientX - r.left - p[0], e.clientY - r.top - p[1]); if (d < dist) { best = i; dist = d; } });
        if (best >= 0) select(best);
      }
      drag = null;
    }
    function hover(e) {
      if (drag || !matrix || e.pointerType === 'touch') return;
      const r = canvas.getBoundingClientRect(); let best = -1, dist = 45;
      keys.forEach((_, i) => { const p = project(-5.4 + i * 2.7, height(i) / 2, 2.1 + (i % 2 ? .35 : 0)); const d = Math.hypot(e.clientX - r.left - p[0], e.clientY - r.top - p[1]); if (d < dist) { best = i; dist = d; } });
      if (best >= 0 && best !== selected) select(best);
    }
    canvas.addEventListener('pointerdown', down); canvas.addEventListener('pointermove', move); canvas.addEventListener('pointermove', hover); canvas.addEventListener('pointerup', up); canvas.addEventListener('pointercancel', () => { drag = null; });
    canvas.addEventListener('webglcontextlost', e => { e.preventDefault(); useFallback(); });
    function visibility() { if (document.hidden) { cancelAnimationFrame(frame); frame = 0; } else request(); }
    document.addEventListener('visibilitychange', visibility); motion.addEventListener('change', request);
    const intersection = new IntersectionObserver(entries => { visible = entries[0].isIntersecting; if (!visible) { cancelAnimationFrame(frame); frame = 0; } else request(); }); intersection.observe(host);
    const resize = new ResizeObserver(request); resize.observe(host);
    palette(); try { if (!initGL()) useFallback(); } catch (_) { useFallback(); } request();
    return {
      update(data) { if (dead) return; result = data.result || result; hidden = data.hidden === undefined ? hidden : data.hidden; if (data.index !== undefined) index = data.index; request(); },
      setIndex(value) { index = value; request(); },
      destroy() { dead = true; cancelAnimationFrame(frame); intersection.disconnect(); resize.disconnect(); themeObserver.disconnect(); document.removeEventListener('visibilitychange', visibility); motion.removeEventListener('change', request); if (gl && !gl.isContextLost()) { gl.deleteBuffer(buffer); gl.deleteProgram(program); } host.replaceChildren(); }
    };
  }
  global.FirePlanScene = { mount };
})(globalThis);
