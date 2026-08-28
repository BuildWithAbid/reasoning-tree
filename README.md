# reasoning tree

Turns a Claude Code session transcript into an animated reasoning tree, drawn
over ~20 seconds and framed 1080×1350 for screen recording.

Open `index.html` in a browser. No build step, no server, no network calls.

---

## The bundled demo

`demo-session.jsonl` ships alongside the app — load it and press play. It is a
**synthetic** transcript, written to exercise the visualiser rather than
recorded from a real run: an agent chasing production 500s through a wrong
theory (raise the memory limit) before finding a per-request interval that is
never cleared.

It is deliberately *not* flattering. An earlier version had parallel
exploration fanning out everywhere and all six tool types in balance, which
looked considerably better and misrepresented how sessions actually go. This
one is calibrated against the real transcript available:

| | demo | real session |
|---|---|---|
| user turns | 3 | 14 |
| nodes | 68 | 241 |
| actions | 44 | 139 |
| actions on abandoned paths | 9% | 5% |
| abandoned attempts | 3 | 7 |
| branch points | 4 | 5 |
| parallel batches | 1 | 0 |
| longest path | 38 | 130 |
| longest run with no branch | 13 | 70 |
| reasoning : actions | 0.48 | 0.63 |
| `bash` share | 75% | 82% |

The real column is a 2.6-hour session measured with `parser.js` itself. Two of
those numbers deserve an asterisk: the `bash` share is inflated because that
session ran under an instruction to prefer shell commands over the file tools,
and the abandoned-attempt count leans on shell exit codes, which over-report —
reading the seven back by hand, four were genuine changes of approach and three
were compound commands whose tail returned non-zero while the work landed.

So it renders as what a session mostly is: a few long ropes, dominated by one
colour, with a couple of frayed ends. The branching tree is the exception, not
the rule. Regenerate or reshape it with `gendemo.py`.

## Getting a transcript

Claude Code writes one JSONL file per session to:

```
~/.claude/projects/<url-encoded-project-path>/<session-id>.jsonl
```

The project folder is the working directory with `/` replaced by `-`, so work
done in `/home/you/work` lands in `~/.claude/projects/-home-you-work/`. Pick the
largest file — long sessions make the best trees.

```sh
ls -laS ~/.claude/projects/*/*.jsonl | head
```

## Before you share one

Transcripts are not safe to hand out as-is. A real one carries absolute home
paths, whatever hostnames and client names came up in the work, and — the part
that surprises people — **base64 screenshots of your screen**, which is usually
most of the file. The session that built this tool was 15.8 MB, of which 14.4 MB
was images.

`redact.py` strips all of that:

```sh
python3 redact.py ~/.claude/projects/<project>/<session>.jsonl session-redacted.jsonl
```

It empties `base64` image payloads and `signature` blobs, rewrites `/home/<you>`
to `/home/dev` and the matching `-home-<you>` project slug, and replaces IPs,
email addresses, and any names you give it. Supply those with
`--names=map.json` pointing at an untracked `{"realname": "standin"}` file —
putting them in `NAMES` in the script works too, but that file is usually
committed, and a populated map tells the world exactly which names you were
hiding. `--scrub-prompts` also blanks
your typed messages, which is worth it if the root nodes would show a brief you
would rather not publish.

It prints a count for every substitution it made, so you can see what it caught.
Read the output, then check the labels the renderer actually puts on screen —
those are what a viewer reads:

```sh
node -e "const T=require('./parser.js'),fs=require('fs');
T.parse(fs.readFileSync('session-redacted.jsonl','utf8')).nodes
  .filter(n=>n.label).forEach(n=>console.log(n.label))" | sort -u
```

`session-redacted.jsonl` is the result of running this on the session that built
the visualiser: 241 nodes, 139 actions, 14 user turns, 7 abandoned attempts.

## Loading one

* **File picker** — click *choose a .jsonl file*, or drop the file anywhere on
  the page.
* **`?file=`** — `index.html?file=session.jsonl` loads a path relative to the
  page and replays it immediately. Browsers refuse `fetch` over `file://`, so
  this needs the folder served: `python3 -m http.server 8000`, then
  `http://localhost:8000/index.html?file=session.jsonl`. The picker works fine
  straight off `file://`.

Extra parameters: `?duration=30` (run length in seconds, default 20),
`?speed=0.5`, and `?tune=key:value,...` for the layout constants in `L` at the
top of `render.js` (`rowGap`, `colGap`, `tidyPull`, `charge`, `camWindow`,
`camMaxK`, `mode`, …). `window.__viz` exposes the live state, `seek`, and
`retune` for tuning against a real session.

## Controls

`play` · scrub · speed. They fade after 2 seconds of no mouse movement, so
leave the pointer alone before you hit record. Space toggles play, `r`
restarts. The animation loops on its own: it holds on the finished tree, fades
out, and grows again.

---

## What it reads

Every line of the transcript is one JSON record. Records carrying
`uuid`/`parentUuid` form the conversation; the rest is sidecar state
(`mode`, `ai-title`, `cost-state`, `file-history-snapshot`, `attachment`,
`system`) and is skipped.

| Record | Shape | Becomes |
| --- | --- | --- |
| `type: "user"`, `message.content` is a **string** | a typed prompt | **root node** — starts a new branch |
| `type: "assistant"`, `text` / `thinking` blocks | prose | **reasoning node**, unlabelled |
| `type: "assistant"`, `tool_use` block | `{id, name, input}` | **action node**, typed and labelled |
| `type: "user"`, `message.content` is an **array** of `tool_result` | matched by `tool_use_id` | **outcome** on the action node |

Plumbing that looks like a user turn but isn't — `<bash-input>`,
`<bash-stdout>`, `<command-name>`, `<system-reminder>`, `isMeta` records — is
filtered out, otherwise every shell command typed into the REPL would open a
false branch.

**Tool types.** `read` (Read, NotebookRead), `write` (Write, NotebookEdit),
`edit` (Edit, MultiEdit), `bash` (Bash, BashOutput, KillShell), `search`
(Grep, Glob, WebSearch, WebFetch, Task), `other` (everything else). Each has
its own hue.

**Outcomes.** `is_error`, an `Error…` payload, or an interrupted command →
**error**. A Bash result with empty stdout *and* stderr, or an empty payload,
or `No files found` → **empty**. Anything else → **success**.

**Shape.** Tool calls issued in one assistant message fan out from the same
reasoning node, so parallel work reads as parallel. Everything else chains.

**Landings.** A successful action blooms only if it is the last thing that
worked before the user spoke again — one bloom per request. Deliberately *not*
"any leaf": tool calls issued in parallel are all leaves, and blooming every
one turns a routine fan-out into a fireworks display.

## Dead ends

> An action followed by an error and then a different approach is a dead end.

Each errored action is compared against the next action by *signature* — the
tool plus its target, so `bash: npm test` and `bash: npm run build` are
different approaches while two runs of `npm test` are one. Consecutive failing
retries of the same signature collapse into a single cluster, abandoned the
moment the approach changes.

The recovery is then re-parented onto the nearest living ancestor above the
cluster. That matters: without it a dead end is a segment buried mid-chain,
and the whole downstream tree would appear to hang off a failure. With it, the
failed attempt hangs off to the side as a withered limb beside the live one —
which is what actually happened, and it's the part worth watching.

Dead branches desaturate and settle at 15% opacity. They never leave the
frame.

---

## The animation

Nodes arrive in transcript order across 17 seconds, weighted so a new
instruction gets a beat and a failure gets time to land. Then:

1. The edge draws from the parent via `stroke-dasharray`, 300 ms.
2. The node scales in from its parent's position and eases out, 380 ms.
3. Action nodes pulse while the tool runs — in their own hue, outcome
   unknown — then settle. A failure turns warm as it lands.
4. Dead branches wither once the failure has had time to read as one.
5. Successful terminal nodes bloom mint, once, briefly.
6. The last 3 seconds pull the camera back to frame the whole tree.

Step 4 is timed, not immediate. The recovery attempt usually starts a couple
of hundred milliseconds after the failure, which would wither the branch
before it had finished arriving — so the fade waits until the node has landed,
run, and turned warm, then lets go.

### Layout

A chain dropped into a force simulation keeps whatever shape it was seeded
with — local forces have no reason to leave a configuration that is already
relaxed. Seeding on a spiral gives concentric rings forever, however the force
constants are tuned. **The seed is the design.**

So the backbone is a tidy tree (`d3.tree`, vertical, fixed node size), which
handles the part that is genuinely structural: a chain becomes a straight run,
a fork splits cleanly, and nothing collides. Every node gets a slot. The
simulation then relaxes *around* those slots — `forceX`/`forceY` toward the
slot, plus charge, link and collide — so the tree breathes, and reflows
continuously as each node arrives rather than being re-rendered.

Vertical suits the material: transcripts are deep and narrow, and so is a
1080×1350 frame. A radial variant is in the code (`?tune=mode:radial`) but
branches overlap near the centre and it wastes the corners.

One wrinkle: a tidy tree centres a parent between its first and last child, and
the work continues from the *last* tool of a fan-out. Left alone, every
parallel batch shoves the trunk a slot to the right and the session drifts
diagonally out of frame. Children are reordered so the one carrying the work
sits in the middle, which keeps the trunk under its parent and splays the
siblings around it.

### Camera

Following the single active node keeps the tree off-screen and the frame
mostly empty. Instead the camera frames a **window of the last 55 nodes**,
pulled 35% toward the active one, with zoom clamped so it never gets tighter
than the work deserves. Exponential smoothing on position and zoom means it
drifts rather than snaps. In the final 3 seconds it interpolates to a
fit-everything transform.

Scrubbing backwards is the one exception: there's no history to reflow from,
so the prefix is rebuilt and settled in one pass.

## Design

The typeface is **Space Grotesk**, bundled as a 22KB variable woff2 rather than
left to a font stack — the labels are measured, positioned and collision-tested
from their rendered glyph widths, so the page waits for the face to load before
building anything. Measuring in a fallback gives the wrong boxes and clips the
long labels.

Background `#0A0A0B` with a radial vignette. Reasoning nodes are soft-edged
white dots, deliberately unlabelled — labelling them buries the tree in text.
Action nodes are low-lightness fills with a bright 1px stroke, one hue per
tool: read teal, write violet, edit green, bash blue, search magenta, other
slate. Two accents carry the story and nothing else uses them — warm
`#FF5A36` for failure, mint `#6FF0C4` for a result that landed. An empty
result keeps its hue but loses its fill, so it reads as hollow.

Labels are counter-scaled against the camera so they hold a constant
on-screen size through the zoom-out — 29px in a 1080-wide frame, ~10.5px once
the whole canvas is squeezed to phone width, which is the legibility floor
this was tuned against. Their widths are measured once from the rendered text
rather than estimated from character count; estimating clipped the long ones.

Two rules keep the frame from filling with words:

* **Collision.** Every frame, labels are ranked — what is happening now, then
  landings, then failures, then the rest — and each one takes its box only if
  nothing better has claimed that space. The occupied set is seeded with the
  nodes themselves, so labels dodge the tree as well as each other.
* **Room.** A session of 55 actions or fewer keeps every label up, since there
  is space for them. A longer one lets ordinary steps go quiet after 1s and
  keeps only failures and landings, so the final reveal carries about a dozen
  words instead of a hundred.

Labels also pick their side from the room actually left in the viewport, not
from which way the node faces, so nothing runs off the frame edge.

## Files

```
index.html            markup and control strip
parser.js             JSONL -> tree (also runs in node: require('./parser.js'))
render.js             layout, animation, camera, controls
style.css             page chrome, such as it is
d3.v7.min.js          vendored so the page makes no network calls
SpaceGrotesk.woff2    bundled for the same reason (SIL OFL 1.1, 22KB)
demo-session.jsonl    synthetic sample session
gendemo.py            regenerates it — edit the acts and re-run
redact.py             scrubs a real transcript for sharing
```

`gendemo.py` writes `demo-session.jsonl` next to itself and uses deterministic
ids, so re-running produces the same file byte for byte. Reshaping the demo
story means editing the acts at the bottom of it: `turn()` takes a line of
reasoning plus a list of tool calls, and **several calls in one `turn()` become
a parallel fan-out** — which is what gives the tree its width.

Dumping a parsed tree for inspection:

```sh
node -e "const T=require('./parser.js'),fs=require('fs');
console.log(JSON.stringify(T.parse(fs.readFileSync(process.argv[1],'utf8')),null,2))" \
  ~/.claude/projects/<project>/<session>.jsonl
```

## Licence

MIT — see [`LICENSE`](LICENSE).

Two vendored files carry their own terms, reproduced in
[`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md): **D3** v7.9.0 (ISC) and
**Space Grotesk** (SIL OFL 1.1, full text in [`OFL.txt`](OFL.txt)). Both are
bundled rather than fetched so the page makes no network calls.

`session-redacted.jsonl` is deliberately absent from this repository and is
listed in `.gitignore`. A redacted transcript is still a real session — the
sample here is the synthetic `demo-session.jsonl`, which you can regenerate or
reshape with `gendemo.py`.
