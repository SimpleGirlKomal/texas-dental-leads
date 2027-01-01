import { schedules, task, logger } from "@trigger.dev/sdk";
import { fetchTexasDentists, type Practice } from "./osm.js";
import { auditWebsite } from "./audit-website.js";
import { loadSeenIds, appendLeads, appendChecked } from "./sheets.js";
import { sendSummaryEmail } from "./email.js";

export type Lead = Practice & {
  leadType: "Hot (unverified)" | "Warm";
  mobileScore: number | null;
  problems: string;
};

export type RunOptions = {
  maxLeads: number; // total new leads per run
  maxAudits: number; // max websites checked with PageSpeed per run
  seenIds: Set<string>; // practices we've already handled in earlier weeks
};

// How useful a practice is to call: more contact info first.
function contactScore(p: Practice): number {
  return (p.phone ? 2 : 0) + (p.address ? 1 : 0) + (p.city ? 1 : 0);
}

export async function findLeads(opts: RunOptions) {
  const all = await fetchTexasDentists();
  const fresh = all.filter((p) => !opts.seenIds.has(p.id));
  logger.info(`OpenStreetMap: ${all.length} practices, ${fresh.length} not seen before`);

  const noSite = fresh.filter((p) => !p.website).sort((a, b) => contactScore(b) - contactScore(a));
  const withSite = fresh.filter((p) => p.website);

  // 1) Check websites first (weak sites are the most reliable leads)
  const toAudit = withSite.slice(0, opts.maxAudits);
  const warm: Lead[] = [];
  const checkedGood: string[] = [];
  let failedAudits = 0;

  if (toAudit.length > 0) {
    const batch = await auditWebsite.batchTriggerAndWait(
      toAudit.map((p) => ({ payload: { id: p.id, website: p.website } }))
    );
    batch.runs.forEach((run, i) => {
      const practice = toAudit[i];
      if (!run.ok) {
        failedAudits++; // not marked as seen, so it is retried next week
        logger.warn(`Audit failed for ${practice.name}`);
        return;
      }
      if (run.output.weak) {
        warm.push({
          ...practice,
          leadType: "Warm",
          mobileScore: run.output.mobileScore,
          problems: run.output.problems.join("; "),
        });
      } else {
        checkedGood.push(practice.id);
      }
    });
  }

  // 2) Fill the remaining space with unverified "no website" practices
  const warmCapped = warm.slice(0, opts.maxLeads);
  const hotSlots = Math.max(0, opts.maxLeads - warmCapped.length);
  const hot: Lead[] = noSite.slice(0, hotSlots).map((p) => ({
    ...p,
    leadType: "Hot (unverified)",
    mobileScore: null,
    problems: "No website listed in OpenStreetMap: verify on Google Maps",
  }));

  const leads = [...warmCapped, ...hot];
  return {
    totalInOsm: all.length,
    notSeenBefore: fresh.length,
    audited: toAudit.length,
    failedAudits,
    checkedGood, // websites that are fine: remember them so we don't re-check
    hotCount: hot.length,
    warmCount: warmCapped.length,
    leads,
  };
}

// Runs every Monday at 8:00am Central.
export const weeklyDentalLeads = schedules.task({
  id: "weekly-dental-leads",
  cron: { pattern: "0 8 * * 1", timezone: "America/Chicago" },
  maxDuration: 3600,
  // No whole-run retries: a retry after the Sheet was saved would pull a different batch of leads.
  // The small tasks inside (website checks, email) retry on their own.
  retry: { maxAttempts: 1 },
  run: async () => {
    const seenIds = await loadSeenIds();
    const result = await findLeads({ maxLeads: 100, maxAudits: 40, seenIds });
    await saveToSheet(result);
    const email = await emailSummary(result, seenIds.size);
    return { ...summarize(result), emailSent: email };
  },
});

// Sends the summary email. The Sheet is already saved by now, so a failed email never loses leads.
async function emailSummary(result: FindResult, alreadyTracked: number): Promise<boolean> {
  const sent = await sendSummaryEmail.triggerAndWait({
    date: todayCentral(),
    hotCount: result.hotCount,
    warmCount: result.warmCount,
    alreadyTracked,
    sample: result.leads.slice(0, 10).map((l) => ({
      leadType: l.leadType,
      name: l.name,
      city: l.city,
      phone: l.phone,
      mapsLink: l.mapsLink,
    })),
  });
  if (!sent.ok) {
    logger.error("Summary email failed after retries; leads were still saved to the Sheet");
    throw new Error("Leads saved to the Sheet, but the summary email failed to send");
  }
  return true;
}

// Today's date in Central time, e.g. "2027-01-04"
const todayCentral = () => new Date().toLocaleDateString("en-CA", { timeZone: "America/Chicago" });

type FindResult = Awaited<ReturnType<typeof findLeads>>;

// Saves new leads to the "Leads" tab, and fine websites to the "Checked" tab (so they're skipped next week).
async function saveToSheet(result: FindResult) {
  await appendLeads(result.leads, todayCentral());
  await appendChecked(result.checkedGood);
}

// A compact result for the run log (no phone numbers or addresses).
function summarize(result: FindResult) {
  const { leads, checkedGood, ...counts } = result;
  return { ...counts, newLeads: leads.length, checkedFine: checkedGood.length };
}

// Manual test version: trigger from the dashboard with a small payload, e.g.
//   {"maxLeads":5,"maxAudits":3}                -> dry run: reads the Sheet, writes nothing
//   {"maxLeads":5,"maxAudits":3,"save":true}    -> also saves the results to the Sheet
//   {"maxLeads":5,"maxAudits":3,"email":true}   -> also sends the summary email (dry run otherwise)
export const testDentalLeads = task({
  id: "test-dental-leads",
  maxDuration: 3600,
  retry: { maxAttempts: 1 },
  run: async (payload: { maxLeads?: number; maxAudits?: number; save?: boolean; email?: boolean }) => {
    const seenIds = await loadSeenIds();
    const result = await findLeads({
      maxLeads: payload.maxLeads ?? 5,
      maxAudits: payload.maxAudits ?? 3,
      seenIds,
    });
    if (payload.save) await saveToSheet(result);
    const emailSent = payload.email ? await emailSummary(result, seenIds.size) : false;
    return { saved: payload.save === true, emailSent, alreadyInSheet: seenIds.size, ...summarize(result) };
  },
});
