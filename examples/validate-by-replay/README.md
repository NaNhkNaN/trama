# validate-by-replay

A validator, written as a program: some thirty lines, to be read and changed.

Whether a new version of a project's program will do is said, where the project names nobody, by trama's own rule: the version is run once in a copy of the project, with the project's own arguments, and will do where that run does not fail. A project may name who says it instead — `"validateWith"`, in its `meta.json`: that project's program is run in the rule's place, handed the version, and what it ends with is the verdict: `{ ok, notes? }`. This is such a project. It holds a version to what the project's program has already done: every run of the project that is on record is replayed with the version in the program's place — each call answered from the record, nothing carried out, no model asked, nothing used — and the version is good where it gets through them all.

To use it, copy it among your projects and name it:

```sh
trama examples validate-by-replay
trama config --project <name> validateWith validate-by-replay
```

From then on `trama update <name> …`, `trama update <name> … --beside` and `trama add-version <name> <file>` have their version validated by it. A version it finds wanting is refused, with what it said — and is not sent to be mended: that is for a program that failed.

What it goes by:

- **Without `strict`** (as it comes), a version gets through a run where every call it makes is answered from what that run was answered — whatever it asked there — and it ends as the run ended: done, or not. That is for a version that is meant to do better: it may ask its model otherwise, and it is to get through what came back. It says nothing of whether what the version then gives is right: that is a judge's (`checkWith`), or a loop's.
- **With `strict`** (`trama config --project validate-by-replay args.strict true`), a version is to ask what was asked and end with what the run ended with: for a change that is meant to change nothing.
- **Where the project has no run on record** it has no verdict, and says so: a validation that could not be made, and not a version found wanting. Run the project once, or name another to validate it.
- **What it is fit for, by trials with real models:** a version that keeps to the calls its program made and does otherwise with what comes back — a fix, a step added at the end. Not a program rewritten in how it begins. Held this way to six runs on record, seventeen versions that a model wrote of `examples/coding-harness` over two trials got through none of them: each asks otherwise by its fourth call or so (the files with the task, many read at once), and from there the record has no answer for it. Nine of the seventeen were found the better by the loop that had them written, and the last of each of its six lines again on tasks kept apart. For a program whose versions are of that kind, a judge and cases say what a replay cannot (`examples/check-by-cases`, `examples/improve-by-check`).
- The runs it goes by are those `trama journal <name> --list` shows as runs, and are over. A project keeps the records of its latest runs (`journalRuns`, in the configuration): those are what there is.

It is a starting point. A validator is a program like any: it is handed `program` (the version: its text), `workspace` (a copy of the project with the version for its program — a project that can be run: `runProgram({ projectDir: workspace })`), `project` (where the project is) and `reason` (what the version is for), and has a copy of that copy for its own workspace. What it does there is its own: runs, a replay, cases (`examples/check-by-cases` is a validator too) — or nothing at all.
