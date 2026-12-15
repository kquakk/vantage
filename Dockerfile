FROM node:22-alpine

WORKDIR /app
COPY package.json ./
COPY src ./src
COPY api ./api
COPY scripts ./scripts

# The store is a file and a container's filesystem is wiped on every deploy,
# so /data has to be a mounted volume. Declaring VOLUME here is deliberately
# avoided — Railway rejects Dockerfiles that contain it. Attach the volume in
# the host's settings instead, or locally with `docker run -v vantage-data:/data`.
ENV VANTAGE_DATA_FILE=/data/vantage.json

ENV NODE_ENV=production
EXPOSE 3000
CMD ["node", "api/server.js"]
