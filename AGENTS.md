<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

## Answering questions about the feed

- "story #N" (or a bare "#N" about the feed) = `stories.id`, permalink `/story/N`. Query `stories WHERE id = N` directly, do not search by title. Each feed card has a button that copies `story #N`. Name stories the same way in replies.
- A question about a named thing (model, product, company, event) almost always refers to a story. Search the DB **first**: `stories` (title, summary_short, summary_detail, products) and `items` (title, body). Use web search only after that, to add to the story.
- Query the DB read-only from the repo root using `node --env-file=.env --input-type=module` with a script on stdin and `import postgres from "postgres"`. Never print credentials.
- Keep output small: select id/title/lane/score first, then fetch summary_detail, verdict_note and source items for the one match.
