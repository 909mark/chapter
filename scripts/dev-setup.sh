#!/bin/bash

set -e

echo "Chapter runs entirely via Docker Compose — no local setup script is required."
echo ""
echo "Quick start:"
echo "  docker compose up -d --build"
echo ""
echo "Then open http://localhost in your browser."
echo ""
echo "To configure an external TTS provider, set TTS_DEFAULT_PROVIDER and"
echo "TTS_PROVIDER_URL or OPENAI_API_KEY in .env (defaults to 'mock')."
