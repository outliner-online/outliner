# Must match the Playwright version resolved in client/package-lock.json: the
# image ships the browser bundle for exactly this release, and a mismatch makes
# every E2E test fail at browserType.launch with "Executable doesn't exist".
FROM mcr.microsoft.com/playwright:v1.66.1-jammy

# Install Java and OS utilities through a bounded, fail-closed acquisition path.
COPY scripts/install-test-container-os-packages.sh /usr/local/bin/install-test-container-os-packages
RUN /usr/local/bin/install-test-container-os-packages \
    openjdk-21-jre-headless xvfb lsof netcat-openbsd curl sudo python3-venv python3-pip git-lfs

# Install global npm packages
COPY .firebase-tools-version /tmp/firebase-tools-version
RUN npm install -g "firebase-tools@$(cat /tmp/firebase-tools-version)" dotenv-cli cross-env @dotenvx/dotenvx dprint pm2

# Create cache directories
WORKDIR /cache
COPY .firebase-tools-version ./

# Copy package files
# We use a pattern to avoid errors if directories don't exist, though we know they do.
# But COPY requires explicit paths.
# Copy scripts and package files
COPY package.json package-lock.json ./
COPY patches/ ./patches/
RUN npm ci
COPY scripts/ scripts/
# Bake the scripts/ CLI dependencies (playwright, pm2, dprint, ...) into the
# image too: the E2E setup-test-env action symlinks this into the checkout
# instead of running `npm ci` in scripts/ on every matrix shard.
RUN cd scripts && npm ci
COPY firebase.json firebase.emulator.json .firebaserc ecosystem.config.cjs ./
COPY client/package.json client/package-lock.json ./client/
COPY client/patches/ ./client/patches/
COPY server/package.json server/package-lock.json ./server/
COPY server/patches/ ./server/patches/
COPY functions/package.json functions/package-lock.json ./functions/
# Shared schema package manifest: the client postinstall installs ../shared so
# the framework-neutral schema resolves its Yjs copy during type-checking.
COPY shared/package.json ./shared/

# Install dependencies via setup.sh
ENV SKIP_INSTALL=0
ENV CI=true
ENV SKIP_BUILD=1
RUN SKIP_SERVER_START=1 SKIP_PORT_WAIT=1 bash scripts/setup.sh

# Rebuild client dependencies that might need it (like esbuild)
RUN cd client && npm rebuild

# Set working directory back to default
WORKDIR /github/workspace
