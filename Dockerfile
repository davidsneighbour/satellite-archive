FROM node:24-slim

ENV NODE_ENV=production
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY src ./src
COPY config ./config

RUN install -d -o node -g node /data
USER node
VOLUME /data

ENTRYPOINT ["node", "src/cli.ts", "--data-dir", "/data"]
CMD ["--help"]
