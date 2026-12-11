"""Emit digests only. Paths and contents of private fixture files stay local."""
import hashlib
import json
import os
import pathlib
import platform
import subprocess
import sys
root = pathlib.Path.cwd()
tmp = pathlib.Path(sys.argv[1])
here = pathlib.Path(__file__).parent
def cmd(*args):
    return subprocess.check_output(args).decode().strip()
def digest(data):
    return hashlib.sha256(data).hexdigest()
def manifest(base, names):
    records = []
    for name in sorted(names):
        p = base / name
        if p.is_symlink():
            value = b"link" + os.fsencode(os.readlink(p))
        elif p.is_file():
            value = b"file" + p.read_bytes()
        elif not p.exists():
            value = b"deleted"
        else:
            continue
        records.append(os.fsencode(name) + b"\0" + hashlib.sha256(value).digest())
    return {"entries": len(records), "sha256": digest(b"".join(records))}
def tree(base):
    return manifest(base, [str(p.relative_to(base)) for p in base.rglob("*")])
names = subprocess.check_output(["git","ls-files","-co","--exclude-standard","-z"]).decode().split("\0")
records = dict(head=cmd("git","rev-parse","HEAD"), implementation=manifest(root,[n for n in names if n and not n.startswith("eval/phase81/phase-d/")]),
    fixture={n:tree(tmp/n) for n in ["storefront","halper","nmf"]},
    groundTruth={p.name:digest(p.read_bytes()) for p in here.parent.glob("*tasks-and-ground-truth.json")},
    halperCommit=cmd("git","-C",str(tmp/"halper") if (tmp/"halper/.git").exists() else "../Halper/updatedSdk","rev-parse","HEAD"),
    nmfCommit=cmd("git","-C",str(tmp/"nmf-git"),"rev-parse","HEAD"),
    build=tree(tmp/"server/dist"),runner=digest((here/"evaluate.cjs").read_bytes()),
    node=cmd("node","--version"),tsc=cmd("server/node_modules/.bin/tsc","--version"),rust=cmd("rustc","--version"),
    platform=platform.platform(),arch=platform.machine(),cpu=platform.processor(),
    configuration={k:v for k,v in os.environ.items() if k.startswith("CODETRAXIS_EXP_") and v in ("0","1")})
(here/"results/identity.json").write_text(json.dumps(records,indent=2)+"\n")
