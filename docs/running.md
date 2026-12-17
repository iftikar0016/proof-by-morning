# Running and watching a night

## The city screen

`pbm city` opens a local page (127.0.0.1 only) that shows the night as a skyline: one building per bug in rank order, windows lit in the colour of the bug's state, a moon that follows the clock of the night and a line of dawn that grows in the last hour. Press `L` to hide or show the last log lines.

## Playing the recorded demo

`test/fixtures/events/city-demo.jsonl` is a recorded night with 12 bugs, every colour, a pause because the model API is down, a kill and a resume, three draft PRs and an end. To play it, put it in a night folder and start the city with `--replay`:

```
mkdir -p .pbm/runs/demo
cp test/fixtures/events/city-demo.jsonl .pbm/runs/demo/events.jsonl
pbm city --night demo --replay 10
```

Use the folder your config names as `paths.runs` instead of `.pbm/runs` if it differs. The recorded gaps are divided by the speed, so `--replay 10` plays the 13 minutes of the night in about 80 seconds, including a blackout of about 12 seconds. Open the printed address. The page says REPLAY at the top, so nobody takes it for a live night.
