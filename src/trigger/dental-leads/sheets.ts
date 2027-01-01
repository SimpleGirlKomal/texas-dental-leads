// Tiny Google Sheets client (no extra packages): signs a service-account login token
// with Node's built-in crypto, then talks to the Sheets REST API with fetch.
import { createSign } from "node:crypto";

export const LEADS_TAB = "Leads";
export const CHECKED_TAB = "Checked";

export const LEADS_HEADER = [
  "Date found",
  "Lead type",
  "Practice",
  "City",
  "Address",
  "Phone",
  "Website",
  "Mobile score",
  "Problems found",
  "Google Maps link",
  "Status",
  "ID (don't edit)",
];
const CHECKED_HEADER = ["ID (websites checked and fine: don't edit)"];

export type SheetLead = {
  id: string;
  leadType: string;
  name: string;
  city: string;
  address: string;
  phone: string;
  website: string;
  mobileScore: number | null;
  problems: string;
  mapsLink: string;
};

function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set`);
  return v;
}

const b64url = (input: Buffer | string) => Buffer.from(input).toString("base64url");

async function getAccessToken(): Promise<string> {
  const email = requireEnv("GOOGLE_SERVICE_ACCOUNT_EMAIL");
  const privateKey = requireEnv("GOOGLE_PRIVATE_KEY").replace(/\\n/g, "\n");

  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = b64url(
    JSON.stringify({
      iss: email,
      scope: "https://www.googleapis.com/auth/spreadsheets",
      aud: "https://oauth2.googleapis.com/token",
      iat: now,
      exp: now + 3600,
    })
  );
  const signature = createSign("RSA-SHA256").update(`${header}.${claims}`).sign(privateKey);
  const jwt = `${header}.${claims}.${b64url(signature)}`;

  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: jwt,
    }),
  });
  if (!res.ok) throw new Error(`Google login failed (HTTP ${res.status}): check the service account email and private key`);
  return ((await res.json()) as { access_token: string }).access_token;
}

async function sheetsApi<T>(token: string, path: string, init?: RequestInit): Promise<T> {
  const id = requireEnv("GOOGLE_SHEET_ID");
  const res = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${id}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
    throw new Error(`Google Sheets error (HTTP ${res.status}): ${body.error?.message ?? "unknown"}`);
  }
  return (await res.json()) as T;
}

// Makes sure the two tabs exist and have their header row.
async function ensureTabs(token: string) {
  const meta = await sheetsApi<{ sheets: { properties: { title: string } }[] }>(token, "?fields=sheets.properties.title");
  const existing = new Set(meta.sheets.map((s) => s.properties.title));
  const missing = [LEADS_TAB, CHECKED_TAB].filter((t) => !existing.has(t));

  if (missing.length > 0) {
    await sheetsApi(token, ":batchUpdate", {
      method: "POST",
      body: JSON.stringify({ requests: missing.map((title) => ({ addSheet: { properties: { title } } })) }),
    });
  }

  for (const [tab, header] of [
    [LEADS_TAB, LEADS_HEADER],
    [CHECKED_TAB, CHECKED_HEADER],
  ] as const) {
    const first = await sheetsApi<{ values?: string[][] }>(token, `/values/${tab}!A1:A1`);
    if (!first.values?.length) {
      await sheetsApi(token, `/values/${tab}!A1?valueInputOption=RAW`, {
        method: "PUT",
        body: JSON.stringify({ values: [header] }),
      });
    }
  }
}

async function readColumn(token: string, tab: string, column: string): Promise<string[]> {
  const data = await sheetsApi<{ values?: string[][] }>(token, `/values/${tab}!${column}2:${column}`);
  return (data.values ?? []).map((row) => row[0]).filter(Boolean);
}

// Every practice we have already handled in earlier weeks (saved as a lead, or checked and fine).
export async function loadSeenIds(): Promise<Set<string>> {
  const token = await getAccessToken();
  await ensureTabs(token);
  const idColumn = String.fromCharCode(64 + LEADS_HEADER.length); // last column of Leads
  const [leadIds, checkedIds] = await Promise.all([
    readColumn(token, LEADS_TAB, idColumn),
    readColumn(token, CHECKED_TAB, "A"),
  ]);
  return new Set([...leadIds, ...checkedIds]);
}

export async function appendLeads(leads: SheetLead[], dateFound: string): Promise<void> {
  if (leads.length === 0) return;
  const token = await getAccessToken();
  const rows = leads.map((l) => [
    dateFound,
    l.leadType,
    l.name,
    l.city,
    l.address,
    l.phone,
    l.website,
    l.mobileScore ?? "",
    l.problems,
    l.mapsLink,
    "", // Status: you fill this in as you contact them
    l.id,
  ]);
  await sheetsApi(token, `/values/${LEADS_TAB}!A1:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`, {
    method: "POST",
    body: JSON.stringify({ values: rows }),
  });
}

export async function appendChecked(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  const token = await getAccessToken();
  await sheetsApi(token, `/values/${CHECKED_TAB}!A1:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`, {
    method: "POST",
    body: JSON.stringify({ values: ids.map((id) => [id]) }),
  });
}
