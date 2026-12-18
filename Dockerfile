FROM python:3.11-slim

WORKDIR /app

COPY server.py ./
COPY public ./public

ENV PORT=8080
ENV DATA_DIR=/var/data/chat30
ENV UPLOADS_DIR=/var/data/chat30/uploads

RUN mkdir -p /var/data/chat30/uploads

EXPOSE 8080

CMD ["python3", "server.py"]
