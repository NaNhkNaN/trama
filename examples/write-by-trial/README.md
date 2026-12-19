# write-by-trial

A writer that has what is written run, written as a program: some hundred lines with their comments, to be read and changed.

Who writes a project's next program is a project — the one an update names (`trama update … --with`, `updateWith`), or a loop (`write`, of `examples/improve-by-check`): see `examples/write-by-harness`. This one writes nothing itself. It has another writer write; has the version that came of it **run** — by its own runner, on inputs that are said; and has that writer write again, told what the runs came to: how many were done, or found good by a judge, what the judge said, and what a run used of its model beside what a run of the program it was written from uses. So many times (`tries`); and the last time the writer is asked to choose, and not to write: what is handed over is a version that was run — or nothing, where its writer finds none of them better than the program.

Why: whoever asks for an update finds out what a version is worth by many runs, a version at a time. With real models, a loop over a coding harness judged by what a run uses was handed nine versions by a writer that had run none of them — it checked each against a stand-in of its own — and six used more than the program they were written from. Other writers did run theirs first, and did better: by leaving the run they were in (a runner of their own: `TRAMA_RUNNER` unset), off its record and outside its budget. A run this writer asks for is its runner's: on the record, under the budget, stopped with it. (As first built, the last asking let the writer write once more — and with a real model it did, eight times in nine: what the loop was handed had been run by nobody. Hence the choosing: asked to choose, the same model took a version that was run five times in nine, put the program back the other four, and never wrote.)

To use it, copy it among your projects with a writer, and say what a version is to be run on:

```sh
trama examples write-by-trial
trama examples write-by-harness
trama examples coding-harness

trama config --project write-by-trial args.inputs '[{ "text": "a short one" }, { "text": "a long one, …" }]'
trama config --project write-by-trial args.check my-judge        # who judges a run, where somebody does
trama update my-project "use less of the model" --with write-by-trial
# in a loop: trama run improve --arg write=write-by-trial …
```

What is its own to say, in its `meta.json` (`args`):

- `inputs` — what a version is run on: a list of arguments. It has to be said: with none, nothing is asked of anybody.
- `check` — the project that judges a run, by its name (`examples/check-by-command` is one). Without one a run is told by whether it was done, and by what it used.
- `from` — what a run works on, where that is not the project itself: a directory, copied afresh for every run and handed to it as its workspace. `{name}` in it stands for the input's argument of that name — as of the loop.
- `runs` — how many runs of each input (1). One run of a program that asks a model says little: what a run uses differs from run to run.
- `tries` — how many versions are run, the writer asked again after each (1): after the last, to choose among them. Where the writer leaves its program as it is, or puts back a version that was run, that is its choice: it is not asked again.
- `writer` — the project that writes, by its name (`write-by-harness`). Any writer will do: it is handed what a writer is handed, with more words in what is asked.

What it is, and is not:

- **Trial isolation.** Every input and repetition gets a fresh copy of the writer's workspace, including its starting state. Concurrent writers use separate scratch directories. The ordinary run leaves its numbered sources in `work/` for inspection. A concurrent run uses a private directory until selection finishes. Distinct judge notes from repeated runs are included in the feedback.
- **It asks its runner, as any program does.** A run that writes has no way to make projects or change them — and is given none here; a run of a directory that is a project it can ask for, and that is all this needs. What the runs use is this writer's run's, which is the update's, which is whoever asked for it's: one budget.
- **What it runs a version on is to be what its writer may see.** A loop that holds inputs back decides by them: say here the inputs the loop shows (`inputs` of the loop), and not those it holds back — what decides is to be out of reach of what is decided on. (The loop hands its writer words, and no list: so the list is said twice, there and here.)
- **It does not judge.** Which version is the better is said by whoever asked — a loop, a person. This hands over the version its writer chose, and tells the writer where each version that was run is kept (`work/version-1.ts`, …), and the program they were written from (`work/before.ts`), should it want one back.
- **What is handed over has been run.** If a trial cannot start, for example because its input fails the contract, the writer stops without handing over a version. A program that starts and then fails still gives the writer feedback. With `tries` 2, two versions are run, and the writer is asked a third time: to leave in `program.ts` one of them, to the letter. What it leaves there that is neither — it wrote, where it was to choose — is handed over to nobody: the version that was run last is, and the result says so (`stopped`). The choice is the writer's, by what it was told of the runs; a few runs of a program that asks a model tell a version at half the price from one at twice, and not much finer — with a real model, the versions its writer chose at ×0.92 to ×0.99 of the program by four runs were each found no cheaper by the loop's own runs; say more `runs` where that matters.
- **It may choose none.** The program it was written from, put back, says that nothing that was written is the better: there is then no update (the writer's answer is `unwritable`, with why) — `trama update` says so and changes nothing, and a loop's round ends there, with nothing judged.
- **What it costs** is the runs — of each input, `runs` of the program it was written from, and `runs` of each version that is run — and the writer asked once more for each version that is run.
- **Run with nothing to write it says so and ends**: that is how a new version of it is validated.
- Whether a writer writes the better for it is not shown by its tests, which hold what it does: see the README of the repository for what has been measured.
