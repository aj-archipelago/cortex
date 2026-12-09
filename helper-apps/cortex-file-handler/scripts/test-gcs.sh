#!/bin/bash

# Check if Docker is available
if ! command -v docker &> /dev/null; then
    echo "❌ Error: Docker is not installed or not available in PATH"
    echo "   Please install Docker to run this test script"
    exit 1
fi

# Check if Docker daemon is running
if ! docker info &> /dev/null; then
    echo "❌ Error: Docker daemon is not running"
    echo "   Please start Docker and try again"
    exit 1
fi

# Validate environment variables first - fail fast if missing
echo "🔍 Validating environment configuration..."
DOTENV_CONFIG_PATH=.env.test.gcs NODE_ENV=test node -r dotenv/config scripts/validate-env.js
if [ $? -ne 0 ]; then
    echo "❌ Environment validation failed. Exiting."
    exit 1
fi

# Exit on error
set -euo pipefail

TEST_RUN_ID="cortex-storage-test-$$"
STARTED_CONTAINERS=()

cleanup() {
    echo "Cleaning up..."
    for container in "${STARTED_CONTAINERS[@]}"; do
        docker rm -f "$container" >/dev/null 2>&1 || true
    done
}

# Set up cleanup trap
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

wait_for_port() {
    local port="$1"
    for attempt in {1..30}; do
        if nc -z 127.0.0.1 "$port"; then
            return 0
        fi
        sleep 1
    done
    echo "Test service did not start on port $port within 30 seconds" >&2
    return 1
}

echo "Starting test environment..."

# Start Azurite if not running
if ! nc -z localhost 10000; then
    echo "Starting Azurite..."
    STARTED_CONTAINERS+=("$TEST_RUN_ID-azurite")
    docker run -d --name "$TEST_RUN_ID-azurite" \
        -p 127.0.0.1:10000:10000 \
        mcr.microsoft.com/azure-storage/azurite:3.35.0 \
        azurite-blob --blobHost 0.0.0.0 --skipApiVersionCheck --silent
    wait_for_port 10000
fi

# Start fake-gcs-server if not running
if ! nc -z localhost 4443; then
    echo "Starting fake-gcs-server..."
    STARTED_CONTAINERS+=("$TEST_RUN_ID-gcs")
    docker run -d --name "$TEST_RUN_ID-gcs" \
        -p 127.0.0.1:4443:4443 \
        fsouza/fake-gcs-server -scheme http
    # Wait for fake-gcs-server to be ready
    wait_for_port 4443
fi

# Create containers
echo "Setting up test containers..."
DOTENV_CONFIG_PATH=.env.test.gcs NODE_ENV=test node -r dotenv/config scripts/setup-test-containers.js

# Run the tests
echo "Running tests..."
DOTENV_CONFIG_PATH=.env.test.gcs NODE_ENV=test node -r dotenv/config node_modules/ava/entrypoints/cli.mjs "$@"
