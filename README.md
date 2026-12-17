# Alcovia assistant tools

TypeScript + Hono, no UI or model. With Node.js 24+ and pnpm 12:

```sh
pnpm install --frozen-lockfile && pnpm start
```

Default address: `http://127.0.0.1:3000` (`PORT` overrides the port).
`GET /tools` lists the eight tools and their argument schemas. Call them with
`POST /tools/<name>` and `{ "caller_id": "...", "role": "...", "args": {} }`.
Run `pnpm test` and `pnpm typecheck`. All tests launch the actual server and
use HTTP, including the official samples and 128 seeded grader scenarios.

### Data and policy

- **Access:** Teens see themselves; a parent or coach must be linked from both
  sides of the fixture. Records are projected field by field. Family session
  responses never include internal notes; assigned coaches can see them.
  Contact details and staff-only FAQs are never returned. This local evaluator
  trusts the app's identity envelope per the brief; real deployment needs
  authenticated identity from the app and must not expose `/reset`.
- **Messy records:** Names are matched case-insensitively after trimming and
  collapsing spaces; multiple authorized matches require clarification.
  `ST015` has no roadmap or progress: missing roadmap is `not_found`, while
  a progress collection with no entries is empty. Legacy `DD/MM/YYYY` progress
  dates are normalized to ISO before filtering and sorting. The identical `S057` rows
  collapse to one. Upcoming means future and `scheduled`; past means the
  start has elapsed regardless of status. The unfiltered list includes cancellations.
  Session starts and durations are checked at startup; responses retain the
  timezone offsets supplied in the fixtures or move requests.
- **FAQ policy:** Exact normalized English questions and curated phrases only.
  Newest public entry wins when questions repeat: `F017` replaces `F002`
  (12 hours and three moves), and `F018` replaces `F003` (refunds).
  Unmatched questions return no results rather than a guess.
- **Moves:** All time comparisons use `meta.now`. Both slots must meet the
  12-hour notice rule; three successful moves per student per action month
  in `Asia/Kolkata`, across all callers. Repeated changes count; same-time
  no-ops do not. No moves for paused students, non-upcoming sessions, or into
  the winter break in `F016`. Scheduled student and mentor bookings block
  overlapping intervals; adjacent bookings are allowed. No availability
  outside the supplied bookings is assumed or checked.
- **Actions:** Successful actions append to `actions_log.jsonl`; no messages
  are sent. One server process owns the log and replays it on startup.
  A malformed or unterminated record stops startup with its line number; the
  log is not automatically edited or truncated.
  An uncertain append blocks further appends until a successful restart or
  explicit reset.
  An errored request may still have written a complete record that replays.
  `POST /reset` clears the log and restores original session times without
  modifying fixtures. Use `ACTION_LOG_PATH` to point to a separate local log.
