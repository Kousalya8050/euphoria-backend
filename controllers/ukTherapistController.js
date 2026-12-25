// controllers/ukTherapistController.js
// Finds NHS mental-health services (counselling, talking therapies, CBT,
// community mental health...) near a UK postcode, nearest first.
//
// Two free public APIs are used, nothing is stored in our database:
//   1. postcodes.io turns the postcode into latitude/longitude (no key needed).
//   2. NHS England "Directory of Healthcare Services" (Service Search) API v3
//      lists services near that point. Needs a free API key from the NHS
//      developer portal, set as NHS_API_KEY. It covers England only.

const axios = require("axios");

const POSTCODES_API_URL = "https://api.postcodes.io";
// Production by default; set NHS_API_BASE to
// https://int.api.service.nhs.uk/service-search-api when using an INT key.
const NHS_API_BASE =
  process.env.NHS_API_BASE || "https://api.service.nhs.uk/service-search-api";

// NHS service codes for mental-health services (from the NHS "guide to
// search identifiers and service codes").
const MENTAL_HEALTH_SERVICES = {
  SRV0156: "Counselling",
  SRV0019: "Cognitive behavioural therapy",
  SRV0285: "Primary care counselling",
  SRV0100: "Therapy services",
  SRV0020: "Community mental health services",
  SRV0074: "Outpatient mental health services",
  SRV0061: "Adult mental health services",
  SRV0002: "Adult mental illness",
  SRV0408: "Child and adolescent mental health (CAMHS)",
  SRV0079: "Personality disorder services",
  SRV0034: "Eating disorder services",
  SRV0290: "Drug and alcohol services",
};

const RESULT_LIMIT = 50;
// Show services within this distance; if fewer than MIN_RESULTS are that
// close (rural areas), still show the nearest MIN_RESULTS.
const MAX_DISTANCE_MILES = 25;
const MIN_RESULTS = 5;
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const CACHE_MAX_ENTRIES = 1000;
const cache = new Map();

// Full postcode ("SW1A 1AA") or just the outward code / district ("SW1A").
const FULL_POSTCODE = /^[A-Z]{1,2}\d[A-Z\d]?\d[A-Z]{2}$/;
const OUTCODE = /^[A-Z]{1,2}\d[A-Z\d]?$/;

// Where to send people in the parts of the UK the NHS England API doesn't cover.
const OTHER_NATIONS = {
  Scotland: { name: "NHS inform", url: "https://www.nhsinform.scot/scotlands-service-directory/" },
  Wales: { name: "NHS 111 Wales", url: "https://111.wales.nhs.uk/localservices/" },
  "Northern Ireland": { name: "nidirect", url: "https://www.nidirect.gov.uk/articles/mental-health-services" },
};

function cacheSet(key, body) {
  if (cache.size >= CACHE_MAX_ENTRIES) {
    cache.delete(cache.keys().next().value); // drop the oldest entry
  }
  cache.set(key, { at: Date.now(), body });
}

function formatPostcode(pc) {
  return FULL_POSTCODE.test(pc) ? `${pc.slice(0, -3)} ${pc.slice(-3)}` : pc;
}

// Central London districts that only exist split into lettered sub-districts:
// people type "SW1" but the real districts are SW1A, SW1E, SW1H...
const SPLIT_DISTRICTS = {
  EC1: "AMNRVY",
  EC2: "AMNPRVY",
  EC3: "AMNPRV",
  EC4: "AMNPRVY",
  SW1: "AEHPVWXY",
  W1: "ABCDFGHJKSTUW",
  WC1: "ABEHNRVX",
  WC2: "ABEHNR",
};

// Returns { latitude, longitude, country, area } or null if unknown.
async function lookupPostcode(pc) {
  if (SPLIT_DISTRICTS[pc]) {
    // Search from the middle of all its sub-districts.
    const parts = (
      await Promise.all(
        [...SPLIT_DISTRICTS[pc]].map((letter) => lookupOne(`${pc}${letter}`))
      )
    ).filter(Boolean);
    if (parts.length === 0) return null;
    const avg = (key) => parts.reduce((sum, p) => sum + p[key], 0) / parts.length;
    return { ...parts[0], latitude: avg("latitude"), longitude: avg("longitude") };
  }
  return lookupOne(pc);
}

async function lookupOne(pc) {
  const path = FULL_POSTCODE.test(pc) ? "postcodes" : "outcodes";
  try {
    const { data } = await axios.get(
      `${POSTCODES_API_URL}/${path}/${encodeURIComponent(pc)}`,
      { timeout: 10000 }
    );
    const r = data && data.result;
    if (!r || r.latitude == null || r.longitude == null) return null;
    // Outcodes can span nations, so the API gives arrays there.
    const country = Array.isArray(r.country) ? r.country[0] : r.country;
    // A district can cover several boroughs: only name one if it's clear.
    const area = Array.isArray(r.admin_district)
      ? r.admin_district.length === 1
        ? r.admin_district[0]
        : null
      : r.admin_district;
    return { latitude: r.latitude, longitude: r.longitude, country, area };
  } catch (err) {
    if (err.response && err.response.status === 404) return null;
    throw err;
  }
}

function milesBetween(lat1, lon1, lat2, lon2) {
  const rad = (d) => (d * Math.PI) / 180;
  const dLat = rad(lat2 - lat1);
  const dLon = rad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 3958.8 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function contactOf(contacts, type) {
  const c = (contacts || []).find(
    (x) =>
      String(x.ContactMethodType || "").toLowerCase() === type &&
      x.ContactValue
  );
  return c ? String(c.ContactValue).trim() : null;
}

function toService(org, origin) {
  const services = [
    ...new Set(
      (org.Services || [])
        .filter((s) => MENTAL_HEALTH_SERVICES[s.ServiceCode])
        .map((s) => s.ServiceName || MENTAL_HEALTH_SERVICES[s.ServiceCode])
    ),
  ];

  let website = contactOf(org.Contacts, "website");
  if (website && !/^https?:\/\//i.test(website)) website = `https://${website}`;

  const hasPoint = org.Latitude != null && org.Longitude != null;
  const distance = hasPoint
    ? milesBetween(origin.latitude, origin.longitude, org.Latitude, org.Longitude)
    : null;

  return {
    odsCode: org.ODSCode || null,
    name: org.OrganisationName || "",
    type: org.OrganisationType || null,
    subType: org.OrganisationSubType || null,
    services,
    address: {
      line1: org.Address1 || "",
      line2: [org.Address2, org.Address3].filter(Boolean).join(", "),
      city: org.City || "",
      county: org.County || "",
      postcode: org.Postcode || "",
    },
    phone: contactOf(org.Contacts, "telephone"),
    email: contactOf(org.Contacts, "email"),
    website,
    distanceMiles: distance == null ? null : Math.round(distance * 10) / 10,
  };
}

async function searchNhs(origin) {
  const codes = Object.keys(MENTAL_HEALTH_SERVICES).join(",");
  const { data } = await axios.get(`${NHS_API_BASE}/`, {
    params: {
      "api-version": 3,
      $top: RESULT_LIMIT,
      $filter: `Services/any(x: search.in(x/ServiceCode, '${codes}', ','))`,
      // POINT takes longitude first, then latitude.
      $orderby: `geo.distance(Geocode, geography'POINT(${origin.longitude} ${origin.latitude})')`,
      $select:
        "ODSCode,OrganisationName,OrganisationType,OrganisationSubType," +
        "Address1,Address2,Address3,City,County,Postcode," +
        "Latitude,Longitude,Contacts,Services",
    },
    headers: { apikey: process.env.NHS_API_KEY },
    timeout: 15000,
  });
  // The API answers with a list, or with { value: [...] } like other OData APIs.
  return Array.isArray(data) ? data : (data && data.value) || [];
}

exports.searchByPostcode = async (req, res) => {
  const postcode = String(req.query.postcode || "")
    .toUpperCase()
    .replace(/\s+/g, "");
  if (!FULL_POSTCODE.test(postcode) && !OUTCODE.test(postcode)) {
    return res.status(400).json({
      success: false,
      message: "Please enter a UK postcode, e.g. SW1A 1AA or SW1A.",
    });
  }

  if (!process.env.NHS_API_KEY) {
    return res.status(503).json({
      success: false,
      message: "UK therapist search is not available yet. Please try again later.",
    });
  }

  const cached = cache.get(postcode);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) {
    return res.json(cached.body);
  }

  try {
    const origin = await lookupPostcode(postcode);
    if (!origin) {
      return res.status(404).json({
        success: false,
        message: "We couldn't find that postcode. Please check it and try again.",
      });
    }

    const shown = formatPostcode(postcode);
    const base = {
      success: true,
      postcode: shown,
      area: origin.area || null,
      country: origin.country || null,
      source: "NHS England Directory of Healthcare Services",
    };

    // The NHS England directory only lists services in England.
    if (origin.country && origin.country !== "England") {
      const other = OTHER_NATIONS[origin.country] || null;
      const body = {
        ...base,
        count: 0,
        therapists: [],
        notice: other
          ? `Our search covers England. For ${origin.country}, please use ${other.name}.`
          : "Our search covers England only.",
        alternative: other,
      };
      cacheSet(postcode, body);
      return res.json(body);
    }

    const orgs = await searchNhs(origin);
    const therapists = orgs
      .map((o) => toService(o, origin))
      .filter((t) => t.name)
      .sort((a, b) => (a.distanceMiles ?? Infinity) - (b.distanceMiles ?? Infinity))
      .filter(
        (t, i) =>
          i < MIN_RESULTS ||
          (t.distanceMiles != null && t.distanceMiles <= MAX_DISTANCE_MILES)
      );

    const body = { ...base, count: therapists.length, therapists };
    cacheSet(postcode, body);
    res.json(body);
  } catch (err) {
    console.error("UK therapist search failed:", {
      message: err.message,
      code: err.code,
      url: err.config && err.config.url,
      status: err.response && err.response.status,
      body:
        err.response && typeof err.response.data === "string"
          ? err.response.data.slice(0, 300)
          : err.response && err.response.data,
    });
    res.status(502).json({
      success: false,
      message:
        "The NHS directory is not responding right now. Please try again in a few minutes.",
    });
  }
};
