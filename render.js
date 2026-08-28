/* render.js — animated reasoning tree.
 *
 * The tree is grown, not drawn: nodes enter in transcript order, a live force
 * simulation reflows the whole structure on every frame, and the camera chases
 * whatever is happening before pulling back at the end.
 */
(function () {
  'use strict';

  var d3 = window.d3;

  /* ------------------------------------------------------------- constants */

  var FRAME = { w: 1080, h: 1350 };          // portrait recording frame
  var CX = FRAME.w / 2, CY = FRAME.h / 2;

  var TIMING = {
    total: 20000,      // whole run, ms
    reveal: 3000,      // final pull-back
    hold: 1700,        // beat on the full tree before looping
    fade: 700,         // fade to black, then loop
    edge: 300,         // edge draw-in
    node: 380,         // node land
    run: 460,          // tool "running" pulse
    runErr: 640,       // failures dwell a little longer
    bloom: 820,        // terminal bloom
    wither: 900,       // dead branch fading out
    label: 1000        // how long a fresh label stays lit
  };

  var PALETTE = {
    bg: '#0A0A0B',
    reason: '#C9CBD1',
    root: '#F2F3F5',
    error: '#FF5A36',
    errorFill: '#3A1108',
    success: '#6FF0C4',
    tool: {
      read:   { stroke: '#4FE3D1', fill: '#0B2E33' },
      write:  { stroke: '#B08CFF', fill: '#221240' },
      edit:   { stroke: '#5FE08A', fill: '#0F2C1B' },
      bash:   { stroke: '#5B9DF9', fill: '#0D1F3D' },
      search: { stroke: '#E86BC8', fill: '#310F27' },
      other:  { stroke: '#8A93A6', fill: '#1A1D24' }
    }
  };

  var R = { hub: 0, root: 13, reason: 6.2, action: 8.6, terminal: 10.2 };

  // Force parameters, overridable at runtime while tuning:  ?tune=radial:0,charge:-200
  var L = {
    mode: 'vertical',            // 'vertical' | 'radial' | 'free'
    tidyPull: 0.34,              // how hard nodes hold their tidy slot
    rowGap: 36, colGap: 78, ringGap: 30,
    targetH: 1500, targetW: 980,   // the tidy grid scales to fit these

    labelSize: 29, labelGap: 90,
    camWindow: 55, camMinK: 0.42, camMaxK: 1.0, camBias: 0.35,
    radial: 0.0, charge: -168, chargeMax: 620,
    linkReason: 33, linkAction: 40, linkHub: 210, linkStrength: 0.62,
    collide: 7, ringA: 96, ringB: 21, ringP: 0.86,
    center: 0.012, velDecay: 0.42
  };

  /* --------------------------------------------------------------- helpers */

  function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }
  function lerp(a, b, t) { return a + (b - a) * t; }
  function easeOut(t) { return 1 - Math.pow(1 - t, 3); }
  function easeInOut(t) { return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2; }
  function easeBack(t) { var c = 1.9; return 1 + (c + 1) * Math.pow(t - 1, 3) + c * Math.pow(t - 1, 2); }

  // Desaturate toward the background — how a branch dies.
  var toGrey = {};
  function wither(hex, amount) {
    var key = hex + '|' + Math.round(amount * 20);
    if (toGrey[key]) return toGrey[key];
    var c = d3.hsl(hex);
    c.s *= (1 - amount * 0.92);
    c.l = lerp(c.l, 0.30, amount * 0.7);
    return (toGrey[key] = c.formatHex());
  }

  function nodeColors(n) {
    if (n.kind === 'root') return { stroke: '#FFFFFF', fill: PALETTE.root };
    if (n.kind === 'reason') return { stroke: PALETTE.reason, fill: PALETTE.reason };
    if (n.outcome === 'error') return { stroke: PALETTE.error, fill: PALETTE.errorFill };
    return PALETTE.tool[n.tool] || PALETTE.tool.other;
  }

  function baseRadius(n) {
    if (n.hub) return R.hub;
    if (n.kind === 'root') return R.root;
    if (n.kind === 'reason') return R.reason;
    return n.terminal ? R.terminal : R.action;
  }

  function svgEl(tag, attrs) {
    var e = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (var k in attrs) e.setAttribute(k, attrs[k]);
    return e;
  }

  /* ------------------------------------------------------------ svg canvas */

  var svg = document.getElementById('stage');
  svg.setAttribute('viewBox', '0 0 ' + FRAME.w + ' ' + FRAME.h);
  svg.setAttribute('preserveAspectRatio', 'xMidYMid meet');

  var defs = svgEl('defs');
  defs.innerHTML =
    '<radialGradient id="softDot">' +
      '<stop offset="0%" stop-color="#fff" stop-opacity="1"/>' +
      '<stop offset="45%" stop-color="#fff" stop-opacity="0.72"/>' +
      '<stop offset="100%" stop-color="#fff" stop-opacity="0"/>' +
    '</radialGradient>' +
    '<radialGradient id="vignette">' +
      '<stop offset="52%" stop-color="#000" stop-opacity="0"/>' +
      '<stop offset="100%" stop-color="#000" stop-opacity="0.62"/>' +
    '</radialGradient>' +
    '<filter id="glow" x="-140%" y="-140%" width="380%" height="380%">' +
      '<feGaussianBlur stdDeviation="4.2" result="b"/>' +
      '<feMerge><feMergeNode in="b"/><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge>' +
    '</filter>' +
    '<filter id="bloom" x="-260%" y="-260%" width="620%" height="620%">' +
      '<feGaussianBlur stdDeviation="11" result="b"/>' +
      '<feMerge><feMergeNode in="b"/><feMergeNode in="b"/></feMerge>' +
    '</filter>';
  svg.appendChild(defs);

  var world  = svgEl('g', { id: 'world' });
  var gEdges = svgEl('g', { id: 'edges', fill: 'none' });
  var gBloom = svgEl('g', { id: 'blooms', filter: 'url(#bloom)' });
  var gNodes = svgEl('g', { id: 'nodes' });
  var gLabels = svgEl('g', { id: 'labels' });
  world.appendChild(gEdges); world.appendChild(gBloom);
  world.appendChild(gNodes); world.appendChild(gLabels);
  svg.appendChild(world);

  var vig = svgEl('rect', { x: 0, y: 0, width: FRAME.w, height: FRAME.h,
                            fill: 'url(#vignette)', 'pointer-events': 'none' });
  svg.appendChild(vig);

  /* ----------------------------------------------------------------- state */

  var S = {
    tree: null, nodes: [], byId: {}, links: [], order: [],
    sim: null, linkForce: null,
    T: 0, playing: false, speed: 1, lastFrame: 0,
    cam: { x: CX, y: CY, k: 1 }, camInit: false,
    loopPhase: 0, duration: TIMING.total
  };

  /* ----------------------------------------------------------------- build */

  function buildScene(tree) {
    gEdges.textContent = ''; gNodes.textContent = '';
    gLabels.textContent = ''; gBloom.textContent = '';

    S.tree = tree;
    S.nodes = []; S.byId = {}; S.links = [];

    // A transcript is a forest — one root per user turn. An invisible hub holds
    // the forest together so the whole session reads as one organism.
    var hub = { id: '__hub', hub: true, kind: 'hub', depth: 0, children: [],
                x: CX, y: CY, fx: CX, fy: CY, t0: -1 };
    S.nodes.push(hub); S.byId[hub.id] = hub;

    var roots = tree.nodes.filter(function (n) { return n.kind === 'root'; });
    tree.nodes.forEach(function (src) {
      var n = Object.create(src);
      n.parentId = src.parent || (src.kind === 'root' ? '__hub' : null);
      S.nodes.push(n); S.byId[n.id] = n;
    });

    // Children, post re-parenting, so the tidy layout sees the real shape.
    S.nodes.forEach(function (n) { n.kids = []; });
    S.nodes.forEach(function (n) {
      var p = n.parentId && S.byId[n.parentId];
      if (p) p.kids.push(n);
    });

    // A tidy tree centres a parent between its first and last child. The work
    // continues from the *last* tool of a fan-out, so left as-is every parallel
    // batch shoves the trunk one slot to the right and the whole session drifts
    // diagonally off the frame. Putting the child that carries the work in the
    // middle keeps the trunk under its parent and splays the siblings around it.
    var size = {};
    (function measure(n) {
      var t = 1;
      for (var i = 0; i < n.kids.length; i++) t += measure(n.kids[i]);
      return (size[n.id] = t);
    })(S.byId['__hub']);

    S.nodes.forEach(function (n) {
      if (n.kids.length < 3) return;
      var sorted = n.kids.slice().sort(function (a, b) { return size[b.id] - size[a.id]; });
      var spine = sorted.shift();
      var out = [], left = true;
      while (sorted.length) { (left ? out.unshift : out.push).call(out, sorted.pop()); left = !left; }
      out.splice(Math.floor(out.length / 2), 0, spine);
      n.kids = out;
    });

    S.nodes.forEach(function (n) {
      n.bow = ((n.seq % 2) ? 1 : -1) * (0.09 + (n.seq % 5) * 0.016);
    });
    layoutTidy();

    // Start every node on its slot: a chain dropped into a force sim keeps
    // whatever shape it was seeded with, so the seed *is* the design.
    S.nodes.forEach(function (n) { n.x = n.tx; n.y = n.ty; });

    S.links = S.nodes.filter(function (n) { return n.parentId; })
      .map(function (n) { return { source: n.parentId, target: n.id, node: n }; });

    // Node arrival order is transcript order; the hub is always present.
    S.order = S.nodes.filter(function (n) { return !n.hub; })
                     .sort(function (a, b) { return a.seq - b.seq; });
    assignTimeline(S.order);
    // a short session has room to keep every label up; a long one would drown
    S.roomy = S.order.filter(function (n) { return n.kind === 'action'; }).length <= 55;

    buildElements();
    buildSimulation();
    resetPlayback();
  }

  // Tidy layout gives every node a slot; the simulation then relaxes around it.
  function layoutTidy() {
    var hub = S.byId['__hub'];
    var root = d3.hierarchy(hub, function (d) { return d.kids; });
    var maxDepth = 1;
    root.each(function (d) { if (d.depth > maxDepth) maxDepth = d.depth; });

    if (L.mode === 'radial') {
      var maxR = L.ringGap * maxDepth;
      d3.tree().size([Math.PI * 2, maxR])
        .separation(function (a, b) { return (a.parent === b.parent ? 1 : 2.2) / Math.max(1, a.depth); })(root);
      root.each(function (d) {
        var ang = d.x - Math.PI / 2, rad = d.y;
        d.data.tx = CX + Math.cos(ang) * rad;
        d.data.ty = CY + Math.sin(ang) * rad;
      });
    } else if (L.mode === 'vertical') {
      // Sessions vary wildly in shape — 38 steps deep in one, 130 in another.
      // A fixed row gap makes the deep ones so tall that the fit zoom shrinks
      // every node to a couple of pixels, so the grid scales to the tree.
      var leaves = Math.max(1, root.leaves().length);
      var rg = clamp(L.targetH / Math.max(1, maxDepth), 11, L.rowGap);
      var cg = clamp(L.targetW / leaves, 26, L.colGap);
      d3.tree().nodeSize([cg, rg])
        .separation(function (a, b) { return a.parent === b.parent ? 1 : 1.7; })(root);
      var h = maxDepth * rg;
      root.each(function (d) {
        d.data.tx = CX + d.x;
        d.data.ty = CY - h / 2 + d.y;
      });
    } else {
      root.each(function (d) {
        var a = (d.data.branch || 0) * 1.1 + d.depth * 0.14;
        var r = ringRadius(d.depth);
        d.data.tx = CX + Math.cos(a) * r;
        d.data.ty = CY + Math.sin(a) * r;
      });
    }
    var hubNode = S.byId['__hub'];
    hubNode.fx = hubNode.tx; hubNode.fy = hubNode.ty;
  }

  function ringRadius(depth) { return L.ringA + L.ringB * Math.pow(depth, L.ringP); }

  // Spread arrivals across the run, giving weight to the beats that matter:
  // a new instruction, and a failure worth watching.
  function assignTimeline(order) {
    var w = order.map(function (n) {
      if (n.kind === 'root') return 3.2;
      if (n.kind === 'reason') return 0.78;
      return n.outcome === 'error' ? 1.85 : 1.2;
    });
    var sum = w.reduce(function (a, b) { return a + b; }, 0) || 1;
    var span = TIMING.total - TIMING.reveal;
    var t = 0;
    for (var i = 0; i < order.length; i++) {
      order[i].t0 = (t / sum) * span;
      t += w[i];
    }
    // when each dead branch gets abandoned, in timeline terms
    var bySeq = {};
    order.forEach(function (n) { bySeq[n.seq] = n; });
    // A failure needs time to read as a failure. The recovery often starts a
    // couple of hundred ms later, which would wither the branch before it has
    // even finished arriving — so hold it until the node has landed, run, and
    // turned warm, then let it go.
    var settled = TIMING.edge + TIMING.node + TIMING.runErr + 520;
    order.forEach(function (n) {
      if (!n.deadEnd) return;
      var a = bySeq[n.abandonSeq];
      n.tAbandon = Math.max(a ? a.t0 : span, n.t0 + settled);
    });
  }

  /* -------------------------------------------------------------- elements */

  function buildElements() {
    S.links.forEach(function (l) {
      var n = l.node;
      if (S.byId[l.source] && S.byId[l.source].hub) { l.hidden = true; return; }
      l.el = svgEl('path', { 'stroke-width': 1, 'stroke-linecap': 'round' });
      gEdges.appendChild(l.el);
    });

    S.order.forEach(function (n) {
      var c = nodeColors(n);
      if (n.kind === 'reason') {
        n.el = svgEl('circle', { fill: 'url(#softDot)' });
      } else {
        n.el = svgEl('circle', { 'stroke-width': 1 });
        n.el.setAttribute('fill', c.fill);
        n.el.setAttribute('stroke', c.stroke);
      }
      gNodes.appendChild(n.el);

      if (n.terminal) {
        n.bloomEl = svgEl('circle', { fill: PALETTE.success, opacity: 0 });
        gBloom.appendChild(n.bloomEl);
      }
      // Labels belong to actions only; reasoning stays mute so the tree reads.
      if (n.kind === 'action' && n.label) {
        n.labelEl = svgEl('text', {
          'paint-order': 'stroke', stroke: PALETTE.bg, 'stroke-width': 3.2,
          'stroke-linejoin': 'round', 'dominant-baseline': 'central'
        });
        n.labelEl.textContent = n.label.toUpperCase();
        gLabels.appendChild(n.labelEl);
        // measure once at a reference size; width scales linearly from there,
        // and guessing it from character count clips the long ones
        n.labelEl.setAttribute('font-size', 100);
        n.labelW1 = n.labelEl.getComputedTextLength() / 100 || n.label.length * 0.66;
        n.labelEl.setAttribute('opacity', 0);
      }
    });
  }

  /* ------------------------------------------------------------ simulation */

  function buildSimulation() {
    if (S.sim) S.sim.stop();
    S.linkForce = d3.forceLink([]).id(function (d) { return d.id; })
      .distance(function (l) {
        var s = S.byId[l.source.id || l.source];
        if (s && s.hub) return L.linkHub;
        return l.target.kind === 'reason' ? L.linkReason : L.linkAction;
      })
      .strength(L.linkStrength);

    S.sim = d3.forceSimulation([])
      .force('link', S.linkForce)
      .force('charge', d3.forceManyBody().strength(L.charge).distanceMax(L.chargeMax))
      .force('radial', d3.forceRadial(function (d) { return ringRadius(d.depth); }, CX, CY).strength(L.radial))
      .force('tx', d3.forceX(function (d) { return d.tx != null ? d.tx : CX; }).strength(L.tidyPull))
      .force('ty', d3.forceY(function (d) { return d.ty != null ? d.ty : CY; }).strength(L.tidyPull))
      .force('collide', d3.forceCollide(function (d) { return baseRadius(d) + L.collide; }).strength(0.9))
      .alphaDecay(0.014)
      .velocityDecay(L.velDecay)
      .stop();
  }

  // Feed the simulation the prefix of the tree that exists at time T.
  function syncSimulation(T) {
    var want = 1;
    for (var i = 0; i < S.order.length; i++) if (S.order[i].t0 <= T) want++; else break;
    if (want === S.simCount) return false;

    if (want < S.simCount) {            // scrubbed backwards — rebuild the prefix
      S.simCount = 0;
      buildSimulation();
    }
    var live = S.nodes.slice(0, want);
    var ids = {};
    live.forEach(function (n) { ids[n.id] = true; });
    var ll = S.links.filter(function (l) {
      var s = l.source.id || l.source, t = l.target.id || l.target;
      return ids[s] && ids[t];
    });
    S.sim.nodes(live);
    S.linkForce.links(ll);
    var added = want - S.simCount;
    S.simCount = want;
    S.sim.alpha(Math.min(1, S.sim.alpha() + 0.34));
    return added > 0;
  }

  /* ------------------------------------------------------------ colour mix */

  var mixCache = {};
  function mix(from, to, t) {
    t = Math.round(clamp(t, 0, 1) * 10) / 10;
    var k = from + to + t;
    return mixCache[k] || (mixCache[k] = d3.interpolateRgb(from, to)(t));
  }

  /* ----------------------------------------------------------- visual pass */

  function updateVisuals(T) {
    var revealU = clamp((T - (TIMING.total - TIMING.reveal)) / TIMING.reveal, 0, 1);

    for (var i = 0; i < S.order.length; i++) {
      var n = S.order[i];
      var a = T - n.t0;

      if (a < 0) {
        if (n.shown !== false) {
          n.el.setAttribute('opacity', 0);
          if (n.labelEl) n.labelEl.setAttribute('opacity', 0);
          if (n.bloomEl) n.bloomEl.setAttribute('opacity', 0);
          n.shown = false;
        }
        n.drawX = n.x; n.drawY = n.y;
        continue;
      }
      n.shown = true;

      var app = clamp((a - TIMING.edge) / TIMING.node, 0, 1);
      var p = S.byId[n.parentId] || n;
      var e = easeOut(app);
      n.drawX = lerp(p.x, n.x, e);
      n.drawY = lerp(p.y, n.y, e);

      var r0 = baseRadius(n);
      var scale = app < 1 ? Math.max(0, easeBack(app)) : 1;
      var r = r0 * scale;

      // --- running pulse -------------------------------------------------
      var landed = a - TIMING.edge - TIMING.node;
      var runMs = n.outcome === 'error' ? TIMING.runErr : TIMING.run;
      var running = n.kind === 'action' && landed >= 0 && landed < runMs;
      if (running) {
        var ph = landed / runMs;
        r = r0 * (1 + 0.17 * Math.sin(ph * Math.PI * 3) * (1 - ph * 0.55));
      }

      // --- withering -----------------------------------------------------
      var dead = 0;
      if (n.deadEnd && n.tAbandon != null && T > n.tAbandon) {
        dead = easeInOut(clamp((T - n.tAbandon) / TIMING.wither, 0, 1));
      }
      var opacity = lerp(1, 0.20, dead) * (n.kind === 'reason' ? 0.8 : 1);

      // --- colour --------------------------------------------------------
      var c = n.baseColors || (n.baseColors = nodeColors(n));
      if (n.kind !== 'reason') {
        var stroke = c.stroke, fill = c.fill;
        if (n.outcome === 'error') {
          // it runs in its own hue, then turns warm as the failure lands
          var t0c = PALETTE.tool[n.tool] || PALETTE.tool.other;
          var cp = clamp((landed - runMs) / 280, 0, 1);
          stroke = mix(t0c.stroke, PALETTE.error, cp);
          fill = mix(t0c.fill, PALETTE.errorFill, cp);
        }
        if (n.outcome === 'empty' && landed > runMs) fill = PALETTE.bg;  // nothing came back
        if (dead > 0) { stroke = wither(stroke, dead); fill = wither(fill, dead); }
        if (n.lastStroke !== stroke) { n.el.setAttribute('stroke', stroke); n.lastStroke = stroke; }
        if (n.lastFill !== fill) { n.el.setAttribute('fill', fill); n.lastFill = fill; }
      }

      // --- glow, restrained ----------------------------------------------
      var glow = running || n.kind === 'root' || (n.terminal && landed > 0);
      if (glow !== n.lastGlow) {
        n.el.setAttribute('filter', glow ? 'url(#glow)' : '');
        n.lastGlow = glow;
      }

      n.el.setAttribute('cx', n.drawX);
      n.el.setAttribute('cy', n.drawY);
      n.el.setAttribute('r', Math.max(0.1, r));
      n.el.setAttribute('opacity', app * opacity * (n.outcome === 'empty' ? 0.72 : 1));

      // --- terminal bloom --------------------------------------------------
      if (n.bloomEl) {
        var b = clamp(landed / TIMING.bloom, 0, 1);
        if (landed < 0 || b >= 1) n.bloomEl.setAttribute('opacity', 0);
        else {
          n.bloomEl.setAttribute('cx', n.drawX);
          n.bloomEl.setAttribute('cy', n.drawY);
          n.bloomEl.setAttribute('r', r0 * lerp(0.9, 4.6, easeOut(b)));
          n.bloomEl.setAttribute('opacity', (1 - b) * 0.5);
        }
      }

      // --- label ------------------------------------------------------------
      if (n.labelEl) measureLabel(n, landed, dead, opacity, r0, revealU);
    }

    placeLabels();
    updateEdges(T);
  }

  // Pass one: what does this label want, and how badly?
  function measureLabel(n, landed, dead, opacity, r0, revealU) {
    var fresh = landed < 0 ? 0 : 1 - clamp((landed - TIMING.label) / 700, 0, 1);
    var keeper = n.terminal || n.outcome === 'error' || n.deadEnd;
    var resting = n.terminal ? 0.92
                : (n.outcome === 'error' || n.deadEnd) ? 0.58
                : S.roomy ? 0.5 : 0;
    var op = Math.max(fresh * (keeper ? 1 : 1 - revealU * 0.92), resting);
    if (op < 0.03) { n.want = null; return; }

    var k = S.cam.k || 1;
    var fs = L.labelSize / k;                      // constant on-screen size

    // Pick the side with room in the *viewport*, not the side facing centre —
    // otherwise a label on the outermost branch runs off the frame.
    var wpx = n.labelW1 * L.labelSize + 10;
    var gpx = (r0 + 7);
    var sx = (n.drawX - S.cam.x) * k + CX;
    var fitsRight = sx + gpx + wpx < FRAME.w - 14;
    var fitsLeft = sx - gpx - wpx > 14;
    var out = fitsRight && (!fitsLeft ? true : n.drawX >= CX);
    if (!fitsRight && fitsLeft) out = false;
    if (!fitsRight && !fitsLeft) out = (FRAME.w - sx) >= sx;
    n.want = {
      op: op,
      fresh: fresh,
      // what is happening now outranks what already happened
      rank: fresh > 0.05 ? 3 : n.terminal ? 2 : keeper ? 1 : 0,
      x: n.drawX + (r0 + 7) / k * (out ? 1 : -1),
      y: n.drawY,
      out: out, fs: fs, k: k,
      w: n.labelW1 * fs,
      h: fs * 1.15,
      fill: dead > 0 ? wither(PALETTE.error, dead)
          : n.outcome === 'error' ? PALETTE.error
          : n.terminal ? PALETTE.success : '#E7E9EE',
      alpha: dead > 0 ? Math.min(0.45, op) : op * Math.max(opacity, 0.35)
    };
  }

  // Pass two: highest-ranked label wins its space; the rest stay quiet. Without
  // this the graveyard turns into a wall of overlapping text.
  function placeLabels() {
    var want = [];
    for (var i = 0; i < S.order.length; i++) {
      var n = S.order[i];
      if (!n.labelEl) continue;
      if (n.want) want.push(n); else n.labelEl.setAttribute('opacity', 0);
    }
    want.sort(function (a, b) { return (b.want.rank - a.want.rank) || (b.want.op - a.want.op); });

    // Seed the occupied set with the nodes themselves. Checking labels against
    // each other alone still lets them land on top of the tree.
    var taken = [];
    for (var q = 0; q < S.order.length; q++) {
      var nq = S.order[q];
      if (nq.shown === false || nq.drawX == null) continue;
      var rq = baseRadius(nq) + 2;
      nq.boxIndex = taken.length;
      taken.push([nq.drawX - rq, nq.drawY - rq, nq.drawX + rq, nq.drawY + rq]);
    }
    var nodeBoxes = taken.length;

    for (var j = 0; j < want.length; j++) {
      var n2 = want[j], w = n2.want;
      var x0 = w.out ? w.x : w.x - w.w, y0 = w.y - w.h / 2;
      var x1 = x0 + w.w, y1 = y0 + w.h;
      var hit = false;
      for (var t = 0; t < taken.length; t++) {
        if (t < nodeBoxes && t === n2.boxIndex) continue;    // its own node is fine
        var b = taken[t];
        if (x0 < b[2] && x1 > b[0] && y0 < b[3] && y1 > b[1]) { hit = true; break; }
      }
      if (hit) { n2.labelEl.setAttribute('opacity', 0); continue; }
      taken.push([x0, y0, x1, y1]);

      var e = n2.labelEl;
      e.setAttribute('x', w.x);
      e.setAttribute('y', w.y);
      e.setAttribute('text-anchor', w.out ? 'start' : 'end');
      e.setAttribute('font-size', w.fs);
      e.setAttribute('stroke-width', 3.4 / w.k);
      e.setAttribute('fill', w.fill);
      e.setAttribute('opacity', w.alpha);
    }
  }

  function updateEdges(T) {
    for (var i = 0; i < S.links.length; i++) {
      var l = S.links[i];
      if (l.hidden || !l.el) continue;
      var n = l.node, p = S.byId[n.parentId];
      var a = T - n.t0;
      if (a < 0 || !p) { if (l.vis !== 0) { l.el.setAttribute('opacity', 0); l.vis = 0; } continue; }

      var sx = p.drawX != null ? p.drawX : p.x, sy = p.drawY != null ? p.drawY : p.y;
      var tx = n.x, ty = n.y;
      var mx = (sx + tx) / 2, my = (sy + ty) / 2;
      var vx = tx - sx, vy = ty - sy;
      l.el.setAttribute('d', 'M' + sx + ',' + sy + 'Q' +
        (mx - vy * n.bow) + ',' + (my + vx * n.bow) + ' ' + tx + ',' + ty);

      var ph = clamp(a / TIMING.edge, 0, 1);
      if (ph < 1) {
        var L = l.el.getTotalLength();
        l.el.setAttribute('stroke-dasharray', L);
        l.el.setAttribute('stroke-dashoffset', L * (1 - easeOut(ph)));
        l.dashed = true;
      } else if (l.dashed) {
        l.el.setAttribute('stroke-dasharray', 'none');
        l.el.setAttribute('stroke-dashoffset', 0);
        l.dashed = false;
      }

      var dead = 0;
      if (n.deadEnd && n.tAbandon != null && T > n.tAbandon) {
        dead = easeInOut(clamp((T - n.tAbandon) / TIMING.wither, 0, 1));
      }
      var col = n.kind === 'reason' ? PALETTE.reason : (n.baseColors || nodeColors(n)).stroke;
      if (dead > 0) col = wither(col, dead);
      if (l.lastCol !== col) { l.el.setAttribute('stroke', col); l.lastCol = col; }
      var op = lerp(0.30, 0.10, dead);
      if (l.vis !== op) { l.el.setAttribute('opacity', op); l.vis = op; }
    }
  }

  /* ---------------------------------------------------------------- camera */

  function activeIndex(T) {
    var lo = 0, hi = S.order.length - 1, best = -1;
    while (lo <= hi) {
      var m = (lo + hi) >> 1;
      if (S.order[m].t0 <= T) { best = m; lo = m + 1; } else hi = m - 1;
    }
    return best;
  }

  function fitCamera(upto) {
    var x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, any = false;
    for (var i = 0; i <= upto && i < S.order.length; i++) {
      var n = S.order[i];
      if (n.x == null) continue;
      any = true;
      var r = baseRadius(n) + 26;
      // labels that survive to the final reveal hang outside the node, on the
      // side facing away from centre — reserve that room or they get clipped
      var lw = (n.labelEl && (n.terminal || n.outcome === 'error' || n.deadEnd)) ? L.labelGap : 0;
      if (n.x - r - (n.x < CX ? lw : 0) < x0) x0 = n.x - r - (n.x < CX ? lw : 0);
      if (n.y - r < y0) y0 = n.y - r;
      if (n.x + r + (n.x >= CX ? lw : 0) > x1) x1 = n.x + r + (n.x >= CX ? lw : 0);
      if (n.y + r > y1) y1 = n.y + r;
    }
    if (!any) return { x: CX, y: CY, k: 1 };
    var pad = 78;
    var k = Math.min((FRAME.w - pad * 2) / Math.max(1, x1 - x0),
                     (FRAME.h - pad * 2) / Math.max(1, y1 - y0));
    return { x: (x0 + x1) / 2, y: (y0 + y1) / 2, k: clamp(k, 0.08, 1.9) };
  }

  function updateCamera(T, dt, instant) {
    var ai = activeIndex(T);
    var follow;
    if (ai < 0) {
      follow = { x: CX, y: CY, k: L.camMaxK };
    } else {
      // Frame the recent stretch of work, not just the one live node — chasing a
      // single node keeps the tree off-screen and the frame mostly empty.
      var lo = Math.max(0, ai - L.camWindow);
      var x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (var i = lo; i <= ai; i++) {
        var q = S.order[i];
        if (q.x == null) continue;
        if (q.x < x0) x0 = q.x; if (q.x > x1) x1 = q.x;
        if (q.y < y0) y0 = q.y; if (q.y > y1) y1 = q.y;
      }
      var act = S.order[ai];
      if (x0 === Infinity) { x0 = x1 = act.x; y0 = y1 = act.y; }
      var pad = 130;
      var k = Math.min((FRAME.w - pad * 2) / Math.max(1, x1 - x0),
                       (FRAME.h - pad * 2) / Math.max(1, y1 - y0));
      follow = {
        x: lerp((x0 + x1) / 2, act.x, L.camBias),
        y: lerp((y0 + y1) / 2, act.y, L.camBias),
        k: clamp(k, L.camMinK, L.camMaxK)
      };
    }

    var revealU = clamp((T - (TIMING.total - TIMING.reveal)) / TIMING.reveal, 0, 1);
    var target = follow;
    if (revealU > 0) {
      var fit = fitCamera(S.order.length - 1);
      var u = easeInOut(revealU);
      target = { x: lerp(follow.x, fit.x, u), y: lerp(follow.y, fit.y, u), k: lerp(follow.k, fit.k, u) };
    }

    if (instant || !S.camInit) {
      S.cam.x = target.x; S.cam.y = target.y; S.cam.k = target.k;
      S.camInit = true;
    } else {
      var fp = 1 - Math.exp(-dt / 300);
      var fk = 1 - Math.exp(-dt / 520);
      S.cam.x += (target.x - S.cam.x) * fp;
      S.cam.y += (target.y - S.cam.y) * fp;
      S.cam.k += (target.k - S.cam.k) * fk;
    }
    world.setAttribute('transform',
      'translate(' + (CX - S.cam.x * S.cam.k) + ',' + (CY - S.cam.y * S.cam.k) + ') scale(' + S.cam.k + ')');
  }

  /* -------------------------------------------------------------- playback */

  var LOOP_END = TIMING.total + TIMING.hold + TIMING.fade;

  function resetPlayback() {
    S.T = 0; S.simCount = 0; S.camInit = false; S.loopPhase = 0;
    svg.style.opacity = 1;
    syncSimulation(0);
    for (var i = 0; i < 40; i++) S.sim.tick();
    updateVisuals(0);
    updateCamera(0, 16, true);
    syncScrub();
  }

  function seek(T, hard) {
    S.T = clamp(T, 0, TIMING.total);
    var back = syncSimulation(S.T);
    if (hard) {
      // a backwards scrub has no history to reflow from — settle the prefix fast
      for (var i = 0; i < 160; i++) S.sim.tick();
      S.camInit = false;
    }
    updateVisuals(S.T);
    updateCamera(S.T, 16, hard);
    syncScrub();
  }

  function frame(now) {
    requestAnimationFrame(frame);
    var dt = Math.min(64, now - (S.lastFrame || now));
    S.lastFrame = now;
    if (!S.tree) return;

    if (S.playing) {
      S.loopPhase += dt * S.speed;
      if (S.loopPhase >= LOOP_END) { resetPlayback(); return; }
      S.T = Math.min(TIMING.total, S.loopPhase);
      if (S.loopPhase > TIMING.total + TIMING.hold) {
        svg.style.opacity = 1 - clamp((S.loopPhase - TIMING.total - TIMING.hold) / TIMING.fade, 0, 1);
      }
      syncSimulation(S.T);
      syncScrub();
    }

    S.sim.tick();
    if (S.sim.alpha() < 0.02) S.sim.alpha(0.02);   // never fully freeze; keep it breathing
    updateVisuals(S.T);
    updateCamera(S.T, dt * S.speed, false);
  }

  /* -------------------------------------------------------------- controls */

  var elPlay = document.getElementById('play');
  var elScrub = document.getElementById('scrub');
  var elSpeed = document.getElementById('speed');
  var elBar = document.getElementById('controls');
  var elDrop = document.getElementById('drop');
  var elFile = document.getElementById('file');
  var elMeta = document.getElementById('meta');

  function syncScrub() {
    if (!elScrub.dragging) elScrub.value = String(Math.round((S.T / TIMING.total) * 1000));
  }

  function setPlaying(p) {
    S.playing = p;
    elPlay.textContent = p ? 'pause' : 'play';
    if (p && S.loopPhase < S.T) S.loopPhase = S.T;
  }

  elPlay.addEventListener('click', function () { setPlaying(!S.playing); });
  elScrub.addEventListener('pointerdown', function () { elScrub.dragging = true; setPlaying(false); });
  window.addEventListener('pointerup', function () {
    if (elScrub.dragging) { elScrub.dragging = false; S.loopPhase = S.T; }
  });
  elScrub.addEventListener('input', function () {
    var t = (+elScrub.value / 1000) * TIMING.total;
    seek(t, t < S.T);
    S.loopPhase = t;
  });
  elSpeed.addEventListener('change', function () { S.speed = +elSpeed.value; });

  window.addEventListener('keydown', function (ev) {
    if (ev.code === 'Space') { ev.preventDefault(); setPlaying(!S.playing); }
    if (ev.key === 'r') { resetPlayback(); setPlaying(true); }
  });

  // Controls get out of the way so a screen recording stays clean.
  var idle;
  function wake() {
    elBar.classList.remove('hidden');
    clearTimeout(idle);
    idle = setTimeout(function () { elBar.classList.add('hidden'); }, 2000);
  }
  window.addEventListener('mousemove', wake);
  window.addEventListener('pointerdown', wake);
  wake();

  /* --------------------------------------------------------------- loading */

  // Label boxes are measured from the rendered glyphs, so nothing may be built
  // until the bundled face has actually landed — measuring in the fallback
  // gives the wrong widths and the long labels get clipped.
  var fontReady = (document.fonts && document.fonts.load)
    ? document.fonts.load('700 29px "Space Grotesk"')
        .then(function () { return document.fonts.ready; })
        .catch(function () {})
    : Promise.resolve();

  function load(text, name) {
    fontReady.then(function () { loadNow(text, name); });
  }

  function loadNow(text, name) {
    var tree;
    try { tree = window.Transcript.parse(text); }
    catch (e) { return fail('could not parse ' + (name || 'file')); }
    if (!tree.nodes.length) return fail('no conversation found in ' + (name || 'file'));

    elDrop.classList.add('gone');
    var s = tree.stats;
    elMeta.textContent = (tree.title || name || 'session') + ' · ' +
      s.action + ' actions · ' + s.error + ' errors · ' + s.deadEnd + ' dead ends';
    buildScene(tree);
    setPlaying(true);
  }

  function fail(msg) {
    elDrop.classList.remove('gone');
    document.getElementById('dropmsg').textContent = msg;
  }

  elFile.addEventListener('change', function () {
    var f = elFile.files && elFile.files[0];
    if (!f) return;
    var fr = new FileReader();
    fr.onload = function () { load(String(fr.result), f.name); };
    fr.readAsText(f);
  });

  ['dragover', 'drop'].forEach(function (t) {
    window.addEventListener(t, function (ev) {
      ev.preventDefault();
      if (t !== 'drop') return;
      var f = ev.dataTransfer && ev.dataTransfer.files && ev.dataTransfer.files[0];
      if (!f) return;
      var fr = new FileReader();
      fr.onload = function () { load(String(fr.result), f.name); };
      fr.readAsText(f);
    });
  });

  /* ------------------------------------------------------------------ boot */

  var params = new URLSearchParams(location.search);
  if (params.get('tune')) {
    params.get('tune').split(',').forEach(function (kv) {
      var p = kv.split(':');
      if (p.length === 2 && L[p[0]] !== undefined) L[p[0]] = parseFloat(p[1]);
    });
  }
  if (params.get('duration')) TIMING.total = Math.max(4000, +params.get('duration') * 1000);
  S.duration = TIMING.total;          // keep the exposed state honest after ?duration=
  if (params.get('speed')) S.speed = elSpeed.value = +params.get('speed');
  LOOP_END = TIMING.total + TIMING.hold + TIMING.fade;

  requestAnimationFrame(frame);

  var src = params.get('file');
  if (src) {
    fetch(src).then(function (r) {
      if (!r.ok) throw new Error(r.status);
      return r.text();
    }).then(function (t) { load(t, src.split('/').pop()); })
      .catch(function () {
        fail('could not read ?file=' + src + ' — browsers block file:// reads, serve the folder or use the picker');
      });
  }

  // handy when tuning, and how the screenshot harness drives the page
  S.seek = seek; S.setPlaying = setPlaying; S.reset = resetPlayback; S.L = L;
  S.retune = function (o) {
    for (var k in o) L[k] = o[k];
    layoutTidy();
    S.nodes.forEach(function (n) { if (!n.hub) { n.x = n.tx; n.y = n.ty; n.vx = n.vy = 0; } });
    buildSimulation(); resetPlayback();
  };
  S.settle = function (n) { for (var i = 0; i < n; i++) S.sim.tick(); updateVisuals(S.T); updateCamera(S.T, 16, true); };
  window.__viz = S;
})();
