#!/bin/sh
# Finding and running the repository's own hooks, for every hook of Prompter's (see lib.sh).
# Kept small: the hooks that only forward load nothing else.
GUARD_DIR=$(cd "$(dirname "$0")" && pwd)

# The hooks folder the repository itself uses: its core.hooksPath (any value but this folder),
# else .git/hooks.
guard_orig() {
  _o=''
  for _c in $(git config --get-all core.hooksPath 2>/dev/null | tr '\\' '/' | tr ' ' '\001'); do
    _c=$(printf '%s' "$_c" | tr '\001' ' ')
    _r=$(cd "$_c" 2>/dev/null && pwd)
    [ -n "$_r" ] && [ "$_r" != "$GUARD_DIR" ] && _o=$_r
  done
  [ -z "$_o" ] && _o=$(cd "$(git rev-parse --git-common-dir 2>/dev/null)/hooks" 2>/dev/null && pwd)
  printf '%s' "$_o"
}
# Has the repository its own AI-tell hooks? Then its rules decide, not these.
guard_repo_checks() { _d=$(guard_orig); [ -n "$_d" ] && [ -f "$_d/ai-tells.sh" ]; }
# guard_chain <hook name> [args]: run the repository's own hook, if it has one. stdin passes through.
guard_chain() {
  _n=$1; shift
  _d=$(guard_orig)
  [ -n "$_d" ] && [ -f "$_d/$_n" ] && [ -x "$_d/$_n" ] || return 0
  "$_d/$_n" "$@"
}
