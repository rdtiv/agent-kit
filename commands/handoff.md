---
description: Bring this seat's handoff up to date so the conversation can be cleared safely. Run before /clear; /ready reads it back.
---

You are preparing this seat's handoff. After it, the owner will run `/clear`, and a
new conversation in this same tab, under the same name, will run `/ready` and start
from what you write now. That conversation will know nothing else. Write for it.

1. Run `uv run python ~/.claude/scripts/seat.py`. It prints this seat's name, session id,
   project, the handoff path, and the context figures. If it says the session has no
   name, stop and ask the owner to run `/rename <seat>`; do not write anything.

2. If a handoff already exists at that path, read it. The generation is the number in
   its first line. Keep the same number if its "Session" line is this session's id,
   and add one if it is a different session's.

3. Write the handoff to that path, replacing the old one. Create the folder if needed.
   Keep it under 150 lines. Use these sections, in this order:

   - First line: `# <seat>, generation <n>: handoff`
   - `Session: <session id>` and `Written: <time from seat.py>`, then one line with the
     context tokens, percent, turns and compactions, and the command they came from.
   - **Start here**: the first three things the next conversation does, in order.
   - **The job**: what this seat is for and who gave it the work, in a few lines.
   - **State**: what exists now. Links, paths, versions, pull request and issue numbers.
   - **Next, on the owner's word**: the work that follows, in order.
   - **Decided by the owner**: his decisions, each in one line, in his words where short.
   - **Waiting on the owner**: every open question, with your recommendation.
   - **Rules for this seat**: every standing instruction the owner gave in this
     conversation, word for word where it is short, plus the limits you ran into.
   - **What I got wrong**: mistakes the next conversation should not repeat.
   - **Facts worth keeping**: things established by test or measurement, with the command.
   - **Files**: what is in the working folder and what each is for.

4. Rules for the content:
   - Every number comes from a command, and the command is written beside it. Do not
     write a count, a time, a cost or a size from memory.
   - Say what is finished only if you checked it. Say what you did not check.
   - Leave out the story of how you got here. The next conversation needs the state.
   - Ask yourself what a fresh conversation would get wrong in its first hour, and make
     sure the answer is in the file.

5. Read the file back once against this conversation. Check that every instruction the
   owner gave you is under "Rules for this seat" and every decision is under "Decided".

6. Post a summary on Board, with the handoff attached so another machine can fetch it
   and the Board viewer can open it straight from your root card (`handoff_att` / `handoff_at`).
   One line each for the state, what is next, and what waits on the owner:

   ```
   uv run python ~/.claude/scripts/board.py status handoff "state: <…> · next: <…> · waiting on the owner: <…>" --attach <handoff path>
   ```

   Never a secret (a key, a token, a signed URL), in the line or the attached file; a
   handoff should never hold one anyway. If Board is unavailable, say so and carry on; it
   never blocks a handoff.

7. Tell the owner, in three lines or fewer: where the handoff is, anything you could
   not capture, and that it is safe to run `/clear` and then `/ready`.

Do not start any other work. Do not publish, commit or message anyone as part of this,
beyond the one Board post in step 6.

$ARGUMENTS
