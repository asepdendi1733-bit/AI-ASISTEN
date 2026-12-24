#!/usr/bin/env bash
set -e
TOKEN="${1:-}"
if [ -z "$TOKEN" ]; then
  read -r -p "Masukkan PR_SOCIAL_API_TOKEN (prsa_...): " TOKEN
fi
if [ ! -f .env ] && [ -f .env.example ]; then
  cp .env.example .env
fi
if grep -q "^PR_SOCIAL_API_TOKEN=" .env; then
  sed -i "s|^PR_SOCIAL_API_TOKEN=.*|PR_SOCIAL_API_TOKEN=${TOKEN}|" .env
else
  echo "PR_SOCIAL_API_TOKEN=${TOKEN}" >> .env
fi
echo "OK: .env diperbarui."
