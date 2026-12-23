#!/bin/bash

set -e

echo "Setting up Chapter via Docker Compose..."

if ! command -v docker &> /dev/null; then
    echo "Error: Docker is not installed. Please install Docker first."
    exit 1
fi

if ! docker compose version &> /dev/null; then
    echo "Error: Docker Compose v2 is not installed."
    exit 1
fi

cd "$(dirname "$0")/.."

if [ ! -f .env ]; then
    echo "Creating .env file..."
    JWT_SECRET=$(openssl rand -base64 48 | tr -d '=/+')
    cat > .env << EOF
JWT_SECRET=${JWT_SECRET}
TTS_DEFAULT_PROVIDER=mock
EOF
    echo "Generated .env with secure JWT_SECRET"
fi

echo "Building and starting services..."
docker compose up -d --build

echo ""
echo "Chapter is running at http://localhost"
echo ""
echo "Useful commands:"
echo "  docker compose logs -f    # View logs"
echo "  docker compose down       # Stop"
echo "  docker compose restart    # Restart"
