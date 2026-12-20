"""Tests for the evidence-image content gate.

Graphics are synthesised here (flat-filled comic-style figure, UI screenshot, solid fill) as
stand-ins for 'someone uploads a superhero poster / screenshot / logo'. No third-party artwork
is stored in the repo. Real-photo behaviour is covered by the optional demo-photo test, which
only runs when those (git-ignored) local files exist.
"""

import io
from pathlib import Path

import numpy as np
import pytest
from fastapi.testclient import TestClient
from PIL import Image, ImageDraw

from app.main import app
from app.services.content_gate import evaluate_relevance, run_gate

client = TestClient(app)
REPO_ROOT = Path(__file__).resolve().parents[2]


def _encode(img: Image.Image, fmt: str = "PNG") -> bytes:
    buf = io.BytesIO()
    img.save(buf, fmt)
    return buf.getvalue()


def _comic_figure() -> Image.Image:
    img = Image.new("RGB", (800, 1000), (250, 250, 250))
    d = ImageDraw.Draw(img)
    d.ellipse((250, 100, 550, 400), fill=(200, 16, 30), outline=(0, 0, 0), width=6)
    d.rectangle((300, 400, 500, 800), fill=(30, 60, 180), outline=(0, 0, 0), width=6)
    d.polygon([(300, 400), (200, 700), (300, 800)], fill=(200, 16, 30), outline=(0, 0, 0))
    return img


def _screenshot() -> Image.Image:
    img = Image.new("RGB", (1280, 720), (255, 255, 255))
    d = ImageDraw.Draw(img)
    d.rectangle((0, 0, 1280, 30), fill=(40, 40, 45))
    for y in range(40, 700, 60):
        d.rectangle((40, y, 900, y + 30), fill=(225, 225, 230))
        d.text((50, y + 8), "Settings option row", fill=(30, 30, 30))
    return img


def _textured_photo_like(size: int = 600) -> Image.Image:
    rng = np.random.default_rng(0)
    base = rng.normal(0, 40, (size, size, 3)) + np.array([70, 110, 60])
    return Image.fromarray(base.clip(0, 255).astype("uint8"))


def _codes(result) -> set[str]:
    return {r.code for r in result.reasons}


def test_comic_style_graphic_is_rejected():
    result = run_gate(_encode(_comic_figure()))
    assert result.verdict == "reject"
    assert "synthetic_image" in _codes(result)


def test_screenshot_is_rejected():
    result = run_gate(_encode(_screenshot()))
    assert result.verdict == "reject"
    assert "synthetic_image" in _codes(result)


def test_solid_colour_is_rejected():
    result = run_gate(_encode(Image.new("RGB", (600, 600), (30, 120, 40))))
    assert result.verdict == "reject"


def test_tiny_image_is_rejected():
    result = run_gate(_encode(_textured_photo_like(64)))
    assert "too_small" in _codes(result)
    assert result.verdict == "reject"


@pytest.mark.parametrize("payload", [b"not an image", b"PK\x03\x04 pretend this is a .docx", b""])
def test_non_images_are_rejected_as_undecodable(payload):
    result = run_gate(payload)
    assert result.verdict == "reject"
    assert "undecodable" in _codes(result)


def test_truncated_jpeg_is_rejected():
    good = _encode(_textured_photo_like(), "JPEG")
    assert run_gate(good[: len(good) // 2]).verdict == "reject"


def test_photo_without_camera_metadata_is_flagged_for_review_not_rejected():
    result = run_gate(_encode(_textured_photo_like(), "JPEG"))
    assert result.verdict != "reject"
    assert "no_camera_metadata" in _codes(result)


def test_saturated_teal_water_does_not_count_as_vivid():
    # Underwater/canopy photos are legitimately very saturated teal and green. The 'vivid
    # colours' signal must ignore the green-to-blue band (a real seagrass photo scored 0.89 on
    # an all-hue version of it and was wrongly flagged).
    from app.services.content_gate import compute_metrics

    rng = np.random.default_rng(3)
    arr = rng.normal(0, 35, (400, 400, 3)) + np.array([0, 150, 170])
    metrics = compute_metrics(Image.fromarray(arr.clip(0, 255).astype("uint8")))
    assert metrics["vivid_ratio"] < 0.01


@pytest.mark.skipif(
    not (REPO_ROOT / "mangrove_demo.jpg").exists() or not (REPO_ROOT / "seagrassdemo.jpg").exists(),
    reason="local demo photos (git-ignored) not present",
)
@pytest.mark.parametrize("name", ["mangrove_demo.jpg", "seagrassdemo.jpg"])
def test_real_field_photos_are_never_rejected(name):
    result = run_gate((REPO_ROOT / name).read_bytes())
    assert result.verdict != "reject", [r.message for r in result.reasons]


def test_relevance_thresholds():
    assert evaluate_relevance(0.9, "x") == []
    assert evaluate_relevance(0.35, "x")[0].severity == "review"
    rejected = evaluate_relevance(0.02, "a cartoon or comic book character")
    assert rejected[0].severity == "reject"
    assert "cartoon" in rejected[0].message


def test_validate_endpoint_rejects_graphic_and_accepts_photo_with_review():
    graphic = client.post("/validate", files={"image": ("hero.png", _encode(_comic_figure()), "image/png")})
    assert graphic.status_code == 200
    assert graphic.json()["verdict"] == "reject"
    assert graphic.json()["reasons"][0]["message"]

    photo = client.post(
        "/validate", files={"image": ("site.jpg", _encode(_textured_photo_like(), "JPEG"), "image/jpeg")}
    )
    assert photo.status_code == 200
    assert photo.json()["verdict"] in ("accept", "review")


def test_validate_endpoint_rejects_empty_upload():
    res = client.post("/validate", files={"image": ("empty.jpg", b"", "image/jpeg")})
    assert res.status_code == 400


@pytest.mark.parametrize("size", [(1, 1), (2, 2), (3, 7), (199, 600)])
def test_tiny_images_are_rejected_as_too_small_not_crashed(size):
    # Regression: a 1x1 JPEG made the gradient/Laplacian maths raise, so the AI service returned
    # a 500 and the backend told the user the verification service was "starting up".
    buf = io.BytesIO()
    Image.new("RGB", size, (90, 120, 60)).save(buf, format="PNG")
    result = run_gate(buf.getvalue())
    assert result.verdict == "reject"
    assert [r.code for r in result.reasons] == ["too_small"]

