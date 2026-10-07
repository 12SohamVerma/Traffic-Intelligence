# Knowledge base

Markdown files in this folder are indexed by the Traffic Intelligence knowledge service
(`traffic-backend/city/knowledge.js`, BM25 retrieval) and cited when operators or the voice
assistant ask policy or procedure questions (`POST /api/city/knowledge/ask`).

## Status of the shipped documents

The documents here describe **how this platform behaves** (its own operating procedures).
They are drafts written from the implemented system, **not** municipal regulations, traffic law
or medical protocols. Replace or extend them with city-approved SOPs, emergency procedures,
road rules and infrastructure documentation before operational use.

## Adding documents

1. Add a `.md` file. Use `##` headings — each heading becomes a retrievable chunk.
2. Restart the Node service (or call the reload hook) so the index is rebuilt.
3. Answers always list their source file and heading.
