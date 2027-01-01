FROM oven/bun:1.4-slim

WORKDIR /app

COPY package.json ./
COPY src ./src

RUN mkdir -p /data && chown -R bun:bun /app /data
USER bun

ENV PORT=8787 \
    HOST=0.0.0.0 \
    DB_PATH=/data/cloud-auth.sqlite \
    CLOUD_AUTH_KEY_FILE=/data/signing-keys.json

EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD bun -e "const r = await fetch('http://127.0.0.1:8787/health'); if (!r.ok) process.exit(1)"

CMD ["bun", "run", "src/server.ts"]
