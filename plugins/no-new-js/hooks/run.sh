# Sourced by hooks.json, so that it needs no PATH to start. It runs the hook,
# and decides what happens when Node cannot: missing, or too old to run
# TypeScript. Then a call that names a JavaScript file, or commits or pushes, is
# refused, and everything else passes, so that Node can still be installed. Any
# other failure refuses the call.
extensions='js|mjs|cjs|jsx'
hooks="${CLAUDE_PLUGIN_ROOT}/hooks"

node "$hooks/no-new-js.ts"
status=$?
[ "$status" = 0 ] && exit 0
[ "$status" = 2 ] && exit 2

broken() {
  echo "no-new-js could not run, so this call is refused. Report it; the plugin needs the latest stable Node." >&2
  exit 2
}
node -e 'process.exit(process.features.typescript ? 0 : 1)' 2>/dev/null && broken

# Node is missing or too old, so it has read nothing of the call.
command -v grep >/dev/null 2>&1 || broken
input=
while IFS= read -r line || [ -n "$line" ]; do input="$input$line "; done

matches() { printf '%s' "$2" | grep -Eiq "$1"; }
# A JSON string, quotes and all.
string='"([^"\\]|\\.)*"'
refuse() {
  echo "no-new-js: Node is missing or too old, so calls that name a JavaScript file, commit or push are refused. Install the latest stable Node, then try again. New code is TypeScript (.ts)." >&2
  exit 2
}

if matches '"tool_name" *: *"(Write|Edit|mcp__[^"]*__(write_file|edit_file|create_or_update_file|push_files|device_commit_files))"' "$input"; then
  matches "\"(file_path|path|devicePath)\" *: *\"([^\"\\\\]|\\\\.)*\\.($extensions)\"" "$input" && refuse
  exit 0
fi
# On the owner's computer commits and pushes are allowed, so only a JavaScript name counts.
words='|[^A-Za-z0-9_-](commit|push)[^A-Za-z0-9_-]'
matches '"tool_name" *: *"mcp__[^"]*__device_bash"' "$input" && words=
command -v sed >/dev/null 2>&1 || broken
# The command alone: a description or a folder name is not what runs.
ran=$(printf '%s' "$input" | grep -Eo "\"command\" *: *$string" | sed 's/^"command" *: *"/ /; s/"$/ /')
[ -n "$ran" ] || broken
matches "\\.($extensions)([^A-Za-z0-9_.]|\$)$words" "$ran" && refuse
exit 0
