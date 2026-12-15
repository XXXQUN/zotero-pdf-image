"""Build the installable XPI using only the Python standard library."""

import json
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile

root = Path(__file__).resolve().parent
version = json.loads((root / "manifest.json").read_text(encoding="utf-8"))["version"]
output = root / "dist" / f"zotero-pdf-image-v{version}-zotero10.xpi"
output.parent.mkdir(exist_ok=True)

with ZipFile(output, "w", ZIP_DEFLATED) as archive:
    for name in ("manifest.json", "bootstrap.js", "assets/icon-48.png", "assets/icon-96.png"):
        archive.write(root / name, name)

print(output)
