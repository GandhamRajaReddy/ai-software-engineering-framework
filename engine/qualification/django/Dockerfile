FROM python:3.12-slim-bookworm@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64
WORKDIR /app
RUN mkdir -m 755 dist
COPY requirements.txt wheels/ /offline/
RUN python -m pip install --no-cache-dir --disable-pip-version-check --no-index --find-links=/offline -r /offline/requirements.txt
COPY --chmod=0444 server.py ./
COPY --chmod=0444 app.js ./dist/
USER 65534:65534
CMD ["python", "-B", "-u", "server.py"]
