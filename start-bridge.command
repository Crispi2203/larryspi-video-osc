#!/bin/bash
# Doble clic en macOS para arrancar el puente.
cd "$(dirname "$0")"
if ! command -v node >/dev/null 2>&1; then
  echo ""
  echo "  No se encuentra Node.js. Instálalo desde https://nodejs.org (versión LTS) y vuelve a abrir este archivo."
  echo ""
  read -n 1 -s -r -p "Pulsa una tecla para cerrar…"
  exit 1
fi
node bridge.js "$@"
