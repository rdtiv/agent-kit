## Data pipeline pack

- **Source inputs are immutable.** Never re-encode, edit or delete them. A rename goes
  through a checksum-verified tool that records it.
- **Every derived file names its writer and its check.** Keep that as a table in the
  project, and never hand-edit a file the table lists. Change it through its writer.
- **Runs are append-only records.** A re-run archives the result it supersedes; it
  never deletes it.
- **Tests check against the source.** No test pins a count: a count is held by the file
  that defines it.
- **Embeddings and other indexes** are re-run after a correction to their source, within
  the budget.
