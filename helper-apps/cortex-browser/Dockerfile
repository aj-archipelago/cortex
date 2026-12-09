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

# Pin the reviewed stable browser independently of Playwright's bundled channel.
FROM ubuntu:24.04 AS chrome-security
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates unzip
RUN curl -fsSL https://storage.googleapis.com/chrome-for-testing-public/158.0.8127.36/linux64/chrome-linux64.zip -o /tmp/chrome.zip \
    && echo "dba9cc838e1ce269c33ea68170881127bd15d078fc3ca5891c90802819a4d7c7  /tmp/chrome.zip" | sha256sum -c - \
    && unzip -q /tmp/chrome.zip -d /opt/chrome \
    && chmod 4755 /opt/chrome/chrome-linux64/chrome_sandbox

FROM ubuntu:24.04
RUN apt-get update && apt-get install -y --no-install-recommends python3 python3-venv ca-certificates libatomic1 \
    && python3 -m venv /opt/venv
ENV PATH="/opt/venv/bin:$PATH"

ENV AzureWebJobsScriptRoot=/home/site/wwwroot \
    AzureFunctionsJobHost__Logging__Console__IsEnabled=true \
    WEBSITES_INCLUDE_CLOUD_CERTS=true \
    CORTEX_BROWSER_EXECUTABLE_PATH=/opt/chrome/chrome-linux64/chrome \
    HOME=/home/browser \
    PORT=8080

RUN apt-get update && apt-get install -y --no-install-recommends \
    fonts-liberation fonts-noto fontconfig ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY requirements.txt requirements.lock /tmp/
RUN python -m pip install --no-cache-dir --upgrade pip==26.2.2 \
    && python -m pip install --no-cache-dir --require-hashes -r /tmp/requirements.lock \
    && python -m playwright install-deps chromium
COPY --from=chrome-security /opt/chrome /opt/chrome
RUN "$CORTEX_BROWSER_EXECUTABLE_PATH" --version | grep -F "158.0.8127.36"
# Package installation is build-only; do not ship pip and its vendored clients.
RUN python -m pip check && python -m pip uninstall -y pip \
    && apt-get purge -y --auto-remove python3-venv python3.12-venv python3-pip-whl python3-setuptools-whl

RUN useradd --create-home --uid 1001 browser \
    && mkdir -p /home/site/wwwroot /home/LogFiles \
    && chown -R browser:browser /home/site /home/LogFiles
WORKDIR /home/site/wwwroot
COPY --chown=browser:browser . .
COPY --from=brotli-security /tmp/libbrotli1-security.deb /tmp/libbrotli1-security.deb
RUN apt-get update && apt-get upgrade -y \
    && dpkg -i /tmp/libbrotli1-security.deb && rm /tmp/libbrotli1-security.deb \
    && rm -rf /var/lib/apt/lists/*

USER browser
EXPOSE 8080

CMD ["python", "function_app.py"]
