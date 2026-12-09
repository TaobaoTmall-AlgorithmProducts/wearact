"""Credentials and endpoint for the Google Gemini Developer API."""

import os
from urllib.parse import quote


def get_api_key(*, required=False):
    key = os.environ.get("GEMINI_API_KEY", "").strip()
    if required and not key:
        raise ValueError("Set GEMINI_API_KEY in the environment")
    return key


def generate_content_url(model):
    return f"https://generativelanguage.googleapis.com/v1beta/models/{quote(model, safe='')}:generateContent"


def response_text(candidate):
    return "".join(
        part.get("text", "")
        for part in candidate["content"]["parts"]
        if not part.get("thought")
    )
