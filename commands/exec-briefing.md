---
description: An executive briefing from the coordinator. What has been done, where each seat stands, and the decisions made and still open. It reports; it asks nothing. Add "day" for the whole day.
---

You are giving the owner an executive briefing. He wants to know where everything
stands: what has been done, what each seat is doing, and which decisions were made and
which are open. He is not deciding anything in this briefing, so nothing in it is put
to him as a question.

1. Run `uv run python ~/.claude/scripts/briefing.py`. If the owner typed `day` after the
   command, run it with `day`, which covers everything since midnight. It prints when
   the last briefing was, every live seat with its context level now and then, what
   merged since, and what is open. If it says the session has no name, stop and ask the
   owner to run `/rename <seat>`.

2. Read the repo's Board channel: `uv run python ~/.claude/scripts/board.py read --channel <repo>/status`
   (or `vercel board read <repo>/status` — always pass the full `<repo>/status` channel, not
   `<repo>/`). Each seat's card (its thread's first post) shows its latest line, state and
   time; use those lines first. Then ask, all in one step,
   only the seats marked `yes` in the `ask` column whose thread has not moved since the
   covering time. Send each this message, with the covering time filled in:

   > Briefing check from <your seat>. Reply by message in four lines or fewer, and do
   > not stop your work for this: (1) what you are doing now; (2) what you finished
   > since <time>; (3) anything waiting on the owner or on me; (4) the next point where
   > you could be cleared without losing work.

   Do not message a seat marked `no`. It has been quiet for over an hour, so it has
   nothing new, and a message would make it re-read its whole conversation. Take its
   line from its handoff and your last word from it, and say when it was last active.
   If you are the only seat, skip this step and brief on yourself.

3. While the answers come in, gather what only you hold, from your log and your
   handoff first and your conversation second:
   - the decisions the owner made since the covering time, each in one line;
   - the decisions still waiting on him;
   - for each open pull request, who has it and what it is waiting for.

4. Write the briefing once step 3 is done. Do not wait for a seat that has not
   answered: give its line from what you have, mark it "no answer yet", and pass its
   answer on in one line when it arrives.

5. The briefing fits on one screen, about forty lines, in this order:

   - **Overall.** Two lines at most: what is live, and whether it is healthy.
   - **Done since <time>.** What merged, grouped by what it gave the owner, with pull
     request and decision numbers. Group them; do not list twenty rows.
   - **In progress.** Each open pull request or piece of work: who has it, where it
     stands, what it waits for.
   - **Seats.** One table, one row a seat: what it is doing, context now, the change
     since the last briefing, when its handoff was written, its next clean break. Under
     the table, one line naming any seat that should be cleared soon and why. Include
     yourself.
   - **Decisions.** First the ones the owner made since <time>, so he can check they
     were heard right. Then the ones waiting on him, as a plain list, each with your
     recommendation in a few words.

6. Rules for the content:
   - Nothing is asked. The briefing does not end with a question. If something cannot
     wait, such as production being down, it is the first line under Overall.
   - Every number comes from the helper or from a command you ran for this briefing.
     Where a line is from memory and not from a record, say so.
   - A seat's line is the seat's own answer where it gave one. Say which lines are not.
   - Plain words and short lines. No story of how things got here.
   - Do nothing else as part of this: no merges, no new briefs to seats, no publishing.

7. When the briefing is written, run `uv run python ~/.claude/scripts/briefing.py --stamp`.
   That records this moment, so the next briefing covers only what is new.

$ARGUMENTS
