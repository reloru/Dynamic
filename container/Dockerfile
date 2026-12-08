# Renderer: Node 22 (runs the TypeScript sources directly) + Debian's ffmpeg 7.1
# (libx264, libx265, zimg, lame, opus) + libheif tools for HEIC pictures.
# mirror.gcr.io is Google's pull-through cache of Docker Hub official images.
FROM mirror.gcr.io/library/node:22-trixie-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg libheif-examples ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /work

WORKDIR /app
COPY src ./src

ENV NODE_ENV=production
EXPOSE 8080
CMD ["node", "--disable-warning=ExperimentalWarning", "src/server.ts"]
