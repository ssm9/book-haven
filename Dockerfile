FROM node:22-slim AS build
WORKDIR /app
# better-sqlite3/@duckdb's prebuilt binaries don't always match this exact
# image's glibc/Node ABI; python3/make/g++ let node-gyp compile from source
# when that happens instead of failing outright.
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM node:22-slim
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends aria2 python3 make g++ \
  && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY --from=build /app/dist ./dist
EXPOSE 8080
CMD ["node", "dist/server/index.js"]
