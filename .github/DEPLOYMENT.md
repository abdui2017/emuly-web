# Deploy with GitHub Actions

The `Deploy` workflow deploys pushes to `main` to Vercel production and pushes
to `dev` as Vercel preview deployments. GitHub Actions builds the full Next.js
app; this is not a static GitHub Pages deployment.

## One-time setup

1. Create or select a Vercel project for this repository and configure its
   environment variables in Vercel.
2. Install the Vercel CLI locally, sign in, and run `vercel link` from the
   repository root. Copy `orgId` and `projectId` from `.vercel/project.json`.
3. In the GitHub repository, open **Settings → Secrets and variables →
   Actions**. Add `VERCEL_TOKEN` as a secret, and `VERCEL_ORG_ID` and
   `VERCEL_PROJECT_ID` as repository variables.
4. Push to `main` or `dev` and check the **Deploy** workflow in the Actions tab.

`vercel.json` skips Vercel's automatic Git deployments so each push is deployed
only by this workflow. `vercel pull` loads the selected Vercel environment's
settings before the build.
