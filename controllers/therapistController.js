// controllers/therapistController.js
// Finds licensed mental-health providers by US zip code using the free,
// public NPI Registry API run by CMS (https://npiregistry.cms.hhs.gov/api-page).
// Nothing is stored in our database: each search asks the registry live,
// and results are kept in memory for a day so repeat searches are fast.

const axios = require("axios");

const NPI_API_URL = "https://npiregistry.cms.hhs.gov/api/";

// One registry search per provider type. The registry matches these text
// fragments against its taxonomy descriptions (e.g. "Counselor, Mental Health").
const SEARCH_TERMS = [
  "Counselor",
  "Social Worker",
  "Marriage & Family Therapist",
  "Psychologist",
];

// "Social Worker" and "Counselor" also match non-therapy roles; keep only these.
const THERAPY_KEYWORDS = [
  "mental health",
  "professional",
  "clinical",
  "marriage & family",
  "psycholog",
  "addiction",
  "pastoral",
];

const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const cache = new Map();

function isTherapyTaxonomy(desc = "") {
  const d = desc.toLowerCase();
  if (d.includes("psycholog") || d.includes("marriage & family")) return true;
  if (d.includes("counselor") || d.includes("social worker")) {
    return THERAPY_KEYWORDS.some((k) => d.includes(k));
  }
  return false;
}

function formatPhone(raw) {
  if (!raw) return null;
  const digits = raw.replace(/\D/g, "");
  if (digits.length !== 10) return raw;
  return `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`;
}

function toTherapist(result, zip) {
  const basic = result.basic || {};
  const location = (result.addresses || []).find(
    (a) => a.address_purpose === "LOCATION"
  );
  // The registry also matches mailing addresses; only show people whose
  // practice location is actually in the searched zip code.
  if (!location || !String(location.postal_code || "").startsWith(zip)) {
    return null;
  }

  const specialties = (result.taxonomies || [])
    .filter((t) => isTherapyTaxonomy(t.desc))
    .sort((a, b) => (b.primary === true) - (a.primary === true))
    .map((t) => t.desc);
  if (specialties.length === 0) return null;

  const name = [basic.first_name, basic.middle_name, basic.last_name]
    .filter(Boolean)
    .map((p) => p.charAt(0) + p.slice(1).toLowerCase())
    .join(" ");

  const toAddress = (a) => ({
    line1: a.address_1 || "",
    line2: a.address_2 || "",
    city: (a.city || "").toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase()),
    state: a.state || "",
    zip: String(a.postal_code || "").slice(0, 5),
    phone: formatPhone(a.telephone_number),
  });

  // License numbers listed against each therapy specialty, e.g. NY 012345.
  const licenses = (result.taxonomies || [])
    .filter((t) => isTherapyTaxonomy(t.desc) && (t.license || t.state))
    .map((t) => ({
      specialty: t.desc,
      state: t.state || null,
      number: t.license || null,
    }));

  const otherLocations = (result.practiceLocations || [])
    .filter((a) => a.address_purpose === "LOCATION")
    .map(toAddress);

  const genders = { M: "Male", F: "Female" };

  return {
    npi: result.number,
    name,
    credential: basic.credential || null,
    gender: genders[basic.sex] || null,
    specialties: [...new Set(specialties)],
    address: toAddress(location),
    phone: formatPhone(location.telephone_number),
    licenses,
    otherLocations,
    lastUpdated: basic.last_updated || null,
  };
}

async function searchRegistry(zip, term) {
  const { data } = await axios.get(NPI_API_URL, {
    params: {
      version: "2.1",
      postal_code: `${zip}*`, // trailing * also matches 9-digit zips
      taxonomy_description: term,
      enumeration_type: "NPI-1", // individual people, not organizations
      limit: 200,
    },
    timeout: 15000,
  });
  if (data && data.Errors) {
    const msg = data.Errors.map((e) => e.description).join("; ");
    throw new Error(`NPI Registry error: ${msg}`);
  }
  return (data && data.results) || [];
}

exports.searchByZip = async (req, res) => {
  const zip = String(req.query.zip || "").trim();
  // 3-4 digits match every zip code starting with them (results narrow as
  // the user keeps typing); 5 digits is an exact zip code.
  if (!/^\d{3,5}$/.test(zip)) {
    return res.status(400).json({
      success: false,
      message: "Please enter at least 3 digits of a US zip code.",
    });
  }

  const cached = cache.get(zip);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) {
    return res.json(cached.body);
  }

  try {
    const settled = await Promise.allSettled(
      SEARCH_TERMS.map((term) => searchRegistry(zip, term))
    );
    const failed = settled.filter((s) => s.status === "rejected");
    if (failed.length === settled.length) {
      throw failed[0].reason;
    }
    failed.forEach((f) =>
      console.error(
        "NPI search partly failed:",
        f.reason.message,
        f.reason.code || ""
      )
    );

    const byNpi = new Map();
    settled
      .filter((s) => s.status === "fulfilled")
      .flatMap((s) => s.value)
      .forEach((r) => {
        if (byNpi.has(r.number)) return;
        const t = toTherapist(r, zip);
        if (t) byNpi.set(r.number, t);
      });

    const therapists = [...byNpi.values()].sort((a, b) =>
      a.name.localeCompare(b.name)
    );
    const body = {
      success: true,
      zip,
      count: therapists.length,
      therapists,
      source: "NPI Registry (CMS)",
    };

    // Don't cache an incomplete answer, so the next search tries again.
    if (failed.length === 0) cache.set(zip, { at: Date.now(), body });
    res.json(body);
  } catch (err) {
    console.error("Therapist search failed:", {
      message: err.message,
      code: err.code, // e.g. ENOTFOUND, ECONNRESET, ETIMEDOUT
      status: err.response && err.response.status,
      body:
        err.response && typeof err.response.data === "string"
          ? err.response.data.slice(0, 300)
          : err.response && err.response.data,
    });
    res.status(502).json({
      success: false,
      message:
        "The therapist directory is not responding right now. Please try again in a few minutes.",
    });
  }
};
