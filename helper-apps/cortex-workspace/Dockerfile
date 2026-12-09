# CVE-2026-111497: pin the upstream fix while distro Brotli packages lag.
FROM ubuntu:24.04 AS brotli-security
RUN apt-get update && apt-get install -y --no-install-recommends build-essential cmake curl ca-certificates
RUN curl -fsSL https://github.com/google/brotli/archive/refs/tags/v1.2.1.tar.gz -o /tmp/brotli.tgz \
    && echo "98d35d11a78dc453aebb7d10c3748f3f73ff78c8267c0dc697b8631f67bf7e8f  /tmp/brotli.tgz" | sha256sum -c - \
    && tar -xzf /tmp/brotli.tgz -C /tmp \
    && cmake -S /tmp/brotli-1.2.1 -B /tmp/build -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=ON -DCMAKE_INSTALL_PREFIX=/usr -DCMAKE_INSTALL_LIBDIR=lib/$(gcc -print-multiarch) \
    && cmake --build /tmp/build -j2 \
    && DESTDIR=/tmp/package cmake --install /tmp/build \
    && printf 'Brotli security round trip\n' > /tmp/plain \
    && /tmp/build/brotli -f /tmp/plain -o /tmp/plain.br \
    && /tmp/build/brotli -d /tmp/plain.br -o /tmp/decoded \
    && cmp /tmp/plain /tmp/decoded \
    && rm -rf /tmp/package/usr/bin /tmp/package/usr/include /tmp/package/usr/share/man \
    && find /tmp/package/usr/lib -name '*.a' -delete \
    && find /tmp/package/usr/lib -type d -name pkgconfig -exec rm -rf {} + \
    && mkdir -p /tmp/package/DEBIAN /tmp/package/usr/share/doc/libbrotli1 \
    && cp /tmp/brotli-1.2.1/LICENSE /tmp/package/usr/share/doc/libbrotli1/copyright \
    && printf 'Package: libbrotli1\nVersion: 1.2.1-0aj1\nArchitecture: %s\nMulti-Arch: same\nDepends: libc6 (>= 2.39)\nMaintainer: AJ Platform\nDescription: Brotli shared libraries with CVE-2026-111497 fixed\n' "$(dpkg --print-architecture)" > /tmp/package/DEBIAN/control \
    && dpkg-deb --build /tmp/package /tmp/libbrotli1-security.deb

# Build the upstream security release until Microsoft's package feed catches up.
FROM golang:1.26.11-bookworm AS blobfuse-security
RUN apt-get update && apt-get install -y --no-install-recommends libfuse3-dev pkg-config ca-certificates
RUN curl -fsSL https://github.com/Azure/azure-storage-fuse/archive/refs/tags/blobfuse2-2.5.6.tar.gz -o /tmp/blobfuse.tgz \
    && echo "61df499ae416d908997bb303c932d3bd38546873f2c4583da14af21328facef6  /tmp/blobfuse.tgz" | sha256sum -c - \
    && mkdir /src && tar -xzf /tmp/blobfuse.tgz -C /src --strip-components=1
WORKDIR /src
ENV GOTOOLCHAIN=local CGO_ENABLED=1
RUN go mod download && go mod verify \
    && go build -mod=readonly -o /out/blobfuse2 . \
    && go build -mod=readonly -o /out/bfusemon ./tools/health-monitor/ \
    && /out/blobfuse2 --version

FROM node:22.23.5-bookworm-slim AS node-runtime
FROM ubuntu:24.04
COPY --from=node-runtime /usr/local/bin/node /usr/local/bin/node

RUN apt-get update && apt-get install -y --no-install-recommends \
    git curl wget jq vim nano htop less tree \
    unzip zip zstd pigz \
    build-essential python3 python-is-python3 python3-pip python3-venv \
    python3-numpy python3-pandas python3-pil python3-matplotlib \
    python3-scipy python3-sklearn python3-openpyxl \
    python3-requests python3-bs4 python3-lxml \
    procps net-tools fuse3 gnupg \
    && rm -rf /var/lib/apt/lists/*

RUN curl -fsSL https://registry.npmjs.org/npm/-/npm-11.21.1.tgz -o /tmp/npm-11.21.1.tgz \
    && echo "dd77c48eb845f4856c2cdba347cfb52bd877a2655a1ea48ff0c4796e3df9dd7b  /tmp/npm-11.21.1.tgz" | sha256sum -c - \
    && mkdir -p /opt/npm-11.21.1 \
    && tar -xzf /tmp/npm-11.21.1.tgz -C /opt/npm-11.21.1 --strip-components=1 \
    && node /opt/npm-11.21.1/bin/npm-cli.js --version \
    && rm -f /usr/local/bin/npm /usr/local/bin/npx \
    && printf '%s\n' '#!/bin/sh' 'exec node /opt/npm-11.21.1/bin/npm-cli.js "$@"' > /usr/local/bin/npm \
    && printf '%s\n' '#!/bin/sh' 'exec node /opt/npm-11.21.1/bin/npx-cli.js "$@"' > /usr/local/bin/npx \
    && chmod +x /usr/local/bin/npm /usr/local/bin/npx \
    && rm /tmp/npm-11.21.1.tgz \
    && rm -rf /usr/local/lib/node_modules/npm /opt/yarn-* \
    && rm -f /usr/local/bin/yarn /usr/local/bin/yarnpkg
# Blobfuse and its monitor are built from the checksum-verified 2.5.6 release.
COPY --from=blobfuse-security /out/blobfuse2 /out/bfusemon /usr/bin/
COPY --from=blobfuse-security /src/LICENSE /usr/share/doc/blobfuse2/LICENSE
RUN curl -fsSL https://registry.npmjs.org/ip-address/-/ip-address-10.7.4.tgz -o /tmp/ip-address.tgz \
    && echo "f9e1d0dd369c002f43770c6ee35942c8078e76d080a1e18e89113eef865f26ff  /tmp/ip-address.tgz" | sha256sum -c - \
    && rm -rf /opt/npm-11.21.1/node_modules/ip-address \
    && mkdir /opt/npm-11.21.1/node_modules/ip-address \
    && tar -xzf /tmp/ip-address.tgz -C /opt/npm-11.21.1/node_modules/ip-address --strip-components=1 \
    && rm /tmp/ip-address.tgz

WORKDIR /app
COPY .npmrc package*.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY . .

RUN mkdir -p /workspace /persist /cloud-files /blob-files /tmp/blobfuse2

COPY --from=brotli-security /tmp/libbrotli1-security.deb /tmp/libbrotli1-security.deb
RUN apt-get update && apt-get upgrade -y \
    && dpkg -i /tmp/libbrotli1-security.deb && rm /tmp/libbrotli1-security.deb \
    && apt-get install -y --no-install-recommends python3-brotli \
    && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' python3-brotli)" ge 1.1.0-2ubuntu0.1 \
    && python3 -c "import brotli; data=b'workspace security canary'; assert brotli.decompress(brotli.compress(data)) == data" \
    && rm -rf /var/lib/apt/lists/*

EXPOSE 3100

HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
    CMD curl -sf http://localhost:3100/health || exit 1

ENTRYPOINT ["/app/entrypoint.sh"]
CMD ["node", "server.js"]
