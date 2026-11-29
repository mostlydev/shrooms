# Source only after a scenario verifies the runner's scratch paths.
# An older runner reuses these wrappers to attach chat after the scenario exits.
if [ "${TT_SERVER_STATE_DIR:-}" != "$TRY_WORK/server" ] &&
   [ "${TT_SUPERVISOR_STATE_DIR:-}" = "$TRY_WORK/supervisor" ]; then
  for cli in "$TRY_WORK/bin/tt" "$TRY_WORK/bin/rooms"; do
    [ -f "$cli" ] && [ ! -L "$cli" ] || { echo "Missing scratch wrapper $cli" >&2; return 1; }
    wrapper=$(mktemp "$TRY_WORK/bin/.server.XXXXXX")
    {
      printf '#!/bin/sh\nexport TT_SERVER_STATE_DIR="%s/server"\n' "$TRY_WORK"
      tail -n +2 "$cli"
    } > "$wrapper"
    chmod +x "$wrapper"
    mv "$wrapper" "$cli"
  done
fi
export TT_SERVER_STATE_DIR="$TRY_WORK/server"
unset TT_SUPERVISOR_STATE_DIR
