"""Generates demo-session.jsonl — the synthetic sample session.

Writes a transcript in Claude Code's real on-disk JSONL shape, so the parser
treats it exactly like a recorded one. The story is shaped for the visualiser:
parallel exploration up top, all six tool types, three dead ends at different
depths, one landing per request.

Edit the acts at the bottom and re-run:  python3 gendemo.py
"""

import json, datetime, os

recs = []; parent = None; clock = [0]

# Deterministic rather than uuid4: re-running should produce the same file
# byte for byte, not a whole new set of ids.
_uid = [0]
def uid():
    _uid[0] += 1
    h = '%032x' % (_uid[0] * 0x9E3779B97F4A7C15)
    return '-'.join([h[:8], h[8:12], h[12:16], h[16:20], h[20:32]])

def stamp():
    t = datetime.datetime(2026, 8, 24, 9, 14, 0) + datetime.timedelta(seconds=clock[0])
    clock[0] += 7
    return t.isoformat() + 'Z'

def base(t):
    global parent
    u = uid()
    r = {'parentUuid': parent, 'isSidechain': False, 'type': t, 'uuid': u,
         'timestamp': stamp(), 'sessionId': 'demo', 'version': '2.0.0',
         'cwd': '/repo', 'userType': 'external', 'gitBranch': 'fix/session-drop',
         'entrypoint': 'cli'}
    parent = u
    return r

def prompt(text):
    r = base('user'); r['message'] = {'role': 'user', 'content': text}
    r['promptSource'] = 'typed'; recs.append(r)

_n = [0]
def tid():
    _n[0] += 1; return 'toolu_demo%06d' % _n[0]

def turn(text, calls):
    """calls: list of (name, input, outcome, payload). Several = a real fan-out."""
    ids = []
    r = base('assistant')
    content = []
    if text: content.append({'type': 'text', 'text': text})
    for name, inp, _o, _p in calls:
        i = tid(); ids.append(i)
        content.append({'type': 'tool_use', 'id': i, 'name': name, 'input': inp})
    r['message'] = {'role': 'assistant', 'model': 'claude-opus-5', 'content': content}
    r['requestId'] = 'req_' + uid().replace('-', '')[:12]
    recs.append(r)
    for i, (name, inp, outcome, payload) in zip(ids, calls):
        rr = base('user')
        blk = {'type': 'tool_result', 'tool_use_id': i, 'content': payload}
        if outcome == 'error': blk['is_error'] = True
        rr['message'] = {'role': 'user', 'content': [blk]}
        if name == 'Bash':
            rr['toolUseResult'] = ({'stdout': '', 'stderr': '', 'interrupted': False,
                                    'isImage': False, 'noOutputExpected': False}
                                   if outcome == 'empty' else
                                   ('Error: ' + payload if outcome == 'error' else
                                    {'stdout': payload, 'stderr': '', 'interrupted': False,
                                     'isImage': False, 'noOutputExpected': False}))
        else:
            rr['toolUseResult'] = payload
        rr['sourceToolAssistantUUID'] = parent
        recs.append(rr)

def ok(name, inp, payload='done'): return (name, inp, 'success', payload)
def err(name, inp, payload='failed'): return (name, inp, 'error', payload)
def empty(name, inp): return (name, inp, 'empty', '')

def b(cmd, out='ok'): return ok('Bash', {'command': cmd}, out)
def bx(cmd, out='failed'): return err('Bash', {'command': cmd}, out)
def b0(cmd): return empty('Bash', {'command': cmd})
def rd(path, out='...'): return ok('Read', {'file_path': path}, out)
def ed(path): return ok('Edit', {'file_path': path}, 'updated')
def wr(path): return ok('Write', {'file_path': path}, 'created')
def gp(pat, out='matches'): return ok('Grep', {'pattern': pat}, out)

# ============================================================================
# Calibrated against the one real transcript available: bash-dominant, a long
# unbroken grind, only a handful of branch points, and roughly one action in
# fourteen spent on an approach that got abandoned. Parallel batches are kept
# rare (that session had none, though batching independent reads is a normal
# pattern) — so most turns issue a single tool call, which is what makes a real
# session read as a rope rather than a tree.
# ============================================================================

prompt("checkout is throwing 500s in prod since about 9am. the logs aren't "
       "showing anything useful. dig in and find it")

# --- triage -----------------------------------------------------------------
turn("Let me see what production is actually doing before reading any code.",
     [b('kubectl get pods -n prod', 'checkout-7d9f4b  1/2  CrashLoopBackOff  6')])
turn("", [b('kubectl logs deploy/checkout --tail 200', '...stack tail only')])
turn("Only the tail. Pulling the container that died.",
     [b('kubectl logs deploy/checkout --previous --tail 200', 'FATAL: JS heap out of memory')])
turn("", [b('kubectl describe pod checkout-7d9f4b', 'Last State: OOMKilled')])
turn("OOMKilled, twice in the last hour. Checking what it is allowed to use.",
     [rd('/repo/k8s/checkout.yaml', 'limits:\n  memory: 512Mi')])
turn("", [b('kubectl top pod -n prod', 'checkout-7d9f4b  481Mi')])

# --- dead end 1: it is not the limit ----------------------------------------
turn("481 of 512. Tight. Raising it to see whether it is genuinely a ceiling "
     "problem or something retaining memory.", [ed('/repo/k8s/checkout.yaml')])
turn("", [b('kubectl apply -f k8s/checkout.yaml', 'configured')])
turn("", [bx('kubectl rollout status deploy/checkout', 'timed out waiting for condition')])
turn("Still dying, just later. Giving it longer in case it is slow to warm.",
     [bx('kubectl rollout status deploy/checkout --timeout 5m', 'deployment exceeded progress deadline')])
turn("A bigger ceiling only moved the crash. It is a leak, not a limit. "
     "Rolling the change back before I go further.", [b('kubectl rollout undo deploy/checkout')])

# --- hunt the leak ----------------------------------------------------------
turn("Something is holding references. Starting from what shipped today.",
     [b('git log --oneline --since=midnight', 'a4f21c9 cart: keep totals live')])
turn("", [b('git show a4f21c9 --stat', '2 files changed')])
turn("Reading both files that moved.",
     [rd('/repo/src/checkout/cart.ts'), rd('/repo/src/checkout/session.ts')])
turn("", [gp('setInterval|setTimeout', 'src/checkout/cart.ts:64')])
turn("An interval is registered per request. Checking whether anything clears it.",
     [gp('clearInterval', 'no matches')])
turn("Nothing clears it. Confirming against a local heap probe.",
     [b('node scripts/heap-probe.js --requests 200', 'heap 41MB -> 96MB')])
turn("", [b('node scripts/heap-probe.js --requests 1000', 'heap 41MB -> 402MB')])
turn("Linear in request count. That is the leak.", [rd('/repo/src/checkout/cart.ts')])

# --- dead end 2: the obvious fix is wrong -----------------------------------
turn("Clearing it when the response finishes is the obvious fix.",
     [ed('/repo/src/checkout/cart.ts')])
turn("", [bx('npm test', '4 failing - cart.spec.ts: clearInterval called twice')])
turn("The finish handler can fire twice on a keep-alive socket, so that "
     "double-frees. Backing it out and tying it to the cart instead.",
     [b('git checkout src/checkout/cart.ts')])

# --- the actual fix ---------------------------------------------------------
turn("Binding the interval to the cart's own lifecycle, not the request's.",
     [ed('/repo/src/checkout/cart.ts')])
turn("", [b('npm test', '212 passing')])
turn("", [b('node scripts/heap-probe.js --requests 1000', 'heap 41MB -> 44MB')])
turn("Flat across a thousand requests. Building it.", [b('npm run build', 'built in 18.2s')])
turn("", [b('docker build -t checkout:leak-fix .', 'sha256:1c9a4f')])

prompt("that explains it. add a test that would have caught this")

turn("A test that asserts the interval count is stable across requests.",
     [wr('/repo/tests/cart-leak.test.ts')])
turn("", [bx('npm test -- cart-leak', 'timeout: 5000ms exceeded')])
turn("It is waiting on real timers. Switching to fake ones.",
     [ed('/repo/tests/cart-leak.test.ts')])
turn("", [b('npm test -- cart-leak', '1 passing')])
turn("", [b('npm test', '213 passing')])
turn("Confirming it actually fails against the old code.",
     [b('git stash push src/checkout/cart.ts', 'stashed')])
turn("", [b('npm test -- cart-leak', '1 failing, as expected')])
turn("", [b('git stash pop', 'restored')])
turn("Fails without the fix, passes with it. Full suite once more.",
     [b('npm test', '213 passing')])

prompt("ship it")

turn("Rolling it out.", [b('npm run build', 'built in 17.9s')])
turn("", [b0('npm audit --production')])
turn("", [b('docker push registry/checkout:leak-fix', 'pushed')])
turn("", [b('kubectl set image deploy/checkout app=registry/checkout:leak-fix', 'image updated')])
turn("", [b('kubectl rollout status deploy/checkout', 'successfully rolled out')])
turn("", [b('kubectl top pod -n prod', 'checkout-9a1c2d  63Mi')])
turn("63Mi and steady.", [b('curl -sS https://api.internal/checkout/health', '{"status":"ok"}')])

recs.append({'type': 'ai-title', 'aiTitle': 'Checkout 500s: per-request interval leaking memory',
             'sessionId': 'demo'})

out = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'demo-session.jsonl')
open(out, 'w').write('\n'.join(json.dumps(r) for r in recs) + '\n')
print('wrote', len(recs), 'records ->', out)
