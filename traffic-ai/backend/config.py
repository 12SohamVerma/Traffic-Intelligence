import os

API_HOST = os.getenv("API_HOST", "0.0.0.0")
API_PORT = int(os.getenv("API_PORT", "8000"))
OSRM_BASE = "https://router.project-osrm.org/route/v1"
CORS_ORIGINS = ["*"]
WS_UPDATE_INTERVAL_SEC = 2
