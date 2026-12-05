#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
DEST="${HOME}/.gemini/config/plugins/codex-subagent"
MODE="copy"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dest)
      [[ $# -ge 2 ]] || { echo "Missing value for --dest" >&2; exit 2; }
      DEST="$2"
      shift 2
      ;;
    --symlink)
      MODE="symlink"
      shift
      ;;
    -h|--help)
      echo "Usage: install.sh [--dest PATH] [--symlink]"
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 2
      ;;
  esac
done

BUNDLE="${REPO_ROOT}/mcp/dist/server.cjs"
if [[ ! -f "${BUNDLE}" ]]; then
  echo "Missing ${BUNDLE}. Run: cd ${REPO_ROOT}/mcp && npm install && npm run build" >&2
  exit 1
fi

mkdir -p "$(dirname "${DEST}")"

if [[ "${MODE}" == "symlink" ]]; then
  rm -rf "${DEST}"
  ln -s "${REPO_ROOT}" "${DEST}"
  echo "Symlinked ${DEST} -> ${REPO_ROOT}"
  exit 0
fi

rm -rf "${DEST}"
mkdir -p "${DEST}/mcp/dist"

cp "${REPO_ROOT}/plugin.json" "${DEST}/plugin.json"
cp "${REPO_ROOT}/mcp_config.json" "${DEST}/mcp_config.json"
cp "${REPO_ROOT}/README.md" "${DEST}/README.md"
cp "${REPO_ROOT}/LICENSE" "${DEST}/LICENSE"
cp "${REPO_ROOT}/SECURITY.md" "${DEST}/SECURITY.md"
cp "${REPO_ROOT}/TERMS.md" "${DEST}/TERMS.md"
cp "${REPO_ROOT}/PRIVACY.md" "${DEST}/PRIVACY.md"
cp "${BUNDLE}" "${DEST}/mcp/dist/server.cjs"

cp -R "${REPO_ROOT}/assets" "${DEST}/assets"
cp -R "${REPO_ROOT}/rules" "${DEST}/rules"
cp -R "${REPO_ROOT}/agents" "${DEST}/agents"
cp -R "${REPO_ROOT}/skills" "${DEST}/skills"

chmod +x "${DEST}/skills/delegate-to-codex/scripts/codex-delegate.mjs"
echo "Installed codex-subagent plugin to ${DEST}"
