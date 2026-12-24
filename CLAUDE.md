# Working rules for this repo

- The owner works from a phone only and writes in Hebrew. Answer in Hebrew; any step they must do has to be doable from a phone (no terminal).
- **After every change, without asking:**
  1. `npx tsc --noEmit` and `npx vitest run`.
  2. When the change touches the DB, API or MCP: a real end-to-end check — local Postgres + `node scripts/db-setup.mjs` + `npx next dev`, calling the endpoint / MCP tool (`POST /api/mcp` with `Authorization: Bearer pr_...`).
  3. Only if everything passes: commit, push to the working branch **and straight to `main`**, then follow the Amplify build (app `d6pnokr5pm5z2`, region `eu-north-1`) until it is `SUCCEED`.
  4. Report back briefly: what was checked, that it works, and that the build passed. If a check fails, do not push — report what failed.
- Never change AWS or Supabase settings without explicit approval. Never put secrets in chat.
- Production: https://main.d6pnokr5pm5z2.amplifyapp.com — database and storage are the Supabase project `restaurant_pro_eu` (eu-north-1). The old `restaurant_pro` (Singapore) is not used.
