/**
 * Seed script: writes the "We played today" sport packs `config/familySports`
 * from `DEFAULT_FAMILY_SPORTS` (src/config/familySports.ts).
 *
 * Idempotent: does nothing if the doc already exists, unless `--force`.
 * Target project: `--project <id>` (required; no default, so it never writes
 * to an unintended project). Credentials: Application Default Credentials
 * or GOOGLE_APPLICATION_CREDENTIALS.
 *
 * Usage (from tournmate-server/functions):
 *   npm run build
 *   node lib/scripts/seedFamilySports.js --project tournmate-dev --dry-run
 *   node lib/scripts/seedFamilySports.js --project tournmate-dev
 *   node lib/scripts/seedFamilySports.js --project tournmate-dev --force
 *
 * The apps bundle the same default, so this is optional until a pack changes.
 */

import { initializeApp, getApps } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { DEFAULT_FAMILY_SPORTS, FAMILY_SPORTS_DOC, parseFamilySports } from "../config/familySports";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main(): Promise<void> {
  const projectId = arg("--project");
  if (!projectId) {
    console.error("Pass --project <id> (e.g. tournmate-dev).");
    process.exit(1);
  }
  const force = process.argv.includes("--force");
  const dryRun = process.argv.includes("--dry-run");
  if (!parseFamilySports(DEFAULT_FAMILY_SPORTS)) {
    console.error("DEFAULT_FAMILY_SPORTS doesn't parse; fix src/config/familySports.ts first.");
    process.exit(1);
  }
  if (dryRun) {
    console.log(JSON.stringify(DEFAULT_FAMILY_SPORTS, null, 2));
    return;
  }
  if (getApps().length === 0) initializeApp({ projectId });
  const ref = getFirestore().collection("config").doc(FAMILY_SPORTS_DOC);
  if ((await ref.get()).exists && !force) {
    console.log(`config/${FAMILY_SPORTS_DOC} already exists on ${projectId}; pass --force to overwrite.`);
    return;
  }
  await ref.set(DEFAULT_FAMILY_SPORTS);
  console.log(`Wrote config/${FAMILY_SPORTS_DOC} on ${projectId}.`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
