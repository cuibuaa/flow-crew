#!/bin/bash
# Install FlowCrew skills for Claude Code, Codex and Antigravity.

set -e

usage() {
  printf '%s\n' 'Usage: ./install.sh [--claude] [--codex] [--agy] [--global|--project] [--uninstall]'
  printf '%s\n' ''
  printf '%s\n' '  --claude   Install /ship and /fc-status for Claude Code'
  printf '%s\n' '  --codex    Install ship and fc-status skills for Codex'
  printf '%s\n' '  --agy      Install /ship and /fc-status for Antigravity CLI'
  printf '%s\n' '  --global   Install to user-level agent directories'
  printf '%s\n' '  --project  Install to project-level agent directories'
  printf '%s\n' ''
  printf '%s\n' 'Default: install for each supported CLI found on PATH.'
}

SCRIPT_PATH="${BASH_SOURCE[0]}"
case "$SCRIPT_PATH" in
  /*) ;;
  *) SCRIPT_PATH="$PWD/$SCRIPT_PATH" ;;
esac
SCRIPT_DIR="${SCRIPT_PATH%/*}"
SCRIPT_DIR="$(cd "$SCRIPT_DIR" && pwd -P)"

INSTALL_CLAUDE=false
INSTALL_CODEX=false
INSTALL_AGY=false
GLOBAL=true
UNINSTALL=false

for arg in "$@"; do
  case "$arg" in
    --claude) INSTALL_CLAUDE=true ;;
    --codex) INSTALL_CODEX=true ;;
    --agy) INSTALL_AGY=true ;;
    --global) GLOBAL=true ;;
    --project) GLOBAL=false ;;
    --uninstall) UNINSTALL=true ;;
    --help|-h)
      usage
      exit 0
      ;;
    *)
      printf 'Unknown option: %s\n\n' "$arg" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if ! $INSTALL_CLAUDE && ! $INSTALL_CODEX && ! $INSTALL_AGY; then
  INSTALL_CLAUDE=true
  INSTALL_CODEX=true
  INSTALL_AGY=true
fi

if $GLOBAL && [ -z "${HOME:-}" ]; then
  printf '%s\n' 'Cannot install user-level skills because HOME is not set.' >&2
  exit 1
fi

install_bundles() {
  "$NODE_BIN" --input-type=module - "$SCRIPT_DIR" "$1" "${2:-}" "$UNINSTALL" <<'NODE'
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, relative, resolve, sep } from 'node:path';

const [sourceDir, targetRoot, legacyRoot, uninstall] = process.argv.slice(2);
const guideDir = resolve(sourceDir, '../guide');
const linkPattern = /\[([^\]]+)\]\(([^\s)]+)\)/g;
const external = (href) => /^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(href);

function bundle(name) {
  const files = new Map();
  function collect(source, destination) {
    if (files.has(destination)) return;
    files.set(destination, ''); // Guide links may form cycles.
    const content = readFileSync(source, 'utf8').replace(linkPattern, (link, label, href) => {
      if (external(href) || href.startsWith('#')) return link;
      const [path, fragment] = href.split('#');
      const linkedSource = resolve(dirname(source), path);
      if (!linkedSource.startsWith(guideDir + sep)) {
        // Source code and examples remain identifiable without a checkout-only link.
        return `${label} (\`${href}\`)`;
      }
      const linkedDestination = `references/${relative(guideDir, linkedSource)}`;
      collect(linkedSource, linkedDestination);
      const installedLink = relative(dirname(destination), linkedDestination).split(sep).join('/');
      return `[${label}](${installedLink}${fragment ? '#' + fragment : ''})`;
    });
    files.set(destination, content);
  }
  collect(resolve(sourceDir, `${name}.md`), 'SKILL.md');
  return { root: resolve(targetRoot, name), files };
}

// Read the complete sources before changing either installed definition.
const bundles = ['ship', 'fc-status'].map(bundle);
if (uninstall === 'true') {
  for (const { root, files } of bundles) {
    for (const [path, content] of files) {
      const target = resolve(root, path);
      try { if (readFileSync(target, 'utf8') === content) unlinkSync(target); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
  }
  process.exit(0);
}
for (const { root, files } of bundles) {
  for (const [path, content] of files) {
    const target = resolve(root, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content, 'utf8');
  }
}
for (const { root, files } of bundles) {
  for (const [path, content] of files) {
    const target = resolve(root, path);
    const installed = readFileSync(target, 'utf8');
    if (installed !== content) throw new Error(`Installed file did not match its source: ${target}`);
    for (const [, , href] of installed.matchAll(linkPattern)) {
      if (external(href)) continue;
      const linked = resolve(dirname(target), href.split('#')[0] || path.split('/').at(-1));
      if (!linked.startsWith(root + sep)) throw new Error(`Link leaves installed skill: ${href}`);
      readFileSync(linked); // Refuse dangling links before retiring the old commands.
    }
  }
}
if (legacyRoot) {
  for (const name of ['ship', 'fc-status']) {
    try { unlinkSync(resolve(legacyRoot, `${name}.md`)); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}
NODE
}

verify_codex_enumeration() {
  local codex_bin="$1"
  local ship_path="$2"
  local status_path="$3"
  "$NODE_BIN" "$SCRIPT_DIR/codex-verify.mjs" install "$codex_bin" "$PWD" "$ship_path" "$status_path" "$CODEX_ROOT"
}

CLAUDE_BIN=''
CODEX_BIN=''
AGY_AVAILABLE=false
if $INSTALL_CLAUDE; then
  if $UNINSTALL; then CLAUDE_BIN=uninstall
  elif CLAUDE_BIN="$(command -v claude 2>/dev/null)"; then
    :
  else
    CLAUDE_BIN=''
    printf '%s\n' '↷ Claude Code CLI not found; skipped. Install: npm i -g @anthropic-ai/claude-code'
  fi
fi
if $INSTALL_CODEX; then
  if $UNINSTALL; then CODEX_BIN=uninstall
  elif CODEX_BIN="$(command -v codex 2>/dev/null)"; then
    :
  else
    CODEX_BIN=''
    printf '%s\n' '↷ Codex CLI not found; skipped. Install: npm i -g @openai/codex'
  fi
fi
if $INSTALL_AGY; then
  if $UNINSTALL || command -v agy >/dev/null 2>&1; then
    AGY_AVAILABLE=true
  else
    printf '%s\n' '↷ Antigravity CLI (agy) not found; skipped. See https://antigravity.google/docs/install?tab=cli'
  fi
fi

INSTALLED_CLAUDE=false
INSTALLED_CODEX=false

NODE_BIN="${FLOWCREW_NODE:-}"
if [ -z "$NODE_BIN" ] && { [ -n "$CLAUDE_BIN$CODEX_BIN" ] || $AGY_AVAILABLE; }; then
  if ! NODE_BIN="$(command -v node 2>/dev/null)"; then
    printf '%s\n' 'Skill bundle installation requires Node.js, but node was not found on PATH.' >&2
    exit 1
  fi
fi

if [ -n "$CLAUDE_BIN" ]; then
  if $GLOBAL; then
    CLAUDE_ROOT="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
  else
    CLAUDE_ROOT=".claude"
  fi
  CLAUDE_TARGET="$CLAUDE_ROOT/skills"
  install_bundles "$CLAUDE_TARGET" "$CLAUDE_ROOT/commands"
  ACTION=install
  $UNINSTALL && ACTION=remove
  "$NODE_BIN" "$SCRIPT_DIR/session-integration.mjs" "$ACTION" claude "$CLAUDE_ROOT" "$SCRIPT_DIR/.."
  if $UNINSTALL; then
    printf '%s\n' 'Claude Code FlowCrew integration removed; changed skill files are preserved.'
  else
  printf '✓ Claude Code skills installed and byte-verified at %s/\n' "$CLAUDE_TARGET"
  printf '%s\n' '  /ship       — write a brief and prepare a FlowCrew run'
  printf '%s\n' '  /fc-status  — check run progress'
  printf '%s\n' '  Restart Claude Code to load the Stop wake hook (Claude >= 2.1.308).'
  INSTALLED_CLAUDE=true
  fi
fi

if [ -n "$CODEX_BIN" ]; then
  if $GLOBAL; then
    CODEX_TARGET="$HOME/.agents/skills"
    CODEX_ROOT="${CODEX_HOME:-$HOME/.codex}"
  else
    CODEX_TARGET=".agents/skills"
    CODEX_ROOT=".codex"
  fi
  CODEX_SHIP="$CODEX_TARGET/ship/SKILL.md"
  CODEX_STATUS="$CODEX_TARGET/fc-status/SKILL.md"
  install_bundles "$CODEX_TARGET"
  if $UNINSTALL; then
    printf '%s\n' 'Codex FlowCrew integration removed; changed skill files are preserved.'
  else
  printf 'Completed: Codex skill bundles installed and byte-verified at %s/.\n' "$CODEX_TARGET"
  if verify_codex_enumeration "$CODEX_BIN" "$CODEX_SHIP" "$CODEX_STATUS"; then
    :
  else
    verification_exit=$?
    if [ "$verification_exit" -eq 5 ]; then
      printf '%s\n' 'Installation verification unfinished; skill enumeration is pending. Completed steps are preserved; rerun the same installer to finish.' >&2
      exit 5 # Existing FlowCrew inProgress result (src/exit-code.ts).
    fi
    printf '%s\n' 'Codex skill verification failed; installation was not reported as successful. Completed steps are preserved.' >&2
    exit 1
  fi
  printf '✓ Codex skills installed and enumerated at %s/\n' "$CODEX_TARGET"
  printf '%s\n' '  $ship       — write a brief and prepare a FlowCrew run (or choose ship from /skills)'
  printf '%s\n' '  $fc-status  — check run progress (or choose fc-status from /skills)'
  INSTALLED_CODEX=true
  fi
fi

if $AGY_AVAILABLE; then
  if $GLOBAL; then
    AGY_TARGET="$HOME/.gemini/antigravity-cli/skills"
  else
    AGY_TARGET=".agents/skills"
  fi
  if $GLOBAL || [ -z "$CODEX_BIN" ]; then
    install_bundles "$AGY_TARGET"
  fi
  if $UNINSTALL; then
    printf '%s\n' 'Antigravity FlowCrew skills removed; changed skill files are preserved.'
  else
    printf '✓ Antigravity CLI skills installed and byte-verified at %s/\n' "$AGY_TARGET"
    printf '%s\n' '  In Antigravity CLI use /ship or /fc-status. Run /skills reload in an open session.'
  fi
fi

printf '\n'
if $UNINSTALL; then
  printf '%s\n' 'Done.'
  exit 0
fi
if $INSTALLED_CLAUDE && $INSTALLED_CODEX; then
  printf '%s\n' 'Done. In Claude Code use /ship; in Codex use $ship or choose ship from /skills.'
elif $INSTALLED_CLAUDE; then
  printf '%s\n' 'Done. In Claude Code use /ship.'
elif $INSTALLED_CODEX; then
  printf '%s\n' 'Done. In Codex use $ship or choose ship from /skills.'
elif $AGY_AVAILABLE; then
  printf '%s\n' 'Done.'
else
  printf '%s\n' 'Done. No skills were installed because no requested agent CLI was found.'
fi
