#!/bin/sh
# Install the agents and wire the plugin into the global OpenCode config.
# Idempotent: safe to re-run after an edit.
set -eu

here=$(cd "$(dirname "$0")" && pwd)
# Default target is this user's OpenCode config. Point it elsewhere for a second
# install, for example a container's config directory:
#   OPENCODE_CONFIG_DIR=~/.local/share/vigo-agent/.config/opencode ./install.sh
config_dir="${OPENCODE_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/opencode}"
config="$config_dir/opencode.json"

# The one failure the installer can act on: a database OpenCode refuses to
# migrate stops the server before it can answer the model list. The move is
# offered, never assumed, never runs without a terminal, and deletes nothing.
offer_repair() {
  if [ -n "${OPENCODE_BIN:-}" ]; then
    bin="$OPENCODE_BIN"
  elif command -v opencode >/dev/null 2>&1; then
    bin="opencode"
  elif [ -x "/Applications/OpenCode.app/Contents/Resources/opencode-cli" ]; then
    bin="/Applications/OpenCode.app/Contents/Resources/opencode-cli"
  else
    bin="opencode"
  fi
  db=$("$bin" debug paths 2>/dev/null | awk '$1 == "db" { print $2 }')
  if [ -z "$db" ] || [ ! -f "$db" ]; then
    echo "could not locate the database, so nothing was changed; see Troubleshooting in README.md"
    return 0
  fi
  if fuser -s "$db" 2>/dev/null || [ -n "$(lsof -t "$db" 2>/dev/null)" ]; then
    echo "OpenCode is using $db right now. Quit it, then run this script again."
    return 0
  fi
  printf '\n%s\n%s\n\n' \
    "OpenCode's database has no session table, so it will not start." \
    "Moving it aside lets OpenCode build a fresh one. The old file is kept, so the history is not lost."
  printf 'Move %s aside and continue? [y/N] ' "$db"
  read -r answer || answer=""
  case "$answer" in
    [yY] | [yY][eE][sS])
      stamp=$(date +%Y%m%d%H%M%S)
      for suffix in '' -wal -shm; do
        if [ -f "$db$suffix" ]; then
          mv "$db$suffix" "$db$suffix.invalid-$stamp"
        fi
      done
      echo "moved it aside; the backup is $db.invalid-$stamp"
      node "$here/scripts/models.mjs" --dir "$config_dir/agents" || echo "the catalog is still unreadable; see Troubleshooting in README.md"
      ;;
    *)
      echo "left it alone; see Troubleshooting in README.md"
      ;;
  esac
}

mkdir -p "$config_dir/agents"
# swarm-lead used to be the installed default agent. The conductor is now the
# built-in build or plan agent, so the file is retired. An upgrade has to remove
# the stale copy, because OpenCode would otherwise keep offering the option.
if [ -f "$config_dir/agents/swarm-lead.md" ]; then
  rm -f "$config_dir/agents/swarm-lead.md"
  echo "removed retired agent swarm-lead.md"
fi
for file in "$here"/agents/*.md; do
  cp "$file" "$config_dir/agents/$(basename "$file")"
  echo "installed agent $(basename "$file")"
done

# The checkout names no model. The installed copy gets one resolved from the
# live catalog, so the resolver has a provider to work within. If that fails the
# copy keeps no model line and inherits the conductor's, which still works with
# whatever providers exist in three years as well as today.
if command -v node >/dev/null 2>&1; then
  refresh=0
  node "$here/scripts/models.mjs" --dir "$config_dir/agents" || refresh=$?
  if [ "$refresh" -eq 2 ]; then
    # 2 is the storage failure specifically, so the installer reacts to the one
    # case it can help with instead of pattern-matching a log line.
    if [ -t 0 ]; then
      offer_repair
    else
      echo "no terminal to ask on, so the database was left alone; see Troubleshooting in README.md"
    fi
  elif [ "$refresh" -ne 0 ]; then
    echo "no model resolved; installed agents inherit the conductor's model"
  fi
else
  echo "node is required to update $config; install Node.js and re-run ./install.sh" >&2
  exit 1
fi

node - "$config" "$here" <<'NODE'
const fs = require("node:fs")
const path = require("node:path")
const [configPath, projectDir] = process.argv.slice(2)

let config = { $schema: "https://opencode.ai/config.json" }
if (fs.existsSync(configPath)) {
  const text = fs.readFileSync(configPath, "utf8").trim()
  if (text) {
    config = JSON.parse(text)
    // A JSON array or scalar parses, but every field assigned to it below would
    // be dropped by JSON.stringify. Refuse it instead of writing an empty file
    // and claiming success.
    if (config === null || typeof config !== "object" || Array.isArray(config)) {
      throw new Error(`${configPath} must contain a JSON object at the top level`)
    }
  }
}

// --- derive the delegation depth from the permission graph -----------------
// Depth is not a number to guess: it is the longest chain of `subagent` allow
// rules across the agents. Editing which agent may spawn which changes it.
const agentsDir = path.join(projectDir, "agents")
const graph = new Map()
for (const name of fs.readdirSync(agentsDir).filter((file) => file.endsWith(".md"))) {
  const id = name.replace(/\.md$/, "")
  const text = fs.readFileSync(path.join(agentsDir, name), "utf8")
  const front = text.split("---")[1] ?? ""
  const allowed = new Set()
  let rule
  for (const line of front.split("\n")) {
    const trimmed = line.trim()
    const act = trimmed.match(/^-\s*action:\s*(.+)$/)
    if (act) {
      rule = { action: act[1].trim(), resource: undefined, effect: undefined }
      continue
    }
    if (!rule) continue
    const res = trimmed.match(/^resource:\s*(.+)$/)
    if (res) {
      rule.resource = res[1].trim()
      continue
    }
    const eff = trimmed.match(/^effect:\s*(.+)$/)
    if (eff) {
      rule.effect = eff[1].trim()
      if (rule.action === "subagent" && rule.effect === "allow" && rule.resource !== "*") {
        allowed.add(rule.resource)
      }
      rule = undefined
    }
  }
  graph.set(id, [...allowed])
}

// The conductor is a built-in agent (build or plan) and has no file here. It may
// spawn any installed agent, so add that root edge. Without it, retiring
// swarm-lead.md would lower the ceiling and cut swarm-worker-code off from its
// own worker.
const installed = [...graph.keys()]
for (const conductor of ["build", "plan"]) graph.set(conductor, installed)

function longest(from, seen = new Set()) {
  if (seen.has(from)) return 0
  const next = graph.get(from) ?? []
  if (next.length === 0) return 0
  const guard = new Set(seen).add(from)
  return 1 + Math.max(...next.map((child) => longest(child, guard)))
}

// One level of nesting is the main agent plus one child, so edges + 1.
const graphDepth = 1 + Math.max(0, ...graph.keys().map((id) => longest(id)))
// The runtime cap is a ceiling, not a target: permissions still decide which
// agent may spawn which, so the effective chain can be shorter than this.
// An unset value means 3; a malformed one must not become null in the config.
const rawDepth = process.env.SUBAGENT_DEPTH
const requested = rawDepth === undefined ? 3 : Number(rawDepth)
const depth = Number.isInteger(requested) && requested >= 1 ? requested : 3
if (rawDepth !== undefined && depth !== requested) {
  console.warn(`SUBAGENT_DEPTH=${JSON.stringify(rawDepth)} is not a positive integer; using ${depth}`)
}
console.log(
  `permission graph depth: ${graphDepth}; runtime ceiling subagent_depth: ${depth}` +
    (graphDepth > depth ? " (graph is deeper than the ceiling, raise SUBAGENT_DEPTH)" : ""),
)

const options = JSON.parse(fs.readFileSync(path.join(projectDir, "tiers.json"), "utf8"))

const experimental = config.experimental
if (experimental !== undefined && (experimental === null || typeof experimental !== "object" || Array.isArray(experimental))) {
  throw new Error(`${configPath}: experimental must be a JSON object`)
}
config.experimental = { ...(experimental ?? {}), subagent_depth: depth }

// The conductor is the built-in build or plan agent, so no primary agent is
// installed and default_agent is left unset. An older install may name an agent
// the current checkout no longer installs. Keeping that name points a new
// session at a ghost, so clear any default that does not resolve to an agent
// actually present. A default the user chose survives when its agent exists,
// including an agent this repo does not ship.
const configAgents = path.join(path.dirname(configPath), "agents")
const available = new Set(graph.keys())
if (fs.existsSync(configAgents)) {
  for (const name of fs.readdirSync(configAgents)) {
    if (name.endsWith(".md")) available.add(name.replace(/\.md$/, ""))
  }
}
if (typeof config.default_agent === "string" && !available.has(config.default_agent)) {
  console.log(`cleared stale default_agent ${JSON.stringify(config.default_agent)}`)
  delete config.default_agent
}
// Hand every session the delegation rules, so build and plan both conduct
// without being told each time. The README names the same instructions in
// "What makes an agent actually delegate"; if this changes, that list changes.
const rules = `${projectDir}/AGENTS.md`
const instructions = Array.isArray(config.instructions) ? config.instructions : []
const isTierRouterRules = (item) => {
  if (typeof item !== "string") return false
  if (item === rules) return true
  return path.basename(item) === "AGENTS.md" && fs.existsSync(path.join(path.dirname(item), "tiers.json"))
}
config.instructions = [...instructions.filter((item) => !isTierRouterRules(item)), rules]

const plugins = Array.isArray(config.plugins) ? config.plugins : []
const entry = { package: projectDir, options }
// An older install may have registered tier-router from a different checkout.
// Matching only the current path leaves that stale entry in place and adds a
// second one, so both load and the old options keep naming retired agents.
// Replace every tier-router registration with one fresh entry and leave other
// plugins exactly as they were.
const isTierRouter = (item) => {
  const dir = typeof item === "string" ? item : item?.package
  return (
    dir === projectDir ||
    (typeof dir === "string" && fs.existsSync(path.join(dir, "tiers.json")))
  )
}
config.plugins = [...plugins.filter((item) => !isTierRouter(item)), entry]

fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`)
console.log(`wired ${projectDir} into ${configPath}`)
// A number is taken literally, matching the plugin: 0 is off, not 5.
const reminder =
  options.nudge === false ? 0 : typeof options.nudge === "number" ? Math.max(0, options.nudge) : 5
const inlineOff =
  options.inline === false || (Array.isArray(options.inline) && options.inline.length === 0)
const deny =
  inlineOff || options.deny === false || options.deny === 0
    ? 0
    : typeof options.deny === "number"
      ? Math.max(0, options.deny)
      : reminder > 0
        ? reminder * 3
        : 0
console.log(
  reminder > 0
    ? `delegation reminder: on, after ${reminder} tool calls without a spawn`
    : "delegation reminder: off",
)
console.log(
  deny > 0
    ? `delegation block: on, after ${deny} tool calls without a spawn (spawn a subagent or call explain_no_subagent to lift)`
    : "delegation block: off",
)
NODE
