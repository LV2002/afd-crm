import { NextResponse } from "next/server";

import { syncAllProfileContacts } from "@/lib/contacts/profile-sync";
import { applyPendingProfileForms } from "@/lib/profile-form/apply-to-lead";
import { requireCronSecret } from "@/lib/cron/require-secret";
import { reportingFailures } from "@/lib/errors/capture";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Keeps the students, parents and art-teachers databases in step with the
 * profile forms: a batch assigned after the form was filled in, a student who
 * dropped or moved batch, a form submitted while the sync was failing.
 * Only looks again at leads that changed since they were last synced, so a run
 * with nothing to do is one query. See `lib/contacts/profile-sync.ts`.
 */
async function run(request: Request) {
  const denied = requireCronSecret(request);
  if (denied) return denied;
  // First the forms that have not yet updated their lead (filled in before this existed, or whose
  // immediate apply failed), so the contacts below are created with the right name.
  const leadsUpdated = await applyPendingProfileForms();
  return NextResponse.json({ leadsUpdated, ...(await syncAllProfileContacts()) });
}

export async function GET(request: Request) {
  return reportingFailures("cron:profile-contacts", () => run(request));
}
