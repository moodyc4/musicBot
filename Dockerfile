FROM node:22-bookworm-slim AS build

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
COPY tests ./tests
RUN npm test

FROM node:22-bookworm-slim AS runtime

ARG TARGETARCH
ARG YT_DLP_VERSION=latest
ARG DENO_VERSION=latest

ENV NODE_ENV=production \
	LOG_FILE=/app/logs/music-bot.log

WORKDIR /app

RUN apt-get update \
	&& apt-get install -y --no-install-recommends ca-certificates curl ffmpeg python3 python3-venv unzip \
	&& python3 -m venv /opt/yt-dlp \
	&& if [ "${YT_DLP_VERSION}" = "latest" ]; then /opt/yt-dlp/bin/pip install --no-cache-dir --upgrade "yt-dlp[default]"; else /opt/yt-dlp/bin/pip install --no-cache-dir --upgrade "yt-dlp[default]==${YT_DLP_VERSION}"; fi \
	&& ln -s /opt/yt-dlp/bin/yt-dlp /usr/local/bin/yt-dlp \
	&& case "${TARGETARCH}" in \
		amd64) deno_arch=x86_64 ;; \
		arm64) deno_arch=aarch64 ;; \
		*) echo "Unsupported architecture: ${TARGETARCH}" >&2; exit 1 ;; \
	esac \
	&& if [ "${DENO_VERSION}" = "latest" ]; then deno_url="https://github.com/denoland/deno/releases/latest/download/deno-${deno_arch}-unknown-linux-gnu.zip"; else deno_url="https://github.com/denoland/deno/releases/download/v${DENO_VERSION}/deno-${deno_arch}-unknown-linux-gnu.zip"; fi \
	&& curl -fsSL "${deno_url}" -o /tmp/deno.zip \
	&& unzip /tmp/deno.zip deno -d /usr/local/bin \
	&& chmod 0755 /usr/local/bin/deno \
	&& rm -f /tmp/deno.zip \
	&& yt-dlp --version \
	&& deno --version \
	&& ffmpeg -version >/dev/null \
	&& apt-get purge -y --auto-remove curl unzip \
	&& rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --from=build /app/dist ./dist

RUN mkdir -p /app/logs && chown -R node:node /app

USER node

CMD ["node", "dist/index.js"]