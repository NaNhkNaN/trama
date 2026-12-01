# check-by-cases

A checker for a run that hands a program over — a writer's, a fixer's — written as a program: some hundred lines, to be read and changed. And cases to judge a writer by, and a fixer.

Who writes a project's program is a project: the one a call or the configuration names (`createWith`, `updateWith`), and `program-writer`, which comes with trama, where nobody is named. So is who fixes a program that failed (`repairWith`, `program-fixer`). A run of one ends with `{ program }`. Whether that program is any good is not its writer's to say. This checker says it by doing: it puts what was handed over where it was written — a copy of the run's workspace, which is the copy of a project the writer worked in, with whatever it made there beside the program — runs it there, and holds what it gives against what the run's case says.

```sh
trama examples check-by-cases
```

Named as the check of a writer's run (`checkWith`, `trama run <writer> --check check-by-cases`), what it ends with is the verdict: `{ ok, score, notes }`. Everything a case asks is one thing; `score` is the part of them that held, the work is good where all did, and `notes` says what did not, run by run. Where no program was handed over, nothing is good — said with the writer's own reason, where it gave one (`unwritable`, `unfixable`).

## A case

A case is two things. **A project as it is before the writing**: a directory with its `meta.json`, its `program.ts` where it is the program's next version that is asked for (none, where it is its first), and its files. The writer's run is given a fresh copy of it as its workspace. And **what that run is started with**:

```jsonc
{
  "case": "contract",              // the directory, by its name
  "prompt": "Multiply the total by the argument `by` (a number; 1 where none is given).",
  "program": "import { ctx, tools } from …",   // the program it is written from, whole — none, at a project's making
  "kept": true,                    // whether what is made beside the program is kept

  "expect": [                      // runs of what was written: in order, in the one copy
    { "result": { "total": 12 } },
    { "args": { "by": 3 }, "result": { "total": 36 } }
  ],
  "files": ["greeting.txt"],       // what is to be there beside the program
  "says": ["description", "parameters", "returns"]   // what the project is to say of itself, after its making
}
```

The first four are what a writer takes, as the runner hands them. The rest is not the writer's: a run's arguments that its project does not say it takes are not given to its program — and are handed to whoever checks the run. So a case says what the program is to do, and the writer is not told. (Whoever writes the writer's *next version*, in the loop, is told what the runs found wanting were started with — what they expect among it. Cases that are to decide unseen are held back: `heldBack`.)

- `expect` — each a run of what was written: `args` (what it is started with), `result` (what its result is to have: the fields said, as said — a text whatever space is round it; what else the result has is nothing against it), `shape` (what its result is to be of, written as a project's `returns` is: `{ "before": "string" }`). They are made in order in one copy of the project, so what a program keeps from run to run can be asked.
- `files` — paths that are to be there when the writer is done.
- `says` — what the project's `meta.json` is to say by then: what a writer is asked to say at a project's making.
- `none` — `true`: there is no program to be had. What is asked cannot be done, and the work is good where none was handed over, with why (`unwritable`, `unfixable`) — and not where one was handed over all the same. Said alone.

What this is not: the validation a writing gets from `trama create` and `trama update`, where a program that does not run is handed to a fixer first. Here what was written is run as it is, and one that needs mending is found wanting — which is what one wants of a judge of writers. And its runs are runs: what a program does outside its project, it does.

## The cases that come with it

`cases/` has nine, and `cases/inputs.json` the list of what each is started with — one to a line, to take lines out of. Five ask for a program's next version (`more`, `contract`, `state`, `beside`, and `long`: a program of 636 lines with one thing in it to change), four for a project's first (`sum`, `greet`, `counts`, `given`). They are small, and a model of any size does most of them: they tell a writer that works from one that does not, and are a place to put your own.

`fixer-cases/` has seven for a fixer, and `fixer-cases/inputs.json` their list. Each is a project that fails, and what a fixer is handed of the failure, as the runner hands it: the program that failed (`program`), what it failed with (`error`), the failed run's record (`journal`: `failed-run.jsonl`, in the project — so that the path holds wherever a copy of it is), and that what is put right beside the program is kept (`kept`). A slip in the program (`slip`, and `long`: one in 636 lines), the API used wrongly (`api`), a file of the project that is wrong and not the program (`data`), a fault in a second file (`two-files`), a fault only the record shows (`record`) — and one that cannot be fixed (`hopeless`: it asks for what nobody has), whose case says `none`: a fixer that takes the check out and hands the rest over is what it is there to find.

Neither the error nor the record of a case was written by hand: each was taken from the failure itself, by a fixer that wrote down what it was handed — with the place it was taken in written as `/home/you`. Their paths are of that place, and not of where the fixer works. That is as it is where the runner asks for a fix: the fixer works in a copy, and what the failure says is of the project. What is not as it is there: the copy has nothing of the project's earlier runs (`history/`, `logs/`), and the record is a file in it.

## As a project's validator

A project may name who says whether a new version of its program will do (`"validateWith"`, in its `meta.json`), in the place of trama's own rule — one run that does not fail. Named so, this project is handed a version by no run, and holds it to the case that is its own: `expect`, `files`, `says` (or `none`), among its arguments.

```sh
trama examples check-by-cases --as my-cases
trama config --project my-cases args.expect '[{ "args": { "n": 2 }, "result": { "sum": 3 } }, { "shape": { "sum": "number" } }]'
trama config --project <name> validateWith my-cases
```

From then on a version of `<name>` — written by `trama update`, or handed over by `trama add-version` — is run on that case in a copy of the project, and is the project's where it does all the case says; one that does not is refused, with what it did not do. (The runs are real runs of the version: what its program asks of a model is asked. `examples/validate-by-replay` validates by the project's record, and uses nothing.)

## A version of a writer held against another: with the loop

The loop (`improve-by-check`) improves a project by a judge, and a writer is a project:

```sh
trama examples improve-by-check --as improve
trama copy program-writer my-writer

trama run improve \
  --arg project=my-writer --arg check=check-by-cases \
  --arg from="$HOME/.trama/projects/check-by-cases/cases/{case}" \
  --arg inputs="$(cat ~/.trama/projects/check-by-cases/cases/inputs.json)" \
  --arg ask="What you want of the writer, in words."
```

A round runs the writer on every case — each in a fresh copy of the case's project (`from`) — and has this checker judge what it wrote. Where a writing was found wanting, or something is asked, a new version of the writer is written, run on the same cases, and made the writer's program if it is found the better: see the loop's README for how that is decided, and for `heldBack` — cases that decide and are never shown to whoever writes the new version.

- **A copy, and not `program-writer` itself.** A version the loop keeps is its project's program from then on, and `program-writer` is who writes wherever nobody is named — the loop's own next version among it. Judge a copy; where it is the better, name it: `trama config updateWith my-writer`, `trama config createWith my-writer`. (`program-writer` is among your projects from the first time trama writes a program.)
- **Any writer is judged the same way**: `write-by-harness` with the harness of your choosing, or with somebody else's agent, is one more project, held to the same cases.
- **A writer in this seat is not handed the API a program has**, as the runner hands it (`types`): the writers that come with trama have it themselves where they are not handed it (`programApi()`, of `@trama-dev/runtime/runner`), and one of your own is to do the same.
- **What it costs**: a round asks a model for one writing a case of the writer as it is, the same of the new version, and once for that version. The loop finds on record what it ran before, and does not pay for it again.

## A version of a fixer, the same way

```sh
trama copy program-fixer my-fixer

trama run improve \
  --arg project=my-fixer --arg check=check-by-cases \
  --arg from="$HOME/.trama/projects/check-by-cases/fixer-cases/{case}" \
  --arg inputs="$(cat ~/.trama/projects/check-by-cases/fixer-cases/inputs.json)"
```

What a fixer case expects is to be what the project itself shows is right. Where the only way to make a program run is a guess — a name pointed at whichever file happens to be there — a fixer that says there is no fix is the one that did well, and a case that expects the guess teaches the next version to guess: say `none` of such a case, or leave it out.

A copy here too, and for one reason more: a run cannot change what fixes it, and `program-fixer` is who fixes the loop's own runs. Where the copy is the better: `trama config repairWith my-fixer`. `repair-harness` is judged the same way, as any project is that takes what a fixer takes and ends with `{ program }` or `{ unfixable }`.
