FROM python:3.12.11-slim-bookworm
ARG INSTALL_ML=0
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 PIP_NO_CACHE_DIR=1
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends \
    tesseract-ocr tesseract-ocr-chi-sim tesseract-ocr-eng libreoffice-writer \
    fonts-noto-cjk && rm -rf /var/lib/apt/lists/*
COPY server/requirements.txt server/requirements-ml.txt /tmp/
RUN pip install -r /tmp/requirements.txt && \
    if [ "$INSTALL_ML" = "1" ]; then pip install -r /tmp/requirements-ml.txt; fi
COPY alembic.ini .
COPY server ./server
RUN useradd --uid 10001 --system --create-home zhixu && mkdir /data && chown zhixu /data
USER zhixu
EXPOSE 8000
CMD ["python", "-m", "uvicorn", "server.main:app", "--host", "0.0.0.0", "--port", "8000", "--no-access-log"]
