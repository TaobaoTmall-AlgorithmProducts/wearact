"""Interaction JSONL identity validation."""

from evaluation.common.io import read_jsonl_values


def read_rows(path):
    rows = read_jsonl_values(path)
    ids = [r['annotation_id'] for r in rows]
    if not rows or len(ids) != len(set(ids)):
        raise ValueError('Nonempty rows with unique annotation_id required')
    return rows
