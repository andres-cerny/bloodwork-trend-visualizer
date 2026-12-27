"""Bad phone photos of the public sample sheets, for bench:adapt's `photo` class.

The 133-photo corpus of docs/lab-adaptability.md is made of real reports and
lives on one machine. This makes a stand-in anywhere the public sheets are:
the eight whose patient is fictitious, in four conditions. `hard` is barely
legible on purpose: a second reader is there to catch the first one's mistakes,
and a strong reader makes none on a readable page (docs/openrouter.md).

Needs the page renders a bench:adapt run over the public class leaves behind.
Writes data/photos-sim/ and, as its truth, data/reports/sheet_*.json (both
git-ignored).

    uv run --no-project --with numpy,pillow,pymupdf python tests/bench/degrade_sheets.py
"""
import json
import random
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tools/pipeline"))
from PIL import Image, ImageFilter  # noqa: E402
from scripts import simulate_photos as sim  # noqa: E402

SLUGS = ["breclav_hem_p80", "bulovka_okbi", "euc_p34", "stod_p1", "stod_p2", "stod_p3", "stod_p4", "unilabs_sk_p2"]
PHOTOS, REPORTS = ROOT / "data/photos-sim", ROOT / "data/reports"


def small(im: Image.Image, rng: random.Random, edge: int, blur: float, quality: int) -> Image.Image:
    """At an angle, shrunk, out of focus and over-compressed: a photo forwarded by a messenger."""
    im = sim.cond_angle(im, rng)
    scale = edge / max(im.size)
    im = im.resize((round(im.width * scale), round(im.height * scale)), Image.LANCZOS)
    return sim.jpeg_roundtrip(im.filter(ImageFilter.GaussianBlur(blur)), quality)


CONDITIONS = {
    "dark": lambda im, rng: sim.to_phone(sim.cond_dark(im, rng)),
    "glare": lambda im, rng: sim.to_phone(sim.cond_glare(im, rng)),
    "soft": lambda im, rng: small(im, rng, 1350, 0.9, 45),
    "hard": lambda im, rng: small(im, rng, 1080, 1.05, 40),
}

# On the machine with the real corpus this would replace its manifest and mix
# the sheets into its reports: stop unless every photo listed there is ours.
listed = json.loads((PHOTOS / "manifest.json").read_text()) if (PHOTOS / "manifest.json").exists() else {}
ours = {f"{slug}_p1_{cond}.jpg" for slug in SLUGS for cond in CONDITIONS}
others = [f for f in REPORTS.glob("*.json") if not f.name.startswith("sheet_")]
if set(listed) - ours or others:
    sys.exit(f"{PHOTOS} or {REPORTS} holds other data. Run this only where the real photo corpus is not.")

PHOTOS.mkdir(parents=True, exist_ok=True)
REPORTS.mkdir(parents=True, exist_ok=True)
manifest = {}
for slug in SLUGS:
    page = Image.open(ROOT / f"tests/bench/results/adapt/renders/public/{slug}.png").convert("RGB")
    source = f"{slug}.pdf"
    rows = json.loads((ROOT / f"tests/bench/public_sheets/{slug}.json").read_text())["rows"]
    truth = {"source_file": source, "measurements": [{**r, "source_page": 1} for r in rows]}
    (REPORTS / f"sheet_{slug}.json").write_text(json.dumps(truth, ensure_ascii=False))
    for cond, shoot in CONDITIONS.items():
        name = f"{slug}_p1_{cond}.jpg"
        quality = 60 if cond in ("soft", "hard") else 85
        shoot(page, random.Random(f"{source}#{cond}")).save(PHOTOS / name, "JPEG", quality=quality)
        manifest[name] = {"source_file": source, "pages": [1], "condition": cond}
(PHOTOS / "manifest.json").write_text(json.dumps(manifest, indent=1))
print(f"{len(manifest)} photos -> {PHOTOS}")
