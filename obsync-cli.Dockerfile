# syntax=docker/dockerfile:1.27.1@sha256:4edf897a3ffa55b89f906fc8cc78afdb3f1834cc9c7083565e611a8a7d5fe99e
#
# Multi-arch (linux/amd64, linux/arm64) image for obsync-cli, the headless
# client. The image holds one file, /app/obsync-cli.mjs, with every dependency
# inlined, so the build stage runs on the builder's own architecture and the
# result is the same for both platforms.
#
#   docker buildx build -f obsync-cli.Dockerfile --platform linux/amd64,linux/arm64 \
#     -t obsync-cli .
#
# The final stage only copies files, so a cross-platform build needs no emulation.
#
# State (the login and the unlocked keys) lives in the /state volume.

# node:26.13.1-bookworm-slim (an LTS line); the CLI itself still supports Node 22.12+.
FROM --platform=$BUILDPLATFORM node:26.13.1-bookworm-slim@sha256:5df79989ed685e09f0a98019db4cebfb22fb9df1a53c0161664a011f7ff6b0f1 AS build

WORKDIR /src
# manifest.json carries the version the bundle reports.
COPY manifest.json ./
WORKDIR /src/plugin
# Dependencies first, so editing source does not reinstall them.
COPY plugin/package.json plugin/package-lock.json ./
RUN npm ci
COPY plugin/esbuild.config.mjs plugin/tsconfig.json ./
COPY plugin/src ./src
COPY plugin/cli ./cli
RUN npm run build:cli \
 # The runtime stage has no RUN (it would need emulation for the other
 # platform), so /state is created here and copied over with its owner set.
 && mkdir -p /out/state

# The same Node image, for the target platform.
FROM node:26.13.1-bookworm-slim@sha256:5df79989ed685e09f0a98019db4cebfb22fb9df1a53c0161664a011f7ff6b0f1

COPY --from=build /src/plugin/dist/obsync-cli.mjs /app/obsync-cli.mjs
# The node user is uid 1000; a fresh named volume takes this owner.
COPY --from=build --chown=1000:1000 /out/state /state

ENV XDG_STATE_HOME=/state
USER 1000:1000
VOLUME /state

ENTRYPOINT ["node", "/app/obsync-cli.mjs"]
