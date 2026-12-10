# Stage Door sync server. No npm packages: Node's built-in SQLite does the database.
FROM node:24-bookworm-slim
ENV NODE_ENV=production NODE_NO_WARNINGS=1 PORT=8787 DB_PATH=/data/stagedoor.db PUBLIC_DIR=/app/public
WORKDIR /app
COPY server.mjs import.mjs ./
USER node
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8787/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server.mjs"]
