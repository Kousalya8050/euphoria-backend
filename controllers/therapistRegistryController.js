// controllers/therapistRegistryController.js
// Therapists who register on MindWork360 (the /partner page), stored in our
// own MySQL tables `users` + `therapist_profiles`.
//
//   POST /api/therapists/register  - the partner form (multipart, with files)
//   GET  /api/therapists/search    - approved therapists near a postcode
//
// The database pool and the DigitalOcean Spaces client are the ones server.js
// already creates; they're shared with us via app.set("db") / app.set("s3").

const crypto = require("crypto");
const path = require("path");
const bcrypt = require("bcrypt");
const Joi = require("joi");
const { PutObjectCommand, DeleteObjectCommand } = require("@aws-sdk/client-s3");
const { geocode, kmBetween } = require("../lib/geocode");

const COUNTRIES = {
  CA: { dial: "+1", unit: "km" },
  IE: { dial: "+353", unit: "km" },
  UK: { dial: "+44", unit: "mi" },
  IN: { dial: "+91", unit: "km" },
  DE: { dial: "+49", unit: "km" },
  US: { dial: "+1", unit: "mi" },
  CH: { dial: "+41", unit: "km" },
  AU: { dial: "+61", unit: "km" },
};
const COUNTRY_CODES = Object.keys(COUNTRIES);
const EXPERIENCE = ["Less than 2 years", "2–5 years", "5–10 years", "10–20 years", "20+ years"];
const OTHER_REGULATOR = "Other (please specify)";

// Codes complete enough to place on a map. Anything shorter that still looks
// like the start of a code (e.g. "560" in India) is searched as a prefix instead.
const FULL_CODE = {
  CA: /^[A-Z]\d[A-Z](\d[A-Z]\d)?$/, // "M5V" is a known area in Canada
  IE: /^[A-Z]\d[\dW][A-Z\d]{4}$/,
  UK: /^[A-Z]{1,2}\d[A-Z\d]?(\d[A-Z]{2})?$/,
  IN: /^\d{6}$/,
  DE: /^\d{5}$/,
  US: /^\d{5}$/,
  CH: /^\d{4}$/,
  AU: /^\d{4}$/,
};
const normCode = (v) => String(v || "").replace(/\s+/g, "").toUpperCase();

const NEARBY_KM = 50; // in-person therapists within this distance count as "near you"
const MAX_RESULTS = 50;
const KM_PER_MILE = 1.609344;

/* ---------------- validation ---------------- */

const text = (max) => Joi.string().trim().max(max);
const list = (max) => Joi.array().items(Joi.string().trim().max(80)).max(max);

const registerSchema = Joi.object({
  fullName: text(150).min(3).required(),
  title: text(150).required(),
  email: Joi.string().trim().lowercase().email().max(255).required(),
  country: Joi.string().valid(...COUNTRY_CODES).required(),
  phoneCode: Joi.string().valid(...COUNTRY_CODES).required(),
  phone: Joi.string().trim().pattern(/^[\d\s()-]{6,20}$/).required()
    .messages({ "string.pattern.base": "Please enter a valid phone number." }),
  password: Joi.string().min(8).max(100).required(),
  bio: text(600).min(50).required(),

  city: text(120).required(),
  sessionType: Joi.string().valid("in_person", "online", "both").required(),
  postcode: text(20).allow("").when("sessionType", {
    is: "online",
    then: Joi.optional(),
    otherwise: Joi.required().invalid(""),
  }),
  address: text(255).allow(""),
  languages: list(20).min(1).required(),
  website: text(255).allow("").pattern(/^(https?:\/\/)?[\w-]+(\.[\w-]+)+\S*$/i)
    .messages({ "string.pattern.base": "Please enter a valid website address." }),

  regulator: text(255).required(),
  regulatorOther: text(255).allow("").when("regulator", {
    is: OTHER_REGULATOR,
    then: Joi.required().invalid(""),
  }),
  licenceNumber: text(100).required(),
  experience: Joi.string().valid(...EXPERIENCE).required(),
  qualification: text(255).required(),

  areas: list(30).min(1).required(),
  approaches: list(30).default([]),
  collaboration: list(10).default([]),

  consentAccurate: Joi.boolean().valid(true).required(),
  consentPublic: Joi.boolean().valid(true).required(),
  consentTerms: Joi.boolean().valid(true).required(),
}).prefs({ abortEarly: false, stripUnknown: true });

// Multipart forms send everything as text: turn lists and ticks back into values.
function readBody(body) {
  const out = { ...body };
  for (const key of ["languages", "areas", "approaches", "collaboration"]) {
    if (typeof out[key] === "string") {
      try {
        out[key] = JSON.parse(out[key]);
      } catch {
        out[key] = out[key] ? [out[key]] : [];
      }
    }
  }
  for (const key of ["consentAccurate", "consentPublic", "consentTerms"]) {
    out[key] = out[key] === true || out[key] === "true";
  }
  return out;
}

// Same wording as the form shows in the browser.
const MESSAGES = {
  fullName: "Please enter your full name.",
  title: "Please enter your professional title.",
  email: "Please enter a valid email address.",
  country: "Please choose the country you practise in.",
  phoneCode: "Please choose your country code.",
  phone: "Please enter a valid phone number.",
  password: "Use at least 8 characters.",
  bio: "Please write at least 50 characters (600 maximum).",
  city: "Please enter your city or town.",
  sessionType: "Please choose how you see clients.",
  postcode: "Needed so people nearby can find you.",
  address: "Please shorten the address.",
  languages: "Choose at least one language.",
  website: "Please enter a valid website address.",
  regulator: "Please choose your registration body.",
  regulatorOther: "Please tell us the name of the body.",
  licenceNumber: "Please enter your registration or licence number.",
  experience: "Please choose your years of experience.",
  qualification: "Please enter your highest qualification.",
  areas: "Choose at least one area you support.",
};

function fieldErrors(joiError) {
  const errors = {};
  for (const d of joiError.details) {
    const field = String(d.path[0]);
    if (field.startsWith("consent")) {
      errors.consent = "Please tick all three boxes to continue.";
    } else if (!errors[field]) {
      errors[field] = MESSAGES[field] || "Please check this field.";
    }
  }
  return errors;
}

/* ---------------- file storage (DigitalOcean Spaces) ---------------- */

const PHOTO_TYPES = { "image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp" };
const DOC_TYPES = { "application/pdf": ".pdf", "image/jpeg": ".jpg", "image/png": ".png" };

function publicUrl(key) {
  const host = new URL(process.env.DO_SPACES_ENDPOINT || "https://blr1.digitaloceanspaces.com").host;
  return `https://${process.env.DO_SPACES_BUCKET}.${host}/${key}`;
}

async function putFile(s3, file, key, isPublic) {
  await s3.send(
    new PutObjectCommand({
      Bucket: process.env.DO_SPACES_BUCKET,
      Key: key,
      Body: file.buffer,
      ContentType: file.mimetype,
      // Photos are shown on the profile; certificates are only for our reviewers.
      ACL: isPublic ? "public-read" : "private",
    })
  );
}

async function removeFiles(s3, keys) {
  await Promise.all(
    keys.map((Key) =>
      s3
        .send(new DeleteObjectCommand({ Bucket: process.env.DO_SPACES_BUCKET, Key }))
        .catch((err) => console.error("Could not delete uploaded file", Key, err.message))
    )
  );
}

/* ---------------- POST /api/therapists/register ---------------- */

exports.register = async (req, res) => {
  const db = req.app.get("db");
  const s3 = req.app.get("s3");

  const { value: f, error } = registerSchema.validate(readBody(req.body));
  if (error) {
    return res.status(400).json({
      success: false,
      message: "Please check the highlighted fields.",
      errors: fieldErrors(error),
    });
  }

  const photo = req.files && req.files.photo && req.files.photo[0];
  const doc = req.files && req.files.licenceDoc && req.files.licenceDoc[0];
  if (photo && !PHOTO_TYPES[photo.mimetype]) {
    return res.status(400).json({ success: false, message: "Please check the highlighted fields.", errors: { photo: "Please choose a JPG, PNG or WebP image." } });
  }
  if (doc && !DOC_TYPES[doc.mimetype]) {
    return res.status(400).json({ success: false, message: "Please check the highlighted fields.", errors: { licenceDoc: "Please upload a PDF, JPG or PNG." } });
  }

  const uploaded = [];
  let conn;
  try {
    // One account per email, and one profile per licence number in a country.
    const [[existingUser]] = await db.query("SELECT id FROM users WHERE email = ? LIMIT 1", [f.email]);
    if (existingUser) {
      return res.status(409).json({
        success: false,
        message: "An account with this email already exists.",
        errors: { email: "This email is already registered. Please use a different email." },
      });
    }
    const [[existingLicence]] = await db.query(
      `SELECT id FROM therapist_profiles
       WHERE country_code = ? AND UPPER(REPLACE(licence_number, ' ', '')) = ? LIMIT 1`,
      [f.country, f.licenceNumber.replace(/\s+/g, "").toUpperCase()]
    );
    if (existingLicence) {
      return res.status(409).json({
        success: false,
        message: "This registration number has already been used to apply.",
        errors: { licenceNumber: "A therapist with this registration number has already applied." },
      });
    }

    // Where they practise, so they can be shown to people nearby.
    const point = await geocode(f.country, f.postcode || f.city);

    // Files go up before the database rows; removed again if saving fails.
    const id = crypto.randomUUID();
    let photoUrl = null;
    let docKey = null;
    if (photo) {
      const key = `therapists/photos/${id}${PHOTO_TYPES[photo.mimetype]}`;
      await putFile(s3, photo, key, true);
      uploaded.push(key);
      photoUrl = publicUrl(key);
    }
    if (doc) {
      docKey = `therapists/licences/${id}${DOC_TYPES[doc.mimetype] || path.extname(doc.originalname)}`;
      await putFile(s3, doc, docKey, false);
      uploaded.push(docKey);
    }

    const website = f.website && !/^https?:\/\//i.test(f.website) ? `https://${f.website}` : f.website || null;
    const hashed = await bcrypt.hash(f.password, 10);

    conn = await db.getConnection();
    await conn.beginTransaction();
    const [userResult] = await conn.query(
      "INSERT INTO users (name, email, password, role) VALUES (?, ?, ?, 'therapist')",
      [f.fullName, f.email, hashed]
    );
    const [profileResult] = await conn.query(
      `INSERT INTO therapist_profiles
        (user_id, full_name, professional_title, country_code, phone_code, phone, email, photo_url, bio,
         city, address, postcode, session_type, languages, website, latitude, longitude,
         regulator, regulator_other, licence_number, experience, qualification, licence_doc_key,
         support_areas, approaches, collaboration,
         consent_accurate, consent_public, consent_terms, consented_at, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, 1, NOW(), 'pending')`,
      [
        userResult.insertId,
        f.fullName,
        f.title,
        f.country,
        f.phoneCode,
        f.phone,
        f.email,
        photoUrl,
        f.bio,
        f.city,
        f.address || null,
        f.postcode || null,
        f.sessionType,
        JSON.stringify(f.languages),
        website,
        point ? point.latitude : null,
        point ? point.longitude : null,
        f.regulator,
        f.regulator === OTHER_REGULATOR ? f.regulatorOther : null,
        f.licenceNumber,
        f.experience,
        f.qualification,
        docKey,
        JSON.stringify(f.areas),
        JSON.stringify(f.approaches),
        JSON.stringify(f.collaboration),
      ]
    );
    await conn.commit();

    res.status(201).json({
      success: true,
      message: "Thank you! Your application has been received and is waiting for review.",
      id: profileResult.insertId,
      status: "pending",
    });
  } catch (err) {
    if (conn) await conn.rollback().catch(() => {});
    if (uploaded.length) await removeFiles(s3, uploaded);
    if (err.code === "ER_DUP_ENTRY") {
      return res.status(409).json({
        success: false,
        message: "An account with this email already exists.",
        errors: { email: "This email is already registered. Please use a different email." },
      });
    }
    console.error("Therapist registration failed:", err.code || "", err.message);
    res.status(500).json({
      success: false,
      message: "Sorry, we couldn't save your application right now. Please try again in a few minutes.",
    });
  } finally {
    if (conn) conn.release();
  }
};

/* ---------------- GET /api/therapists/search?country=IN&q=560001 ---------------- */

const asList = (v) => {
  if (Array.isArray(v)) return v;
  if (typeof v === "string") {
    try {
      return JSON.parse(v);
    } catch {
      return [];
    }
  }
  return [];
};

function toPublic(row, unit, distanceKm) {
  const c = COUNTRIES[row.phone_code] || COUNTRIES[row.country_code];
  return {
    id: row.id,
    name: row.full_name,
    title: row.professional_title,
    photoUrl: row.photo_url,
    bio: row.bio,
    city: row.city,
    address: row.address,
    postcode: row.postcode,
    country: row.country_code,
    sessionType: row.session_type,
    languages: asList(row.languages),
    supportAreas: asList(row.support_areas),
    approaches: asList(row.approaches),
    website: row.website,
    phone: row.phone ? `${c ? c.dial : ""} ${row.phone}`.trim() : null,
    email: row.email,
    regulator: row.regulator_other || row.regulator,
    licenceNumber: row.licence_number,
    experience: row.experience,
    qualification: row.qualification,
    distance:
      distanceKm == null ? null : Math.round((unit === "mi" ? distanceKm / KM_PER_MILE : distanceKm) * 10) / 10,
  };
}

exports.search = async (req, res) => {
  const db = req.app.get("db");
  const country = String(req.query.country || "").toUpperCase();
  const q = String(req.query.q || "").trim().slice(0, 60);

  if (!COUNTRIES[country]) {
    return res.status(400).json({ success: false, message: "Please choose a country." });
  }
  if (normCode(q).length < 3) {
    return res.status(400).json({ success: false, message: "Please enter at least 3 characters." });
  }
  // Has digits but isn't a complete code: list everyone whose code starts with it.
  const partial = /\d/.test(q) && !FULL_CODE[country].test(normCode(q));

  try {
    const { unit } = COUNTRIES[country];
    // Never select the certificate or other private columns.
    const [rows] = await db.query(
      `SELECT id, full_name, professional_title, photo_url, bio, city, address, postcode, country_code,
              phone_code, phone, email, session_type, languages, support_areas, approaches, website,
              regulator, regulator_other, licence_number, experience, qualification, latitude, longitude
       FROM therapist_profiles
       WHERE status = 'approved' AND country_code = ?
       LIMIT 2000`,
      [country]
    );

    const origin = partial ? null : await geocode(country, q);
    let therapists;

    if (origin) {
      const withDistance = rows.map((r) => ({
        row: r,
        km:
          r.latitude != null && r.longitude != null
            ? kmBetween(origin, { latitude: Number(r.latitude), longitude: Number(r.longitude) })
            : null,
      }));
      const byDistance = (a, b) => (a.km ?? Infinity) - (b.km ?? Infinity);
      // Near you: in-person therapists close by. Also: online therapists anywhere in the country.
      const near = withDistance
        .filter((t) => t.row.session_type !== "online" && t.km != null && t.km <= NEARBY_KM)
        .sort(byDistance);
      const nearIds = new Set(near.map((t) => t.row.id));
      const online = withDistance
        .filter((t) => t.row.session_type !== "in_person" && !nearIds.has(t.row.id))
        .sort(byDistance);
      therapists = [
        ...near.map((t) => ({ ...toPublic(t.row, unit, t.km), match: "nearby" })),
        ...online.map((t) => ({ ...toPublic(t.row, unit, t.km), match: "online" })),
      ].slice(0, MAX_RESULTS);
    } else {
      // A part code (or one we couldn't place on the map): match the start of
      // the postcode, or the town name. Online therapists are listed after them.
      const nq = normCode(q);
      const local = rows
        .filter((r) => r.session_type !== "online" && (normCode(r.postcode).startsWith(nq) || normCode(r.city) === nq))
        .sort((a, b) => normCode(a.postcode).localeCompare(normCode(b.postcode)));
      const localIds = new Set(local.map((r) => r.id));
      const online = rows.filter((r) => r.session_type !== "in_person" && !localIds.has(r.id));
      therapists = [
        ...local.map((r) => ({ ...toPublic(r, unit, null), match: "nearby" })),
        ...online.map((r) => ({ ...toPublic(r, unit, null), match: "online" })),
      ].slice(0, MAX_RESULTS);
    }

    res.json({
      success: true,
      country,
      query: q,
      located: !!origin,
      partial,
      unit,
      count: therapists.length,
      therapists,
      source: "MindWork360 verified therapists",
    });
  } catch (err) {
    console.error("Registered therapist search failed:", err.code || "", err.message);
    res.status(502).json({
      success: false,
      message: "The therapist search is not responding right now. Please try again in a few minutes.",
    });
  }
};
