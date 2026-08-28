"""Scrub a Claude Code transcript so it can be shared.

    python3 redact.py <session.jsonl> <out.jsonl> [--scrub-prompts] [--names=map.json]

Does four things, and reports what it changed:

  1. Drops embedded base64 images and thinking-block signatures. Transcripts are typically ~90% screenshots
     of your screen by byte count. They are never drawn by the visualiser, but
     they travel with the file, and they make it ~10x bigger than it needs
     to be.
  2. Rewrites home paths to /home/dev.
  3. Applies NAMES below — put client or project names here. Substitution is
     case-insensitive and preserves nothing, so check the report afterwards.
  4. Masks IPv4 addresses and email addresses.

--scrub-prompts also replaces your typed messages. They are not rendered as
labels (root nodes are deliberately unlabelled), so this only matters if you
are sharing the .jsonl itself rather than a recording.
"""

import json, re, sys, os, collections

# Fill this in before running: the client, employer, product and project names
# that must not appear publicly, each mapped to a stand-in. Longest keys are
# replaced first, and matching is case-insensitive.
#
# Leaving real names in here is its own leak — this file is usually committed,
# so a populated map tells the world exactly which names you were hiding. Keep
# your own in an untracked copy, or pass them via --names.
NAMES = {
    # 'realclientname': 'acme',
    # 'realemployer': 'globex',
}

HOME = re.compile(r'/home/[A-Za-z0-9_.-]+')
SLUG = re.compile(r'-home-[A-Za-z0-9_.-]+')
IPV4 = re.compile(r'\b(?:\d{1,3}\.){3}\d{1,3}\b')
MAIL = re.compile(r'\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b')

counts = collections.Counter()


def scrub_text(s):
    if not isinstance(s, str) or not s:
        return s
    for name in sorted(NAMES, key=len, reverse=True):
        pat = re.compile(re.escape(name), re.I)
        s, n = pat.subn(NAMES[name], s)
        if n: counts['name:' + name] += n
    s, n = HOME.subn('/home/dev', s);  counts['home path'] += n
    s, n = SLUG.subn('-home-dev', s);  counts['project slug'] += n
    s, n = IPV4.subn('0.0.0.0', s);    counts['ip address'] += n
    s, n = MAIL.subn('someone@example.com', s); counts['email'] += n
    return s


def strip_images(node):
    """Replace image payloads in place; return True if anything was dropped."""
    hit = False
    if isinstance(node, dict):
        if node.get('type') == 'image' and isinstance(node.get('source'), dict):
            node['source'] = {'type': 'base64', 'media_type': 'image/png', 'data': ''}
            counts['image dropped'] += 1
            return True
        if node.get('type') == 'image' and isinstance(node.get('file'), dict):
            node['file'] = {'base64': ''}
            counts['image dropped'] += 1
            return True
        for k, v in node.items():
            if k == 'base64' and isinstance(v, str) and len(v) > 256:
                node[k] = ''; counts['image dropped'] += 1; hit = True
            elif k == 'signature' and isinstance(v, str) and len(v) > 256:
                # thinking-block signatures: no content, just bulk
                node[k] = ''; counts['signature dropped'] += 1; hit = True
            elif strip_images(v):
                hit = True
    elif isinstance(node, list):
        for item in node:
            if strip_images(item):
                hit = True
    return hit


def walk(node, scrub_prompts, in_prompt=False):
    if isinstance(node, dict):
        return {k: walk(v, scrub_prompts, in_prompt or k == 'content')
                for k, v in node.items()}
    if isinstance(node, list):
        return [walk(v, scrub_prompts, in_prompt) for v in node]
    return scrub_text(node)


def main():
    args = [a for a in sys.argv[1:] if not a.startswith('--')]
    scrub_prompts = '--scrub-prompts' in sys.argv
    if len(args) != 2:
        print(__doc__); sys.exit(1)
    src, dst = args

    # Keep real names out of this file: --names points at an untracked JSON
    # map, {"realname": "standin", ...}, merged over anything set above.
    for a in sys.argv[1:]:
        if a.startswith('--names='):
            path = a.split('=', 1)[1]
            try:
                extra = json.load(open(path, encoding='utf-8'))
            except (OSError, json.JSONDecodeError) as e:
                print('could not read %s: %s' % (path, e)); sys.exit(1)
            if not isinstance(extra, dict) or not all(
                    isinstance(k, str) and isinstance(v, str) for k, v in extra.items()):
                print('%s must be a JSON object of string -> string' % path); sys.exit(1)
            NAMES.update({k.lower(): v for k, v in extra.items()})
            counts['name map entries loaded'] += len(extra)

    out = []
    for line in open(src, encoding='utf-8'):
        if not line.strip():
            continue
        try:
            rec = json.loads(line)
        except json.JSONDecodeError:
            counts['unparseable line skipped'] += 1
            continue
        strip_images(rec)
        rec = walk(rec, scrub_prompts)
        if scrub_prompts and rec.get('type') == 'user' \
                and isinstance(rec.get('message', {}).get('content'), str):
            rec['message']['content'] = '[prompt redacted]'
            counts['prompt redacted'] += 1
        out.append(rec)

    with open(dst, 'w', encoding='utf-8') as fh:
        for rec in out:
            fh.write(json.dumps(rec) + '\n')

    a, b = os.path.getsize(src), os.path.getsize(dst)
    print('%s -> %s' % (src, dst))
    print('  %.1fMB -> %.2fMB  (%d records)' % (a / 1e6, b / 1e6, len(out)))
    for k, v in sorted(counts.items()):
        if v: print('  %-26s %d' % (k, v))
    if not counts:
        print('  nothing matched — check NAMES at the top of this file')


if __name__ == '__main__':
    main()
