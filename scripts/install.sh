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
MARKER="${DEST}/.codex-subagent-install"

if [[ "${MODE}" == "symlink" ]]; then
  if [[ -e "${DEST}" || -L "${DEST}" ]]; then
    if [[ ! -L "${DEST}" || "$(readlink "${DEST}")" != "${REPO_ROOT}" ]]; then
      echo "Refusing to replace existing path that is not this repository's symlink: ${DEST}" >&2
      exit 1
    fi
    rm "${DEST}"
  fi
  ln -s "${REPO_ROOT}" "${DEST}"
  echo "Symlinked ${DEST} -> ${REPO_ROOT}"
  exit 0
fi

if [[ -L "${DEST}" ]]; then
  echo "Refusing to replace a symlink in copy mode: ${DEST}" >&2
  exit 1
fi
if [[ -e "${DEST}" && ! -d "${DEST}" ]]; then
  echo "Refusing to replace an existing non-directory path: ${DEST}" >&2
  exit 1
fi
if [[ -d "${DEST}" && ( ! -f "${MARKER}" || -L "${MARKER}" ) ]]; then
  if [[ -n "$(find "${DEST}" -mindepth 1 -maxdepth 1 -print -quit 2>/dev/null)" ]]; then
    echo "Refusing to replace an existing directory without this install marker: ${DEST}" >&2
    exit 1
  fi
fi

TEMP_ROOT=""
STAGE=""
BACKUP=""
cleanup() {
  local status=$?
  trap - EXIT
  if [[ -n "${TEMP_ROOT}" ]]; then
    rm -rf "${STAGE}" 2>/dev/null || true
    if [[ -e "${BACKUP}" && ! -e "${DEST}" && ! -L "${DEST}" ]]; then
      mv "${BACKUP}" "${DEST}" || echo "Could not restore previous install from ${BACKUP}" >&2
    fi
    if [[ ! -e "${BACKUP}" ]]; then rmdir "${TEMP_ROOT}" 2>/dev/null || true; fi
  fi
  return "${status}"
}
TEMP_ROOT="$(mktemp -d "$(dirname "${DEST}")/.codex-subagent-install.XXXXXX")"
STAGE="${TEMP_ROOT}/stage"
BACKUP="${TEMP_ROOT}/backup"
trap cleanup EXIT
mkdir -p "${STAGE}/mcp/dist"

cp "${REPO_ROOT}/plugin.json" "${STAGE}/plugin.json"
cp "${REPO_ROOT}/mcp_config.json" "${STAGE}/mcp_config.json"
cp "${REPO_ROOT}/README.md" "${STAGE}/README.md"
cp "${REPO_ROOT}/LICENSE" "${STAGE}/LICENSE"
cp "${REPO_ROOT}/SECURITY.md" "${STAGE}/SECURITY.md"
cp "${REPO_ROOT}/TERMS.md" "${STAGE}/TERMS.md"
cp "${REPO_ROOT}/PRIVACY.md" "${STAGE}/PRIVACY.md"
cp "${BUNDLE}" "${STAGE}/mcp/dist/server.cjs"

cp -R "${REPO_ROOT}/assets" "${STAGE}/assets"
cp -R "${REPO_ROOT}/rules" "${STAGE}/rules"
cp -R "${REPO_ROOT}/agents" "${STAGE}/agents"
cp -R "${REPO_ROOT}/skills" "${STAGE}/skills"
touch "${STAGE}/.codex-subagent-install"

# The fallback runner imports cross-spawn, which is also bundled into the MCP server.
mkdir -p "${STAGE}/mcp/node_modules"
for dependency in cross-spawn path-key shebang-command shebang-regex which isexe
do
  if [[ ! -d "${REPO_ROOT}/mcp/node_modules/${dependency}" ]]; then
    echo "Missing runtime dependency ${dependency}. Run npm install in ${REPO_ROOT}/mcp." >&2
    exit 1
  fi
  cp -R "${REPO_ROOT}/mcp/node_modules/${dependency}" "${STAGE}/mcp/node_modules/${dependency}"
done

chmod +x "${STAGE}/skills/delegate-to-codex/scripts/codex-delegate.mjs"
if [[ -e "${DEST}" ]]; then mv "${DEST}" "${BACKUP}"; fi
mv "${STAGE}" "${DEST}"
rm -rf "${BACKUP}"
rmdir "${TEMP_ROOT}"
trap - EXIT
echo "Installed codex-subagent plugin to ${DEST}"
