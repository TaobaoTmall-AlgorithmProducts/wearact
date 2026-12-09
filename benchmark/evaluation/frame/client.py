"""Frame API configuration and the original JPEG serialization."""

import base64
from io import BytesIO
from typing import List

from PIL import Image

from evaluation.common.credentials import generate_content_url, get_api_key


def encode_pil_image(pil_image: Image.Image):
    # Create an in-memory binary stream
    image_stream = BytesIO()

    # Save the PIL image to the binary stream in JPEG format (you can change the format if needed)
    pil_image.save(image_stream, format="JPEG")

    # Get the binary data from the stream and encode it as base64
    image_data = image_stream.getvalue()
    base64_image = base64.b64encode(image_data).decode("utf-8")

    return base64_image


class JudgeAPI:
    def __init__(self, model, api_key=None):
        api_key = get_api_key(required=True) if api_key is None else api_key
        self.url = generate_content_url(model)
        self.headers = {"x-goog-api-key": api_key, "Content-Type": "application/json"}

    @staticmethod
    def get_image_content(images: List[Image.Image] = None):
        if not images:
            return []
        image_content = [
            {
                "inlineData": {"mimeType": "image/jpeg", "data": encode_pil_image(img)},
            }
            for img in images
        ]
        return image_content
