"""Protocol fingerprints and strict same-run validation."""

import ast
import hashlib
import json
from pathlib import Path

from evaluation.common.io import digest
from evaluation.common.paths import ROOT

COMMON_FILES = (
    "evaluation/common/io.py",
    "evaluation/common/tasks.py",
    "evaluation/common/credentials.py",
    "evaluation/common/media.py",
    "evaluation/common/budget.py",
)
PROTOCOL_FILES = {
    "frame": (
        *COMMON_FILES,
        "evaluation/frame/runner.py",
        "evaluation/frame/protocol.py",
        "evaluation/frame/preprocessing.py",
        "evaluation/frame/sampling.py",
        "evaluation/frame/client.py",
    ),
}
PROMPTS = {
    "frame": "evaluation/frame/prompt.txt",
}


def protocol_fingerprint(backend, root=ROOT):
    """Hash ASTs and exact prompt bytes using logical, project-relative file names."""
    files = {}
    for relative in PROTOCOL_FILES[backend]:
        tree = ast.parse((root / relative).read_text())
        files[relative] = hashlib.sha256(
            ast.dump(tree, include_attributes=False).encode()
        ).hexdigest()
    files[PROMPTS[backend]] = hashlib.sha256((root / PROMPTS[backend]).read_bytes()).hexdigest()
    return digest(files)


def validate_signature(contract_path, signature):
    """Only resume the same inputs and scoring code, under the existing run lock."""
    path = Path(contract_path)
    if path.exists() and json.loads(path.read_text()).get("signature") != signature:
        raise ValueError("Different run/inputs/protocol: choose a new output directory")
