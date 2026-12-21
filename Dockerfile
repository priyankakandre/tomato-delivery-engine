FROM node:24-alpine

WORKDIR /app

COPY package.json ./
COPY src ./src
COPY scripts ./scripts

RUN mkdir -p /app/data

ENV NODE_ENV=production
ENV PORT=3000
ENV HOST=0.0.0.0
ENV SQLITE_LEDGER_PATH=/app/data/tomato-dispatch.sqlite
ENV PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test

EXPOSE 3000

HEALTHCHECK --interval=15s --timeout=3s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/health').then((probeReply) => process.exit(probeReply.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "src/server.js"]
