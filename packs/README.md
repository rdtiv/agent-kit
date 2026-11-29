# Workload packs

A pack is a short set of rules for one kind of work. The coordination rule covers
every project; a project turns on the packs that match its work by importing them
in its CLAUDE.md:

```
@~/.claude/packs/web.md
```

| Pack | For |
|---|---|
| `web.md` | Web apps |
| `data.md` | Data and corpus pipelines |
| `ai.md` | Products that call models |
| `research.md` | Research and evaluation |
| `analysis.md` | Analysis repositories: queries, models, briefings |

Rules that belong to one project stay in that project's CLAUDE.md.
