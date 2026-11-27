// Scheduled checkups without handing us a connection string: the schedule runs on the customer's side, with the
// connection string in their own secret store, and only the saved statistics file is uploaded.
export type Every = "daily" | "weekly";

const CRON: Record<Every, string> = { daily: "17 6 * * *", weekly: "17 6 * * 1" };
const WHEN: Record<Every, string> = { daily: "every day at 06:17 UTC", weekly: "every Monday at 06:17 UTC" };

/** A GitHub Actions workflow that runs the checkup and uploads the result to the account that owns the token. */
export function githubWorkflow(every: Every = "weekly"): string {
  return `# Runs pg-checkup ${WHEN[every]} and uploads the statistics file to your pgcheckup.com account.
# Secrets (Settings, Secrets and variables, Actions):
#   DATABASE_URL     a read-only login (pg-checkup role prints the SQL to create one)
#   PGCHECKUP_TOKEN  from Settings on pgcheckup.com; it can only add reports to your account
name: pg-checkup
on:
  schedule:
    - cron: "${CRON[every]}"
  workflow_dispatch:
jobs:
  checkup:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/setup-node@v4
        with:
          node-version: 20
      - name: Run the checkup and upload it
        env:
          DATABASE_URL: \${{ secrets.DATABASE_URL }}
          PGCHECKUP_TOKEN: \${{ secrets.PGCHECKUP_TOKEN }}
        run: |
          npx --yes pg-checkup --no-input --no-pace --no-color -o checkup.json
          npx --yes pg-checkup upload checkup.json --yes --no-input
`;
}

/** The same schedule with no account: the report lands in the run's summary, and the previous run's file is kept in the cache so the two are compared. */
export function githubSummaryWorkflow(every: Every | "manual" = "weekly", failOn?: string, managed = false): string {
  if (failOn && !["info", "warning", "critical"].includes(failOn)) throw new Error("Invalid failure threshold.");
  // Testing before a release is published: PGCHECKUP_COLLECTOR_SPEC=pg-checkup@0.3.1 (or a tarball URL) overrides the pin.
  const collectorSpec = /^[A-Za-z0-9@._:\/~+-]+$/.test(process.env.PGCHECKUP_COLLECTOR_SPEC ?? "") ? process.env.PGCHECKUP_COLLECTOR_SPEC : "pg-checkup@0.3.3";
  const fail = failOn ? ` --fail-on ${failOn}` : "";
  const schedule = every === "manual" ? "# Runs on demand only." : `schedule:\n    - cron: "${CRON[every]}"`;
  return `# Database credentials stay in GitHub secrets. Detailed reports are retained only in private repositories.
name: pg-checkup
run-name: pg-checkup \${{ inputs.request_id || 'scheduled' }}
on:
  ${schedule}
  workflow_dispatch:
    inputs:
      request_id:
        description: PG Checkup request correlation (leave blank for a manual GitHub run)
        required: false
        type: string
permissions:
  contents: read
  actions: read
concurrency:
  group: pg-checkup-\${{ github.repository_id }}-\${{ github.ref }}
  cancel-in-progress: false
jobs:
  checkup:
    runs-on: ubuntu-latest
    timeout-minutes: 15
    env:
      PGCHECKUP_TOKEN: \${{ secrets.PGCHECKUP_TOKEN }}
    steps:
      - uses: actions/setup-node@v4
        with:
          node-version: 20
      - name: Install the pinned collector once
        run: npm install --prefix "$RUNNER_TEMP/pg-checkup-tool" --no-audit --no-fund ${collectorSpec}
      - name: Read repository visibility
        id: visibility
        uses: actions/github-script@v7
        with:
          script: |
            const { data } = await github.rest.repos.get(context.repo);
            core.setOutput('private', String(data.private === true));
      - name: Find the last retained checkup on this branch
        id: baseline
        continue-on-error: true
        if: \${{ steps.visibility.outputs.private == 'true' }}
        uses: actions/github-script@v7
        with:
          script: |
            const self = await github.rest.actions.getWorkflowRun({ ...context.repo, run_id: context.runId });
            const runs = await github.rest.actions.listWorkflowRuns({ ...context.repo, workflow_id: self.data.workflow_id, branch: context.ref.replace('refs/heads/', ''), per_page: 30 });
            for (const run of runs.data.workflow_runs) {
              if (run.id >= context.runId || run.status !== 'completed') continue;
              const { data } = await github.rest.actions.listWorkflowRunArtifacts({ ...context.repo, run_id: run.id, name: 'pg-checkup' });
              if (data.artifacts.some(a => a.name === 'pg-checkup' && !a.expired)) { core.setOutput('run', String(run.id)); break; }
            }
      - name: Download the comparison baseline
        continue-on-error: true
        if: \${{ steps.baseline.outputs.run != '' }}
        uses: actions/download-artifact@v4
        with:
          name: pg-checkup
          path: .pg-checkup/baseline
          run-id: \${{ steps.baseline.outputs.run }}
          github-token: \${{ github.token }}
      - name: Collect catalog evidence
        id: collect
        env:
          DATABASE_URL: \${{ secrets.DATABASE_URL }}
          PRIVATE_REPOSITORY: \${{ steps.visibility.outputs.private }}
        run: |
          mkdir -p .pg-checkup
          tool="$RUNNER_TEMP/pg-checkup-tool/node_modules/.bin/pg-checkup"
          if [ -z "$DATABASE_URL" ]; then
            echo '{"collection":"failed","reason":"missing_secret"}' > .pg-checkup/status.json
            echo 'DATABASE_URL is missing. Add the read-only login in repository secrets.' >> "$GITHUB_STEP_SUMMARY"
            exit 2
          fi
          set +e
          "$tool" --no-input --no-pace --no-color --allow-privileged-role --include-query-text${fail} -o .pg-checkup/checkup.json > "$RUNNER_TEMP/pg-checkup.log" 2>&1
          code=$?
          set -e
          # A private or self-signed certificate chain (Supabase poolers) cannot be verified. Retry once, still encrypted, and say so.
          if [ ! -f .pg-checkup/checkup.json ] && grep -Eq 'SELF_SIGNED_CERT|UNABLE_TO_VERIFY|UNABLE_TO_GET_ISSUER|certificate could not be verified' "$RUNNER_TEMP/pg-checkup.log" && ! printf '%s' "$DATABASE_URL" | grep -q 'sslmode='; then
            sep='?'; case "$DATABASE_URL" in *[?]*) sep='&';; esac
            export DATABASE_URL="$DATABASE_URL\${sep}uselibpqcompat=true&sslmode=require"
            echo 'The database certificate could not be verified, so this run connected with TLS encryption but without certificate verification. Add sslmode=verify-full and PGSSLROOTCERT to verify it.' >> "$GITHUB_STEP_SUMMARY"
            set +e
            "$tool" --no-input --no-pace --no-color --allow-privileged-role --include-query-text${fail} -o .pg-checkup/checkup.json > "$RUNNER_TEMP/pg-checkup.log" 2>&1
            code=$?
            set -e
          fi
          # A serverless database (Neon, free Supabase) may still be waking from idle. Wait, then try once more.
          if [ ! -f .pg-checkup/checkup.json ] && grep -Eqi 'timeout expire|did not answer' "$RUNNER_TEMP/pg-checkup.log"; then
            echo 'The database did not answer in time (it may have been asleep), so the checkup waited and tried again.' >> "$GITHUB_STEP_SUMMARY"
            sleep 15
            set +e
            "$tool" --no-input --no-pace --no-color --allow-privileged-role --include-query-text${fail} -o .pg-checkup/checkup.json > "$RUNNER_TEMP/pg-checkup.log" 2>&1
            code=$?
            set -e
          fi
          if [ ! -f .pg-checkup/checkup.json ]; then
            reason=collection
            if grep -Eqi 'ENOTFOUND|ETIMEDOUT|ECONNREFUSED|timeout|network' "$RUNNER_TEMP/pg-checkup.log"; then reason=network; fi
            if grep -Eqi 'password authentication|authentication failed' "$RUNNER_TEMP/pg-checkup.log"; then reason=authentication; fi
            if grep -Eqi 'permission denied|insufficient privilege|pg_monitor|too much access' "$RUNNER_TEMP/pg-checkup.log"; then reason=permissions; fi
            printf '{"collection":"failed","reason":"%s"}\\n' "$reason" > .pg-checkup/status.json
            echo "Checkup could not collect evidence ($reason). Review the connection configuration." >> "$GITHUB_STEP_SUMMARY"
            if [ "$PRIVATE_REPOSITORY" = true ]; then cat "$RUNNER_TEMP/pg-checkup.log"; fi
            exit 2
          fi
          echo '{"collection":"completed"}' > .pg-checkup/status.json
          if [ "$PRIVATE_REPOSITORY" = true ]; then
            "$tool" show .pg-checkup/checkup.json --md --brief --no-color >> "$GITHUB_STEP_SUMMARY" || "$tool" show .pg-checkup/checkup.json --md --no-color >> "$GITHUB_STEP_SUMMARY"
            if [ -f .pg-checkup/baseline/checkup.json ]; then
              echo 'Comparison with the previous retained collection:' >> "$GITHUB_STEP_SUMMARY"
              "$tool" compare .pg-checkup/baseline/checkup.json .pg-checkup/checkup.json --no-color >> "$GITHUB_STEP_SUMMARY" || true
            else
              echo 'No retained baseline is available. This is the first comparable checkup.' >> "$GITHUB_STEP_SUMMARY"
            fi
          else
            echo 'Collection completed. Detailed evidence is suppressed in public repositories. Use a private repository for hosted reports and comparison.' >> "$GITHUB_STEP_SUMMARY"
          fi
          exit "$code"
      - name: Keep the report for delivery and later comparisons
        if: \${{ always() && steps.visibility.outputs.private == 'true' && hashFiles('.pg-checkup/checkup.json') != '' }}
        uses: actions/upload-artifact@v4
        with:
          name: pg-checkup
          path: .pg-checkup/checkup.json
          retention-days: 30
          overwrite: true
      - name: Keep collection status for diagnosis
        if: \${{ always() && steps.visibility.outputs.private == 'true' && hashFiles('.pg-checkup/status.json') != '' }}
        uses: actions/upload-artifact@v4
        with:
          name: pg-checkup-status
          path: .pg-checkup/status.json
          retention-days: 30
          overwrite: true
${managed ? "" : `      - name: Deliver with a legacy upload token when configured
        if: \${{ always() && env.PGCHECKUP_TOKEN != '' && hashFiles('.pg-checkup/checkup.json') != '' }}
        env:
          PGCHECKUP_URL: \${{ vars.PGCHECKUP_URL || 'https://pgcheckup.com' }}
        run: |
          tool="$RUNNER_TEMP/pg-checkup-tool/node_modules/.bin/pg-checkup"
          for attempt in 1 2 3; do
            if "$tool" upload .pg-checkup/checkup.json --yes --no-input > "$RUNNER_TEMP/pg-checkup-upload.log" 2>&1; then exit 0; fi
            sleep "$((attempt * 2))"
          done
          echo 'Collection completed, but delivery failed. Retry delivery from the retained artifact on PG Checkup.' >> "$GITHUB_STEP_SUMMARY"
          exit 1`}
`;
}

/** A crontab line for a machine that can reach the database and keeps DATABASE_URL and PGCHECKUP_TOKEN in its environment. */
export function crontabLine(every: Every = "weekly"): string {
  const f = (CRON[every]).split(" ");
  return `${f.join(" ")} cd "$(mktemp -d)" && npx --yes pg-checkup --no-input --no-pace --no-color -o checkup.json && npx --yes pg-checkup upload checkup.json --yes --no-input`;
}

export const SCHEDULE_NOTES = (target: "github" | "cron" | "summary") => target === "summary" ? [
  "Nothing is uploaded unless you add a PGCHECKUP_TOKEN secret (Workspace), which also saves each run to your account. The findings appear under the run in the Actions tab, and each run is compared with the one before it (the previous file is retained as a private artifact for 30 days; a missing baseline is reported explicitly).",
  "GitHub-hosted runners have changing IP addresses. If your database only allows listed addresses, use a self-hosted runner inside your network.",
] : [
  `Your connection string stays in ${target === "github" ? "your repository's secrets" : "this machine's environment"}. pgcheckup.com receives only the statistics file, and only through the token.`,
  `Each upload is compared with the previous one for the same database, so the report shows what was fixed, what is new, and what is getting worse.`,
  target === "github"
    ? `GitHub-hosted runners have changing IP addresses. If your database only allows listed addresses, use a self-hosted runner inside your network.`
    : `The machine running this must be able to reach the database.`,
];
