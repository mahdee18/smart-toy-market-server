const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");
const { MongoClient, ServerApiVersion, ObjectId } = require("mongodb");
const { z } = require("zod");
require("dotenv").config();

const app = express();
const port = process.env.PORT || 4000;

// ---------- Config ----------
const DB_NAME = process.env.DB_NAME || "educational-toys";
const COLLECTION_NAME = process.env.COLLECTION_NAME || "toys-item";
const REQUIRE_AUTH = process.env.REQUIRE_AUTH === "true";

const MONGODB_URI =
  process.env.MONGODB_URI ||
  `mongodb+srv://${process.env.DB_USER}:${process.env.DB_PASS}@cluster0.ftqixdj.mongodb.net/?retryWrites=true&w=majority`;

const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || "")
  .split(",")
  .map((o) => o.trim())
  .filter(Boolean);

// ---------- Optional Firebase Admin Setup ----------
let firebaseAdmin = null;
if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
  try {
    const admin = require("firebase-admin");
    if (!admin.apps.length) {
      const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
      admin.initializeApp({
        credential: admin.credential.cert(serviceAccount),
      });
    }
    firebaseAdmin = admin;
  } catch (err) {
    console.error("Firebase Admin init failed:", err.message);
  }
}

// ---------- Security & Parsing Middleware ----------
app.use(helmet());
app.use(
  cors({
    origin: (origin, callback) => {
      // Allow server-to-server / curl / same-origin or when allowlist is empty
      if (!origin || ALLOWED_ORIGINS.length === 0 || ALLOWED_ORIGINS.includes(origin)) {
        return callback(null, true);
      }
      return callback(new Error("CORS policy blocked this origin"));
    },
    methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
  })
);
app.use(express.json({ limit: "100kb" }));

const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 250,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many requests, please try again later." },
});
const writeLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many write operations, please slow down." },
});
app.use(apiLimiter);

// ---------- Cached Singleton MongoDB Connection (Serverless-Safe) ----------
let cachedClient = null;
let cachedCollection = null;
let indexesEnsured = false;

async function getToysCollection() {
  if (cachedCollection) return cachedCollection;

  if (!cachedClient) {
    cachedClient = new MongoClient(MONGODB_URI, {
      serverApi: {
        version: ServerApiVersion.v1,
        strict: true,
        deprecationErrors: true,
      },
      maxPoolSize: 10,
      serverSelectionTimeoutMS: 8000,
    });
    await cachedClient.connect();
  }

  cachedCollection = cachedClient.db(DB_NAME).collection(COLLECTION_NAME);

  if (!indexesEnsured) {
    indexesEnsured = true;
    await Promise.all([
      cachedCollection.createIndex({ email: 1 }),
      cachedCollection.createIndex({ category: 1 }),
      cachedCollection.createIndex({ price: 1 }),
      cachedCollection.createIndex({ rating: -1 }),
    ]).catch((err) => console.warn("Index creation skipped:", err.message));
  }

  return cachedCollection;
}

// ---------- Validation Schemas (Zod) ----------
const createToySchema = z.object({
  name: z.string().trim().min(2).max(120),
  picture: z.string().trim().url().max(1000),
  seller: z.string().trim().min(1).max(100).optional().default("Verified Seller"),
  email: z.string().trim().email().max(150),
  category: z.string().trim().min(2).max(80),
  price: z.coerce.number().finite().positive().max(100000),
  rating: z.coerce.number().finite().min(0).max(5).default(0),
  quantity: z.coerce.number().int().min(0).max(100000),
  description: z.string().trim().max(2000).optional().default(""),
});

const updateToySchema = z.object({
  name: z.string().trim().min(2).max(120),
  price: z.coerce.number().finite().positive().max(100000),
  rating: z.coerce.number().finite().min(0).max(5),
  quantity: z.coerce.number().int().min(0).max(100000),
  description: z.string().trim().max(2000).optional().default(""),
});

// ---------- Auth & Utility Helpers ----------
function validateObjectId(id, res) {
  if (!ObjectId.isValid(id)) {
    res.status(400).json({ message: "Invalid toy ID format." });
    return false;
  }
  return true;
}

async function verifyAuth(req, res, next) {
  if (!REQUIRE_AUTH) return next();

  if (!firebaseAdmin) {
    return res.status(500).json({
      message: "Auth is enabled, but FIREBASE_SERVICE_ACCOUNT_JSON is not configured.",
    });
  }

  const header = req.headers.authorization || "";
  if (!header.startsWith("Bearer ")) {
    return res.status(401).json({ message: "Missing authorization token." });
  }

  try {
    const token = header.slice(7);
    const decoded = await firebaseAdmin.auth().verifyIdToken(token);
    req.user = { uid: decoded.uid, email: decoded.email };
    return next();
  } catch {
    return res.status(401).json({ message: "Invalid or expired token." });
  }
}

const asyncHandler = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

const SORT_MAP = {
  price_asc: { price: 1 },
  price_desc: { price: -1 },
  rating_desc: { rating: -1 },
  name_asc: { name: 1 },
  newest: { createdAt: -1 },
};

// Normalize legacy string prices/ratings cleanly
function normalizeToy(doc) {
  return {
    ...doc,
    price: Number.isFinite(Number(doc.price)) ? Number(doc.price) : 0,
    rating: Number.isFinite(Number(doc.rating)) ? Number(doc.rating) : 0,
    quantity: Number.isFinite(Number(doc.quantity)) ? Number(doc.quantity) : 0,
  };
}

// ---------- Routes (Registered Synchronously!) ----------
app.get("/", (_req, res) => {
  res.json({ service: "Smart Toy Market API", status: "running" });
});

app.get(
  "/health",
  asyncHandler(async (_req, res) => {
    const collection = await getToysCollection();
    await collection.databaseName;
    await cachedClient.db("admin").command({ ping: 1 });
    res.json({ ok: true, db: DB_NAME, authRequired: REQUIRE_AUTH, timestamp: new Date().toISOString() });
  })
);

// GET /alltoys — Returns plain array by default (backward compatible)
// Supports ?q=&category=&sort=&page=&limit= for server-side filtering/pagination
app.get(
  "/alltoys",
  asyncHandler(async (req, res) => {
    const collection = await getToysCollection();
    const { q, category, sort, page, limit } = req.query;

    const filter = {};
    if (category && category !== "All") {
      filter.category = String(category);
    }
    if (q && String(q).trim()) {
      const escaped = String(q).trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      filter.$or = [
        { name: { $regex: escaped, $options: "i" } },
        { category: { $regex: escaped, $options: "i" } },
        { seller: { $regex: escaped, $options: "i" } },
      ];
    }

    const sortStage = SORT_MAP[sort] || { _id: -1 };

    // Opt-in pagination when ?page= is supplied
    if (page !== undefined) {
      const safePage = Math.max(1, parseInt(page, 10) || 1);
      const safeLimit = Math.min(100, Math.max(1, parseInt(limit, 10) || 12));
      const skip = (safePage - 1) * safeLimit;

      const [items, total] = await Promise.all([
        collection.find(filter).sort(sortStage).skip(skip).limit(safeLimit).toArray(),
        collection.countDocuments(filter),
      ]);

      return res.json({
        items: items.map(normalizeToy),
        pagination: {
          page: safePage,
          limit: safeLimit,
          total,
          totalPages: Math.ceil(total / safeLimit),
        },
      });
    }

    const items = await collection.find(filter).sort(sortStage).toArray();
    res.json(items.map(normalizeToy));
  })
);

// POST /alltoys — Validated creation
app.post(
  "/alltoys",
  writeLimiter,
  verifyAuth,
  asyncHandler(async (req, res) => {
    const parsed = createToySchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        message: "Validation failed.",
        errors: parsed.error.flatten().fieldErrors,
      });
    }

    const payload = {
      ...parsed.data,
      // Lock email to verified user when auth is enabled
      email: req.user?.email || parsed.data.email,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const collection = await getToysCollection();
    const result = await collection.insertOne(payload);
    res.status(201).json({
      acknowledged: result.acknowledged,
      insertedId: result.insertedId,
      toy: { _id: result.insertedId, ...payload },
    });
  })
);

// GET /alltoys/:id
app.get(
  "/alltoys/:id",
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    if (!validateObjectId(id, res)) return;

    const collection = await getToysCollection();
    const toy = await collection.findOne({ _id: new ObjectId(id) });
    if (!toy) {
      return res.status(404).json({ message: "Toy not found." });
    }
    res.json(normalizeToy(toy));
  })
);

// GET /mytoys?email=... — Numeric price sorting
app.get(
  "/mytoys",
  verifyAuth,
  asyncHandler(async (req, res) => {
    const requestedEmail = req.query?.email ? String(req.query.email).trim() : "";

    if (REQUIRE_AUTH && requestedEmail && requestedEmail !== req.user.email) {
      return res.status(403).json({ message: "You can only view your own listings." });
    }

    const query = {};
    if (req.user?.email) query.email = req.user.email;
    else if (requestedEmail) query.email = requestedEmail;
    else return res.status(400).json({ message: "Email query parameter is required." });

    const collection = await getToysCollection();
    const docs = await collection.find(query).toArray();
    const normalized = docs.map(normalizeToy).sort((a, b) => a.price - b.price);
    res.json(normalized);
  })
);

// GET /update/:id
app.get(
  "/update/:id",
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    if (!validateObjectId(id, res)) return;

    const collection = await getToysCollection();
    const toy = await collection.findOne({ _id: new ObjectId(id) });
    if (!toy) {
      return res.status(404).json({ message: "Toy not found." });
    }
    res.json(normalizeToy(toy));
  })
);

// PUT /update/:id — Safe update (no upsert!) + ownership check
app.put(
  "/update/:id",
  writeLimiter,
  verifyAuth,
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    if (!validateObjectId(id, res)) return;

    const parsed = updateToySchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        message: "Validation failed.",
        errors: parsed.error.flatten().fieldErrors,
      });
    }

    const collection = await getToysCollection();
    const filter = { _id: new ObjectId(id) };
    const existing = await collection.findOne(filter);
    if (!existing) {
      return res.status(404).json({ message: "Toy not found." });
    }

    if (REQUIRE_AUTH && existing.email && existing.email !== req.user.email) {
      return res.status(403).json({ message: "Forbidden: you do not own this listing." });
    }

    const result = await collection.updateOne(filter, {
      $set: {
        ...parsed.data,
        updatedAt: new Date(),
      },
    });

    res.json({
      acknowledged: result.acknowledged,
      matchedCount: result.matchedCount,
      modifiedCount: result.modifiedCount,
    });
  })
);

// DELETE /mytoys/:id — Ownership check + clean 404
app.delete(
  "/mytoys/:id",
  writeLimiter,
  verifyAuth,
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    if (!validateObjectId(id, res)) return;

    const collection = await getToysCollection();
    const filter = { _id: new ObjectId(id) };
    const existing = await collection.findOne(filter);
    if (!existing) {
      return res.status(404).json({ message: "Toy not found." });
    }

    if (REQUIRE_AUTH && existing.email && existing.email !== req.user.email) {
      return res.status(403).json({ message: "Forbidden: you do not own this listing." });
    }

    const result = await collection.deleteOne(filter);
    res.json({
      acknowledged: result.acknowledged,
      deletedCount: result.deletedCount,
    });
  })
);

// ---------- 404 & Centralized Error Handlers ----------
app.use((_req, res) => {
  res.status(404).json({ message: "Route not found." });
});

app.use((err, _req, res, _next) => {
  const status = err.message?.includes("CORS") ? 403 : err.status || 500;
  console.error(`[API Error ${status}]`, err.message);
  res.status(status).json({
    message: status === 500 ? "Internal server error." : err.message,
  });
});

// Export for Vercel serverless; listen only when run directly locally
if (require.main === module) {
  app.listen(port, () => {
    console.log(`Smart Toy Market API running on http://localhost:${port}`);
  });
}

module.exports = app;