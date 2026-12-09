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

# Standalone HTTP service on a maintained Ubuntu runtime.
FROM ubuntu:24.04
RUN apt-get update && apt-get install -y --no-install-recommends python3 python3-venv ca-certificates \
    && python3 -m venv /opt/venv
ENV PATH="/opt/venv/bin:$PATH"

# Install LibreOffice and fonts for headless conversions.
RUN apt-get update && \
    apt-get install -y --no-install-recommends \
    fonts-liberation \
    fonts-dejavu \
    fonts-liberation2 \
    fonts-noto \
    fonts-noto-cjk \
    fonts-noto-color-emoji \
    curl libxinerama1 libxrender1 libxext6 libsm6 libice6 libcairo2 libcups2t64 libglu1-mesa \
    libnss3 libdbus-1-3 libdbus-glib-1-2 libfontconfig1 libglib2.0-0t64 libx11-xcb1 \
    && apt-get clean \
    && rm -rf /var/lib/apt/lists/*

# The distro has not yet classified the November document-import security fixes.
# Use the checksum-verified upstream maintenance release until a backport is verified.
RUN curl -fsSL https://download.documentfoundation.org/libreoffice/stable/26.2.7/deb/x86_64/LibreOffice_26.2.7_Linux_x86-64_deb.tar.gz -o /tmp/libreoffice.tgz \
    && echo "8cd04a88396a9230264ff784ec89cc090cbfd0960c192483ba2b80fa53939416  /tmp/libreoffice.tgz" | sha256sum -c - \
    && mkdir /tmp/libreoffice \
    && tar -xzf /tmp/libreoffice.tgz -C /tmp/libreoffice --strip-components=1 \
    && apt-get update \
    && apt-get install -y --no-install-recommends /tmp/libreoffice/DEBS/*.deb \
    && ln -s /opt/libreoffice26.2/program/soffice /usr/local/bin/libreoffice \
    && ln -s /opt/libreoffice26.2/program/soffice /usr/local/bin/soffice \
    && ldd /opt/libreoffice26.2/program/soffice.bin \
    && libreoffice --version | grep -F "LibreOffice 26.2.7." \
    && rm -rf /tmp/libreoffice /tmp/libreoffice.tgz /var/lib/apt/lists/*

# Set LibreOffice to use headless mode by default
ENV SAL_USE_VCLPLUGIN=svp

# Set the working directory
ENV AzureWebJobsScriptRoot=/home/site/wwwroot \
    AzureFunctionsJobHost__Logging__Console__IsEnabled=true \
    FUNCTIONS_WORKER_RUNTIME=python

# Copy requirements first for better layer caching
WORKDIR /home/site/wwwroot
COPY requirements.txt requirements.lock ./

# Install Python dependencies
RUN python -m pip install --no-cache-dir --upgrade pip==26.2.2 && \
    python -m pip install --no-cache-dir --require-hashes -r requirements.lock

# The converter writes only to its home and temporary directories.
# Package installation is build-only; do not ship pip and its vendored clients.
RUN python -m pip check && python -m pip uninstall -y pip \
    && apt-get purge -y --auto-remove python3-venv python3.12-venv python3-pip-whl python3-setuptools-whl

RUN useradd --create-home --uid 1001 converter
COPY . .
ENV HOME=/home/converter
COPY --from=brotli-security /tmp/libbrotli1-security.deb /tmp/libbrotli1-security.deb
RUN apt-get update && apt-get upgrade -y \
    && dpkg -i /tmp/libbrotli1-security.deb && rm /tmp/libbrotli1-security.deb \
    && rm -rf /var/lib/apt/lists/*

USER converter

# Expose port for standalone server mode
EXPOSE 8080

# Start the application directly (no UNO listener)
CMD ["python", "function_app.py"]
