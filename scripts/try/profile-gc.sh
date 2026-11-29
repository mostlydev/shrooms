#!/usr/bin/env bash
set -euo pipefail
: "${TRY_WORK:?Run with scripts/try-pr.}"
: "${TRY_ROOM:?Run with scripts/try-pr.}"

case "$(cd "$TRY_WORK" && pwd -P)" in
  /tmp/*|/private/tmp/*) ;;
  *) echo "The GC scenario needs a scratch directory under /tmp." >&2; exit 1 ;;
esac
if [ "$(pwd -P)" != "$(cd "$TRY_ROOM" && pwd -P)" ] ||
   [ "${TALKING_STICK_DATA_DIR:-}" != "$TRY_WORK/data" ] ||
   [ "${TT_SERVER_STATE_DIR:-}" != "$TRY_WORK/server" ]; then
  echo "Use the isolated profile and server paths from scripts/try-pr." >&2
  exit 1
fi

tt() { "$TRY_WORK/bin/tt" "$@" --text; }
mkdir -p "$TALKING_STICK_DATA_DIR/backups"
printf 'fixture\n' > "$TALKING_STICK_DATA_DIR/backups/old.sqlite"
tt join --agent human:fixture-gc >/dev/null
tt gc --dry-run
test -f "$TALKING_STICK_DATA_DIR/backups/old.sqlite"

cat <<'TEXT'
Open chat from an operator shell, such as a detached tmux with harness markers unset.
In chat, type /gc. Expect Profile GC preview, four owner counts, and Legacy backups: 1 reclaimable.
The saved backup path is shown. Type /gc vacuum. Expect Profile GC complete,
Legacy backups: 1 removed, and rooms.sqlite with a before → after size.
Type /gc again. Expect Legacy backups: 0 reclaimable. /quit exits.
Fail if the preview removes the backup or the compacting run leaves it behind.
TEXT
