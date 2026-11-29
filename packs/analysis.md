## Analysis pack

- **A solo analyst seat** (`claude --agent analyst`). There is no cos unless the work
  grows, and commits go to main, each with the why.
- **Every figure carries:**
  - its scope: what question, which data, which period;
  - its horizon: the data date, and what the data cannot tell;
  - a mark saying whether it is verified (from a query run) or inferred.
- **No data fact without running the query.** Queries are read-only.
- **Snapshots are dated and never edited.** A later run is a restatement, recorded as
  one.
- **Model and dataset ids are pinned,** because lookalike models exist.
- **Customer rows stay out of Git;** output folders are ignored. The remote is private.
- **The figures check before a number reaches a reader:**
  - re-run each quoted query and compare the number;
  - list each figure with its query, scope, data date and re-run result, for the
    owner's review;
  - flag figures the project names for a second reviewer, such as manufacturing or
    finance.
- **Publishing a model or report to its live place** is a production load: its written
  checks first, and the owner's word where the project says so.
- **Board posts carry pointers, never figures.**
