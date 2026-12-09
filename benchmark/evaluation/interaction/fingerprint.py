"""Fingerprint the interaction evaluation code and judge prompt."""
import ast
import hashlib
from pathlib import Path
from evaluation.common.io import digest
from evaluation.common.paths import ROOT
from evaluation.common.resume import COMMON_FILES

FILES = (*COMMON_FILES, 'evaluation/interaction/records.py',
         'evaluation/interaction/core.py', 'evaluation/interaction/runner.py',
         'evaluation/interaction/fingerprint.py')


def protocol_fingerprint(backend='interaction',root=ROOT):
    if backend != 'interaction':
        raise ValueError('Expected interaction backend')
    files={}
    for name in FILES:
        tree=ast.parse((Path(root)/name).read_text())
        files[name]=hashlib.sha256(ast.dump(tree,include_attributes=False).encode()).hexdigest()
    name='evaluation/interaction/judge_prompt.txt'
    files[name]=hashlib.sha256((Path(root)/name).read_bytes()).hexdigest()
    return digest(files)
