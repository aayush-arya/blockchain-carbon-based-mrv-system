import logging
from contextlib import asynccontextmanager

from fastapi import FastAPI, File, HTTPException, UploadFile
from PIL import UnidentifiedImageError

from .config import settings
from .schemas import AnalyzeResponse, GateReason, HealthResponse, ValidateResponse
from .services.content_gate import run_gate
from .services.inference import HEURISTIC_MODEL_NAME, PRETRAINED_MODEL_NAME, analyze_image

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger("ml-service")


@asynccontextmanager
async def lifespan(_app: FastAPI):
    if settings.model_mode == "pretrained":
        from .services.pretrained_classifier import warm_up

        logger.info("Loading CLIP checkpoint (one-time per process start)...")
        warm_up()
        logger.info("CLIP checkpoint loaded.")
    yield


app = FastAPI(
    title="Blue Carbon MRV - AI/ML Service",
    description=(
        "Ecosystem classification and vegetation coverage estimation for field evidence images. "
        "See docs/AI_PIPELINE.md in the repo root for the model's methodology and limitations."
    ),
    version="0.1.0",
    lifespan=lifespan,
)

MAX_UPLOAD_BYTES = 15 * 1024 * 1024
ALLOWED_CONTENT_TYPES = {"image/jpeg", "image/png", "image/webp", "image/heic", "image/heif"}


@app.api_route("/health", methods=["GET", "HEAD"], response_model=HealthResponse)
async def health() -> HealthResponse:
    model_name = PRETRAINED_MODEL_NAME if settings.model_mode == "pretrained" else HEURISTIC_MODEL_NAME
    return HealthResponse(status="ok", model_mode=settings.model_mode, model_name=model_name)


@app.post("/validate", response_model=ValidateResponse)
async def validate(image: UploadFile = File(...)) -> ValidateResponse:
    """Upload-time gate: is this plausibly a real field photograph? Never raises for a bad
    image - an undecodable, oversized or irrelevant file comes back as verdict=reject."""
    body = await image.read()
    if len(body) == 0:
        raise HTTPException(status_code=400, detail="Empty file")
    if len(body) > MAX_UPLOAD_BYTES:
        raise HTTPException(status_code=400, detail="Image exceeds the 15MB limit")

    try:
        result = run_gate(body)
    except Exception:
        logger.exception("Content gate failed")
        raise HTTPException(status_code=500, detail="Content check failed") from None

    return ValidateResponse(
        verdict=result.verdict,
        reasons=[GateReason(code=r.code, message=r.message, severity=r.severity) for r in result.reasons],
        metrics=result.metrics,
        exif=result.exif,
    )


@app.post("/analyze", response_model=AnalyzeResponse)
async def analyze(image: UploadFile = File(...)) -> AnalyzeResponse:
    if image.content_type not in ALLOWED_CONTENT_TYPES:
        raise HTTPException(status_code=400, detail=f"Unsupported content type: {image.content_type}")

    body = await image.read()
    if len(body) > MAX_UPLOAD_BYTES:
        raise HTTPException(status_code=400, detail="Image exceeds the 15MB limit")
    if len(body) == 0:
        raise HTTPException(status_code=400, detail="Empty file")

    try:
        result = analyze_image(body)
    except (UnidentifiedImageError, OSError) as exc:
        raise HTTPException(status_code=400, detail="Could not decode image") from exc
    except Exception:
        logger.exception("Inference failed")
        raise HTTPException(status_code=500, detail="Inference failed") from None

    return result
