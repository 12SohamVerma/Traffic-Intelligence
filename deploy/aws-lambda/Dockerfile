# Traffic AI — Flask YOLO inference service for AWS Lambda
# Adapted from Dockerfile.ai. The AWS Lambda Web Adapter runs the unchanged Flask app behind a
# Lambda Function URL; Lambda's filesystem is read-only except /tmp, so all writable paths point there.
FROM python:3.11-slim-bookworm

COPY --from=public.ecr.aws/awsguru/aws-lambda-adapter:0.9.1 /lambda-adapter /opt/extensions/lambda-adapter

ENV PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1 \
    PORT=8080 \
    AWS_LWA_PORT=8080 \
    AWS_LWA_READINESS_CHECK_PATH=/health \
    YOLO_CONFIG_DIR=/tmp/Ultralytics \
    MPLCONFIGDIR=/tmp/matplotlib \
    TORCH_HOME=/tmp/torch \
    HOME=/tmp \
    GPS_HISTORY_CSV=/tmp/gps_history.csv

RUN apt-get update && apt-get install -y --no-install-recommends libgl1 libglib2.0-0 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
# CPU-only torch keeps the image ~2 GB smaller than the default CUDA wheels
RUN pip install torch torchvision --index-url https://download.pytorch.org/whl/cpu
COPY ai_models/requirements.txt ./ai_models/requirements.txt
RUN pip install -r ai_models/requirements.txt "flask>=3.0,<4"

COPY . .
# Directories the app creates at import time must already exist (read-only filesystem at runtime)
RUN mkdir -p static ai_models/weights && chmod -R a+rX /app

CMD ["python", "ai_api.py"]
