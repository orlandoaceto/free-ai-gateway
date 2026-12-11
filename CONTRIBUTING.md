# Contributing to free-ai-gateway

Thanks for helping improve the gateway! Contributions are welcome —
bug fixes, new free-tier providers, better docs, and small features.

## Before you start

- **Open an issue first for big changes.** Small fixes (typos, a dead
  model ID, a clearer error message) can go straight to a PR.
- **Use your own accounts only.** Every provider's free tier has its
  own terms (rate limits, permitted use, account rules). Never choose
  a paid plan, start a trial that needs a card, or enter payment
  details when testing providers. If a provider requires that, skip
  it and say so in the PR.
- **Never commit keys.** Don't commit `gateway.env`, any real API key,
  or any file containing one. Placeholders in `gateway.env.example`
  are fine; real keys belong only in your local `gateway.env`, which
  is gitignored. If you ever commit a real key by mistake, rotate it
  immediately — deleting the file doesn't remove it from history.

## How to contribute

1. Fork the repo and create a branch from `main`, e.g.
   `fix/cloudflare-timeout` or `feat/new-provider`.
2. Make your change. Keep it focused — one idea per PR.
3. Run the tests and make sure they pass:
   ```bash
   npm test
   # or: node --test test/*.test.js
   ```
4. If you changed a provider or a model ID, verify it live first:
   ```bash
   npm run check-providers
   ```
   Model IDs go stale fast on free tiers, so a route that isn't
   verified live shouldn't be added. Say in the PR what the check
   reported.
5. Keep it **zero-dependency**. No new packages without discussing
   it in an issue first — the gateway runs on Node's built-ins only.
6. Open a pull request against `main` with a short description and
   how you tested it (tests run, `check-providers` output, or a
   `curl` example against a local server).

## Review

The maintainer reviews PRs and squash-merges them. Don't be surprised
if a change is asked to be split up, or if a provider/model is left
out because it couldn't be verified live — free tiers change often,
and a route that looks right on paper but 404s in practice helps
nobody.
