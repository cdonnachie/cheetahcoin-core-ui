# Dashboard for a Cheetahcoin Core node: plain Node.js, no npm packages.
FROM node:22-alpine
LABEL org.opencontainers.image.title="Cheetahcoin Core dashboard" \
      org.opencontainers.image.source="https://github.com/cdonnachie/cheetahcoin-core-ui" \
      org.opencontainers.image.licenses="MIT"

WORKDIR /app
COPY server.js geo.js ./
COPY geo ./geo
COPY public ./public

ENV NODE_ENV=production PORT=3000
USER node
EXPOSE 3000
CMD ["node", "server.js"]
