/* parser.js — Claude Code JSONL transcript -> reasoning tree.
 *
 * Schema notes (read from real transcripts in ~/.claude/projects/<slug>/*.jsonl):
 *   Every line is one JSON record. Records carrying `uuid`/`parentUuid` form the
 *   conversation chain; the rest are sidecar state (mode, ai-title, cost-state,
 *   file-history-snapshot, attachment, system).
 *
 *   type:"user"      message.content is either a STRING (a real prompt) or an
 *                    ARRAY of {type:"tool_result", tool_use_id, content, is_error?}.
 *                    The record also carries `toolUseResult` (raw tool payload) and
 *                    `sourceToolAssistantUUID`.
 *   type:"assistant" message.content is an ARRAY of blocks:
 *                    {type:"thinking"} | {type:"text"} | {type:"tool_use", id, name, input}
 *
 * Works in the browser (window.Transcript) and in node (module.exports).
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Transcript = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /* ---------------------------------------------------------------- tools */

  var TOOL_KIND = {
    Read: 'read', NotebookRead: 'read',
    Write: 'write', NotebookEdit: 'write',
    Edit: 'edit', MultiEdit: 'edit',
    Bash: 'bash', BashOutput: 'bash', KillShell: 'bash', KillBash: 'bash',
    Grep: 'search', Glob: 'search', WebSearch: 'search', WebFetch: 'search',
    Task: 'search', Agent: 'search', Explore: 'search'
  };

  function toolKind(name) {
    if (!name) return 'other';
    if (TOOL_KIND[name]) return TOOL_KIND[name];
    return 'other';
  }

  var BASH_SKIP = /^(sudo|env|time|nohup|exec|command)$/;
  // shell preamble — never what the command is actually doing
  var BASH_PREAMBLE = /^(cd|export|set|source|shopt|umask|unset|\.)$/;
  var NOISE = /^(-|--|<|<<|>|>>|\||&|;|\{|\}|\(|\))$/;
  var BASH_KEYWORD = /^(if|then|else|elif|fi|for|do|done|while|until|case|esac|in|not|test|\[|\[\[|\]|\]\])$/;

  // The interesting verb in a shell line. Shell is mostly preamble — `cd x &&`,
  // `export Y=1`, loop keywords, redirects — so walk the tokens and take the
  // first thing that actually looks like a command, plus one argument.
  function bashHead(cmd, n) {
    // redirects are never the point: 2>/dev/null, >out.txt, >&2
    var line = String(cmd).trim().replace(/\d*\s*[<>]+\s*&?\S+/g, ' ');
    var segs = line.split(/\s*(?:&&|\|\||[|;\n])\s*/);
    var fallback = null;

    for (var i = 0; i < segs.length; i++) {
      var t = segs[i].split(/[\s(){}]+/)
        .map(function (x) { return x.replace(/["'`\\]/g, ''); })
        .filter(Boolean);
      while (t.length && (BASH_SKIP.test(t[0]) || BASH_KEYWORD.test(t[0]) ||
                          /^[A-Za-z_][A-Za-z0-9_]*=/.test(t[0]))) t.shift();
      if (!t.length) continue;
      var head = t[0];
      if (head.length < 2 || /^[-$\d]/.test(head)) continue;   // flags, fds, loop vars
      if (BASH_PREAMBLE.test(head)) { if (!fallback) fallback = t; continue; }
      return joinHead(t, n);
    }
    if (fallback) return joinHead(fallback, n);
    return (segs[0] || 'bash').split(/\s+/)[0].replace(/["'`]/g, '') || 'bash';
  }

  // `npm run` and `docker exec` carry no meaning without the word after them —
  // and collapsing `npm run build` and `npm run load-test` to the same label
  // would also make them the same signature, so a switch between them would
  // stop reading as a change of approach.
  var CONNECTOR = /^(run|exec|-m|-c|--)$/;
  var WORDLIKE = /^[A-Za-z0-9._~\/@:+-]/;

  // The command, then its real arguments in order, then its flags if it has no
  // arguments. Flag *values* like /dev/null and format strings are not what the
  // command is about, so they never stand in for one.
  function significant(t) {
    var args = [], flags = [];
    for (var j = 1; j < t.length; j++) {
      var x = t[j];
      if (!x || NOISE.test(x) || /^<</.test(x) || /^\d+$/.test(x)) continue;
      if (/^\/dev\//.test(x) || !WORDLIKE.test(x)) continue;
      if (/^-/.test(x)) flags.push(x); else args.push(shorten(x));
    }
    return [shorten(t[0])].concat(args.length ? args : flags.slice(0, 1));
  }

  // `n` is how many tokens to keep. Labels stay short enough to read; signatures
  // go one deeper, because `kubectl rollout status` and `kubectl rollout undo`
  // are the same two words but emphatically not the same approach — and if they
  // compare equal, abandoning one for the other stops registering as a dead end.
  function joinHead(t, n) {
    var seq = significant(t);
    n = n || 2;
    if (CONNECTOR.test(seq[1]) && seq[2] && n < 3) n = 3;   // `npm run build`
    return seq.slice(0, n).join(' ');
  }

  // A regex reads badly as a label: keep the first alternative and drop the
  // escaping, so `Date\\.now|iat|exp` shows up as `Date.now`.
  function readablePattern(pat) {
    var s = String(pat).split('|')[0];
    s = s.replace(/\\(.)/g, '$1').replace(/[()\[\]^$]/g, '');
    return s.trim() || String(pat);
  }

  // /a/very/long/path/app.js -> app.js
  function shorten(t) {
    if (t.indexOf('/') >= 0 && !/^-/.test(t)) {
      var b = t.split('/').filter(Boolean).pop();
      if (b && b.length <= 20) return b;
    }
    return t;
  }

  // Short, human label for an action node. Kept tight — these are drawn at
  // constant screen size and must survive being scaled to phone width.
  function labelFor(name, input) {
    input = input || {};
    var kind = toolKind(name);
    var s;
    if (kind === 'bash') {
      s = bashHead(input.command || input.description || '');
    } else if (input.file_path || input.notebook_path) {
      s = basename(input.file_path || input.notebook_path);
    } else if (input.pattern) {
      s = readablePattern(input.pattern);
    } else if (input.query) {
      s = input.query;
    } else if (input.url) {
      s = String(input.url).replace(/^https?:\/\//, '').split('/')[0];
    } else if (input.description) {
      s = input.description;
    } else {
      s = name || 'tool';
    }
    return clip(collapse(s), 22);
  }

  // Fuller one-liner, used for the detail readout / title.
  function detailFor(name, input) {
    input = input || {};
    var s = input.command || input.file_path || input.notebook_path ||
            input.pattern || input.query || input.url || input.description ||
            input.prompt || '';
    if (!s && input.questions) s = 'ask: ' + (input.questions[0] || {}).question;
    return clip(collapse(String(s)), 120);
  }

  // Signature = "is this the same approach?". Two errored actions with the same
  // signature are retries; a different signature is a change of plan.
  function signatureFor(name, input) {
    input = input || {};
    var kind = toolKind(name);
    if (kind === 'bash') {
      return 'bash:' + bashHead(input.command || '', 3);
    }
    if (input.file_path || input.notebook_path) return kind + ':' + (input.file_path || input.notebook_path);
    if (input.pattern) return kind + ':' + input.pattern;
    if (input.url) return kind + ':' + input.url;
    if (input.query) return kind + ':' + input.query;
    return kind + ':' + (name || '');
  }

  function basename(p) { return String(p).split('/').filter(Boolean).pop() || String(p); }
  function collapse(s) { return String(s).replace(/\s+/g, ' ').trim(); }
  function clip(s, n) { return s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s; }

  /* -------------------------------------------------------------- records */

  // User strings that are transport plumbing, not somebody typing.
  var META_PREFIX = /^\s*<(bash-input|bash-stdout|bash-stderr|command-name|command-message|command-args|local-command-stdout|system-reminder|user-prompt-submit-hook)\b/;

  function isRealPrompt(rec) {
    if (rec.isMeta) return false;
    var c = rec.message && rec.message.content;
    if (typeof c !== 'string') return false;
    if (!c.trim()) return false;
    if (META_PREFIX.test(c)) return false;
    return true;
  }

  function promptLabel(text) {
    var t = collapse(text);
    var img = t.match(/^\[Image:[^\]]*\]\s*(.*)$/);
    if (img) t = img[1] || 'screenshot';
    return clip(t, 40);
  }

  /* -------------------------------------------------------------- outcome */

  function outcomeFor(block, rec) {
    if (block.is_error) return 'error';
    var tur = rec.toolUseResult;
    if (typeof tur === 'string' && /^\s*error\b/i.test(tur)) return 'error';

    if (tur && typeof tur === 'object' && !Array.isArray(tur)) {
      if (tur.interrupted) return 'error';
      if (typeof tur.stdout === 'string' || typeof tur.stderr === 'string') {
        var out = (tur.stdout || '') + (tur.stderr || '');
        return out.trim() ? 'success' : 'empty';
      }
      if (tur.type === 'image' || tur.file) return 'success';
    }

    var text = '';
    if (typeof block.content === 'string') text = block.content;
    else if (Array.isArray(block.content)) {
      if (block.content.some(function (b) { return b.type === 'image'; })) return 'success';
      text = block.content.filter(function (b) { return b.type === 'text'; })
                          .map(function (b) { return b.text; }).join('\n');
    }
    text = text.trim();
    if (!text) return 'empty';
    if (/^error\b/i.test(text)) return 'error';
    if (/^(no files found|no matches found|found 0 )/i.test(text)) return 'empty';
    return 'success';
  }

  function resultExcerpt(block, rec) {
    var tur = rec.toolUseResult, text = '';
    if (tur && typeof tur === 'object' && typeof tur.stdout === 'string') {
      text = tur.stdout || tur.stderr || '';
    } else if (typeof tur === 'string') text = tur;
    else if (typeof block.content === 'string') text = block.content;
    else if (Array.isArray(block.content)) {
      text = block.content.filter(function (b) { return b.type === 'text'; })
                          .map(function (b) { return b.text; }).join('\n');
    }
    return clip(collapse(text), 160);
  }

  /* ----------------------------------------------------------------- tree */

  function parse(text, opts) {
    opts = opts || {};
    var lines = String(text).split(/\r?\n/);
    var recs = [];
    for (var i = 0; i < lines.length; i++) {
      var l = lines[i];
      if (!l || !l.trim()) continue;
      try { recs.push(JSON.parse(l)); } catch (e) { /* tolerate partial writes */ }
    }

    var nodes = [];
    var byId = Object.create(null);
    var pendingAction = Object.create(null); // tool_use_id -> action node
    var seq = 0;
    var cursor = null;      // where the next thing attaches
    var sessionTitle = null;

    function add(n) {
      n.id = 'n' + (seq);
      n.seq = seq++;
      n.children = [];
      nodes.push(n);
      byId[n.id] = n;
      if (n.parent && byId[n.parent]) byId[n.parent].children.push(n.id);
      return n;
    }

    for (var r = 0; r < recs.length; r++) {
      var rec = recs[r];
      var type = rec.type;

      if (type === 'ai-title' && rec.aiTitle) { sessionTitle = rec.aiTitle; continue; }
      if (type !== 'user' && type !== 'assistant') continue;
      if (rec.isSidechain && !opts.includeSidechains) continue;

      var content = rec.message && rec.message.content;

      /* ---- user ---- */
      if (type === 'user') {
        if (isRealPrompt(rec)) {
          cursor = add({
            kind: 'root',
            label: promptLabel(content),
            detail: clip(collapse(content), 200),
            parent: null,
            ts: rec.timestamp || null
          });
          continue;
        }
        if (Array.isArray(content)) {
          for (var b = 0; b < content.length; b++) {
            var blk = content[b];
            if (blk.type !== 'tool_result') continue;
            var act = pendingAction[blk.tool_use_id];
            if (!act) continue;
            act.outcome = outcomeFor(blk, rec);
            act.result = resultExcerpt(blk, rec);
            act.endTs = rec.timestamp || null;
            delete pendingAction[blk.tool_use_id];
          }
        }
        continue;
      }

      /* ---- assistant ---- */
      if (!Array.isArray(content)) continue;

      var textBits = [], uses = [];
      for (var c = 0; c < content.length; c++) {
        var blk2 = content[c];
        if (blk2.type === 'text' && blk2.text && blk2.text.trim()) textBits.push(blk2.text.trim());
        else if (blk2.type === 'thinking' && blk2.thinking && blk2.thinking.trim()) textBits.push(blk2.thinking.trim());
        else if (blk2.type === 'tool_use') uses.push(blk2);
      }
      if (!textBits.length && !uses.length) continue;

      if (!cursor) {
        cursor = add({ kind: 'root', label: 'session', detail: 'transcript start', parent: null, ts: rec.timestamp || null });
      }

      var anchor = cursor;
      if (textBits.length) {
        anchor = add({
          kind: 'reason',
          label: '',
          detail: clip(collapse(textBits.join(' ')), 200),
          parent: cursor.id,
          ts: rec.timestamp || null
        });
      }

      var last = anchor;
      for (var u = 0; u < uses.length; u++) {
        var use = uses[u];
        var n = add({
          kind: 'action',
          tool: toolKind(use.name),
          toolName: use.name,
          label: labelFor(use.name, use.input),
          detail: detailFor(use.name, use.input),
          signature: signatureFor(use.name, use.input),
          outcome: null,
          parent: anchor.id,          // siblings in one message fan out together
          ts: rec.timestamp || null
        });
        pendingAction[use.id] = n;
        last = n;
      }
      cursor = last;
    }

    // Tool calls with no result in the file (session ended mid-flight).
    for (var k in pendingAction) pendingAction[k].outcome = pendingAction[k].outcome || 'empty';

    markDeadEnds(nodes, byId);
    forkDeadEnds(nodes, byId);
    computeDepth(nodes, byId);
    markTerminals(nodes, byId);

    return {
      title: sessionTitle,
      nodes: nodes,
      links: nodes.filter(function (n) { return n.parent; })
                  .map(function (n) { return { source: n.parent, target: n.id }; }),
      stats: summarise(nodes)
    };
  }

  /* ------------------------------------------------------------ dead ends */

  // An action that errored and was followed by a *different* approach is a dead
  // end. Consecutive failing retries of the same signature collapse into one
  // cluster, abandoned at the moment the approach changes.
  function markDeadEnds(nodes, byId) {
    var actions = nodes.filter(function (n) { return n.kind === 'action'; });
    for (var i = 0; i < actions.length; i++) {
      var a = actions[i];
      if (a.outcome !== 'error' || a.deadEnd) continue;

      var cluster = [a], j = i + 1;
      while (j < actions.length && actions[j].signature === a.signature && actions[j].outcome === 'error') {
        cluster.push(actions[j]); j++;
      }
      var next = actions[j] || null;
      if (next && next.signature === a.signature) continue; // same approach, and it worked — a retry, not a dead end

      var abandonSeq = next ? next.seq : nodes[nodes.length - 1].seq;
      for (var c = 0; c < cluster.length; c++) {
        cluster[c].deadEnd = true;
        cluster[c].abandonSeq = abandonSeq;
        // the reasoning that led into each failed attempt dies with it
        var p = byId[cluster[c].parent];
        if (p && p.kind === 'reason' && p.children.length === 1) {
          p.deadEnd = true; p.abandonSeq = abandonSeq;
        }
      }
      cluster[cluster.length - 1].deadEndTip = true;
      i = j - 1;
    }
  }

  // Re-parent the recovery so a dead end reads as a withered *limb* beside the
  // live one, rather than a segment buried in the middle of a chain.
  function forkDeadEnds(nodes, byId) {
    for (var i = 0; i < nodes.length; i++) {
      var tip = nodes[i];
      if (!tip.deadEndTip) continue;
      var recovery = null;
      for (var c = 0; c < tip.children.length; c++) {
        var ch = byId[tip.children[c]];
        if (ch && !ch.deadEnd) { recovery = ch; break; }
      }
      if (!recovery) continue;

      // hoist to the nearest living ancestor above the dead cluster
      var host = byId[tip.parent];
      while (host && host.deadEnd && host.parent) host = byId[host.parent];
      if (!host || host.id === recovery.parent) continue;

      var old = byId[recovery.parent];
      if (old) old.children = old.children.filter(function (id) { return id !== recovery.id; });
      recovery.parent = host.id;
      host.children.push(recovery.id);
      recovery.recovery = true;
    }
  }

  function computeDepth(nodes, byId) {
    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i], d = 0, p = byId[n.parent];
      while (p && d < 4096) { d++; p = byId[p.parent]; }
      n.depth = d;
    }
  }

  // Where a line of work landed. Note this is deliberately NOT "a leaf": tool
  // calls issued in parallel are all leaves, and blooming every one of them
  // turns a routine fan-out into a fireworks display. A landing is the last
  // thing that worked before the user spoke again.
  function markTerminals(nodes, byId) {
    var bounds = [];
    for (var b = 0; b < nodes.length; b++) if (nodes[b].kind === 'root') bounds.push(nodes[b].seq);
    bounds.push(Infinity);
    for (var s = 0; s < bounds.length - 1; s++) {
      var lo = bounds[s], hi = bounds[s + 1], best = null;
      for (var m = 0; m < nodes.length; m++) {
        var n = nodes[m];
        if (n.seq <= lo || n.seq >= hi) continue;
        if (n.kind !== 'action' || n.deadEnd || n.outcome !== 'success') continue;
        if (!best || n.seq > best.seq) best = n;
      }
      if (best) best.terminal = true;
    }
    void byId;
  }

  function summarise(nodes) {
    var s = { total: nodes.length, roots: 0, reason: 0, action: 0, error: 0, empty: 0, success: 0, deadEnd: 0, terminal: 0, tools: {} };
    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i];
      if (n.kind === 'root') s.roots++;
      else if (n.kind === 'reason') s.reason++;
      else {
        s.action++;
        s.tools[n.tool] = (s.tools[n.tool] || 0) + 1;
        if (n.outcome) s[n.outcome]++;
      }
      if (n.deadEnd) s.deadEnd++;
      if (n.terminal) s.terminal++;
    }
    return s;
  }

  return { parse: parse, toolKind: toolKind };
});
