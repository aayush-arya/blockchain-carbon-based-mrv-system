from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_prefix="ML_", extra="ignore")

    model_mode: str = "heuristic"  # heuristic | pretrained
    service_port: int = 8010
    max_image_dimension: int = 2048  # downscale larger images before analysis

    # Evidence-image content gate (see app/services/content_gate.py).
    gate_min_side_px: int = 200  # shorter side below this is not a survey photo
    gate_min_sharpness: float = 15.0  # Laplacian variance below this is badly blurred
    # CLIP relevance (pretrained mode only): probability mass on "coastal wetland" prompts.
    gate_reject_relevance: float = 0.20
    gate_review_relevance: float = 0.50


settings = Settings()
