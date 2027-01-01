// Finds every dental practice in Texas from OpenStreetMap (free, no API key needed).

export type Practice = {
  id: string; // stable unique id, e.g. "osm-node-12345"
  name: string;
  phone: string;
  website: string; // "" when OpenStreetMap has none
  address: string;
  city: string;
  lat: number;
  lon: number;
  mapsLink: string;
};

const OVERPASS_MIRRORS = [
  "https://overpass-api.de/api/interpreter",
  "https://overpass.kumi.systems/api/interpreter",
];

const QUERY = `[out:json][timeout:180];
area["ISO3166-2"="US-TX"]->.a;
(nwr["amenity"="dentist"](area.a);nwr["healthcare"="dentist"](area.a););
out center tags;`;

type OsmElement = {
  type: string;
  id: number;
  lat?: number;
  lon?: number;
  center?: { lat: number; lon: number };
  tags?: Record<string, string>;
};

export async function fetchTexasDentists(): Promise<Practice[]> {
  let lastError = "unknown error";

  for (const mirror of OVERPASS_MIRRORS) {
    try {
      const res = await fetch(mirror, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          "User-Agent": "texas-dental-leads/1.0",
        },
        body: new URLSearchParams({ data: QUERY }),
        signal: AbortSignal.timeout(200_000),
      });
      if (!res.ok) {
        lastError = `${new URL(mirror).host} returned HTTP ${res.status}`;
        continue;
      }
      const json = (await res.json()) as { elements: OsmElement[] };
      return json.elements.map(toPractice).filter((p): p is Practice => p !== null);
    } catch (err) {
      lastError = `${new URL(mirror).host}: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  throw new Error(`OpenStreetMap search failed on every server (${lastError})`);
}

function toPractice(el: OsmElement): Practice | null {
  const t = el.tags ?? {};
  const name = (t.name ?? "").trim();
  if (!name) return null; // can't sell to a practice we can't name

  const lat = el.lat ?? el.center?.lat;
  const lon = el.lon ?? el.center?.lon;
  if (lat === undefined || lon === undefined) return null;

  const city = (t["addr:city"] ?? "").trim();
  const street = [t["addr:housenumber"], t["addr:street"]].filter(Boolean).join(" ");
  const address = [street, city, t["addr:postcode"]].filter(Boolean).join(", ");

  const query = encodeURIComponent(`${name} ${city || "Texas"}`);

  return {
    id: `osm-${el.type}-${el.id}`,
    name,
    phone: (t.phone ?? t["contact:phone"] ?? "").trim(),
    website: (t.website ?? t["contact:website"] ?? "").trim(),
    address,
    city,
    lat,
    lon,
    mapsLink: `https://www.google.com/maps/search/?api=1&query=${query}`,
  };
}
