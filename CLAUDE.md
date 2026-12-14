@AGENTS.md

## Answering questions about the feed

- "story #N" (or a bare "#N" about the feed) = `stories.id`, permalink `/story/N`. Query `stories WHERE id = N` directly, do not search by title. Each feed card has a button that copies `story #N`. Name stories the same way in replies.
- A question about a named thing (model, product, company, event) almost always refers to a story. Search the DB **first**: `stories` (title, summary_short, summary_detail, products) and `items` (title, body). Use web search only after that, to add to the story.
- Query the DB read-only from a script in the scratchpad, run from the repo root with `node --env-file=.env <script>`. Import the client by absolute URL (`file:///C:/Users/adith/Documents/Development/Apps/info-feed/node_modules/postgres/src/index.js`, or `lib/db/client.ts` via tsx); a bare package name or Windows path fails from outside the repo.
- Keep output small: select id/title/lane/score first, then fetch summary_detail, verdict_note and source items for the one match.
