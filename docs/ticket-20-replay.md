# Find and cite an exact forum post (#20)

Select an approved acting account in each call.

| Tool | Inputs | Successful result |
| --- | --- | --- |
| `read_forum_board` | `account`, `url` | Board ID, title, returned pagination and thread links |
| `search_forum` | `account`, `keyword` | Discussion rows and a search `position` that the harness can retain |
| `continue_forum_search` | `account`, `position`, optional `url` from `position.pages.links` | Results and position for the returned page. Omitting `url` follows `position.nextURL`. |
| `read_forum_thread` | `account`, `url` | Thread ID, returned pagination and posts with exact permalinks. Opening a permalink identifies the selected post in `thread.target`. |

Board and thread URLs can be absolute same-origin forum URLs or relative forum routes. When the forum returns a redirect, search and exact-post links can follow one validated hop. Starting a new search can consume a search allowance or credits. A continuation reads the saved search, which may expire on the forum. The harness can keep its position across MCP restarts and choose when to read again.

## Replay

Run this from a clean checkout with Node.js 26.x, npm, Git, and OpenSSL available.

```sh
npm ci --engine-strict && node tests/e2e/replay-20.mjs
```

The replay drives the candidate over stdio against a controlled HTTPS forum on loopback. It follows a board and search to page two, selects and opens a later post by exact permalink, checks a mismatched redirect and A's denial with zero B requests, and interrupts a read before the harness receives its result. After restart it verifies the harness can resume saved positions or read afresh and get current content.

`artifacts/ticket-20.json` records the candidate and SDK revisions, fixture hashes and reset state, the safe request trace with explicit zero counts, and compared caller results. Fixture-local URLs in the report use `fictional-forum.invalid`. The replay exits nonzero if any case fails or the child emits unexpected diagnostics.
