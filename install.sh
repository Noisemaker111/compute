#!/usr/bin/env bash
# Zero-admin user-space installer for Compute on macOS and Linux.
# Usage:
#   ./install.sh [--from <local-dir-or-tarball>] [--repo <git-url>] [--dir <install-dir>] [--bin-dir <bin-dir>] [--no-path]
set -euo pipefail

DEFAULT_REPO="${COMPUTE_REPO_URL:-https://github.com/Noisemaker111/compute.git}"
DEFAULT_DIR="${HOME}/.local/share/compute"
DEFAULT_BIN_DIR="${HOME}/.local/bin"

FROM_PATH=""
REPO_URL="${DEFAULT_REPO}"
INSTALL_DIR="${DEFAULT_DIR}"
BIN_DIR="${DEFAULT_BIN_DIR}"
CUSTOM_BIN_DIR=0
NO_PATH=0

usage() {
  cat <<'EOF'
Install Compute in user space (no sudo required).

Options:
  --from <path>       Install from a local checkout directory or .tar.gz/.tgz archive (offline)
  --repo <git-url>    Git repository URL to clone (default: $COMPUTE_REPO_URL)
  --dir <path>        Installation directory (default: ~/.local/share/compute)
  --bin-dir <path>    Launcher directory (default: ~/.local/bin)
  --no-path           Do not print PATH hints or suggest shell profile updates
  -h, --help          Show this help text
EOF
}

die() {
  printf 'compute installer error: %s\n' "$*" >&2
  exit 1
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --from)
      [ "$#" -ge 2 ] || die "--from requires a path"
      FROM_PATH="$2"
      shift 2
      ;;
    --repo)
      [ "$#" -ge 2 ] || die "--repo requires a git URL"
      REPO_URL="$2"
      shift 2
      ;;
    --dir)
      [ "$#" -ge 2 ] || die "--dir requires a directory path"
      INSTALL_DIR="$2"
      shift 2
      ;;
    --bin-dir)
      [ "$#" -ge 2 ] || die "--bin-dir requires a directory path"
      BIN_DIR="$2"
      CUSTOM_BIN_DIR=1
      shift 2
      ;;
    --no-path)
      NO_PATH=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die "unknown option: $1 (run with --help)"
      ;;
  esac
done

# 1. Verify Node.js >= 22.6.0
command -v node >/dev/null 2>&1 || die "Node.js 22.6+ is required but 'node' was not found in PATH. Install Node.js 22.6+ (https://nodejs.org) and retry."

NODE_VER_RAW="$(node -v 2>/dev/null || true)"
NODE_VER="${NODE_VER_RAW#v}"
NODE_MAJOR="${NODE_VER%%.*}"
NODE_REST="${NODE_VER#*.}"
NODE_MINOR="${NODE_REST%%.*}"

case "${NODE_MAJOR}" in
  ''|*[!0-9]*) die "Could not parse Node.js version: ${NODE_VER_RAW}" ;;
esac
case "${NODE_MINOR}" in
  ''|*[!0-9]*) NODE_MINOR=0 ;;
esac

if [ "${NODE_MAJOR}" -lt 22 ] || { [ "${NODE_MAJOR}" -eq 22 ] && [ "${NODE_MINOR}" -lt 6 ]; }; then
  die "Node.js >= 22.6 is required (found ${NODE_VER_RAW}). Upgrade Node.js and retry."
fi

# Node 22.6..22.17 needs --experimental-strip-types; Node 22.18+ and 23.6+/24+ strip types natively.
NODE_EXTRA_FLAGS=""
if [ "${NODE_MAJOR}" -eq 22 ] && [ "${NODE_MINOR}" -lt 18 ]; then
  NODE_EXTRA_FLAGS="--experimental-strip-types"
fi

# 2. Resolve destination paths cleanly
# Installing replaces what is in the folder, so one that holds anything but Compute is left alone.
if [ ! -f "${INSTALL_DIR}/tools/compute.mjs" ] && [ -n "$(ls -A "${INSTALL_DIR}" 2>/dev/null | grep -vx bin)" ]; then
  die "${INSTALL_DIR} already holds other files. Pass --dir with a new or empty folder."
fi
mkdir -p "${INSTALL_DIR}" "${BIN_DIR}"
INSTALL_DIR="$(cd "${INSTALL_DIR}" && pwd -P)"
BIN_DIR="$(cd "${BIN_DIR}" && pwd -P)"

copy_tree_filtered() {
  src="$1"
  dst="$2"
  rm -rf "${dst}/tools" "${dst}/scripts" "${dst}/docs"
  if command -v tar >/dev/null 2>&1; then
    (
      cd "${src}"
      tar \
        --exclude='.git' \
        --exclude='node_modules' \
        --exclude='target' \
        --exclude='dist' \
        --exclude='.wrangler' \
        --exclude='.alchemy' \
        --exclude='.compute-worker' \
        -cf - .
    ) | (cd "${dst}" && tar -xf -)
  else
    cp -R "${src}/tools" "${dst}/tools"
    [ -d "${src}/scripts" ] && cp -R "${src}/scripts" "${dst}/scripts" || true
    [ -d "${src}/docs" ] && cp -R "${src}/docs" "${dst}/docs" || true
    for f in LICENSE README.md compute.json package.json; do
      [ -f "${src}/${f}" ] && cp "${src}/${f}" "${dst}/${f}" || true
    done
  fi
}

# 3. Populate install directory from local checkout/tarball or git clone
if [ -n "${FROM_PATH}" ]; then
  if [ -d "${FROM_PATH}" ]; then
    SRC_ABS="$(cd "${FROM_PATH}" && pwd -P)"
    [ -f "${SRC_ABS}/tools/compute.mjs" ] || die "'${FROM_PATH}' does not contain tools/compute.mjs"
    case "${INSTALL_DIR}/" in
      "${SRC_ABS}/"*) die "--dir (${INSTALL_DIR}) cannot be inside --from (${SRC_ABS})" ;;
    esac
    printf 'Installing Compute from local directory %s -> %s\n' "${SRC_ABS}" "${INSTALL_DIR}"
    copy_tree_filtered "${SRC_ABS}" "${INSTALL_DIR}"
  elif [ -f "${FROM_PATH}" ]; then
    command -v tar >/dev/null 2>&1 || die "'tar' is required to extract ${FROM_PATH}"
    TMP_EXTRACT="$(mktemp -d "${TMPDIR:-/tmp}/compute-install-XXXXXX")"
    trap 'rm -rf "${TMP_EXTRACT}"' EXIT
    printf 'Extracting Compute archive %s -> %s\n' "${FROM_PATH}" "${INSTALL_DIR}"
    tar -xzf "${FROM_PATH}" -C "${TMP_EXTRACT}"
    if [ -f "${TMP_EXTRACT}/tools/compute.mjs" ]; then
      EXTRACT_ROOT="${TMP_EXTRACT}"
    else
      EXTRACT_ROOT="$(find "${TMP_EXTRACT}" -maxdepth 2 -name compute.mjs -path '*/tools/compute.mjs' -print | head -n 1 | sed 's|/tools/compute\.mjs$||')"
    fi
    [ -n "${EXTRACT_ROOT}" ] && [ -f "${EXTRACT_ROOT}/tools/compute.mjs" ] || die "Archive '${FROM_PATH}' does not contain tools/compute.mjs"
    copy_tree_filtered "${EXTRACT_ROOT}" "${INSTALL_DIR}"
  else
    die "--from path not found: ${FROM_PATH}"
  fi
else
  command -v git >/dev/null 2>&1 || die "'git' is required to clone ${REPO_URL}. Install Git or pass --from <local-dir>."
  if [ -d "${INSTALL_DIR}/.git" ]; then
    printf 'Updating existing Compute checkout in %s\n' "${INSTALL_DIR}"
    if ! git -C "${INSTALL_DIR}" pull --ff-only; then
      # the repository's history was rewritten (it was on 2026-12-21): a clean install follows the remote, and its old
      # tip stays on a branch, so nothing is lost
      [ -z "$(git -C "${INSTALL_DIR}" status --porcelain)" ] || die "Can't fast-forward ${INSTALL_DIR} and it has local changes: commit or discard them, then rerun"
      git -C "${INSTALL_DIR}" fetch origin || die "git fetch failed in ${INSTALL_DIR}"
      KEEP="pre-update-$(date +%Y%m%d%H%M%S)"
      git -C "${INSTALL_DIR}" branch "${KEEP}" HEAD || die "could not keep the old tip in ${INSTALL_DIR}"
      git -C "${INSTALL_DIR}" reset --hard "@{upstream}" || die "could not move ${INSTALL_DIR} to the remote's history"
      printf 'The remote history was rewritten: moved to it; the old tip stays on branch %s\n' "${KEEP}"
    fi
  else
    TMP_CLONE="$(mktemp -d "${TMPDIR:-/tmp}/compute-clone-XXXXXX")"
    trap 'rm -rf "${TMP_CLONE}"' EXIT
    printf 'Cloning %s -> %s\n' "${REPO_URL}" "${INSTALL_DIR}"
    git clone --depth 1 "${REPO_URL}" "${TMP_CLONE}/repo"
    rm -rf "${INSTALL_DIR}"
    mkdir -p "$(dirname "${INSTALL_DIR}")"
    mv "${TMP_CLONE}/repo" "${INSTALL_DIR}"
  fi
fi

ENTRY="${INSTALL_DIR}/tools/compute.mjs"
[ -f "${ENTRY}" ] || die "Installation incomplete: ${ENTRY} not found"

# 4. Write launcher shim
SHIM="${BIN_DIR}/compute"
if [ -n "${NODE_EXTRA_FLAGS}" ]; then
  cat > "${SHIM}" <<EOF
#!/usr/bin/env bash
# Git Bash on Windows: the Windows ids of this shell's MSYS ancestors, which Git Bash's fork leaves unlinked on the
# Windows side, so compute stops when the shell that ran it is killed (tools/compute-pool/caller.mjs).
if [ -r /proc/\$\$/winpid ]; then
  w= p=\$PPID
  while [ "\${p:-1}" -gt 1 ] && read -r x 2>/dev/null < "/proc/\$p/winpid"; do w="\$w \$x"; read -r p 2>/dev/null < "/proc/\$p/ppid" || break; done
  export COMPUTE_CALLER_WINPIDS="\$w"
fi
exec node ${NODE_EXTRA_FLAGS} "${ENTRY}" "\$@"
EOF
else
  cat > "${SHIM}" <<EOF
#!/usr/bin/env bash
# Git Bash on Windows: the Windows ids of this shell's MSYS ancestors, which Git Bash's fork leaves unlinked on the
# Windows side, so compute stops when the shell that ran it is killed (tools/compute-pool/caller.mjs).
if [ -r /proc/\$\$/winpid ]; then
  w= p=\$PPID
  while [ "\${p:-1}" -gt 1 ] && read -r x 2>/dev/null < "/proc/\$p/winpid"; do w="\$w \$x"; read -r p 2>/dev/null < "/proc/\$p/ppid" || break; done
  export COMPUTE_CALLER_WINPIDS="\$w"
fi
exec node "${ENTRY}" "\$@"
EOF
fi
chmod +x "${SHIM}"

printf 'Installed compute launcher: %s (Node %s)\n' "${SHIM}" "${NODE_VER_RAW}"

if [ "${NO_PATH}" -eq 0 ]; then
  case ":${PATH}:" in
    *":${BIN_DIR}:"*) ;;
    *)
      printf '\nNote: %s is not in your PATH.\n' "${BIN_DIR}"
      if [ "${CUSTOM_BIN_DIR}" -eq 0 ]; then
        printf 'Add this line to your shell profile (~/.bashrc, ~/.zshrc, or ~/.profile):\n'
      else
        printf 'Add it to your current shell with:\n'
      fi
      printf '  export PATH="%s:$PATH"\n' "${BIN_DIR}"
      ;;
  esac
fi

printf '\nNext steps:\n'
printf '  compute init     # Configure ~/.compute-fleet/config.json\n'
printf '  compute doctor   # Verify runtimes, SSH, hub, and sandbox readiness\n'
