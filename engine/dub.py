"""Entry point the desktop app runs:  python -I dub.py <settings.json>   (Gemini key comes in VDUB_GEMINI_KEY)."""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from vdub.run import cli  # noqa: E402

cli()
