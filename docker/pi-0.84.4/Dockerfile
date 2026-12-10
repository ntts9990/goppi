FROM node:24-bookworm-slim@sha256:ba849c60be29959425b8734d57b8b4b7d56f98edd9504c9af091d5281095a71e

RUN apt-get update \
    && apt-get install -y --no-install-recommends bash ca-certificates git ripgrep \
    && rm -rf /var/lib/apt/lists/* \
    && npm install --global --ignore-scripts --no-audit --no-fund @earendil-works/pi-coding-agent@0.84.4 \
    && mkdir -p /work /tmp/goppi-home /usr/share/doc/goppi-pi \
    && chown 65532:65532 /work /tmp/goppi-home

COPY THIRD_PARTY_NOTICES.txt /usr/share/doc/goppi-pi/THIRD_PARTY_NOTICES.txt

ENV HOME=/tmp/goppi-home
USER 65532:65532
WORKDIR /work
ENTRYPOINT ["pi"]
