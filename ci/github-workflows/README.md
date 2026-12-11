# GitHub Actions workflows

These belong in `.github/workflows/`. They are kept here because the session
that wrote them could not push workflow files (its GitHub token lacks the
`workflow` scope). To activate them, from a clone with your own credentials:

```bash
git mv ci/github-workflows/ci.yml ci/github-workflows/pages.yml .github/workflows/
```

- `ci.yml`: installs, typechecks, runs every package's tests and builds the
  site, on every push and pull request.
- `pages.yml`: on pushes to `main`, builds the site with the demo project and
  deploys it to GitHub Pages (set Pages' source to "GitHub Actions" in the
  repository settings first).
