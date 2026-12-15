FROM node:22-alpine

WORKDIR /app
COPY package.json ./
COPY src ./src
COPY api ./api
COPY scripts ./scripts

# Mount a persistent volume here — the store is a file, and a container's own
# filesystem is wiped on every deploy.
ENV VANTAGE_DATA_FILE=/data/vantage.json
VOLUME ["/data"]

ENV NODE_ENV=production
EXPOSE 3000
CMD ["node", "api/server.js"]
