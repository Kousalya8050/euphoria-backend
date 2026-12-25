// lib/geocode.js
// Turns a postcode / PIN code / Eircode (or a town name) into map coordinates,
// so we can show registered therapists nearest first. Free services only:
//   - UK: postcodes.io
//   - US, Canada: Zippopotam.us
//   - India, Germany, Switzerland, Australia, Ireland: OpenStreetMap Nominatim,
//     with Zippopotam as a backup, then a town-name search.
// Results are kept in memory for 30 days. Nominatim asks for at most one
// request per second and an identifying User-Agent, which we follow.

const axios = require("axios");

const USER_AGENT = "MindWork360/1.0 (+https://www.mindwork360.com)";
const CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const CACHE_MAX = 5000;
const cache = new Map();

// Our country codes -> ISO codes the services use.
const ISO = { CA: "ca", IE: "ie", UK: "gb", IN: "in", DE: "de", US: "us", CH: "ch", AU: "au" };

// One Nominatim request at a time, at least 1.1 s apart.
let nominatimQueue = Promise.resolve();
let lastNominatim = 0;
function nominatim(params) {
  const run = async () => {
    const wait = lastNominatim + 1100 - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastNominatim = Date.now();
    const { data } = await axios.get("https://nominatim.openstreetmap.org/search", {
      params: { format: "json", limit: 1, ...params },
      headers: { "User-Agent": USER_AGENT },
      timeout: 10000,
    });
    const hit = Array.isArray(data) && data[0];
    return hit ? { latitude: Number(hit.lat), longitude: Number(hit.lon) } : null;
  };
  const result = nominatimQueue.then(run, run);
  nominatimQueue = result.catch(() => {});
  return result;
}

async function zippopotam(iso, code) {
  try {
    const { data } = await axios.get(`https://api.zippopotam.us/${iso}/${encodeURIComponent(code)}`, {
      timeout: 10000,
    });
    const places = (data && data.places) || [];
    if (!places.length) return null;
    // Some codes cover several places: use their middle point.
    const avg = (k) => places.reduce((s, p) => s + Number(p[k]), 0) / places.length;
    return { latitude: avg("latitude"), longitude: avg("longitude") };
  } catch (err) {
    if (err.response && err.response.status === 404) return null;
    throw err;
  }
}

async function postcodesIo(code) {
  const pc = code.replace(/\s+/g, "").toUpperCase();
  const full = /^[A-Z]{1,2}\d[A-Z\d]?\d[A-Z]{2}$/.test(pc);
  try {
    const { data } = await axios.get(
      `https://api.postcodes.io/${full ? "postcodes" : "outcodes"}/${encodeURIComponent(pc)}`,
      { timeout: 10000 }
    );
    const r = data && data.result;
    return r && r.latitude != null ? { latitude: r.latitude, longitude: r.longitude } : null;
  } catch (err) {
    if (err.response && err.response.status === 404) return null;
    throw err;
  }
}

const looksLikeCode = (s) => /\d/.test(s); // postcodes contain digits, town names don't

async function lookup(country, text) {
  const iso = ISO[country];
  const q = String(text || "").trim();
  if (!iso || !q) return null;

  if (looksLikeCode(q)) {
    if (country === "UK") return postcodesIo(q);
    if (country === "US") return zippopotam(iso, q.slice(0, 5));
    // Canada: Zippopotam knows the first 3 characters (e.g. M5V).
    if (country === "CA") return zippopotam(iso, q.replace(/\s+/g, "").slice(0, 3).toUpperCase());
    const hit = await nominatim({ postalcode: q, countrycodes: iso });
    if (hit) return hit;
    if (country !== "IE") {
      const z = await zippopotam(iso, q.replace(/\s+/g, ""));
      if (z) return z;
    }
  }
  // A town or city name (or a code nothing else knew).
  return nominatim({ q, countrycodes: iso });
}

// Returns { latitude, longitude } or null. Never throws: a failed lookup only
// means we can't sort by distance.
async function geocode(country, text) {
  const key = `${country}:${String(text || "").trim().toUpperCase()}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.value;
  let value = null;
  try {
    value = await lookup(country, text);
  } catch (err) {
    console.error("Geocode failed:", country, err.message);
    return null; // don't cache errors, try again next time
  }
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
  cache.set(key, { at: Date.now(), value });
  return value;
}

function kmBetween(a, b) {
  const rad = (d) => (d * Math.PI) / 180;
  const dLat = rad(b.latitude - a.latitude);
  const dLon = rad(b.longitude - a.longitude);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(a.latitude)) * Math.cos(rad(b.latitude)) * Math.sin(dLon / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

module.exports = { geocode, kmBetween };
