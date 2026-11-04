# Roadmap

Open ideas, planned work and known issues, one line each.

## Known issues
- No tests for the client, or for the Anthropic provider path (the tests use a stand-in OpenAI).
- No `ENCRYPTION_KEY` rotation: changing the key strands every encrypted row (shown as an `[encrypted — …]` marker).
- A comparison run and the state its page follows live in the server process: a restart (a deploy) ends a run partway. What it wrote stays and the next run finishes the rest, but nothing restarts it on its own.
- A room admin's free-text rules can tell the AI that everything matches, and the decoy count is theirs too, so with a secret of their own submitted they can open a vault on every submitted secret in the room. Members don't see the rules. Closing it changes what rooms can do, so it waits for a decision.

## Ideas
- None recorded yet.
