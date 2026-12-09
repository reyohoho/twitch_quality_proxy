#!/usr/bin/env python3
"""Append the seven diagnostic probe targets without replacing live credentials/configuration."""
import json
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tarfile
from datetime import datetime, timezone


def merge(root, archive, backup):
    backup.mkdir(parents=True, exist_ok=True, mode=0o700)
    with tarfile.open(archive) as source:
        read = lambda name: json.loads(source.extractfile(name).read())
        config = read('blackbox.yml')
        incoming = {kind: read(kind + '-targets.json') for kind in ('http', 'tls', 'tcp')}
        registry = read('targets.json')
    diagnostics = [item for item in registry['targets'] if re.fullmatch(r'rtp-anal[1-7]\.rte\.net\.ru', item['domain'])]
    if len(diagnostics) != 7 or len({item['domain'] for item in diagnostics}) != 7:
        raise ValueError('Expected exactly seven diagnostic domains')
    domains = {item['domain'] for item in diagnostics}
    ips = {ip for item in diagnostics for ip in item['pinned_ips']}
    files = {}
    for kind, items in incoming.items():
        name = kind + '-targets.json'
        old = json.loads((root / name).read_text())
        selected = [item for item in items if item['labels'].get('domain') in domains or (kind == 'tcp' and item['labels'].get('ip') in ips)]
        known = {json.dumps(item, sort_keys=True) for item in old}
        for item in selected:
            key = json.dumps(item, sort_keys=True)
            if key not in known: old.append(item); known.add(key)
        files[name] = old
    old = json.loads((root / 'blackbox.yml').read_text())
    for item in incoming['tls']:
        if item['labels'].get('domain') in domains:
            module = item['labels']['module']
            old['modules'][module] = config['modules'][module]
    files['blackbox.yml'] = old
    old = json.loads((root / 'targets.json').read_text())
    known = {item['domain'] for item in old['targets']}
    for item in diagnostics:
        if item['domain'] not in known: old['targets'].append(item)
        old.setdefault('dns_answers', {})[item['domain']] = item['current_ips']
    files['targets.json'] = old
    for name, value in files.items():
        path = root / name
        if not (backup / name).exists(): shutil.copy2(path, backup / name)
        temp = root / (name + '.diagnostics-new')
        temp.write_text(json.dumps(value, ensure_ascii=False, indent=2) + '\n')
        temp.chmod(path.stat().st_mode & 0o777)
        temp.replace(path)
    return len(domains)


if __name__ == '__main__':
    root = Path('/etc/rte-monitor')
    backup = Path('/var/backups/rte-diagnostics-monitor-' + datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ'))
    try:
        count = merge(root, sys.argv[1], backup)
        subprocess.run(['curl', '--fail', '--silent', '--show-error', '--max-time', '5', '-X', 'POST', 'http://127.0.0.1:19115/-/reload'], check=True)
        subprocess.run(['systemctl', 'kill', '-s', 'HUP', 'rte-monitor-agent.service'], check=True)
        print('Added %s diagnostic domains; existing jobs, credentials and remote_write preserved; backup %s' % (count, backup))
    except Exception:
        for path in backup.glob('*'):
            shutil.copy2(path, root / path.name)
        subprocess.run(['curl', '--silent', '--max-time', '5', '-X', 'POST', 'http://127.0.0.1:19115/-/reload'])
        raise
