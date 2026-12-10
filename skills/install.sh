#!/bin/bash
# Install FlowCrew skills for Claude Code and/or Codex.
# Usage: ./install.sh [--claude] [--codex] [--global|--project]

set -e

usage() {
  printf '%s\n' 'Usage: ./install.sh [--claude] [--codex] [--global|--project] [--uninstall]'
  printf '%s\n' ''
  printf '%s\n' '  --claude   Install /fc-ship, /fc-status and the FlowCrew plugin for Claude Code'
  printf '%s\n' '  --codex    Install fc-ship and fc-status skills for Codex'
  printf '%s\n' '  --global   Install to user-level agent directories'
  printf '%s\n' '  --project  Install to project-level agent directories'
  printf '%s\n' ''
  printf '%s\n' 'Default: consider both agents and install only those whose CLI is on PATH.'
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
GLOBAL=true
UNINSTALL=false

for arg in "$@"; do
  case "$arg" in
    --claude) INSTALL_CLAUDE=true ;;
    --codex) INSTALL_CODEX=true ;;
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

# With no agent selector, consider both. Presence is still checked below.
if ! $INSTALL_CLAUDE && ! $INSTALL_CODEX; then
  INSTALL_CLAUDE=true
  INSTALL_CODEX=true
fi

if { $GLOBAL || { $INSTALL_CLAUDE && [ -z "${CLAUDE_CONFIG_DIR:-}" ]; }; } && [ -z "${HOME:-}" ]; then
  printf '%s\n' 'Cannot install user-level skills because HOME is not set.' >&2
  exit 1
fi

install_bundles() {
  "$NODE_BIN" --input-type=module - "$SCRIPT_DIR" "$1" "${2:-}" "$UNINSTALL" <<'NODE'
import { lstatSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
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
const bundles = ['fc-ship', 'fc-status'].map(bundle);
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
// Claude Code reserves the name ship, so FlowCrew's skill is now fc-ship. The installer deletes no
// skill directory; it only names an entry called ship (lstat only: never opened, read or followed).
const oldShip = resolve(targetRoot, 'ship');
try {
  lstatSync(oldShip);
  process.stdout.write(`  Found ${oldShip}: FlowCrew's skill is now fc-ship. If FlowCrew installed that ship, it can be removed.\n`);
} catch { /* no ship entry, or it cannot be checked: the notice is advisory */ }
if (legacyRoot) {
  for (const name of ['ship', 'fc-status']) {
    try { unlinkSync(resolve(legacyRoot, `${name}.md`)); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}
NODE
}

# Claude Code owns the hooks as a plugin of the marketplace this package folder declares.
PLUGIN='flowcrew@flowcrew'
PACKAGE_ROOT="${SCRIPT_DIR%/*}"

install_claude_plugin() {
  # The per-user file the hooks read. An existing one keeps the operator's edits.
  "$NODE_BIN" --input-type=module - "${CLAUDE_CONFIG_DIR:-$HOME/.claude}" <<'NODE'
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(process.argv[2]);
const state = process.env.FC_HOME ?? join(process.env.XDG_STATE_HOME ?? join(process.env.HOME, '.local', 'state'), 'flowcrew');
const config = { storeRoots: [resolve(process.env.FLOWCREW_STORE_ROOT ?? join(state, 'store'))], tasksRoot: join(root, 'tasks') };
mkdirSync(root, { recursive: true });
try { writeFileSync(join(root, 'flowcrew-session.json'), JSON.stringify(config, null, 2) + '\n', { flag: 'wx', mode: 0o600 }); }
catch (error) { if (error.code !== 'EEXIST') throw error; }
NODE
  # Both commands succeed when already done; adding another package folder re-points the marketplace.
  "$CLAUDE_BIN" plugin marketplace add "$PACKAGE_ROOT" --scope "$SCOPE"
  "$CLAUDE_BIN" plugin install "$PLUGIN" --scope "$SCOPE"
}

uninstall_claude_plugin() {
  local result installed
  if ! result="$("$CLAUDE_BIN" plugin uninstall "$PLUGIN" --scope "$SCOPE" --json 2>&1)"; then
    case "$result" in
      *'"failureCode":"not_installed'*) ;;
      *) printf '%s\n' "$result" >&2; exit 1 ;;
    esac
  fi
  # Removing a marketplace also uninstalls its plugins, including other projects' installations.
  installed="$("$CLAUDE_BIN" plugin list --json)"
  case "$installed" in
    *"\"$PLUGIN\""*)
      printf '%s\n' 'Kept the flowcrew marketplace: another installation of the plugin still uses it.'
      return ;;
  esac
  if ! result="$("$CLAUDE_BIN" plugin marketplace remove flowcrew --json 2>&1)"; then
    case "$result" in
      *'"failureCode":"not_configured"'*) ;;
      *) printf '%s\n' "$result" >&2; exit 1 ;;
    esac
  fi
}

verify_codex_enumeration() {
  local codex_bin="$1"
  local ship_path="$2"
  local status_path="$3"
  "$NODE_BIN" "$SCRIPT_DIR/codex-verify.mjs" install "$codex_bin" "$PWD" "$ship_path" "$status_path" "$CODEX_ROOT"
}

CLAUDE_BIN=''
CODEX_BIN=''
if $INSTALL_CLAUDE; then
  if CLAUDE_BIN="$(command -v claude 2>/dev/null)"; then
    :
  else
    CLAUDE_BIN=''
    $UNINSTALL || printf '%s\n' '↷ Claude Code CLI not found; skipped. Install: npm i -g @anthropic-ai/claude-code'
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

INSTALLED_CLAUDE=false
INSTALLED_CODEX=false

NODE_BIN="${FLOWCREW_NODE:-}"
if { [ -n "$CLAUDE_BIN$CODEX_BIN" ] || $UNINSTALL; } && [ -z "$NODE_BIN" ]; then
  if ! NODE_BIN="$(command -v node 2>/dev/null)"; then
    printf '%s\n' 'Skill bundle installation requires Node.js, but node was not found on PATH.' >&2
    exit 1
  fi
fi

# Uninstall removes skill files even when the CLI that would use them is gone.
if [ -n "$CLAUDE_BIN" ] || { $UNINSTALL && $INSTALL_CLAUDE; }; then
  if $GLOBAL; then
    CLAUDE_ROOT="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
    SCOPE=user
  else
    CLAUDE_ROOT=".claude"
    SCOPE=project
  fi
  CLAUDE_TARGET="$CLAUDE_ROOT/skills"
  if ! $UNINSTALL && ! { [ -f "$PACKAGE_ROOT/dist-rewrite/cli.js" ] && [ -f "$PACKAGE_ROOT/dist-rewrite/flowcrew-session.mjs" ]; }; then
    printf '%s\n' 'Run npm run build before installing the Claude Code plugin.' >&2
    exit 1
  fi
  install_bundles "$CLAUDE_TARGET" "$CLAUDE_ROOT/commands"
  if ! $UNINSTALL; then
    printf '✓ Claude Code skills installed and byte-verified at %s/\n' "$CLAUDE_TARGET"
    install_claude_plugin
    printf '✓ FlowCrew plugin installed for Claude Code (%s scope).\n' "$SCOPE"
    printf '%s\n' '  /fc-ship    — write a brief and prepare a FlowCrew run'
    printf '%s\n' '  /fc-status  — check run progress'
    INSTALLED_CLAUDE=true
  elif [ -n "$CLAUDE_BIN" ]; then
    uninstall_claude_plugin
    printf '%s\n' 'Claude Code FlowCrew integration removed; changed skill files are preserved.'
  else
    printf '%s\n' "Claude Code CLI not found: skill files removed, but the plugin was not. If it is installed, run: claude plugin uninstall $PLUGIN --scope $SCOPE"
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
  CODEX_SHIP="$CODEX_TARGET/fc-ship/SKILL.md"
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
  printf '%s\n' '  $fc-ship    — write a brief and prepare a FlowCrew run (or choose fc-ship from /skills)'
  printf '%s\n' '  $fc-status  — check run progress (or choose fc-status from /skills)'
  INSTALLED_CODEX=true
  fi
fi

printf '\n'
if $UNINSTALL; then
  printf '%s\n' 'Done.'
  exit 0
fi
if $INSTALLED_CLAUDE && $INSTALLED_CODEX; then
  printf '%s\n' 'Done. In Claude Code use /fc-ship; in Codex use $fc-ship or choose fc-ship from /skills.'
elif $INSTALLED_CLAUDE; then
  printf '%s\n' 'Done. In Claude Code use /fc-ship.'
elif $INSTALLED_CODEX; then
  printf '%s\n' 'Done. In Codex use $fc-ship or choose fc-ship from /skills.'
else
  printf '%s\n' 'Done. No skills were installed because no requested agent CLI was found.'
fi
if $INSTALLED_CLAUDE; then
  printf '%s\n' 'Next step: restart Claude Code to load the Stop wake hook (Claude >= 2.1.308).'
  printf '%s\n' 'Upgrading? Delete FlowCrew hooks an earlier installer added to your Claude settings, or both copies run:'
  printf '  %s\n' "$PACKAGE_ROOT/guide/session-push.md (Installation boundary)"
fi
