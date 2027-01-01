import { task } from "@trigger.dev/sdk";

export type AuditResult = {
  id: string;
  website: string;
  weak: boolean;
  mobileScore: number | null; // 0-100, null if the site could not be analysed
  problems: string[];
};

const SOCIAL_HOSTS = ["facebook.com", "instagram.com", "linktr.ee", "yelp.com", "yellowpages.com"];

export function normalizeUrl(raw: string): string {
  const trimmed = raw.trim();
  return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
}

// True if the server answers at all (even with an error page); false only on a network failure.
async function answersToVisitors(url: string): Promise<boolean> {
  try {
    await fetch(url, {
      redirect: "follow",
      signal: AbortSignal.timeout(20_000),
      headers: { "User-Agent": "Mozilla/5.0" },
    });
    return true;
  } catch {
    return false;
  }
}

// Checks ONE website with Google's free PageSpeed tool and decides if it's weak.
export const auditWebsite = task({
  id: "audit-website",
  queue: { concurrencyLimit: 4 }, // be polite to the PageSpeed API
  retry: { maxAttempts: 3, minTimeoutInMs: 5000, maxTimeoutInMs: 30_000, factor: 2 },
  run: async (payload: { id: string; website: string }): Promise<AuditResult> => {
    const apiKey = process.env.GOOGLE_API_KEY;
    if (!apiKey) throw new Error("GOOGLE_API_KEY is not set");

    const url = normalizeUrl(payload.website);
    const result: AuditResult = { id: payload.id, website: url, weak: false, mobileScore: null, problems: [] };

    let host = "";
    try {
      host = new URL(url).hostname.replace(/^www\./, "");
    } catch {
      result.weak = true;
      result.problems.push("Website address in the listing is invalid");
      return result;
    }

    // A Facebook page etc. is not a real website: great lead, no need to run PageSpeed.
    if (SOCIAL_HOSTS.some((h) => host === h || host.endsWith(`.${h}`))) {
      result.weak = true;
      result.problems.push("Only a social media / directory page, no real website");
      return result;
    }

    const endpoint =
      "https://www.googleapis.com/pagespeedonline/v5/runPagespeed?strategy=mobile&category=performance" +
      `&url=${encodeURIComponent(url)}&key=${encodeURIComponent(apiKey)}`;

    const res = await fetch(endpoint, { signal: AbortSignal.timeout(120_000) });

    // 400 = PageSpeed could not analyse the page. That does NOT always mean the site is
    // down (many sites block bots and answer 403), so read the reason before judging.
    if (res.status === 400) {
      const body = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
      const message = body.error?.message ?? "";
      const looksDown = /FAILED_DOCUMENT_REQUEST|ERRORED_DOCUMENT_REQUEST|DNS_FAILURE/.test(message);
      if (looksDown && !(await answersToVisitors(url))) {
        result.weak = true;
        result.problems.push("Site doesn't load");
      }
      // Otherwise: inconclusive (blocked bots, odd page type...), so it is not offered as a lead.
      return result;
    }
    // Rate limits and server errors: throw so Trigger.dev retries
    if (!res.ok) throw new Error(`PageSpeed API returned HTTP ${res.status}`);

    const data = (await res.json()) as {
      lighthouseResult?: {
        finalUrl?: string;
        categories?: { performance?: { score?: number | null } };
      };
    };

    const score = data.lighthouseResult?.categories?.performance?.score;
    if (typeof score === "number") result.mobileScore = Math.round(score * 100);

    const finalUrl = data.lighthouseResult?.finalUrl ?? url;
    if (!finalUrl.startsWith("https://")) {
      result.weak = true;
      result.problems.push("No HTTPS (browsers show 'Not secure')");
    }
    if (result.mobileScore !== null && result.mobileScore < 50) {
      result.weak = true;
      result.problems.push(`Slow on mobile (score ${result.mobileScore}/100)`);
    }

    return result;
  },
});
