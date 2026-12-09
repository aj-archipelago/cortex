FROM node:22.23.5-alpine3.24

RUN wget -qO /tmp/npm-11.21.1.tgz https://registry.npmjs.org/npm/-/npm-11.21.1.tgz \
    && echo "dd77c48eb845f4856c2cdba347cfb52bd877a2655a1ea48ff0c4796e3df9dd7b  /tmp/npm-11.21.1.tgz" | sha256sum -c - \
    && mkdir -p /opt/npm-11.21.1 \
    && tar -xzf /tmp/npm-11.21.1.tgz -C /opt/npm-11.21.1 --strip-components=1 \
    && node /opt/npm-11.21.1/bin/npm-cli.js --version \
    && printf '%s\n' '#!/bin/sh' 'exec node /opt/npm-11.21.1/bin/npm-cli.js "$@"' > /usr/local/bin/npm \
    && printf '%s\n' '#!/bin/sh' 'exec node /opt/npm-11.21.1/bin/npx-cli.js "$@"' > /usr/local/bin/npx \
    && chmod +x /usr/local/bin/npm /usr/local/bin/npx \
    && rm /tmp/npm-11.21.1.tgz
WORKDIR /usr/src/app

COPY .npmrc package*.json ./

RUN npm ci --omit=dev --no-audit --no-fund

RUN apk upgrade --no-cache && apk add --no-cache ffmpeg ca-certificates \
    && test "$(apk version -t "$(apk info -v expat | head -1 | sed 's/^expat-//')" 2.10.0-r0)" != '<'

COPY src ./src
COPY function.json ./function.json
# Local storage is the only application directory that needs to be writable.
RUN mkdir -p src/files && chown node:node src/files \
    && rm -rf /usr/local/lib/node_modules/npm /opt/npm-11.21.1 /opt/yarn-* \
    && rm -f /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/yarn /usr/local/bin/yarnpkg

EXPOSE 7071

USER node
CMD [ "node", "src/start.js" ]
