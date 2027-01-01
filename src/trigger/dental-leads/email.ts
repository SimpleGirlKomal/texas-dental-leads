import { task } from "@trigger.dev/sdk";

export type SummaryPayload = {
  date: string; // e.g. "2027-01-04"
  hotCount: number;
  warmCount: number;
  alreadyTracked: number; // practices already in the Sheet before this run
  sample: { leadType: string; name: string; city: string; phone: string; mapsLink: string }[];
};

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function buildEmail(p: SummaryPayload, sheetUrl: string) {
  const total = p.hotCount + p.warmCount;
  const subject =
    total === 0
      ? `Texas dental leads ${p.date}: 0 new leads this week`
      : `Texas dental leads ${p.date}: ${total} new leads (${p.hotCount} no website, ${p.warmCount} weak site)`;

  const rows = p.sample
    .map(
      (l) => `<tr>
        <td style="padding:6px 10px;border-bottom:1px solid #eee">${l.leadType.startsWith("Hot") ? "🔥" : "🟡"}</td>
        <td style="padding:6px 10px;border-bottom:1px solid #eee"><b>${esc(l.name)}</b><br><span style="color:#666">${esc(l.city || "Texas")}${l.phone ? " · " + esc(l.phone) : ""}</span></td>
        <td style="padding:6px 10px;border-bottom:1px solid #eee"><a href="${esc(l.mapsLink)}">Maps</a></td>
      </tr>`
    )
    .join("");

  const html = `<div style="font-family:Arial,sans-serif;max-width:600px">
    <h2 style="margin-bottom:4px">Texas dental leads: week of ${esc(p.date)}</h2>
    ${
      total === 0
        ? `<p>No new leads this week. The automation ran fine and there was nothing new to add.</p>`
        : `<p><b>${total} new leads</b> added to your Sheet:<br>
           🔥 ${p.hotCount} with no website listed (verify on Maps before contacting)<br>
           🟡 ${p.warmCount} with a weak website</p>
           <table style="border-collapse:collapse;width:100%">${rows}</table>
           ${total > p.sample.length ? `<p style="color:#666">Showing the first ${p.sample.length}. The rest are in the Sheet.</p>` : ""}`
    }
    <p><a href="${esc(sheetUrl)}" style="background:#1a73e8;color:#fff;padding:10px 16px;border-radius:6px;text-decoration:none">Open the Sheet</a></p>
    <p style="color:#999;font-size:12px">${p.alreadyTracked} practices were already tracked before this run.</p>
  </div>`;

  return { subject, html };
}

// Sends the Monday summary email through Resend.
export const sendSummaryEmail = task({
  id: "send-summary-email",
  retry: { maxAttempts: 3, minTimeoutInMs: 3000, maxTimeoutInMs: 20_000, factor: 2 },
  run: async (payload: SummaryPayload) => {
    const apiKey = process.env.RESEND_API_KEY;
    if (!apiKey) throw new Error("RESEND_API_KEY is not set");
    const to = process.env.LEADS_EMAIL_TO;
    if (!to) throw new Error("LEADS_EMAIL_TO is not set");
    const sheetId = process.env.GOOGLE_SHEET_ID;
    if (!sheetId) throw new Error("GOOGLE_SHEET_ID is not set");

    const { subject, html } = buildEmail(payload, `https://docs.google.com/spreadsheets/d/${sheetId}`);

    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        // Resend's shared test sender: delivers only to the address your Resend account was created with.
        from: "Texas Dental Leads <onboarding@resend.dev>",
        to: [to],
        subject,
        html,
      }),
    });

    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { message?: string };
      throw new Error(`Resend error (HTTP ${res.status}): ${body.message ?? "unknown"}`);
    }
    return { sent: true, subject };
  },
});
