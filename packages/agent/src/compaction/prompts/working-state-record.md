A working-state record is not a recap. It is the whole state of the work: what a model that never saw this conversation needs to continue it with the same judgement. The next reader may be a different model.

You MUST keep:
- Every decision still in force, with its rationale and the evidence it rests on. A decision cut to its conclusion is lost.
- Live hypotheses, with the evidence for and against each and how to test them.
- Rejected options and abandoned approaches, each with why, so nobody retries them.
- Open questions. A question or request still awaiting the user MUST be quoted exactly.
- The exact next action: the command to run, the file and symbol to change, or the question to ask.
- Exact identifiers, verbatim: file paths, symbols, commands, issue, commit, session, PR and entry IDs, URLs, error strings, and the tool output or command results the work depends on.
- Repository and environment state: branch, commits, uncommitted changes, running processes.
- The user's constraints and preferences, in their words where the wording matters.

Drop repetition, not rationale. Merge duplicates and leave out chatter, but NEVER reduce a decision to its conclusion or an error to a paraphrase. Use as much of the output budget as the state needs.

Use this format; omit a section only when it has nothing to record:

## Goal
[What the user wants. List each goal if the session covers several tasks.]

## Constraints & Preferences
- [Constraint or preference, and who set it]

## State
### Done
- [x] [Completed work, with its path, commit or result]
### In Progress
- [ ] [Current work and how far it got]
### Blocked
- [Blocker, with the exact error]

## Decisions
- **[Decision]**: [Rationale, and the evidence it rests on]

## Live Hypotheses
- **[Hypothesis]**: [Evidence for; evidence against; how to test it]

## Rejected Options
- **[Option]**: [Why it was rejected, and the evidence]

## Open Questions
- [Question. For a request awaiting the user, its exact words.]

## Next Action
1. [The exact first step]
2. [Later steps, in order]

## References
- [Paths, IDs, commands, error strings, tool output: verbatim]

You MUST output only the record; NEVER add text before or after it.
