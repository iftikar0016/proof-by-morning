# Task 16: Overnight run

## Goal

A six-hour unattended night with a committed log, and a README that lets a stranger run it.

## Read first

`docs/SPEC.md` sections 6.5, 9 and 10.

## Do

- `scripts/night.sh`: starts `pbm run` with output to `runs/<nightId>/stdout.log`; if `pbm run` exits non-zero for a reason other than 0/3/4, waits a minute and runs it again (a restart is a resume), at most 10 times; stops at the deadline.
- macOS `launchd` plist example and a Linux `cron` line in `docs/running.md`, both calling `scripts/night.sh`.
- `pbm status --watch` prints a one-screen summary every 10 s (for the video).
- README "How to run": prerequisites (Node, Docker, Tirion with Vortex, an Anthropic API key, a dedicated clone of the target), `.env` from `.env.example`, `pbm setup`, `pbm run`, where the log and report appear, and the pull-the-plug script. Keep the "Other AI tools used" section as it is.
- A target repository for the long run with a real backlog. If its issues were written for the demo, the README says so plainly.

## Schedule

- **Rehearsal, night of Dec 20:** a full six-hour run on the chosen target with one deliberate kill. Fix what it finds on Dec 21.
- **Final run, night of Dec 21:** the run that is submitted. Dec 22 and 23 are for the video, the README and slack.

## Done when

A night of six hours or more has run with no human input, its `runs/<nightId>/` folder (events, run.log, report, questions) is committed, and the report shows at least one `night.resumed` from a deliberate kill during that night.
