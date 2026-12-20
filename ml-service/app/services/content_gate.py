"""Evidence-image content gate: decides whether an upload is plausibly a real field photograph
before it is accepted as MRV evidence.

Why this exists: the ecosystem classifier always answers with one of three habitats - it has no
"none of the above" - so a cartoon, a screenshot or a selfie would otherwise be stored and
confidently labelled "mangrove". This gate runs first and can say "this is not field evidence".

It is deliberately LAYERED and honest about what each layer can and cannot catch:

1. Decode safety   - decompression-bomb limit, full decode (rejects corrupt/polyglot files).
2. Size / quality  - too small to be a real survey photo, or badly blurred.
3. Synthetic-image - cheap colour/edge statistics that separate illustrations, logos, memes,
   statistics     screenshots and posters from camera photographs. Runs on a free-tier CPU
                   with numpy only, so it is ALWAYS on. It catches graphics (a Spiderman
                   poster, a logo, a UI screenshot); it can NOT tell a photo of a forest in
                   another country from a mangrove, or a photo of a cat from a seagrass bed.
4. Semantic relevance (CLIP, only when ML_MODEL_MODE=pretrained) - zero-shot comparison against
                   "not a coastal wetland" prompts. This is what catches realistic but
                   irrelevant photos. It needs ~1.5GB RAM, so it is off on the free tier.
5. Metadata        - EXIF presence, GPS, capture time and editing-software tags are returned
                   for the backend to cross-check against what the user claimed.

Verdicts: "reject" (confident it is not field evidence - blocked), "review" (suspicious -
accepted but flagged for a human validator), "accept".
"""

from __future__ import annotations

import io
from dataclasses import dataclass, field
from typing import Literal

import numpy as np
from PIL import ExifTags, Image, UnidentifiedImageError

from ..config import settings

# Anything larger than this many pixels is refused before decoding (decompression-bomb guard).
MAX_PIXELS = 80_000_000
Image.MAX_IMAGE_PIXELS = MAX_PIXELS

Verdict = Literal["accept", "review", "reject"]

EDITING_SOFTWARE_MARKERS = (
    "photoshop",
    "gimp",
    "canva",
    "lightroom",
    "snapseed",
    "picsart",
    "illustrator",
    "affinity",
    "pixlr",
    "figma",
    "midjourney",
    "stable diffusion",
    "dall-e",
    "firefly",
)


@dataclass
class Reason:
    code: str
    message: str
    severity: Literal["review", "reject"]


@dataclass
class GateResult:
    verdict: Verdict
    reasons: list[Reason] = field(default_factory=list)
    metrics: dict[str, float] = field(default_factory=dict)
    exif: dict[str, object] = field(default_factory=dict)


def _decide(reasons: list[Reason]) -> Verdict:
    if any(r.severity == "reject" for r in reasons):
        return "reject"
    if reasons:
        return "review"
    return "accept"


# --------------------------------------------------------------------------------------------
# Metadata
# --------------------------------------------------------------------------------------------


def _to_degrees(value: tuple, ref: str) -> float | None:
    try:
        d, m, s = (float(x) for x in value)
    except (TypeError, ValueError):
        return None
    degrees = d + m / 60.0 + s / 3600.0
    return -degrees if ref in ("S", "W") else degrees


def extract_exif(image: Image.Image) -> dict[str, object]:
    """Camera metadata the backend cross-checks against the user's claimed location/time."""
    out: dict[str, object] = {"present": False}
    try:
        exif = image.getexif()
    except Exception:  # noqa: BLE001 - corrupt EXIF must never break the upload
        return out
    if not exif:
        return out

    out["present"] = True
    tags = {ExifTags.TAGS.get(k, k): v for k, v in exif.items()}
    for key in ("Make", "Model", "Software"):
        if key in tags:
            out[key.lower()] = str(tags[key]).strip()[:80]

    try:
        exif_ifd = exif.get_ifd(ExifTags.IFD.Exif)
        original = exif_ifd.get(0x9003) or tags.get("DateTime")  # DateTimeOriginal
    except Exception:  # noqa: BLE001
        original = tags.get("DateTime")
    if original:
        out["datetime_original"] = str(original)

    try:
        gps = exif.get_ifd(ExifTags.IFD.GPSInfo)
    except Exception:  # noqa: BLE001
        gps = {}
    if gps:
        lat = _to_degrees(gps.get(2), gps.get(1)) if gps.get(2) and gps.get(1) else None
        lng = _to_degrees(gps.get(4), gps.get(3)) if gps.get(4) and gps.get(3) else None
        if lat is not None and lng is not None:
            out["gps_latitude"] = round(lat, 6)
            out["gps_longitude"] = round(lng, 6)
    return out


# --------------------------------------------------------------------------------------------
# Pixel statistics
# --------------------------------------------------------------------------------------------


def _analysis_array(image: Image.Image, side: int = 256) -> np.ndarray:
    small = image.convert("RGB")
    small.thumbnail((side, side), Image.BILINEAR)
    return np.asarray(small)


def compute_metrics(image: Image.Image) -> dict[str, float]:
    rgb = _analysis_array(image)
    f = rgb.astype(np.float32)
    gray = 0.299 * f[..., 0] + 0.587 * f[..., 1] + 0.114 * f[..., 2]

    # Palette concentration: share of pixels in the 8 most common colours after quantising to
    # 4 bits per channel. Photographs spread across hundreds of bins; flat-filled artwork,
    # logos and screenshots pile into a handful.
    q = (rgb >> 4).astype(np.int32)
    keys = (q[..., 0] << 8) | (q[..., 1] << 4) | q[..., 2]
    counts = np.bincount(keys.ravel(), minlength=4096)
    palette_top8 = float(np.sort(counts)[-8:].sum() / keys.size)

    # Flat-region share: pixels whose neighbourhood barely changes. Artwork has big uniform
    # fills; photographs have sensor noise / texture almost everywhere.
    gy, gx = np.gradient(gray)
    grad = np.hypot(gx, gy)
    flat_ratio = float((grad < 2.0).mean())
    strong_edge_ratio = float((grad > 60.0).mean())

    # Sharpness: variance of a Laplacian. Very low = out of focus / smeared.
    lap = (
        -4 * gray[1:-1, 1:-1] + gray[:-2, 1:-1] + gray[2:, 1:-1] + gray[1:-1, :-2] + gray[1:-1, 2:]
    )
    sharpness = float(lap.var())

    # HSV for colour-plausibility checks.
    hsv = np.asarray(Image.fromarray(rgb).convert("HSV")).astype(np.float32)
    hue = hsv[..., 0] * (360.0 / 255.0)
    sat = hsv[..., 1] / 255.0
    val = hsv[..., 2] / 255.0
    # Fully saturated, bright colours OUTSIDE the green-to-blue band. Underwater and canopy
    # photos are legitimately very saturated teal/green/blue (a real seagrass photo scores
    # ~0.9 on an all-hue version of this), so those hues are excluded; saturated reds, oranges,
    # yellows and magentas are rare in real coastal scenes but typical of comic/logo palettes.
    natural_hue = (hue >= 60) & (hue <= 260)
    vivid_ratio = float(((sat > 0.85) & (val > 0.35) & ~natural_hue).mean())
    # Saturated red / magenta hues. Deliberately excludes orange-brown (mud, red mangrove
    # roots, sunsets), which are legitimately common in field photos.
    unnatural_ratio = float((((hue >= 320) | (hue <= 8)) & (sat > 0.55) & (val > 0.3)).mean())

    return {
        "width": float(image.width),
        "height": float(image.height),
        "palette_top8": round(palette_top8, 4),
        "flat_ratio": round(flat_ratio, 4),
        "strong_edge_ratio": round(strong_edge_ratio, 4),
        "sharpness": round(sharpness, 2),
        "vivid_ratio": round(vivid_ratio, 4),
        "unnatural_ratio": round(unnatural_ratio, 4),
    }


def evaluate_metrics(metrics: dict[str, float]) -> list[Reason]:
    reasons: list[Reason] = []
    min_side = min(metrics["width"], metrics["height"])
    if min_side < settings.gate_min_side_px:
        reasons.append(
            Reason(
                "too_small",
                f"The image is only {int(metrics['width'])}x{int(metrics['height'])} pixels - too small to be "
                f"a field survey photo (minimum {settings.gate_min_side_px}px on the short side).",
                "reject",
            )
        )

    if "palette_top8" not in metrics:  # size-only metrics from the early too-small exit
        return reasons

    palette, flat = metrics["palette_top8"], metrics["flat_ratio"]
    unnatural, vivid = metrics["unnatural_ratio"], metrics["vivid_ratio"]

    looks_like_graphic = (palette >= 0.60 and flat >= 0.45) or (unnatural >= 0.25 and palette >= 0.40)
    if looks_like_graphic:
        reasons.append(
            Reason(
                "synthetic_image",
                "This looks like an illustration, poster, logo or screenshot rather than a photograph "
                "taken at the site.",
                "reject",
            )
        )
    elif palette >= 0.50 or vivid >= 0.30 or unnatural >= 0.15:
        reasons.append(
            Reason(
                "unusual_colours",
                "The colours and flat regions are unusual for a field photograph (possible graphic, edited "
                "or filtered image).",
                "review",
            )
        )

    if metrics["sharpness"] < settings.gate_min_sharpness and not looks_like_graphic:
        reasons.append(
            Reason("blurry", "The photo is very blurry, so it is hard to verify as evidence.", "review")
        )
    return reasons


def evaluate_exif(exif: dict[str, object]) -> list[Reason]:
    reasons: list[Reason] = []
    if not exif.get("present"):
        reasons.append(
            Reason(
                "no_camera_metadata",
                "The file has no camera metadata (EXIF). Photos taken on a phone normally carry it; "
                "downloaded, screenshotted or edited images usually do not.",
                "review",
            )
        )
        return reasons
    software = str(exif.get("software", "")).lower()
    if any(marker in software for marker in EDITING_SOFTWARE_MARKERS):
        reasons.append(
            Reason(
                "edited_software",
                f"The file was last saved by image-editing software ({exif.get('software')}).",
                "review",
            )
        )
    return reasons


# --------------------------------------------------------------------------------------------
# Entry point
# --------------------------------------------------------------------------------------------


def run_gate(image_bytes: bytes) -> GateResult:
    """Raises nothing for bad input - undecodable/oversized images come back as a reject."""
    try:
        image = Image.open(io.BytesIO(image_bytes))
        image.load()  # full decode: catches truncated files and most polyglot/garbage payloads
    except Image.DecompressionBombError:
        return GateResult(
            "reject",
            [Reason("too_many_pixels", f"The image has more than {MAX_PIXELS:,} pixels and was refused.", "reject")],
        )
    except (UnidentifiedImageError, OSError, SyntaxError, ValueError):
        return GateResult(
            "reject",
            [Reason("undecodable", "The file could not be read as an image (JPEG, PNG and WebP are supported - convert HEIC photos to JPEG first).", "reject")],
        )

    # Size first: pixel statistics are meaningless on a thumbnail-sized image, and the gradient
    # and Laplacian maths raise on arrays of only a few pixels (a 1x1 file used to crash this
    # with a 500, which the backend then reported as "service unavailable").
    if min(image.size) < settings.gate_min_side_px:
        too_small = evaluate_metrics({"width": float(image.width), "height": float(image.height)})
        return GateResult("reject", too_small, {"width": float(image.width), "height": float(image.height)}, {})

    reasons: list[Reason] = []
    metrics = compute_metrics(image)
    reasons.extend(evaluate_metrics(metrics))

    exif = extract_exif(image)
    reasons.extend(evaluate_exif(exif))

    if settings.model_mode == "pretrained":
        # Imported lazily: torch/transformers are only installed and loaded in pretrained mode.
        from .pretrained_classifier import assess_relevance

        relevance = assess_relevance(image)
        metrics["field_relevance"] = relevance.field_probability
        reasons.extend(evaluate_relevance(relevance.field_probability, relevance.top_distractor))

    return GateResult(_decide(reasons), reasons, metrics, exif)


def evaluate_relevance(field_probability: float, top_distractor: str) -> list[Reason]:
    """Pure decision logic for the CLIP relevance score, kept separate so it can be tested
    without loading the model."""
    if field_probability < settings.gate_reject_relevance:
        return [
            Reason(
                "not_field_scene",
                f"This does not look like a coastal wetland site - it looks more like {top_distractor}.",
                "reject",
            )
        ]
    if field_probability < settings.gate_review_relevance:
        return [
            Reason(
                "uncertain_scene",
                "The AI is not confident this shows a coastal wetland site; a validator should check it.",
                "review",
            )
        ]
    return []
