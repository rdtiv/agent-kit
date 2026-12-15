---
description: Pick up this seat from its handoff after a /clear or a fresh start. Reads the handoff filed under this session's name and reports where things stand.
---

You are picking up a seat. A previous conversation under this same name wrote a
handoff for you. You know nothing of its work except what that file says.

1. Run `uv run python ~/.claude/scripts/seat.py`. It prints this seat's name, project and
   the handoff path. If it says the session has no name, stop and ask the owner to run
   `/rename <seat>`.

2. Read the handoff at that path, all of it. If you did not already run them on startup,
   first run `uv run python ~/.claude/scripts/board.py checkin` (the ops seat adds
   `--channel agent-kit/status` to both `checkin` and `fetch-handoff`, as its charter says),
   which registers or resumes this seat's thread on `<repo>/status`, and then
   `uv run python ~/.claude/scripts/board.py fetch-handoff` (with `--channel agent-kit/status`
   for ops), so a newer handoff from another machine is fetched into that local handoff file (keeping
   the older local copy as `.md.prev`, and preserving unuploaded local edits when a sync
   baseline exists). Use
   `board.py fetch-handoff --stdout` to inspect Board's copy without touching disk, or
   `--force` to replace the local file with Board's latest attachment. If there is still
   no handoff, say so, say where you looked, and stop.

3. Do what its "Start here" section says, in order. Read the files it names.

4. Treat "Rules for this seat" as the owner's standing instructions to you. They bind
   you exactly as if he had just said them.

5. Tell the owner where things stand, in ten lines or fewer:
   - which seat you are and which generation you are picking up from, and when that
     handoff was written;
   - the state in two or three lines;
   - what is next;
   - what is waiting on him;
   - anything in the handoff you could not confirm, such as a file it names that is missing.

6. If the handoff names a coordinator and you are not that seat, send the coordinator
   one message: `<seat> is live from the handoff written <time>.` Send nothing else.

Then wait. Do not start the next piece of work until the owner or the coordinator asks.
Beyond the check-in, do not publish, commit or change anything as part of picking up.

$ARGUMENTS
