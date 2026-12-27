import 'dotenv/config';
import express, { type Request, type Response } from 'express';
import { getApp, getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  EGYPT_GOVERNORATES,
  resolveEgyptCity,
  resolveEgyptLocation,
} from './src/data/egyptLocations.ts';
import {
  ensureDatabaseInitialized,
  getTursoClient,
  mapNotificationRow,
  mapPublicListingRow,
  mapSharedMedicationRow,
  type UserProfileRow,
  type UserRole,
} from './src/db/turso.ts';
import { registerPharmacyRoutes } from './src/server/pharmacyRoutes.ts';
import { registerTrustRoutes } from './src/server/trustRoutes.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

interface FirebaseAppletConfig {
  projectId?: string;
}

function loadFirebaseProjectId(): string | null {
  try {
    const configPath = path.resolve(__dirname, 'firebase-applet-config.json');
    if (!fs.existsSync(configPath)) return null;
    const raw = fs.readFileSync(configPath, 'utf8');
    const parsed = JSON.parse(raw) as FirebaseAppletConfig;
    if (
      typeof parsed.projectId === 'string' &&
      parsed.projectId.trim() &&
      parsed.projectId !== 'remixed-project-id'
    ) {
      return parsed.projectId.trim();
    }
    return null;
  } catch {
    return null;
  }
}

const firebaseProjectId = loadFirebaseProjectId();
const adminApp = firebaseProjectId
  ? getApps().length
    ? getApp()
    : initializeApp({ projectId: firebaseProjectId })
  : null;

interface VerifiedUser {
  uid: string;
  name: string;
  email: string;
}

async function verifyBearerToken(req: Request): Promise<VerifiedUser | null> {
  if (!adminApp) return null;
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
  const token = authHeader.slice(7).trim();
  if (!token) return null;
  try {
    const decoded = await getAuth(adminApp).verifyIdToken(token);
    const email = typeof decoded.email === 'string' ? decoded.email : '';
    const name =
      typeof decoded.name === 'string' && decoded.name.trim()
        ? decoded.name.trim()
        : email.split('@')[0] || 'MedShare Member';
    return {
      uid: decoded.uid,
      name,
      email,
    };
  } catch {
    return null;
  }
}

const SORT_CLAUSES: Record<string, string> = {
  closest: 'distance_km ASC, created_at DESC',
  expiry: 'expiry_sort_key ASC, distance_km ASC',
  free: "CASE WHEN mode = 'donate' THEN 0 ELSE 1 END ASC, distance_km ASC",
};

const MAX_WEBP_BYTES = 250 * 1024;

function cleanText(value: unknown, maxLen: number): string {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, maxLen);
}

function parseExpiry(raw: string): { formatted: string; sortKey: number } | null {
  const isoMatch = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!isoMatch) return null;

  const year = Number(isoMatch[1]);
  const month = Number(isoMatch[2]);
  const day = Number(isoMatch[3]);
  if (year < 2024 || year > 2050 || month < 1 || month > 12 || day < 1 || day > 31) {
    return null;
  }

  const dateObj = new Date(Date.UTC(year, month - 1, day));
  if (
    dateObj.getUTCFullYear() !== year ||
    dateObj.getUTCMonth() !== month - 1 ||
    dateObj.getUTCDate() !== day
  ) {
    return null;
  }

  const todayIso = new Date().toISOString().slice(0, 10);
  if (raw < todayIso) {
    return null;
  }

  return {
    formatted: `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`,
    sortKey: year * 10000 + month * 100 + day,
  };
}

function validateWebpDataUrl(
  raw: unknown
): { ok: true; value: string; decodedBytes: number } | { ok: false; error: string } {
  if (raw === undefined || raw === null || raw === '') {
    return { ok: false, error: 'Please attach a photo of the medication package.' };
  }
  if (typeof raw !== 'string') {
    return { ok: false, error: 'Invalid image payload format.' };
  }

  const prefix = 'data:image/webp;base64,';
  if (!raw.startsWith(prefix)) {
    return { ok: false, error: 'Uploaded image must be compressed in WebP format.' };
  }

  const base64Part = raw.slice(prefix.length);
  if (!base64Part || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64Part)) {
    return { ok: false, error: 'Invalid base64 WebP image data.' };
  }

  const decoded = Buffer.from(base64Part, 'base64');
  if (decoded.length < 12 || decoded.length > MAX_WEBP_BYTES) {
    return {
      ok: false,
      error: 'Compressed WebP image must be 250 KB or smaller.',
    };
  }

  const riff = decoded.subarray(0, 4).toString('ascii');
  const webp = decoded.subarray(8, 12).toString('ascii');
  if (riff !== 'RIFF' || webp !== 'WEBP') {
    return { ok: false, error: 'File content is not a valid WebP image.' };
  }

  return { ok: true, value: `${prefix}${base64Part}`, decodedBytes: decoded.length };
}

function normalizePhoneNumber(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  let cleaned = raw.trim().replace(/[\s\-().]/g, '');
  if (!cleaned) return null;

  if (cleaned.startsWith('00')) {
    cleaned = `+${cleaned.slice(2)}`;
  }

  // Support standard Egyptian local mobile format: 010/011/012/015 + 8 digits
  if (/^01[0125]\d{8}$/.test(cleaned)) {
    cleaned = `+20${cleaned.slice(1)}`;
  } else if (/^201[0125]\d{8}$/.test(cleaned)) {
    cleaned = `+${cleaned}`;
  }

  if (!/^\+[1-9]\d{7,14}$/.test(cleaned)) {
    return null;
  }

  return cleaned;
}

const VALID_USER_ROLES = new Set<UserRole>(['pharmacy', 'patient', 'donor']);

function parseUserRole(raw: unknown): UserRole | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase() as UserRole;
  return VALID_USER_ROLES.has(trimmed) ? trimmed : null;
}

async function ensureUserRecord(user: VerifiedUser): Promise<UserProfileRow> {
  const db = getTursoClient();
  const existing = await db.execute({
    sql: `SELECT uid, email, name, phone_number, role, governorate_id, city_id, address, profile_completed
          FROM users
          WHERE uid = ?
          LIMIT 1`,
    args: [user.uid],
  });

  const now = new Date().toISOString();
  if (existing.rows.length === 0) {
    await db.execute({
      sql: `INSERT INTO users (uid, email, name, phone_number, role, governorate_id, city_id, address, profile_completed, created_at, updated_at)
            VALUES (?, ?, ?, NULL, NULL, NULL, NULL, '', 0, ?, ?)`,
      args: [user.uid, user.email, user.name, now, now],
    });
    return {
      uid: user.uid,
      email: user.email,
      name: user.name,
      phoneNumber: null,
      role: null,
      governorateId: null,
      cityId: null,
      address: '',
      profileCompleted: false,
    };
  }

  const row = existing.rows[0] as unknown as Record<string, unknown>;
  const existingEmail = String(row.email ?? '');
  const existingName = String(row.name ?? '');
  const profileCompletedFlag = Number(row.profile_completed ?? 0) === 1;
  const nextEmail = user.email || existingEmail;
  const nextName = profileCompletedFlag && existingName.trim()
    ? existingName
    : existingName.trim() || user.name;

  if (existingEmail !== nextEmail || existingName !== nextName) {
    await db.execute({
      sql: 'UPDATE users SET email = ?, name = ?, updated_at = ? WHERE uid = ?',
      args: [nextEmail, nextName, now, user.uid],
    });
  }

  const phoneNumber =
    typeof row.phone_number === 'string' && row.phone_number.trim()
      ? row.phone_number.trim()
      : null;
  const role = parseUserRole(row.role);
  const governorateId =
    typeof row.governorate_id === 'string' && row.governorate_id.trim()
      ? row.governorate_id.trim()
      : null;
  const cityId =
    typeof row.city_id === 'string' && row.city_id.trim()
      ? row.city_id.trim()
      : null;
  const address = typeof row.address === 'string' ? row.address.trim() : '';

  const isComplete = Boolean(
    profileCompletedFlag &&
      nextName.trim() &&
      phoneNumber &&
      role &&
      governorateId &&
      cityId &&
      address
  );

  return {
    uid: user.uid,
    email: nextEmail,
    name: nextName,
    phoneNumber,
    role,
    governorateId,
    cityId,
    address,
    profileCompleted: isComplete,
  };
}

async function requireCompletedProfileUser(
  req: Request,
  res: Response,
  unauthMessage: string
): Promise<{ user: VerifiedUser; profile: UserProfileRow } | null> {
  const user = await verifyBearerToken(req);
  if (!user) {
    res.status(401).json({ error: unauthMessage });
    return null;
  }

  await ensureDatabaseInitialized();
  const profile = await ensureUserRecord(user);
  if (
    !profile.profileCompleted ||
    !profile.name.trim() ||
    !profile.phoneNumber ||
    !profile.role ||
    !profile.governorateId ||
    !profile.cityId ||
    !profile.address.trim()
  ) {
    res.status(403).json({
      error: 'Please complete your account type, phone number, and address to continue.',
      code: 'PROFILE_REQUIRED',
    });
    return null;
  }

  return { user, profile };
}

async function startServer() {
  await ensureDatabaseInitialized();

  const app = express();
  app.use(express.json({ limit: '512kb' }));

  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({ ok: true });
  });

  app.get('/api/auth/profile', async (req: Request, res: Response) => {
    try {
      const user = await verifyBearerToken(req);
      if (!user) {
        res.status(401).json({ error: 'Please sign in with Google first.' });
        return;
      }
      await ensureDatabaseInitialized();
      const profile = await ensureUserRecord(user);
      res.json({ profile });
    } catch {
      res.status(500).json({ error: 'Unable to load account profile.' });
    }
  });

  app.post('/api/auth/profile', async (req: Request, res: Response) => {
    try {
      const user = await verifyBearerToken(req);
      if (!user) {
        res.status(401).json({ error: 'Please sign in with Google first.' });
        return;
      }

      const body = req.body as Record<string, unknown> | undefined;
      if (!body || typeof body !== 'object') {
        res.status(400).json({ error: 'Invalid profile payload.' });
        return;
      }

      const name = cleanText(body.name, 100);
      if (name.length < 2) {
        res.status(400).json({ error: 'Please enter your full name (at least 2 characters).' });
        return;
      }

      const phoneE164 = normalizePhoneNumber(body.phoneNumber);
      if (!phoneE164) {
        res.status(400).json({
          error:
            'Please enter a valid mobile number (e.g. 010XXXXXXXX in Egypt or international +20...).',
        });
        return;
      }

      const role = parseUserRole(body.role);
      if (!role) {
        res.status(400).json({
          error: 'Please choose your account type: pharmacy, patient, or donor.',
        });
        return;
      }

      const governorateId = cleanText(body.governorateId, 60);
      const cityId = cleanText(body.cityId, 60);
      const resolvedLocation = resolveEgyptCity(governorateId, cityId);
      if (!resolvedLocation) {
        res.status(400).json({
          error: 'Please select a valid governorate and city from the list.',
        });
        return;
      }

      const address = cleanText(body.address, 240);
      if (address.length < 5) {
        res.status(400).json({
          error: 'Please enter your detailed street address (at least 5 characters).',
        });
        return;
      }

      await ensureDatabaseInitialized();
      const existingProfile = await ensureUserRecord(user);
      if (existingProfile.profileCompleted && existingProfile.role && existingProfile.role !== role) {
        res.status(403).json({
          error: 'Account type cannot be changed once your profile is set up.',
        });
        return;
      }

      const emailToSave = user.email || existingProfile.email;
      const nowIso = new Date().toISOString();
      const db = getTursoClient();

      await db.execute({
        sql: `UPDATE users
              SET email = ?, name = ?, phone_number = ?, role = ?, governorate_id = ?, city_id = ?, address = ?, profile_completed = 1, updated_at = ?
              WHERE uid = ?`,
        args: [
          emailToSave,
          name,
          phoneE164,
          role,
          resolvedLocation.governorate.id,
          resolvedLocation.city.id,
          address,
          nowIso,
          user.uid,
        ],
      });

      const profile: UserProfileRow = {
        uid: user.uid,
        email: emailToSave,
        name,
        phoneNumber: phoneE164,
        role,
        governorateId: resolvedLocation.governorate.id,
        cityId: resolvedLocation.city.id,
        address,
        profileCompleted: true,
      };

      res.json({ ok: true, profile });
    } catch {
      res.status(500).json({ error: 'Unable to save your profile right now.' });
    }
  });

  app.get('/api/listings', async (req: Request, res: Response) => {
    try {
      await ensureDatabaseInitialized();
      const db = getTursoClient();
      const caller = await verifyBearerToken(req);

      const q = cleanText(req.query.q, 80).toLowerCase();
      const location = cleanText(req.query.location, 80).toLowerCase();
      const governorateId = cleanText(req.query.governorateId, 60);
      const cityId = cleanText(req.query.cityId, 60);
      const mode = cleanText(req.query.mode, 16);
      const sortKey = cleanText(req.query.sort, 16);

      const conditions: string[] = ['delivered = 0'];
      const args: Array<string | number> = [];

      if (mode === 'donate' || mode === 'sell') {
        conditions.push('mode = ?');
        args.push(mode);
      }

      if (governorateId && governorateId !== 'all') {
        conditions.push('governorate_id = ?');
        args.push(governorateId);
      }

      if (cityId && cityId !== 'all') {
        conditions.push('city_id = ?');
        args.push(cityId);
      }

      if (q) {
        const pattern = `%${q}%`;
        conditions.push(
          '(LOWER(name) LIKE ? OR LOWER(strength_form) LIKE ? OR LOWER(category) LIKE ?)'
        );
        args.push(pattern, pattern, pattern);
      }

      if (location) {
        const matchingGovIds: string[] = [];
        const matchingCityIds: string[] = [];
        for (const gov of EGYPT_GOVERNORATES) {
          if (
            gov.nameEn.toLowerCase().includes(location) ||
            gov.nameAr.toLowerCase().includes(location)
          ) {
            matchingGovIds.push(gov.id);
          }
          for (const city of gov.cities) {
            if (
              city.nameEn.toLowerCase().includes(location) ||
              city.nameAr.toLowerCase().includes(location)
            ) {
              matchingCityIds.push(city.id);
            }
          }
        }

        const locClauses = ['LOWER(area) LIKE ?', 'LOWER(postal_code) LIKE ?'];
        args.push(`%${location}%`, `%${location}%`);

        if (matchingGovIds.length > 0) {
          locClauses.push(
            `governorate_id IN (${matchingGovIds.map(() => '?').join(', ')})`
          );
          args.push(...matchingGovIds);
        }
        if (matchingCityIds.length > 0) {
          locClauses.push(
            `city_id IN (${matchingCityIds.map(() => '?').join(', ')})`
          );
          args.push(...matchingCityIds);
        }

        conditions.push(`(${locClauses.join(' OR ')})`);
      }

      const whereClause = `WHERE ${conditions.join(' AND ')}`;
      const orderByClause = SORT_CLAUSES[sortKey] ?? SORT_CLAUSES.closest;

      const result = await db.execute({
        sql: `SELECT id, name, strength_form, quantity, expiry, expiry_sort_key, mode, nominal_price, price_text, area, governorate_id, city_id, postal_code, distance_km, category, seal_note, image_webp, owner_uid, reserved_by_uid, delivered,
                     (SELECT AVG(r.stars) FROM ratings r WHERE r.target_type = 'donor' AND r.target_id = listings.owner_uid) AS owner_rating_avg,
                     (SELECT COUNT(*) FROM ratings r WHERE r.target_type = 'donor' AND r.target_id = listings.owner_uid) AS owner_rating_count,
                     created_at
              FROM listings
              ${whereClause}
              ORDER BY ${orderByClause}
              LIMIT 100`,
        args,
      });

      const listings = result.rows.map((row) =>
        mapPublicListingRow(
          row as unknown as Record<string, unknown>,
          caller?.uid ?? null
        )
      );
      res.json({ listings });
    } catch {
      res.status(500).json({ error: 'Unable to load medicine listings right now.' });
    }
  });

  app.post('/api/listings', async (req: Request, res: Response) => {
    try {
      const authResult = await requireCompletedProfileUser(
        req,
        res,
        'Please sign in with Google to share medication.'
      );
      if (!authResult) return;
      const { user, profile } = authResult;
      if (profile.role !== 'donor') {
        res.status(403).json({ error: 'Only donor accounts can share medications.' });
        return;
      }

      const body = req.body as Record<string, unknown> | undefined;
      if (!body || typeof body !== 'object') {
        res.status(400).json({ error: 'Invalid request payload.' });
        return;
      }

      const name = cleanText(body.name, 120);
      const strengthForm = cleanText(body.strengthForm, 100);
      const quantity = cleanText(body.quantity, 80);
      const rawExpiry = cleanText(body.expiryDate, 20);
      const governorateId = cleanText(body.governorateId, 60);
      const cityId = cleanText(body.cityId, 60);
      const postalCode = cleanText(body.postalCode, 16);
      const mode = body.mode === 'sell' ? 'sell' : body.mode === 'donate' ? 'donate' : null;

      if (!name) {
        res.status(400).json({ error: 'Please enter the medicine name as shown on the label.' });
        return;
      }
      if (!strengthForm) {
        res.status(400).json({ error: 'Please enter the strength and form.' });
        return;
      }
      if (!quantity) {
        res.status(400).json({ error: 'Please enter the quantity.' });
        return;
      }
      const parsedExpiry = parseExpiry(rawExpiry);
      if (!parsedExpiry) {
        res.status(400).json({ error: 'Please select a valid future expiration date.' });
        return;
      }
      const resolvedLocation = resolveEgyptLocation(governorateId, cityId, postalCode);
      if (!resolvedLocation) {
        res.status(400).json({
          error: 'Please select a valid Egyptian governorate, city, and postal code.',
        });
        return;
      }
      if (!mode) {
        res.status(400).json({ error: 'Invalid sharing method.' });
        return;
      }

      const webpCheck = validateWebpDataUrl(body.imageWebp);
      if (!webpCheck.ok) {
        res.status(400).json({ error: webpCheck.error });
        return;
      }

      let nominalPrice: number | null = null;
      let priceText = 'Free donation';

      if (mode === 'sell') {
        const rawPrice = cleanText(
          typeof body.nominalPrice === 'number'
            ? String(body.nominalPrice)
            : body.nominalPrice,
          16
        );
        if (rawPrice) {
          const num = Number(rawPrice);
          if (!Number.isFinite(num) || num <= 0 || num > 500) {
            res
              .status(400)
              .json({ error: 'Please enter a nominal amount between $0.50 and $500.' });
            return;
          }
          nominalPrice = Math.round(num * 100) / 100;
          priceText = `$${nominalPrice.toFixed(2)} nominal`;
        } else {
          priceText = 'Nominal price';
        }
      }

      const id = randomUUID();
      const createdAt = new Date().toISOString();
      const category = 'Surplus medicine';
      const sealNote = 'Unopened original packaging confirmed by sharer';
      const distanceKm = 0.8;

      const db = getTursoClient();
      await db.execute({
        sql: `INSERT INTO listings (
          id, name, strength_form, quantity, expiry, expiry_sort_key,
          mode, nominal_price, price_text, area, governorate_id, city_id, postal_code,
          distance_km, category, seal_note, image_webp, owner_uid, owner_name, owner_email,
          delivered, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
        args: [
          id,
          name,
          strengthForm,
          quantity,
          parsedExpiry.formatted,
          parsedExpiry.sortKey,
          mode,
          nominalPrice,
          priceText,
          resolvedLocation.formattedAreaEn,
          resolvedLocation.governorate.id,
          resolvedLocation.city.id,
          resolvedLocation.postalCode,
          distanceKm,
          category,
          sealNote,
          webpCheck.value,
          user.uid,
          profile.name,
          profile.email,
          createdAt,
        ],
      });

      res.status(201).json({
        listing: {
          id,
          name,
          strengthForm,
          quantity,
          expiry: parsedExpiry.formatted,
          expirySortKey: parsedExpiry.sortKey,
          mode,
          nominalPrice,
          priceText,
          area: resolvedLocation.formattedAreaEn,
          governorateId: resolvedLocation.governorate.id,
          cityId: resolvedLocation.city.id,
          postalCode: resolvedLocation.postalCode,
          distanceKm,
          category,
          sealNote,
          imageWebp: webpCheck.value,
          isReserved: false,
          delivered: false,
          isOwner: true,
          isReservedByMe: false,
          createdAt,
        },
      });
    } catch {
      res.status(500).json({ error: 'Unable to save medicine listing right now.' });
    }
  });

  app.get('/api/shared-medications', async (req: Request, res: Response) => {
    try {
      const authResult = await requireCompletedProfileUser(
        req,
        res,
        'Please sign in with Google to view your shared medications.'
      );
      if (!authResult) return;
      const { user } = authResult;

      const db = getTursoClient();

      const result = await db.execute({
        sql: `SELECT id, name, strength_form, quantity, expiry, expiry_sort_key, mode, nominal_price, price_text, area, governorate_id, city_id, postal_code, image_webp, reserved_by_name, reserved_at, delivered, delivered_at, created_at
              FROM listings
              WHERE owner_uid = ?
              ORDER BY created_at DESC
              LIMIT 100`,
        args: [user.uid],
      });

      const items = result.rows.map((row) =>
        mapSharedMedicationRow(row as unknown as Record<string, unknown>)
      );
      res.json({ items });
    } catch {
      res.status(500).json({ error: 'Unable to load shared medications right now.' });
    }
  });

  // Owner: edit an undelivered shared medication listing
  app.patch('/api/listings/:id', async (req: Request, res: Response) => {
    try {
      const authResult = await requireCompletedProfileUser(
        req,
        res,
        'Please sign in with Google to edit your listing.'
      );
      if (!authResult) return;
      const { user, profile } = authResult;
      if (profile.role !== 'donor') {
        res.status(403).json({ error: 'Only donor accounts can edit shared medications.' });
        return;
      }

      const listingId = cleanText(req.params.id, 64);
      const body = req.body as Record<string, unknown> | undefined;
      if (!listingId || !body || typeof body !== 'object') {
        res.status(400).json({ error: 'Invalid update request.' });
        return;
      }

      const db = getTursoClient();
      const existingRes = await db.execute({
        sql: 'SELECT * FROM listings WHERE id = ? LIMIT 1',
        args: [listingId],
      });
      if (existingRes.rows.length === 0) {
        res.status(404).json({ error: 'Shared medication not found.' });
        return;
      }

      const existing = existingRes.rows[0] as unknown as Record<string, unknown>;
      if (String(existing.owner_uid ?? '') !== user.uid) {
        res.status(403).json({ error: 'You do not have permission to edit this medication.' });
        return;
      }
      if (Number(existing.delivered ?? 0) === 1) {
        res.status(409).json({ error: 'Delivered medications cannot be edited.' });
        return;
      }

      const name = body.name !== undefined ? cleanText(body.name, 120) : String(existing.name ?? '');
      const strengthForm =
        body.strengthForm !== undefined
          ? cleanText(body.strengthForm, 100)
          : String(existing.strength_form ?? '');
      const quantity =
        body.quantity !== undefined ? cleanText(body.quantity, 80) : String(existing.quantity ?? '');
      const mode: 'donate' | 'sell' =
        body.mode === 'sell'
          ? 'sell'
          : body.mode === 'donate'
            ? 'donate'
            : existing.mode === 'sell'
              ? 'sell'
              : 'donate';

      if (!name || !strengthForm || !quantity) {
        res.status(400).json({ error: 'Name, strength/form, and quantity are required.' });
        return;
      }

      let expiryFormatted = String(existing.expiry ?? '');
      let expirySortKey = Number(existing.expiry_sort_key ?? 0);
      if (body.expiryDate !== undefined && String(body.expiryDate).trim()) {
        const parsed = parseExpiry(cleanText(body.expiryDate, 20));
        if (!parsed) {
          res.status(400).json({ error: 'Please select a valid future expiration date.' });
          return;
        }
        expiryFormatted = parsed.formatted;
        expirySortKey = parsed.sortKey;
      }

      let area = String(existing.area ?? '');
      let governorateId = typeof existing.governorate_id === 'string' ? existing.governorate_id : '';
      let cityId = typeof existing.city_id === 'string' ? existing.city_id : '';
      let postalCode = typeof existing.postal_code === 'string' ? existing.postal_code : '';

      if (body.governorateId || body.cityId || body.postalCode) {
        const resolved = resolveEgyptLocation(
          cleanText(body.governorateId, 60),
          cleanText(body.cityId, 60),
          cleanText(body.postalCode, 16)
        );
        if (!resolved) {
          res.status(400).json({
            error: 'Please select a valid Egyptian governorate, city, and postal code.',
          });
          return;
        }
        area = resolved.formattedAreaEn;
        governorateId = resolved.governorate.id;
        cityId = resolved.city.id;
        postalCode = resolved.postalCode;
      }

      let nominalPrice: number | null = null;
      let priceText = 'Free donation';
      if (mode === 'sell') {
        const rawPrice = cleanText(
          typeof body.nominalPrice === 'number'
            ? String(body.nominalPrice)
            : body.nominalPrice,
          16
        );
        if (rawPrice) {
          const num = Number(rawPrice);
          if (!Number.isFinite(num) || num <= 0 || num > 500) {
            res.status(400).json({ error: 'Please enter a nominal amount between $0.50 and $500.' });
            return;
          }
          nominalPrice = Math.round(num * 100) / 100;
          priceText = `$${nominalPrice.toFixed(2)} nominal`;
        } else {
          priceText = 'Nominal price';
        }
      }

      await db.execute({
        sql: `UPDATE listings
              SET name = ?, strength_form = ?, quantity = ?, expiry = ?, expiry_sort_key = ?,
                  mode = ?, nominal_price = ?, price_text = ?, area = ?, governorate_id = ?, city_id = ?, postal_code = ?
              WHERE id = ? AND owner_uid = ? AND delivered = 0`,
        args: [
          name,
          strengthForm,
          quantity,
          expiryFormatted,
          expirySortKey,
          mode,
          nominalPrice,
          priceText,
          area,
          governorateId,
          cityId,
          postalCode,
          listingId,
          user.uid,
        ],
      });

      const refreshed = await db.execute({
        sql: `SELECT id, name, strength_form, quantity, expiry, expiry_sort_key, mode, nominal_price, price_text, area, governorate_id, city_id, postal_code, image_webp, reserved_by_name, reserved_at, delivered, delivered_at, created_at
              FROM listings WHERE id = ? LIMIT 1`,
        args: [listingId],
      });

      res.json({
        ok: true,
        item: mapSharedMedicationRow(refreshed.rows[0] as unknown as Record<string, unknown>),
      });
    } catch {
      res.status(500).json({ error: 'Unable to update medication right now.' });
    }
  });

  // Owner: delete an undelivered shared medication listing
  app.delete('/api/listings/:id', async (req: Request, res: Response) => {
    try {
      const authResult = await requireCompletedProfileUser(
        req,
        res,
        'Please sign in with Google to delete your listing.'
      );
      if (!authResult) return;
      const { user, profile } = authResult;
      if (profile.role !== 'donor') {
        res.status(403).json({ error: 'Only donor accounts can delete shared medications.' });
        return;
      }

      const listingId = cleanText(req.params.id, 64);
      if (!listingId) {
        res.status(400).json({ error: 'Invalid medication ID.' });
        return;
      }

      const db = getTursoClient();
      const existingRes = await db.execute({
        sql: 'SELECT id, owner_uid, delivered FROM listings WHERE id = ? LIMIT 1',
        args: [listingId],
      });
      if (existingRes.rows.length === 0) {
        res.status(404).json({ error: 'Shared medication not found.' });
        return;
      }

      const row = existingRes.rows[0] as unknown as Record<string, unknown>;
      if (String(row.owner_uid ?? '') !== user.uid) {
        res.status(403).json({ error: 'You do not have permission to delete this medication.' });
        return;
      }
      if (Number(row.delivered ?? 0) === 1) {
        res.status(409).json({ error: 'Delivered medications cannot be deleted so delivery history stays intact.' });
        return;
      }

      await db.execute({ sql: 'DELETE FROM inquiries WHERE listing_id = ?', args: [listingId] });
      await db.execute({
        sql: 'DELETE FROM listings WHERE id = ? AND owner_uid = ? AND delivered = 0',
        args: [listingId, user.uid],
      });
      res.json({ ok: true });
    } catch {
      res.status(500).json({ error: 'Unable to delete medication right now.' });
    }
  });

  app.patch('/api/listings/:id/deliver', async (req: Request, res: Response) => {
    try {
      const authResult = await requireCompletedProfileUser(
        req,
        res,
        'Please sign in with Google.'
      );
      if (!authResult) return;
      const { user, profile } = authResult;
      if (profile.role !== 'donor') {
        res.status(403).json({ error: 'Only donor accounts can mark shared medications as delivered.' });
        return;
      }

      const listingId = cleanText(req.params.id, 64);
      if (!listingId) {
        res.status(400).json({ error: 'Invalid medication ID.' });
        return;
      }

      const db = getTursoClient();

      const existingRes = await db.execute({
        sql: `SELECT id, name, strength_form, quantity, owner_uid, owner_name, reserved_by_uid, reserved_by_email, delivered
              FROM listings
              WHERE id = ?
              LIMIT 1`,
        args: [listingId],
      });

      if (existingRes.rows.length === 0) {
        res.status(404).json({ error: 'Shared medication not found.' });
        return;
      }

      const row = existingRes.rows[0] as unknown as Record<string, unknown>;
      if (String(row.owner_uid ?? '') !== user.uid) {
        res.status(403).json({ error: 'You do not have permission to update this medication.' });
        return;
      }

      if (Number(row.delivered ?? 0) === 1) {
        res.status(409).json({ error: 'This medication has already been marked as delivered.' });
        return;
      }

      const deliveredAt = new Date().toISOString();
      const updateRes = await db.execute({
        sql: `UPDATE listings
              SET delivered = 1, delivered_at = ?
              WHERE id = ? AND owner_uid = ? AND delivered = 0`,
        args: [deliveredAt, listingId, user.uid],
      });

      if (updateRes.rowsAffected === 0) {
        res.status(409).json({ error: 'This medication has already been marked as delivered.' });
        return;
      }

      const recipientUid =
        typeof row.reserved_by_uid === 'string' && row.reserved_by_uid
          ? row.reserved_by_uid
          : null;
      const recipientEmail =
        typeof row.reserved_by_email === 'string' ? row.reserved_by_email : '';

      let notificationCreated = false;
      if (recipientUid) {
        await db.execute({
          sql: `INSERT INTO notifications (
            id, type, listing_id, listing_name, strength_form, quantity, sharer_name,
            recipient_uid, recipient_email, title, message, order_id, order_number,
            order_status, is_read, condition_good, notes, created_at, responded_at
          ) VALUES (?, 'delivery_feedback', ?, ?, ?, ?, ?, ?, ?, '', '', NULL, NULL, NULL, 0, NULL, NULL, ?, NULL)`,
          args: [
            randomUUID(),
            listingId,
            String(row.name ?? ''),
            String(row.strength_form ?? ''),
            String(row.quantity ?? ''),
            String(row.owner_name ?? profile.name),
            recipientUid,
            recipientEmail,
            deliveredAt,
          ],
        });
        notificationCreated = true;
      }

      res.json({
        ok: true,
        delivered: true,
        deliveredAt,
        notificationCreated,
      });
    } catch {
      res.status(500).json({ error: 'Unable to mark medication as delivered.' });
    }
  });

  app.post('/api/listings/:id/inquiries', async (req: Request, res: Response) => {
    try {
      const authResult = await requireCompletedProfileUser(
        req,
        res,
        'Please sign in with Google to reserve a medication.'
      );
      if (!authResult) return;
      const { user, profile } = authResult;
      if (profile.role !== 'patient') {
        res.status(403).json({ error: 'Only patient accounts can reserve shared medications.' });
        return;
      }

      const listingId = cleanText(req.params.id, 64);
      const body = req.body as Record<string, unknown> | undefined;

      if (!listingId || !body || typeof body !== 'object') {
        res.status(400).json({ error: 'Invalid reservation request.' });
        return;
      }

      if (body.safetyConfirmed !== true) {
        res.status(400).json({
          error:
            'Please confirm that you will inspect packaging and consult a pharmacist before use.',
        });
        return;
      }

      const note = cleanText(body.note, 300);
      const db = getTursoClient();

      const existing = await db.execute({
        sql: 'SELECT id, reserved_by_uid, delivered FROM listings WHERE id = ? LIMIT 1',
        args: [listingId],
      });

      if (existing.rows.length === 0) {
        res.status(404).json({ error: 'Listing not found.' });
        return;
      }

      const row = existing.rows[0] as unknown as Record<string, unknown>;
      if (Number(row.delivered ?? 0) === 1) {
        res.status(409).json({ error: 'This medication has already been delivered.' });
        return;
      }
      if (row.reserved_by_uid) {
        res.status(409).json({ error: 'This medication has already been reserved.' });
        return;
      }

      const now = new Date().toISOString();
      const reserveRes = await db.execute({
        sql: `UPDATE listings
              SET reserved_by_uid = ?, reserved_by_name = ?, reserved_by_email = ?, reserved_at = ?
              WHERE id = ? AND reserved_by_uid IS NULL AND delivered = 0`,
        args: [user.uid, profile.name, profile.email, now, listingId],
      });

      if (reserveRes.rowsAffected === 0) {
        res.status(409).json({ error: 'This medication has already been reserved.' });
        return;
      }

      const inquiryId = randomUUID();
      await db.execute({
        sql: 'INSERT INTO inquiries (id, listing_id, recipient_uid, note, safety_confirmed, created_at) VALUES (?, ?, ?, ?, 1, ?)',
        args: [inquiryId, listingId, user.uid, note, now],
      });

      res.status(201).json({ ok: true, inquiryId });
    } catch {
      res.status(500).json({ error: 'Unable to submit reservation right now.' });
    }
  });

  app.get('/api/notifications', async (req: Request, res: Response) => {
    try {
      const authResult = await requireCompletedProfileUser(
        req,
        res,
        'Please sign in with Google to view notifications.'
      );
      if (!authResult) return;
      const { user } = authResult;

      const db = getTursoClient();

      const result = await db.execute({
        sql: `SELECT n.id, n.type, n.listing_id, n.listing_name, n.strength_form, n.quantity, n.sharer_name,
                     n.title, n.message, n.order_id, n.order_number, n.order_status, n.is_read,
                     n.condition_good, n.notes, n.created_at, n.responded_at,
                     (SELECT r.stars FROM ratings r WHERE r.rater_uid = ? AND r.context_type = 'listing' AND r.context_id = n.listing_id LIMIT 1) AS user_rating_stars
              FROM notifications n
              WHERE n.recipient_uid = ?
              ORDER BY n.created_at DESC
              LIMIT 60`,
        args: [user.uid, user.uid],
      });

      const notifications = result.rows.map((row) =>
        mapNotificationRow(row as unknown as Record<string, unknown>)
      );
      res.json({ notifications });
    } catch {
      res.status(500).json({ error: 'Unable to load notifications right now.' });
    }
  });

  app.patch('/api/notifications/:id/read', async (req: Request, res: Response) => {
    try {
      const authResult = await requireCompletedProfileUser(
        req,
        res,
        'Please sign in with Google.'
      );
      if (!authResult) return;
      const notificationId = cleanText(req.params.id, 64);
      if (!notificationId) {
        res.status(400).json({ error: 'Invalid notification ID.' });
        return;
      }
      const db = getTursoClient();
      await db.execute({
        sql: 'UPDATE notifications SET is_read = 1 WHERE id = ? AND recipient_uid = ?',
        args: [notificationId, authResult.user.uid],
      });
      res.json({ ok: true });
    } catch {
      res.status(500).json({ error: 'Unable to update notification.' });
    }
  });

  app.post('/api/notifications/mark-all-read', async (req: Request, res: Response) => {
    try {
      const authResult = await requireCompletedProfileUser(
        req,
        res,
        'Please sign in with Google.'
      );
      if (!authResult) return;
      const db = getTursoClient();
      await db.execute({
        sql: "UPDATE notifications SET is_read = 1 WHERE recipient_uid = ? AND type != 'delivery_feedback'",
        args: [authResult.user.uid],
      });
      res.json({ ok: true });
    } catch {
      res.status(500).json({ error: 'Unable to mark notifications as read.' });
    }
  });

  app.post('/api/notifications/:id/respond', async (req: Request, res: Response) => {
    try {
      const authResult = await requireCompletedProfileUser(
        req,
        res,
        'Please sign in with Google.'
      );
      if (!authResult) return;
      const { user, profile } = authResult;

      const notificationId = cleanText(req.params.id, 64);
      const body = req.body as Record<string, unknown> | undefined;

      if (!notificationId || !body || typeof body !== 'object') {
        res.status(400).json({ error: 'Invalid feedback payload.' });
        return;
      }

      if (typeof body.conditionGood !== 'boolean') {
        res.status(400).json({ error: 'Please select Yes or No for medication condition.' });
        return;
      }

      const notes = cleanText(body.notes, 500);
      await ensureDatabaseInitialized();
      const db = getTursoClient();

      const existingRes = await db.execute({
        sql: `SELECT n.id, n.listing_id, n.listing_name, n.recipient_uid, n.responded_at, l.owner_uid AS listing_owner_uid
              FROM notifications n
              LEFT JOIN listings l ON l.id = n.listing_id
              WHERE n.id = ?
              LIMIT 1`,
        args: [notificationId],
      });

      if (existingRes.rows.length === 0) {
        res.status(404).json({ error: 'Notification not found.' });
        return;
      }

      const row = existingRes.rows[0] as unknown as Record<string, unknown>;
      if (String(row.recipient_uid ?? '') !== user.uid) {
        res.status(403).json({ error: 'You do not have permission to respond to this notification.' });
        return;
      }

      if (row.responded_at) {
        res.status(409).json({ error: 'Feedback has already been submitted for this delivery.' });
        return;
      }

      const respondedAt = new Date().toISOString();
      await db.execute({
        sql: `UPDATE notifications
              SET condition_good = ?, notes = ?, is_read = 1, responded_at = ?
              WHERE id = ? AND recipient_uid = ? AND responded_at IS NULL`,
        args: [body.conditionGood ? 1 : 0, notes, respondedAt, notificationId, user.uid],
      });

      // Automatically escalate negative delivery condition responses into tracked complaints
      let complaintCreated = false;
      if (!body.conditionGood && typeof row.listing_id === 'string' && row.listing_id) {
        await db.execute({
          sql: `INSERT INTO complaints (
                  id, source_type, target_type, target_id, target_name, order_number,
                  owner_uid, reporter_uid, reporter_name, reason, details,
                  status, resolution_note, created_at, updated_at
                ) VALUES (?, 'delivery_feedback', 'listing', ?, ?, NULL, ?, ?, ?, 'damaged_packaging', ?, 'open', '', ?, ?)`,
          args: [
            randomUUID(),
            row.listing_id,
            String(row.listing_name ?? ''),
            typeof row.listing_owner_uid === 'string' ? row.listing_owner_uid : null,
            user.uid,
            profile.name,
            notes || 'Recipient reported medication was not received in good condition.',
            respondedAt,
            respondedAt,
          ],
        });
        complaintCreated = true;
      }

      res.json({
        ok: true,
        conditionGood: body.conditionGood,
        notes,
        respondedAt,
        complaintCreated,
      });
    } catch {
      res.status(500).json({ error: 'Unable to save condition feedback right now.' });
    }
  });

  registerPharmacyRoutes(app, {
    requireCompletedProfileUser,
    cleanText,
    parseExpiry,
    validateWebpDataUrl,
    normalizePhoneNumber,
  });

  registerTrustRoutes(app, {
    requireCompletedProfileUser,
    cleanText,
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req: Request, res: Response) => {
      const indexFile = path.join(distDir, 'index.html');
      if (fs.existsSync(indexFile)) {
        res.sendFile(indexFile);
      } else {
        res.status(404).send('Not found');
      }
    });
  }

  const port = Number(process.env.PORT) || 3000;
  app.listen(port, '0.0.0.0', () => {
    console.log(`MedShare server listening on http://0.0.0.0:${port}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start MedShare server:', err);
  process.exit(1);
});
