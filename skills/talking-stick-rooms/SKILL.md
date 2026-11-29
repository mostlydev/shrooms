---
name: talking-stick-rooms
description: Renamed to rooms-keeper. Use to check on shrooms rooms from outside; it says which tt commands to run and where the rooms-keeper skill is.
---

# Renamed to rooms-keeper

This skill is now `rooms-keeper`. Running `tt install --all` once replaces this old name with the new one.

To see what rooms are doing without joining any of them:

```sh
tt room list --all --json
tt room brief <room> --json
```

For anything more, read the full `rooms-keeper` skill. It sits in this skill's real folder as `../rooms-keeper/SKILL.md`. If this folder is a symbolic link, resolve the link first (`readlink -f` on the folder), because the path next to the link itself does not exist.
