## Web app pack

- **State table before store code.** For a stateful client store, write the
  state-by-event table first, with each row named and driven by a test of that name.
  Change the table before the code.
- **A build for the owner's look comes with a walk-through:** a numbered script of the
  URL, the taps, and what to see. Not just a link.
- **Browser tests are targeted:** the specs a change touches, run once, never looped,
  and never the whole suite unasked.
- **Serve a build safely.** Stop a server by its listening port
  (`lsof -t -iTCP:<port> -sTCP:LISTEN`), never rebuild under a running server, and
  check the build id before a long walk.
- **Done means the deployment is ready**, not that a check on GitHub is green.
