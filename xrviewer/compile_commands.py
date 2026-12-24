#!/usr/bin/env python3
# Writes compile_commands.json (for clangd) from the compile lines `make -nB` would run: our sources and the engine's as
# the headset's app compiles them, and the Mac's window.
import json, os, re, shlex, subprocess, sys

here = os.path.dirname(os.path.abspath(__file__))
make = sys.argv[1] if len(sys.argv) > 1 else '/usr/bin/make'
def compiles(target):
    return subprocess.run([make, '-nB', target], cwd=here, capture_output=True, text=True).stdout.splitlines()

lines = compiles('build/xrviewer.apk') + [line for line in compiles('mac') if ' src/mac/' in line]
entries = []
for line in lines:
    if ' -c ' not in line or 'clang' not in line.split()[0]:
        continue
    args = shlex.split(line)
    source = args[args.index('-c') + 1]
    if not source.endswith(('.cpp', '.cc', '.c', '.mm')):
        continue
    entries.append({'directory': here, 'file': os.path.normpath(os.path.join(here, source)), 'arguments': args})
with open(os.path.join(here, 'compile_commands.json'), 'w') as f:
    json.dump(entries, f, indent=1)
print('compile_commands.json:', len(entries), 'files')
