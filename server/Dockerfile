FROM python:3.13-slim

WORKDIR /app

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY app.py remote_control.py shared_cache.py .

EXPOSE 8080

CMD ["sh", "-c", "uvicorn app:app --no-access-log --host 0.0.0.0 --port ${PORT:-8080}"]
